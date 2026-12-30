import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscordWebhookClient, parseWebhookUrl } from '@disbox/shared';
import { downloadBackup, restoreInto } from './backup.ts';
import type { Config } from './config.ts';
import { MasterKeyring } from './crypto/at-rest.ts';
import { MasterKeyError, findMasterKey } from './crypto/master-key.ts';
import { SCHEMA_VERSION, copyNotice, openDatabase, schemaVersion } from './db.ts';

export interface RestoreOptions {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly config: Config;
  readonly fetch?: typeof fetch;
  readonly log: (line: string) => void;
}

export const RESTORE_USAGE =
  'Usage : npm run restore -w @disbox/server -- "<URL du webhook>" [--manifest=<identifiant>] [--force]';

/** Nombre de disques et de fichiers d'une base existante (0 si elle est vide ou absente). */
function usedRows(path: string): number {
  if (!existsSync(path)) {
    return 0;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name),
    );
    let total = 0;
    for (const table of ['drives', 'files']) {
      if (tables.has(table)) {
        total += (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      }
    }
    return total;
  } finally {
    db.close();
  }
}

/**
 * Restaure la base depuis une sauvegarde Discord. Le serveur doit être arrêté. Une base non vide
 * n'est remplacée qu'avec --force, après une copie de sécurité. Renvoie le nombre de disques restaurés.
 */
export async function restoreCommand({ args, env, config, fetch: fetchImpl = globalThis.fetch, log }: RestoreOptions): Promise<number> {
  const webhook = parseWebhookUrl(args.find((arg) => !arg.startsWith('--')) ?? '');
  if (!webhook) {
    throw new MasterKeyError(RESTORE_USAGE);
  }
  const manifestId = args.find((arg) => arg.startsWith('--manifest='))?.slice('--manifest='.length).trim() || null;
  if (manifestId !== null && !/^\d{17,20}$/.test(manifestId)) {
    throw new MasterKeyError('Identifiant de manifeste invalide (17 à 20 chiffres).');
  }
  const force = args.includes('--force');
  const masterKey = findMasterKey({ env, dataDir: config.dataDir });
  if (!masterKey) {
    throw new MasterKeyError(
      'Clé maîtresse introuvable : indiquez dans DISBOX_MASTER_KEY (ou DISBOX_MASTER_KEY_FILE) la clé maîtresse de ' +
        'l’installation qui a créé la sauvegarde.',
    );
  }

  const path = config.databasePath;
  const used = usedRows(path);
  if (used > 0) {
    if (!force) {
      throw new MasterKeyError(
        `La base actuelle n’est pas vide (${used} disque(s) et élément(s)) : ajoutez --force pour la remplacer ` +
          '(une copie de sécurité sera faite avant).',
      );
    }
    const dir = join(config.dataDir, 'backups');
    mkdirSync(dir, { recursive: true });
    const copy = join(dir, `disbox-avant-restauration-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.db`);
    const db = new DatabaseSync(path);
    let schema: number;
    try {
      schema = schemaVersion(db);
      db.prepare('VACUUM INTO ?').run(copy);
    } finally {
      db.close();
    }
    log(`Copie de sécurité de la base actuelle : ${copy}. ${copyNotice(schema)} une fois la restauration vérifiée.`);
  }

  log('Téléchargement de la sauvegarde depuis Discord…');
  const client = new DiscordWebhookClient(webhook, { fetch: fetchImpl });
  const { data, manifest, manifestId: foundId } = await downloadBackup(client, fetchImpl, manifestId);
  log(`Sauvegarde du ${manifest.createdAt} (manifeste ${foundId}, ${data.length} octets) : déchiffrement…`);
  mkdirSync(config.dataDir, { recursive: true });
  await restoreInto(data, masterKey.secret, path, config.dataDir, SCHEMA_VERSION);

  // Ouverture normale : migration éventuelle et vérification de la clé sur le trousseau restauré.
  const { db } = openDatabase(path, { keys: new MasterKeyring(masterKey.secret) });
  try {
    const drives = (db.prepare('SELECT count(*) AS n FROM drives').get() as { n: number }).n;
    log(`Base restaurée : ${drives} disque(s). Vous pouvez démarrer Disbox.`);
    return drives;
  } finally {
    db.close();
  }
}
