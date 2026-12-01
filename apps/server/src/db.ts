import { DatabaseSync } from 'node:sqlite';
import { nextAvailableName, normalizeName, parseChunks, validateName, type FileType } from '@disbox/shared';

export const SCHEMA_VERSION = 2;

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
  return validateName(name) === null ? name : `sans-nom-${id}`;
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

function migrateLegacyFiles(db: DatabaseSync): void {
  const rows = db.prepare('SELECT * FROM files').all() as LegacyRow[];
  const normalized = normalizeLegacyRows(rows, new Date().toISOString());
  db.exec('ALTER TABLE files RENAME TO files_legacy');
  db.exec(CREATE_FILES);
  const insert = db.prepare(
    `INSERT INTO files (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', NULL, ?, ?)`,
  );
  for (const row of normalized) {
    insert.run(row.id, row.userId, row.parentId, row.name, row.type, row.size, row.content, row.createdAt, row.updatedAt);
  }
  db.exec('DROP TABLE files_legacy');
}

/** Crée le schéma, ou convertit une base de Disbox d'origine en conservant ses identifiants. */
export function migrate(db: DatabaseSync): void {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version >= SCHEMA_VERSION) {
    return;
  }
  const hasFiles = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get() !== undefined;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (hasFiles) {
      migrateLegacyFiles(db);
    } else {
      db.exec(CREATE_FILES);
    }
    db.exec(CREATE_INDEXES);
    db.exec(CREATE_DRIVES);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
  }
  migrate(db);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}
