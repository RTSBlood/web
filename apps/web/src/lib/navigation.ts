import type { MouseEvent } from 'react';

const PARAM = 'dossier';

/** Le dossier courant vit dans l'URL : les boutons Précédent/Suivant et les favoris fonctionnent. */
export function readFolderFromUrl(): number | null {
  const raw = new URLSearchParams(location.search).get(PARAM);
  const id = raw === null ? Number.NaN : Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function folderHref(folderId: number | null): string {
  if (folderId === null) {
    return location.pathname;
  }
  const params = new URLSearchParams({ [PARAM]: String(folderId) });
  return `${location.pathname}?${params.toString()}`;
}

export function pushFolder(folderId: number | null): void {
  history.pushState({ folderId }, '', folderHref(folderId));
}

export function replaceFolder(folderId: number | null): void {
  history.replaceState({ folderId }, '', folderHref(folderId));
}

const TRASH_PARAM = 'corbeille';

/** La vue Corbeille vit aussi dans l'URL (`?corbeille`). */
export function readTrashFromUrl(): boolean {
  return new URLSearchParams(location.search).has(TRASH_PARAM);
}

export function trashHref(): string {
  return `${location.pathname}?${TRASH_PARAM}`;
}

export function pushTrash(): void {
  history.pushState({ trash: true }, '', trashHref());
}

/** Un clic simple navigue dans l'application ; Ctrl/Cmd/Maj/clic milieu gardent le comportement natif. */
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
