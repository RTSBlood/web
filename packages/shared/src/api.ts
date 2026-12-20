import type { ChunkRef, ContentEncryption } from './chunks.ts';

/* Contrat de l'API HTTP entre l'interface et le serveur (préfixe `/api`). */

export type FileType = 'file' | 'directory';

/** `uploading` : envoi interrompu, reprenable. `deleting` : suppression interrompue. */
export type FileStatus = 'complete' | 'uploading' | 'deleting';

export interface FileEntry {
  readonly id: number;
  readonly parentId: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly size: number;
  readonly status: FileStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Empreinte du fichier local, pour reprendre un envoi interrompu avec le bon fichier. */
export interface UploadSource {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  /** SHA-256 du premier et du dernier Mio du fichier. */
  readonly sample: string;
}

export interface FileDetail extends FileEntry {
  readonly chunks: readonly ChunkRef[];
  /** Chiffrement du contenu sur Discord (`null` : en clair). */
  readonly encryption: ContentEncryption;
  readonly source: UploadSource | null;
}

export interface DriveSummary {
  /** SHA-256 de l'URL canonique du webhook. */
  readonly id: string;
  readonly name: string;
  /** Taille de morceau propre à ce disque (apprise après un refus de Discord), sinon `null`. */
  readonly chunkSize: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ServerConfig {
  readonly version: string;
  readonly defaultChunkSize: number;
}

export interface CreateDriveBody {
  readonly webhookUrl: string;
  readonly name?: string;
}

export interface UpdateDriveBody {
  readonly name?: string;
  readonly chunkSize?: number | null;
}

export interface CreateFileBody {
  readonly parentId: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly status?: FileStatus;
  readonly source?: UploadSource | null;
}

export interface UpdateFileBody {
  readonly name?: string;
  readonly parentId?: number | null;
  readonly size?: number;
  readonly status?: FileStatus;
  readonly chunks?: readonly ChunkRef[];
  readonly source?: UploadSource | null;
}

export type ApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'BAD_CREDENTIALS'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'NAME_TAKEN'
  | 'NOT_EMPTY'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'UPSTREAM'
  | 'INTERNAL';

export interface ApiErrorBody {
  readonly error: {
    readonly code: ApiErrorCode;
    /** Message prêt à afficher, en français. */
    readonly message: string;
  };
}
