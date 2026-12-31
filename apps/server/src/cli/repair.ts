/**
 * Examine les valeurs non chiffrées d'une base chiffrée ; avec --confirm, les chiffre après une copie de
 * sécurité (serveur arrêté de préférence).
 *
 * Usage : npm run db:repair -w @disbox/server -- [--confirm]
 * Docker : docker compose exec disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/repair.ts [--confirm]
 */
import { repairCommand } from '../repair-command.ts';
import { loadCliConfig, runCli } from './common.ts';

await runCli(() => repairCommand({ args: process.argv.slice(2), env: process.env, config: loadCliConfig(), log: (line) => console.log(line) }));
