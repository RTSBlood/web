import { randomBytes } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  checkChunkLayout,
  parseChunkList,
  serializeChunks,
  withPlainLayout,
  type ChunkList,
  type ChunkRef,
  type ContentEncryption,
  type FileDetail,
  type FileEntry,
  type FileStatus,
  type FileType,
  type UploadSource,
} from '@disbox/shared';
import { FieldDecryptionError, type FieldCipher } from './crypto/envelope.ts';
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

/** Ligne telle qu'elle est stockée : `name`, `content` et `source` sont chiffrés. */
interface StoredRow {
  readonly id: number;
  readonly user_id: string;
  readonly parent_id: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly size: number;
  readonly content: string | null;
  readonly status: FileStatus;
  readonly source: string | null;
  /** Clé du fichier enveloppée (sous-clé `file-key`), ou `null` : contenu en clair sur Discord. */
  readonly file_key: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Ligne déchiffrée (`file_key` reste enveloppée). */
type FileRow = StoredRow;

/** Élément à insérer, en clair. */
export interface NewFile {
  readonly parentId: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly size?: number;
  /** Liste de morceaux déjà sérialisée (format d'origine, v2 ou v3). */
  readonly content?: string | null;
  readonly status?: FileStatus;
  readonly source?: UploadSource | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  /** Clé de chiffrement du contenu (32 octets), le cas échéant. */
  readonly fileKey?: Buffer | null;
}

export interface CreateOptions {
  /** Le disque chiffre ses nouveaux fichiers : une clé est générée pour chaque fichier. */
  readonly encryptContent?: boolean;
}

const ENCRYPTED: ContentEncryption = 'DBX1-A256GCM';

const NAME_TAKEN = 'Un élément portant ce nom existe déjà dans ce dossier.';
const LIST_COLUMNS =
  'id, user_id, parent_id, name, type, size, NULL AS content, status, NULL AS source, NULL AS file_key, created_at, updated_at';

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

function isIdCollision(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed: files.id');
}

/** Nom affiché à la place d'un nom que la base ne permet plus de lire. */
export function unreadableName(type: FileType, id: number): string {
  return `${type === 'directory' ? 'Dossier' : 'Fichier'} illisible n° ${id}`;
}

function notFound(): HttpError {
  return new HttpError('NOT_FOUND', 'Fichier ou dossier introuvable.');
}

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

/** Accès à l'arborescence d'un disque ; toutes les écritures sont validées et chiffrées ici. */
/**
 * Messages Discord cités par les fichiers d'un disque, corbeille comprise, sauf ceux de l'entrée de
 * corbeille `exceptTrashRoot`. Une liste illisible ne cite rien.
 */
export function citedMessageIds(db: DatabaseSync, cipher: FieldCipher, driveId: string, exceptTrashRoot: number | null = null): Set<string> {
  const rows = db
    .prepare(
      "SELECT id, content FROM files WHERE user_id = ? AND type = 'file' AND content IS NOT NULL AND (trash_root IS NULL OR trash_root <> ?)",
    )
    .all(driveId, exceptTrashRoot ?? -1) as { id: number; content: string }[];
  const cited = new Set<string>();
  for (const row of rows) {
    try {
      for (const chunk of parseChunkList(cipher.decrypt('files', 'content', row.id, row.content)).chunks) {
        cited.add(chunk.messageId);
      }
    } catch {
      // Liste illisible : rien qu'on sache retrouver.
    }
  }
  return cited;
}

export class FilesRepo {
  readonly #db: DatabaseSync;
  readonly #cipher: FieldCipher;
  readonly #now: () => string;

  constructor(db: DatabaseSync, cipher: FieldCipher, now: () => string = () => new Date().toISOString()) {
    this.#db = db;
    this.#cipher = cipher;
    this.#now = now;
  }

  /** Arborescence d'un disque, triée par dossier parent puis par nom (le SQL ne peut plus trier des noms chiffrés). */
  list(driveId: string): FileEntry[] {
    const rows = this.#db
      .prepare(`SELECT ${LIST_COLUMNS} FROM files WHERE user_id = ? AND deleted_at IS NULL`)
      .all(driveId) as unknown as StoredRow[];
    return rows
      .map((row) => this.#listed(row))
      .sort((a, b) => (a.parentId ?? 0) - (b.parentId ?? 0) || collator.compare(a.name, b.name) || a.id - b.id);
  }

  /** Une ligne illisible garde sa place dans la liste, sous un nom de remplacement. */
  #listed(row: StoredRow): FileEntry {
    try {
      return toEntry(this.#decrypt(row));
    } catch (error) {
      if (error instanceof FieldDecryptionError) {
        return { ...toEntry({ ...row, name: unreadableName(row.type, row.id) }), unreadable: true };
      }
      throw error;
    }
  }

  /** Vérifie qu'un élément existe hors de la corbeille, même s'il est illisible. */
  requireEntry(driveId: string, id: number): void {
    if (this.#db.prepare('SELECT 1 FROM files WHERE user_id = ? AND id = ? AND deleted_at IS NULL').get(driveId, id) === undefined) {
      throw notFound();
    }
  }

  detail(driveId: string, id: number): FileDetail {
    const row = this.#row(driveId, id);
    const { chunks } = this.#chunksOf(row);
    const encryption = row.file_key === null ? null : ENCRYPTED;
    let source: UploadSource | null;
    try {
      source = row.source === null ? null : (JSON.parse(row.source) as UploadSource);
    } catch {
      source = null;
    }
    return { ...toEntry(row), chunks, encryption, source };
  }

  create(driveId: string, input: unknown, options: CreateOptions = {}): FileEntry {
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
    try {
      const fileKey = type === 'file' && options.encryptContent === true ? randomBytes(32) : null;
      const id = this.insert(driveId, { parentId, name, type, status, source, fileKey });
      return toEntry(this.#row(driveId, id));
    } catch (error) {
      throw isUniqueViolation(error) ? new HttpError('NAME_TAKEN', NAME_TAKEN, { cause: error }) : error;
    }
  }

  /**
   * Insère un élément sans validation métier (import, restauration) et renvoie son identifiant.
   * L'identifiant est attribué avant l'insertion : il fait partie des données associées du chiffrement.
   */
  insert(driveId: string, file: NewFile): number {
    const now = this.#now();
    for (let attempt = 1; ; attempt += 1) {
      const { next } = this.#db.prepare('SELECT ifnull(max(id), 0) + 1 AS next FROM files').get() as { next: number };
      try {
        this.#db
          .prepare(
            `INSERT INTO files (id, user_id, parent_id, name, name_hmac, type, size, content, status, source, file_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            next,
            driveId,
            file.parentId,
            this.#cipher.encrypt('files', 'name', next, file.name),
            this.#cipher.nameHmac(file.name),
            file.type,
            file.size ?? 0,
            this.#cipher.encryptNullable('files', 'content', next, file.content ?? null),
            file.status ?? 'complete',
            this.#cipher.encryptNullable('files', 'source', next, file.source ? JSON.stringify(file.source) : null),
            file.fileKey ? this.#cipher.sealFileKey(next, file.fileKey) : null,
            file.createdAt ?? now,
            file.updatedAt ?? file.createdAt ?? now,
          );
        return next;
      } catch (error) {
        // Autre processus (outil en ligne de commande) qui insère au même instant : nouvel identifiant.
        if (!isIdCollision(error) || attempt >= 5) {
          throw error;
        }
      }
    }
  }

  update(driveId: string, id: number, input: unknown): FileEntry {
    const body = asBody(input);
    const current = this.#row(driveId, id);
    const changes: Record<string, SQLInputValue> = {};

    if ('name' in body) {
      const name = readName(body.name);
      changes.name = this.#cipher.encrypt('files', 'name', id, name);
      changes.name_hmac = this.#cipher.nameHmac(name);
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
      const chunks = 'chunks' in body ? this.#layoutOf(current, readChunks(body.chunks)) : this.#chunksOf(current).chunks;
      const size = typeof changes.size === 'number' ? changes.size : current.size;
      const status = typeof changes.status === 'string' ? changes.status : current.status;
      const problem = checkChunkLayout(chunks, size, status === 'complete');
      if (problem) {
        throw validationError(problem);
      }
      if ('chunks' in body) {
        changes.content = this.#cipher.encrypt('files', 'content', id, serializeChunks(chunks, current.file_key === null ? null : ENCRYPTED));
      }
    }
    if ('source' in body) {
      const source = readSource(body.source);
      changes.source = source === null ? null : this.#cipher.encrypt('files', 'source', id, JSON.stringify(source));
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

  /**
   * Suppression immédiate, réservée à ce qui n'a rien sur Discord (envoi abandonné avant le premier
   * morceau, dossier vide) ou dont les messages ont déjà été supprimés par un ancien onglet (v2).
   * Tout le reste passe par la corbeille, dont la purge supprime aussi les messages.
   */
  remove(driveId: string, id: number): void {
    const row = this.#row(driveId, id);
    if (row.type === 'directory') {
      const child = this.#db.prepare('SELECT 1 FROM files WHERE user_id = ? AND parent_id = ? LIMIT 1').get(driveId, id);
      if (child !== undefined) {
        throw new HttpError('NOT_EMPTY', 'Le dossier n’est pas vide : mettez-le à la corbeille.');
      }
    } else if (row.status !== 'deleting' && this.#chunksOf(row).chunks.length > 0) {
      throw new HttpError('CONFLICT', 'Ce fichier a des morceaux sur Discord : mettez-le à la corbeille (rechargez la page si besoin).');
    }
    this.#db.prepare('DELETE FROM files WHERE user_id = ? AND id = ?').run(driveId, id);
  }

  /** Ce qu'il faut pour lire un fichier, ou `null` si une de ses données chiffrées est illisible. */
  tryOpen(driveId: string, id: number): { readonly detail: FileDetail; readonly fileKey: Buffer | null } | null {
    try {
      return { detail: this.detail(driveId, id), fileKey: this.fileKey(driveId, id) };
    } catch (error) {
      if (error instanceof HttpError && error.code === 'CONFLICT') {
        return null;
      }
      throw error;
    }
  }

  /** Clé de chiffrement du contenu d'un fichier, ou `null` s'il est en clair sur Discord. */
  fileKey(driveId: string, id: number): Buffer | null {
    const row = this.#db.prepare('SELECT file_key FROM files WHERE user_id = ? AND id = ? AND deleted_at IS NULL').get(driveId, id) as
      | { file_key: string | null }
      | undefined;
    if (!row) {
      throw notFound();
    }
    try {
      return row.file_key === null ? null : this.#cipher.openFileKey(id, row.file_key);
    } catch (error) {
      throw new HttpError('CONFLICT', 'La clé de ce fichier est illisible (donnée chiffrée altérée).', { cause: error });
    }
  }

  count(driveId: string): number {
    const row = this.#db.prepare('SELECT count(*) AS total FROM files WHERE user_id = ?').get(driveId) as { total: number };
    return row.total;
  }

  /** Noms (en clair) des éléments d'un dossier. */
  namesIn(driveId: string, parentId: number | null): Set<string> {
    const rows = this.#db
      .prepare(`SELECT ${LIST_COLUMNS} FROM files WHERE user_id = ? AND ifnull(parent_id, 0) = ? AND deleted_at IS NULL`)
      .all(driveId, parentId ?? 0) as unknown as StoredRow[];
    return new Set(rows.map((row) => this.#listed(row).name));
  }

  /**
   * Rattache les fichiers d'un ancien identifiant de disque au nouvel identifiant. Les données
   * associées du chiffrement portent sur l'identifiant de ligne, pas sur le disque : rien à rechiffrer.
   */
  rekey(fromDriveId: string, toDriveId: string): number {
    const result = this.#db.prepare('UPDATE files SET user_id = ? WHERE user_id = ?').run(toDriveId, fromDriveId);
    return Number(result.changes);
  }

  #decrypt(row: StoredRow): FileRow {
    return {
      ...row,
      name: this.#cipher.decrypt('files', 'name', row.id, row.name),
      content: this.#cipher.decryptNullable('files', 'content', row.id, row.content),
      source: this.#cipher.decryptNullable('files', 'source', row.id, row.source),
    };
  }

  #decode(row: StoredRow): FileRow {
    try {
      return this.#decrypt(row);
    } catch (error) {
      if (error instanceof FieldDecryptionError) {
        throw new HttpError('CONFLICT', 'Les métadonnées de cet élément sont illisibles (donnée chiffrée altérée).', {
          cause: error,
        });
      }
      throw error;
    }
  }

  /** Morceaux reçus : un fichier chiffré exige les positions et tailles en clair. */
  #layoutOf(row: FileRow, chunks: ChunkRef[]): ChunkRef[] {
    if (row.file_key === null) {
      return withPlainLayout(chunks);
    }
    if (chunks.some((chunk) => chunk.offset === undefined || chunk.plainSize === undefined || chunk.size === undefined)) {
      throw validationError('Morceaux sans position pour un fichier chiffré : rechargez la page, cette version de l’interface est périmée.');
    }
    return chunks;
  }

  #chunksOf(row: FileRow): ChunkList {
    try {
      return parseChunkList(row.content);
    } catch (error) {
      throw new HttpError('CONFLICT', 'Les métadonnées de ce fichier sont corrompues.', { cause: error });
    }
  }

  #row(driveId: string, id: number): FileRow {
    const row = this.#db.prepare('SELECT * FROM files WHERE user_id = ? AND id = ? AND deleted_at IS NULL').get(driveId, id) as
      | StoredRow
      | undefined;
    if (!row) {
      throw notFound();
    }
    return this.#decode(row);
  }

  #requireDirectory(driveId: string, id: number): void {
    const parent = this.#db.prepare('SELECT type FROM files WHERE user_id = ? AND id = ? AND deleted_at IS NULL').get(driveId, id) as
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
