/**
 * Change la clé maîtresse : l'ancienne est lue aux emplacements habituels, la nouvelle dans un fichier, sur l'entrée
 * standard (« - ») ou dans DISBOX_NEW_MASTER_KEY. Seules les clés privées du trousseau sont ré-enveloppées (rapide).
 *
 * Usage : npm run key:rotate -w @disbox/server -- --new-key-file=<fichier ou ->
 * Docker : docker compose exec -T disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-rotate.ts --new-key-file=- < fichier
 */
import { newMasterKeyText, rotateInstructions, rotateMasterKey } from '../crypto/key-admin.ts';
import { loadCliConfig, openExistingDatabase, runCli } from './common.ts';

await runCli(async () => {
  const config = loadCliConfig();
  const newKey = await newMasterKeyText(process.argv.slice(2), process.env);
  const db = openExistingDatabase(config);
  try {
    console.log(rotateInstructions(rotateMasterKey(db, process.env, config.dataDir, { newKey })));
  } finally {
    db.close();
  }
});
