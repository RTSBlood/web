import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import express, { type ErrorRequestHandler, type Request } from 'express';
import { APP_VERSION, DiscordError, DiscordWebhookClient, type ServerConfig } from '@disbox/shared';
import {
  AttemptLimiter,
  clearSessionCookies,
  createSessionToken,
  passwordMatches,
  requireSession,
  sessionTokenOf,
  setSessionCookie,
  verifySessionToken,
} from './auth.ts';
import type { Config } from './config.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import type { MasterKeySource } from './crypto/master-key.ts';
import { schemaVersion } from './db.ts';
import { ArchiveTokens, archiveItems, archiveName, readArchiveIds, selectedRoots } from './archives.ts';
import { contentDisposition, responseSink, sendFileDownload } from './download.ts';
import { DrivesRepo } from './drives-repo.ts';
import { HttpError } from './errors.ts';
import { FilesRepo } from './files-repo.ts';
import type { Logger } from './logger.ts';
import {
  buildContentSecurityPolicy,
  fetchMetadataGuard,
  inlineScriptHashes,
  requireJsonBody,
  securityHeaders,
} from './security.ts';
import { readPositiveId } from './validate.ts';
import { ZipWriter, archiveSize, writeArchive } from './zip.ts';

export interface AppDeps {
  readonly config: Config;
  readonly db: DatabaseSync;
  /** Chiffreur des colonnes sensibles (trousseau déverrouillé). */
  readonly cipher: FieldCipher;
  /** Origine de la clé maîtresse, affichée par `/api/health` (jamais la clé). */
  readonly keySource?: MasterKeySource;
  readonly logger: Logger;
  /** Injecté par les tests ; `fetch` global sinon. */
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const DRIVE_ID = /^[0-9a-f]{64}$/;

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
      httpError = new HttpError('INTERNAL', 'Erreur interne du serveur.');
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
  logger,
  fetch: fetchImpl = globalThis.fetch,
  now = Date.now,
}: AppDeps): express.Express {
  const files = new FilesRepo(db, cipher);
  const drives = new DrivesRepo(db, files, cipher);
  const loginAttempts = new AttemptLimiter(5, 5 * 60_000, now);
  const clients = new Map<string, DiscordWebhookClient>();
  const archives = new ArchiveTokens(now);

  const clientFor = (driveId: string): DiscordWebhookClient => {
    let client = clients.get(driveId);
    if (!client) {
      client = new DiscordWebhookClient(drives.webhookOf(driveId), {
        fetch: fetchImpl,
        onRetry: (event) => logger.debug('Nouvelle tentative vers Discord', { ...event }),
      });
      clients.set(driveId, client);
    }
    return client;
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
  app.use(securityHeaders(buildContentSecurityPolicy(scriptHashes)));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(fetchMetadataGuard);
  api.use(requireJsonBody);

  api.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      version: APP_VERSION,
      schema: schemaVersion(db),
      encryption: { atRest: true, keySource: keySource ?? null, keyId: cipher.activeKeyId },
    });
  });

  api.get('/session', (req, res) => {
    const token = sessionTokenOf(req);
    res.json({ authenticated: token !== undefined && verifySessionToken(token, config.sessionSecret, now()) });
  });

  // Sans session, seul le petit corps de la connexion est lu.
  api.post('/session', express.json({ limit: '16kb' }), (req, res) => {
    const key = req.ip ?? 'inconnu';
    const waitMs = loginAttempts.blockedFor(key);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
      throw new HttpError('RATE_LIMITED', 'Trop de tentatives : réessayez dans quelques minutes.');
    }
    const password = (req.body as { password?: unknown } | undefined)?.password;
    if (!passwordMatches(password, config.password)) {
      loginAttempts.fail(key);
      logger.warn('Échec de connexion', { ip: key });
      throw new HttpError('BAD_CREDENTIALS', 'Mot de passe incorrect.');
    }
    loginAttempts.reset(key);
    setSessionCookie(req, res, createSessionToken(config.sessionSecret, now() + config.sessionTtlMs), config.sessionTtlMs);
    res.status(204).end();
  });

  api.delete('/session', (_req, res) => {
    clearSessionCookies(res);
    res.status(204).end();
  });

  api.use(requireSession(config.sessionSecret, now));
  // Après chaque morceau, l'interface renvoie la liste complète (~130 octets par morceau) : 16 Mio
  // couvrent environ 130 000 morceaux, soit 1 Tio avec des morceaux de 8 Mio (512 Kio bloquaient à 32 Gio).
  api.use(express.json({ limit: '16mb' }));

  api.get('/config', (_req, res) => {
    const body: ServerConfig = {
      version: APP_VERSION,
      chunkCeilingMib: config.chunkCeilingMib,
      chunkMode: config.chunkMode,
      chunkReprobeDays: config.chunkReprobeDays,
    };
    res.json(body);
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
    res.status(204).end();
  });

  /** L'interface en a besoin pour envoyer et supprimer les morceaux directement auprès de Discord. */
  api.get('/drives/:driveId/credentials', (req, res) => {
    res.json({ webhookUrl: drives.webhookOf(driveParam(req)).url });
  });

  api.get('/drives/:driveId/files', (req, res) => {
    const id = driveParam(req);
    drives.get(id);
    res.json({ files: files.list(id) });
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

  /** Prépare une archive ZIP (dossier ou sélection) ; le navigateur la télécharge ensuite par un lien. */
  api.post('/drives/:driveId/archives', (req, res) => {
    const driveId = driveParam(req);
    drives.get(driveId);
    const ids = readArchiveIds(req.body);
    const roots = selectedRoots(files.list(driveId), ids);
    const name = archiveName(roots, new Date(now()));
    const token = archives.create(driveId, ids, name);
    res.status(201).json({ name, url: `/api/drives/${driveId}/archives/${token}/download` });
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
    const client = clientFor(driveId);
    const items = archiveItems(files, driveId, pending.ids, (fileKey) => ({ client, fetch: fetchImpl, logger, fileKey }), signal);
    const size = await archiveSize(items);
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', contentDisposition(pending.name));
    res.setHeader('Cache-Control', 'no-store');
    if (size !== null) {
      res.setHeader('Content-Length', String(size));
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

  api.use(() => {
    throw new HttpError('NOT_FOUND', 'Ressource introuvable.');
  });

  app.use('/api', api);
  mountWebApp(app, config.webDir, logger);
  app.use(errorHandler(logger));
  return app;
}
