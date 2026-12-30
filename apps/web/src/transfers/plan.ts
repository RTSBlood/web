import { nextAvailableName, normalizeName, replaceBidiControls, validateName } from '@disbox/shared';
import { ApiError, type Api } from '../api.ts';
import { quoteName } from '../lib/format.ts';
import { childrenOf, type DriveTree } from '../lib/tree.ts';

/** Fichier choisi ou déposé, avec ses dossiers relatifs (envoi de dossier). */
export interface PickedFile {
  readonly file: File;
  readonly directories: readonly string[];
}

export interface PlannedUpload {
  readonly file: File;
  readonly parentId: number | null;
  readonly name: string;
  readonly taken: Set<string>;
}

export function fromFileList(list: FileList | readonly File[]): PickedFile[] {
  return Array.from(list, (file) => ({
    file,
    directories: (file.webkitRelativePath || '').split('/').filter(Boolean).slice(0, -1),
  }));
}

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function readFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

/**
 * Parcourt un glisser-déposer, dossiers compris. Les entrées sont lues de façon synchrone
 * avant toute attente : la liste du `DataTransfer` n'est valable que pendant l'événement.
 */
export async function fromDataTransfer(items: DataTransferItemList): Promise<PickedFile[]> {
  const entries = Array.from(items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => entry !== null);
  const picked: PickedFile[] = [];
  const walk = async (entry: FileSystemEntry, directories: readonly string[]): Promise<void> => {
    if (entry.isFile) {
      picked.push({ file: await readFile(entry as FileSystemFileEntry), directories });
      return;
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (let batch = await readEntries(reader); batch.length > 0; batch = await readEntries(reader)) {
        for (const child of batch) {
          await walk(child, [...directories, entry.name]);
        }
      }
    }
  };
  for (const entry of entries) {
    await walk(entry, []);
  }
  return picked;
}

/** Rend un nom de fichier local acceptable par le serveur sans le dénaturer. */
export function safeName(raw: string): string {
  // eslint-disable-next-line no-control-regex -- on remplace les caractères de contrôle
  const name = replaceBidiControls(normalizeName(raw)).replace(/[\u0000-\u001f\u007f/]/g, '_').slice(0, 255);
  return validateName(name) === null ? name : 'fichier';
}

/**
 * Crée les dossiers nécessaires (en réutilisant ceux qui existent) et attribue à chaque
 * fichier un nom libre dans son dossier de destination.
 */
export async function planUploads(api: Api, driveId: string, tree: DriveTree, folderId: number | null, picked: readonly PickedFile[]): Promise<PlannedUpload[]> {
  const folders = new Map<string, number | null>([['', folderId]]);
  const taken = new Map<number | null, Set<string>>();
  const namesIn = (parentId: number | null): Set<string> => {
    let names = taken.get(parentId);
    if (!names) {
      names = new Set(childrenOf(tree, parentId).map((entry) => entry.name));
      taken.set(parentId, names);
    }
    return names;
  };
  const created = new Map<string, number>();

  const ensureFolder = async (path: readonly string[]): Promise<number | null> => {
    let parentId = folderId;
    for (let depth = 1; depth <= path.length; depth += 1) {
      const key = path.slice(0, depth).join('/');
      const known = folders.get(key);
      if (known !== undefined) {
        parentId = known;
        continue;
      }
      const raw = normalizeName(path[depth - 1] ?? 'dossier');
      const name = safeName(raw);
      const directories = childrenOf(tree, parentId).filter((entry) => entry.type === 'directory' && !entry.unreadable);
      // Un ancien dossier peut porter une marque invisible que `safeName` remplace dans les nouveaux noms.
      const existing =
        (directories.find((entry) => entry.name === name) ?? directories.find((entry) => entry.name === raw))?.id ??
        created.get(`${parentId}/${name}`);
      let id = existing;
      if (id === undefined) {
        const names = namesIn(parentId);
        const free = nextAvailableName(name, names);
        try {
          id = (await api.createFile(driveId, { parentId, name: free, type: 'directory' })).id;
        } catch (error) {
          throw error instanceof ApiError ? new Error(`Création du dossier ${quoteName(free)} impossible : ${error.message}`) : error;
        }
        names.add(free);
        created.set(`${parentId}/${name}`, id);
      }
      folders.set(key, id);
      parentId = id;
    }
    return parentId;
  };

  const plans: PlannedUpload[] = [];
  for (const { file, directories } of picked) {
    const parentId = await ensureFolder(directories);
    const names = namesIn(parentId);
    const name = nextAvailableName(safeName(file.name), names);
    names.add(name);
    plans.push({ file, parentId, name, taken: names });
  }
  return plans;
}
