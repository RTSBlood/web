import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { APP_VERSION } from '@disbox/shared';
import { createApp } from './app.ts';
import { ConfigError, loadConfig, REPO_ROOT, type Config } from './config.ts';
import { MigrationError, openDatabase, type MigrationReport } from './db.ts';
import { createLogger } from './logger.ts';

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
for (const warning of config.warnings) {
  logger.warn(warning);
}

function logMigration(report: MigrationReport): void {
  const count = new Intl.NumberFormat('fr-FR');
  if (report.backupPath === null && report.from === 0) {
    logger.info(`Base de données créée (schéma v${report.to})`);
    return;
  }
  const details = [
    report.stats.encrypted > 0 ? `${count.format(report.stats.encrypted)} éléments chiffrés` : null,
    report.stats.converted > 0 ? `${count.format(report.stats.converted)} éléments convertis` : null,
  ].filter((detail) => detail !== null);
  logger.info(`Migration v${report.from} → v${report.to} réussie${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
  if (report.backupPath) {
    logger.warn(
      `Copie de la base d'avant migration : ${report.backupPath}. Elle n'est pas chiffrée (elle contient les webhooks en clair) : ` +
        'supprimez-la une fois la migration vérifiée (Paramètres → Copies d’avant migration).',
    );
  }
}

let db: DatabaseSync;
try {
  db = openDatabase(config.databasePath, { onMigrated: logMigration });
} catch (error) {
  if (error instanceof MigrationError) {
    logger.error(error.message);
    process.exit(1);
  }
  throw error;
}
const server = createServer(createApp({ config, db, logger }));

server.on('error', (error) => {
  logger.error('Impossible de démarrer le serveur HTTP', { error });
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const host = config.host.includes(':') ? `[${config.host}]` : config.host;
  logger.info(`Disbox ${APP_VERSION} prêt sur http://${host}:${config.port}`, { data: config.dataDir });
});

function shutdown(signal: string): void {
  logger.info(`Signal ${signal} reçu : arrêt en cours…`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
