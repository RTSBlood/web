import {
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
  isChunkRef,
  normalizeName,
  validateName,
  type ChunkRef,
  type FileStatus,
  type FileType,
  type UploadSource,
} from '@disbox/shared';
import { validationError } from './errors.ts';

export type Body = Record<string, unknown>;

export function asBody(value: unknown): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw validationError('Le corps de la requête doit être un objet JSON.');
  }
  return value as Body;
}

export function readName(value: unknown): string {
  if (typeof value !== 'string') {
    throw validationError('Le nom est obligatoire.');
  }
  const name = normalizeName(value);
  const problem = validateName(name);
  if (problem) {
    throw validationError(problem);
  }
  return name;
}

export function readType(value: unknown): FileType {
  if (value !== 'file' && value !== 'directory') {
    throw validationError('Le type doit valoir « file » ou « directory ».');
  }
  return value;
}

export function readStatus(value: unknown): FileStatus {
  if (value !== 'complete' && value !== 'uploading' && value !== 'deleting') {
    throw validationError('Statut de fichier inconnu.');
  }
  return value;
}

export function readParentId(value: unknown): number | null {
  if (value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw validationError('Identifiant de dossier parent invalide.');
  }
  return value as number;
}

export function readSize(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw validationError('La taille doit être un entier positif.');
  }
  return value as number;
}

export function readChunks(value: unknown): ChunkRef[] {
  if (!Array.isArray(value) || !value.every(isChunkRef)) {
    throw validationError('Liste de morceaux invalide.');
  }
  return value;
}

export function readSource(value: unknown): UploadSource | null {
  if (value === null) {
    return null;
  }
  const body = asBody(value);
  if (
    typeof body.name !== 'string' ||
    body.name.length > 1024 ||
    !Number.isSafeInteger(body.size) ||
    !Number.isSafeInteger(body.lastModified) ||
    typeof body.sample !== 'string' ||
    !/^[0-9a-f]{64}$/.test(body.sample)
  ) {
    throw validationError("Empreinte du fichier source invalide.");
  }
  return { name: body.name, size: body.size as number, lastModified: body.lastModified as number, sample: body.sample };
}

export function readChunkSize(value: unknown): number | null {
  if (value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || (value as number) < MIN_CHUNK_SIZE || (value as number) > MAX_CHUNK_SIZE) {
    throw validationError(`La taille de morceau doit être comprise entre ${MIN_CHUNK_SIZE} et ${MAX_CHUNK_SIZE} octets.`);
  }
  return value as number;
}

export function readDriveName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 100) {
    throw validationError('Le nom du disque doit contenir entre 1 et 100 caractères.');
  }
  return value.trim();
}

export function readPositiveId(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,15}$/.test(value)) {
    return null;
  }
  const id = Number(value);
  return id > 0 ? id : null;
}

/** Booléen facultatif : `undefined` s'il est absent, erreur s'il n'est pas un booléen. */
export function readOptionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw validationError(`${name} doit valoir true ou false.`);
  }
  return value;
}
