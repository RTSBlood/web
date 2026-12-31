/**
 * Sauvegarde chiffrée de la base sur Discord ; la restauration est dans `restore.ts`.
 *
 * Instantané (VACUUM INTO dans <données>/tmp), chiffrement DBXB, envoi en pièces jointes découpées selon
 * les paliers, puis un petit manifeste JSON en clair, qui sert seulement à retrouver les parties. L'origine de la
 * sauvegarde est prouvée par sa clé, qui dépend d'un secret scellé par la clé maîtresse (format DBXB 2).
 * Un webhook ne sait pas lister ses messages : l'identifiant du dernier manifeste est rangé dans le nom
 * du webhook (« Disbox · <id> »), affiché dans Paramètres et dans les journaux.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  APP_VERSION,
  DiscordError,
  MAX_CHUNK_SIZE,
  MIB,
  chunkPayloadSize,
  initialTierState,
  isSnowflake,
  nextTier,
  tierAccepted,
  tierRejected,
  type DiscordMessage,
  type DiscordWebhookClient,
} from '@disbox/shared';
import { fetchFromCdn, isCdnUrl } from './cdn.ts';
import { encryptBackup, exportKeyring } from './crypto/backup-format.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { schemaVersion } from './db.ts';
import { HttpError } from './errors.ts';
import type { Logger } from './logger.ts';
import { prepareRestore } from './restore.ts';
import { BACKUP_REQUIRED_SETTING, PURGE_SUSPENDED_SETTING, RENAME_WEBHOOK_SETTING, SettingsRepo } from './settings.ts';
import { failureReason, storageProblem, tryWrite } from './storage-errors.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const INTERRUPTED = 'Interrompue par un arrêt du serveur.';
const MANIFEST_FORMAT = 'disbox-backup';
const NAME_PREFIX = 'Disbox · ';
const MAX_CONTENT = 1_900;
/** Plafonds d'une sauvegarde, largement au-dessus de ce que Disbox envoie. */
const MAX_PARTS = 1_000;
const MAX_BACKUP_SIZE = 512 * MIB;
const MAX_MANIFEST_SIZE = MIB;
/** Tables qui ne comptent pas pour savoir si la base a changé depuis la dernière sauvegarde. */
const IGNORED_TABLES = new Set(['backups', 'integrity_reports', 'sessions']);

export interface BackupPart {
  readonly m: string;
  readonly s: number;
  readonly h: string;
}

export interface BackupManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly version: 1;
  readonly createdAt: string;
  readonly app: string;
  readonly schema: number;
  readonly size: number;
  readonly sha256: string;
  readonly parts: readonly BackupPart[];
  readonly previous: string | null;
}

export interface BackupStatus {
  readonly driveId: string;
  readonly createdAt: string;
  readonly manifestId: string | null;
  readonly size: number;
  readonly status: 'running' | 'complete' | 'failed';
  readonly error: string | null;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const isSha256 = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

/** Empreinte du contenu utile de la base (hors historique des sauvegardes) : sert à ne sauvegarder que si elle a changé. */
export function contentFingerprint(db: DatabaseSync): string {
  const hash = createHash('sha256');
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    if (IGNORED_TABLES.has(name)) {
      continue;
    }
    hash.update(`\u0000${name}\u0000`);
    for (const row of db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).iterate()) {
      hash.update(JSON.stringify(row));
    }
  }
  return hash.digest('hex');
}

/** Copie cohérente de la base, lue en mémoire puis effacée (le conteneur n'écrit que sous /data et /tmp). */
export function takeSnapshot(db: DatabaseSync, dataDir: string, now: Date): Buffer {
  const dir = join(dataDir, 'tmp');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `instantane-${stamp(now)}-${process.pid}.db`);
  try {
    db.prepare('VACUUM INTO ?').run(path);
    return readFileSync(path);
  } finally {
    rmSync(path, { force: true });
  }
}

export function formatManifest(manifest: BackupManifest): string {
  return `Disbox — sauvegarde chiffrée de la base (ne pas supprimer)\n\`\`\`json\n${JSON.stringify(manifest)}\n\`\`\``;
}

function isPart(value: unknown): value is BackupPart {
  const part = value as Partial<BackupPart> | null;
  return (
    typeof part === 'object' &&
    part !== null &&
    isSnowflake(part.m) &&
    Number.isSafeInteger(part.s) &&
    (part.s ?? 0) > 0 &&
    (part.s ?? 0) <= MAX_CHUNK_SIZE &&
    isSha256(part.h)
  );
}

function isManifest(value: unknown): value is BackupManifest {
  const manifest = value as Partial<BackupManifest> | null;
  return (
    typeof manifest === 'object' &&
    manifest !== null &&
    manifest.format === MANIFEST_FORMAT &&
    manifest.version === 1 &&
    Array.isArray(manifest.parts) &&
    manifest.parts.length > 0 &&
    (manifest.parts as unknown[]).every(isPart) &&
    isSha256(manifest.sha256)
  );
}

export function parseManifest(text: string): BackupManifest | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return isManifest(value) ? value : null;
  } catch {
    return null;
  }
}

/** Identifiant du dernier manifeste, lu dans le nom du webhook. */
export function manifestIdFromName(name: string | null | undefined): string | null {
  return /Disbox · (\d{17,20})/.exec(name ?? '')?.[1] ?? null;
}

/**
 * Télécharge la pièce jointe d'un message en mémoire ; `null` si sa taille, annoncée par Discord ou constatée
 * pendant la lecture, sort des bornes.
 */
async function downloadAttachment(
  message: DiscordMessage,
  fetchImpl: typeof fetch,
  size: { readonly min: number; readonly max: number },
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const attachment = message.attachments[0];
  if (!attachment || !isCdnUrl(attachment.url)) {
    throw new Error('Pièce jointe de sauvegarde introuvable sur Discord.');
  }
  if (attachment.size < size.min || attachment.size > size.max) {
    return null;
  }
  const response = await fetchFromCdn(fetchImpl, attachment.url, signal ? { signal } : {});
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Le CDN Discord a répondu ${response.status}.`);
  }
  const pieces: Uint8Array[] = [];
  let length = 0;
  for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
    length += piece.length;
    if (length > size.max) {
      return null;
    }
    pieces.push(piece);
  }
  return length < size.min ? null : Buffer.concat(pieces);
}

const totalSize = (manifest: BackupManifest): number => manifest.parts.reduce((total, part) => total + part.s, 0);

const isMissingMessage = (error: unknown): boolean => error instanceof DiscordError && error.kind === 'unknown-message';

/** Lit un manifeste : contenu du message, ou pièce jointe s'il était trop long pour un message. */
async function readManifest(client: DiscordWebhookClient, fetchImpl: typeof fetch, id: string, signal?: AbortSignal): Promise<BackupManifest> {
  const message = await client.getMessage(id, signal);
  const manifest =
    parseManifest(message.content ?? '') ??
    (message.attachments.length > 0
      ? parseManifest((await downloadAttachment(message, fetchImpl, { min: 1, max: MAX_MANIFEST_SIZE }, signal))?.toString('utf8') ?? '')
      : null);
  if (!manifest) {
    throw new Error(`Le message ${id} n’est pas un manifeste de sauvegarde Disbox.`);
  }
  const size = totalSize(manifest);
  if (manifest.parts.length > MAX_PARTS || size > MAX_BACKUP_SIZE) {
    throw new Error(
      `Cette sauvegarde annonce une taille hors limites (${manifest.parts.length} parties, ${Math.ceil(size / MIB)} Mio) : restauration refusée.`,
    );
  }
  return manifest;
}

/**
 * Télécharge une sauvegarde depuis Discord : le manifeste donné, sinon le dernier (nom du webhook).
 * Chaque partie et l'ensemble sont vérifiés par leur SHA-256.
 */
export async function downloadBackup(
  client: DiscordWebhookClient,
  fetchImpl: typeof fetch,
  manifestId?: string | null,
  signal?: AbortSignal,
): Promise<{ data: Buffer; manifest: BackupManifest; manifestId: string }> {
  let id = manifestId ?? null;
  if (!id) {
    id = manifestIdFromName((await client.getInfo(signal)).name);
    if (!id) {
      throw new Error(
        'Aucune sauvegarde trouvée : le nom de ce webhook ne contient pas d’identifiant de manifeste. ' +
          'Indiquez-le (Paramètres → Sauvegardes, ou les journaux du serveur).',
      );
    }
  }
  const manifest = await readManifest(client, fetchImpl, id, signal).catch((error: unknown) => {
    if (!isMissingMessage(error)) {
      throw error;
    }
    throw new HttpError(
      'NOT_FOUND',
      manifestId
        ? `Le manifeste ${id} est introuvable sur ce webhook : vérifiez son identifiant, ou n’en donnez pas pour prendre la dernière sauvegarde.`
        : `La sauvegarde notée dans le nom du webhook (${id}) est introuvable : indiquez le manifeste d’une autre (journaux du serveur).`,
      { cause: error },
    );
  });
  const data = Buffer.allocUnsafe(totalSize(manifest));
  let offset = 0;
  for (const [index, part] of manifest.parts.entries()) {
    const message = await client.getMessage(part.m, signal).catch((error: unknown) => {
      throw isMissingMessage(error) ? new Error(`Partie ${index + 1} de la sauvegarde introuvable sur Discord.`, { cause: error }) : error;
    });
    const bytes = await downloadAttachment(message, fetchImpl, { min: part.s, max: part.s }, signal);
    if (!bytes || sha256(bytes) !== part.h) {
      throw new Error(`Partie ${index + 1} de la sauvegarde altérée ou incomplète.`);
    }
    bytes.copy(data, offset);
    offset += bytes.length;
  }
  if (sha256(data) !== manifest.sha256) {
    throw new Error('Sauvegarde incomplète ou altérée (empreinte globale différente).');
  }
  return { data, manifest, manifestId: id };
}

/**
 * Sauvegardes à retirer, parmi une liste triée de la plus récente à la plus ancienne. Restent : la dernière,
 * toutes celles des dernières 24 heures, puis la plus récente de chaque période, sur `keep` périodes. Une série de
 * sauvegardes à la demande laisse donc en place celles des jours précédents.
 */
export function expiredBackups<T extends { readonly createdAt: string }>(
  backups: readonly T[],
  { keep, periodMs, now }: { readonly keep: number; readonly periodMs: number; readonly now: number },
): T[] {
  const periods = new Set<number>();
  return backups.filter(({ createdAt }, index) => {
    const time = Date.parse(createdAt);
    const period = Math.floor(time / periodMs);
    const latest = !periods.has(period);
    periods.add(period);
    return index > 0 && now - time >= DAY_MS && !(latest && periods.size <= keep);
  });
}

export interface BackupServiceDeps {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
  /** Clé maîtresse, pour relire chaque sauvegarde avant de l'envoyer ; absente de certains tests. */
  readonly masterKey?: Buffer | undefined;
  readonly dataDir: string;
  readonly logger: Logger;
  /** Client Discord du disque, ou `null` si son webhook est inutilisable. */
  readonly clientFor: (driveId: string) => DiscordWebhookClient | null;
  readonly intervalHours: number;
  readonly keep: number;
  readonly chunkCeilingMib: number;
  readonly now?: () => number;
}

/** Sauvegardes : planification, envoi, manifeste, rétention, état. */
export class BackupService {
  readonly #deps: BackupServiceDeps;
  readonly #settings: SettingsRepo;
  readonly #now: () => number;
  readonly #controller = new AbortController();
  /** Échecs que la base n'a pas pu enregistrer (disque plein) : ils restent visibles dans l'état. */
  readonly #unrecorded = new Map<string, BackupStatus>();
  #running: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #first: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: BackupServiceDeps) {
    this.#deps = deps;
    this.#settings = new SettingsRepo(deps.db);
    this.#now = deps.now ?? Date.now;
    // Une sauvegarde « en cours » au démarrage a été interrompue par un arrêt du serveur.
    tryWrite(() => deps.db.prepare("UPDATE backups SET status = 'failed', error = ? WHERE status = 'running'").run(INTERRUPTED));
  }

  get running(): boolean {
    return this.#running !== null;
  }

  get renameWebhook(): boolean {
    return this.#settings.get(RENAME_WEBHOOK_SETTING, true);
  }

  set renameWebhook(value: boolean) {
    this.#settings.set(RENAME_WEBHOOK_SETTING, value);
  }

  /** Première vérification une minute après le démarrage, puis toutes les heures. */
  start(firstDelayMs = 60_000): void {
    if (this.#deps.intervalHours <= 0) {
      return;
    }
    this.#first ??= setTimeout(() => this.launch({ force: false }), firstDelayMs);
    this.#first.unref();
    this.#timer ??= setInterval(() => this.launch({ force: false }), HOUR_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#first) {
      clearTimeout(this.#first);
    }
    if (this.#timer) {
      clearInterval(this.#timer);
    }
    this.#controller.abort();
  }

  /**
   * Sauvegarde tous les disques concernés ; sans `force`, seulement s'il est temps et si la base a changé.
   * Ne rejette jamais : chaque échec est journalisé et se lit dans `lastByDrive`.
   */
  run(options: { force: boolean }): Promise<void> {
    this.#running ??= this.#runAll(options.force)
      .catch((error: unknown) => {
        this.#deps.logger.error('Sauvegarde de la base interrompue', { error });
      })
      .finally(() => {
        this.#running = null;
      });
    return this.#running;
  }

  /** Lance une sauvegarde sans l'attendre. */
  launch(options: { force: boolean }): void {
    this.run(options).catch(() => undefined);
  }

  /** Dernière sauvegarde de chaque disque. */
  lastByDrive(): Map<string, BackupStatus> {
    const rows = this.#deps.db
      .prepare(
        `SELECT drive_id, created_at, manifest_id, size, status, error FROM backups b
         WHERE id = (SELECT max(id) FROM backups WHERE drive_id = b.drive_id)`,
      )
      .all() as { drive_id: string; created_at: string; manifest_id: string | null; size: number; status: BackupStatus['status']; error: string | null }[];
    const recorded = rows.map((row): BackupStatus => {
      const state = { driveId: row.drive_id, createdAt: row.created_at, manifestId: row.manifest_id, size: row.size };
      return row.status === 'running' && !this.running
        ? { ...state, status: 'failed', error: INTERRUPTED }
        : { ...state, status: row.status, error: row.error };
    });
    return new Map([...recorded, ...this.#unrecorded.values()].map((state) => [state.driveId, state]));
  }

  /** Note un échec à la place de la tentative en cours, s'il y en a une ; en mémoire si la base refuse l'écriture. */
  #recordFailure(driveId: string, now: Date, error: unknown): void {
    const { db } = this.#deps;
    const reason = this.#controller.signal.aborted ? INTERRUPTED : failureReason(error);
    const createdAt = now.toISOString();
    try {
      const { changes } = db.prepare("UPDATE backups SET status = 'failed', error = ? WHERE drive_id = ? AND status = 'running'").run(reason, driveId);
      if (Number(changes) === 0) {
        db.prepare("INSERT INTO backups (drive_id, status, created_at, error) VALUES (?, 'failed', ?, ?)").run(driveId, createdAt, reason);
      }
      // Seul le dernier échec est utile : un webhook supprimé en ajouterait un par heure.
      db.prepare("DELETE FROM backups WHERE drive_id = ? AND status = 'failed' AND id < (SELECT max(id) FROM backups WHERE drive_id = ?)").run(driveId, driveId);
      this.#unrecorded.delete(driveId);
    } catch {
      this.#unrecorded.set(driveId, { driveId, createdAt, manifestId: null, size: 0, status: 'failed', error: reason });
    }
  }

  async #runAll(force: boolean): Promise<void> {
    const { db, logger } = this.#deps;
    const drives = db.prepare('SELECT id, chunk_size, chunk_probe_at FROM drives WHERE backup_enabled = 1 ORDER BY created_at').all() as {
      id: string;
      chunk_size: number | null;
      chunk_probe_at: string | null;
    }[];
    if (drives.length === 0) {
      return;
    }
    const now = new Date(this.#now());
    let due = drives;
    let fingerprint: string;
    let sealed: Buffer;
    try {
      fingerprint = contentFingerprint(db);
      due = drives.filter((drive) => force || this.#isDue(drive.id, fingerprint));
      if (due.length === 0) {
        return;
      }
      sealed = this.#seal(now);
    } catch (error) {
      // Rien n'est parti : l'échec vaut pour chaque disque à sauvegarder.
      logger.warn('Échec de la préparation de la sauvegarde de la base', { error });
      due.forEach((drive) => this.#recordFailure(drive.id, now, error));
      return;
    }
    for (const drive of due) {
      if (this.#controller.signal.aborted) {
        return;
      }
      try {
        const manifestId = await this.#backupDrive(drive, sealed, fingerprint, now);
        logger.info('Sauvegarde de la base envoyée sur Discord', { drive: drive.id.slice(0, 12), manifest: manifestId, size: sealed.length });
      } catch (error) {
        logger.warn('Échec de la sauvegarde de la base sur Discord', { drive: drive.id.slice(0, 12), error });
        this.#recordFailure(drive.id, now, error);
      }
    }
  }

  /** Instantané de la base, chiffré, puis relu comme pour une restauration : prêt à partir. */
  #seal(now: Date): Buffer {
    const { db, cipher, dataDir, masterKey } = this.#deps;
    const identity = cipher.backupIdentity;
    if (!identity) {
      throw new Error('trousseau incomplet : redémarrez Disbox');
    }
    const meta = { app: APP_VERSION, schema: schemaVersion(db), createdAt: now.toISOString() };
    const sealed = encryptBackup(takeSnapshot(db, dataDir, now), meta, identity, exportKeyring(db));
    if (sealed.length > MAX_BACKUP_SIZE) {
      throw new Error(`sauvegarde trop grande pour être restaurée (${Math.ceil(sealed.length / MIB)} Mio, ${MAX_BACKUP_SIZE / MIB} au plus)`);
    }
    if (masterKey) {
      try {
        prepareRestore(sealed, { masterKey, dataDir }).discard();
      } catch (error) {
        if (storageProblem(error) !== null) {
          throw error;
        }
        throw new Error(`la sauvegarde ne se relit pas : ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    return sealed;
  }

  #isDue(driveId: string, fingerprint: string): boolean {
    const last = this.#deps.db
      .prepare("SELECT created_at, content_sha256 FROM backups WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
      .get(driveId) as { created_at: string; content_sha256: string } | undefined;
    // Une sauvegarde neuve est attendue depuis cette date (nouveau format, nouveau trousseau) : sans délai.
    if (!last || last.created_at < this.#settings.get(BACKUP_REQUIRED_SETTING, '')) {
      return true;
    }
    const age = this.#now() - Date.parse(last.created_at);
    return age >= this.#deps.intervalHours * HOUR_MS && last.content_sha256 !== fingerprint;
  }

  async #backupDrive(
    drive: { id: string; chunk_size: number | null; chunk_probe_at: string | null },
    sealed: Buffer,
    fingerprint: string,
    now: Date,
  ): Promise<string> {
    const { db } = this.#deps;
    const client = this.#deps.clientFor(drive.id);
    if (!client) {
      throw new Error('webhook du disque inutilisable');
    }
    const record = db
      .prepare("INSERT INTO backups (drive_id, status, created_at, size, content_sha256) VALUES (?, 'running', ?, ?, ?)")
      .run(drive.id, now.toISOString(), sealed.length, fingerprint);
    this.#unrecorded.delete(drive.id);
    const backupId = Number(record.lastInsertRowid);
    const sent: string[] = [];
    let manifestId: string;
    try {
      const parts = await this.#upload(client, drive, sealed, now, sent);
      const previous = db
        .prepare("SELECT manifest_id FROM backups WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
        .get(drive.id) as { manifest_id: string } | undefined;
      const manifest: BackupManifest = {
        format: MANIFEST_FORMAT,
        version: 1,
        createdAt: now.toISOString(),
        app: APP_VERSION,
        schema: schemaVersion(db),
        size: sealed.length,
        sha256: sha256(sealed),
        parts,
        previous: previous?.manifest_id ?? null,
      };
      const text = formatManifest(manifest);
      const message =
        text.length <= MAX_CONTENT
          ? await client.sendMessage(text, this.#controller.signal)
          : await client.sendFile('disbox-manifeste.json', new Blob([JSON.stringify(manifest)]), this.#controller.signal);
      sent.push(message.id);
      db.prepare("UPDATE backups SET status = 'complete', manifest_id = ?, parts = ? WHERE id = ?").run(
        message.id,
        JSON.stringify(parts.map((part) => part.m)),
        backupId,
      );
      manifestId = message.id;
    } catch (error) {
      for (const id of sent) {
        await client.deleteMessage(id).catch(() => undefined);
      }
      throw error;
    }
    // La sauvegarde est complète et enregistrée : une erreur à partir d'ici ne doit pas l'effacer.
    if (this.renameWebhook) {
      // Seul moyen de retrouver la sauvegarde avec la seule URL du webhook.
      await client.rename(`${NAME_PREFIX}${manifestId}`, this.#controller.signal).catch((error: unknown) => {
        this.#deps.logger.warn('Renommage du webhook impossible', { drive: drive.id.slice(0, 12), error });
      });
    }
    await this.#prune(drive.id, client).catch((error: unknown) => {
      this.#deps.logger.warn('Nettoyage des anciennes sauvegardes impossible', { drive: drive.id.slice(0, 12), error });
    });
    return manifestId;
  }

  /** Envoie la sauvegarde en parties, à la taille du palier accepté par Discord. */
  async #upload(
    client: DiscordWebhookClient,
    drive: { chunk_size: number | null; chunk_probe_at: string | null },
    sealed: Buffer,
    now: Date,
    sent: string[],
  ): Promise<BackupPart[]> {
    let state = initialTierState({
      learned: { chunkSize: drive.chunk_size, probedAt: drive.chunk_probe_at },
      ceilingMib: this.#deps.chunkCeilingMib,
      reprobeDays: 0,
      now: this.#now(),
    });
    const parts: BackupPart[] = [];
    for (let offset = 0, index = 1; offset < sealed.length; ) {
      const next = nextTier(state);
      state = next.state;
      const bytes = sealed.subarray(offset, offset + chunkPayloadSize(next.tier));
      let message: DiscordMessage;
      try {
        message = await client.sendFile(`disbox-sauvegarde-${stamp(now)}-${index}.bin`, new Blob([bytes]), this.#controller.signal);
      } catch (error) {
        if (error instanceof DiscordError && error.kind === 'payload-too-large') {
          const rejection = tierRejected(state, next.tier);
          if (rejection.exhausted) {
            throw error;
          }
          state = rejection.state;
          continue;
        }
        throw error;
      }
      sent.push(message.id);
      state = tierAccepted(state, next.tier);
      parts.push({ m: message.id, s: bytes.length, h: sha256(bytes) });
      offset += bytes.length;
      index += 1;
    }
    return parts;
  }

  /** Supprime de Discord (au mieux) les sauvegardes qui ne sont plus à garder ; aucune tant que les suppressions sont suspendues. */
  async #prune(driveId: string, client: DiscordWebhookClient): Promise<void> {
    const { db, keep, intervalHours } = this.#deps;
    if (this.#settings.get<string | null>(PURGE_SUSPENDED_SETTING, null) !== null) {
      return;
    }
    const complete = db
      .prepare("SELECT id, manifest_id, parts, created_at AS createdAt FROM backups WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC")
      .all(driveId) as { id: number; manifest_id: string | null; parts: string; createdAt: string }[];
    const periodMs = (intervalHours > 0 ? intervalHours : 24) * HOUR_MS;
    for (const backup of expiredBackups(complete, { keep, periodMs, now: this.#now() })) {
      const ids = [...(JSON.parse(backup.parts) as string[]), ...(backup.manifest_id ? [backup.manifest_id] : [])];
      for (const id of ids) {
        await client.deleteMessage(id).catch(() => undefined);
      }
      db.prepare('DELETE FROM backups WHERE id = ?').run(backup.id);
    }
    // Les échecs anciens n'apportent plus rien.
    db.prepare("DELETE FROM backups WHERE drive_id = ? AND status <> 'complete' AND id < (SELECT ifnull(max(id), 0) FROM backups WHERE drive_id = ?)").run(
      driveId,
      driveId,
    );
  }
}
