import { MIB } from './constants.ts';

/** Chiffrement du contenu d'un fichier sur Discord (`null` : en clair). */
export type ContentEncryption = 'DBX1-A256GCM' | null;
export const CONTENT_ENCRYPTIONS: readonly ContentEncryption[] = [null, 'DBX1-A256GCM'];

export interface ChunkRef {
  /** Identifiant du message Discord qui porte le morceau. */
  readonly messageId: string;
  /** Taille sur Discord en octets ; absente pour les fichiers envoyés par Disbox d'origine. */
  readonly size?: number;
  /** Empreinte SHA-256 (hexadécimal) de ce qui est sur Discord ; absente pour les anciens fichiers. */
  readonly sha256?: string;
  /** Position du morceau dans le fichier en clair (v3, ou déduite des tailles pour la v2). */
  readonly offset?: number;
  /** Taille en clair (égale à `size` pour un fichier non chiffré). */
  readonly plainSize?: number;
  /** Empreinte SHA-256 du clair (égale à `sha256` pour un fichier non chiffré). */
  readonly plainSha256?: string;
}

export interface ChunkList {
  readonly encryption: ContentEncryption;
  readonly chunks: readonly ChunkRef[];
}

const SNOWFLAKE = /^\d{17,20}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_STORED_CHUNK_SIZE = 1024 * MIB;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): boolean {
  return typeof value === 'string' && SHA256_HEX.test(value);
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
  if (value.sha256 !== undefined && !isSha256(value.sha256)) {
    return false;
  }
  if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || (value.offset as number) < 0)) {
    return false;
  }
  if (value.plainSize !== undefined && !isValidChunkSize(value.plainSize)) {
    return false;
  }
  return value.plainSha256 === undefined || isSha256(value.plainSha256);
}

function fromStored(value: unknown): ChunkRef {
  if (!isRecord(value)) {
    throw new TypeError('Morceau mal formé.');
  }
  const chunk = {
    messageId: value.m,
    ...(value.s === undefined ? {} : { size: value.s }),
    ...(value.h === undefined ? {} : { sha256: value.h }),
    ...(value.o === undefined ? {} : { offset: value.o }),
    ...(value.p === undefined ? {} : { plainSize: value.p }),
    ...(value.ph === undefined ? {} : { plainSha256: value.ph }),
  };
  if (!isChunkRef(chunk)) {
    throw new TypeError('Morceau mal formé.');
  }
  return chunk;
}

/**
 * Complète des morceaux non chiffrés sans position : quand toutes les tailles sont connues,
 * l'ordre de la liste donne les positions, et le clair est ce qui est sur Discord.
 */
export function withPlainLayout(chunks: readonly ChunkRef[]): ChunkRef[] {
  if (chunks.some((chunk) => chunk.offset !== undefined) || chunks.some((chunk) => chunk.size === undefined)) {
    return [...chunks];
  }
  let offset = 0;
  return chunks.map((chunk) => {
    const size = chunk.size ?? 0;
    const completed: ChunkRef = {
      ...chunk,
      offset,
      plainSize: size,
      ...(chunk.sha256 === undefined ? {} : { plainSha256: chunk.sha256 }),
    };
    offset += size;
    return completed;
  });
}

/**
 * Lit la colonne `content` (en clair) : liste d'identifiants de Disbox d'origine, format v2
 * `{ v: 2, chunks: [{ m, s, h }] }` ou format v3 `{ v: 3, enc, chunks: [{ m, s, h, o, p, ph }] }`.
 * Lève une `TypeError` si elle est corrompue.
 */
export function parseChunkList(content: string | null | undefined): ChunkList {
  if (content === null || content === undefined || content === '') {
    return { encryption: null, chunks: [] };
  }
  const data: unknown = JSON.parse(content);
  if (Array.isArray(data)) {
    const chunks = data.map((id) => {
      if (typeof id !== 'string' || !SNOWFLAKE.test(id)) {
        throw new TypeError('Identifiant de message invalide.');
      }
      return { messageId: id };
    });
    return { encryption: null, chunks };
  }
  if (isRecord(data) && data.v === 2 && Array.isArray(data.chunks)) {
    return { encryption: null, chunks: withPlainLayout(data.chunks.map(fromStored)) };
  }
  if (isRecord(data) && data.v === 3 && Array.isArray(data.chunks) && CONTENT_ENCRYPTIONS.includes(data.enc as ContentEncryption)) {
    return { encryption: data.enc as ContentEncryption, chunks: data.chunks.map(fromStored) };
  }
  throw new TypeError('Format de contenu inconnu.');
}

export function parseChunks(content: string | null | undefined): ChunkRef[] {
  return [...parseChunkList(content).chunks];
}

/** Écrit le format v3, morceaux triés par position quand elle est connue. */
export function serializeChunks(chunks: readonly ChunkRef[], encryption: ContentEncryption = null): string {
  const ordered = chunks.every((chunk) => chunk.offset !== undefined)
    ? chunks.toSorted((a, b) => (a.offset ?? 0) - (b.offset ?? 0))
    : chunks;
  return JSON.stringify({
    v: 3,
    enc: encryption,
    chunks: ordered.map(({ messageId, size, sha256, offset, plainSize, plainSha256 }) => ({
      m: messageId,
      ...(size === undefined ? {} : { s: size }),
      ...(sha256 === undefined ? {} : { h: sha256 }),
      ...(offset === undefined ? {} : { o: offset }),
      ...(plainSize === undefined ? {} : { p: plainSize }),
      ...(plainSha256 === undefined ? {} : { ph: plainSha256 }),
    })),
  });
}

/** Somme des tailles sur Discord, ou `null` si au moins une taille est inconnue. */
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

/** Plage `[start, end)` du clair couverte par un morceau, si sa position est connue. */
export function plainSpan(chunk: ChunkRef): { start: number; end: number } | null {
  if (chunk.offset === undefined || chunk.plainSize === undefined) {
    return null;
  }
  return { start: chunk.offset, end: chunk.offset + chunk.plainSize };
}

/**
 * Vérifie la disposition des morceaux d'un fichier de `size` octets en clair : chaque morceau
 * positionné, aucun chevauchement, tout dans les bornes, et, si `complete`, couverture exacte de
 * `[0, size)`. Renvoie un message d'erreur en français, ou `null`.
 */
export function checkChunkLayout(chunks: readonly ChunkRef[], size: number, complete: boolean): string | null {
  const ids = new Set(chunks.map((chunk) => chunk.messageId));
  if (ids.size !== chunks.length) {
    return 'Un même message Discord apparaît deux fois dans la liste des morceaux.';
  }
  const spans = chunks.map(plainSpan);
  if (spans.some((span) => span === null)) {
    // Ancien format sans positions : seule la cohérence des tailles connues est vérifiable.
    return spans.every((span) => span === null) ? null : 'Positions des morceaux incomplètes.';
  }
  const sorted = (spans as { start: number; end: number }[]).toSorted((a, b) => a.start - b.start);
  let covered = 0;
  for (const span of sorted) {
    if (span.end > size) {
      return 'Un morceau dépasse la taille du fichier.';
    }
    if (span.start < covered) {
      return 'Des morceaux se chevauchent.';
    }
    if (complete && span.start !== covered) {
      return 'Il manque des morceaux : le fichier n’est pas complet.';
    }
    covered = span.end;
  }
  if (complete && covered !== size) {
    return 'Il manque des morceaux : le fichier n’est pas complet.';
  }
  return null;
}

/** Trous restant à envoyer : `[0, size)` moins l'union des morceaux (reprise d'un envoi). */
export function missingRanges(chunks: readonly ChunkRef[], size: number): { start: number; end: number }[] {
  const spans = chunks
    .map(plainSpan)
    .filter((span) => span !== null)
    .toSorted((a, b) => a.start - b.start);
  const gaps: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      gaps.push({ start: cursor, end: Math.min(span.start, size) });
    }
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < size) {
    gaps.push({ start: cursor, end: size });
  }
  return gaps.filter((gap) => gap.end > gap.start);
}
