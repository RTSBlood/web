import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import {
  APP_VERSION,
  DiscordError,
  DiscordWebhookClient,
  abortableSleep,
  isSnowflake,
  parseWebhookUrl,
  previewTypeOf,
  type MigrationBackup,
  type PasskeyOverview,
  type RestoreSummary,
  type ServerConfig,
} from '@disbox/shared';
import {
  AttemptLimiter,
  ceremonyBrowserOf,
  passwordMatches,
  requireSession,
  sessionOf,
  sessionTokenOf,
  setDeviceCookie,
  setSessionCookie,
  signOutBrowser,
  startCeremony,
} from './auth.ts';
import { clientNetwork } from './client-address.ts';
import type { Config } from './config.ts';
import type { MasterKeySource } from './crypto/master-key.ts';
import { BackupService, downloadBackup } from './backup.ts';
import { OldBackupFormatError } from './crypto/backup-format.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { WrongMasterKeyError } from './crypto/master-key.ts';
import { fileSchemaVersion, isEncryptedSchema, schemaVersion } from './db.ts';
import { ArchiveTokens, archiveName, buildArchive, readArchiveIds, type Archive } from './archives.ts';
import { deviceLabel } from './device-label.ts';
import { contentDisposition, responseSink, sendFileDownload } from './download.ts';
import { DrivesRepo } from './drives-repo.ts';
import { HttpError } from './errors.ts';
import { FilesRepo } from './files-repo.ts';
import type { Logger } from './logger.ts';
import { LoginGuard, type LoginAttempt, type Sleep } from './login-guard.ts';
import {
  buildContentSecurityPolicy,
  fetchMetadataGuard,
  inlineScriptHashes,
  previewSecurityHeaders,
  requireJsonBody,
  securityHeaders,
  writeOriginGuard,
} from './security.ts';
import { IntegrityChecker } from './integrity.ts';
import { PASSKEYS_NEED_ORIGIN, PasskeyService, passkeyRefusal } from './passkeys.ts';
import { prepareRestore, type PreparedRestore } from './restore.ts';
import { SessionStore } from './sessions.ts';
import { Site } from './site.ts';
import { storageProblem, tryWrite } from './storage-errors.ts';
import { TrashPurger, TrashRepo } from './trash.ts';
import { readPositiveId } from './validate.ts';
import { ZipWriter, archiveSize, writeArchive } from './zip.ts';

export interface AppDeps {
  readonly config: Config;
  readonly db: DatabaseSync;
  /** Chiffreur des colonnes sensibles (trousseau déverrouillé). */
  readonly cipher: FieldCipher;
  /** Origine de la clé maîtresse, affichée dans Paramètres (jamais la clé). */
  readonly keySource?: MasterKeySource;
  /** Clé maîtresse : seulement pour restaurer une sauvegarde depuis l'écran d'accueil. */
  readonly masterKey?: Buffer;
  /** Avertissements de l'ouverture de la base, montrés dans Paramètres avec ceux de la configuration. */
  readonly warnings?: readonly string[];
  readonly logger: Logger;
  /** Injecté par les tests ; `fetch` global sinon. */
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Tests : attentes simulées (reprises vers Discord, ralentissement des connexions). */
  readonly sleep?: Sleep;
}

const DRIVE_ID = /^[0-9a-f]{64}$/;

const undeclaredProxyWarning = (publicOrigin: string | null): string =>
  'Un reverse proxy transmet les requêtes sans être déclaré : ajoutez DISBOX_TRUST_PROXY=1 (le nombre de proxys)' +
  (publicOrigin === null ? ' et DISBOX_PUBLIC_ORIGIN=https://… (votre adresse)' : '') +
  ' dans .env, puis redémarrez. D’ici là, Disbox ne sait ni d’où viennent les visiteurs, ni s’ils sont en HTTPS' +
  (publicOrigin === null ? ', et les clés d’accès sont désactivées.' : '.');

/**
 * Erreurs 4xx levées par Express et ses intergiciels (`http-errors`) : fichier statique absent,
 * adresse mal encodée, corps JSON invalide, trop gros ou mal encodé… Ce sont des erreurs du client,
 * pas du serveur : elles gardent leur statut et ne remplissent pas le journal.
 */
function clientErrorOf(error: unknown): HttpError | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const { status, statusCode, type } = error as { status?: unknown; statusCode?: unknown; type?: unknown };
  const code = typeof status === 'number' ? status : statusCode;
  if (typeof code !== 'number' || code < 400 || code >= 500) {
    return null;
  }
  if (type === 'entity.parse.failed') {
    return new HttpError('VALIDATION', 'Corps JSON invalide.');
  }
  switch (code) {
    case 403:
      return new HttpError('FORBIDDEN', 'Accès refusé.');
    case 404:
      return new HttpError('NOT_FOUND', 'Ressource introuvable.');
    case 413:
      return new HttpError('PAYLOAD_TOO_LARGE', 'Requête trop volumineuse.');
    case 415:
      return new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Encodage du corps de la requête non pris en charge.');
    default:
      return new HttpError('VALIDATION', 'Requête invalide.');
  }
}

function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    let httpError: HttpError | null;
    if (error instanceof HttpError) {
      httpError = error;
    } else if (error instanceof DiscordError) {
      httpError = new HttpError('UPSTREAM', error.message, { cause: error });
    } else {
      httpError = clientErrorOf(error);
    }
    if (httpError === null) {
      logger.error('Erreur interne', { method: req.method, path: req.path, error });
      httpError = new HttpError('INTERNAL', storageProblem(error) ?? 'Erreur interne du serveur.');
    }
    res.status(httpError.status).json({ error: { code: httpError.code, message: httpError.message } });
  };
}

/** Sert l'interface compilée, avec repli sur `index.html` pour les routes du SPA. */
function mountWebApp(app: express.Express, webDir: string, logger: Logger): void {
  const indexFile = join(webDir, 'index.html');
  if (!existsSync(indexFile)) {
    logger.warn('Interface web non compilée : lancez « npm run build » (ou « npm run dev » pour développer).', {
      webDir,
    });
    app.get('/', (_req, res) => {
      res
        .type('text/plain; charset=utf-8')
        .send('Interface non compilée : lancez « npm run build » puis redémarrez le serveur.');
    });
    return;
  }
  app.use('/assets', express.static(join(webDir, 'assets'), { immutable: true, maxAge: '1y', index: false, fallthrough: false }));
  app.use(express.static(webDir, { index: false, maxAge: '1h' }));
  app.get('/{*path}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile);
  });
}

export function createApp({
  config,
  db,
  cipher,
  keySource,
  masterKey,
  warnings: storeWarnings = [],
  logger,
  fetch: fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = abortableSleep,
}: AppDeps): express.Express {
  const files = new FilesRepo(db, cipher);
  const drives = new DrivesRepo(db, files, cipher);
  const sessions = new SessionStore({ db, cipher, ttlMs: config.sessionTtlMs, idleMs: config.sessionIdleMs, now });
  const closedByNewPassword = sessions.syncPassword(config.password);
  if (closedByNewPassword !== null) {
    logger.info('Mot de passe changé depuis le dernier démarrage : toutes les sessions sont fermées', { sessions: closedByNewPassword });
  }
  const site = new Site(config);
  const warnings = [...config.warnings, ...storeWarnings];
  if (config.trustProxy !== false && config.publicOrigin === null) {
    logger.warn(PASSKEYS_NEED_ORIGIN);
    warnings.push(PASSKEYS_NEED_ORIGIN);
  }
  const guard = new LoginGuard({ cipher, site, logger, now, sleep });
  // La page de connexion demande un défi à chaque chargement : limite plus large que celle du mot de passe.
  const challengeRequests = new AttemptLimiter(30, 60_000, now);
  const clients = new Map<string, DiscordWebhookClient>();
  const archives = new ArchiveTokens(now);
  const passkeys = new PasskeyService({ db, cipher, site, now });
  /** Avertissement tant que des clés d'accès sont ignorées. */
  const ignoredPasskeysWarning = (): string[] => {
    const count = passkeys.ignored();
    return count === 0
      ? []
      : [
          count > 1
            ? `${count} clés d’accès ignorées : lignes abîmées, ou non enregistrées par ce Disbox. Paramètres → Clés d’accès : ` +
              'supprimez-les, puis ajoutez à nouveau celles qui sont à vous.'
            : 'Une clé d’accès ignorée : ligne abîmée, ou non enregistrée par ce Disbox. Paramètres → Clés d’accès : ' +
              'supprimez-la, puis ajoutez-la à nouveau si c’est la vôtre.',
        ];
  };
  for (const warning of ignoredPasskeysWarning()) {
    logger.warn(warning);
  }
  const trash = new TrashRepo(db, cipher, files, config.trashDays);

  const clientFor = (driveId: string): DiscordWebhookClient => {
    let client = clients.get(driveId);
    if (!client) {
      client = new DiscordWebhookClient(drives.webhookOf(driveId), {
        fetch: fetchImpl,
        sleep,
        onRetry: (event) => logger.debug('Nouvelle tentative vers Discord', { ...event }),
      });
      clients.set(driveId, client);
    }
    return client;
  };

  const purger = new TrashPurger({
    db,
    cipher,
    logger,
    retentionDays: config.trashDays,
    now,
    clientFor: (driveId) => {
      try {
        return clientFor(driveId);
      } catch {
        return null;
      }
    },
  });

  const safeClientFor = (driveId: string): DiscordWebhookClient | null => {
    try {
      return clientFor(driveId);
    } catch {
      return null;
    }
  };
  const backups = new BackupService({
    db,
    cipher,
    masterKey,
    dataDir: config.dataDir,
    logger,
    clientFor: safeClientFor,
    intervalHours: config.backupIntervalHours,
    keep: config.backupKeep,
    chunkCeilingMib: config.chunkCeilingMib,
    now,
  });

  const integrity = new IntegrityChecker({ db, files, clientFor, fetch: fetchImpl, logger, now });

  /** Vérifie le mot de passe redemandé avant une opération sensible, avec les mêmes limites que la connexion. */
  const confirmPassword = async (req: Request, res: Response): Promise<void> => {
    const attempt = guard.attemptOf(req);
    guard.check(attempt, res);
    const accepted = passwordMatches((req.body as { password?: unknown } | undefined)?.password, config.password);
    if (accepted) {
      guard.succeeded(attempt);
    } else {
      guard.failed(attempt);
    }
    await guard.pause(attempt, res);
    if (!accepted) {
      throw new HttpError('BAD_CREDENTIALS', 'Mot de passe incorrect.');
    }
  };

  /** Connexion réussie : nouvelle session, à la place de celle que ce navigateur avait peut-être encore. */
  const openSession = (req: Request, res: Response, attempt: LoginAttempt, method: 'mot de passe' | 'clé d’accès'): void => {
    const secure = site.isSecure(req);
    const previous = sessions.find(sessionTokenOf(req, secure));
    if (previous) {
      tryWrite(() => sessions.close(previous.id));
    }
    const device = deviceLabel(req.get('user-agent'));
    setSessionCookie(res, sessions.create(device), secure, config.sessionTtlMs);
    setDeviceCookie(res, cipher, attempt.deviceId, secure);
    logger.info('Connexion réussie', { method, device, ip: attempt.network });
  };

  const driveParam = (req: Request): string => {
    const id = req.params.driveId;
    if (typeof id !== 'string' || !DRIVE_ID.test(id)) {
      throw new HttpError('NOT_FOUND', 'Disque introuvable.');
    }
    return id;
  };
  const fileParam = (req: Request): number => {
    const id = readPositiveId(typeof req.params.fileId === 'string' ? req.params.fileId : undefined);
    if (id === null) {
      throw new HttpError('NOT_FOUND', 'Fichier ou dossier introuvable.');
    }
    return id;
  };

  const indexFile = join(config.webDir, 'index.html');
  const scriptHashes = existsSync(indexFile) ? inlineScriptHashes(readFileSync(indexFile, 'utf8')) : [];

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(securityHeaders(buildContentSecurityPolicy(scriptHashes), site));

  let proxyReported = false;
  app.use((req, _res, next) => {
    if (!proxyReported && site.isUndeclaredProxy(req)) {
      proxyReported = true;
      const warning = undeclaredProxyWarning(site.publicOrigin);
      logger.warn(warning);
      warnings.push(warning);
    }
    next();
  });

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(fetchMetadataGuard);
  api.use(writeOriginGuard(site));
  api.use(requireJsonBody);

  /** Contrôle de santé (conteneur, supervision) : seulement « ok ». Les détails sont dans `/config`, avec une session. */
  api.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  api.get('/session', (req, res) => {
    res.json({ authenticated: sessions.find(sessionTokenOf(req, site.isSecure(req))) !== null, passkeys: passkeys.usable(req) });
  });

  /** Connexion par passkey : défi, puis vérification (même limiteur et même cookie que le mot de passe). */
  api.post('/session/passkey/options', async (req, res) => {
    const key = clientNetwork(req.ip);
    const waitMs = challengeRequests.blockedFor(key);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
      throw new HttpError('RATE_LIMITED', 'Trop de demandes : réessayez dans une minute.');
    }
    challengeRequests.fail(key);
    res.json(await passkeys.authenticationOptions(req, startCeremony(req, res, site.isSecure(req))));
  });

  api.post('/session/passkey', express.json({ limit: '64kb' }), async (req, res) => {
    const attempt = guard.attemptOf(req);
    guard.check(attempt, res);
    const result = await passkeys.authenticate(req, req.body, ceremonyBrowserOf(req, site.isSecure(req)));
    if (result === 'ok') {
      guard.succeeded(attempt);
    } else {
      guard.failed(attempt);
      logger.warn('Échec de connexion par passkey', { ip: attempt.network });
    }
    if (!(await guard.pause(attempt, res))) {
      return;
    }
    if (result !== 'ok') {
      throw passkeyRefusal(result);
    }
    openSession(req, res, attempt, 'clé d’accès');
    res.status(204).end();
  });

  // Sans session, seul le petit corps de la connexion est lu.
  api.post('/session', express.json({ limit: '16kb' }), async (req, res) => {
    const attempt = guard.attemptOf(req);
    guard.check(attempt, res);
    const accepted = passwordMatches((req.body as { password?: unknown } | undefined)?.password, config.password);
    if (accepted) {
      guard.succeeded(attempt);
    } else {
      guard.failed(attempt);
      logger.warn('Échec de connexion', { ip: attempt.network });
    }
    if (!(await guard.pause(attempt, res))) {
      return;
    }
    if (!accepted) {
      throw new HttpError('BAD_CREDENTIALS', 'Mot de passe incorrect.');
    }
    openSession(req, res, attempt, 'mot de passe');
    res.status(204).end();
  });

  /** Déconnexion : la session se ferme côté serveur, puis le navigateur oublie le cookie. */
  api.delete('/session', (req, res) => {
    const session = sessions.find(sessionTokenOf(req, site.isSecure(req)));
    if (session) {
      sessions.close(session.id);
      logger.info('Session fermée', { device: session.label });
    }
    signOutBrowser(res);
    res.status(204).end();
  });

  api.use(requireSession(sessions, site));
  // Après chaque morceau, l'interface renvoie la liste complète (~130 octets par morceau) : 16 Mio
  // couvrent environ 130 000 morceaux, soit 1 Tio avec des morceaux de 8 Mio (512 Kio bloquaient à 32 Gio).
  api.use(express.json({ limit: '16mb' }));

  api.get('/config', (_req, res) => {
    const body: ServerConfig = {
      version: APP_VERSION,
      schema: schemaVersion(db),
      encryption: { keyId: cipher.activeKeyId, keySource: keySource ?? null },
      chunkCeilingMib: config.chunkCeilingMib,
      chunkMode: config.chunkMode,
      chunkReprobeDays: config.chunkReprobeDays,
      trashDays: config.trashDays,
      backupIntervalHours: config.backupIntervalHours,
      warnings: [...warnings, ...ignoredPasskeysWarning()],
    };
    res.json(body);
  });

  /** Appareils connectés : liste, fermeture d'une session, fermeture de toutes (celle-ci comprise). */
  api.get('/sessions', (_req, res) => {
    res.json({ sessions: sessions.list(sessionOf(res).id) });
  });

  api.delete('/sessions/:sessionId', (req, res) => {
    const id = String(req.params.sessionId);
    const closed = sessions.close(id);
    if (!closed) {
      throw new HttpError('NOT_FOUND', 'Cette session est déjà fermée.');
    }
    logger.info('Session fermée', { device: closed.label });
    if (id === sessionOf(res).id) {
      signOutBrowser(res);
    }
    res.status(204).end();
  });

  api.delete('/sessions', (_req, res) => {
    logger.info('Toutes les sessions fermées', { sessions: sessions.closeAll() });
    signOutBrowser(res);
    res.status(204).end();
  });

  /**
   * Copies d'avant migration, à supprimer une fois la migration vérifiée. Celles d'une base chiffrée le
   * sont aussi ; celle d'une base v2 contient les webhooks en clair.
   */
  const migrationBackupsDir = join(config.dataDir, 'backups');
  const MIGRATION_BACKUP = /^disbox-avant-[\w.-]+\.db$/;
  api.get('/migration-backups', (_req, res) => {
    const names = existsSync(migrationBackupsDir) ? readdirSync(migrationBackupsDir).filter((name) => MIGRATION_BACKUP.test(name)) : [];
    const files = names
      .map((name): MigrationBackup => {
        const path = join(migrationBackupsDir, name);
        const stats = statSync(path);
        return { name, size: stats.size, createdAt: stats.mtime.toISOString(), encrypted: isEncryptedSchema(fileSchemaVersion(path)) };
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    res.json({ files });
  });

  api.delete('/migration-backups/:name', (req, res) => {
    const name = String(req.params.name);
    const path = join(migrationBackupsDir, name);
    if (!MIGRATION_BACKUP.test(name) || !existsSync(path)) {
      throw new HttpError('NOT_FOUND', 'Copie introuvable.');
    }
    rmSync(path);
    logger.info('Copie d’avant migration supprimée', { file: name });
    res.status(204).end();
  });

  api.get('/passkeys', (req, res) => {
    const rpID = passkeys.relyingParty(req)?.rpID ?? null;
    const body: PasskeyOverview = {
      passkeys: passkeys.list(),
      rpID,
      userId: passkeys.userId(),
      disabledReason: rpID === null ? PASSKEYS_NEED_ORIGIN : null,
      reviewNeeded: passkeys.reviewNeeded,
    };
    res.json(body);
  });

  /** L'utilisateur a relu la liste reprise d'une mise à jour ou d'une restauration. */
  api.post('/passkeys/reviewed', (_req, res) => {
    passkeys.reviewed();
    res.status(204).end();
  });

  /** Ajouter une passkey est une opération sensible : le mot de passe est redemandé. */
  api.post('/passkeys/options', async (req, res) => {
    await confirmPassword(req, res);
    res.json(await passkeys.registrationOptions(req, startCeremony(req, res, site.isSecure(req))));
  });

  api.post('/passkeys', async (req, res) => {
    const passkey = await passkeys.register(req, req.body, ceremonyBrowserOf(req, site.isSecure(req)));
    logger.info('Clé d’accès ajoutée', { passkey: passkey.id.slice(0, 8) });
    res.status(201).json({ passkey });
  });

  api.patch('/passkeys/:passkeyId', (req, res) => {
    passkeys.rename(String(req.params.passkeyId), (req.body as { name?: unknown } | undefined)?.name);
    res.status(204).end();
  });

  /** Supprimer une passkey redemande aussi le mot de passe. */
  api.delete('/passkeys/:passkeyId', async (req, res) => {
    await confirmPassword(req, res);
    const id = String(req.params.passkeyId);
    passkeys.remove(id);
    logger.info('Clé d’accès supprimée', { passkey: id.slice(0, 8) });
    res.status(204).end();
  });

  api.get('/drives', (_req, res) => {
    res.json({ drives: drives.list() });
  });

  api.post('/drives', async (req, res) => {
    const { drive, created } = await drives.create(req.body);
    if (created) {
      logger.info('Disque ajouté', { drive: drive.id.slice(0, 12) });
    }
    res.status(created ? 201 : 200).json({ drive });
  });

  api.patch('/drives/:driveId', (req, res) => {
    res.json({ drive: drives.update(driveParam(req), req.body) });
  });

  api.delete('/drives/:driveId', (req, res) => {
    const id = driveParam(req);
    drives.remove(id);
    clients.delete(id);
    logger.info('Disque retiré', { drive: id.slice(0, 12) });
    res.status(204).end();
  });

  /** L'interface en a besoin pour envoyer et supprimer les morceaux directement auprès de Discord. */
  api.get('/drives/:driveId/credentials', (req, res) => {
    res.json({ webhookUrl: drives.webhookOf(driveParam(req)).url });
  });

  api.get('/drives/:driveId/files', (req, res) => {
    const id = driveParam(req);
    drives.get(id);
    res.json({
      files: files.list(id),
      trashCount: trash.count(id),
      damaged: integrity.damagedFiles(id),
      purgeSuspended: purger.suspendedSince !== null,
    });
  });

  api.post('/drives/:driveId/files', (req, res) => {
    const id = driveParam(req);
    drives.get(id);
    const { encryptContent } = drives.get(id);
    res.status(201).json({ file: files.create(id, req.body, { encryptContent }) });
  });

  api.get('/drives/:driveId/files/:fileId', (req, res) => {
    res.json({ file: files.detail(driveParam(req), fileParam(req)) });
  });

  api.patch('/drives/:driveId/files/:fileId', (req, res) => {
    res.json({ file: files.update(driveParam(req), fileParam(req), req.body) });
  });

  api.delete('/drives/:driveId/files/:fileId', (req, res) => {
    files.remove(driveParam(req), fileParam(req));
    res.status(204).end();
  });

  /** Clé du contenu d'un fichier chiffré, pour l'envoi, la reprise et la lecture directe depuis Discord. */
  api.get('/drives/:driveId/files/:fileId/key', (req, res) => {
    const key = files.fileKey(driveParam(req), fileParam(req));
    res.json({ key: key === null ? null : key.toString('base64url') });
  });

  api.get('/drives/:driveId/files/:fileId/download', async (req, res) => {
    const driveId = driveParam(req);
    const file = files.detail(driveId, fileParam(req));
    const fileKey = file.encryption === null ? null : files.fileKey(driveId, file.id);
    await sendFileDownload(req, res, file, { client: clientFor(driveId), fetch: fetchImpl, logger, fileKey });
  });

  /**
   * Aperçu : flux `inline` avec `Range` (lecture vidéo, premier Mio d'un texte), déchiffrement compris,
   * pour une liste blanche de types ; le texte (HTML compris) est servi en text/plain.
   */
  api.get('/drives/:driveId/files/:fileId/preview', async (req, res) => {
    const driveId = driveParam(req);
    const file = files.detail(driveId, fileParam(req));
    const type = previewTypeOf(file.name);
    if (!type || file.type !== 'file') {
      throw new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Pas d’aperçu pour ce type de fichier : téléchargez-le.');
    }
    const fileKey = file.encryption === null ? null : files.fileKey(driveId, file.id);
    await sendFileDownload(req, res, file, { client: clientFor(driveId), fetch: fetchImpl, logger, fileKey }, 'inline', {
      'Content-Type': type.contentType,
      ...previewSecurityHeaders(type.kind === 'pdf'),
    });
  });

  const archiveOf = (driveId: string, ids: readonly number[], signal: AbortSignal): Archive => {
    const client = clientFor(driveId);
    return buildArchive(files, driveId, ids, (fileKey) => ({ client, fetch: fetchImpl, logger, fileKey }), signal);
  };

  /**
   * Prépare une archive ZIP (dossier ou sélection) ; le navigateur la télécharge ensuite par un lien.
   * `omitted` : fichiers illisibles, absents de l'archive.
   */
  api.post('/drives/:driveId/archives', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    const ids = readArchiveIds(req.body);
    const { roots, omitted } = archiveOf(driveId, ids, new AbortController().signal);
    const name = archiveName(roots, new Date(now()));
    const token = archives.create(driveId, ids, name);
    res.status(201).json({ name, url: `/api/drives/${driveId}/archives/${token}/download`, omitted });
  });

  /**
   * ZIP écrit en flux : le gestionnaire de téléchargements l'enregistre au fur et à mesure.
   * `Content-Length` exact quand toutes les tailles sont connues ; pas de reprise `Range`.
   */
  api.get('/drives/:driveId/archives/:token/download', async (req, res) => {
    const driveId = driveParam(req);
    const pending = archives.get(driveId, typeof req.params.token === 'string' ? req.params.token : '');
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) {
        controller.abort();
      }
    });
    const { signal } = controller;
    const { items } = archiveOf(driveId, pending.ids, signal);
    const size = await archiveSize(items);
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', contentDisposition(pending.name));
    res.setHeader('Cache-Control', 'no-store');
    if (size !== null) {
      res.setHeader('Content-Length', String(size));
      res.strictContentLength = true;
    }
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.flushHeaders();
    try {
      await writeArchive(new ZipWriter(responseSink(res, signal)), items);
      res.end();
    } catch (error) {
      if (signal.aborted) {
        logger.debug('Archive interrompue par le navigateur', { drive: driveId.slice(0, 12) });
        return;
      }
      logger.error('Échec de l’archive ZIP', { drive: driveId.slice(0, 12), error });
      // Jamais de ZIP silencieusement tronqué : le navigateur marque le téléchargement en échec.
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });

  /** État des sauvegardes chiffrées sur Discord, disque par disque. */
  api.get('/backups', (_req, res) => {
    const last = backups.lastByDrive();
    res.json({
      intervalHours: config.backupIntervalHours,
      keep: config.backupKeep,
      renameWebhook: backups.renameWebhook,
      running: backups.running,
      purgeSuspendedSince: purger.suspendedSince,
      drives: drives.list().map((drive) => ({
        driveId: drive.id,
        name: drive.name,
        backupEnabled: drive.backupEnabled,
        last: last.get(drive.id) ?? null,
      })),
    });
  });

  /** « Sauvegarder maintenant » : tous les disques dont la sauvegarde est activée, même sans changement. */
  api.post('/backups', (_req, res) => {
    backups.launch({ force: true });
    res.status(202).json({ running: true });
  });

  api.patch('/backups', (req, res) => {
    const value = (req.body as { renameWebhook?: unknown } | undefined)?.renameWebhook;
    if (typeof value !== 'boolean') {
      throw new HttpError('VALIDATION', 'renameWebhook doit valoir true ou false.');
    }
    backups.renameWebhook = value;
    res.json({ renameWebhook: value });
  });

  /** Accord de l'utilisateur, après une restauration : la corbeille et les anciennes sauvegardes peuvent de nouveau être purgées. */
  api.post('/purges/resume', (_req, res) => {
    purger.resume();
    logger.info('Suppressions définitives reprises');
    res.status(204).end();
  });

  /** Restauration : seulement sur une base vide (aucun disque, aucun fichier). */
  const requireEmptyInstallation = (): void => {
    const used = db.prepare('SELECT (SELECT count(*) FROM drives) + (SELECT count(*) FROM files) AS total').get() as { total: number };
    if (used.total > 0) {
      throw new HttpError('CONFLICT', 'La restauration n’est possible que sur une installation vide (aucun disque, aucun fichier).');
    }
  };

  const restoreRefusal = (error: unknown): HttpError => {
    const message = error instanceof Error ? error.message : 'Restauration impossible.';
    if (error instanceof OldBackupFormatError) {
      return new HttpError(
        'CONFLICT',
        `${message} Si vous êtes sûr qu’elle vient de vous, écrivez l’URL du webhook dans webhook.txt, puis relisez la sauvegarde ` +
          'avec la commande : npm run restore -w @disbox/server -- --webhook-file=webhook.txt --allow-old-format ' +
          '(README, « Sauvegardes et restauration »).',
        { cause: error },
      );
    }
    if (error instanceof Error && error.cause instanceof WrongMasterKeyError) {
      return new HttpError(
        'CONFLICT',
        'Cette sauvegarde a été chiffrée avec une autre clé maîtresse : mettez dans DISBOX_MASTER_KEY celle de ' +
          'l’installation d’origine, redémarrez (cette installation vide est alors recréée avec cette clé), puis recommencez.',
        { cause: error },
      );
    }
    return new HttpError('CONFLICT', message, { cause: error });
  };

  let restoring = false;
  /** Télécharge et prépare une sauvegarde, une à la fois, puis efface le fichier temporaire. */
  const withBackup = async <T>(
    body: { webhookUrl?: unknown; manifestId?: unknown },
    use: (prepared: PreparedRestore, manifestId: string) => Promise<T> | T,
  ): Promise<T> => {
    const webhook = typeof body.webhookUrl === 'string' ? parseWebhookUrl(body.webhookUrl) : null;
    if (!webhook) {
      throw new HttpError('VALIDATION', 'URL de webhook Discord invalide.');
    }
    const { manifestId = null } = body;
    if (manifestId !== null && !isSnowflake(manifestId)) {
      throw new HttpError('VALIDATION', 'Identifiant de manifeste invalide (17 à 20 chiffres).');
    }
    requireEmptyInstallation();
    if (!masterKey || config.databasePath === ':memory:') {
      throw new HttpError('CONFLICT', 'Restauration indisponible sur ce serveur.');
    }
    if (restoring) {
      throw new HttpError('CONFLICT', 'Une restauration est déjà en cours : patientez quelques instants.');
    }
    restoring = true;
    try {
      const client = new DiscordWebhookClient(webhook, { fetch: fetchImpl, sleep });
      const found = await downloadBackup(client, fetchImpl, manifestId).catch((error: unknown) => {
        if (error instanceof HttpError || error instanceof DiscordError) {
          throw error;
        }
        throw new HttpError('UPSTREAM', error instanceof Error ? error.message : 'Sauvegarde illisible.', { cause: error });
      });
      let prepared: PreparedRestore;
      try {
        prepared = prepareRestore(found.data, { masterKey, dataDir: config.dataDir });
      } catch (error) {
        throw restoreRefusal(error);
      }
      try {
        return await use(prepared, found.manifestId);
      } finally {
        prepared.discard();
      }
    } finally {
      restoring = false;
    }
  };

  /** Premier temps : ce que contient la sauvegarde, sans rien modifier. */
  api.post('/restore/preview', async (req, res) => {
    const summary = await withBackup((req.body ?? {}) as { webhookUrl?: unknown }, (prepared, manifestId): RestoreSummary => ({ ...prepared.summary, manifestId }));
    res.json({ summary });
  });

  /**
   * Second temps : restaure la sauvegarde dont l'utilisateur a confirmé le résumé (même empreinte). Les clés
   * d'accès qu'elle contient ne reviennent qu'avec son accord ; la session en cours reste ouverte.
   */
  api.post('/restore', async (req, res) => {
    const body = (req.body ?? {}) as { webhookUrl?: unknown; manifestId?: unknown; sha256?: unknown; keepPasskeys?: unknown };
    const { sha256, keepPasskeys } = body;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof keepPasskeys !== 'boolean') {
      throw new HttpError('VALIDATION', 'Relisez et confirmez d’abord le résumé de la sauvegarde.');
    }
    await withBackup(body, async (prepared) => {
      if (prepared.summary.sha256 !== sha256) {
        throw new HttpError('CONFLICT', 'La sauvegarde a changé depuis son résumé : relisez-le avant de la restaurer.');
      }
      // De nouveau : un disque a pu être ajouté pendant le téléchargement.
      requireEmptyInstallation();
      await prepared.apply(config.databasePath, { keepPasskeys });
      cipher.adopt(prepared.cipher);
    });
    sessions.syncPassword(config.password);
    sessions.reopen(sessionOf(res));
    clients.clear();
    const restored = drives.list();
    logger.info('Base restaurée depuis une sauvegarde Discord', { drives: restored.length, passkeys: keepPasskeys });
    res.json({ drives: restored });
  });

  /** Vérification d'intégrité : rapide (messages, pièces jointes, tailles) ou approfondie (empreintes). */
  api.post('/drives/:driveId/integrity', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    const deep = (req.body as { deep?: unknown } | undefined)?.deep === true;
    res.status(202).json({ report: integrity.start(driveId, deep) });
  });

  api.get('/drives/:driveId/integrity', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    res.json({ report: integrity.report(driveId) });
  });

  api.delete('/drives/:driveId/integrity', (req, res) => {
    integrity.cancel(driveParam(req));
    res.status(202).json({ cancelled: true });
  });

  const rootParam = (req: Request): number => {
    const id = readPositiveId(typeof req.params.rootId === 'string' ? req.params.rootId : undefined);
    if (id === null) {
      throw new HttpError('NOT_FOUND', 'Élément introuvable dans la corbeille.');
    }
    return id;
  };

  /** Après une restauration, aucune suppression définitive avant l'accord de l'utilisateur. */
  const requirePurgeAllowed = (): void => {
    if (purger.suspendedSince !== null) {
      throw new HttpError(
        'CONFLICT',
        'Les suppressions définitives sont suspendues depuis la restauration de la base. Vérifiez vos fichiers, puis reprenez ' +
          'les suppressions dans Paramètres → Sauvegardes.',
      );
    }
  };

  /** Met un élément (et son contenu) à la corbeille ; sans rétention, la suppression est immédiate. */
  api.post('/drives/:driveId/files/:fileId/trash', (req, res) => {
    const driveId = driveParam(req);
    const item = trash.trash(driveId, fileParam(req));
    const immediate = config.trashDays === 0 && purger.suspendedSince === null;
    if (immediate) {
      trash.markForPurge(driveId, item.id);
      purger.schedule();
    }
    res.json({ item, purging: immediate });
  });

  api.get('/drives/:driveId/trash', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    res.json({ items: trash.list(driveId), retentionDays: config.trashDays, suspendedSince: purger.suspendedSince });
  });

  api.post('/drives/:driveId/trash/:rootId/restore', (req, res) => {
    res.json(trash.restore(driveParam(req), rootParam(req)));
  });

  /** Suppression définitive (messages Discord compris), faite par le serveur en arrière-plan. */
  api.delete('/drives/:driveId/trash/:rootId', (req, res) => {
    requirePurgeAllowed();
    trash.markForPurge(driveParam(req), rootParam(req));
    purger.schedule();
    res.status(202).json({ purging: true });
  });

  api.delete('/drives/:driveId/trash', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    requirePurgeAllowed();
    const count = trash.markForPurge(driveId, null);
    purger.schedule();
    res.status(202).json({ purging: count > 0 });
  });

  api.use(() => {
    throw new HttpError('NOT_FOUND', 'Ressource introuvable.');
  });

  app.use('/api', api);
  app.locals.purger = purger;
  app.locals.backups = backups;
  app.locals.integrity = integrity;
  mountWebApp(app, config.webDir, logger);
  app.use(errorHandler(logger));
  return app;
}

/** Tâches de fond de l'application (démarrées par le serveur, pilotées par les tests). */
export function jobsOf(app: express.Express): { purger: TrashPurger; backups: BackupService; integrity: IntegrityChecker } {
  return {
    purger: app.locals.purger as TrashPurger,
    backups: app.locals.backups as BackupService,
    integrity: app.locals.integrity as IntegrityChecker,
  };
}
