import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Request, Response } from 'express';
import {
  DISCORD_CDN_HOSTS,
  abortableSleep,
  knownTotalSize,
  parseRangeHeader,
  planRange,
  type ChunkRef,
  type DiscordAttachment,
  type DiscordWebhookClient,
  type FileDetail,
  type RangePart,
} from '@disbox/shared';
import { HttpError } from './errors.ts';
import type { Logger } from './logger.ts';

export interface DownloadDeps {
  readonly client: DiscordWebhookClient;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
}

interface Part extends RangePart {
  /** Taille connue du morceau, ou `undefined` pour un ancien fichier. */
  readonly size: number | undefined;
}

const MAX_CDN_ATTEMPTS = 5;

/** `Content-Disposition` avec repli ASCII et nom exact en UTF-8 (RFC 6266 / 8187). */
export function contentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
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
  if (!DISCORD_CDN_HOSTS.includes(new URL(attachment.url).hostname)) {
    throw new HttpError('UPSTREAM', `Adresse de pièce jointe inattendue pour le morceau ${index + 1}.`);
  }
  if (chunk.size !== undefined && attachment.size !== chunk.size) {
    throw new HttpError('UPSTREAM', `Le morceau ${index + 1} n’a pas la taille attendue : fichier altéré.`);
  }
  return attachment;
}

async function writeBytes(res: Response, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  if (!res.write(bytes)) {
    await once(res, 'drain', { signal });
  }
}

/**
 * Copie un morceau (ou une partie) du CDN vers la réponse. En cas de coupure, reprend
 * à l'octet près avec un en-tête `Range` ; vérifie l'empreinte SHA-256 si elle est connue.
 */
async function pipeChunk(
  res: Response,
  part: Part,
  chunk: ChunkRef,
  attachment: () => Promise<DiscordAttachment>,
  refresh: () => Promise<DiscordAttachment>,
  deps: DownloadDeps,
  signal: AbortSignal,
): Promise<void> {
  let current = await attachment();
  const size = part.size ?? current.size;
  const end = part.size === undefined ? size - 1 : part.end;
  const hash = chunk.sha256 !== undefined && part.start === 0 && end === size - 1 ? createHash('sha256') : null;
  let offset = part.start;
  let failures = 0;

  while (offset <= end) {
    try {
      const whole = offset === 0 && end === size - 1;
      const response = await deps.fetch(current.url, {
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
      // Si le CDN ignore `Range`, il renvoie tout depuis le début : on saute le déjà-envoyé.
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
        await writeBytes(res, bytes, signal);
        if (offset > end) {
          break;
        }
      }
      if (offset <= end) {
        throw new Error('Flux du CDN interrompu.');
      }
    } catch (error) {
      if (signal.aborted) {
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

/** Envoie le fichier reconstitué en flux, avec prise en charge de `Range` quand les tailles sont connues. */
export async function sendFileDownload(req: Request, res: Response, file: FileDetail, deps: DownloadDeps): Promise<void> {
  if (file.type !== 'file') {
    throw new HttpError('VALIDATION', 'Un dossier ne se télécharge pas directement.');
  }
  if (file.status !== 'complete') {
    throw new HttpError('CONFLICT', 'Ce fichier est incomplet : reprenez ou supprimez son envoi.');
  }

  const { chunks } = file;
  const knownTotal = knownTotalSize(chunks);
  const total = knownTotal ?? file.size;
  let range = { start: 0, end: total - 1 };
  let partial = false;
  if (knownTotal !== null && total > 0) {
    const requested = parseRangeHeader(req.get('range'), total);
    if (requested === 'invalid') {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    if (requested) {
      range = requested;
      partial = true;
    }
  }

  const parts: Part[] =
    knownTotal === null
      ? chunks.map((_, index) => ({ index, start: 0, end: -1, size: undefined }))
      : total === 0
        ? []
        : planRange(
            chunks.map((chunk) => chunk.size ?? 0),
            range,
          ).map((part) => ({ ...part, size: chunks[part.index]?.size }));

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  });
  const { signal } = controller;

  // Relire un message renvoie une URL signée fraîche ; le morceau suivant est résolu en avance.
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

  // Une erreur avant le premier octet (webhook supprimé…) devient une réponse JSON normale.
  if (parts[0]) {
    await attachmentOf(parts[0].index);
  }

  res.status(partial ? 206 : 200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDisposition(file.name));
  res.setHeader('Content-Length', String(total === 0 ? 0 : range.end - range.start + 1));
  res.setHeader('Accept-Ranges', knownTotal === null ? 'none' : 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  if (partial) {
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.flushHeaders();

  try {
    for (const [position, part] of parts.entries()) {
      const next = parts[position + 1];
      if (next) {
        void attachmentOf(next.index);
      }
      const chunk = chunks[part.index];
      if (!chunk) {
        throw new Error(`Morceau ${part.index + 1} manquant.`);
      }
      await pipeChunk(res, part, chunk, () => attachmentOf(part.index), () => refresh(part.index), deps, signal);
    }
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
