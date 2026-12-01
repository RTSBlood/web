# Crédits

Ce dépôt est un fork de [DisboxApp/web](https://github.com/DisboxApp/web), dont l'historique est conservé, et une
réécriture des trois projets [DisboxApp](https://github.com/DisboxApp), dont il reprend l'idée et le format de
données (base SQLite et morceaux stockés sur Discord) :

| Projet d'origine | Dossier correspondant | Licence d'origine |
|---|---|---|
| [DisboxApp/web](https://github.com/DisboxApp/web) | `apps/web` | GNU AGPL v3 |
| [DisboxApp/server](https://github.com/DisboxApp/server) | `apps/server` | aucune licence publiée |
| [DisboxApp/extension](https://github.com/DisboxApp/extension) | `apps/extension` | aucune licence publiée |

Le code a été entièrement réécrit (voir `docs/AUDIT.md`) : aucun fichier du serveur ni de l'extension
d'origine, publiés sans licence, n'est repris dans ce dépôt, et leur historique n'y figure pas : seul celui de
l'interface web (AGPL v3) est conservé.
L'interface web d'origine étant sous AGPL v3, l'ensemble est distribué sous les termes de la
GNU Affero General Public License v3 (fichier `LICENSE`).

Réalisé avec [Claude Code](https://claude.com/claude-code) (Anthropic), en suivant le skill
[modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance).
