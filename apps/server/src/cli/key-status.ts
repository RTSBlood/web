/**
 * Affiche l'état du chiffrement au repos : schéma, trousseau, origine de la clé maîtresse et si
 * elle déverrouille le trousseau. N'affiche jamais la clé.
 *
 * Usage : npm run key:status -w @disbox/server
 * Docker : docker compose exec disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-status.ts
 */
import { formatKeyStatus, keyStatus } from '../crypto/key-admin.ts';
import { loadCliConfig, openExistingDatabase, runCli } from './common.ts';

await runCli(() => {
  const config = loadCliConfig();
  const db = openExistingDatabase(config);
  try {
    const status = keyStatus(db, process.env, config.dataDir);
    console.log(formatKeyStatus(status));
    if (status.unlocks === false) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
});
