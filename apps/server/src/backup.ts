/**
 * Sauvegarde chiffrée de la base sur Discord et restauration.
 *
 * Instantané (VACUUM INTO dans <données>/tmp), chiffrement DBXB, envoi en pièces jointes découpées selon
 * les paliers, puis un petit manifeste JSON en clair, qui sert seulement à retrouver les parties. L'origine de la
 * sauvegarde est prouvée par sa clé, qui dépend d'un secret scellé par la clé maîtresse (format DBXB 2).
 * Un webhook ne sait pas lister ses messages : l'identifiant du dernier manifeste est rangé dans le nom
 * du webhook (« Disbox · <id> »), affiché dans Paramètres et dans les journaux.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import {
  APP_VERSION,
  DISCORD_CDN_HOSTS,
  DiscordError,
  chunkPayloadSize,
  initialTierState,
  nextTier,
  tierAccepted,
  tierRejected,
  type DiscordMessage,
  type DiscordWebhookClient,
} from '@disbox/shared';
import { decryptBackup, encryptBackup, exportKeyring } from './crypto/backup-format.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { schemaVersion } from './db.ts';
import type { Logger } from './logger.ts';
import { RENAME_WEBHOOK_SETTING, SettingsRepo } from './settings.ts';

const MANIFEST_FORMAT = 'disbox-backup';
const NAME_PREFIX = 'Disbox · ';
const MAX_CONTENT = 1_900;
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
  return typeof part === 'object' && part !== null && typeof part.m === 'string' && Number.isSafeInteger(part.s) && typeof part.h === 'string';
}

function isManifest(value: unknown): value is BackupManifest {
  const manifest = value as Partial<BackupManifest> | null;
  return (
    typeof manifest === 'object' &&
    manifest !== null &&
    manifest.format === MANIFEST_FORMAT &&
    Array.isArray(manifest.parts) &&
    (manifest.parts as unknown[]).every(isPart) &&
    typeof manifest.sha256 === 'string'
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

async function downloadAttachment(message: DiscordMessage, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Buffer> {
  const attachment = message.attachments[0];
  if (!attachment || !DISCORD_CDN_HOSTS.includes(new URL(attachment.url).hostname)) {
    throw new Error('Pièce jointe de sauvegarde introuvable sur Discord.');
  }
  const response = await fetchImpl(attachment.url, signal ? { signal } : {});
  if (!response.ok) {
    throw new Error(`Le CDN Discord a répondu ${response.status}.`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Lit un manifeste : contenu du message, ou pièce jointe s'il était trop long pour un message. */
async function readManifest(client: DiscordWebhookClient, fetchImpl: typeof fetch, id: string, signal?: AbortSignal): Promise<BackupManifest> {
  const message = await client.getMessage(id, signal);
  const manifest =
    parseManifest(message.content ?? '') ??
    (message.attachments.length > 0 ? parseManifest((await downloadAttachment(message, fetchImpl, signal)).toString('utf8')) : null);
  if (!manifest) {
    throw new Error(`Le message ${id} n’est pas un manifeste de sauvegarde Disbox.`);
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
  const manifest = await readManifest(client, fetchImpl, id, signal);
  const parts: Buffer[] = [];
  for (const [index, part] of manifest.parts.entries()) {
    const bytes = await downloadAttachment(await client.getMessage(part.m, signal), fetchImpl, signal);
    if (bytes.length !== part.s || sha256(bytes) !== part.h) {
      throw new Error(`Partie ${index + 1} de la sauvegarde altérée ou incomplète.`);
    }
    parts.push(bytes);
  }
  const data = Buffer.concat(parts);
  if (sha256(data) !== manifest.sha256) {
    throw new Error('Sauvegarde incomplète ou altérée (empreinte globale différente).');
  }
  return { data, manifest, manifestId: id };
}

/** Vérifie une base restaurée (fichier) : intégrité SQLite et schéma pris en charge. */
export function checkRestoredFile(path: string, maxSchema: number): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error('La base restaurée ne passe pas le contrôle d’intégrité SQLite.');
    }
    const version = schemaVersion(db);
    if (version > maxSchema) {
      throw new Error(`Sauvegarde créée par une version plus récente de Disbox (schéma ${version}) : mettez Disbox à jour.`);
    }
    if (version < 3) {
      throw new Error(`Schéma ${version} inattendu pour une sauvegarde Disbox 3.`);
    }
    return version;
  } finally {
    db.close();
  }
}

/**
 * Déchiffre une sauvegarde et la copie dans la base `targetPath` (API de sauvegarde de SQLite : écriture
 * transactionnelle, visible des connexions déjà ouvertes). Renvoie le schéma restauré.
 */
export async function restoreInto(data: Buffer, secret: Buffer, targetPath: string, dataDir: string, maxSchema: number): Promise<number> {
  const { database } = decryptBackup(data, secret);
  const dir = join(dataDir, 'tmp');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `restauration-${stamp(new Date())}-${process.pid}.db`);
  writeFileSync(path, database, { mode: 0o600 });
  try {
    const version = checkRestoredFile(path, maxSchema);
    const source = new DatabaseSync(path, { readOnly: true });
    try {
      await sqliteBackup(source, targetPath);
    } finally {
      source.close();
    }
    return version;
  } finally {
    rmSync(path, { force: true });
  }
}

export interface BackupServiceDeps {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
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
  #running: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #first: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: BackupServiceDeps) {
    this.#deps = deps;
    this.#settings = new SettingsRepo(deps.db);
    this.#now = deps.now ?? Date.now;
    // Une sauvegarde « en cours » au démarrage a été interrompue par un arrêt du serveur.
    deps.db.prepare("UPDATE backups SET status = 'failed', error = 'Interrompue par un arrêt du serveur.' WHERE status = 'running'").run();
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
    this.#first ??= setTimeout(() => void this.run({ force: false }), firstDelayMs);
    this.#first.unref();
    this.#timer ??= setInterval(() => void this.run({ force: false }), 3_600_000);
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

  /** Sauvegarde tous les disques concernés ; sans `force`, seulement s'il est temps et si la base a changé. */
  run(options: { force: boolean }): Promise<void> {
    this.#running ??= this.#runAll(options.force).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** Dernière sauvegarde de chaque disque. */
  lastByDrive(): Map<string, BackupStatus> {
    const rows = this.#deps.db
      .prepare(
        `SELECT drive_id, created_at, manifest_id, size, status, error FROM backups b
         WHERE id = (SELECT max(id) FROM backups WHERE drive_id = b.drive_id)`,
      )
      .all() as { drive_id: string; created_at: string; manifest_id: string | null; size: number; status: BackupStatus['status']; error: string | null }[];
    return new Map(
      rows.map((row) => [
        row.drive_id,
        { driveId: row.drive_id, createdAt: row.created_at, manifestId: row.manifest_id, size: row.size, status: row.status, error: row.error },
      ]),
    );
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
    const fingerprint = contentFingerprint(db);
    const due = drives.filter((drive) => force || this.#isDue(drive.id, fingerprint));
    if (due.length === 0) {
      return;
    }
    const identity = this.#deps.cipher.backupIdentity;
    if (!identity) {
      throw new Error('trousseau incomplet : redémarrez Disbox');
    }
    const now = new Date(this.#now());
    const sealed = encryptBackup(
      takeSnapshot(db, this.#deps.dataDir, now),
      { app: APP_VERSION, schema: schemaVersion(db), createdAt: now.toISOString() },
      identity,
      exportKeyring(db),
    );
    for (const drive of due) {
      if (this.#controller.signal.aborted) {
        return;
      }
      try {
        const manifestId = await this.#backupDrive(drive, sealed, fingerprint, now);
        logger.info('Sauvegarde de la base envoyée sur Discord', { drive: drive.id.slice(0, 12), manifest: manifestId, size: sealed.length });
      } catch (error) {
        logger.warn('Échec de la sauvegarde de la base sur Discord', { drive: drive.id.slice(0, 12), error });
      }
    }
  }

  #isDue(driveId: string, fingerprint: string): boolean {
    const last = this.#deps.db
      .prepare("SELECT created_at, content_sha256 FROM backups WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
      .get(driveId) as { created_at: string; content_sha256: string } | undefined;
    if (!last) {
      return true;
    }
    const age = this.#now() - Date.parse(last.created_at);
    return age >= this.#deps.intervalHours * 3_600_000 && last.content_sha256 !== fingerprint;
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
      const reason = error instanceof Error ? error.message : String(error);
      db.prepare("UPDATE backups SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), backupId);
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

  /** Ne garde que les dernières sauvegardes ; les plus anciennes sont supprimées de Discord (au mieux). */
  async #prune(driveId: string, client: DiscordWebhookClient): Promise<void> {
    const { db, keep } = this.#deps;
    const old = db
      .prepare("SELECT id, manifest_id, parts FROM backups WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC LIMIT -1 OFFSET ?")
      .all(driveId, keep) as { id: number; manifest_id: string | null; parts: string }[];
    for (const backup of old) {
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
