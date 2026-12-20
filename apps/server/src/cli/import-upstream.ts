/**
 * Importe l'arborescence enregistrée sur une instance de Disbox d'origine (par défaut
 * l'instance publique). Les fichiers restent sur Discord : seules les métadonnées sont copiées.
 *
 * Usage : npm run import:upstream -w @disbox/server -- "<URL du webhook>" [--server=https://disbox-server.fly.dev]
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { driveIdFor, legacyWebhookUrl, nextAvailableName, parseWebhookUrl } from '@disbox/shared';
import { loadConfig, REPO_ROOT } from '../config.ts';
import { MasterKeyError } from '../crypto/master-key.ts';
import { MigrationError, normalizeLegacyRows, type LegacyRow } from '../db.ts';
import { DrivesRepo } from '../drives-repo.ts';
import { FilesRepo } from '../files-repo.ts';
import { createLogger } from '../logger.ts';
import { openStore } from '../store.ts';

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
  const webhook = parseWebhookUrl(args.find((arg) => !arg.startsWith('--')) ?? '');
  const server = (args.find((arg) => arg.startsWith('--server='))?.slice('--server='.length) ?? 'https://disbox-server.fly.dev').replace(/\/+$/, '');
  if (!webhook) {
    console.error('Usage : npm run import:upstream -w @disbox/server -- "<URL du webhook>" [--server=<URL>]');
    process.exitCode = 2;
    return;
  }

  const envFile = process.env.DISBOX_ENV_FILE ?? join(REPO_ROOT, '.env');
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  const config = loadConfig();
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

  const now = new Date().toISOString();
  const normalized = normalizeLegacyRows(rows, now);
  const { db, cipher } = openStore(config, { logger: createLogger('warn') });
  const files = new FilesRepo(db, cipher);
  const drives = new DrivesRepo(db, files, cipher);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM drives WHERE id = ?').get(driveId) === undefined) {
      await drives.create({ webhookUrl: webhook.url, name: 'Disbox importé' });
    }
    const folderName = nextAvailableName(`Import Disbox ${now.slice(0, 10)}`, files.namesIn(driveId, null));
    const folderId = files.insert(driveId, { parentId: null, name: folderName, type: 'directory', createdAt: now });
    const ids = new Map<number, number>();
    for (const row of normalized) {
      const parentId = row.parentId === null ? folderId : (ids.get(row.parentId) ?? folderId);
      const id = files.insert(driveId, {
        parentId,
        name: row.name,
        type: row.type,
        size: row.size,
        content: row.content,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
      ids.set(row.id, id);
    }
    db.exec('COMMIT');
    console.log(`${normalized.length} élément(s) importé(s) dans le dossier « ${folderName} ».`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof MasterKeyError || error instanceof MigrationError) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
