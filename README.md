# Disbox (auto-hébergé)

Disbox stocke vos fichiers sur Discord : chaque fichier est découpé en morceaux envoyés dans un salon via un
webhook, et une petite base SQLite sur **votre** serveur garde l'arborescence (noms, dossiers, liste des
morceaux). Cette version est pensée pour un usage personnel : interface en français, un seul mot de passe,
aucun service tiers, démarrage en une commande.

> Basé sur [DisboxApp](https://github.com/DisboxApp) (web, serveur, extension), entièrement audité et réécrit.
> Le rapport d'audit et le suivi des corrections sont dans [`docs/AUDIT.md`](docs/AUDIT.md).

## Sommaire

- [Fonctionnement](#fonctionnement)
- [Démarrage rapide avec Docker](#démarrage-rapide-avec-docker)
- [Démarrage sans Docker](#démarrage-sans-docker)
- [Configuration](#configuration)
- [Créer le webhook Discord](#créer-le-webhook-discord)
- [Extension de navigateur (facultative)](#extension-de-navigateur-facultative)
- [Utilisation](#utilisation)
- [Sécurité et confidentialité](#sécurité-et-confidentialité)
- [Sauvegarde et migration](#sauvegarde-et-migration)
- [Limites connues](#limites-connues)
- [Développement](#développement)
- [Crédits et licence](#crédits-et-licence)

## Fonctionnement

```
Navigateur ──(mot de passe, cookie de session)──▶ Serveur Disbox ──▶ SQLite (métadonnées)
    │                                                   │
    │  envoi des morceaux (API Discord v10)             │  téléchargement en flux
    └──────────────────────────▶ Discord ◀──────────────┘  (CDN, URL signées renouvelées)
```

- **Envoi** : le navigateur découpe le fichier (8 Mio par défaut) et envoie chaque morceau directement au
  webhook, avec une empreinte SHA-256. Après chaque morceau, la progression est enregistrée sur le serveur :
  un envoi interrompu se **reprend** là où il s'est arrêté.
- **Téléchargement** : le serveur relit chaque message Discord (URL du CDN fraîchement signée), vérifie taille
  et empreinte, et renvoie le fichier reconstitué **en flux**, avec reprise (`Range`). Sous Chrome ou Edge,
  Disbox peut aussi lire le CDN directement et écrire le fichier là où vous le choisissez.
- **Interface et API sur la même origine** : le serveur sert l'interface ; pas de CORS, cookie `HttpOnly`,
  politique de sécurité (CSP) stricte.

## Démarrage rapide avec Docker

Prérequis : Docker avec Compose (Docker Desktop démarré sous Windows et macOS).

```sh
cp .env.example .env          # puis renseignez DISBOX_PASSWORD dans .env
docker compose up -d --build
```

Ouvrez <http://localhost:8080>, connectez-vous, puis ajoutez votre webhook. Les données sont conservées dans
le volume Docker `disbox-data`.

Par défaut, Disbox n'écoute que sur `127.0.0.1`. Pour y accéder depuis votre réseau local, mettez
`DISBOX_BIND=0.0.0.0` dans `.env` ; pour un accès depuis Internet, placez-le derrière un reverse proxy HTTPS
(Caddy, Traefik, nginx) et réglez `DISBOX_TRUST_PROXY=1`.

## Démarrage sans Docker

Prérequis : **Node.js 24** ou plus récent (le serveur exécute directement son code TypeScript et utilise le
SQLite intégré à Node.js ; aucune compilation native).

```sh
npm install
cp .env.example .env          # puis renseignez DISBOX_PASSWORD
npm run build                 # compile l'interface
npm start                     # http://127.0.0.1:8080
```

Pour développer avec rechargement automatique : `npm run dev`, puis ouvrez <http://localhost:5173>.

## Configuration

Toutes les variables se règlent dans `.env` (voir [`.env.example`](.env.example)).

| Variable | Défaut | Rôle |
|---|---|---|
| `DISBOX_PASSWORD` | *(obligatoire)* | Mot de passe de l'interface (12 caractères ou plus recommandés). |
| `DISBOX_SESSION_SECRET` | généré | Secret de signature des sessions (32 caractères minimum). Vide : généré et conservé dans le dossier de données. |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | Adresse et port d'écoute (imposés dans le conteneur Docker). |
| `DISBOX_DATA_DIR` | `./data` | Dossier de la base SQLite et du secret généré. |
| `DISBOX_CHUNK_SIZE_MIB` | `8` | Taille des morceaux envoyés à Discord (1 à 100 Mio). |
| `DISBOX_SESSION_DAYS` | `30` | Durée d'une session. |
| `DISBOX_TRUST_PROXY` | `false` | Nombre de reverse proxys devant Disbox (1 en général), pour HTTPS et les adresses IP. |
| `DISBOX_LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error`. Les jetons de webhook ne sont jamais journalisés. |
| `DISBOX_BIND` / `DISBOX_PORT` | `127.0.0.1` / `8080` | Docker uniquement : adresse et port publiés sur l'hôte. |

**Taille des morceaux** : la limite d'envoi d'un webhook dépend du serveur Discord (niveau de boost). Si
Discord refuse un morceau, Disbox divise la taille par deux, réessaie et retient la nouvelle valeur pour ce
disque (visible dans **Paramètres**). Sur un serveur boosté, vous pouvez augmenter `DISBOX_CHUNK_SIZE_MIB`.

## Créer le webhook Discord

1. Créez un serveur Discord **privé** dont vous êtes le seul membre.
2. Créez un salon textuel dédié, par exemple `#disbox`.
3. **Paramètres du salon** → **Intégrations** → **Webhooks** → **Nouveau webhook**.
4. **Copier l'URL du webhook**, puis collez-la dans Disbox (écran « Ajouter un disque »).

L'URL du webhook donne un accès complet à vos fichiers : elle est enregistrée sur votre serveur Disbox et ne
doit être partagée avec personne. Ne supprimez ni le webhook ni le salon : ils contiennent vos fichiers.
Vous pouvez ajouter plusieurs disques (plusieurs webhooks) et passer de l'un à l'autre.

## Extension de navigateur (facultative)

Les téléchargements fonctionnent sans extension (ils passent par votre serveur). L'extension sert uniquement
si vous voulez que le navigateur lise **directement** le CDN de Discord alors que celui-ci refuse les requêtes
d'autres sites (CORS) : elle ajoute l'en-tête nécessaire, et seulement pour les adresses que vous autorisez.

Installation (Chrome, Edge, Brave, Opera) :

1. Ouvrez `chrome://extensions` et activez le **mode développeur**.
2. **Charger l'extension non empaquetée** → choisissez le dossier `apps/extension/src`.
3. Dans les options qui s'ouvrent, ajoutez l'adresse de votre interface (par exemple `http://localhost:8080`)
   et acceptez l'autorisation demandée.

L'extension ne collecte ni ne transmet aucune donnée.

## Utilisation

- **Envoyer** : bouton « Envoyer des fichiers », « Envoyer un dossier », ou glisser-déposer (dossiers compris).
  Les envois passent un par un ; leur progression s'affiche en bas à droite.
- **Reprendre un envoi interrompu** : la ligne est marquée « Envoi interrompu » ; cliquez sur ↻ et
  sélectionnez **le même fichier** (Disbox vérifie son empreinte).
- **Télécharger** : bouton ⬇. Le mode se choisit dans **Paramètres** (automatique ou toujours via le serveur).
- **Organiser** : nouveau dossier, renommer, déplacer, supprimer (y compris des dossiers non vides), sélection
  multiple avec les cases à cocher.
- **Rechercher** : dans tout le disque, sans tenir compte des accents ; `ext:pdf` filtre par extension.
- **Thème** : clair, sombre ou celui du système, dans **Paramètres**.

## Sécurité et confidentialité

- Accès protégé par mot de passe (comparaison en temps constant, 5 essais par tranche de 5 minutes et par IP),
  session dans un cookie `HttpOnly`, `SameSite=Strict`, signé (HMAC-SHA256).
- API refusée aux autres sites (Fetch Metadata, JSON obligatoire), CSP stricte sans aucun script tiers
  (seul le petit script de thème est autorisé par son empreinte SHA-256), Trusted Types, `frame-ancestors 'none'`.
- Aucune télémétrie, aucune police ni bibliothèque chargée depuis un CDN, aucun proxy tiers.
- **Discord voit le contenu de vos fichiers** : ils y sont stockés en clair, comme toute pièce jointe.
  Chiffrez au préalable ce qui est sensible (archive 7-Zip avec mot de passe, par exemple).
- Protégez le dossier de données : il contient les URL de vos webhooks.

## Sauvegarde et migration

- **Sauvegarde** : copiez le dossier de données (`./data`, ou le volume Docker `disbox-data`) quand le serveur
  est arrêté. Sans la base, les morceaux restent sur Discord mais ne peuvent plus être retrouvés : un webhook
  ne sait pas lister ses messages.
- **Base de Disbox d'origine** : une base créée par l'ancien serveur (`disbox.db`, ou `sqlite.db` dans son
  image Docker) est convertie automatiquement au démarrage : identifiants conservés, incohérences réparées.
  Copiez-la dans le dossier de données sous le nom `disbox.db`, puis ajoutez le même webhook dans l'interface.
- **Depuis l'instance publique** (`disbox-server.fly.dev`) : si vous utilisiez le site public, importez votre
  arborescence (seules les métadonnées sont copiées, vos fichiers restent sur Discord) :

  ```sh
  npm run import:upstream -w @disbox/server -- "https://discord.com/api/webhooks/…"
  ```

## Limites connues

- Les morceaux d'un fichier sont envoyés les uns après les autres : le débit dépend de votre connexion et des
  limites de Discord (Disbox les respecte et réessaie automatiquement).
- Un fichier peut compter environ 130 000 morceaux, soit 1 Tio avec des morceaux de 8 Mio.
- Le partage de liens publics de Disbox d'origine a été retiré : ses liens expiraient au bout de 24 h.
- L'écriture directe sur le disque pendant un téléchargement suivi dans Disbox nécessite Chrome ou Edge ;
  ailleurs, le gestionnaire de téléchargements du navigateur prend le relais.

## Développement

Monorepo npm (workspaces) :

```
apps/server      Node.js 24 + Express 5, SQLite intégré, TypeScript exécuté directement
apps/web         React 19 + Vite, TypeScript, HTML et CSS natifs (dialog, popover, progress…)
apps/extension   Extension MV3 en JavaScript vérifié par TypeScript (checkJs)
packages/shared  Contrat d'API typé, client Discord (limites de débit, reprises), formats communs
```

| Commande | Effet |
|---|---|
| `npm run dev` | Serveur et interface avec rechargement automatique. |
| `npm run lint` | ESLint (règles TypeScript avec types, React Hooks). |
| `npm run typecheck` | Vérification TypeScript de tous les projets. |
| `npm test` | Tests (`node:test`) : partagé, serveur (API, migration, téléchargement en flux), interface. |
| `npm run build` | Compile l'interface dans `apps/web/dist`. |
| `npm run check` | Tout ce qui précède, dans l'ordre. |
| `npm run icons` | Régénère les icônes PNG à partir du logo. |

## Crédits et licence

Projet dérivé de DisboxApp : voir [`NOTICE.md`](NOTICE.md). Distribué sous licence
[GNU AGPL v3](LICENSE), comme l'interface web d'origine.

**Réalisation.** L'audit, la réécriture et la mise en place de cette version ont été réalisés avec
[Claude Code](https://claude.com/claude-code) (Anthropic), co-auteur des commits (`Co-Authored-By: Claude`).
L'interface et l'extension ont été modernisées en suivant le skill
[modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) de l'équipe Chrome de Google :
les guides appliqués (sécurité, boîtes de dialogue natives, thème clair/sombre, tableaux adaptatifs,
formulaires accessibles…) sont listés dans [`docs/AUDIT.md`](docs/AUDIT.md#guides-modern-web-guidance-appliqués).
