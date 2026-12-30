import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { DiscordWebhookClient, isSnowflake, parseWebhookUrl } from '@disbox/shared';
import { downloadBackup } from './backup.ts';
import type { Config } from './config.ts';
import { MasterKeyring } from './crypto/at-rest.ts';
import { OldBackupFormatError } from './crypto/backup-format.ts';
import { MasterKeyError, findMasterKey, type KdfParams } from './crypto/master-key.ts';
import { copyDatabase, copyNotice, openDatabase, requireExclusiveUse, schemaVersion, setAsideDatabase } from './db.ts';
import { prepareRestore, type PreparedRestore } from './restore.ts';
import { optionOf, readWebhookArgument } from './secret-input.ts';
import { isDamagedDatabase } from './storage-errors.ts';

export interface RestoreOptions {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly config: Config;
  readonly fetch?: typeof fetch;
  /** Entrée standard, pour `--webhook-file=-`. */
  readonly stdin?: Readable;
  readonly log: (line: string) => void;
  /** Tests : paramètres Argon2id allégés. */
  readonly kdf?: Omit<KdfParams, 'salt'>;
}

export const RESTORE_USAGE =
  'Usage : npm run restore -w @disbox/server -- "<URL du webhook>" | --webhook-file=<fichier ou -> [--manifest=<identifiant>] ' +
  '[--confirm] [--with-passkeys] [--force] [--allow-old-format]';

/**
 * Base que la restauration va remplacer : nombre de disques et de fichiers (0 si elle est vide ou absente), ou
 * `null` si elle est abîmée. Refuse si Disbox s'en sert encore.
 */
function inspectCurrentDatabase(path: string): number | null {
  if (!existsSync(path)) {
    return 0;
  }
  const db = new DatabaseSync(path);
  try {
    requireExclusiveUse(db);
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
  } catch (error) {
    if (isDamagedDatabase(error)) {
      return null;
    }
    throw error;
  } finally {
    db.close();
  }
}

/** Garde la base que la restauration va remplacer : une copie, ou le fichier lui-même s'il est abîmé. */
function keepCurrentDatabase(config: Config, log: (line: string) => void): void {
  const db = new DatabaseSync(config.databasePath);
  try {
    const copy = copyDatabase(db, config.dataDir, 'restauration');
    log(`Copie de sécurité de la base actuelle : ${copy}. ${copyNotice(schemaVersion(db))} une fois la restauration vérifiée.`);
    return;
  } catch (error) {
    if (!isDamagedDatabase(error)) {
      throw error;
    }
  } finally {
    db.close();
  }
  log(`La base actuelle est abîmée : elle est mise de côté telle quelle (${setAsideDatabase(config.databasePath, 'restauration')}).`);
}

function describe({ summary }: PreparedRestore, manifestId: string, log: (line: string) => void): void {
  const count = summary.passkeys.length;
  log(`Sauvegarde du ${summary.createdAt} (Disbox ${summary.app}, schéma ${summary.schema}, manifeste ${manifestId}) :`);
  summary.drives.forEach((drive) => log(`  - disque ${JSON.stringify(drive.name)}`));
  log(`  - ${summary.files} fichier(s)`);
  log(
    count === 0
      ? '  - aucune clé d’accès'
      : `  - ${count} clé${count > 1 ? 's' : ''} d’accès : ${summary.passkeys.map((passkey) => JSON.stringify(passkey.name)).join(', ')}`,
  );
}

/**
 * Restaure la base depuis une sauvegarde Discord (serveur arrêté). Sans --confirm, montre seulement ce
 * qu'elle contient. Une base non vide n'est remplacée qu'avec --force, après une copie de sécurité.
 * Renvoie le nombre de disques restaurés, ou `null` si rien n'a été restauré.
 */
export async function restoreCommand({ args, env, config, fetch: fetchImpl = globalThis.fetch, stdin, log, kdf }: RestoreOptions): Promise<number | null> {
  const webhook = parseWebhookUrl(await readWebhookArgument(args, stdin));
  if (!webhook) {
    throw new MasterKeyError(RESTORE_USAGE);
  }
  const requested = optionOf(args, 'manifest')?.trim() || null;
  if (requested !== null && !isSnowflake(requested)) {
    throw new MasterKeyError('Identifiant de manifeste invalide (17 à 20 chiffres).');
  }
  const confirmed = args.includes('--confirm');
  const allowOldFormat = args.includes('--allow-old-format');
  const masterKey = findMasterKey({ env, dataDir: config.dataDir });
  if (!masterKey) {
    throw new MasterKeyError(
      'Clé maîtresse introuvable : indiquez dans DISBOX_MASTER_KEY (ou DISBOX_MASTER_KEY_FILE) la clé maîtresse de ' +
        'l’installation qui a créé la sauvegarde.',
    );
  }
  const path = config.databasePath;
  const used = confirmed ? inspectCurrentDatabase(path) : 0;
  if (used !== 0 && !args.includes('--force')) {
    throw new MasterKeyError(
      used === null
        ? 'La base actuelle est abîmée : ajoutez --force pour la remplacer (elle sera mise de côté avant).'
        : `La base actuelle n’est pas vide (${used} disque(s) et élément(s)) : ajoutez --force pour la remplacer ` +
          '(une copie de sécurité sera faite avant).',
    );
  }

  log('Téléchargement de la sauvegarde depuis Discord…');
  const client = new DiscordWebhookClient(webhook, { fetch: fetchImpl });
  const { data, manifestId } = await downloadBackup(client, fetchImpl, requested);
  mkdirSync(config.dataDir, { recursive: true });
  let prepared: PreparedRestore;
  try {
    prepared = prepareRestore(data, { masterKey: masterKey.secret, dataDir: config.dataDir, allowOldFormat });
  } catch (error) {
    if (error instanceof OldBackupFormatError) {
      throw new MasterKeyError(`${error.message} Si vous êtes sûr qu’elle vient de vous, ajoutez --allow-old-format.`, { cause: error });
    }
    throw error;
  }
  try {
    if (!prepared.originVerified) {
      log('Attention : avec l’ancien format, l’origine de cette sauvegarde ne peut pas être vérifiée. Relisez bien ce qu’elle contient.');
    }
    describe(prepared, manifestId, log);
    if (!confirmed) {
      log(
        `Rien n’a été modifié. Pour restaurer cette sauvegarde, relancez la commande avec --manifest=${manifestId} --confirm` +
          `${prepared.originVerified ? '' : ' --allow-old-format'} (et --with-passkeys pour reprendre aussi ses clés d’accès).`,
      );
      return null;
    }
    if (used !== 0) {
      keepCurrentDatabase(config, log);
    }
    await prepared.apply(path, { keepPasskeys: args.includes('--with-passkeys') });
  } finally {
    prepared.discard();
  }

  // Ouverture normale : dernière vérification de la clé sur la base restaurée.
  const { db } = openDatabase(path, { keys: new MasterKeyring(masterKey.secret, kdf ? { kdf } : {}) });
  try {
    const drives = (db.prepare('SELECT count(*) AS n FROM drives').get() as { n: number }).n;
    log(`Base restaurée : ${drives} disque(s). Vous pouvez démarrer Disbox.`);
    log(
      'Rien ne sera supprimé sur Discord (corbeille, anciennes sauvegardes) avant votre accord : vérifiez vos fichiers, puis ' +
        'reprenez les suppressions dans Paramètres → Sauvegardes.',
    );
    return drives;
  } finally {
    db.close();
  }
}
