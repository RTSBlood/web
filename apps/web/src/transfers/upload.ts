import {
  DiscordError,
  GUARANTEED_TIER_MIB,
  abortableSleep,
  chunkPayloadSize,
  decodeBase64Url,
  encryptChunk,
  importFileKey,
  missingRanges,
  nextAvailableName,
  sha256Bytes,
  type ChunkRef,
  type ChunkTier,
  type DiscordMessage,
  type DiscordWebhookClient,
  type FileDetail,
  type FileEntry,
  type FileKey,
} from '@disbox/shared';
import { ApiError, type Api } from '../api.ts';
import { fingerprint, sameSource } from '../lib/files.ts';
import type { UploadSlots } from './slots.ts';
import type { TaskContext } from './store.ts';
import type { TierSession } from './tiers.ts';

export interface UploadDeps {
  readonly api: Api;
  readonly driveId: string;
  readonly client: () => Promise<DiscordWebhookClient>;
  /** Paliers de taille des morceaux, partagés par les envois du disque. */
  readonly tiers: TierSession;
  /** Créneaux d'envoi du disque (requêtes simultanées et mémoire). */
  readonly slots: UploadSlots;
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

/** Clé du contenu si le fichier est chiffré, sinon `null`. */
async function fileKeyOf(deps: UploadDeps, fileId: number): Promise<FileKey | null> {
  const raw = await deps.api.fileKey(deps.driveId, fileId);
  return raw === null ? null : importFileKey(decodeBase64Url(raw));
}

/**
 * Enregistre la liste des morceaux sur le serveur : un seul enregistrement en vol par fichier,
 * les demandes rapprochées sont regroupées, et chaque liste envoyée contient toute la précédente.
 */
class ChunkSaver {
  readonly #save: (chunks: readonly ChunkRef[]) => Promise<void>;
  readonly #chunks: readonly ChunkRef[];
  #running: Promise<void> | null = null;
  #dirty = false;
  #stopped = false;
  /** Nombre de morceaux (en tête de liste) connus du serveur. */
  saved: number;
  error: unknown = null;

  constructor(chunks: readonly ChunkRef[], save: (chunks: readonly ChunkRef[]) => Promise<void>) {
    this.#chunks = chunks;
    this.#save = save;
    this.saved = chunks.length;
  }

  schedule(): void {
    this.#dirty = true;
    // Sans ce garde-fou, la boucle se terminerait avant d'être rangée dans `#running`, qui
    // garderait une promesse résolue : `flush()` et `stop()` tourneraient sans fin.
    if (this.#stopped || this.error !== null) {
      return;
    }
    this.#running ??= this.#loop();
  }

  async #loop(): Promise<void> {
    try {
      while (this.#dirty && !this.#stopped && this.error === null) {
        this.#dirty = false;
        // La liste ne fait que grandir : l'instantané contient tout ce qui a déjà été enregistré.
        const snapshot = this.#chunks.slice();
        try {
          await this.#save(snapshot);
          this.saved = snapshot.length;
        } catch (error) {
          this.error = error;
        }
      }
    } finally {
      this.#running = null;
    }
  }

  /** Attend que tout soit enregistré. */
  async flush(): Promise<void> {
    while (this.#running) {
      await this.#running;
    }
    if (this.#dirty && this.error === null) {
      this.schedule();
      await this.flush();
    }
  }

  /** Ne lance plus de nouvel enregistrement et attend celui en cours. */
  async stop(): Promise<void> {
    this.#stopped = true;
    while (this.#running) {
      await this.#running;
    }
  }
}

interface Piece {
  readonly start: number;
  readonly end: number;
  readonly tier: ChunkTier;
  readonly probe: boolean;
  /** Annule ce seul morceau (redécoupage après un refus de Discord). */
  readonly controller: AbortController;
}

function insertRange(pending: { start: number; end: number }[], range: { start: number; end: number }): void {
  pending.push(range);
  pending.sort((a, b) => a.start - b.start);
}

function isNetworkFailure(error: unknown): boolean {
  return error instanceof DiscordError && (error.kind === 'network' || error.kind === 'timeout');
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function tierNote(from: ChunkTier, to: ChunkTier): string {
  return `Discord refuse les morceaux de ${from} Mio sur ce serveur : passage à ${to} Mio.`;
}

/**
 * Retire de Discord les morceaux envoyés que le serveur n'a pas enregistrés (introuvables plus
 * tard). Si un enregistrement a échoué, le serveur l'a peut-être appliqué sans que la réponse
 * arrive : sa liste est relue, et sans réponse rien n'est supprimé (un message orphelin coûte
 * de la place, un morceau enregistré puis supprimé rendrait le fichier illisible).
 */
async function removeUnrecorded(
  deps: UploadDeps,
  client: DiscordWebhookClient,
  fileId: number,
  unsaved: readonly ChunkRef[],
  saveError: unknown,
  onSaved: (count: number) => void,
): Promise<void> {
  if (unsaved.length === 0) {
    return;
  }
  let recorded = new Set<string>();
  if (saveError !== null) {
    try {
      const chunks = (await deps.api.file(deps.driveId, fileId)).chunks;
      recorded = new Set(chunks.map((chunk) => chunk.messageId));
      onSaved(chunks.length);
    } catch {
      return;
    }
  }
  for (const chunk of unsaved) {
    if (!recorded.has(chunk.messageId)) {
      await client.deleteMessage(chunk.messageId).catch(() => undefined);
    }
  }
}

/**
 * Envoie un fichier. Les morceaux partent en parallèle (dans la limite des créneaux du disque),
 * à la taille du palier courant ; un refus de Discord fait redescendre d'un palier sans arrêter
 * l'envoi. La liste est enregistrée au fur et à mesure : un envoi interrompu reprend ses trous.
 */
export async function uploadFile(deps: UploadDeps, file: File, target: UploadTarget, context: TaskContext): Promise<FileEntry> {
  let entry: FileEntry;
  let existing: readonly ChunkRef[] = [];
  if ('resume' in target) {
    if (target.resume.source && !sameSource(target.resume.source, await fingerprint(file))) {
      throw new Error('Ce fichier ne correspond pas à l’envoi interrompu (taille ou contenu différents).');
    }
    if (target.resume.chunks.some((chunk) => chunk.offset === undefined || chunk.plainSize === undefined)) {
      throw new Error('Cet envoi interrompu ne peut pas être repris : supprimez-le puis renvoyez le fichier.');
    }
    entry = target.resume;
    existing = target.resume.chunks;
  } else {
    entry = await createEntry(deps, target, file);
  }
  context.bindFile(entry.id);

  let saved = existing.length;
  try {
    return await sendChunks(deps, file, entry, existing, context, (count) => {
      saved = count;
    });
  } catch (error) {
    // Aucun morceau enregistré : une ligne « Envoi interrompu » vide n'aurait rien à reprendre.
    if (!('resume' in target) && saved === 0) {
      await deps.api.deleteFile(deps.driveId, entry.id).catch(() => undefined);
    }
    throw error;
  }
}

async function sendChunks(
  deps: UploadDeps,
  file: File,
  entry: FileEntry,
  existing: readonly ChunkRef[],
  context: TaskContext,
  onSaved: (count: number) => void,
): Promise<FileEntry> {
  const client = await deps.client();
  const key = await fileKeyOf(deps, entry.id);
  const confirmed: ChunkRef[] = [...existing];
  const saver = new ChunkSaver(confirmed, async (chunks) => {
    await persist(() => deps.api.updateFile(deps.driveId, entry.id, { chunks: [...chunks], size: file.size }));
    onSaved(chunks.length);
  });
  const pending = missingRanges(existing, file.size);
  const inflight = new Set<Piece>();
  const running = new Set<Promise<void>>();
  let done = existing.reduce((total, chunk) => total + (chunk.plainSize ?? 0), 0);
  let counter = existing.length;
  let fatal: { error: unknown } | null = null;
  context.progress(done, file.size);

  const fail = (error: unknown): void => {
    fatal ??= { error };
    for (const piece of inflight) {
      piece.controller.abort(error);
    }
  };

  const sendPiece = async (piece: Piece): Promise<void> => {
    const signal = AbortSignal.any([context.signal, piece.controller.signal]);
    // Morceau annulé pour être redécoupé à un palier inférieur : sa plage repart dans la file.
    const resplit = (): boolean => {
      if (!piece.controller.signal.aborted || context.signal.aborted || fatal !== null) {
        return false;
      }
      deps.tiers.released(piece.tier);
      insertRange(pending, { start: piece.start, end: piece.end });
      return true;
    };
    const plain = new Uint8Array(await file.slice(piece.start, piece.end).arrayBuffer());
    if (signal.aborted) {
      if (resplit()) {
        return;
      }
      deps.tiers.released(piece.tier);
      signal.throwIfAborted();
    }
    const plainSha256 = await sha256Bytes(plain);
    const body = key ? await encryptChunk(key, entry.id, piece.start, plain) : plain;
    const sha256 = key ? await sha256Bytes(body) : plainSha256;
    let message: DiscordMessage;
    try {
      // Au-dessus du palier garanti, Discord peut couper la connexion au lieu de répondre 413.
      const options = piece.tier > GUARANTEED_TIER_MIB ? { maxAttempts: 2 } : {};
      message = await client.sendFile(`${entry.id}_${counter++}.bin`, new Blob([body]), signal, options);
    } catch (error) {
      if (resplit()) {
        return;
      }
      const tooLarge = error instanceof DiscordError && error.kind === 'payload-too-large';
      // Deux coupures de suite, mais Discord répond : c'est la taille qui pose problème. Si Discord
      // ne répond pas non plus, c'est une vraie coupure réseau.
      let cut = false;
      if (!tooLarge && piece.tier > GUARANTEED_TIER_MIB && isNetworkFailure(error)) {
        cut = await client.getInfo(context.signal).then(
          () => true,
          () => false,
        );
      }
      if (!tooLarge && !cut) {
        deps.tiers.released(piece.tier);
        throw error;
      }
      const rejection = deps.tiers.rejected(piece.tier);
      if (rejection.exhausted) {
        throw error;
      }
      if (rejection.change) {
        const { to } = rejection.change;
        context.note(tierNote(rejection.change.from, to));
        for (const other of inflight) {
          if (other !== piece && other.tier > to) {
            other.controller.abort(new DOMException('Morceau redécoupé.', 'AbortError'));
          }
        }
      }
      insertRange(pending, { start: piece.start, end: piece.end });
      return;
    }

    const attachment = message.attachments[0];
    if (!attachment || attachment.size !== body.length) {
      await client.deleteMessage(message.id).catch(() => undefined);
      throw new Error('Discord a enregistré un morceau incomplet. Relancez l’envoi pour le reprendre.');
    }
    deps.tiers.accepted(piece.tier);
    confirmed.push({
      messageId: message.id,
      size: body.length,
      sha256,
      offset: piece.start,
      plainSize: plain.length,
      plainSha256,
    });
    done += plain.length;
    context.progress(done, file.size);
    saver.schedule();
  };

  try {
    while (fatal === null) {
      context.signal.throwIfAborted();
      if (saver.error !== null) {
        throw asError(saver.error);
      }
      if (pending.length === 0) {
        if (running.size === 0) {
          break;
        }
        await Promise.race(running);
        continue;
      }
      // Le palier est choisi quand le créneau se libère : les réponses reçues entre-temps comptent.
      const release = await deps.slots.acquire(() => chunkPayloadSize(deps.tiers.peek()), context.signal);
      const range = pending[0];
      if (fatal !== null || !range) {
        release();
        continue;
      }
      const choice = deps.tiers.next();
      const end = Math.min(range.end, range.start + chunkPayloadSize(choice.tier));
      const piece: Piece = { start: range.start, end, tier: choice.tier, probe: choice.probe, controller: new AbortController() };
      if (end >= range.end) {
        pending.shift();
      } else {
        range.start = end;
      }
      inflight.add(piece);
      const task: Promise<void> = sendPiece(piece)
        .catch(fail)
        .finally(() => {
          release();
          inflight.delete(piece);
          running.delete(task);
        });
      running.add(task);
    }
    if (fatal !== null) {
      throw asError((fatal as { error: unknown }).error);
    }
    await saver.flush();
    if (saver.error !== null) {
      throw asError(saver.error);
    }
  } catch (error) {
    fail(error);
    await Promise.allSettled(running);
    await saver.stop();
    await removeUnrecorded(deps, client, entry.id, confirmed.slice(saver.saved), saver.error, onSaved);
    throw context.signal.aborted ? (context.signal.reason as Error) : error;
  }

  context.note(null);
  return persist(() =>
    deps.api.updateFile(deps.driveId, entry.id, { chunks: confirmed, size: file.size, status: 'complete', source: null }),
  );
}
