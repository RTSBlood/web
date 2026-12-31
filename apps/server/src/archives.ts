import { randomBytes } from 'node:crypto';
import { localFileName, uniqueLocalName, type FileEntry } from '@disbox/shared';
import type { DownloadDeps } from './download.ts';
import { fileReader, knownPlainSize } from './download.ts';
import { HttpError, validationError } from './errors.ts';
import type { FilesRepo } from './files-repo.ts';
import type { ArchiveItem } from './zip.ts';

const TOKEN_TTL_MS = 10 * 60_000;
const MAX_IDS = 10_000;

interface PendingArchive {
  readonly driveId: string;
  readonly ids: readonly number[];
  readonly name: string;
  readonly expires: number;
}

/** Jetons courts (10 min, en mémoire) : le téléchargement natif du navigateur ne peut pas faire de POST. */
export class ArchiveTokens {
  readonly #pending = new Map<string, PendingArchive>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(driveId: string, ids: readonly number[], name: string): string {
    this.#sweep();
    const token = randomBytes(18).toString('base64url');
    this.#pending.set(token, { driveId, ids, name, expires: this.#now() + TOKEN_TTL_MS });
    return token;
  }

  get(driveId: string, token: string): PendingArchive {
    const pending = this.#pending.get(token);
    if (!pending || pending.driveId !== driveId || pending.expires < this.#now()) {
      throw new HttpError('NOT_FOUND', 'Lien d’archive expiré : relancez le téléchargement depuis Disbox.');
    }
    return pending;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [token, pending] of this.#pending) {
      if (pending.expires < now) {
        this.#pending.delete(token);
      }
    }
  }
}

export function readArchiveIds(body: unknown): number[] {
  const ids = typeof body === 'object' && body !== null ? (body as { ids?: unknown }).ids : undefined;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw validationError('Sélection à archiver invalide.');
  }
  return [...new Set(ids as number[])];
}

/** Nom du fichier ZIP : le dossier ou le fichier choisi, ou « Disbox-AAAA-MM-JJ » pour une sélection. */
export function archiveName(entries: readonly FileEntry[], now: Date): string {
  const [first] = entries;
  if (entries.length === 1 && first) {
    return `${localFileName(first.name)}.zip`;
  }
  return `Disbox-${now.toISOString().slice(0, 10)}.zip`;
}

/** Éléments sélectionnés, après retrait de ceux déjà compris dans un dossier sélectionné. */
function selectedRoots(files: readonly FileEntry[], ids: readonly number[]): FileEntry[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const selected = new Set(ids);
  const roots: FileEntry[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) {
      throw new HttpError('NOT_FOUND', 'Un élément sélectionné est introuvable.');
    }
    let parent = entry.parentId === null ? undefined : byId.get(entry.parentId);
    let covered = false;
    for (let depth = 0; parent && depth < 10_000; depth += 1) {
      if (selected.has(parent.id)) {
        covered = true;
        break;
      }
      parent = parent.parentId === null ? undefined : byId.get(parent.parentId);
    }
    if (!covered) {
      roots.push(entry);
    }
  }
  return roots;
}

export interface Archive {
  /** Éléments sélectionnés, sans ceux déjà compris dans un dossier sélectionné. */
  readonly roots: readonly FileEntry[];
  readonly items: readonly ArchiveItem[];
  /** Noms des fichiers laissés de côté parce que leurs métadonnées sont illisibles. */
  readonly omitted: readonly string[];
}

/**
 * Contenu du ZIP : dossiers (vides compris) et fichiers complets, noms rendus compatibles avec Windows et
 * départagés. Les envois inachevés sont ignorés ; les fichiers illisibles aussi, et leurs noms sont donnés.
 */
export function buildArchive(
  repo: FilesRepo,
  driveId: string,
  ids: readonly number[],
  deps: (fileKey: Buffer | null) => DownloadDeps,
  signal: AbortSignal,
): Archive {
  const files = repo.list(driveId);
  // Par ancienneté : en cas d'homonymes après nettoyage, le plus ancien garde son nom.
  const children = Map.groupBy(
    files.toSorted((a, b) => a.id - b.id),
    (file) => file.parentId ?? 0,
  );
  const items: ArchiveItem[] = [];
  const omitted: string[] = [];
  const visit = (entry: FileEntry, prefix: string, taken: Set<string>): void => {
    const modified = new Date(entry.updatedAt);
    if (entry.type === 'directory') {
      const path = `${prefix}${uniqueLocalName(entry.name, taken)}/`;
      items.push({ kind: 'directory', path, modified });
      const inner = new Set<string>();
      for (const child of children.get(entry.id) ?? []) {
        visit(child, path, inner);
      }
      return;
    }
    if (entry.status !== 'complete') {
      return;
    }
    const readable = repo.tryOpen(driveId, entry.id);
    if (!readable) {
      omitted.push(entry.name);
      return;
    }
    const { detail, fileKey } = readable;
    items.push({
      kind: 'file',
      path: `${prefix}${uniqueLocalName(entry.name, taken)}`,
      modified,
      size: knownPlainSize(detail),
      write: (sink) => fileReader(detail, null, deps(fileKey), signal).pipe(sink),
    });
  };
  const roots = selectedRoots(files, ids);
  const rootNames = new Set<string>();
  for (const root of roots.toSorted((a, b) => a.id - b.id)) {
    visit(root, '', rootNames);
  }
  return { roots, items, omitted };
}
