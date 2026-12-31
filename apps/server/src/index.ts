import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { APP_VERSION } from '@disbox/shared';
import { createApp, jobsOf } from './app.ts';
import { ConfigError, loadConfig, REPO_ROOT, type Config } from './config.ts';
import { MasterKeyError } from './crypto/master-key.ts';
import { MigrationError } from './db.ts';
import { createLogger } from './logger.ts';
import { removeLegacySessionSecret } from './sessions.ts';
import { openStore, type OpenedStore } from './store.ts';
import { removeTemporaryCopies } from './temporary-files.ts';

// Base, copies et fichiers temporaires : réservés au compte qui exécute Disbox.
process.umask(0o077);

const envFile = process.env.DISBOX_ENV_FILE ?? join(REPO_ROOT, '.env');
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(
      `Configuration invalide :\n${error.problems.map((problem) => `  - ${problem}`).join('\n')}\n` +
        'Copiez .env.example en .env et complétez-le (voir le README).',
    );
    process.exit(1);
  }
  throw error;
}

const logger = createLogger(config.logLevel);
// Dernier filet : chaque tâche de fond traite déjà ses propres erreurs. Celle-ci ne coupe pas les transferts en cours.
process.on('unhandledRejection', (error) => {
  logger.error('Erreur inattendue dans une tâche de fond', { error });
});
for (const warning of config.warnings) {
  logger.warn(warning);
}

let store: OpenedStore;
try {
  store = openStore(config, { logger });
} catch (error) {
  if (error instanceof MigrationError || error instanceof MasterKeyError) {
    logger.error(error.message);
    process.exit(1);
  }
  throw error;
}
const { db } = store;
removeLegacySessionSecret(config.dataDir, logger);
removeTemporaryCopies(config.dataDir);
const app = createApp({
  config,
  db,
  cipher: store.cipher,
  keySource: store.keySource,
  masterKey: store.masterKey,
  warnings: store.warnings,
  logger,
});
const server = createServer(app);
const { purger, backups, integrity } = jobsOf(app);

server.on('error', (error) => {
  logger.error('Impossible de démarrer le serveur HTTP', { error });
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const host = config.host.includes(':') ? `[${config.host}]` : config.host;
  logger.info(`Disbox ${APP_VERSION} prêt sur http://${host}:${config.port}`, { data: config.dataDir });
  // Corbeille : purges interrompues reprises au démarrage, rétention vérifiée toutes les heures.
  purger.start();
  // Sauvegarde chiffrée de la base sur Discord : première vérification une minute après le démarrage.
  backups.start();
});

function shutdown(signal: string): void {
  logger.info(`Signal ${signal} reçu : arrêt en cours…`);
  purger.stop();
  backups.stop();
  integrity.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
