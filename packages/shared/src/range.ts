export interface ByteRange {
  /** Premier octet, inclus. */
  readonly start: number;
  /** Dernier octet, inclus. */
  readonly end: number;
}

export interface RangePart extends ByteRange {
  /** Index du morceau ; `start`/`end` sont relatifs à ce morceau. */
  readonly index: number;
}

/**
 * Interprète un en-tête `Range` (RFC 9110) pour une ressource de `total` octets.
 * `null` : en-tête absent ou non géré (plages multiples…), on renvoie tout.
 * `'invalid'` : plage hors limites, à refuser avec une 416.
 */
export function parseRangeHeader(header: string | undefined, total: number): ByteRange | 'invalid' | null {
  if (!header) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) {
    return null;
  }
  const [, rawStart = '', rawEnd = ''] = match;
  if (rawStart === '' && rawEnd === '') {
    return 'invalid';
  }
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (suffix === 0 || total === 0) {
      return 'invalid';
    }
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === '' ? total - 1 : Math.min(Number(rawEnd), total - 1);
  if (start >= total || start > end) {
    return 'invalid';
  }
  return { start, end };
}

/** Découpe une plage d'octets du fichier en plages par morceau. */
export function planRange(sizes: readonly number[], range: ByteRange): RangePart[] {
  const parts: RangePart[] = [];
  let offset = 0;
  sizes.forEach((size, index) => {
    const chunkStart = offset;
    const chunkEnd = offset + size - 1;
    offset += size;
    if (size <= 0 || chunkEnd < range.start || chunkStart > range.end) {
      return;
    }
    parts.push({
      index,
      start: Math.max(range.start, chunkStart) - chunkStart,
      end: Math.min(range.end, chunkEnd) - chunkStart,
    });
  });
  return parts;
}
