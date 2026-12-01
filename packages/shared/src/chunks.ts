import { MIB } from './constants.ts';

export interface ChunkRef {
  /** Identifiant du message Discord qui porte le morceau. */
  readonly messageId: string;
  /** Taille en octets ; absente pour les fichiers envoyés par Disbox d'origine. */
  readonly size?: number;
  /** Empreinte SHA-256 (hexadécimal) ; absente pour les anciens fichiers. */
  readonly sha256?: string;
}

const SNOWFLAKE = /^\d{17,20}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_STORED_CHUNK_SIZE = 1024 * MIB;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidChunkSize(size: unknown): size is number {
  return Number.isSafeInteger(size) && (size as number) > 0 && (size as number) <= MAX_STORED_CHUNK_SIZE;
}

/** Valide un morceau reçu par l'API (champs en clair). */
export function isChunkRef(value: unknown): value is ChunkRef {
  if (!isRecord(value) || typeof value.messageId !== 'string' || !SNOWFLAKE.test(value.messageId)) {
    return false;
  }
  if (value.size !== undefined && !isValidChunkSize(value.size)) {
    return false;
  }
  return value.sha256 === undefined || (typeof value.sha256 === 'string' && SHA256_HEX.test(value.sha256));
}

function fromStored(value: unknown): ChunkRef {
  if (!isRecord(value)) {
    throw new TypeError('Morceau mal formé.');
  }
  const chunk = {
    messageId: value.m,
    ...(value.s === undefined ? {} : { size: value.s }),
    ...(value.h === undefined ? {} : { sha256: value.h }),
  };
  if (!isChunkRef(chunk)) {
    throw new TypeError('Morceau mal formé.');
  }
  return chunk;
}

/**
 * Lit la colonne `content` : soit la liste d'identifiants de Disbox d'origine,
 * soit le format v2 `{ v: 2, chunks: [{ m, s, h }] }`. Lève une `TypeError` si elle est corrompue.
 */
export function parseChunks(content: string | null | undefined): ChunkRef[] {
  if (content === null || content === undefined || content === '') {
    return [];
  }
  const data: unknown = JSON.parse(content);
  if (Array.isArray(data)) {
    return data.map((id) => {
      if (typeof id !== 'string' || !SNOWFLAKE.test(id)) {
        throw new TypeError('Identifiant de message invalide.');
      }
      return { messageId: id };
    });
  }
  if (isRecord(data) && data.v === 2 && Array.isArray(data.chunks)) {
    return data.chunks.map(fromStored);
  }
  throw new TypeError('Format de contenu inconnu.');
}

export function serializeChunks(chunks: readonly ChunkRef[]): string {
  return JSON.stringify({
    v: 2,
    chunks: chunks.map(({ messageId, size, sha256 }) => ({
      m: messageId,
      ...(size === undefined ? {} : { s: size }),
      ...(sha256 === undefined ? {} : { h: sha256 }),
    })),
  });
}

/** Somme des tailles, ou `null` si au moins une taille est inconnue. */
export function knownTotalSize(chunks: readonly ChunkRef[]): number | null {
  let total = 0;
  for (const chunk of chunks) {
    if (chunk.size === undefined) {
      return null;
    }
    total += chunk.size;
  }
  return total;
}
