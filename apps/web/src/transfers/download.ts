import {
  DISCORD_CDN_HOSTS,
  decodeBase64Url,
  decryptChunk,
  importFileKey,
  replaceBidiControls,
  sha256Hex,
  type DiscordWebhookClient,
  type FileDetail,
  type FileEntry,
  type FileKey,
} from '@disbox/shared';
import type { Api } from '../api.ts';
import type { TaskContext } from './store.ts';

interface SaveFilePickerOptions {
  readonly suggestedName?: string;
}

declare global {
  interface Window {
    /** File System Access API : Chromium uniquement, d'où la détection systématique. */
    showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
  }
}

export interface DownloadDeps {
  readonly api: Api;
  readonly driveId: string;
  readonly client: () => Promise<DiscordWebhookClient>;
}

/** Le CDN a refusé la lecture directe (CORS) avant tout octet écrit : on passe par le serveur. */
class DirectUnavailable extends Error {}

/** Mémorisé pour la session : inutile de retenter le CDN à chaque fichier. */
let directBlocked = false;

export function canSaveWithPicker(): boolean {
  return typeof window.showSaveFilePicker === 'function';
}

/** Ouvre le sélecteur d'emplacement ; `null` si l'utilisateur annule. Doit suivre un clic. */
export async function pickSaveTarget(name: string): Promise<FileSystemFileHandle | null> {
  try {
    return (await window.showSaveFilePicker?.({ suggestedName: replaceBidiControls(name) })) ?? null;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    throw error;
  }
}

/** Téléchargement natif du navigateur : le serveur reconstitue et vérifie le fichier en flux. */
export function startBrowserDownload(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

async function readExactly(response: Response, size: number, onBytes: (count: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) {
    throw new Error('Réponse vide du CDN Discord.');
  }
  const buffer = new Uint8Array(size);
  let offset = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (offset + value.length > size) {
      await reader.cancel();
      throw new Error('Morceau plus long que prévu : fichier altéré.');
    }
    buffer.set(value, offset);
    offset += value.length;
    onBytes(offset);
  }
  if (offset !== size) {
    throw new Error('Morceau incomplet : la connexion a été interrompue.');
  }
  return buffer;
}

/** Destination d'un fichier : fichier choisi par l'utilisateur, ou fichier d'un dossier recréé. */
export interface ContentTarget {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
}

/** Ce dont a besoin la copie d'un fichier : annulation et progression (octets en clair écrits). */
export interface CopyContext {
  readonly signal: AbortSignal;
  progress(written: number): void;
}

async function fileKeyOf(deps: DownloadDeps, file: FileDetail): Promise<FileKey | null> {
  if (!file.encryption) {
    return null;
  }
  const raw = await deps.api.fileKey(deps.driveId, file.id);
  if (raw === null) {
    throw new Error('La clé de ce fichier chiffré est introuvable.');
  }
  return importFileKey(decodeBase64Url(raw));
}

/**
 * Lit chaque morceau directement sur le CDN, vérifie taille et empreinte, le déchiffre au besoin
 * (le tag est vérifié avant d'écrire quoi que ce soit), puis l'écrit.
 */
async function copyDirect(deps: DownloadDeps, file: FileDetail, writable: ContentTarget, context: CopyContext): Promise<void> {
  const client = await deps.client();
  const key = await fileKeyOf(deps, file);
  let written = 0;
  for (const [index, chunk] of file.chunks.entries()) {
    let bytes: Uint8Array<ArrayBuffer> | undefined;
    for (let attempt = 1; !bytes; attempt += 1) {
      const message = await client.getMessage(chunk.messageId, context.signal);
      const attachment = message.attachments[0];
      if (!attachment || !DISCORD_CDN_HOSTS.includes(new URL(attachment.url).hostname)) {
        throw new Error(`Le morceau ${index + 1} est introuvable sur Discord.`);
      }
      const size = chunk.size ?? attachment.size;
      if (attachment.size !== size) {
        throw new Error(`Le morceau ${index + 1} n’a pas la taille attendue : fichier altéré.`);
      }
      let response: Response;
      try {
        response = await fetch(attachment.url, {
          mode: 'cors',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal: context.signal,
        });
      } catch (error) {
        if (context.signal.aborted) {
          throw error;
        }
        if (written === 0 && index === 0) {
          throw new DirectUnavailable('Lecture directe refusée par le CDN.', { cause: error });
        }
        if (attempt >= 3) {
          throw new Error(`Lecture du morceau ${index + 1} impossible.`, { cause: error });
        }
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (attempt >= 3) {
          throw new Error(`Le CDN Discord a répondu ${response.status} pour le morceau ${index + 1}.`);
        }
        continue;
      }
      try {
        bytes = await readExactly(response, size, (count) => context.progress(written + Math.min(count, chunk.plainSize ?? count)));
      } catch (error) {
        // Connexion coupée en pleine lecture : le morceau est relu en entier, comme après un échec de `fetch`.
        if (context.signal.aborted) {
          throw error;
        }
        if (attempt >= 3) {
          throw error instanceof TypeError
            ? new Error(`Lecture du morceau ${index + 1} interrompue : vérifiez votre connexion.`, { cause: error })
            : error;
        }
      }
    }
    if (chunk.sha256 && (await sha256Hex(bytes)) !== chunk.sha256) {
      throw new Error(`Empreinte SHA-256 invalide pour le morceau ${index + 1} : fichier altéré.`);
    }
    const plain =
      key === null
        ? bytes
        : await decryptChunk(key, file.id, chunk.offset ?? -1, chunk.plainSize ?? -1, bytes).catch((error: unknown) => {
            throw new Error(`Morceau ${index + 1} altéré ou déplacé : déchiffrement refusé.`, { cause: error });
          });
    await writable.write(plain);
    written += plain.length;
    context.progress(written);
  }
}

/** Reçoit le flux déjà vérifié (et déchiffré) par le serveur et l'écrit sur le disque. */
async function copyFromServer(deps: DownloadDeps, file: FileDetail, writable: ContentTarget, context: CopyContext): Promise<void> {
  const response = await fetch(deps.api.downloadUrl(deps.driveId, file.id), {
    credentials: 'same-origin',
    signal: context.signal,
  });
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Le serveur a répondu ${response.status}.`);
  }
  const reader = response.body.getReader();
  let written = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    await writable.write(value);
    written += value.length;
    context.progress(written);
  }
  if (written !== file.size) {
    throw new Error('Téléchargement interrompu : fichier incomplet.');
  }
}

/**
 * Écrit le contenu d'un fichier : lecture directe depuis Discord quand le navigateur le permet,
 * sinon via le serveur. Renvoie le chemin réellement emprunté.
 */
export async function writeFileContent(
  deps: DownloadDeps,
  file: FileDetail,
  target: ContentTarget,
  context: CopyContext,
): Promise<'direct' | 'server'> {
  if (!directBlocked) {
    try {
      await copyDirect(deps, file, target, context);
      return 'direct';
    } catch (error) {
      if (!(error instanceof DirectUnavailable)) {
        throw error;
      }
      directBlocked = true;
    }
  }
  await copyFromServer(deps, file, target, context);
  return 'server';
}

/** Télécharge vers un fichier choisi par l'utilisateur ; renvoie le chemin réellement emprunté. */
export async function downloadToHandle(
  deps: DownloadDeps,
  entry: FileEntry,
  handle: FileSystemFileHandle,
  context: TaskContext,
): Promise<'direct' | 'server'> {
  const writable = await handle.createWritable();
  try {
    const file = await deps.api.file(deps.driveId, entry.id);
    context.progress(0, file.size);
    const route = await writeFileContent(deps, file, writable, {
      signal: context.signal,
      progress: (written) => context.progress(written, file.size),
    });
    await writable.close();
    return route;
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}
