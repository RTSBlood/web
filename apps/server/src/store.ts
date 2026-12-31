import { MasterKeyring } from './crypto/at-rest.ts';
import {
  MASTER_KEY_SOURCES,
  assertPostQuantumSupport,
  resolveMasterKey,
  type KdfParams,
  type MasterKeySource,
  type ResolvedMasterKey,
} from './crypto/master-key.ts';
import type { Config } from './config.ts';
import { copyNotice, isEncryptedSchema, openDatabase, type MigrationReport, type OpenOptions, type Store } from './db.ts';
import type { Logger } from './logger.ts';

export interface OpenedStore extends Store {
  /** D'où vient la clé maîtresse (jamais la clé). */
  readonly keySource: MasterKeySource;
  /** Clé maîtresse (restauration d'une sauvegarde) ; à ne jamais journaliser. */
  readonly masterKey: Buffer;
  /** Avertissements de l'ouverture, déjà au journal, à montrer aussi dans Paramètres. */
  readonly warnings: readonly string[];
}

export interface OpenStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly logger: Logger;
  /** Tests : paramètres Argon2id allégés. */
  readonly kdf?: Omit<KdfParams, 'salt'>;
  /** Tests : remplace la réécriture du fichier de la base. */
  readonly rewrite?: OpenOptions['rewrite'];
}

function logMigration(logger: Logger, report: MigrationReport): void {
  const count = new Intl.NumberFormat('fr-FR');
  if (report.backupPath === null && report.from === 0) {
    logger.info(`Base de données créée (schéma v${report.to})`);
    return;
  }
  const details = [
    report.stats.encrypted > 0 ? `${count.format(report.stats.encrypted)} éléments chiffrés` : null,
    report.stats.converted > 0 ? `${count.format(report.stats.converted)} éléments convertis ou renommés` : null,
  ].filter((detail) => detail !== null);
  logger.info(`Migration v${report.from} → v${report.to} réussie${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
  for (const warning of report.warnings) {
    logger.warn(warning);
  }
  if (report.backupPath) {
    const notice =
      `Copie de la base d'avant migration : ${report.backupPath}. ${copyNotice(report.from)} une fois la migration ` +
      'vérifiée (Paramètres → Copies d’avant migration).';
    if (isEncryptedSchema(report.from)) {
      logger.info(notice);
    } else {
      logger.warn(notice);
    }
  }
}

const plainValuesWarning = (count: number): string =>
  (count > 1
    ? `${count} valeurs de la base ne sont pas chiffrées : elles n’ont pas été écrites par Disbox, qui ne les lit pas. Pour les ` +
      'examiner, puis les chiffrer si vous les reconnaissez'
    : 'Une valeur de la base n’est pas chiffrée : elle n’a pas été écrite par Disbox, qui ne la lit pas. Pour l’examiner, puis ' +
      'la chiffrer si vous la reconnaissez') + ' : npm run db:repair -w @disbox/server (voir le README).';

/**
 * Ouverture complète de la base au démarrage (serveur et outils en ligne de commande) : contrôle de
 * ML-KEM, recherche de la clé maîtresse, migration, contrôles. Lève `MasterKeyError` ou
 * `MigrationError` avec un message prêt à afficher.
 */
export function openStore(config: Config, { env = process.env, logger, kdf, rewrite }: OpenStoreOptions): OpenedStore {
  assertPostQuantumSupport();
  let masterKey: ResolvedMasterKey | undefined;
  const warnings: string[] = [];
  const store = openDatabase(config.databasePath, {
    keys: (keyringExists) => {
      masterKey = resolveMasterKey({ env, dataDir: config.dataDir, keyringExists });
      return new MasterKeyring(masterKey.secret, kdf ? { kdf } : {});
    },
    ...(rewrite ? { rewrite } : {}),
    onMigrated: (report) => logMigration(logger, report),
    onRewriteFailed: (reason) =>
      warnings.push(
        `La réécriture du fichier de la base, demandée par la dernière mise à jour, a encore échoué (${reason}) : libérez de ` +
          'l’espace disque, puis redémarrez Disbox. La base est utilisable.',
      ),
    onPlainValues: (count) => warnings.push(plainValuesWarning(count)),
    onSetAside: (path) =>
      logger.warn(
        `Base vide verrouillée par une autre clé maîtresse (clé générée au premier démarrage, par exemple) : mise de côté ` +
          `(${path}) et recréée avec la clé fournie. Supprimez cette copie depuis Paramètres → Copies d’avant migration.`,
      ),
  });
  if (!masterKey) {
    throw new Error('Clé maîtresse non résolue.');
  }
  warnings.push(...masterKey.warnings);
  for (const warning of warnings) {
    logger.warn(warning);
  }
  logger.info(`Chiffrement au repos actif (clé maîtresse : ${MASTER_KEY_SOURCES[masterKey.source]}, clé ${store.cipher.activeKeyId})`);
  return { ...store, keySource: masterKey.source, masterKey: masterKey.secret, warnings };
}
