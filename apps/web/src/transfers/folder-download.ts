import { sha256Hex, uniqueLocalName, type FileDetail, type FileEntry } from '@disbox/shared';
import { errorMessage } from '../api.ts';
import { countLabel } from '../lib/format.ts';
import { ancestorsOf, childrenOf, type DriveTree } from '../lib/tree.ts';
import { writeFileContent, type DownloadDeps } from './download.ts';
import type { TaskContext } from './store.ts';

interface DirectoryPickerOptions {
  readonly id?: string;
  readonly mode?: 'read' | 'readwrite';
  readonly startIn?: string;
}

interface PermissionCapable {
  queryPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>;
}

declare global {
  interface Window {
    /** File System Access API : Chromium uniquement, d'où la détection systématique. */
    showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
  }
}

export function canRecreateFolders(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

/** Ouvre le sélecteur de dossier ; `null` si l'utilisateur annule. Doit être appelé pendant le clic. */
export async function pickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await window.showDirectoryPicker?.({ id: 'disbox-telechargements', mode: 'readwrite', startIn: 'downloads' })) ?? null;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    throw error;
  }
}

/** Vérifie (et demande si besoin) le droit d'écrire dans le dossier choisi. */
export async function ensureWritable(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const capable = handle as FileSystemDirectoryHandle & PermissionCapable;
  if (!capable.queryPermission) {
    return true;
  }
  if ((await capable.queryPermission({ mode: 'readwrite' })) === 'granted') {
    return true;
  }
  return (await capable.requestPermission?.({ mode: 'readwrite' })) === 'granted';
}

/** Vrai si le dossier choisi contient déjà un élément de ce nom. */
export async function existingDirectory(parent: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await parent.getDirectoryHandle(name);
    return true;
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'TypeMismatchError')) {
      return error.name === 'TypeMismatchError';
    }
    throw error;
  }
}

/** Noms déjà présents dans un dossier local (pour proposer « Nom (2) »). */
export async function localNames(parent: FileSystemDirectoryHandle): Promise<Set<string>> {
  const names = new Set<string>();
  for await (const name of (parent as unknown as { keys(): AsyncIterable<string> }).keys()) {
    names.add(name.toLowerCase());
  }
  return names;
}

export interface FolderPlan {
  /** Dossiers à créer (chemins locaux relatifs), parents avant enfants, vides compris. */
  readonly directories: readonly (readonly string[])[];
  readonly files: readonly { readonly entry: FileEntry; readonly path: readonly string[] }[];
  /** Envois inachevés, ignorés. */
  readonly incomplete: number;
  readonly totalBytes: number;
}

/**
 * Arborescence à recréer à partir des éléments choisis : noms rendus compatibles avec Windows et
 * départagés par dossier (le plus ancien garde son nom), comme dans un ZIP.
 */
export function planFolderDownload(tree: DriveTree, roots: readonly FileEntry[]): FolderPlan {
  const directories: string[][] = [];
  const files: { entry: FileEntry; path: string[] }[] = [];
  let incomplete = 0;
  let totalBytes = 0;
  const visit = (entry: FileEntry, prefix: readonly string[], taken: Set<string>, seen: Set<number>): void => {
    if (seen.has(entry.id)) {
      return;
    }
    seen.add(entry.id);
    const path = [...prefix, uniqueLocalName(entry.name, taken)];
    if (entry.type === 'directory') {
      directories.push(path);
      const inner = new Set<string>();
      for (const child of childrenOf(tree, entry.id).toSorted((a, b) => a.id - b.id)) {
        visit(child, path, inner, seen);
      }
      return;
    }
    if (entry.status !== 'complete') {
      incomplete += 1;
      return;
    }
    files.push({ entry, path });
    totalBytes += entry.size;
  };
  const taken = new Set<string>();
  const seen = new Set<number>();
  // Un élément déjà compris dans un dossier sélectionné reste à sa place dans ce dossier.
  const selected = new Set(roots.map((root) => root.id));
  const topLevel = roots.filter((root) => !ancestorsOf(tree, root.id).some((ancestor) => selected.has(ancestor.id)));
  for (const root of topLevel.toSorted((a, b) => a.id - b.id)) {
    visit(root, [], taken, seen);
  }
  return { directories, files, incomplete, totalBytes };
}

/** Vrai si le fichier local a exactement le contenu attendu (empreinte en clair de chaque morceau). */
export async function sameContent(local: File, detail: FileDetail): Promise<boolean> {
  if (local.size !== detail.size) {
    return false;
  }
  for (const chunk of detail.chunks) {
    if (chunk.offset === undefined || chunk.plainSize === undefined || chunk.plainSha256 === undefined) {
      // Ancien fichier sans empreinte en clair : impossible à vérifier, on le retélécharge.
      return false;
    }
    const bytes = new Uint8Array(await local.slice(chunk.offset, chunk.offset + chunk.plainSize).arrayBuffer());
    if ((await sha256Hex(bytes)) !== chunk.plainSha256) {
      return false;
    }
  }
  return true;
}

export interface FolderDownloadOptions {
  /** Compare le contenu des fichiers déjà présents au lieu de la seule taille. */
  readonly verify: boolean;
}

export interface FolderDownloadResult {
  readonly downloaded: number;
  readonly present: number;
  readonly failed: readonly { readonly path: string; readonly message: string }[];
  readonly incomplete: number;
}

/**
 * Recrée l'arborescence dans `target` puis télécharge chaque fichier. Un fichier déjà présent
 * avec la même taille (et le même contenu si demandé) est ignoré : c'est la reprise. Un fichier
 * en échec n'arrête pas les autres. Chaque fichier est écrit via un fichier temporaire du
 * navigateur : un fichier partiel n'apparaît jamais comme complet.
 */
export async function downloadFolder(
  deps: DownloadDeps,
  target: FileSystemDirectoryHandle,
  plan: FolderPlan,
  options: FolderDownloadOptions,
  context: TaskContext,
): Promise<FolderDownloadResult> {
  const handles = new Map<string, FileSystemDirectoryHandle>([['', target]]);
  const directoryOf = async (path: readonly string[]): Promise<FileSystemDirectoryHandle> => {
    let current = target;
    for (let depth = 1; depth <= path.length; depth += 1) {
      const key = path.slice(0, depth).join('/');
      let handle = handles.get(key);
      if (!handle) {
        handle = await current.getDirectoryHandle(path[depth - 1] ?? '', { create: true });
        handles.set(key, handle);
      }
      current = handle;
    }
    return current;
  };

  for (const path of plan.directories) {
    context.signal.throwIfAborted();
    await directoryOf(path);
  }

  let finished = 0;
  let downloaded = 0;
  let present = 0;
  const failed: { path: string; message: string }[] = [];
  context.progress(0, plan.totalBytes);

  for (const { entry, path } of plan.files) {
    context.signal.throwIfAborted();
    const label = path.join('/');
    context.note(`En cours : ${label}`);
    const name = path.at(-1) ?? entry.name;
    try {
      const directory = await directoryOf(path.slice(0, -1));
      const existing = await directory.getFileHandle(name).then(
        (handle) => handle.getFile(),
        () => null,
      );
      if (existing && existing.size === entry.size) {
        const detail = options.verify ? await deps.api.file(deps.driveId, entry.id) : null;
        if (!detail || (await sameContent(existing, detail))) {
          present += 1;
          finished += entry.size;
          context.progress(finished, plan.totalBytes);
          continue;
        }
      }
      const detail = await deps.api.file(deps.driveId, entry.id);
      const handle = await directory.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      try {
        await writeFileContent(deps, detail, writable, {
          signal: context.signal,
          progress: (written) => context.progress(finished + written, plan.totalBytes),
        });
        await writable.close();
      } catch (error) {
        // Le fichier temporaire est jeté : l'ancien contenu (ou rien) reste en place.
        await writable.abort().catch(() => undefined);
        throw error;
      }
      downloaded += 1;
    } catch (error) {
      if (context.signal.aborted) {
        throw error;
      }
      failed.push({ path: label, message: errorMessage(error) });
    }
    finished += entry.size;
    context.progress(finished, plan.totalBytes);
  }
  context.note(null);
  return { downloaded, present, failed, incomplete: plan.incomplete };
}

/** « 120 fichiers téléchargés, 30 déjà présents, 2 en échec », puis la liste des échecs. */
export function folderSummary(result: FolderDownloadResult): string {
  const parts = [countLabel(result.downloaded, 'fichier téléchargé', 'fichiers téléchargés')];
  if (result.present > 0) {
    parts.push(countLabel(result.present, 'déjà présent', 'déjà présents'));
  }
  if (result.failed.length > 0) {
    parts.push(`${result.failed.length} en échec`);
  }
  if (result.incomplete > 0) {
    parts.push(countLabel(result.incomplete, 'envoi inachevé ignoré', 'envois inachevés ignorés'));
  }
  let summary = `${parts.join(', ')}.`;
  if (result.failed.length > 0) {
    const shown = result.failed.slice(0, 5).map((failure) => `${failure.path} (${failure.message})`);
    const more = result.failed.length > 5 ? ` et ${result.failed.length - 5} autre(s)` : '';
    summary += ` Échecs : ${shown.join(' ; ')}${more}.`;
  }
  return summary;
}
