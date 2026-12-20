/**
 * Restaure la base depuis une sauvegarde chiffrée sur Discord (serveur arrêté).
 *
 * Usage : npm run restore -w @disbox/server -- "<URL du webhook>" [--manifest=<id>] [--force]
 * Docker : docker compose run --rm disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/restore.ts "<URL>"
 */
import { restoreCommand } from '../restore-command.ts';
import { loadCliConfig, runCli } from './common.ts';

await runCli(async () => {
  await restoreCommand({ args: process.argv.slice(2), env: process.env, config: loadCliConfig(), log: (line) => console.log(line) });
});
