import type { FileEntry } from '@disbox/shared';

export interface DriveTree {
  readonly byId: ReadonlyMap<number, FileEntry>;
  /** Enfants par dossier ; la clé `null` désigne la racine. */
  readonly children: ReadonlyMap<number | null, readonly FileEntry[]>;
}

export type SortKey = 'name' | 'size' | 'updatedAt';
export type SortDirection = 'ascending' | 'descending';

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

/** Construit l'arbre à partir de la liste plate ; un élément dont le parent manque va à la racine. */
export function buildTree(files: readonly FileEntry[]): DriveTree {
  const byId = new Map(files.map((file) => [file.id, file]));
  const children = Map.groupBy(files, (file) =>
    file.parentId !== null && byId.get(file.parentId)?.type === 'directory' ? file.parentId : null,
  );
  return { byId, children };
}

export function childrenOf(tree: DriveTree, folderId: number | null): readonly FileEntry[] {
  return tree.children.get(folderId) ?? [];
}

/** Ancêtres de la racine jusqu'au parent direct ; insensible aux cycles. */
export function ancestorsOf(tree: DriveTree, id: number): FileEntry[] {
  const chain: FileEntry[] = [];
  const seen = new Set<number>([id]);
  let parentId = tree.byId.get(id)?.parentId ?? null;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = tree.byId.get(parentId);
    if (!parent) {
      break;
    }
    seen.add(parentId);
    chain.unshift(parent);
    parentId = parent.parentId;
  }
  return chain;
}

export function pathOf(tree: DriveTree, id: number): string {
  const entry = tree.byId.get(id);
  if (!entry) {
    return '';
  }
  return `/${[...ancestorsOf(tree, id), entry].map((item) => item.name).join('/')}`;
}

/** Descendants en ordre « enfants d'abord », prêt pour une suppression. */
export function descendantsOf(tree: DriveTree, id: number): FileEntry[] {
  const result: FileEntry[] = [];
  const visit = (folderId: number, seen: Set<number>): void => {
    for (const child of childrenOf(tree, folderId)) {
      if (seen.has(child.id)) {
        continue;
      }
      seen.add(child.id);
      if (child.type === 'directory') {
        visit(child.id, seen);
      }
      result.push(child);
    }
  };
  visit(id, new Set([id]));
  return result;
}

export function isSameOrInside(tree: DriveTree, folderId: number | null, ancestorId: number): boolean {
  if (folderId === null) {
    return false;
  }
  return folderId === ancestorId || ancestorsOf(tree, folderId).some((entry) => entry.id === ancestorId);
}

export interface FolderOption {
  readonly id: number | null;
  readonly label: string;
  readonly depth: number;
}

/** Dossiers proposés comme destination d'un déplacement, sans les éléments déplacés ni leur contenu. */
export function folderOptions(tree: DriveTree, moving: readonly number[]): FolderOption[] {
  const excluded = new Set(moving);
  const options: FolderOption[] = [{ id: null, label: 'Mes fichiers (racine)', depth: 0 }];
  const visit = (folderId: number | null, depth: number): void => {
    const folders = childrenOf(tree, folderId)
      .filter((entry) => entry.type === 'directory' && !excluded.has(entry.id))
      .toSorted((a, b) => collator.compare(a.name, b.name));
    for (const folder of folders) {
      options.push({ id: folder.id, label: folder.name, depth });
      visit(folder.id, depth + 1);
    }
  };
  visit(null, 1);
  return options;
}

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * Recherche dans tout le disque, sans tenir compte des accents ni de la casse.
 * `ext:pdf` filtre par extension ; les autres mots doivent tous apparaître dans le nom.
 */
export function search(tree: DriveTree, query: string): FileEntry[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const extensions = words.filter((word) => word.startsWith('ext:')).map((word) => word.slice(4).replace(/^\./, ''));
  const terms = words.filter((word) => !word.startsWith('ext:'));
  if (terms.length === 0 && extensions.length === 0) {
    return [];
  }
  return [...tree.byId.values()].filter((entry) => {
    const name = fold(entry.name);
    if (extensions.length > 0 && (entry.type !== 'file' || !extensions.includes(extensionOf(entry.name)))) {
      return false;
    }
    return terms.every((term) => name.includes(term));
  });
}

/** Trie sans muter la liste ; les dossiers restent toujours en tête. */
export function sortEntries(entries: readonly FileEntry[], key: SortKey, direction: SortDirection): FileEntry[] {
  const factor = direction === 'ascending' ? 1 : -1;
  return entries.toSorted((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    let result = 0;
    if (key === 'size') {
      result = a.size - b.size;
    } else if (key === 'updatedAt') {
      result = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
    }
    return factor * (result || collator.compare(a.name, b.name));
  });
}
