# Audit technique — Disbox (web · extension · server)

*29 novembre 2026 — Phases 1 et 2 du brief `PROMPT.md`, rédigées avant toute modification du code. Le suivi des corrections de la Phase 3 est au [§ 8](#8-suivi-des-corrections-phase-3), la relecture du 3 décembre 2026 au [§ 9](#9-relecture-du-3-décembre-2026), la version 3 au [§ 10](#10-version-3-décembre-2026) et les durcissements de la 3.1 au [§ 11](#11-version-31--durcissements-décembre-2026).*

| Dépôt | Commit audité | Langage | Licence | Dernière activité |
|---|---|---|---|---|
| `DisboxApp/web` | `6efbc7f` | JavaScript (React 17, CRA 5) | AGPL-3.0 | févr. 2024 |
| `DisboxApp/extension` | `da8b8db` | JavaScript (MV3) | **aucune** | févr. 2022 |
| `DisboxApp/server` | `25a5b65` | JavaScript (Express 4, SQLite) | **aucune** | sept. 2026 |

Les clones d'origine sont conservés hors de ce dépôt, dans le dossier `upstream/` de l'espace de travail. Leur remote `origin` a été renommé `upstream` et son URL de push neutralisée : aucun push vers DisboxApp n'est possible.

## Résumé

Environ 2 000 lignes de code source pour les trois composants. **En l'état, le projet n'est pas utilisable en auto-hébergé.**

- **Couplage au SaaS d'origine.** Le serveur `disbox-server.fly.dev`, l'ID d'extension du Chrome Web Store et le chemin GitHub Pages `/web` sont codés en dur.
- **Fuite de données.** Le repli de téléchargement passe par un proxy public tiers (allOrigins).
- **API serveur ouverte.** Elle est accessible en écriture, sans authentification ni limites.
- **Uploads cassés.** Les morceaux de 25 Mo dépassent la limite d'envoi actuelle de Discord.
- **Téléchargements à risque.** Ils peuvent être corrompus sans aucune erreur.

**Bilan : 6 critiques · 17 majeurs · 13 mineurs.** Aucune télémétrie ni analytics n'a été trouvée (`web-vitals` est présent mais inactif).

### Méthode

- Lecture intégrale des trois dépôts.
- `npm audit` sur les deux lockfiles.
- Build de production de `web` (mode normal et mode CI).
- Test réel du binding `sqlite3` avec des charges d'injection SQL.
- Sondage CORS et rate-limit des endpoints Discord, avec des identifiants factices.
- Skill **modern-web-guidance** : `legacy-scan` puis recherches ciblées (§ 5).
- Skill **chrome-extensions** pour la conformité MV3.

### Limites de l'audit

- Docker Desktop n'était pas démarré : l'image serveur d'origine n'a pas été construite.
- Aucun test de bout en bout avec un vrai webhook n'a été fait, aucun secret n'ayant été manipulé.
- Le CORS des pièces jointes **signées** n'a pas été vérifié (voir C5 et § 4).
- Le DoS de `sqlite3` 5.0.2 décrit dans C1 n'a pas été reproduit localement.

---

## 1. Critiques

**C1 — Serveur : API ouverte en écriture, sans authentification, CORS `*`, avec une dépendance vulnérable**
Fichiers : `server/disbox-server.js:11-52`, `server/package-lock.json` (`sqlite3` 5.0.2).

- **Accès sans contrôle.** Toutes les routes se contentent d'un `userId` placé dans le chemin (le SHA-256 de l'URL du webhook). Quiconque le connaît peut lire, écrire ou supprimer l'arborescence. N'importe qui peut aussi créer un nombre illimité d'entrées sous n'importe quel `userId`, ce qui permet de saturer le disque.
- **CORS `*`.** N'importe quel site web peut appeler l'API depuis le navigateur de la victime.
- **Dépendance vulnérable.** La version de `sqlite3` verrouillée est concernée par CVE-2022-21227 et par l'avis « code execution due to Object coercion » (corrigé en 5.1.5). Comme les valeurs du corps JSON sont liées telles quelles, un paramètre forgé peut faire planter le processus sans authentification.
- **Perte des métadonnées = perte des fichiers.** Un webhook ne peut pas lister ses propres messages : sans les métadonnées, les morceaux sur Discord sont introuvables.
- → **Correctif :** authentification mono-utilisateur (mot de passe dans `.env` et cookie de session `HttpOnly`) ; interface servie par le serveur pour rester en même origine, sans CORS ; contrôle Fetch Metadata ; limitation de débit ; validation stricte des entrées ; `sqlite3` à jour ou SQLite intégré à Node.

**C2 — Web : fuite des fichiers vers un proxy public tiers**
Fichier : `web/src/disbox-file-manager.js:41-51`.

- Si l'extension ne répond pas, chaque morceau est téléchargé via `api.allorigins.win`, sans prévenir l'utilisateur.
- Ce tiers reçoit alors les URLs signées et le **contenu des fichiers en clair**.
- C'est systématique avec une extension auto-installée (voir M17), ainsi que sous Firefox et Safari.
- → **Correctif :** supprimer ce repli. Le remplacer par un téléchargement direct depuis le CDN (§ 4) ou par un proxy en flux sur ton propre serveur, limité aux hôtes du CDN Discord.

**C3 — Web : endpoints du SaaS d'origine codés en dur**
Fichiers : `disbox-file-manager.js:4` et `:28`, `ExtensionDialog.js:6`, `index.js:24`, `package.json:63`.

- Valeurs concernées : `SERVER_URL = https://disbox-server.fly.dev`, l'ID d'extension du Chrome Web Store, `basename="/web"` et `homepage` GitHub Pages.
- Par défaut, tes métadonnées (noms, tailles, arborescence, identifiants de messages) partent sur le serveur de l'auteur.
- L'auto-hébergement est impossible sans modifier le code.
- → **Correctif :** configuration par variables d'environnement, chemins relatifs et même origine.

**C4 — Web : uploads cassés par la taille des morceaux**
Fichier : `disbox-file-manager.js:6` (`25 * 1024 * 1023`).

- La limite d'envoi gratuite de Discord est de **20 Mo** depuis août 2026 ; elle était de 10 Mo entre septembre 2024 et août 2026.
- Pour un webhook, la limite suit le niveau de boost du serveur Discord.
- Sur un serveur non boosté, tout morceau de 25 Mo est rejeté (HTTP 413) : tout fichier plus gros que la limite échoue. Le seuil exact pour les webhooks reste à confirmer en Phase 3.
- → **Correctif :** taille configurable avec une valeur par défaut prudente, et réduction automatique de moitié sur 413. Les morceaux peuvent avoir des tailles variables, car la reconstitution se fait par simple concaténation.

**C5 — Web + extension : téléchargements corrompus sans erreur ou bloqués indéfiniment**
Fichiers : `extension/background.js:20-29`, `disbox-file-manager.js:25-51`.

- **Corruption silencieuse.** `response.ok` n'est jamais vérifié, ni dans l'extension ni sur le chemin proxy. Une page d'erreur (403, 404, 429, 5xx) est donc écrite dans le fichier comme si c'étaient des données.
- **Blocage.** En cas d'erreur réseau, l'extension n'appelle jamais `sendResponse` : la promesse côté page ne se résout pas et le téléchargement reste bloqué.
- **Aucune vérification.** Ni la taille ni l'empreinte des morceaux ne sont contrôlées.
- → **Correctif :** contrôle du statut HTTP, vérification de la taille de chaque morceau (comparée à `attachments[].size`), retries, `abort()` du flux d'écriture en cas d'échec, et option d'empreinte SHA-256 par morceau.

**C6 — Web : script tiers non versionné et sans SRI, sur la page qui détient le secret**
Fichiers : `web/public/index.html:53`, `index.js:15`, `Setup.js:12`.

- `<script type="module" src="https://cdn.jsdelivr.net/npm/native-file-system-adapter/mod.js">` charge toujours la dernière version publiée, sans `integrity`. Ce script est en plus redondant, car le paquet est déjà bundlé.
- L'URL du webhook est stockée en clair dans `localStorage`.
- Une version npm compromise suffirait à exfiltrer le webhook, donc à lire et supprimer tout ton stockage Discord.
- → **Correctif :** supprimer le script ; aucun script tiers ; CSP stricte (M14) ; secret limité au strict nécessaire.

---

## 2. Majeurs

### Serveur

**M1 — Crash du processus sur erreur SQL**
Fichier : `server/disbox-file.js:117`.

`deleteFile` appelle `resolveError`, qui n'est pas défini : la `ReferenceError` levée dans le callback SQLite arrête le processus. Le commit « Fix crashes. » a corrigé le même bug dans `getFileTree`, mais pas ici.

**M2 — Port ignoré en local**
Fichier : `server/disbox-server.js:9` et `:55`.

`app.listen(process.env.PORT)` sans `PORT` écoute sur un **port aléatoire** et affiche « port undefined ». La constante `port = 8080` n'est jamais utilisée.

**M3 — SQL construit à partir des clés JSON**
Fichier : `disbox-file.js:62-108`.

Les colonnes ne sont pas validées par une liste blanche.

- **Testé avec `sqlite3` 5.1.7 :** les charges d'injection échouent (`SQLITE_RANGE` ou erreur de syntaxe) et les lignes des autres utilisateurs restent intactes.
- **Il reste :** l'assignation de masse (`id`, `user_id`, dates), les erreurs SQL renvoyées telles quelles au client, et un code qui deviendrait injectable au moindre changement de driver.

**M4 — Dépendances et empaquetage du serveur**

- **Dépendances mortes :** `discord.js` 12, `levelup` et `leveldown` ne sont jamais importés, et `body-parser` est redondant. Ils sont à l'origine de la plupart des 25 vulnérabilités (6 critiques).
- **Dockerfile :** Node 19 (fin de vie en juin 2023), `npm install` au lieu de `npm ci`, exécution en root.
- **Pas de `.gitignore` :** `disbox.db`, qui contient tes données et est créé dans le dossier du dépôt, pourrait être commité.
- **Configuration :** pas de `.env.example`.

**M5 — Schéma SQLite sans contraintes**
Fichier : `disbox-file.js:6-17` et `:26-60`.

- **Index manquant :** aucun index sur `user_id`.
- **Pas d'unicité :** sans contrainte `(user_id, parent_id, name)`, deux homonymes s'écrasent dans l'arbre.
- **Orphelins :** sans cascade, supprimer un dossier laisse des enfants invisibles.
- **Payload :** l'arbre complet, colonne `content` comprise, est renvoyé à chaque chargement.

### Web

**M6 — Opérations non atomiques**
Fichier : `disbox-file-manager.js:344-371` et `:410-426`.

- **Upload :** l'entrée en base est créée avant l'envoi. Un échec laisse une entrée vide et des morceaux orphelins ; le téléchargement plante ensuite sur `JSON.parse(null)`.
- **Suppression :** la base est mise à jour avant Discord. Une erreur en cours de route rend les morceaux restants irrécupérables.

**M7 — Gestion des limites de débit Discord fragile**
Fichier : `disbox-file-manager.js:75-105`.

- Récursion infinie sur 429.
- Aucun retry sur 5xx ni sur erreur réseau.
- Seaux par « type » au lieu de `X-RateLimit-Bucket`, limite globale ignorée, aucune reprise.
- API non versionnée sur l'ancien domaine `discordapp.com` : l'unité de `retry_after` est ambiguë (millisecondes dans la v6 par défaut, secondes en v8 et plus), d'où une attente potentiellement multipliée par 1000.
- **Bon point :** l'API expose bien `X-RateLimit-*` et `Retry-After` en CORS (vérifié).

**M8 — Choix du compte discord.com / discordapp.com cassé**
Fichier : `disbox-file-manager.js:205-210`.

- `fileTrees.length` est lu sur un objet, et le tri se fait sur un `.length` indéfini.
- Les données rangées sous l'autre hash deviennent donc invisibles.
- Si les deux requêtes échouent, une `TypeError` est levée.

**M9 — Interface bloquée et erreurs non gérées**
Fichier : `App.js:64-76` et `:177-229`, `Setup.js:12`.

- `currentAction` n'est jamais réinitialisé après une erreur : l'interface reste verrouillée jusqu'au rechargement.
- `init()` n'a pas de `catch` : écran vide si le serveur est hors service ou si l'URL est invalide.
- L'URL du webhook n'est pas validée à la saisie.
- Les erreurs sont relancées après `alert`, ce qui produit des rejets de promesse non gérés.

**M10 — Partage annoncé comme « permanent » mais qui expire**
Fichier : `App.js:232-266`, `File.js`.

- Le lien contient des URLs CDN signées (`ex`/`is`/`hm`), qui expirent après environ 24 h.
- `String.fromCharCode.apply` dépasse la pile d'appels pour les gros fichiers.
- Le message de confirmation est trompeur.

**M11 — Bugs de manipulation des chemins**
Fichier : `disbox-file-manager.js:299-341`.

- `renameFile` remplace la **première** occurrence du nom dans le chemin et interprète `$&`.
- `moveFile` ne peut pas viser la racine. Déplacer un dossier dans son propre sous-arbre crée un cycle et le sous-arbre disparaît.
- La suppression d'un dossier n'est pas reflétée localement.

**M12 — Chaîne d'outils obsolète**

- **Socle :** CRA 5, abandonné en février 2025, et React 17, dont `ReactDOM.render` est supprimé dans React 19.
- **Installation :** le lockfile est désynchronisé, donc `npm ci` échoue (`fsevents@2.3.3` manquant).
- **Build :** le build CI échoue sur 10 avertissements ESLint.
- **Sécurité :** 91 vulnérabilités npm (10 critiques, surtout dans l'outillage de build).
- **Tests :** aucun test.
- **Dépendances mortes :** `recoil` (archivé), `fetch-jsonp`, `react-file-icon`, `@testing-library/*`, `web-vitals`.

**M13 — Poids, redondance et tiers**

- **Doublons :** Bootstrap, react-bootstrap, MUI v5, MUI X DataGrid v5 et trois bibliothèques d'icônes, soit 324 kB de JS et 25 kB de CSS gzip.
- **Police tierce :** `@import` bloquant vers `fonts.cdnfonts.com` (`App.css:1`), qui fuite l'IP et le Referer. La police commerciale « Whitney » (Hoefler&Co, utilisée par Discord) est vraisemblablement redistribuée sans licence.

**M14 — Aucun en-tête de sécurité**

- Pas de CSP, ni `frame-ancestors`, `Referrer-Policy` ou `nosniff`.
- Un script inline sert de contournement pour le routage SPA sur GitHub Pages (`index.html:27-49`).
- La page manipule pourtant un secret.

**M15 — Téléchargements lents et gourmands**

- Tous les messages sont résolus un par un avant le premier octet (`:141-149`).
- Les données transitent par une data-URL base64 (+33 %) via la messagerie de l'extension.
- Aucun streaming.
- `native-file-system-adapter` bufferise en mémoire hors Chromium.
- Le flux d'écriture n'est jamais interrompu en cas d'erreur, ce qui laisse un fichier partiel.

### Extension

**M16 — Proxy ouvert**
Fichiers : `background.js:14-37`, `manifest.json:9-15`.

- **Aucun contrôle :** `fetch` de n'importe quelle URL, sans liste blanche ni validation de l'expéditeur.
- **`externally_connectable` trop large :** il est ouvert à `*://localhost/*` (tous les ports, donc tout serveur de dev local) et à `disboxapp.github.io`, un site tiers que tu ne contrôles pas.
- **`host_permissions` trop larges :** `*://*.discord.com/*` inclut HTTP et l'API.

**M17 — Inutilisable en auto-hébergement**

- **ID imposé :** le web code l'ID du Chrome Web Store en dur. Sans clé `key` dans le manifeste, une extension chargée non empaquetée a un autre ID, et le web bascule alors sur allOrigins (C2).
- **Origine figée :** l'origine autorisée n'est pas configurable.
- **Chromium seulement :** `externally_connectable` n'est pas supporté par Firefox.

---

## 3. Mineurs et optimisations

- **m1 — Extension.**
  - Les fichiers de règles DNR ne sont pas déclarés dans le manifeste (`allowAllRequests` n'a aucun effet ici) : c'est du code mort.
  - Le code utilise des chaînes `.then()` au lieu d'`async`/`await`, et `return true` même sans réponse.
  - Il manque les icônes, le popup, la page d'options, `_locales` (pour le français), `minimum_chrome_version` et une licence.
- **m2 — Web.** Il y a 11 appels `alert()`/`confirm()` ; la progression est affichée dans une Snackbar sans `aria-live`.
- **m3 — Web.** Le thème n'est pas persistant, ignore `prefers-color-scheme` et reste partiel : la navbar est toujours sombre.
- **m4 — Web.** Le fil d'Ariane est fait de boutons « > » sans sémantique de navigation.
- **m5 — Web.** Détection par user-agent : regex mobile géante avec `substr` déprécié (`Home.js:14`) et `isChrome` (`ExtensionDialog.js:8`).
- **m6 — Web.** Dans la recherche, `Enter` est traité sans garde IME (`SearchBar.js:109`, relevé par `legacy-scan`).
- **m7 — Web.**
  - Les hauteurs et largeurs sont figées (`87vh`, colonnes en pixels).
  - La navbar est repliée sans bouton de dépliage : les liens sont inaccessibles sur petit écran.
  - Les boutons « Download » et « Delete » de chaque ligne sont identiques pour les lecteurs d'écran.
- **m8 — Web.** Des dépendances sont remplaçables par la plateforme :
  - `js-sha256` → `crypto.subtle.digest`
  - `pako` → `CompressionStream`
  - `react-helmet` → `<title>` natif de React 19
  - `url-join` et `react-native-mime-types` (un paquet React Native)
- **m9 — Web.** Bugs ponctuels :
  - `in` utilisé sur un `Set` (`SearchBar.js:74`) et prop `files` masquée.
  - `window.open(...).focus()` peut s'appliquer à `null`.
  - Des messages d'erreur de `navigator.share` sont comparés comme des chaînes.
  - La progression affiche `NaN %` pour les fichiers vides.
  - `attachments[0]` n'est pas vérifié.
- **m10 — Web.** Aucun français :
  - `lang="en"` et un `manifest.json` « Create React App Sample ».
  - Les tailles et les dates ne sont pas localisées : il faut passer par `Intl.NumberFormat('fr-FR', { style: 'unit' })` et `Intl.DateTimeFormat('fr-FR')`.
- **m11 — Reliquats du SaaS.** Page marketing, liens vers le dépôt amont, lien Chrome Web Store, `robots.txt` ouvert, `404.html` (GitHub Pages), `gh-pages`, `fly.toml`.
- **m12 — Serveur.**
  - Les données sont journalisées brutes (`console.log`).
  - Pas d'arrêt propre (SIGTERM) ni de healthcheck.
  - Les horodatages sont fournis par le client.
- **m13 — Licences.**
  - `web` est sous AGPL-3.0 : il faut conserver la licence et l'attribution.
  - `extension` et `server` n'ont aucune licence, donc tous droits réservés par défaut.
  - D'où la recommandation d'un **dépôt privé** et d'un usage personnel.

---

## 4. Frontières d'intégration

| Frontière | Problèmes | Cible |
|---|---|---|
| web ↔ server | URL en dur, CORS `*`, pas d'auth, `userId` dans l'URL, contrat implicite, erreurs brutes | Même origine (le serveur sert le SPA), API `/api` typée et partagée, cookie de session |
| web ↔ Discord API | Ancien domaine non versionné, morceaux trop gros, retries absents, envoi séquentiel | `discord.com/api/v10`, morceaux adaptatifs, retries avec backoff, seaux `X-RateLimit-Bucket` |
| web ↔ extension | ID en dur, `lastError` ignoré, base64 via messagerie | À éviter si possible (voir la ligne suivante) |
| web ↔ CDN Discord | Passe par l'extension ou allOrigins | **Sondage :** le CDN répond au preflight CORS avec l'origine reflétée (`Range` autorisé, `Content-Range` exposé) et les fichiers publics sont servis avec `Access-Control-Allow-Origin: *`. Si c'est aussi vrai pour les pièces jointes signées (test à faire avec ton webhook), le téléchargement direct en streaming suffit. L'extension devient alors facultative ; sinon, elle ajoute l'en-tête CORS via `declarativeNetRequest`, et le proxy serveur sert de dernier recours. |

---

## 5. Recommandations modern-web-guidance appliquées

Le `legacy-scan` (38 guides, 52 règles déterministes, soit environ 20 % du corpus) a relevé un seul point dans `web` (m6) et aucun dans `extension`. Les recherches ciblées ont retenu les guides suivants (règles reformulées) :

| Guide | Règle retenue | Constats |
|---|---|---|
| `security` | Pas de `Access-Control-Allow-Origin: *` : n'autoriser que des origines précises ; CSP par empreintes pour un SPA statique, avec `object-src 'none'`, `base-uri 'none'` et `frame-ancestors 'none'`, plus `nosniff` et `Referrer-Policy` | C1, M14 |
| `secure-external-subresources` | Toute ressource externe doit être épinglée à une version immuable et protégée par SRI, sinon supprimée | C6, M13 |
| `privacy` | Pas de jeton sensible dans `localStorage` ; détection de fonctionnalités plutôt que du user-agent ; un tiers n'est pas sûr parce qu'il est populaire ; limitation de débit sur les endpoints sensibles | C1, C2, C6, M13, m5 |
| `dialog` | `<dialog>` natif avec `showModal()` à la place de `alert`/`confirm` et des modales MUI | m2 |
| `dark-mode` | `<meta name="color-scheme" content="light dark">`, `color-scheme` sur `:root`, jetons `light-dark()` | m3 |
| `breadcrumbs` | `<nav aria-label>` contenant un `<ol>`, `aria-current="page"`, séparateurs générés en CSS | m4 |
| `form-factor-adaptation` | `min-block-size` plutôt qu'une hauteur fixe ; cibles de 24 px (44 px au toucher) ; libellés sur les boutons à icône | m7 |
| `ime-safe-enter-submit` | Ignorer `Enter` si `event.isComposing` ou si `keyCode === 229` | m6 |
| À appliquer en Phase 3 | `persistent-toast-notifications`, `progress`, `sortable-table`, `responsive-table`, `copy-button`, `single-line-overflow`, `performance` | m2, m7, M13 |

Règles du skill chrome-extensions appliquées à l'audit :

- `async`/`await` et gestion d'erreur sur toutes les opérations asynchrones ;
- `host_permissions` limitées aux domaines nécessaires ;
- ID stable via la clé `key` ;
- `return true` uniquement en cas de réponse asynchrone.

---

## 6. Phase 2 — Monorepo ou trois dépôts ?

**Recommandation : un monorepo unique et privé.** Aucune contrainte technique ne s'y oppose.

| Point de friction | Analyse |
|---|---|
| Gestionnaires de paquets | npm partout, donc **npm workspaces** avec un seul lockfile. Aucun conflit. |
| Toolchains | Vite (web), Node 24 avec TypeScript natif (server), aucune (extension). Chaque projet garde ses scripts ; des scripts racine `build`, `lint` et `typecheck` les appellent. |
| Empaquetage de l'extension | `apps/extension/` se charge tel quel en mode non empaqueté. Un script `zip` produit l'archive. Les dépendances de dev étant remontées à la racine, le dossier reste propre. |
| Déploiement | **Une seule image Docker** : le serveur sert le SPA buildé. On obtient la même origine (plus de CORS, cookie `HttpOnly`, CSP servie par le serveur). `docker-compose.yml` avec un volume pour SQLite, et le contexte de build à la racine. |
| Contrat API | Un `packages/shared` contient les types du contrat et les constantes (hôtes Discord autorisés, tailles). C'est ce qui supprime la dérive à l'origine de plusieurs bugs de frontière. |
| Versions, CI, licences | Une seule version et un seul pipeline. Le mélange AGPL et « sans licence » ne pose pas de problème dans un dépôt privé à usage personnel. |
| Historique | L'historique amont est conservé via `git subtree add --prefix=apps/<x>`, ce qui préserve provenance et attribution AGPL. Nos commits viennent ensuite par-dessus. |

Structure proposée :

```
disbox/
├─ apps/
│  ├─ web/          # React 19 + Vite + TypeScript, UI 100 % française
│  ├─ server/       # Node 24 + Express 5 + SQLite, sert aussi le SPA
│  └─ extension/    # MV3, JS + checkJs, _locales/fr, aucun build
├─ packages/shared/ # contrat API typé, constantes
├─ docker-compose.yml · Dockerfile · .env.example
├─ package.json (workspaces) · package-lock.json
├─ README.md (FR) · LICENSE (AGPL-3.0) · docs/AUDIT.md
```

Trois dépôts séparés ne se justifieraient qu'avec des cycles de publication indépendants, comme une publication au Chrome Web Store avec sa propre CI, ou des équipes distinctes. Ce n'est pas le cas ici.

---

## 7. Choix proposés par défaut pour la Phase 3 (à valider)

1. **Dépôt :** monorepo privé `disbox` sur ton compte GitHub, avec l'historique amont conservé.
2. **Architecture :**
   - Les appels Discord restent faits par le navigateur, ce qui garde la compatibilité avec ta base et tes hashes existants.
   - Le serveur gère les métadonnées et l'authentification mono-utilisateur, et sert l'interface.
   - Il fournit aussi un proxy de téléchargement en flux limité au CDN Discord, qui remplace allOrigins.
3. **Téléchargement :**
   - Direct depuis le CDN si les pièces jointes signées acceptent CORS. Sinon, extension DNR ou proxy serveur.
   - Écriture en flux sur le disque, avec vérification de la taille de chaque morceau.
4. **Upload :**
   - Morceaux configurables, réduits automatiquement sur 413.
   - Retries avec backoff, API v10.
   - Opérations ordonnées pour ne jamais perdre de métadonnées.
5. **Interface :**
   - React 19, Vite et TypeScript.
   - MUI et Bootstrap retirés au profit d'éléments natifs (`dialog`, `popover`, `table`, `progress`) et de CSS moderne avec thème système clair/sombre.
   - Interface entièrement en français, CSP stricte.
6. **Extension :**
   - Réécrite en MV3 minimale et en français, avec une origine configurable, des accès restreints aux hôtes CDN et un ID stable.
   - Retirée si le CDN suffit.
7. **Serveur :**
   - TypeScript, Express 5, SQLite intégré à Node.
   - Migrations compatibles avec ta base existante.
   - `.env.example`, Docker et `docker-compose.yml`. Docker Desktop devra être démarré pour la vérification.
8. **Partage :** retiré par défaut, car les liens expirent, ou conservé en « lien temporaire (~24 h) » clairement signalé.
9. **Optionnel :** import de tes métadonnées depuis l'instance publique si tu l'utilisais, et chiffrement côté client (AES-GCM). Les deux sont désactivés par défaut.

---

## 8. Suivi des corrections (Phase 3)

Choix du § 7 validés, sauf le chiffrement côté client (point 9), non implémenté. Le partage a été retiré.
Chaque constat est corrigé dans le monorepo ; les chemins indiqués sont les principaux fichiers concernés.

### Critiques

| Réf. | Correctif | Fichiers |
|---|---|---|
| C1 | Mot de passe unique (`DISBOX_PASSWORD`), comparé en temps constant, avec 5 essais par 5 minutes et par IP. Session dans un cookie signé `HttpOnly` et `SameSite=Strict`. Interface servie par le serveur : même origine, plus de CORS. Fetch Metadata, JSON obligatoire et validation stricte des entrées. SQLite intégré à Node : `sqlite3` est retiré. | `apps/server/src/auth.ts`, `security.ts`, `validate.ts` |
| C2 | Repli allOrigins supprimé. Le téléchargement passe en flux par ton serveur, limité au CDN Discord, ou se fait directement depuis le CDN. | `apps/server/src/download.ts`, `apps/web/src/transfers/download.ts` |
| C3 | Plus aucune adresse du SaaS : API relative `/api`, configuration par `.env`. Seul l'outil d'import facultatif contacte `disbox-server.fly.dev`, et uniquement à ta demande. | `apps/web/src/api.ts`, `.env.example`, `apps/server/src/cli/import-upstream.ts` |
| C4 | Morceaux de 8 Mio par défaut, réglables de 1 à 100 Mio (`DISBOX_CHUNK_SIZE_MIB`). Sur un refus 413, la taille est divisée par deux et retenue pour le disque. | `apps/web/src/transfers/upload.ts`, `apps/server/src/drives-repo.ts` |
| C5 | Pour chaque morceau : statut HTTP contrôlé, taille et SHA-256 vérifiées, 5 tentatives avec reprise à l'octet près (`Range`), URL signée renouvelée sur 403, 404 ou 410. En cas d'échec, le flux est interrompu : un fichier tronqué n'est jamais présenté comme complet. Depuis la 3.1, chaque morceau est vérifié avant d'être livré (§ 11). | `apps/server/src/download.ts`, `apps/server/test/download.test.ts` |
| C6 | Aucun script tiers. CSP stricte par empreintes et Trusted Types. L'URL du webhook reste sur le serveur : elle n'est remise qu'à une session authentifiée et n'est gardée qu'en mémoire. | `apps/server/src/security.ts`, `apps/web/index.html` |

### Majeurs

| Réf. | Correctif | Fichiers |
|---|---|---|
| M1 | Les erreurs SQL et asynchrones remontent au gestionnaire d'erreurs d'Express 5 : réponse JSON en français, plus de crash. | `apps/server/src/app.ts`, `errors.ts` |
| M2 | `HOST` et `PORT` ont des valeurs par défaut (`127.0.0.1:8080`) ; l'adresse réelle est affichée au démarrage. | `apps/server/src/config.ts`, `index.ts` |
| M3 | Colonnes modifiables en liste blanche, requêtes préparées. L'identifiant, le disque et les dates sont fixés par le serveur. Les erreurs SQL ne sont jamais renvoyées au client. | `apps/server/src/files-repo.ts` |
| M4 | Le serveur ne dépend plus que d'Express 5 ; `npm audit` ne signale aucune vulnérabilité. Dockerfile Node 24 multi-étapes avec `npm ci`, utilisateur non root et healthcheck. `.gitignore` et `.env.example` ajoutés. | `Dockerfile`, `docker-compose.yml`, `.gitignore` |
| M5 | Schéma v2 : clé étrangère en cascade, unicité `(disque, dossier, nom)`, statut et empreinte de la source. La migration répare orphelins, cycles et doublons. La liste n'envoie plus les morceaux. | `apps/server/src/db.ts`, `apps/server/test/migration.test.ts` |
| M6 | **Envoi :** entrée marquée « en cours » et progression enregistrée après chaque morceau. La reprise vérifie l'empreinte du fichier ; une ligne vide est retirée si rien n'est parti. **Suppression :** Discord d'abord, métadonnées ensuite, enfants avant parents. | `apps/web/src/transfers/upload.ts`, `remove.ts` |
| M7 | Client Discord v10 : seaux `X-RateLimit-Bucket`, limite globale, `retry_after` en secondes. Reprises sur 5xx et erreur réseau avec backoff et gigue, délais d'expiration, annulation. | `packages/shared/src/discord.ts`, `packages/shared/test/discord.test.ts` |
| M8 | L'identifiant du disque est calculé sur l'URL canonique. Les fichiers rangés sous l'ancien hash `discordapp.com` sont rattachés à l'ajout du disque. | `packages/shared/src/webhook.ts`, `apps/server/src/drives-repo.ts` |
| M9 | File de transferts sans verrou global ; erreurs en français dans le panneau de notifications. Écran d'erreur avec « Réessayer », webhook vérifié auprès de Discord à la saisie, `ErrorBoundary`. | `apps/web/src/transfers/store.ts`, `App.tsx`, `pages/SetupPage.tsx` |
| M10 | Partage retiré (ses liens expiraient au bout de 24 h), et signalé dans le README. | `README.md` |
| M11 | Arborescence par `parent_id` : plus aucun chemin manipulé comme du texte. La racine est une destination valide. Déplacer un dossier dans son propre sous-arbre est refusé par le serveur et n'est pas proposé. | `apps/server/src/files-repo.ts`, `apps/web/src/lib/tree.ts` |
| M12 | Vite 8, React 19, TypeScript 6 strict, ESLint 10 avec règles typées et React Compiler, 95 tests `node:test`, un seul lockfile. | `package.json`, `eslint.config.js` |
| M13 | 88,7 kB de JS et 5,3 kB de CSS gzip, contre 324 et 25 kB. Police système, aucune bibliothèque d'interface ni d'icônes (sprite SVG). | `apps/web/src/styles.css`, `components/Icon.tsx` |
| M14 | CSP par empreintes, Trusted Types, `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: no-referrer`, COOP et CORP, Permissions-Policy. Le script de routage GitHub Pages est supprimé. | `apps/server/src/security.ts` |
| M15 | Flux de bout en bout, le morceau suivant étant résolu à l'avance. Plus de base64 ni de fichier entier en mémoire ; reprise `Range` ; flux interrompu sur erreur. | `apps/server/src/download.ts`, `apps/web/src/transfers/download.ts` |
| M16 | L'extension ne fait plus aucune requête. Elle ajoute seulement l'en-tête CORS (DNR) sur les deux hôtes du CDN, pour les origines que tu autorises. `externally_connectable` est supprimé. | `apps/extension/src/rules.js`, `manifest.json` |
| M17 | L'interface fonctionne sans extension, et plus aucun ID n'est codé en dur. L'origine se règle dans les options ; l'autorisation est demandée à l'exécution. | `apps/extension/src/options.js` |

### Mineurs

| Réf. | Correctif |
|---|---|
| m1 | Règles DNR mortes retirées, `async`/`await`. Ajout des icônes 16 à 128 px, du popup, de la page d'options, de `_locales/fr` et de `minimum_chrome_version`. |
| m2 | `alert` et `confirm` remplacés par `<dialog>`. La progression s'affiche dans un panneau `popover`, annoncé par `ariaNotify` ou par une zone live. |
| m3 | Thème système, clair ou sombre, mémorisé et appliqué avant le premier rendu (`light-dark()`, `color-scheme`). Il est synchronisé entre les onglets. |
| m4 | Fil d'Ariane en `nav` + `ol`, avec `aria-current="page"`. |
| m5 | Plus de détection par user-agent : détection de fonctionnalités. |
| m6 | Plus de gestionnaire de touche Entrée : la recherche filtre à la saisie et les formulaires utilisent la soumission native. |
| m7 | Hauteurs relatives. Sous 40rem, le tableau s'empile (requête de conteneur) et la barre d'outils devient compacte. Les boutons de ligne sont nommés avec le fichier ; cibles de 24 px, ou 44 px au toucher. |
| m8 | Remplacés par `crypto.subtle`, `Intl` et le `<title>` de React 19. `pako`, `url-join`, `react-native-mime-types` et `react-helmet` sont retirés. |
| m9 | Disparus avec la réécriture : `attachments[0]` est vérifié et le pourcentage des fichiers vides n'affiche plus `NaN`. |
| m10 | `lang="fr"`, manifeste en français, tailles et dates via `Intl` en `fr-FR`. Les messages du serveur et de l'extension sont en français. |
| m11 | Page marketing, liens amont et Chrome Web Store, `404.html`, `gh-pages` et `fly.toml` retirés. `robots.txt` est fermé, avec `noindex`. |
| m12 | Journal à niveaux qui masque les jetons de webhook, arrêt propre (SIGINT/SIGTERM), `/api/health`, horodatages fixés par le serveur. |
| m13 | `LICENSE` AGPL à la racine et `NOTICE.md`. Publication en fork public de DisboxApp/web : seul l'historique de l'interface web (AGPL) est conservé ; aucun code d'origine sans licence (serveur, extension) n'y figure. |

### Guides modern-web-guidance appliqués

`security`, `secure-external-subresources`, `privacy`, `dialog`, `dark-mode`, `dark-mode-toggle`, `breadcrumbs`,
`form-factor-adaptation`, `ime-safe-enter-submit`, `sortable-table`, `responsive-table`, `single-line-overflow`, `icons`,
`progress`, `spinner`, `persistent-toast-notifications`, `autofill-sign-in-form`, `forms`, `accessible-error-announcement`
et `js`. `copy-button` n'a plus d'objet, le partage étant retiré.

### Vérifications

- **`npm run check` :**
  - ESLint sans aucun problème ;
  - vérification TypeScript des 4 projets ;
  - 95 tests (35 partagé, 38 serveur, 22 interface) ;
  - build de l'interface.
- **Navigateur, sur un serveur de test avec un webhook factice :**
  - parcours : connexion, ajout de disque, navigation, création, renommage, tri, recherche, suppression et échec d'envoi ;
  - affichage : thèmes clair et sombre, affichage mobile ;
  - aucune violation CSP ni Trusted Types.
- **Docker :**
  - l'image se construit : `npm ci` réussit, donc le lockfile est cohérent, et elle pèse 250 Mo ;
  - elle a été démarrée avec `docker compose` et le durcissement prévu : healthcheck `healthy`, en-têtes de sécurité présents, API refusée sans session, connexion réussie ;
  - le processus tourne sous l'utilisateur `node`, le système de fichiers est en lecture seule et les données vont dans le volume.

### Reste à vérifier

- **Test de bout en bout avec un vrai webhook :** envoi, téléchargement et reprise. Il couvre aussi le CORS des pièces jointes signées ; en mode automatique, Disbox repasse par le serveur si la lecture directe échoue.
- **Import depuis l'instance publique** (`import:upstream`) : il n'a pas été testé contre `disbox-server.fly.dev`.

---

## 9. Relecture du 3 décembre 2026

Relecture complète du monorepo (serveur, interface, extension, paquet partagé, Docker). Chaque problème suspecté a d'abord été reproduit ; chaque correctif est couvert par un test qui échoue sur l'ancien code.

| Gravité | Constat | Correctif | Fichiers |
|---|---|---|---|
| Majeur | **Fichiers de plus de 32 Gio impossibles à envoyer.** Après chaque morceau, l'interface enregistre la liste complète (~130 octets par morceau). Au-delà de ~4 100 morceaux de 8 Mio, le corps dépassait la limite de 512 Kio : l'envoi échouait en 413 après des heures de transfert, et sa reprise aussi. | Limite portée à 16 Mio une fois la session ouverte (environ 130 000 morceaux, soit 1 Tio à 8 Mio). Avant connexion, seul le corps de `POST /api/session` est lu, limité à 16 Kio. | `apps/server/src/app.ts` |
| Majeur | **Secret de session vide accepté.** Un fichier `session-secret` vide ou tronqué (écriture interrompue, disque plein) donnait une clé HMAC de 0 octet : n'importe qui pouvait forger un cookie de session valide. | Le secret est régénéré s'il fait moins de 32 octets, avec un avertissement au démarrage. | `apps/server/src/config.ts` |
| Mineur | **Erreurs 500 sur des requêtes invalides.** Fichier statique absent (onglet resté sur une ancienne version de l'interface), adresse ou cookie de session mal encodés, JSON dans un jeu de caractères non géré : « Erreur interne du serveur » et une erreur dans le journal. Avec un cookie mal encodé, l'interface restait bloquée sur « Serveur injoignable ». | Les erreurs 4xx d'Express gardent leur statut (400, 404, 415…) sans remplir le journal ; un cookie illisible est ignoré. | `apps/server/src/app.ts`, `auth.ts` |
| Mineur | **Déconnexion sans arrêt des transferts.** La confirmation annonce que les transferts seront interrompus, mais ils continuaient : un téléchargement direct allait jusqu'au bout sans session, puis chaque envoi en attente échouait avec « Session expirée ». | La déconnexion vide la file et annule les transferts en cours. | `apps/web/src/transfers/store.ts`, `App.tsx` |
| Mineur | **Téléchargement direct sans reprise en cours de lecture.** Seul l'échec de `fetch` était retenté : une coupure pendant la lecture d'un morceau faisait échouer tout le téléchargement, avec un message en anglais (« network error »). | Le morceau est relu (3 tentatives), puis un message en français s'affiche ; les réponses d'erreur du CDN sont libérées. | `apps/web/src/transfers/download.ts` |

**Vérifications :**

- `npm run check` sans erreur : ESLint, TypeScript, 105 tests (35 partagé, 46 serveur, 24 interface) et build ;
- sondes HTTP avant et après correction (statuts, journal, tailles de liste de morceaux) ;
- navigateur : connexion, création de dossier et déconnexion, sans erreur dans la console ni dans le journal du serveur.

**Non corrigé, à savoir :** la liste complète des morceaux est renvoyée après chaque morceau envoyé, donc le volume de métadonnées croît avec le carré du nombre de morceaux (environ 10 Go échangés avec le serveur pour un fichier de 100 Gio). Un enregistrement incrémental demanderait de changer le contrat d'API ; il ne serait utile que pour de très gros fichiers.

---

## 10. Version 3 (décembre 2026)

### Chiffrement au repos : choix et justification

| Élément | Choix | Pourquoi |
|---|---|---|
| Données (valeurs en base, contenu des fichiers, sauvegardes) | AES-256-GCM, nonce aléatoire de 96 bits | Chiffrement authentifié standard, natif (`node:crypto`, WebCrypto). AES-256 garde une marge confortable face à Grover (sécurité réduite de moitié, 128 bits). |
| Clé de données | 32 octets aléatoires ; sous-clés HKDF-SHA-256 distinctes (`disbox/v3/field`, `…/name-hmac`, `…/file-key`) | Une clé par usage : une fuite ou une erreur sur un usage n'entraîne pas les autres. |
| Protection de la clé de données | KEM hybride **X25519 + ML-KEM-768**, secrets combinés comme X-Wing (draft-connolly-cfrg-xwing-kem-11, § 5.3) : `SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ "\.//^\")` | Sûr tant que l'un des deux tient (X25519 face aux attaques actuelles, ML-KEM-768 face à un futur ordinateur quantique) ; c'est la recommandation des agences (ANSSI, BSI) pour la transition. L'étiquette est **à la fin** depuis la révision 04 du draft (la spécification interne la plaçait au début : on suit le draft). Les deux paires sont générées séparément par OpenSSL (pas de graine X-Wing commune), d'où l'identifiant propre `X25519MLKEM768`. |
| Clé de chiffrement de clés | Argon2id (64 Mio, 3 passes, parallélisme 1, sel de 16 octets), paramètres rangés avec le trousseau | Résiste à la force brute d'une phrase de passe ; ~80 ms une fois au démarrage. |
| Enveloppe des champs | `dbx3.<id de clé>.<base64url(nonce ‖ chiffré ‖ tag)>`, donnée associée `disbox/v3/<table>/<colonne>/<id>` | Une valeur copiée sur une autre ligne ou colonne est rejetée. Une valeur sans préfixe n'a pas été écrite par Disbox : elle est signalée, jamais lue (3.1, § 11). |
| Unicité des noms | HMAC-SHA-256 du nom normalisé, index unique sur l'empreinte | Garde la règle « pas deux noms identiques dans un dossier » sans révéler le nom. |
| Morceaux chiffrés (DBX1) | `'DBX1' ‖ version ‖ nonce ‖ chiffré ‖ tag`, donnée associée `disbox/v3/chunk/<fichier>/<position>/<taille>` | Empêche de réordonner, déplacer ou substituer des morceaux ; nonce toujours aléatoire (un même index peut porter un autre contenu après un changement de palier). |
| Sauvegardes (DBXB) | zstd, segments de 1 Mio AES-256-GCM (nonce = préfixe ‖ compteur, donnée associée = SHA-256(en-tête) ‖ « dernier ») vers la clé publique du trousseau | Troncature, permutation et altération détectées ; restauration avec la seule clé maîtresse (le trousseau est dans l'en-tête). Depuis la 3.1, format 2 : la clé dépend aussi d'un secret scellé dans le trousseau, qui prouve l'origine de la sauvegarde (§ 11). |
| Agilité | Identifiant de KEM et de clé dans chaque valeur et dans le trousseau | Ajouter `X25519MLKEM1024` (CNSA 2.0) ou une nouvelle clé active sans rechiffrer l'existant. Pour tout rechiffrer avec une clé neuve : rotation complète (3.1, § 11). |

**Menace couverte** : copie volée de la base, du volume Docker sans la clé, ou d'une sauvegarde sur Discord ;
Discord lui-même pour le contenu des fichiers chiffrés. **Non couverte** : une session ouverte dans le
navigateur (elle reçoit l'URL du webhook pour envoyer directement), un serveur compromis en fonctionnement (la
clé de données est en mémoire), la clé générée dans le dossier de données (repli B2, signalé à chaque démarrage).
**Restent visibles** : tailles, structure des dossiers, dates, états, tailles des morceaux sur Discord.

**Clé maîtresse** : `DISBOX_MASTER_KEY`, puis `DISBOX_MASTER_KEY_FILE`, puis `<données>/master-key`. Une clé n'est
générée que si aucune source n'existe **et** qu'aucun trousseau n'existe : une base chiffrée sans clé refuse de
démarrer, et une mauvaise clé est refusée avant toute écriture (copie de sécurité comprise).

### Migrations

Liste ordonnée d'étapes (2 : base d'origine → v2 ; 3 : chiffrement au repos ; 4 : paliers, chiffrement du
contenu, sauvegardes ; 5 : corbeille ; 6 : sauvegardes et réglages ; 7 : intégrité ; 8 : passkeys). Avant
toute migration d'une base existante : copie `VACUUM INTO` dans `<données>/backups/` (échec = arrêt, base
intacte). Toutes les étapes s'exécutent dans **une seule transaction**, vérifiée avant `COMMIT` (chaque valeur
chiffrée est relue et comparée, nombres de lignes, `foreign_key_check`, `integrity_check`) ; au moindre
échec, `ROLLBACK`. Testé avec des fixtures générées depuis le code de la v2 (base d'origine et base v2 avec
cas tordus), panne injectée au milieu, copie impossible, mauvaise clé, clé absente.

### Guides modern-web-guidance appliqués (v3)

`break-up-long-tasks`, `progress`, `dialog`, `light-dismiss-a-dialog`, `single-line-overflow`,
`persistent-toast-notifications` (action « Annuler », annoncée), `responsive-table`, `skeleton` (consulté : la
visionneuse garde le `spinner`, la mise en page n'étant pas connue d'avance), `lazy-load-video-and-audio`
(`preload="metadata"`), `calculate-event-differentials` (consulté : `Intl.RelativeTimeFormat` retenu, Temporal
n'étant pas disponible dans Safari), `validate-input-after-interaction`, `passkeys`, `passkey-registration`,
`passkey-authentication`, `passkey-management` (API WebAuthn natives, `parse…FromJSON` / `toJSON` avec repli
base64url maison, API Signal, médiation `conditional`).

**Verrou** : le guide `client-side-encryption` est verrouillé (fonction « volatile » `tmp-webcrypto-modern-algos`,
présente dans un seul moteur). Il n'a pas été déverrouillé : le navigateur n'utilise que AES-GCM et SHA-256 de
WebCrypto standard, et toute la cryptographie post-quantique est faite par le serveur (Node.js / OpenSSL 3.5).

### Dépendance ajoutée

`@simplewebauthn/server` (MIT), seule dépendance nouvelle : vérification des attestations et assertions WebAuthn
(CBOR, COSE, ASN.1). La réécrire serait risqué ; c'est la bibliothèque recommandée par le guide `passkeys`.
Tout le reste est natif : `node:crypto` (ML-KEM, X25519, Argon2id, AES-GCM, SHA3), `node:zlib` (zstd, CRC32),
`node:sqlite` (y compris `backup()`), WebCrypto.

### Vérifications

- `npm run check` vert à la fin de chaque phase (ESLint, TypeScript, `node:test`, build) ;
- faux Discord en mémoire pour tous les tests réseau (refus 413, coupures, 429 globaux concurrents, CDN avec
  `Range`, messages supprimés, renommage du webhook) ; ZIP lu par un lecteur minimal du répertoire central, vrai
  ZIP64 au-delà de 4 Gio, extraction par le `tar` de Windows ;
- navigateur intégré (Chromium), thèmes clair et sombre : paramètres, corbeille, intégrité, aperçu (dont un PDF
  servi avec la CSP en bac à sable), restauration, clés d'accès (jusqu'au refus du mot de passe).

### Non testé ici

- construction et démarrage réels de l'image Docker (Docker absent de la machine de développement) ;
- envois réels vers Discord (paliers 50/100 Mio, refus réel) : aucun webhook de test fourni ;
- cérémonie WebAuthn réelle (création et connexion avec une vraie clé d'accès) ;
- mode « Recréer les dossiers » dans un vrai Chrome (sélecteur de dossier natif).

---

## 11. Version 3.1 : durcissements (décembre 2026)

Passe de défense en profondeur sur toute l'application, sans nouvelle dépendance. Chaque mesure est couverte par des
tests du comportement voulu (`apps/server/test`, `packages/shared/test`, `apps/web/test`).

### Ce qui change

| Domaine | Mesures | Fichiers principaux |
|---|---|---|
| **Sessions** | Rangées dans la base : jeton aléatoire de 256 bits dont seule l'empreinte est gardée, ligne scellée par une sous-clé de la clé de données. Liste des appareils connectés, fermeture un par un ou tous ensemble, limite d'inactivité, fermeture générale quand le mot de passe change. Aucun secret de session sur le disque. À la déconnexion, le navigateur oublie les cookies et le cache de Disbox. | `sessions.ts`, `auth.ts`, `SessionSettings.tsx` |
| **Connexion** | Essais comptés par appareil déjà connu ou par réseau (IPv4, `/64` IPv6), réponses ralenties quand les échecs se multiplient. Demandes de clé d'accès limitées, liées au navigateur qui les fait. Vérification de l'utilisateur exigée ; mot de passe redemandé pour supprimer une clé. Journal des connexions et des actions sensibles. | `login-guard.ts`, `client-address.ts`, `passkeys.ts` |
| **Adresse publique et proxy** | Cookies `__Host-` et HSTS dès que l'adresse publique est en HTTPS ; un proxy non déclaré est signalé au journal et dans Paramètres ; origine des écritures contrôlée, en plus de Fetch Metadata. `/api/health` ne dit que « ok ». | `site.ts`, `security.ts` |
| **Base authentifiée** | Trousseau, valeurs chiffrées, clés d'accès et sessions portent une preuve que seule la clé maîtresse permet de produire ; un webhook n'est utilisé que s'il est celui de son disque. Une valeur non chiffrée est signalée, jamais lue (`db:repair` pour l'examiner). Une ligne illisible n'empêche pas d'utiliser le reste. Après une migration, le fichier est réécrit : il ne contient plus que les données actuelles (`VACUUM`, `secure_delete`). | `crypto/keyring.ts`, `crypto/envelope.ts`, `db.ts`, `repair-command.ts` |
| **Sauvegardes et restauration** | Format DBXB 2, dont l'origine est vérifiable. Restauration en deux temps : résumé, puis confirmation ; tout est préparé et contrôlé dans un fichier à part, au schéma comparé à celui de Disbox. En-tête, tailles et paramètres bornés. Chaque sauvegarde est relue avant l'envoi ; conservation par période ; après une restauration, aucune suppression sur Discord sans accord. | `crypto/backup-format.ts`, `restore.ts`, `backup.ts`, `SetupPage.tsx` |
| **Fichiers** | Chaque morceau dont l'empreinte est connue est vérifié **avant** d'être livré, chiffré ou non, y compris pour une plage. Une taille inconnue n'est plus annoncée ; un écart interrompt la réponse. La vérification approfondie présente à part ce qui ne peut pas être vérifié. Requêtes vers le CDN limitées aux hôtes prévus, redirections comprises ; identifiants de messages contrôlés dans le client Discord. | `download.ts`, `integrity.ts`, `cdn.ts`, `packages/shared/src/discord.ts` |
| **Pannes de stockage** | Tâches de fond, démarrage et connexion tolérants à un disque plein ; l'échec d'une sauvegarde s'affiche même si la base refuse l'écriture. Une base abîmée est refusée avec la marche à suivre, et mise de côté par une restauration. Copies incomplètes ou temporaires effacées. | `storage-errors.ts`, `transaction.ts`, `restore-command.ts` |
| **Noms** | Marques d'écriture bidirectionnelle refusées dans un nouveau nom et rendues visibles ; noms isolés du texte voisin (`<bdi>`). | `packages/shared/src/names.ts`, `FileName.tsx` |
| **Clés** | Rotation complète (`key:rotate --full`) : clé de données neuve, tout est rechiffré dans une seule transaction vérifiée. | `full-rotation.ts`, `crypto/key-admin.ts` |
| **Système et dépôt** | Secrets par fichier ou entrée standard, `umask 077`, dossier de données en 0700. Image de base fixée par empreinte, sans script d'installation, mémoire et processus limités. Vérifications automatiques et Dependabot. | `secret-input.ts`, `config.ts`, `Dockerfile`, `.github/` |

### Choix techniques

- **Trousseau** : l'empreinte de tous les champs d'une ligne est scellée **avec** ses clés privées, sous la clé dérivée de
  la clé maîtresse. Pas de colonne en plus ; la preuve suit la ligne au changement de clé et dans les sauvegardes.
- **Sauvegardes (DBXB 2)** : clé de la charge utile = HKDF-SHA-256(secret hybride ‖ secret d'origine). Ce second secret,
  propre au trousseau, est scellé avec ses clés privées : une sauvegarde lisible vient donc d'une installation qui a la clé
  maîtresse. Le format 1 (3.0) n'est accepté qu'en ligne de commande, sur demande explicite.
- **Sceaux** : sessions, appareils connus et empreinte du mot de passe utilisent des sous-clés HKDF distinctes de la clé de
  données. Aucun secret nouveau n'est écrit sur le disque.
- **Mémoire** : un seul morceau est gardé en mémoire par téléchargement, 100 Mio au plus (le double pendant son
  déchiffrement). La limite du conteneur en tient compte.
- **Identifiant de clé** : une valeur porte celui de sa clé, et une rotation complète n'en réutilise jamais un ancien.

### Migration 8 → 9

Une seule étape : preuve et secret d'origine ajoutés au trousseau, table `sessions`, clés publiques des clés d'accès
scellées. Même cadre que les précédentes : copie de sécurité (chiffrée comme la base), transaction unique, relecture avant
validation ; puis réécriture du fichier, retentée au démarrage suivant si elle échoue. Une base mise à jour n'est plus lisible
par la 3.0 : la copie d'avant migration sert à revenir en arrière.

### Guides modern-web-guidance appliqués (v3.1)

`security` (Fetch Metadata, cookies `__Host-`, HSTS, `Clear-Site-Data`), `accessibility` (focus rendu après chaque
changement d'écran, noms accessibles, messages annoncés), `accessible-error-announcement` (erreur d'un champ annoncée depuis
son dialogue, ou lue quand le focus y revient), `passkeys`, `passkey-authentication` (suggestion réarmée après chaque essai),
`passkey-management`, `search-hidden-content` (`<details>` pour les listes secondaires).

**Écarts assumés** :

- `Clear-Site-Data` avec `"cache"` seulement. Sans `"storage"`, les préférences du navigateur (thème, réglages de
  téléchargement) restent. `"cookies"` viderait ceux de tout le domaine enregistré, autres services et sous-domaines
  compris : Disbox efface les siens par leur nom, et la session est de toute façon fermée côté serveur ;
- vérification de l'utilisateur **exigée** (`required`) là où le guide propose `preferred` : la clé remplace le mot de
  passe. Une clé sans code ni biométrie ne convient donc pas.

**Verrou** : le guide `restrict-outbound-connections` est verrouillé (fonction « volatile », un seul moteur). Il n'a pas été
déverrouillé ; `connect-src` borne déjà les connexions de l'interface à Disbox, à l'API de Discord et à son CDN.

### Vérifications

- `npm run check` vert à chaque étape ; tests avec la vraie bibliothèque WebAuthn et un authentificateur logiciel, base de
  référence créée par la 3.0.0, pannes injectées en plein travail dans les migrations et la rotation ;
- répétition de la mise à jour depuis la 3.0.0, sans Docker, avec et sans réglages de proxy : mêmes données par l'API,
  redémarrage, mauvaise clé refusée, retour en arrière ;
- navigateur intégré (Chromium), thèmes clair et sombre, largeur de téléphone.

### Non testé ici

- envois réels vers Discord, et cérémonie réelle avec une vraie clé d'accès ;
- Firefox et Safari ;
- image Docker sur la machine de développement (Docker arrêté) : la construction et le démarrage sont vérifiés par
  l'intégration continue.

---

## Annexe — Preuves

**`npm audit` :**

| Dépôt | Total | Critiques | Hautes | Modérées | Faibles |
|---|---|---|---|---|---|
| web | 91 | 10 | 47 | 20 | 14 |
| server | 25 | 6 | 11 | 4 | 4 |

**Builds de `web` :**

- `npm ci` → échec `EUSAGE` (lockfile désynchronisé).
- `npm install --ignore-scripts` → OK.
- `CI=true npm run build` → échec sur 10 avertissements ESLint.
- `npm run build` → OK (`main.js` 324,44 kB gzip, « built assuming hosted at /web/ »).

**Test du binding `sqlite3` 5.1.7 :**

- `"name = 'pwned' --"` → `SQLITE_RANGE`.
- `"name(x)"` → erreur de syntaxe.
- `{"user_id": …}` → aucun effet hors de sa propre ligne.
- Une valeur objet devient `"[object Object]"`.

**Sondes Discord (identifiants factices) :**

- API v10 : origine reflétée, `X-RateLimit-*` et `Retry-After` exposés en CORS, limite de seau à 5.
- CDN : preflight `204` avec l'origine reflétée ; fichiers publics servis avec `Access-Control-Allow-Origin: *`.

**Sources :**

- Limites d'envoi Discord :
  - [Dexerto, baisse à 10 Mo (2024)](https://dexerto.com/tech/discord-lowers-free-upload-limit-to-10mb-storage-management-is-expensive-2887809)
  - [Dexerto, hausse à 20 Mo (2026)](https://www.dexerto.com/entertainment/discord-raises-free-upload-limit-to-20mb-after-lowering-it-two-years-ago-3398251/)
  - [discord-api-docs#6058 (limites des webhooks)](https://github.com/discord/discord-api-docs/issues/6058)
- Liens CDN expirants :
  - [Engadget](https://www.engadget.com/discord-is-switching-to-expiring-links-for-files-shared-off-platform-202533531.html)
  - [useapi.net](https://useapi.net/docs/articles/discord-cdn-proxy)
