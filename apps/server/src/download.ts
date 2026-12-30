import { createDecipheriv, createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Request, Response } from 'express';
import {
  DBX1_MAGIC,
  DBX1_OVERHEAD,
  DBX1_VERSION,
  abortableSleep,
  chunkAad,
  isValidChunkSize,
  parseRangeHeader,
  planRange,
  replaceBidiControls,
  type ByteRange,
  type ChunkRef,
  type DiscordAttachment,
  type DiscordWebhookClient,
  type FileDetail,
} from '@disbox/shared';
import { CdnAddressError, fetchFromCdn, isCdnUrl } from './cdn.ts';
import { HttpError } from './errors.ts';
import type { Logger } from './logger.ts';

export interface DownloadDeps {
  readonly client: DiscordWebhookClient;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  /** Clé du contenu (32 octets) pour un fichier chiffré. */
  readonly fileKey?: Buffer | null;
}

/** Reçoit les octets en clair ; attend que le destinataire soit prêt (contre-pression). */
export type ByteSink = (bytes: Uint8Array) => Promise<void>;

const MAX_CDN_ATTEMPTS = 5;

/** `Content-Disposition` avec repli ASCII et nom exact en UTF-8 (RFC 6266 / 8187), sans marque d'écriture bidirectionnelle. */
export function contentDisposition(rawName: string, type: 'attachment' | 'inline' = 'attachment'): string {
  const name = replaceBidiControls(rawName);
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Disposition en clair d'un fichier : taille de chaque morceau en clair, ou `null` pour un ancien
 * fichier dont les tailles sont inconnues (lecture séquentielle seulement, sans `Range`).
 */
export function plainSizes(file: FileDetail): number[] | null {
  const sizes: number[] = [];
  for (const chunk of file.chunks) {
    const size = chunk.plainSize ?? (file.encryption === null ? chunk.size : undefined);
    if (size === undefined) {
      return null;
    }
    sizes.push(size);
  }
  return sizes;
}

/** Taille en clair connue d'avance, ou `null`. */
export function knownPlainSize(file: FileDetail): number | null {
  const sizes = plainSizes(file);
  return sizes === null ? null : sizes.reduce((total, size) => total + size, 0);
}

export function requireDownloadable(file: FileDetail): void {
  if (file.type !== 'file') {
    throw new HttpError('VALIDATION', 'Un dossier ne se télécharge pas directement.');
  }
  if (file.status !== 'complete') {
    throw new HttpError('CONFLICT', 'Ce fichier est incomplet : reprenez ou supprimez son envoi.');
  }
}

async function resolveAttachment(
  client: DiscordWebhookClient,
  chunk: ChunkRef,
  index: number,
  signal: AbortSignal,
): Promise<DiscordAttachment> {
  const message = await client.getMessage(chunk.messageId, signal);
  const attachment = message.attachments[0];
  if (!attachment) {
    throw new HttpError('UPSTREAM', `Le morceau ${index + 1} n’a plus de pièce jointe sur Discord.`);
  }
  if (!isCdnUrl(attachment.url)) {
    throw new HttpError('UPSTREAM', `Adresse de pièce jointe inattendue pour le morceau ${index + 1}.`);
  }
  const expected = chunk.size === undefined ? attachment.size === 0 || isValidChunkSize(attachment.size) : attachment.size === chunk.size;
  if (!expected) {
    throw new HttpError('UPSTREAM', `Le morceau ${index + 1} n’a pas la taille attendue : fichier altéré.`);
  }
  return attachment;
}

/** Écrit dans une réponse HTTP en respectant la contre-pression. */
export function responseSink(res: Response, signal: AbortSignal): ByteSink {
  return async (bytes) => {
    if (!res.write(bytes)) {
      await once(res, 'drain', { signal });
    }
  };
}

interface Part extends ByteRange {
  readonly index: number;
}

/**
 * Copie les octets `[start, end]` d'un morceau tel qu'il est sur Discord. En cas de coupure,
 * reprend à l'octet près avec `Range` ; vérifie le SHA-256 quand le morceau est lu en entier.
 * `end` vaut -1 pour un ancien morceau de taille inconnue (lu jusqu'au bout).
 */
async function copyStoredBytes(
  part: Part,
  chunk: ChunkRef,
  attachment: () => Promise<DiscordAttachment>,
  refresh: () => Promise<DiscordAttachment>,
  deps: DownloadDeps,
  signal: AbortSignal,
  sink: ByteSink,
): Promise<void> {
  let current = await attachment();
  const size = chunk.size ?? current.size;
  const end = part.end < 0 ? size - 1 : part.end;
  const hash = chunk.sha256 !== undefined && part.start === 0 && end === size - 1 ? createHash('sha256') : null;
  let offset = part.start;
  let failures = 0;

  while (offset <= end) {
    try {
      const whole = offset === 0 && end === size - 1;
      const response = await fetchFromCdn(deps.fetch, current.url, {
        headers: whole ? {} : { range: `bytes=${offset}-${end}` },
        signal,
      });
      if (response.status === 403 || response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        current = await refresh();
        throw new Error(`Le CDN a refusé l’URL (${response.status}) : URL renouvelée.`);
      }
      if ((response.status !== 200 && response.status !== 206) || !response.body) {
        await response.body?.cancel();
        throw new Error(`Réponse inattendue du CDN (${response.status}).`);
      }
      // Si le CDN ignore `Range`, il renvoie tout depuis le début : on saute le déjà-lu.
      let skip = response.status === 200 ? offset : 0;
      for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
        let bytes = piece;
        if (skip > 0) {
          if (bytes.length <= skip) {
            skip -= bytes.length;
            continue;
          }
          bytes = bytes.subarray(skip);
          skip = 0;
        }
        bytes = bytes.subarray(0, end - offset + 1);
        hash?.update(bytes);
        offset += bytes.length;
        await sink(bytes);
        if (offset > end) {
          break;
        }
      }
      if (offset <= end) {
        throw new Error('Flux du CDN interrompu.');
      }
    } catch (error) {
      if (signal.aborted || error instanceof CdnAddressError) {
        throw error;
      }
      failures += 1;
      if (failures >= MAX_CDN_ATTEMPTS) {
        throw new Error(`Morceau ${part.index + 1} illisible après ${MAX_CDN_ATTEMPTS} tentatives.`, { cause: error });
      }
      deps.logger.warn('Lecture du CDN interrompue, nouvelle tentative', { chunk: part.index + 1, offset, error });
      await abortableSleep(Math.min(8_000, 500 * 2 ** (failures - 1)), signal);
    }
  }

  if (hash && hash.digest('hex') !== chunk.sha256) {
    throw new Error(`Empreinte SHA-256 invalide pour le morceau ${part.index + 1} : fichier altéré.`);
  }
}

/** Déchiffre un morceau DBX1 entier ; le tag est vérifié avant de rendre le moindre octet. */
export function decryptStoredChunk(key: Buffer, fileId: number, chunk: ChunkRef, index: number, data: Buffer): Buffer {
  const plainSize = chunk.plainSize ?? -1;
  if (data.length !== plainSize + DBX1_OVERHEAD || !DBX1_MAGIC.every((byte, position) => data[position] === byte)) {
    throw new Error(`Morceau chiffré ${index + 1} mal formé.`);
  }
  if (data[DBX1_MAGIC.length] !== DBX1_VERSION) {
    throw new Error(`Morceau ${index + 1} : version de chiffrement inconnue.`);
  }
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(5, 17), { authTagLength: 16 });
  decipher.setAAD(chunkAad(fileId, chunk.offset ?? -1, plainSize));
  decipher.setAuthTag(data.subarray(data.length - 16));
  try {
    return Buffer.concat([decipher.update(data.subarray(17, data.length - 16)), decipher.final()]);
  } catch (error) {
    throw new Error(`Morceau chiffré ${index + 1} altéré ou déplacé : déchiffrement refusé.`, { cause: error });
  }
}

/**
 * Lecteur d'un fichier : écrit dans `sink` les octets en clair de `range` (tout le fichier si
 * `null`). Morceaux résolus un temps d'avance. Un morceau dont l'empreinte est connue est lu en entier,
 * vérifié (et déchiffré), puis livré ou découpé : un seul en mémoire à la fois. Seuls les morceaux de
 * Disbox d'origine, sans empreinte, sont livrés au fil de la lecture. `prepare()` résout le premier
 * morceau : une erreur à ce stade (webhook supprimé…) peut encore devenir une réponse JSON.
 */
export function fileReader(file: FileDetail, range: ByteRange | null, deps: DownloadDeps, signal: AbortSignal) {
  const { chunks } = file;
  const sizes = plainSizes(file);
  if (file.encryption !== null && (sizes === null || !deps.fileKey)) {
    throw new HttpError('CONFLICT', 'La clé ou la disposition de ce fichier chiffré est introuvable.');
  }
  const total = sizes?.reduce((sum, size) => sum + size, 0) ?? null;
  const parts: Part[] =
    sizes === null
      ? chunks.map((_, index) => ({ index, start: 0, end: -1 }))
      : total === 0
        ? []
        : planRange(sizes, range ?? { start: 0, end: (total ?? 0) - 1 });

  const resolved = new Map<number, Promise<DiscordAttachment>>();
  const attachmentOf = (index: number): Promise<DiscordAttachment> => {
    let promise = resolved.get(index);
    if (!promise) {
      const chunk = chunks[index];
      promise = chunk
        ? resolveAttachment(deps.client, chunk, index, signal)
        : Promise.reject(new Error(`Morceau ${index + 1} manquant.`));
      promise.catch(() => {});
      resolved.set(index, promise);
    }
    return promise;
  };
  const refresh = (index: number): Promise<DiscordAttachment> => {
    resolved.delete(index);
    return attachmentOf(index);
  };

  return {
    /** Taille en clair du fichier, ou `null` si elle n'est pas connue d'avance. */
    total,
    async prepare(): Promise<void> {
      if (parts[0]) {
        await attachmentOf(parts[0].index);
      }
    },
    async pipe(sink: ByteSink): Promise<void> {
      for (const [position, part] of parts.entries()) {
        const next = parts[position + 1];
        if (next) {
          // Un temps d'avance ; un échec éventuel ressort au tour suivant.
          attachmentOf(next.index).catch(() => undefined);
        }
        const chunk = chunks[part.index];
        if (!chunk) {
          throw new Error(`Morceau ${part.index + 1} manquant.`);
        }
        const fetchPart = (stored: Part, output: ByteSink): Promise<void> =>
          copyStoredBytes(stored, chunk, () => attachmentOf(part.index), () => refresh(part.index), deps, signal, output);
        if (file.encryption === null && chunk.sha256 === undefined) {
          await fetchPart(part, sink);
          continue;
        }
        const stored = Buffer.allocUnsafe(chunk.size ?? (await attachmentOf(part.index)).size);
        let filled = 0;
        await fetchPart({ index: part.index, start: 0, end: stored.length - 1 }, (bytes) => {
          stored.set(bytes, filled);
          filled += bytes.length;
          return Promise.resolve();
        });
        const plain = file.encryption === null || !deps.fileKey ? stored : decryptStoredChunk(deps.fileKey, file.id, chunk, part.index, stored);
        await sink(part.end < 0 ? plain : plain.subarray(part.start, part.end + 1));
      }
    },
  };
}

/** Envoie le fichier reconstitué en flux, avec prise en charge de `Range` quand les tailles sont connues. */
export async function sendFileDownload(
  req: Request,
  res: Response,
  file: FileDetail,
  deps: DownloadDeps,
  disposition: 'attachment' | 'inline' = 'attachment',
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  requireDownloadable(file);
  const total = knownPlainSize(file);
  let range: ByteRange | null = null;
  if (total !== null && total > 0) {
    const requested = parseRangeHeader(req.get('range'), total);
    if (requested === 'invalid') {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    range = requested;
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  });
  const { signal } = controller;
  const reader = fileReader(file, range, deps, signal);
  // Une erreur avant le premier octet (webhook supprimé…) devient une réponse JSON normale.
  await reader.prepare();

  res.status(range ? 206 : 200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDisposition(file.name, disposition));
  if (total !== null) {
    res.setHeader('Content-Length', String(range ? range.end - range.start + 1 : total));
    // Un écart avec la taille annoncée est une erreur, jamais un fichier tronqué en silence.
    res.strictContentLength = true;
  }
  res.setHeader('Accept-Ranges', total === null ? 'none' : 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  for (const [name, value] of Object.entries(extraHeaders)) {
    res.setHeader(name, value);
  }
  if (range) {
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total ?? '*'}`);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.flushHeaders();

  try {
    await reader.pipe(responseSink(res, signal));
    res.end();
  } catch (error) {
    if (signal.aborted) {
      deps.logger.debug('Téléchargement interrompu par le navigateur', { file: file.id });
      return;
    }
    deps.logger.error('Échec du téléchargement', { file: file.id, error });
    // Couper la connexion signale l'échec au navigateur au lieu de livrer un fichier tronqué.
    res.destroy(error instanceof Error ? error : new Error(String(error)));
  }
}
