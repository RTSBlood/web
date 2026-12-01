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
import { normalizeLegacyRows, openDatabase, type LegacyRow } from '../db.ts';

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
  const db = openDatabase(config.databasePath);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM drives WHERE id = ?').get(driveId) === undefined) {
      db.prepare('INSERT INTO drives (id, name, webhook_url, chunk_size, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)').run(
        driveId,
        'Disbox importé',
        webhook.url,
        now,
        now,
      );
    }
    const rootNames = new Set(
      (db.prepare('SELECT name FROM files WHERE user_id = ? AND parent_id IS NULL').all(driveId) as { name: string }[]).map(
        (row) => row.name,
      ),
    );
    const folderName = nextAvailableName(`Import Disbox ${now.slice(0, 10)}`, rootNames);
    const insert = db.prepare(
      `INSERT INTO files (user_id, parent_id, name, type, size, content, status, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'complete', NULL, ?, ?)`,
    );
    const folderId = Number(insert.run(driveId, null, folderName, 'directory', 0, null, now, now).lastInsertRowid);
    const ids = new Map<number, number>();
    for (const row of normalized) {
      const parentId = row.parentId === null ? folderId : ids.get(row.parentId);
      const result = insert.run(driveId, parentId ?? folderId, row.name, row.type, row.size, row.content, row.createdAt, row.updatedAt);
      ids.set(row.id, Number(result.lastInsertRowid));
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

await main();
