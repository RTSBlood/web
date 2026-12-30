/**
 * Commande `db:repair` : examine les valeurs en clair d'une base chiffrée et, sur confirmation, les
 * chiffre. Disbox ne le fait jamais de lui-même : ces valeurs ont été écrites hors de Disbox, c'est à
 * l'administrateur de dire s'il les reconnaît.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { MasterKeyring } from './crypto/at-rest.ts';
import { MasterKeyError, findMasterKey } from './crypto/master-key.ts';
import { SCHEMA_VERSION, copyNotice, fileSchemaVersion, openDatabase } from './db.ts';
import { isWebhookOf } from './drives-repo.ts';
import { countMissingNameHmacs, findPlainValues, repairPlainValues, type PlainValue } from './encrypt-database.ts';

export interface RepairOptions {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly config: Config;
  readonly log: (line: string) => void;
}

const MAX_LISTED = 50;

const COLUMNS: Record<PlainValue['column'], string> = {
  name: 'nom',
  webhook_url: 'webhook',
  content: 'liste de morceaux',
  source: 'empreinte d’envoi',
};

const countValues = (count: number, singular: string, plural: string): string => (count > 1 ? `${count} ${plural}` : `${count} ${singular}`);

/** Webhook en clair qui n'est pas celui du disque : le chiffrer ne le rendrait pas utilisable. */
const isForeignWebhook = (value: PlainValue): boolean => value.column === 'webhook_url' && !isWebhookOf(String(value.id), value.value);

/** Description d'une valeur : jamais l'URL d'un webhook ; un nom est échappé pour rester sur une ligne. */
function describe(value: PlainValue): string {
  const where = value.table === 'drives' ? `disque ${String(value.id).slice(0, 12)}` : `élément n° ${value.id}`;
  const detail = isForeignWebhook(value)
    ? ' : ne correspond pas à ce disque, laissé de côté (retirez le disque, puis ajoutez-le à nouveau)'
    : value.column === 'name'
      ? ` : ${JSON.stringify(value.value.slice(0, 120))}`
      : '';
  return `  - ${where}, ${COLUMNS[value.column]}${detail}`;
}

export function repairCommand({ args, env, config, log }: RepairOptions): void {
  const path = config.databasePath;
  if (!existsSync(path)) {
    throw new MasterKeyError(`Aucune base trouvée (${path}).`);
  }
  const schema = fileSchemaVersion(path);
  if (schema !== SCHEMA_VERSION) {
    throw new MasterKeyError(`La base est au schéma ${schema ?? '?'} (attendu : ${SCHEMA_VERSION}) : démarrez d’abord le serveur pour la mettre à jour.`);
  }
  const masterKey = findMasterKey({ env, dataDir: config.dataDir });
  if (!masterKey) {
    throw new MasterKeyError('Clé maîtresse introuvable (DISBOX_MASTER_KEY, DISBOX_MASTER_KEY_FILE ou master-key du dossier de données).');
  }
  const { db, cipher } = openDatabase(path, { keys: new MasterKeyring(masterKey.secret) });
  try {
    const found = findPlainValues(db);
    const missing = countMissingNameHmacs(db);
    if (found.length === 0 && missing === 0) {
      log('Rien à réparer : toutes les valeurs de la base sont chiffrées.');
      return;
    }
    if (found.length > 0) {
      log(`${countValues(found.length, 'valeur n’est pas chiffrée', 'valeurs ne sont pas chiffrées')} dans la base :`);
      found.slice(0, MAX_LISTED).forEach((value) => log(describe(value)));
      if (found.length > MAX_LISTED) {
        log(`  … et ${found.length - MAX_LISTED} autre(s).`);
      }
    }
    if (missing > 0) {
      log(`${countValues(missing, 'élément n’a pas', 'éléments n’ont pas')} d’empreinte de nom (unicité des noms).`);
    }
    if (!args.includes('--confirm')) {
      log(
        'Rien n’a été modifié. Ces valeurs ont été écrites hors de Disbox (ancienne version, autre outil) : si vous les ' +
          'reconnaissez, relancez la commande avec --confirm pour les chiffrer. Sinon, remettez une copie saine de la base.',
      );
      return;
    }

    const directory = join(config.dataDir, 'backups');
    mkdirSync(directory, { recursive: true });
    const copy = join(directory, `disbox-avant-reparation-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.db`);
    db.prepare('VACUUM INTO ?').run(copy);
    log(`Copie de sécurité : ${copy}. ${copyNotice(schema)} une fois la réparation vérifiée.`);
    const { encrypted, renamed } = repairPlainValues(db, cipher, isForeignWebhook);
    log(
      `${countValues(encrypted, 'valeur chiffrée', 'valeurs chiffrées')}` +
        (renamed > 0 ? `, ${countValues(renamed, 'élément renommé', 'éléments renommés')} pour éviter un doublon` : '') +
        '. Redémarrez Disbox s’il est en cours d’exécution.',
    );
  } finally {
    db.close();
  }
}
