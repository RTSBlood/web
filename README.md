# Disbox (auto-hébergé)

Disbox stocke vos fichiers sur Discord : chaque fichier est découpé en morceaux envoyés dans un salon via un
webhook, et une petite base SQLite sur **votre** serveur garde l'arborescence (noms, dossiers, liste des
morceaux). Cette version est pensée pour un usage personnel : interface en français, un seul mot de passe
(ou des clés d'accès), aucun service tiers, démarrage en une commande.

> Basé sur [DisboxApp](https://github.com/DisboxApp) (web, serveur, extension), entièrement audité et réécrit.
> Le rapport d'audit et le suivi des corrections sont dans [`docs/AUDIT.md`](docs/AUDIT.md).

## Nouveautés de la version 3

- **Chiffrement au repos de la base** : URL des webhooks, noms des disques, des fichiers et des dossiers, listes
  de morceaux et clés des fichiers sont chiffrés (AES-256-GCM), sous une clé protégée par un échange de clés
  **post-quantique hybride X25519 + ML-KEM-768**. Les anciennes bases sont converties automatiquement.
- **Chiffrement du contenu** : les nouveaux fichiers sont chiffrés dans votre navigateur avant d'arriver sur
  Discord (réglable par disque).
- **Morceaux au maximum** : 20 Mio garantis, puis 50 et 100 Mio si votre serveur Discord les accepte, détectés
  tout seuls (paliers), sans jamais bloquer un envoi.
- **Envois parallèles** et **reprise** d'un envoi interrompu, même avec des trous.
- **Téléchargement de dossiers** : arborescence recréée sur votre ordinateur (Chrome, Edge), avec reprise, ou
  archive **ZIP** écrite au fur et à mesure (tous navigateurs) ; sélection multiple.
- **Corbeille** avec « Annuler », restauration et suppression définitive faite par le serveur.
- **Sauvegarde chiffrée de la base sur Discord** et restauration avec la seule clé maîtresse.
- **Vérification d'intégrité** des fichiers sur Discord (rapide ou approfondie).
- **Aperçu** des images, vidéos, sons, PDF et textes dans le navigateur.
- **Clés d'accès (passkeys)** pour se connecter sans mot de passe.

### Version 3.1 : durcissements

- **Appareils connectés** : liste des sessions ouvertes, à fermer une par une ou toutes ensemble.
- **Base authentifiée** : Disbox n'utilise que ce qu'il a lui-même écrit ; un élément abîmé est signalé sans bloquer le
  reste.
- **Sauvegardes** à l'origine vérifiable, relues avant l'envoi ; restauration en deux temps, avec un résumé à confirmer.
- **Téléchargements** vérifiés morceau par morceau avant d'être livrés, que le fichier soit chiffré ou non.
- **Rotation complète** des clés, secrets par fichier, conteneur limité, vérifications automatiques.

Le détail est dans [`docs/AUDIT.md`](docs/AUDIT.md), § 11.

## Sommaire

- [Fonctionnement](#fonctionnement)
- [Démarrage rapide avec Docker](#démarrage-rapide-avec-docker)
- [Mettre à jour depuis la 3.0 (Docker)](#mettre-à-jour-depuis-la-30-docker)
- [Mettre à jour depuis la v2 (Docker)](#mettre-à-jour-depuis-la-v2-docker)
- [Revenir en arrière](#revenir-en-arrière)
- [Démarrage sans Docker](#démarrage-sans-docker)
- [Configuration](#configuration)
- [Chiffrement et clé maîtresse](#chiffrement-et-clé-maîtresse)
- [Créer le webhook Discord](#créer-le-webhook-discord)
- [Utilisation](#utilisation)
- [Sauvegardes et restauration](#sauvegardes-et-restauration)
- [Extension de navigateur (facultative)](#extension-de-navigateur-facultative)
- [Sécurité et confidentialité](#sécurité-et-confidentialité)
- [Limites connues](#limites-connues)
- [Développement](#développement)
- [Crédits et licence](#crédits-et-licence)

## Fonctionnement

```
Navigateur ──(mot de passe ou clé d'accès, cookie de session)──▶ Serveur Disbox ──▶ SQLite (chiffrée)
    │                                                                 │
    │  envoi des morceaux (chiffrés), API Discord v10                 │  téléchargement en flux, ZIP,
    └──────────────────────────▶ Discord ◀────────────────────────────┘  aperçu, sauvegardes, corbeille
```

- **Envoi** : le navigateur découpe le fichier au plus grand palier accepté par Discord, chiffre chaque
  morceau (si le disque le demande) et l'envoie directement au webhook, plusieurs à la fois. La liste des
  morceaux est enregistrée au fur et à mesure : un envoi interrompu **reprend** ce qui manque.
- **Téléchargement** : le serveur relit chaque message Discord (URL du CDN fraîchement signée), vérifie taille,
  empreinte et chiffrement de chaque morceau **avant** d'en livrer le contenu, puis renvoie le fichier en clair, morceau
  après morceau, avec reprise (`Range`). Sous Chrome ou Edge, Disbox peut aussi lire le CDN directement et écrire
  le fichier (ou un dossier entier) là où vous voulez. Seule exception : les fichiers envoyés par Disbox d'origine, sans
  empreinte enregistrée, ne peuvent pas être vérifiés ; renvoyez-les pour qu'ils le soient.
- **Interface et API sur la même origine** : le serveur sert l'interface ; pas de CORS, cookie `HttpOnly`,
  politique de sécurité (CSP) stricte.

## Démarrage rapide avec Docker

Prérequis : Docker avec Compose (Docker Desktop démarré sous Windows et macOS).

```sh
cp .env.example .env          # puis renseignez DISBOX_PASSWORD et DISBOX_MASTER_KEY dans .env
docker compose up -d --build
```

Pour créer la clé maîtresse : `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`
(ou n'importe quelle phrase de 32 caractères ou plus). **Gardez-en une copie** dans votre gestionnaire de mots
de passe.

Ouvrez <http://localhost:8080>, connectez-vous, puis ajoutez votre webhook (ou restaurez une sauvegarde). Les
données sont conservées dans le volume Docker `disbox-data`.

Par défaut, Disbox n'écoute que sur `127.0.0.1`. Pour y accéder d'ailleurs (Internet ou réseau local), placez-le
derrière un reverse proxy HTTPS (Caddy, Traefik, nginx), puis réglez dans `.env` :

```sh
DISBOX_TRUST_PROXY=1                              # nombre de proxys placés devant Disbox
DISBOX_PUBLIC_ORIGIN=https://disbox.exemple.fr    # adresse que vous tapez dans le navigateur
```

Le proxy doit transmettre l'en-tête `Host` d'origine : Traefik et Caddy le font d'office ; avec nginx, ajoutez
`proxy_set_header Host $host;`. Si un proxy est présent sans ces réglages, Disbox fonctionne, mais le signale au
journal et dans **Paramètres → Configuration à revoir**, et désactive les clés d'accès.

`DISBOX_BIND=0.0.0.0` ouvre directement le port au réseau local, mais en HTTP : le mot de passe et les fichiers y
circulent en clair, et les navigateurs ne permettent pas le chiffrement avant l'envoi hors de HTTPS ou de `localhost`
(les envois échouent). À réserver à un essai.

## Mettre à jour depuis la 3.0 (Docker)

Une simple reconstruction suffit : `.env` reste tel quel, **aucune variable nouvelle n'est obligatoire**.

1. Dans **Paramètres → Sauvegardes**, vérifiez que la dernière sauvegarde a réussi.
2. Récupérez la nouvelle version et reconstruisez :

   ```sh
   git pull
   docker compose up -d --build
   ```

3. Vérifiez les journaux (`docker compose logs disbox`) : « Migration v8 → v9 réussie », puis « Disbox 3.1.0 prêt ».
   La **copie d'avant migration** (`/data/backups/disbox-avant-v9-….db`) est chiffrée comme la base.
4. **Reconnectez-vous** : les sessions sont maintenant gardées par le serveur, celles d'avant ne valent plus. Une
   sauvegarde au nouveau format part au bout d'une minute.
5. Derrière un proxy HTTPS, réglez `DISBOX_TRUST_PROXY` et `DISBOX_PUBLIC_ORIGIN` si ce n'est pas déjà fait (voir
   ci-dessus) : Disbox signale un proxy non déclaré.
6. Une fois que tout fonctionne, supprimez la copie d'avant migration (**Paramètres → Copies d'avant migration**).

À savoir : `DISBOX_SESSION_SECRET` ne sert plus, vous pouvez la retirer. `DISBOX_TRUST_PROXY=true` n'est plus accepté :
indiquez le nombre de proxys. Les sauvegardes faites par la 3.0 ne se restaurent plus depuis l'écran d'accueil, seulement avec
la commande et `--allow-old-format` (voir [Sauvegardes et restauration](#sauvegardes-et-restauration)).

## Mettre à jour depuis la v2 (Docker)

La mise à jour se fait par une simple reconstruction : la base est convertie automatiquement au démarrage,
**aucune variable nouvelle n'est obligatoire**.

1. Générez une clé maîtresse (commande ci-dessus), ajoutez-la à `.env` (`DISBOX_MASTER_KEY=…`) et
   sauvegardez-la ailleurs (gestionnaire de mots de passe).
2. Dans `.env`, remplacez `DISBOX_CHUNK_SIZE_MIB=8` par `DISBOX_CHUNK_SIZE_MIB=auto` (sinon les morceaux restent
   limités à 8 Mio ; un avertissement vous le rappelle).
3. Récupérez la nouvelle version et reconstruisez :

   ```sh
   git pull
   docker compose up -d --build
   ```

4. Vérifiez les journaux (`docker compose logs disbox`) : « Migration v2 → v9 réussie (… éléments chiffrés) »,
   suivi du chemin de la **copie d'avant migration** (`/data/backups/disbox-avant-v9-….db`). Cette copie n'est
   **pas chiffrée** : une fois que tout fonctionne, supprimez-la depuis **Paramètres → Copies d'avant migration**.

Sans `DISBOX_MASTER_KEY`, Disbox génère une clé et la range dans le volume de données (`/data/master-key`), avec un
avertissement à chaque démarrage : tout fonctionne, mais une copie volée du volume serait lisible. Pour corriger
plus tard, copiez la valeur de ce fichier dans `.env` (`DISBOX_MASTER_KEY=…`), redémarrez, puis supprimez le
fichier (`docker compose exec disbox rm /data/master-key`).

En cas d'échec de la migration (disque plein, base endommagée…), rien n'est modifié : le serveur s'arrête avec
un message en français, et la base reste dans son état d'origine.

## Revenir en arrière

Une version précédente refuse d'ouvrir une base mise à jour (la 3.0 s'arrête à son schéma), et la 3.0 ne lit pas les
sauvegardes au format de la 3.1. Il faut donc remettre la copie faite avant la migration ; gardez-la tant que vous n'êtes
pas sûr de la nouvelle version.

1. Arrêtez Disbox : `docker compose down`.
2. Remettez la copie d'avant migration à la place de la base :

   ```sh
   docker run --rm -v disbox_disbox-data:/data alpine sh -c \
     'cp /data/disbox.db /data/disbox-recente.db && cp /data/backups/disbox-avant-v9-AAAAMMJJ-HHMMSS.db /data/disbox.db && rm -f /data/disbox.db-wal /data/disbox.db-shm'
   ```

   (Le nom du volume dépend du dossier du projet : `docker volume ls` le donne.)
3. Revenez à l'ancienne version (`git checkout <commit de cette version>`), puis `docker compose up -d --build`. La
   clé maîtresse reste la même.

Les fichiers envoyés **après** la mise à jour ne seront pas visibles dans l'ancienne version.

## Démarrage sans Docker

Prérequis : **Node.js 24.11** ou plus récent, avec OpenSSL 3.5 (le serveur exécute directement son code
TypeScript, utilise le SQLite intégré à Node.js et ML-KEM d'OpenSSL ; aucune compilation native).

```sh
npm install
cp .env.example .env          # puis renseignez DISBOX_PASSWORD et DISBOX_MASTER_KEY
npm run build                 # compile l'interface
npm start                     # http://127.0.0.1:8080
```

Pour développer avec rechargement automatique : `npm run dev`, puis ouvrez <http://localhost:5173>.

## Configuration

Toutes les variables se règlent dans `.env` (voir [`.env.example`](.env.example)).

| Variable | Défaut | Rôle |
|---|---|---|
| `DISBOX_PASSWORD` | *(obligatoire)* | Mot de passe de l'interface (12 caractères au moins pour une nouvelle installation). |
| `DISBOX_PASSWORD_FILE` | — | Fichier d'une ligne contenant ce mot de passe (secret Docker `/run/secrets/…`), à la place de `DISBOX_PASSWORD`. |
| `DISBOX_MASTER_KEY` | générée | Clé maîtresse du chiffrement au repos (32 caractères ou plus). Vide : générée dans le dossier de données (avertissement). |
| `DISBOX_MASTER_KEY_FILE` | — | Fichier contenant la clé maîtresse (secret Docker `/run/secrets/…`). |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | Adresse et port d'écoute (imposés dans le conteneur Docker). |
| `DISBOX_DATA_DIR` | `./data` | Dossier de la base, des copies d'avant migration et des fichiers temporaires. Disbox le réserve à son compte (droits `700`). |
| `DISBOX_CHUNK_SIZE_MIB` | `auto` | `auto` (le maximum accepté par Discord) ou un plafond de 1 à 100 Mio. |
| `DISBOX_CHUNK_REPROBE_DAYS` | `30` | Jours avant de retenter un palier plus haut ; `0` = jamais. |
| `DISBOX_TRASH_DAYS` | `30` | Jours en corbeille avant la suppression définitive ; `0` = immédiate. |
| `DISBOX_BACKUP_INTERVAL_HOURS` | `24` | Sauvegarde chiffrée de la base sur Discord (si elle a changé) ; `0` = désactivée. |
| `DISBOX_BACKUP_KEEP` | `7` | Périodes dont la dernière sauvegarde est conservée, en plus de celles du dernier jour. |
| `DISBOX_PUBLIC_ORIGIN` | — | Adresse publique (`https://disbox.exemple.fr`) derrière un proxy : identité des clés d'accès. |
| `DISBOX_SESSION_DAYS` | `30` | Durée d'une session, en jours. |
| `DISBOX_SESSION_IDLE_DAYS` | `14` | Jours sans usage au bout desquels une session se ferme ; `0` = pas de limite. |
| `DISBOX_TRUST_PROXY` | `false` | Nombre de reverse proxys devant Disbox (`1` en général), pour HTTPS et les adresses IP. Un nombre, pas `true`. |
| `DISBOX_LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error`. Ni clé, ni jeton de webhook, ni nom de fichier dans les journaux. |
| `DISBOX_BIND` / `DISBOX_PORT` | `127.0.0.1` / `8080` | Docker uniquement : adresse et port publiés sur l'hôte. |

Si une variable et son équivalent `…_FILE` sont remplis tous les deux, la variable l'emporte et un avertissement
le signale.

**Taille des morceaux.** Discord accepte au moins 20 Mio par fichier, plus sur un serveur boosté, sans
l'annoncer à un webhook. Disbox commence donc à 20 Mio, essaie 50 puis 100 Mio sur les morceaux suivants, et
redescend d'un palier dès que Discord refuse (le morceau refusé est simplement renvoyé plus petit). La taille
trouvée est retenue pour le disque (**Paramètres**, avec un bouton « Redétecter »).

## Chiffrement et clé maîtresse

**Ce qui est chiffré dans la base** : URL des webhooks, noms des disques, noms des fichiers et des dossiers,
listes de morceaux, empreintes des envois interrompus et clés des fichiers. **Ce qui reste en clair** (le SQL en
a besoin) : identifiants, structure des dossiers, tailles, dates, états. Les noms restent uniques par dossier
grâce à une empreinte HMAC.

**Comment.** Chaque valeur est chiffrée en AES-256-GCM avec une clé de données. Cette clé est protégée par un
échange de clés hybride **X25519 + ML-KEM-768** (sûr tant que l'un des deux tient), dont les clés privées sont
elles-mêmes chiffrées par une clé dérivée de la clé maîtresse (Argon2id). AES-256 résiste déjà à un futur
ordinateur quantique ; le risque quantique porte sur la partie « clé publique », d'où ML-KEM.

**Contenu des fichiers.** Avec « Chiffrer les nouveaux fichiers » (activé par défaut, **Paramètres**), chaque
fichier reçoit sa propre clé et ses morceaux sont chiffrés dans le navigateur avant l'envoi (Discord ne voit
qu'un nom neutre et des données illisibles). Les fichiers déjà envoyés restent lisibles tels quels.

**Ce que ça protège.** Une copie volée de la base ou d'une sauvegarde. **Pas** une session ouverte dans le
navigateur, qui reçoit l'URL du webhook pour envoyer directement à Discord.

**Ce qu'on perd si on la perd.** Sans la clé maîtresse, la base et ses sauvegardes sont illisibles, et les
fichiers chiffrés sont **irrécupérables**. Perdre la base **et** toutes ses sauvegardes a le même effet.

**Où la mettre.** Dans `.env` (`DISBOX_MASTER_KEY`) ou dans un secret Docker (`DISBOX_MASTER_KEY_FILE`), hors
du dossier de données, avec une copie dans un gestionnaire de mots de passe.

**Base authentifiée.** Disbox n'utilise que ce qu'il a lui-même écrit : le trousseau, les valeurs chiffrées, les
sessions et les clés d'accès portent chacun une preuve que seule la clé maîtresse permet de produire. S'il trouve dans la
base des valeurs non chiffrées (écrites par une ancienne version ou un autre outil), il les signale au démarrage
sans les lire. `npm run db:repair -w @disbox/server` les montre ; ajoutez `-- --confirm` pour les chiffrer, après une copie
de sécurité.

Une clé fournie qui n'ouvre pas la base arrête le serveur sans rien modifier. Seule exception : une installation
encore **vide** (aucun disque, aucun fichier), par exemple démarrée une première fois sans clé ; elle est mise de
côté dans `backups/` et recréée avec la nouvelle clé (pratique avant une restauration).

```sh
npm run key:status -w @disbox/server      # origine de la clé, clé active, algorithme (jamais la clé)
npm run key:rotate -w @disbox/server -- --new-key-file=nouvelle-cle.txt   # changer de clé maîtresse
```

Avec Docker : `docker compose exec disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-status.ts` ;
pour changer de clé, `docker compose exec -T disbox node … apps/server/src/cli/key-rotate.ts --new-key-file=- < nouvelle-cle.txt`
(« `-` » lit l'entrée standard). La variable `DISBOX_NEW_MASTER_KEY` fonctionne aussi, mais elle reste dans l'historique
du terminal.

**Ce que change une nouvelle clé.** Le changement ne rechiffre aucune donnée : il ré-enveloppe les clés privées, puis il
suffit de remplacer la valeur et de redémarrer. L'ancienne clé n'ouvre plus la base, ni les sauvegardes faites ensuite. Mais
une copie de la base ou une sauvegarde **d'avant** s'ouvre toujours avec elle, et la clé de données qu'elle contient sert
encore. Si l'ancienne clé a pu être vue par quelqu'un d'autre, faites une rotation complète.

**Rotation complète.** Une clé de données neuve remplace l'ancienne, et tout ce que la base contient de chiffré est
rechiffré. Une copie de sécurité est faite avant, et rien n'est enregistré si la moindre valeur ne se relit pas. Disbox
doit être arrêté :

```sh
npm run key:rotate -w @disbox/server -- --new-key-file=nouvelle-cle.txt --full             # contrôle, sans rien modifier
npm run key:rotate -w @disbox/server -- --new-key-file=nouvelle-cle.txt --full --confirm   # rotation
```

Avec Docker : `docker compose stop disbox`, puis
`docker compose run --rm -T disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/key-rotate.ts --new-key-file=- --full --confirm < nouvelle-cle.txt`.
Mettez ensuite la nouvelle clé dans `.env` et redémarrez : toutes les sessions ont été fermées, et une sauvegarde neuve part
au bout d'une minute. Une fois tout vérifié, supprimez ce que l'ancienne clé ouvre encore : copies du dossier `backups/` et
anciennes sauvegardes du salon Discord (la commande rappelle comment). Limite : la clé propre à chaque fichier ne change
qu'en renvoyant le fichier.

## Créer le webhook Discord

1. Créez un serveur Discord **privé** dont vous êtes le seul membre.
2. Créez un salon textuel dédié, par exemple `#disbox`.
3. **Paramètres du salon** → **Intégrations** → **Webhooks** → **Nouveau webhook**.
4. **Copier l'URL du webhook**, puis collez-la dans Disbox (écran « Ajouter un disque »).

L'URL du webhook donne un accès complet à vos fichiers : elle est enregistrée (chiffrée) sur votre serveur
Disbox et ne doit être partagée avec personne. Ne supprimez ni le webhook ni le salon : ils contiennent vos
fichiers. Vous pouvez ajouter plusieurs disques (plusieurs webhooks) et passer de l'un à l'autre.

**Si cette URL fuit.** Qui la connaît peut lire, remplacer et supprimer les messages dont il a l'identifiant, et en
envoyer d'autres. Le contenu des fichiers chiffrés reste illisible sans leur clé, et Disbox refuse un morceau qui ne
correspond plus à son empreinte (tous les fichiers en ont une, sauf ceux de Disbox d'origine). Mais Discord ne permet pas de
changer l'URL d'un webhook : le supprimer arrête la fuite **et** rend inaccessibles, pour Disbox aussi, les fichiers déjà
envoyés. Dans ce cas : téléchargez vos fichiers, ajoutez un disque avec un nouveau webhook, renvoyez-les, puis supprimez
l'ancien webhook et son salon.

## Utilisation

- **Envoyer** : « Envoyer des fichiers », « Envoyer un dossier », ou glisser-déposer (dossiers compris). Les
  petits fichiers partent par trois, les gros morceau par morceau en parallèle (**Paramètres → Envois
  simultanés**, 1 à 4).
- **Reprendre un envoi interrompu** : la ligne est marquée « Envoi interrompu » ; cliquez sur ↻ et sélectionnez
  **le même fichier** : seuls les morceaux manquants sont renvoyés.
- **Télécharger** : bouton ⬇ sur un fichier ou un dossier, « Télécharger » pour une sélection, « Télécharger ce
  dossier » dans un dossier. Sous Chrome et Edge, l'arborescence est recréée dans le dossier de votre choix ; si
  ce dossier existe déjà, Disbox propose de **reprendre** (les fichiers complets sont ignorés, vérification des
  empreintes en option). Ailleurs, ou si vous le choisissez dans **Paramètres**, Disbox produit une archive **ZIP**
  écrite au fur et à mesure (pas de reprise possible pour un ZIP).
- **Aperçu** : icône œil, clic ou Entrée sur le nom : images, vidéos, sons, PDF et textes (premier Mio).
  Flèches ← → pour passer d'un fichier à l'autre, Échap pour fermer.
- **Supprimer** : les éléments vont à la **corbeille** (« Annuler » dans la notification). La corbeille permet
  de restaurer ou de supprimer définitivement ; après `DISBOX_TRASH_DAYS` jours, le serveur supprime aussi les
  messages Discord, même si votre navigateur est fermé.
- **Vérifier l'intégrité** : **Paramètres → Intégrité des fichiers**. Le mode rapide vérifie que chaque morceau
  existe encore sur Discord avec la bonne taille ; le mode approfondi télécharge tout pour comparer les
  empreintes. Les fichiers abîmés sont signalés dans la liste ; ceux de Disbox d'origine, sans empreinte, sont
  présentés à part comme non vérifiables.
- **Clés d'accès** : **Paramètres → Clés d'accès** (le mot de passe est redemandé), puis « Se connecter avec
  une clé d'accès » sur l'écran de connexion. Elles exigent HTTPS (ou `localhost`). Le mot de passe reste
  toujours utilisable.
- **Rechercher** : dans tout le disque, sans tenir compte des accents ; `ext:pdf` filtre par extension.
- **Thème** : clair, sombre ou celui du système, dans **Paramètres**.

## Sauvegardes et restauration

Toutes les `DISBOX_BACKUP_INTERVAL_HOURS` heures (si la base a changé), et à la demande (**Paramètres →
Sauvegardes → Sauvegarder maintenant**), Disbox envoie une copie **chiffrée** de la base entière dans le salon de
chaque disque dont la sauvegarde est activée, puis un petit message « manifeste ». Un webhook ne sait pas
lister ses messages : l'identifiant du dernier manifeste est rangé dans le **nom du webhook**
(`Disbox · 1234567890…`) — désactivable — et affiché dans **Paramètres** et les journaux.

- Chaque sauvegarde est **relue avant l'envoi**, comme pour une restauration. Un échec (sauvegarde qui ne se relit pas,
  disque plein, Discord injoignable) s'affiche dans **Paramètres → Sauvegardes**.
- Pour chaque disque, Disbox garde toutes les sauvegardes du dernier jour, puis la plus récente de chacune des
  `DISBOX_BACKUP_KEEP` dernières périodes qui en ont une (une période dure `DISBOX_BACKUP_INTERVAL_HOURS` heures) :
  plusieurs sauvegardes à la demande ne chassent pas celles des jours précédents.

**Restaurer** (il faut la clé maîtresse de l'installation d'origine) :

- sur une installation vide, depuis l'écran d'accueil : « Restaurer une sauvegarde depuis Discord ». Disbox montre
  d'abord ce que contient la sauvegarde (date, disques, fichiers, clés d'accès), puis attend votre confirmation ;
- en ligne de commande, serveur arrêté :

  ```sh
  npm run restore -w @disbox/server -- --webhook-file=webhook.txt
  ```

  `webhook.txt` contient l'URL du webhook, sur une ligne ; `--webhook-file=-` la lit sur l'entrée standard. Vous pouvez
  aussi donner l'URL en argument, mais elle reste alors dans l'historique du terminal. Sans `--confirm`, la commande
  montre seulement ce que contient la dernière sauvegarde. Options :

  | Option | Effet |
  |---|---|
  | `--manifest=<id>` | Prend cette sauvegarde plutôt que la dernière. |
  | `--confirm` | Restaure la sauvegarde, après l'avoir relue et vérifiée en entier. |
  | `--with-passkeys` | Reprend aussi ses clés d'accès. Sans cette option, il faudra les enregistrer de nouveau. |
  | `--force` | Remplace une base qui n'est pas vide, après une copie de sécurité ; une base abîmée est mise de côté telle quelle. |
  | `--allow-old-format` | Accepte une sauvegarde faite par Disbox 3.0. Son origine ne peut pas être vérifiée : relisez bien ce qu'elle contient. |

  Avec Docker : `docker compose stop disbox`, puis
  `docker compose run --rm -T disbox node --disable-warning=ExperimentalWarning apps/server/src/cli/restore.ts --webhook-file=- < webhook.txt`
  (avec les options voulues), puis `docker compose start disbox`.

Après une restauration, **rien n'est supprimé sur Discord** (corbeille, anciennes sauvegardes) avant votre accord :
la base restaurée est plus ancienne que ce qui se trouve dans le salon. Vérifiez vos fichiers, puis **Paramètres →
Sauvegardes → Reprendre les suppressions**. Aucune session de la sauvegarde ne revient.

Vous pouvez aussi copier le dossier de données (`./data` ou le volume `disbox-data`) serveur arrêté : la base
seule ne suffit pas, il faut aussi la clé maîtresse.

**Depuis Disbox d'origine** : une base de l'ancien serveur (`disbox.db`) copiée dans le dossier de données est
convertie automatiquement. Depuis l'instance publique (`disbox-server.fly.dev`) :
`npm run import:upstream -w @disbox/server -- --webhook-file=webhook.txt`. Relancée, la commande
n'importe que les fichiers qui ne sont pas déjà dans Disbox.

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

## Sécurité et confidentialité

- Accès par mot de passe (comparaison en temps constant) ou par clé d'accès, avec vérification de l'utilisateur (code,
  empreinte ou visage). Cinq essais par tranche de 5 minutes, comptés par appareil déjà connu ou, à défaut, par réseau
  (adresse IPv4, bloc `/64` en IPv6) ; les réponses ralentissent quand les échecs se multiplient.
- **Sessions** gardées par le serveur : **Paramètres → Appareils connectés** les liste et les ferme, une par une ou
  toutes. Changer `DISBOX_PASSWORD` les ferme toutes au démarrage suivant. Le cookie ne contient qu'un jeton aléatoire
  (`HttpOnly`, `SameSite=Strict`, préfixe `__Host-` en HTTPS). La déconnexion efface aussi les cookies et le cache
  (`Clear-Site-Data`) ; les navigateurs effacent alors les cookies de tout le domaine : un autre service sur le même
  domaine peut demander de se reconnecter.
- Base chiffrée et authentifiée (voir plus haut) ; contenu des nouveaux fichiers chiffré avant Discord ; morceaux vérifiés
  avant d'être livrés ; sauvegardes dont l'origine est vérifiée avant toute restauration.
- API refusée aux autres sites (Fetch Metadata, origine des écritures, JSON obligatoire), CSP stricte sans aucun script
  tiers, Trusted Types, `frame-ancestors 'none'`. Les aperçus ont leur propre CSP, en bac à sable ; Chromium ne
  l'applique pas à sa visionneuse de PDF, qui n'exécute aucun script de Disbox.
- **Journal** : une ligne par connexion, échec, session fermée, clé d'accès ajoutée ou supprimée, disque retiré et
  restauration ; jamais de secret ni de nom de fichier.
- Aucune télémétrie, aucune police ni bibliothèque chargée depuis un CDN, aucun proxy tiers.
- Les fichiers envoyés en clair (avant la v3, ou si vous désactivez le chiffrement) restent lisibles par
  Discord, comme toute pièce jointe.

## Limites connues

- Les **tailles** des fichiers et la **structure** des dossiers restent visibles dans la base (le SQL en a
  besoin), ainsi que la taille des morceaux sur Discord.
- Une vérification d'intégrité ne détecte pas les messages en trop dans le salon (un webhook ne liste pas ses
  messages).
- Le ZIP ne se reprend pas ; la recréation des dossiers nécessite Chrome ou Edge.
- Un fichier peut compter environ 75 000 morceaux (environ 1,5 Tio avec des morceaux de 20 Mio, davantage avec 50 ou 100 Mio).
- Le partage de liens publics de Disbox d'origine a été retiré : ses liens expiraient au bout de 24 h.

## Développement

Monorepo npm (workspaces) :

```
apps/server      Node.js 24 + Express 5, SQLite intégré, TypeScript exécuté directement
apps/web         React 19 + Vite, TypeScript, HTML et CSS natifs (dialog, popover, progress…)
apps/extension   Extension MV3 en JavaScript vérifié par TypeScript (checkJs)
packages/shared  Contrat d'API typé, client Discord, paliers, formats de morceaux et de chiffrement
```

| Commande | Effet |
|---|---|
| `npm run dev` | Serveur et interface avec rechargement automatique. |
| `npm run lint` | ESLint (règles TypeScript avec types, React Hooks). |
| `npm run typecheck` | Vérification TypeScript de tous les projets. |
| `npm test` | Tests (`node:test`) : partagé, serveur (API, migrations, chiffrement, ZIP, corbeille, sauvegardes…), interface. |
| `npm run build` | Compile l'interface dans `apps/web/dist`. |
| `npm run check` | Tout ce qui précède, dans l'ordre. |
| `npm run icons` | Régénère les icônes PNG à partir du logo. |

Les fixtures des tests de migration (`apps/server/test/fixtures/*.sql`) sont générées par
`node scripts/generate-migration-fixtures.mjs --repo=<copie de la v2> --repo-v3=<copie de la 3.0.0>`, à partir du
code de chaque version.

## Crédits et licence

Projet dérivé de DisboxApp : voir [`NOTICE.md`](NOTICE.md). Distribué sous licence
[GNU AGPL v3](LICENSE), comme l'interface web d'origine.

**Réalisation.** L'audit, la réécriture et la mise en place de cette version ont été réalisés avec
[Claude Code](https://claude.com/claude-code) (Anthropic), co-auteur des commits (`Co-Authored-By: Claude`).
L'interface et l'extension ont été modernisées en suivant le skill
[modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) de l'équipe Chrome de Google :
les guides appliqués sont listés dans [`docs/AUDIT.md`](docs/AUDIT.md).
