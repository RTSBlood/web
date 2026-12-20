import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  checkChunkLayout,
  parseChunkList,
  serializeChunks,
  withPlainLayout,
  type ChunkList,
  type ContentEncryption,
  type FileDetail,
  type FileEntry,
  type FileStatus,
  type FileType,
  type UploadSource,
} from '@disbox/shared';
import { HttpError, validationError } from './errors.ts';
import {
  asBody,
  readChunks,
  readName,
  readParentId,
  readSize,
  readSource,
  readStatus,
  readType,
} from './validate.ts';

interface FileRow {
  readonly id: number;
  readonly user_id: string;
  readonly parent_id: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly size: number;
  readonly content: string | null;
  readonly status: FileStatus;
  readonly source: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const NAME_TAKEN = 'Un élément portant ce nom existe déjà dans ce dossier.';

function toEntry(row: FileRow): FileEntry {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    type: row.type,
    size: row.size,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

function notFound(): HttpError {
  return new HttpError('NOT_FOUND', 'Fichier ou dossier introuvable.');
}

/** Accès à l'arborescence d'un disque ; toutes les écritures sont validées ici. */
export class FilesRepo {
  readonly #db: DatabaseSync;
  readonly #now: () => string;

  constructor(db: DatabaseSync, now: () => string = () => new Date().toISOString()) {
    this.#db = db;
    this.#now = now;
  }

  list(driveId: string): FileEntry[] {
    const rows = this.#db
      .prepare('SELECT * FROM files WHERE user_id = ? ORDER BY parent_id, name')
      .all(driveId) as unknown as FileRow[];
    return rows.map(toEntry);
  }

  detail(driveId: string, id: number): FileDetail {
    const row = this.#row(driveId, id);
    const { encryption, chunks } = this.#chunksOf(row);
    const source = row.source === null ? null : (JSON.parse(row.source) as UploadSource);
    return { ...toEntry(row), chunks, encryption, source };
  }

  create(driveId: string, input: unknown): FileEntry {
    const body = asBody(input);
    const name = readName(body.name);
    const type = readType(body.type);
    const parentId = readParentId(body.parentId ?? null);
    const status = body.status === undefined ? 'complete' : readStatus(body.status);
    const source = body.source === undefined ? null : readSource(body.source);
    if (type === 'directory' && (status !== 'complete' || source !== null)) {
      throw validationError('Un dossier ne peut pas avoir de statut d’envoi.');
    }
    if (parentId !== null) {
      this.#requireDirectory(driveId, parentId);
    }
    const now = this.#now();
    try {
      const result = this.#db
        .prepare(
          `INSERT INTO files (user_id, parent_id, name, type, size, content, status, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
        )
        .run(driveId, parentId, name, type, status, source === null ? null : JSON.stringify(source), now, now);
      return toEntry(this.#row(driveId, Number(result.lastInsertRowid)));
    } catch (error) {
      throw isUniqueViolation(error) ? new HttpError('NAME_TAKEN', NAME_TAKEN, { cause: error }) : error;
    }
  }

  update(driveId: string, id: number, input: unknown): FileEntry {
    const body = asBody(input);
    const current = this.#row(driveId, id);
    const changes: Record<string, SQLInputValue> = {};

    if ('name' in body) {
      changes.name = readName(body.name);
    }
    if ('parentId' in body) {
      const parentId = readParentId(body.parentId);
      if (parentId !== null) {
        this.#requireDirectory(driveId, parentId);
        if (current.type === 'directory' && this.#isSelfOrDescendant(driveId, id, parentId)) {
          throw new HttpError('CONFLICT', 'Impossible de déplacer un dossier dans lui-même ou dans l’un de ses sous-dossiers.');
        }
      }
      changes.parent_id = parentId;
    }
    const fileOnly = ['size', 'status', 'chunks', 'source'].filter((key) => key in body);
    if (fileOnly.length > 0 && current.type !== 'file') {
      throw validationError('Seuls les fichiers ont une taille, un statut ou des morceaux.');
    }
    if ('size' in body) {
      changes.size = readSize(body.size);
    }
    if ('status' in body) {
      changes.status = readStatus(body.status);
    }
    if ('chunks' in body || (changes.status === 'complete' && current.status !== 'complete')) {
      // Un ancien onglet (v2) envoie des morceaux sans position : l'ordre de la liste les donne.
      const chunks = 'chunks' in body ? withPlainLayout(readChunks(body.chunks)) : this.#chunksOf(current).chunks;
      const size = typeof changes.size === 'number' ? changes.size : current.size;
      const status = typeof changes.status === 'string' ? changes.status : current.status;
      const problem = checkChunkLayout(chunks, size, status === 'complete');
      if (problem) {
        throw validationError(problem);
      }
      if ('chunks' in body) {
        changes.content = serializeChunks(chunks, this.#encryptionOf(current));
      }
    }
    if ('source' in body) {
      const source = readSource(body.source);
      changes.source = source === null ? null : JSON.stringify(source);
    }

    const columns = Object.keys(changes);
    if (columns.length === 0) {
      return toEntry(current);
    }
    changes.updated_at = this.#now();
    // Les noms de colonnes viennent exclusivement de la liste ci-dessus, jamais du client.
    const assignments = Object.keys(changes).map((column) => `${column} = :${column}`);
    try {
      this.#db
        .prepare(`UPDATE files SET ${assignments.join(', ')} WHERE user_id = :driveId AND id = :id`)
        .run({ ...changes, driveId, id });
    } catch (error) {
      throw isUniqueViolation(error) ? new HttpError('NAME_TAKEN', NAME_TAKEN, { cause: error }) : error;
    }
    return toEntry(this.#row(driveId, id));
  }

  remove(driveId: string, id: number): void {
    const row = this.#row(driveId, id);
    if (row.type === 'directory') {
      const child = this.#db.prepare('SELECT 1 FROM files WHERE user_id = ? AND parent_id = ? LIMIT 1').get(driveId, id);
      if (child !== undefined) {
        throw new HttpError('NOT_EMPTY', 'Le dossier n’est pas vide : supprimez d’abord son contenu.');
      }
    }
    this.#db.prepare('DELETE FROM files WHERE user_id = ? AND id = ?').run(driveId, id);
  }

  count(driveId: string): number {
    const row = this.#db.prepare('SELECT count(*) AS total FROM files WHERE user_id = ?').get(driveId) as { total: number };
    return row.total;
  }

  /** Rattache les fichiers d'un ancien identifiant de disque au nouvel identifiant. */
  rekey(fromDriveId: string, toDriveId: string): number {
    const result = this.#db.prepare('UPDATE files SET user_id = ? WHERE user_id = ?').run(toDriveId, fromDriveId);
    return Number(result.changes);
  }

  #chunksOf(row: FileRow): ChunkList {
    try {
      return parseChunkList(row.content);
    } catch (error) {
      throw new HttpError('CONFLICT', 'Les métadonnées de ce fichier sont corrompues.', { cause: error });
    }
  }

  /** Un contenu illisible ne doit pas empêcher de le remplacer (reprise d'un envoi). */
  #encryptionOf(row: FileRow): ContentEncryption {
    try {
      return parseChunkList(row.content).encryption;
    } catch {
      return null;
    }
  }

  #row(driveId: string, id: number): FileRow {
    const row = this.#db.prepare('SELECT * FROM files WHERE user_id = ? AND id = ?').get(driveId, id) as FileRow | undefined;
    if (!row) {
      throw notFound();
    }
    return row;
  }

  #requireDirectory(driveId: string, id: number): void {
    const parent = this.#db.prepare('SELECT type FROM files WHERE user_id = ? AND id = ?').get(driveId, id) as
      | { type: FileType }
      | undefined;
    if (!parent) {
      throw new HttpError('NOT_FOUND', 'Dossier de destination introuvable.');
    }
    if (parent.type !== 'directory') {
      throw validationError('La destination doit être un dossier.');
    }
  }

  /** Vrai si `candidateId` est `id` lui-même ou l'un de ses descendants. */
  #isSelfOrDescendant(driveId: string, id: number, candidateId: number): boolean {
    const hit = this.#db
      .prepare(
        `WITH RECURSIVE ancestors (id, parent_id) AS (
           SELECT id, parent_id FROM files WHERE user_id = :driveId AND id = :candidateId
           UNION
           SELECT f.id, f.parent_id FROM files f JOIN ancestors a ON f.id = a.parent_id WHERE f.user_id = :driveId
         )
         SELECT 1 FROM ancestors WHERE id = :id LIMIT 1`,
      )
      .get({ driveId, candidateId, id });
    return hit !== undefined;
  }
}
