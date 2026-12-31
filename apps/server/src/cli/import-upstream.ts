/**
 * Importe l'arborescence enregistrée sur une instance de Disbox d'origine (par défaut
 * l'instance publique). Les fichiers restent sur Discord : seules les métadonnées sont copiées.
 * Relancé, il n'importe que les fichiers qui ne sont pas déjà dans le disque.
 *
 * Usage : npm run import:upstream -w @disbox/server -- --webhook-file=<fichier ou -> [--server=https://disbox-server.fly.dev]
 *         (ou l'URL du webhook en argument, qui reste alors dans l'historique du terminal)
 */
import { driveIdFor, legacyWebhookUrl, parseWebhookUrl } from '@disbox/shared';
import type { LegacyRow } from '../db.ts';
import { createLogger } from '../logger.ts';
import { optionOf, readWebhookArgument } from '../secret-input.ts';
import { openStore } from '../store.ts';
import { importUpstreamRows } from '../upstream-import.ts';
import { loadCliConfig, runCli } from './common.ts';

interface TreeNode extends LegacyRow {
  readonly children?: Record<string, TreeNode>;
}

function flatten(node: TreeNode, userId: string, rows: LegacyRow[] = []): LegacyRow[] {
  for (const child of Object.values(node.children ?? {})) {
    rows.push({ ...child, user_id: userId });
    flatten(child, userId, rows);
  }
  return rows;
}

async function fetchTree(server: string, hash: string): Promise<TreeNode | null> {
  const response = await fetch(`${server}/files/get/${hash}`, { signal: AbortSignal.timeout(30_000) });
  return response.ok ? ((await response.json()) as TreeNode) : null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const webhook = parseWebhookUrl(await readWebhookArgument(args));
  const server = (optionOf(args, 'server') ?? 'https://disbox-server.fly.dev').replace(/\/+$/, '');
  if (!webhook) {
    console.error('Usage : npm run import:upstream -w @disbox/server -- "<URL du webhook>" | --webhook-file=<fichier ou -> [--server=<URL>]');
    process.exitCode = 2;
    return;
  }

  const config = loadCliConfig();
  const driveId = await driveIdFor(webhook.url);

  // Disbox d'origine hachait l'URL telle que saisie : on essaie les deux domaines.
  let rows: LegacyRow[] = [];
  for (const url of [webhook.url, legacyWebhookUrl(webhook)]) {
    const tree = await fetchTree(server, await driveIdFor(url));
    const candidate = tree ? flatten(tree, driveId) : [];
    if (candidate.length > rows.length) {
      rows = candidate;
    }
  }
  if (rows.length === 0) {
    console.log(`Aucun fichier trouvé sur ${server} pour ce webhook.`);
    return;
  }

  const { db, cipher } = openStore(config, { logger: createLogger('warn') });
  try {
    const result = await importUpstreamRows(db, cipher, webhook.url, driveId, rows, new Date().toISOString());
    if (result.folderName === null) {
      console.log(
        result.skipped > 0
          ? `Rien de nouveau : les ${result.skipped} fichier(s) de cette instance sont déjà dans Disbox (import précédent).`
          : 'Aucun élément utilisable dans cette arborescence.',
      );
      return;
    }
    const ignored = result.skipped > 0 ? ` ${result.skipped} fichier(s) déjà présent(s) ont été ignorés.` : '';
    console.log(`${result.imported} élément(s) importé(s) dans le dossier « ${result.folderName} ».${ignored}`);
  } finally {
    db.close();
  }
}

await runCli(main);
