/**
 * Rotation complète des clés, serveur arrêté : nouvelle clé maîtresse et nouveau trousseau, donc nouvelle clé de
 * données et nouveau secret des sauvegardes. Tout ce que la base contient de chiffré est rechiffré, les empreintes de noms
 * sont recalculées et l'ancienne entrée du trousseau est retirée.
 *
 * Même cadre qu'une migration : copie de sécurité, une seule transaction, relecture complète avec la nouvelle clé avant
 * de valider, annulation au moindre échec, puis réécriture du fichier.
 *
 * Limite : la clé propre à chaque fichier est gardée, puisqu'elle chiffre ce qui est déjà sur Discord. Elle ne change
 * qu'en renvoyant le fichier.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { FIELD_PREFIX, FieldCipher, FieldDecryptionError, isSealedField, type RowId } from './crypto/envelope.ts';
import { replaceKeyring, unlockKeyring } from './crypto/keyring.ts';
import { DEFAULT_KDF, MasterKeyError, findMasterKey, readMasterKeyText, type KdfParams, type MasterKeySource } from './crypto/master-key.ts';
import { SCHEMA_VERSION, copyDatabase, fileSchemaVersion, quickCheck, rewriteOnce } from './db.ts';
import { forgetSessions } from './sessions.ts';
import { BACKUP_REQUIRED_SETTING, REWRITE_SETTING, SettingsRepo } from './settings.ts';

export interface FullRotationOptions {
  readonly config: Config;
  /** Sources de la clé maîtresse actuelle. */
  readonly env: NodeJS.ProcessEnv;
  readonly newKey: string;
  /** Sans confirmation : contrôle la base et dit ce qui sera fait, sans rien modifier. */
  readonly confirm: boolean;
  readonly log: (line: string) => void;
  /** Tests : paramètres Argon2id allégés. */
  readonly kdf?: Omit<KdfParams, 'salt'>;
  /** Tests : panne simulée après N lignes rechiffrées. */
  readonly faultAfter?: number;
  /** Tests : remplace la réécriture du fichier de la base. */
  readonly rewrite?: (db: DatabaseSync) => void;
}

type Table = 'drives' | 'files' | 'passkeys';
type Row = Readonly<Record<string, string | number | null>>;

/** Colonnes chiffrées, table par table. */
const SEALED_COLUMNS: Readonly<Record<Table, readonly string[]>> = {
  drives: ['name', 'webhook_url'],
  files: ['name', 'content', 'source', 'file_key'],
  passkeys: ['public_key'],
};
const TABLES = Object.keys(SEALED_COLUMNS) as Table[];
const MAX_LISTED = 20;

const count = (total: number, singular: string, plural: string): string => `${total} ${total > 1 ? plural : singular}`;

function openValue(cipher: FieldCipher, table: Table, column: string, id: RowId, value: string): Buffer {
  return column === 'file_key' ? cipher.openFileKey(Number(id), value) : Buffer.from(cipher.decrypt(table, column, id, value), 'utf8');
}

function sealValue(cipher: FieldCipher, table: Table, column: string, id: RowId, plain: Buffer): string {
  return column === 'file_key' ? cipher.sealFileKey(Number(id), plain) : cipher.encrypt(table, column, id, plain.toString('utf8'));
}

interface Inspection {
  /** Valeurs chiffrées. */
  readonly values: number;
  /** Empreinte de toutes les valeurs une fois déchiffrées : elle ne change pas avec les clés. */
  readonly digest: string;
  /** Valeurs en clair, que la commande de réparation sait traiter. */
  readonly plain: number;
  /** Lignes dont une valeur ne se relit pas, à supprimer dans Disbox (clé d'accès non scellée comprise). */
  readonly unreadable: readonly string[];
  /** Noms dont l'empreinte n'est pas celle de la clé active. */
  readonly foreignHmacs: number;
}

const describeRow = (table: Table, id: RowId): string =>
  table === 'files' ? `élément n° ${id}` : table === 'drives' ? `disque ${String(id).slice(0, 12)}` : `clé d’accès ${String(id).slice(0, 12)}`;

/** Relit toutes les valeurs chiffrées de la base. */
function inspect(db: DatabaseSync, cipher: FieldCipher): Inspection {
  const hash = createHash('sha256');
  const unreadable = new Set<string>();
  let values = 0;
  let plain = 0;
  let foreignHmacs = 0;
  for (const table of TABLES) {
    const columns = SEALED_COLUMNS[table];
    const extra = table === 'files' ? ', name_hmac' : '';
    for (const row of db.prepare(`SELECT id, ${columns.join(', ')}${extra} FROM ${table} ORDER BY id`).iterate() as Iterable<Row>) {
      const id = row.id ?? 0;
      for (const column of columns) {
        const value = row[column];
        if (typeof value !== 'string') {
          continue;
        }
        if (!isSealedField(value) && table !== 'passkeys') {
          plain += 1;
          continue;
        }
        values += 1;
        try {
          const opened = openValue(cipher, table, column, id, value);
          hash.update(JSON.stringify([table, column, id, opened.toString('base64')]));
          if (table === 'files' && column === 'name' && row.name_hmac !== cipher.nameHmac(opened.toString('utf8'))) {
            foreignHmacs += 1;
          }
        } catch (error) {
          if (!(error instanceof FieldDecryptionError)) {
            throw error;
          }
          unreadable.add(describeRow(table, id));
        }
      }
    }
  }
  return { values, digest: hash.digest('hex'), plain, unreadable: [...unreadable], foreignHmacs };
}

/** Une rotation ne laisse de côté aucune valeur : tout doit être chiffré et lisible avant de commencer. */
function requireHealthy({ plain, unreadable }: Inspection): void {
  if (plain > 0) {
    throw new MasterKeyError(
      `${count(plain, 'valeur de la base n’est pas chiffrée', 'valeurs de la base ne sont pas chiffrées')} : commencez par la commande ` +
        'npm run db:repair -w @disbox/server. Rien n’a été modifié.',
    );
  }
  if (unreadable.length > 0) {
    const listed = unreadable.slice(0, MAX_LISTED).join(', ') + (unreadable.length > MAX_LISTED ? '…' : '');
    throw new MasterKeyError(
      `${count(unreadable.length, 'ligne de la base est illisible', 'lignes de la base sont illisibles')} (${listed}) : supprimez dans Disbox ` +
        'ce qui y est signalé comme illisible ou ignoré, corbeille comprise, puis recommencez. Rien n’a été modifié.',
    );
  }
}

/** Rechiffre toutes les valeurs, ligne par ligne, et recalcule les empreintes de noms. */
function reseal(db: DatabaseSync, from: FieldCipher, to: FieldCipher, onRow: () => void): void {
  const setHmac = db.prepare('UPDATE files SET name_hmac = ? WHERE id = ?');
  for (const table of TABLES) {
    const columns = SEALED_COLUMNS[table];
    const ids = db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: RowId }[];
    const select = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE id = ?`);
    const update = db.prepare(`UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`);
    for (const { id } of ids) {
      const row = select.get(id) as Row;
      const opened = columns.map((column) => {
        const value = row[column];
        return typeof value === 'string' ? openValue(from, table, column, id, value) : null;
      });
      update.run(...opened.map((plain, index) => (plain === null ? null : sealValue(to, table, columns[index] ?? '', id, plain))), id);
      if (table === 'files' && opened[0]) {
        setHmac.run(to.nameHmac(opened[0].toString('utf8')), id);
      }
      onRow();
    }
  }
}

/** Valeurs d'anciennes clés restantes, dans toutes les colonnes de toutes les tables. */
function countValuesOf(db: DatabaseSync, keyIds: readonly string[]): number {
  let total = 0;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name: table } of tables) {
    for (const { name: column } of db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]) {
      for (const id of keyIds) {
        const prefix = `${FIELD_PREFIX}${id}.`;
        const { n } = db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE substr("${column}", 1, ?) = ?`).get(prefix.length, prefix) as { n: number };
        total += n;
      }
    }
  }
  return total;
}

/** Quitte le mode WAL : SQLite ne l'accepte que si aucun autre programme n'a la base ouverte. */
function requireExclusiveUse(db: DatabaseSync): void {
  const SQLITE_BUSY = 5;
  let mode: string | undefined;
  db.exec('PRAGMA busy_timeout = 0');
  try {
    ({ journal_mode: mode } = db.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode: string });
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) {
      throw error;
    }
  }
  if (mode !== 'delete') {
    throw new MasterKeyError(
      'La base est utilisée par un autre programme : arrêtez Disbox (docker compose stop disbox), puis recommencez. Rien n’a été modifié.',
    );
  }
}

interface Rotated {
  readonly keyId: string;
  readonly values: number;
}

/** Tout dans une transaction : au moindre écart, rien n'est enregistré. */
function rotateInTransaction(db: DatabaseSync, from: FieldCipher, before: Inspection, secret: Buffer, options: FullRotationOptions): Rotated {
  const now = new Date().toISOString();
  const previousIds = (db.prepare('SELECT id FROM keyring').all() as { id: string }[]).map((row) => row.id);
  let rows = 0;
  db.exec('BEGIN EXCLUSIVE');
  try {
    const created = replaceKeyring(db, secret, { now, kdf: options.kdf ?? DEFAULT_KDF });
    reseal(db, from, FieldCipher.fromKeyring({ active: created, keys: new Map([[created.id, created]]) }), () => {
      rows += 1;
      if (options.faultAfter !== undefined && rows > options.faultAfter) {
        throw new Error(`panne simulée après ${options.faultAfter} ligne(s)`);
      }
    });
    // Les sceaux des sessions et l'empreinte du mot de passe dépendaient de l'ancienne clé de données.
    forgetSessions(db);
    const settings = new SettingsRepo(db);
    settings.set(BACKUP_REQUIRED_SETTING, now);
    settings.set(REWRITE_SETTING, true);

    // Relecture par le trousseau tel qu'il est enregistré, avec la nouvelle clé maîtresse.
    const after = inspect(db, FieldCipher.fromKeyring(unlockKeyring(db, secret)));
    if (after.digest !== before.digest || after.values !== before.values || after.plain > 0 || after.unreadable.length > 0 || after.foreignHmacs > 0) {
      throw new Error('la base rechiffrée ne se relit pas à l’identique');
    }
    if (countValuesOf(db, previousIds) > 0) {
      throw new Error('des valeurs dépendent encore de l’ancienne clé');
    }
    quickCheck(db);
    db.exec('COMMIT');
    return { keyId: created.id, values: after.values };
  } catch (error) {
    db.exec('ROLLBACK');
    const reason = error instanceof Error ? error.message : String(error);
    throw new MasterKeyError(`La rotation a échoué : ${reason}. Aucune modification n’a été enregistrée.`, { cause: error });
  }
}

function instructions({ keyId, values }: Rotated, source: MasterKeySource, copy: string): string[] {
  const steps = [
    'mettez la nouvelle valeur dans DISBOX_MASTER_KEY (fichier .env) ou dans le secret Docker (DISBOX_MASTER_KEY_FILE), et gardez-en ' +
      'une copie ailleurs (gestionnaire de mots de passe) ;',
    'retirez DISBOX_NEW_MASTER_KEY, ou supprimez le fichier de la nouvelle clé ;',
    ...(source === 'data-dir' || source === 'generated' ? ['supprimez le fichier master-key du dossier de données (il contient l’ancienne clé) ;'] : []),
    'démarrez Disbox et reconnectez-vous : toutes les sessions ont été fermées. Une sauvegarde neuve part au bout d’une minute ;',
    `une fois tout vérifié, supprimez ce que l’ancienne clé ouvre encore : la copie de sécurité (${copy}), les autres copies du dossier ` +
      'backups/, et les anciennes sauvegardes. Dans le salon Discord de chaque disque, ce sont les messages « Disbox — sauvegarde chiffrée ' +
      'de la base » d’avant aujourd’hui et leurs pièces jointes disbox-sauvegarde-… ; sinon, Disbox les retire de lui-même au fil des ' +
      'prochaines sauvegardes.',
  ];
  return [
    `Rotation complète terminée : ${count(values, 'valeur rechiffrée', 'valeurs rechiffrées')} avec une clé de données neuve (clé ${keyId}).`,
    'Pour terminer :',
    ...steps.map((step, index) => `  ${index + 1}. ${step}`),
    'Limite : la clé propre à chaque fichier chiffré n’a pas changé, puisqu’elle chiffre ce qui est déjà sur Discord. Pour la changer, ' +
      'téléchargez le fichier, puis renvoyez-le.',
  ];
}

/** Commande `key:rotate --full`. */
export function rotateAllKeys(options: FullRotationOptions): void {
  const { config, env, confirm, log } = options;
  const path = config.databasePath;
  if (!existsSync(path)) {
    throw new MasterKeyError(`Aucune base trouvée (${path}).`);
  }
  const schema = fileSchemaVersion(path);
  if (schema !== SCHEMA_VERSION) {
    throw new MasterKeyError(`La base est au schéma ${schema ?? '?'} (attendu : ${SCHEMA_VERSION}) : démarrez d’abord le serveur pour la mettre à jour.`);
  }
  const current = findMasterKey({ env, dataDir: config.dataDir });
  if (!current) {
    throw new MasterKeyError('Clé maîtresse actuelle introuvable (DISBOX_MASTER_KEY, DISBOX_MASTER_KEY_FILE ou master-key du dossier de données).');
  }
  const secret = readMasterKeyText(options.newKey, 'nouvelle clé');
  if (secret.equals(current.secret)) {
    throw new MasterKeyError('La nouvelle clé est identique à l’actuelle.');
  }

  const db = new DatabaseSync(path);
  let exclusive = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA secure_delete = ON');
    const cipher = FieldCipher.fromKeyring(unlockKeyring(db, current.secret));
    const before = inspect(db, cipher);
    requireHealthy(before);
    const totals = db.prepare('SELECT (SELECT count(*) FROM drives) AS drives, (SELECT count(*) FROM files) AS files').get() as { drives: number; files: number };
    log(
      `À rechiffrer avec une clé de données neuve : ${count(before.values, 'valeur', 'valeurs')} (${count(totals.drives, 'disque', 'disques')}, ` +
        `${count(totals.files, 'fichier ou dossier', 'fichiers et dossiers')}, corbeille comprise). Toutes les valeurs se relisent.`,
    );
    if (!confirm) {
      log('Rien n’a été modifié. Pour lancer la rotation, arrêtez Disbox, puis relancez la commande avec --confirm.');
      return;
    }
    requireExclusiveUse(db);
    exclusive = true;
    const copy = copyDatabase(db, config.dataDir, 'rotation');
    log(`Copie de sécurité : ${copy}.`);
    const rotated = rotateInTransaction(db, cipher, before, secret, options);
    try {
      rewriteOnce(db, options.rewrite);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Attention : la réécriture du fichier de la base a échoué (${reason}). La base est utilisable ; un nouvel essai aura lieu au prochain démarrage.`);
    }
    instructions(rotated, current.source, copy).forEach(log);
  } finally {
    if (exclusive) {
      db.exec('PRAGMA journal_mode = WAL');
    }
    db.close();
  }
}
