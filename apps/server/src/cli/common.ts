import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ConfigError, loadConfig, REPO_ROOT, type Config } from '../config.ts';
import { MasterKeyError } from '../crypto/master-key.ts';
import { MigrationError } from '../db.ts';

/** Charge `.env` (ou `DISBOX_ENV_FILE`) puis la configuration, comme le serveur. */
export function loadCliConfig(): Config {
  process.umask(0o077);
  const envFile = process.env.DISBOX_ENV_FILE ?? join(REPO_ROOT, '.env');
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  return loadConfig(process.env, { command: true });
}

/** Ouvre la base existante sans la migrer (commandes d'administration). */
export function openExistingDatabase(config: Config): DatabaseSync {
  if (!existsSync(config.databasePath)) {
    throw new MasterKeyError(`Aucune base trouvée (${config.databasePath}) : démarrez d'abord le serveur.`);
  }
  const db = new DatabaseSync(config.databasePath);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/** Exécute une commande et affiche les erreurs attendues sans pile d'appels. */
export async function runCli(main: () => Promise<void> | void): Promise<void> {
  try {
    await main();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration invalide :\n${error.problems.map((problem) => `  - ${problem}`).join('\n')}`);
      process.exitCode = 1;
    } else if (error instanceof Error) {
      // Erreurs attendues (clé, migration, sauvegarde illisible, Discord…) : message seul, en français.
      console.error(error.message);
      if (process.env.DISBOX_LOG_LEVEL === 'debug' && !(error instanceof MasterKeyError || error instanceof MigrationError)) {
        console.error(error.stack);
      }
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
