import type { FileEntry, TrashItem } from '@disbox/shared';
import type { Api } from '../api.ts';
import { ancestorsOf, type DriveTree } from '../lib/tree.ts';

export interface TrashDeps {
  readonly api: Api;
  readonly driveId: string;
}

/** Éléments à mettre à la corbeille, sans ceux déjà compris dans un dossier choisi. */
export function trashRoots(tree: DriveTree, entries: readonly FileEntry[]): FileEntry[] {
  const chosen = new Set(entries.map((entry) => entry.id));
  return entries.filter((entry) => !ancestorsOf(tree, entry.id).some((ancestor) => chosen.has(ancestor.id)));
}

/**
 * Met les éléments à la corbeille. Rien ne part de Discord à ce stade : la suppression définitive
 * (messages compris) est faite plus tard par le serveur, même si le navigateur est fermé.
 */
export async function trashEntries(deps: TrashDeps, tree: DriveTree, entries: readonly FileEntry[]): Promise<{ items: TrashItem[]; purging: boolean }> {
  const items: TrashItem[] = [];
  let purging = false;
  for (const entry of trashRoots(tree, entries)) {
    const result = await deps.api.trashFile(deps.driveId, entry.id);
    items.push(result.item);
    purging ||= result.purging;
  }
  return { items, purging };
}
