/**
 * Change la clé maîtresse : l'ancienne est lue aux emplacements habituels, la nouvelle dans
 * DISBOX_NEW_MASTER_KEY. Seules les clés privées du trousseau sont ré-enveloppées (rapide).
 *
 * Usage : DISBOX_NEW_MASTER_KEY=… npm run key:rotate -w @disbox/server
 * Docker : docker compose exec -e DISBOX_NEW_MASTER_KEY=… disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-rotate.ts
 */
import { rotateInstructions, rotateMasterKey } from '../crypto/key-admin.ts';
import { loadCliConfig, openExistingDatabase, runCli } from './common.ts';

await runCli(() => {
  const config = loadCliConfig();
  const db = openExistingDatabase(config);
  try {
    console.log(rotateInstructions(rotateMasterKey(db, process.env, config.dataDir)));
  } finally {
    db.close();
  }
});
