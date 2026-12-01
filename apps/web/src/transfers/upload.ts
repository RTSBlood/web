import {
  DiscordError,
  MIB,
  MIN_CHUNK_SIZE,
  abortableSleep,
  nextAvailableName,
  sha256Hex,
  type ChunkRef,
  type DiscordWebhookClient,
  type FileDetail,
  type FileEntry,
} from '@disbox/shared';
import { ApiError, type Api } from '../api.ts';
import { fingerprint, sameSource } from '../lib/files.ts';
import { formatBytes } from '../lib/format.ts';
import type { TaskContext } from './store.ts';

export interface UploadDeps {
  readonly api: Api;
  readonly driveId: string;
  readonly client: () => Promise<DiscordWebhookClient>;
  /** Taille de morceau actuelle du disque. */
  readonly chunkSize: () => number;
  /** Mémorise une taille plus petite après un refus de Discord. */
  readonly learnChunkSize: (size: number) => Promise<void>;
}

export type UploadTarget =
  | { readonly parentId: number | null; readonly name: string; readonly taken: Set<string> }
  | { readonly resume: FileDetail };

/** Réessaie une écriture de métadonnées quand le serveur est momentanément injoignable. */
async function persist<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const transient = error instanceof ApiError && (error.status === 0 || error.status >= 500);
      if (!transient || attempt >= 4) {
        throw error;
      }
      await abortableSleep(500 * 2 ** attempt);
    }
  }
}

async function createEntry(deps: UploadDeps, target: Extract<UploadTarget, { name: string }>, file: File): Promise<FileEntry> {
  const source = await fingerprint(file);
  let name = target.name;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await deps.api.createFile(deps.driveId, { parentId: target.parentId, name, type: 'file', status: 'uploading', source });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NAME_TAKEN') || attempt >= 5) {
        throw error;
      }
      target.taken.add(name);
      name = nextAvailableName(name, target.taken);
    }
  }
}

/**
 * Envoie un fichier morceau par morceau. Après chaque morceau, la liste est enregistrée
 * sur le serveur : un envoi interrompu se reprend là où il s'est arrêté.
 */
export async function uploadFile(deps: UploadDeps, file: File, target: UploadTarget, context: TaskContext): Promise<FileEntry> {
  let entry: FileEntry;
  const chunks: ChunkRef[] = [];
  if ('resume' in target) {
    if (target.resume.source && !sameSource(target.resume.source, await fingerprint(file))) {
      throw new Error('Ce fichier ne correspond pas à l’envoi interrompu (taille ou contenu différents).');
    }
    entry = target.resume;
    chunks.push(...target.resume.chunks);
  } else {
    entry = await createEntry(deps, target, file);
  }
  context.bindFile(entry.id);

  try {
    return await sendChunks(deps, file, entry, chunks, context);
  } catch (error) {
    // Aucun morceau enregistré : une ligne « Envoi interrompu » vide n'aurait rien à reprendre.
    if (!('resume' in target) && chunks.length === 0) {
      await deps.api.deleteFile(deps.driveId, entry.id).catch(() => undefined);
    }
    throw error;
  }
}

/** Envoie les morceaux restants ; `chunks` ne contient que des morceaux déjà enregistrés sur le serveur. */
async function sendChunks(
  deps: UploadDeps,
  file: File,
  entry: FileEntry,
  chunks: ChunkRef[],
  context: TaskContext,
): Promise<FileEntry> {
  const client = await deps.client();
  let offset = chunks.reduce((total, chunk) => total + (chunk.size ?? 0), 0);
  let chunkSize = deps.chunkSize();
  context.progress(offset, file.size);

  while (offset < file.size) {
    context.signal.throwIfAborted();
    const end = Math.min(offset + chunkSize, file.size);
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    const sha256 = await sha256Hex(bytes);

    let message;
    try {
      message = await client.sendFile(`${entry.id}_${chunks.length}`, new Blob([bytes]), context.signal);
    } catch (error) {
      if (error instanceof DiscordError && error.kind === 'payload-too-large' && chunkSize > MIN_CHUNK_SIZE) {
        chunkSize = Math.max(MIN_CHUNK_SIZE, Math.floor(chunkSize / 2 / MIB) * MIB);
        context.note(`Discord refuse des morceaux aussi gros : passage à ${formatBytes(chunkSize)}.`);
        await deps.learnChunkSize(chunkSize);
        continue;
      }
      throw error;
    }

    const attachment = message.attachments[0];
    if (!attachment || attachment.size !== bytes.length) {
      await client.deleteMessage(message.id).catch(() => undefined);
      throw new Error('Discord a enregistré un morceau incomplet. Relancez l’envoi pour le reprendre.');
    }
    const chunk: ChunkRef = { messageId: message.id, size: bytes.length, sha256 };
    try {
      await persist(() => deps.api.updateFile(deps.driveId, entry.id, { chunks: [...chunks, chunk], size: end }));
    } catch (error) {
      // Sans métadonnées, ce morceau serait introuvable : on le retire de Discord.
      await client.deleteMessage(message.id).catch(() => undefined);
      throw error;
    }
    chunks.push(chunk);
    offset = end;
    context.note(null);
    context.progress(offset, file.size);
  }

  return persist(() =>
    deps.api.updateFile(deps.driveId, entry.id, { chunks, size: file.size, status: 'complete', source: null }),
  );
}
