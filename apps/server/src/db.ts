import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nextAvailableName, normalizeName, parseChunks, validateStoredName, type FileType } from '@disbox/shared';
import type { KeyProvider } from './crypto/at-rest.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { FIRST_KEYRING_SCHEMA, hasKeyring } from './crypto/keyring.ts';
import { MasterKeyError, WrongMasterKeyError } from './crypto/master-key.ts';
import { findPlainValues, sealPlainValues } from './encrypt-database.ts';
import { BACKUP_REQUIRED_SETTING, PASSKEY_REVIEW_SETTING, REWRITE_SETTING, SettingsRepo } from './settings.ts';
import { isDamagedDatabase } from './storage-errors.ts';
import { rollback } from './transaction.ts';

const CREATE_FILES = `
CREATE TABLE files (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  parent_id INTEGER REFERENCES files (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('file', 'directory')),
  size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  content TEXT,
  status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'uploading', 'deleting')),
  source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const CREATE_INDEXES = `
CREATE INDEX IF NOT EXISTS files_by_parent ON files (user_id, parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS files_unique_name ON files (user_id, ifnull(parent_id, 0), name);`;

const CREATE_NAME_HMAC_INDEX =
  'CREATE UNIQUE INDEX IF NOT EXISTS files_unique_name_hmac ON files (user_id, ifnull(parent_id, 0), name_hmac)';

const CREATE_SESSIONS = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  seal TEXT NOT NULL
)`;

const CREATE_DRIVES = `
CREATE TABLE IF NOT EXISTS drives (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  chunk_size INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

/** Ligne telle que l'écrivait Disbox d'origine : aucun champ n'est garanti. */
export interface LegacyRow {
  readonly id?: unknown;
  readonly user_id?: unknown;
  readonly parent_id?: unknown;
  readonly name?: unknown;
  readonly type?: unknown;
  readonly size?: unknown;
  readonly content?: unknown;
  readonly created_at?: unknown;
  readonly updated_at?: unknown;
}

export interface NormalizedRow {
  readonly id: number;
  readonly userId: string;
  parentId: number | null;
  name: string;
  readonly type: FileType;
  readonly size: number;
  readonly content: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function usableContent(content: unknown): string | null {
  if (typeof content !== 'string') {
    return null;
  }
  try {
    parseChunks(content);
    return content;
  } catch {
    return null;
  }
}

function usableName(raw: unknown, id: number): string {
  const name = typeof raw === 'string' ? normalizeName(raw).replaceAll('/', '_').slice(0, 255) : '';
  return validateStoredName(name) === null ? name : `sans-nom-${id}`;
}

/**
 * Rend cohérentes des données de Disbox d'origine : parents disparus ou non-dossiers,
 * cycles créés par un déplacement, homonymes, champs manquants. Renvoie les lignes
 * dans un ordre où chaque parent précède ses enfants.
 */
export function normalizeLegacyRows(rows: readonly LegacyRow[], now: string): NormalizedRow[] {
  const byId = new Map<number, NormalizedRow>();
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0 || typeof row.user_id !== 'string' || row.user_id === '') {
      continue;
    }
    const type: FileType = row.type === 'directory' ? 'directory' : 'file';
    const size = Number(row.size);
    const createdAt = typeof row.created_at === 'string' && row.created_at !== '' ? row.created_at : now;
    const parentId = row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id);
    byId.set(id, {
      id,
      userId: row.user_id,
      parentId: Number.isSafeInteger(parentId) ? parentId : null,
      name: usableName(row.name, id),
      type,
      size: type === 'file' && Number.isSafeInteger(size) && size >= 0 ? size : 0,
      content: type === 'file' ? usableContent(row.content) : null,
      createdAt,
      updatedAt: typeof row.updated_at === 'string' && row.updated_at !== '' ? row.updated_at : createdAt,
    });
  }

  for (const row of byId.values()) {
    if (row.parentId === null) {
      continue;
    }
    const parent = byId.get(row.parentId);
    if (!parent || parent.type !== 'directory' || parent.userId !== row.userId || parent.id === row.id) {
      row.parentId = null;
    }
  }

  // Un dossier déplacé dans son propre sous-dossier formait un cycle invisible : on le rattache à la racine.
  for (const row of byId.values()) {
    const seen = new Set<number>();
    let current: NormalizedRow | undefined = row;
    while (current && current.parentId !== null) {
      if (seen.has(current.id)) {
        current.parentId = null;
        break;
      }
      seen.add(current.id);
      current = byId.get(current.parentId);
    }
  }

  const byParent = Map.groupBy(byId.values(), (row) => `${row.userId}\u0000${row.parentId ?? 0}`);
  const ordered: NormalizedRow[] = [];
  const visit = (siblings: readonly NormalizedRow[]): void => {
    const taken = new Set<string>();
    for (const row of siblings.toSorted((a, b) => a.id - b.id)) {
      row.name = nextAvailableName(row.name, taken);
      taken.add(row.name);
      ordered.push(row);
    }
    for (const row of siblings) {
      if (row.type === 'directory') {
        visit(byParent.get(`${row.userId}\u0000${row.id}`) ?? []);
      }
    }
  };
  const roots = Map.groupBy(
    [...byId.values()].filter((row) => row.parentId === null),
    (row) => row.userId,
  );
  for (const siblings of roots.values()) {
    visit(siblings);
  }
  return ordered;
}

/** Erreur de migration : la base est restée identique, le serveur doit s'arrêter. */
export class MigrationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

export interface MigrationStats {
  /** Lignes converties ou réparées. */
  converted: number;
  /** Valeurs chiffrées. */
  encrypted: number;
}

export interface MigrationContext {
  readonly db: DatabaseSync;
  /** Horodatage ISO commun à toute la migration. */
  readonly now: string;
  readonly stats: MigrationStats;
  /** À appeler après chaque ligne écrite : permet d'injecter une panne dans les tests. */
  row(): void;
  /** Vérification exécutée après toutes les étapes, avant `COMMIT` ; lever une erreur annule tout. */
  check(label: string, verify: () => void): void;
  /**
   * Travail exécuté après `COMMIT`, hors transaction (réécriture du fichier, par exemple). La base est
   * alors déjà migrée et valide : un échec donne un avertissement, jamais un arrêt.
   */
  afterCommit(label: string, run: () => void): void;
  /** Chiffreur de la base (crée le trousseau au besoin, dans la transaction). */
  cipher(): FieldCipher;
  /** Authentifie les lignes du trousseau avec la clé maîtresse ; renvoie le nombre de lignes complétées. */
  bindKeyring(): number;
}

export interface MigrationStep {
  /** Valeur de `PRAGMA user_version` une fois l'étape appliquée. */
  readonly version: number;
  readonly description: string;
  up(context: MigrationContext): void;
}

function migrateLegacyFiles(context: MigrationContext): void {
  const { db } = context;
  const rows = db.prepare('SELECT * FROM files').all() as LegacyRow[];
  const normalized = normalizeLegacyRows(rows, context.now);
  db.exec('ALTER TABLE files RENAME TO files_legacy');
  db.exec(CREATE_FILES);
  const insert = db.prepare(
    `INSERT INTO files (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', NULL, ?, ?)`,
  );
  for (const row of normalized) {
    insert.run(row.id, row.userId, row.parentId, row.name, row.type, row.size, row.content, row.createdAt, row.updatedAt);
    context.stats.converted += 1;
    context.row();
  }
  db.exec('DROP TABLE files_legacy');
  context.check("nombre d'éléments de la base d'origine", () => {
    const { total } = db.prepare('SELECT count(*) AS total FROM files').get() as { total: number };
    if (total !== normalized.length) {
      throw new Error(`${total} éléments au lieu de ${normalized.length}`);
    }
  });
}

/** Scelle les clés d'accès déjà enregistrées ; l'utilisateur sera invité à en relire la liste. */
function sealPasskeys(context: MigrationContext, cipher: FieldCipher): void {
  const { db } = context;
  const rows = db.prepare('SELECT id, public_key FROM passkeys').all() as { id: string; public_key: string }[];
  if (rows.length === 0) {
    return;
  }
  const update = db.prepare('UPDATE passkeys SET public_key = ? WHERE id = ?');
  for (const { id, public_key: publicKey } of rows) {
    update.run(cipher.encrypt('passkeys', 'public_key', id, publicKey), id);
    context.stats.encrypted += 1;
    context.row();
  }
  new SettingsRepo(db).set(PASSKEY_REVIEW_SETTING, true);
  context.check('clés d’accès relues à l’identique', () => {
    const read = db.prepare('SELECT public_key FROM passkeys WHERE id = ?');
    for (const { id, public_key: publicKey } of rows) {
      const stored = read.get(id) as { public_key: string } | undefined;
      if (!stored || cipher.decrypt('passkeys', 'public_key', id, stored.public_key) !== publicKey) {
        throw new Error('une clé d’accès ne se relit pas à l’identique');
      }
    }
  });
}

/**
 * Étapes de migration, dans l'ordre. Chaque étape amène la base à `version` ; toutes les étapes
 * en attente s'exécutent dans une seule transaction.
 *
 * - 2 : création du schéma v2, ou conversion d'une base de Disbox d'origine (identifiants conservés,
 *       parents disparus, cycles et homonymes réparés).
 * - 3 : chiffrement au repos (A1). Table `keyring` ; colonne `files.name_hmac` (HMAC du nom normalisé)
 *       qui remplace le nom dans l'index d'unicité ; chiffrement de `drives.name`, `drives.webhook_url`,
 *       `files.name`, `files.content`, `files.source`. Restent en clair (nécessaires au SQL) : `id`,
 *       `user_id` (SHA-256 du webhook), `parent_id`, `type`, `size`, `status`, dates, `chunk_size`.
 * - 4 : colonnes v3 des disques et des fichiers. `drives.chunk_probe_at` (date de détection du palier ;
 *       NULL : les tailles apprises avant la v3 sont à re-tester), `drives.encrypt_content` (chiffrer les
 *       nouveaux fichiers, activé par défaut), `drives.backup_enabled` (sauvegarde de la base sur ce disque,
 *       activée par défaut), `files.file_key` (clé du fichier chiffrée, NULL : contenu en clair sur Discord).
 * - 5 : corbeille. `files.deleted_at` (date de mise à la corbeille), `files.trash_root` (élément supprimé
 *       par l'utilisateur : tout son sous-arbre porte cette valeur), `files.original_parent_id` (dossier
 *       d'origine de la racine, détachée de son parent pour qu'aucune suppression en cascade ne l'emporte).
 *       L'unicité des noms ne porte plus que sur les éléments hors corbeille. Les suppressions
 *       interrompues de la v2 (statut `deleting`) passent à la corbeille, purge en cours.
 * - 6 : sauvegardes sur Discord. Table `backups` (une ligne par sauvegarde et par disque : manifeste,
 *       parties, taille, empreinte du contenu, état, erreur) et table `settings` (réglages de l'instance).
 * - 7 : vérification d'intégrité. Table `integrity_reports` (disque, mode, état, avancement, problèmes
 *       repérés par identifiant de fichier et numéro de morceau : aucun nom en clair).
 * - 8 : connexion par passkey. Table `passkeys` (identifiant d'identifiant en base64url, clé publique,
 *       compteur, transports, nom, AAGUID, sauvegardée ou non, dates de création et de dernier usage).
 * - 9 : base authentifiée. Chaque ligne de `keyring` porte la preuve de son intégrité, scellée avec ses
 *       clés privées. Table `sessions` : SHA-256 du jeton, libellé d'appareil, dates, sceau de la ligne.
 *       `passkeys.public_key` est scellée comme les autres valeurs (liée à l'identifiant de la clé).
 */
export const MIGRATIONS: readonly MigrationStep[] = [
  {
    version: 2,
    description: "schéma v2 (conversion d'une base de Disbox d'origine)",
    up(context) {
      const hasFiles =
        context.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get() !== undefined;
      if (hasFiles) {
        migrateLegacyFiles(context);
      } else {
        context.db.exec(CREATE_FILES);
      }
      context.db.exec(CREATE_INDEXES);
      context.db.exec(CREATE_DRIVES);
    },
  },
  {
    version: 3,
    description: 'chiffrement au repos des webhooks, des noms et des listes de morceaux',
    up(context) {
      const { db } = context;
      const cipher = context.cipher();
      const counts = (): string => JSON.stringify(db.prepare('SELECT (SELECT count(*) FROM files) AS files, (SELECT count(*) FROM drives) AS drives').get());
      const before = counts();
      db.exec('ALTER TABLE files ADD COLUMN name_hmac TEXT');
      db.exec('DROP INDEX IF EXISTS files_unique_name');
      const result = sealPlainValues(db, cipher, {
        allPlain: true,
        row: () => context.row(),
        check: (label, verify) => context.check(label, verify),
      });
      context.stats.encrypted += result.encrypted;
      context.stats.converted += result.renamed;
      db.exec(CREATE_NAME_HMAC_INDEX);
      context.check('nombre de disques et de fichiers', () => {
        const after = counts();
        if (after !== before) {
          throw new Error(`${after} au lieu de ${before}`);
        }
      });
    },
  },
  {
    version: 4,
    description: 'paliers de morceaux, chiffrement du contenu et sauvegardes (colonnes des disques et des fichiers)',
    up(context) {
      context.db.exec(`
        ALTER TABLE drives ADD COLUMN chunk_probe_at TEXT;
        ALTER TABLE drives ADD COLUMN encrypt_content INTEGER NOT NULL DEFAULT 1 CHECK (encrypt_content IN (0, 1));
        ALTER TABLE drives ADD COLUMN backup_enabled INTEGER NOT NULL DEFAULT 1 CHECK (backup_enabled IN (0, 1));
        ALTER TABLE files ADD COLUMN file_key TEXT;`);
    },
  },
  {
    version: 5,
    description: 'corbeille',
    up(context) {
      const { db } = context;
      db.exec(`
        ALTER TABLE files ADD COLUMN deleted_at TEXT;
        ALTER TABLE files ADD COLUMN trash_root INTEGER;
        ALTER TABLE files ADD COLUMN original_parent_id INTEGER;
        DROP INDEX IF EXISTS files_unique_name_hmac;
        CREATE UNIQUE INDEX files_unique_name_hmac ON files (user_id, ifnull(parent_id, 0), name_hmac) WHERE deleted_at IS NULL;
        CREATE INDEX files_in_trash ON files (user_id, trash_root) WHERE deleted_at IS NOT NULL;`);
      const moved = db
        .prepare(
          `UPDATE files SET deleted_at = ?, trash_root = id, original_parent_id = parent_id, parent_id = NULL
           WHERE status = 'deleting'`,
        )
        .run(context.now);
      context.stats.converted += Number(moved.changes);
    },
  },
  {
    version: 6,
    description: 'sauvegardes chiffrées sur Discord et réglages',
    up(context) {
      context.db.exec(`
        CREATE TABLE backups (
          id INTEGER PRIMARY KEY,
          drive_id TEXT NOT NULL,
          manifest_id TEXT,
          parts TEXT NOT NULL DEFAULT '[]',
          size INTEGER NOT NULL DEFAULT 0,
          content_sha256 TEXT,
          status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
          error TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX backups_by_drive ON backups (drive_id, created_at);
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );`);
    },
  },
  {
    version: 7,
    description: 'rapports de vérification d’intégrité',
    up(context) {
      context.db.exec(`
        CREATE TABLE integrity_reports (
          id INTEGER PRIMARY KEY,
          drive_id TEXT NOT NULL,
          deep INTEGER NOT NULL CHECK (deep IN (0, 1)),
          status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'cancelled', 'interrupted', 'failed')),
          checked_files INTEGER NOT NULL DEFAULT 0,
          total_files INTEGER NOT NULL DEFAULT 0,
          checked_chunks INTEGER NOT NULL DEFAULT 0,
          total_chunks INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          problems TEXT NOT NULL DEFAULT '[]',
          error TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX integrity_by_drive ON integrity_reports (drive_id, id);`);
    },
  },
  {
    version: 8,
    description: 'connexion par passkey',
    up(context) {
      context.db.exec(`
        CREATE TABLE passkeys (
          id TEXT PRIMARY KEY,
          public_key TEXT NOT NULL,
          counter INTEGER NOT NULL DEFAULT 0,
          transports TEXT NOT NULL DEFAULT '[]',
          name TEXT NOT NULL,
          aaguid TEXT,
          backed_up INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );`);
    },
  },
  {
    version: 9,
    description: 'base authentifiée et sessions',
    up(context) {
      // Le chiffreur d'abord : le trousseau n'a pas encore sa forme définitive.
      const cipher = context.cipher();
      context.bindKeyring();
      context.row();
      context.db.exec(CREATE_SESSIONS);
      sealPasskeys(context, cipher);
      if (!isEmptyInstallation(context.db)) {
        // Le format des sauvegardes change avec ce schéma : la prochaine part dès la première vérification.
        new SettingsRepo(context.db).set(BACKUP_REQUIRED_SETTING, context.now);
      }
    },
  },
];

export const SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;

export interface MigrateOptions {
  /** Dossier des copies de sécurité ; `null` : pas de copie (base en mémoire). */
  readonly backupDir?: string | null;
  /** Tests : panne simulée après N lignes écrites. */
  readonly faultAfter?: number;
  /** Tests : remplace la copie `VACUUM INTO`. */
  readonly backup?: (db: DatabaseSync, target: string) => void;
  /** Tests : remplace la réécriture du fichier (`VACUUM`). */
  readonly rewrite?: (db: DatabaseSync) => void;
  readonly now?: () => Date;
  /** Étapes à appliquer (tests) ; `MIGRATIONS` par défaut. */
  readonly steps?: readonly MigrationStep[];
  /** Fournisseur de clés, obligatoire pour l'étape 3 et les suivantes. */
  readonly keys?: KeyProvider;
}

export interface MigrationReport {
  readonly from: number;
  readonly to: number;
  /** Copie de la base d'avant migration (chiffrée si elle l'était : schéma 3 et suivants), ou `null` pour une base neuve. */
  readonly backupPath: string | null;
  readonly stats: MigrationStats;
  /** Travaux d'après-validation qui ont échoué : la base est migrée et utilisable malgré tout. */
  readonly warnings: readonly string[];
}

export function schemaVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/** Schéma d'une base fermée, lu dans l'en-tête du fichier sans l'ouvrir ; `null` si ce n'est pas une base SQLite. */
export function fileSchemaVersion(path: string): number | null {
  const header = Buffer.alloc(100);
  const file = openSync(path, 'r');
  try {
    readSync(file, header, 0, header.length, 0);
  } finally {
    closeSync(file);
  }
  return header.toString('latin1', 0, 16) === 'SQLite format 3\u0000' ? header.readUInt32BE(60) : null;
}

/** Les valeurs sensibles d'une base de ce schéma sont chiffrées. */
export function isEncryptedSchema(schema: number | null): boolean {
  return schema !== null && schema >= FIRST_KEYRING_SCHEMA;
}

/** Ce qu'il faut savoir d'une copie de la base avant de la garder ou de la supprimer. */
export function copyNotice(schema: number | null): string {
  return isEncryptedSchema(schema)
    ? 'Elle est chiffrée comme la base dont elle vient : supprimez-la'
    : "Elle n'est pas chiffrée (elle contient les webhooks en clair) : supprimez-la";
}

function isEmptyDatabase(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get() === undefined;
}

function timestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function vacuumInto(db: DatabaseSync, target: string): void {
  db.prepare('VACUUM INTO ?').run(target);
}

/** Chemin encore libre pour une copie de la base : `disbox-avant-<motif>-<date>.db`. */
function freeCopyPath(directory: string, reason: string, date: Date): string {
  const base = join(directory, `disbox-avant-${reason}-${timestamp(date)}`);
  let path = `${base}.db`;
  // Deux démarrages dans la même seconde (redémarrage automatique après un échec) : nom suivant.
  for (let index = 2; existsSync(path); index += 1) {
    path = `${base}-${index}.db`;
  }
  return path;
}

/** Écrit une copie de la base ; une copie restée incomplète (disque plein) est retirée, pour ne pas passer pour bonne. */
function writeCopy(db: DatabaseSync, path: string, copy: (db: DatabaseSync, target: string) => void): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    copy(db, path);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

/** Copie de sécurité, dans `backups/`, avant une commande qui modifie ou remplace la base ; renvoie son chemin. */
export function copyDatabase(db: DatabaseSync, dataDir: string, reason: string): string {
  const path = freeCopyPath(join(dataDir, 'backups'), reason, new Date());
  writeCopy(db, path, vacuumInto);
  return path;
}

/**
 * Pour une commande qui demande que Disbox soit arrêté : quitte le mode WAL, ce que SQLite n'accepte que si aucun
 * autre programme n'a la base ouverte.
 */
export function requireExclusiveUse(db: DatabaseSync): void {
  const SQLITE_BUSY = 5;
  let mode: string | undefined;
  db.exec('PRAGMA busy_timeout = 0');
  try {
    ({ journal_mode: mode } = db.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode: string });
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) {
      throw error;
    }
  }
  if (mode !== 'delete') {
    throw new MasterKeyError(
      'La base est utilisée par un autre programme : arrêtez Disbox (docker compose stop disbox), puis recommencez. Rien n’a été modifié.',
    );
  }
}

/**
 * Réécrit la base : seules les données actuelles restent dans le fichier, sans les pages libérées par
 * d'anciennes modifications, puis le journal WAL est vidé. Hors transaction ; demande de la place disque.
 */
function rewriteDatabase(db: DatabaseSync): void {
  db.exec('VACUUM');
  const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
  if (busy !== 0) {
    throw new Error('journal de la base occupé par un autre programme');
  }
}

/** Réécriture demandée par une migration ou une rotation des clés ; la demande n'est retirée qu'en cas de réussite. */
export function rewriteOnce(db: DatabaseSync, rewrite: MigrateOptions['rewrite']): void {
  (rewrite ?? rewriteDatabase)(db);
  new SettingsRepo(db).remove(REWRITE_SETTING);
}

const hasSettings = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get() !== undefined;

/** Références entre lignes et structure du fichier ; lève une erreur au premier défaut. */
export function quickCheck(db: DatabaseSync): void {
  const problems = db.prepare('PRAGMA foreign_key_check').all();
  if (problems.length > 0) {
    throw new Error(`${problems.length} référence(s) de dossier parent invalide(s)`);
  }
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    throw new Error(`contrôle d'intégrité SQLite en échec (${integrity.map((row) => row.integrity_check).join(' ; ')})`);
  }
}

/**
 * Amène la base au schéma courant. Base existante : copie de sécurité d'abord, puis toutes les
 * étapes dans une seule transaction, vérifiées avant `COMMIT`. Au moindre échec : `ROLLBACK`
 * et `MigrationError`, la base reste identique. Les travaux d'après-validation viennent ensuite, dont la
 * réécriture du fichier d'une base existante ; un échec y est seulement signalé dans le rapport. Renvoie `null` si rien n'était à faire.
 */
export function migrate(db: DatabaseSync, options: MigrateOptions = {}): MigrationReport | null {
  const steps = options.steps ?? MIGRATIONS;
  const target = steps.at(-1)?.version ?? 0;
  const from = schemaVersion(db);
  if (from > target) {
    throw new MigrationError(
      `La base a été créée par une version plus récente de Disbox (schéma ${from}, attendu ${target}) : mettez Disbox à jour.`,
    );
  }
  const pending = steps.filter((step) => step.version > from);
  if (pending.length === 0) {
    return null;
  }

  const date = options.now?.() ?? new Date();
  const existing = !isEmptyDatabase(db);
  let backupPath: string | null = null;
  if (options.backupDir && existing) {
    backupPath = freeCopyPath(options.backupDir, `v${target}`, date);
    try {
      writeCopy(db, backupPath, options.backup ?? vacuumInto);
    } catch (error) {
      throw new MigrationError(
        `Impossible de créer la copie de sécurité avant migration (${backupPath}) : vérifiez l'espace disque et les droits d'écriture. La base n'a pas été modifiée.`,
        { cause: error },
      );
    }
  }

  const stats: MigrationStats = { converted: 0, encrypted: 0 };
  let cipher: FieldCipher | undefined;
  const checks: { label: string; verify: () => void }[] = [];
  const deferred: { label: string; run: () => void }[] = [];
  let rows = 0;
  const context: MigrationContext = {
    db,
    now: date.toISOString(),
    stats,
    row() {
      rows += 1;
      if (options.faultAfter !== undefined && rows > options.faultAfter) {
        throw new Error(`panne simulée après ${options.faultAfter} ligne(s)`);
      }
    },
    check(label, verify) {
      checks.push({ label, verify });
    },
    afterCommit(label, run) {
      deferred.push({ label, run });
    },
    cipher() {
      if (!options.keys) {
        throw new Error('clé maîtresse indisponible');
      }
      cipher ??= options.keys.cipherFor(db);
      return cipher;
    },
    bindKeyring() {
      if (!options.keys) {
        throw new Error('clé maîtresse indisponible');
      }
      return options.keys.bindKeyring(db);
    },
  };

  // Les clés étrangères ne se désactivent qu'en dehors d'une transaction ; leur état d'avant est
  // rétabli ensuite (une base restaurée à chaud garde ainsi ses suppressions en cascade).
  const foreignKeys = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  let step: MigrationStep | undefined;
  try {
    for (step of pending) {
      step.up(context);
    }
    step = undefined;
    if (existing && hasSettings(db)) {
      new SettingsRepo(db).set(REWRITE_SETTING, true);
      context.afterCommit('réécriture du fichier de la base, nouvel essai au prochain démarrage', () => rewriteOnce(db, options.rewrite));
    }
    for (const { label, verify } of checks) {
      try {
        verify();
      } catch (error) {
        throw new Error(`vérification « ${label} » : ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
    }
    quickCheck(db);
    db.exec(`PRAGMA user_version = ${target}`);
    db.exec('COMMIT');
  } catch (error) {
    rollback(db);
    const where = step ? `à l'étape ${step.version} (${step.description})` : 'pendant la vérification';
    const reason = error instanceof Error ? error.message : String(error);
    throw new MigrationError(
      `Échec de la migration de la base vers le schéma ${target} ${where} : ${reason}. Aucune modification n'a été enregistrée.`,
      { cause: error },
    );
  } finally {
    if (foreignKeys) {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  const warnings: string[] = [];
  for (const { label, run } of deferred) {
    try {
      run();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warnings.push(`Migration réussie, mais ce travail complémentaire a échoué : ${label} (${reason}). La base est utilisable.`);
    }
  }
  return { from, to: target, backupPath, stats, warnings };
}

export interface OpenOptions extends Omit<MigrateOptions, 'backupDir' | 'keys'> {
  /** Fournisseur de clés, ou fonction qui le choisit selon qu'un trousseau existe déjà. */
  readonly keys: KeyProvider | ((keyringExists: boolean) => KeyProvider);
  /** Appelé après une migration réussie (journal). */
  readonly onMigrated?: (report: MigrationReport) => void;
  /** Appelé quand la réécriture demandée par une migration précédente échoue encore. */
  readonly onRewriteFailed?: (reason: string) => void;
  /** Appelé quand une base chiffrée contient des valeurs en clair : elles ne sont ni lues ni modifiées. */
  readonly onPlainValues?: (count: number) => void;
  /** Appelé quand une base vide verrouillée par une autre clé maîtresse a été mise de côté (journal). */
  readonly onSetAside?: (path: string) => void;
}

export interface Store {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
}

/**
 * Ouvre la base, la migre et renvoie son chiffreur. Si la base a déjà un trousseau, la clé
 * maîtresse est vérifiée avant toute écriture (y compris la copie de sécurité). Des valeurs en clair dans
 * une base chiffrée sont signalées, jamais lues ni chiffrées. La copie de sécurité va dans
 * `backups/` à côté de la base. Seule exception à la vérification de la clé : une installation
 * vide verrouillée par une autre clé est mise de côté dans `backups/`, puis recréée.
 */
export function openDatabase(path: string, options: OpenOptions): Store {
  const db = new DatabaseSync(path);
  let opened: Store | null;
  try {
    opened = openConnected(db, path, options);
  } catch (error) {
    db.close();
    if (isDamagedDatabase(error)) {
      throw new MigrationError(
        `Le fichier de la base est abîmé (${path}) : remettez une copie saine, ou restaurez une sauvegarde depuis Discord (README, ` +
          '« Sauvegardes et restauration »). Rien n’a été modifié.',
        { cause: error },
      );
    }
    throw error;
  }
  if (opened) {
    return opened;
  }
  // Installation vide (aucun disque, aucun fichier) dont le trousseau a été créé avec une autre clé,
  // par exemple une clé générée au premier démarrage avant que DISBOX_MASTER_KEY soit renseignée :
  // rien n'y est à perdre, la base est mise de côté et recréée avec la clé fournie.
  db.close();
  const aside = setAsideDatabase(path, 'changement-de-cle', options.now?.() ?? new Date());
  options.onSetAside?.(aside);
  return openDatabase(path, options);
}

function isEmptyInstallation(db: DatabaseSync): boolean {
  const row = db.prepare('SELECT (SELECT count(*) FROM drives) + (SELECT count(*) FROM files) AS total').get() as { total: number };
  return row.total === 0;
}

/** Déplace la base (et ses fichiers WAL) dans `backups/` ; renvoie le nouveau chemin. */
export function setAsideDatabase(path: string, reason: string, date = new Date()): string {
  const target = freeCopyPath(join(dirname(path), 'backups'), reason, date);
  mkdirSync(dirname(target), { recursive: true });
  renameSync(path, target);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${path}${suffix}`)) {
      renameSync(`${path}${suffix}`, `${target}${suffix}`);
    }
  }
  return target;
}

/** Ouvre la base déjà connectée ; `null` si elle doit être mise de côté (voir `openDatabase`). */
function openConnected(db: DatabaseSync, path: string, options: OpenOptions): Store | null {
  db.exec('PRAGMA busy_timeout = 5000');
  // Ce qui est supprimé ou remplacé est effacé du fichier, pas seulement marqué comme libre.
  db.exec('PRAGMA secure_delete = ON');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
  }
  const keyringExists = hasKeyring(db);
  if (keyringExists !== isEncryptedSchema(schemaVersion(db))) {
    throw new MigrationError(
      `La base est incohérente : ${
        keyringExists ? 'elle a un trousseau, mais annonce un schéma sans chiffrement' : 'elle est chiffrée, mais son trousseau a disparu'
      }. Elle a été modifiée hors de Disbox : remettez une copie saine. Rien n’a été modifié.`,
    );
  }
  const provider = typeof options.keys === 'function' ? options.keys(keyringExists) : options.keys;
  let cipher: FieldCipher | null = null;
  if (keyringExists) {
    try {
      cipher = provider.cipherFor(db);
    } catch (error) {
      if (error instanceof WrongMasterKeyError && path !== ':memory:' && isEmptyInstallation(db)) {
        return null;
      }
      throw error;
    }
  }
  // Le chiffreur créé pendant la migration est réutilisé : une seule dérivation Argon2id.
  let created: FieldCipher | null = cipher;
  const keys: KeyProvider = {
    cipherFor: (target) => (created ??= provider.cipherFor(target)),
    bindKeyring: (target) => provider.bindKeyring(target),
  };
  const report = migrate(db, { ...options, keys, backupDir: path === ':memory:' ? null : join(dirname(path), 'backups') });
  db.exec('PRAGMA foreign_keys = ON');
  if (report) {
    options.onMigrated?.(report);
  } else if (new SettingsRepo(db).get(REWRITE_SETTING, false)) {
    try {
      rewriteOnce(db, options.rewrite);
    } catch (error) {
      options.onRewriteFailed?.(error instanceof Error ? error.message : String(error));
    }
  }
  // Une migration a pu compléter un trousseau existant : il est relu une fois sous sa forme définitive.
  cipher = report && keyringExists ? provider.cipherFor(db) : (created ?? provider.cipherFor(db));
  if (options.onPlainValues && isEncryptedSchema(schemaVersion(db))) {
    const plain = findPlainValues(db).length;
    if (plain > 0) {
      options.onPlainValues(plain);
    }
  }
  return { db, cipher };
}
