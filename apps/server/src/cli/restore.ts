/**
 * Restaure la base depuis une sauvegarde chiffrée sur Discord (serveur arrêté). Sans --confirm, montre
 * seulement ce que contient la sauvegarde. --with-passkeys reprend aussi ses clés d'accès, --force remplace
 * une base qui n'est pas vide, --allow-old-format accepte une sauvegarde de Disbox 3.0.
 *
 * Usage : npm run restore -w @disbox/server -- --webhook-file=<fichier ou -> [--manifest=<id>] [--confirm]
 *         [--with-passkeys] [--force] [--allow-old-format]
 *         (ou l'URL du webhook en argument, qui reste alors dans l'historique du terminal)
 * Docker : docker compose run --rm disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/restore.ts "<URL>"
 */
import { restoreCommand } from '../restore-command.ts';
import { loadCliConfig, runCli } from './common.ts';

await runCli(async () => {
  await restoreCommand({ args: process.argv.slice(2), env: process.env, config: loadCliConfig(), log: (line) => console.log(line) });
});
