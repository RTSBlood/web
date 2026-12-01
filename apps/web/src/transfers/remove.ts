import type { DiscordWebhookClient, FileEntry } from '@disbox/shared';
import type { Api } from '../api.ts';
import { descendantsOf, type DriveTree } from '../lib/tree.ts';
import type { TaskContext } from './store.ts';

export interface RemoveDeps {
  readonly api: Api;
  readonly driveId: string;
  readonly client: () => Promise<DiscordWebhookClient>;
}

/** Contenu d'abord, puis les dossiers du plus profond au plus haut. */
export function deletionOrder(tree: DriveTree, roots: readonly FileEntry[]): FileEntry[] {
  const seen = new Set<number>();
  const ordered: FileEntry[] = [];
  for (const root of roots) {
    for (const entry of [...(root.type === 'directory' ? descendantsOf(tree, root.id) : []), root]) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        ordered.push(entry);
      }
    }
  }
  return ordered;
}

/**
 * Supprime les morceaux sur Discord avant les métadonnées : une interruption laisse un
 * fichier marqué « suppression incomplète » qu'il suffit de supprimer à nouveau.
 */
export async function removeEntries(deps: RemoveDeps, tree: DriveTree, roots: readonly FileEntry[], context: TaskContext): Promise<number> {
  const ordered = deletionOrder(tree, roots);
  const details = new Map<number, Awaited<ReturnType<Api['file']>>>();
  for (const entry of ordered) {
    if (entry.type === 'file') {
      details.set(entry.id, await deps.api.file(deps.driveId, entry.id));
    }
  }
  const chunkCount = [...details.values()].reduce((total, detail) => total + detail.chunks.length, 0);
  const total = chunkCount + ordered.length;
  let done = 0;
  context.progress(0, total);
  const client = chunkCount > 0 ? await deps.client() : null;

  for (const entry of ordered) {
    context.signal.throwIfAborted();
    let remaining = [...(details.get(entry.id)?.chunks ?? [])];
    if (client && remaining.length > 0) {
      await deps.api.updateFile(deps.driveId, entry.id, { status: 'deleting', chunks: remaining });
      while (remaining.length > 0) {
        context.signal.throwIfAborted();
        const [chunk, ...rest] = remaining;
        if (chunk) {
          await client.deleteMessage(chunk.messageId, context.signal);
        }
        remaining = rest;
        done += 1;
        context.progress(done, total);
        if (remaining.length > 0 && remaining.length % 10 === 0) {
          await deps.api.updateFile(deps.driveId, entry.id, { chunks: remaining });
        }
      }
    }
    await deps.api.deleteFile(deps.driveId, entry.id);
    done += 1;
    context.progress(done, total);
  }
  return ordered.length;
}
