/**
 * Change la clé maîtresse : l'ancienne est lue aux emplacements habituels, la nouvelle dans un fichier, sur l'entrée
 * standard (« - ») ou dans DISBOX_NEW_MASTER_KEY. Seules les clés privées du trousseau sont ré-enveloppées (rapide).
 *
 * Avec --full, serveur arrêté : rotation complète. Une clé de données neuve remplace l'ancienne et tout est rechiffré.
 * Sans --confirm, la commande contrôle la base et dit seulement ce qui sera fait.
 *
 * Usage : npm run key:rotate -w @disbox/server -- --new-key-file=<fichier ou -> [--full [--confirm]]
 * Docker : docker compose exec -T disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-rotate.ts --new-key-file=- < fichier
 */
import { newMasterKeyText, rotateInstructions, rotateMasterKey } from '../crypto/key-admin.ts';
import { rotateAllKeys } from '../full-rotation.ts';
import { loadCliConfig, openExistingDatabase, runCli } from './common.ts';

await runCli(async () => {
  const args = process.argv.slice(2);
  const config = loadCliConfig();
  const newKey = await newMasterKeyText(args, process.env);
  if (args.includes('--full')) {
    rotateAllKeys({ config, env: process.env, newKey, confirm: args.includes('--confirm'), log: (line) => console.log(line) });
    return;
  }
  const db = openExistingDatabase(config);
  try {
    console.log(rotateInstructions(rotateMasterKey(db, process.env, config.dataDir, { newKey })));
  } finally {
    db.close();
  }
});
