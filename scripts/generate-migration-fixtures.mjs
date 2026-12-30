// Génère les fixtures SQL des tests de migration à partir du code d'une version donnée de Disbox.
//
// Les fixtures doivent coller au vrai format des anciennes bases : elles sont produites par le code de
// la v2 (commit dc2389a), par une reproduction fidèle des requêtes de Disbox d'origine
// (upstream/server/disbox-file.js) et par le code de la 3.0.0 (commit 1325587), jamais écrites à la main.
//
// Usage : node scripts/generate-migration-fixtures.mjs [--repo=<copie de la v2>] [--repo-v3=<copie de la 3.0.0>] [--out=<dossier>]
//   --repo     écrit legacy-disbox.sql et v2-plain.sql ;
//   --repo-v3  écrit v8-encrypted.sql (base chiffrée au schéma 8), v8-encrypted.json (son contenu en clair) et
//              v8-backup.txt (sauvegarde DBXB de cette base, au format 1, en base64).
// Chaque copie doit contenir node_modules. La base au schéma 8 contient des clés et des nonces aléatoires :
// elle change à chaque génération, toujours avec la même clé maîtresse de test.
//
// Tous les webhooks et toutes les clés utilisés ici sont factices.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.join('=')];
  }),
);
if (!args.repo && !args['repo-v3']) {
  console.error('Indiquez --repo=<copie de la v2> et/ou --repo-v3=<copie de la 3.0.0>.');
  process.exit(2);
}
const out = resolve(args.out || join(here, '..', 'apps', 'server', 'test', 'fixtures'));

/** Module d'une copie de Disbox (la version qui a créé la base). */
const load = (repo, path) => import(pathToFileURL(join(resolve(repo), 'apps/server/src', path)).href);

/** Webhooks factices : identifiants plausibles, jetons visiblement faux. */
const FAKE_WEBHOOKS = {
  a: { id: '111111111111111111', token: `faux_jeton_disque_A_${'a'.repeat(48)}` },
  b: { id: '222222222222222222', token: `faux_jeton_disque_B_${'b'.repeat(48)}` },
  c: { id: '333333333333333333', token: `faux_jeton_disque_C_${'c'.repeat(48)}` },
};
const url = (host, { id, token }) => `https://${host}/api/webhooks/${id}/${token}`;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Horloge déterministe : la fixture est identique à chaque génération.
let tick = Date.parse('2025-03-01T08:00:00.000Z');
const clock = () => {
  tick += 61_000;
  return new Date(tick).toISOString();
};

let snowflake = 1_300_000_000_000_000_000n;
const messageId = () => {
  snowflake += 7_919n;
  return String(snowflake);
};
const fakeSha = (seed) => sha256(`morceau:${seed}`);

// --- Disbox d'origine -------------------------------------------------------------------------------

/** Schéma exact de upstream/server/disbox-file.js. */
const UPSTREAM_SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    user_id TEXT,
    parent_id INTEGER,
    name TEXT,
    type TEXT,
    size INTEGER,
    content TEXT,
    created_at TEXT,
    updated_at TEXT
);
`;

/** Reproduit `createFile` d'origine : seules les colonnes présentes dans l'objet sont écrites. */
function upstreamCreate(db, userId, file) {
  const fields = Object.keys(file).filter((key) => file[key] !== undefined);
  fields.push('user_id');
  const sql = `INSERT INTO files (${fields.join(', ')}) VALUES (${fields.map((f) => `$${f}`).join(', ')})`;
  const params = Object.fromEntries(fields.map((f) => [`$${f}`, f === 'user_id' ? userId : file[f]]));
  return Number(db.prepare(sql).run(params).lastInsertRowid);
}

/** Reproduit `updateFile` d'origine. */
function upstreamUpdate(db, userId, id, changes) {
  const fields = Object.keys(changes);
  const sql = `UPDATE files SET ${fields.map((f) => `${f} = $${f}`).join(', ')} WHERE user_id = $user_id AND id = $id`;
  const params = Object.fromEntries(fields.map((f) => [`$${f}`, changes[f]]));
  db.prepare(sql).run({ ...params, $user_id: userId, $id: id });
}

/** Comme l'interface d'origine : création, puis taille et liste d'identifiants après l'envoi. */
function upstreamFile(db, userId, parentId, name, size, chunkCount) {
  const now = clock();
  const id = upstreamCreate(db, userId, { parent_id: parentId, name, type: 'file', created_at: now, updated_at: now });
  if (chunkCount !== null) {
    const ids = Array.from({ length: chunkCount }, messageId);
    upstreamUpdate(db, userId, id, { size, content: JSON.stringify(ids), updated_at: clock() });
  }
  return id;
}

function upstreamDirectory(db, userId, parentId, name) {
  const now = clock();
  return upstreamCreate(db, userId, { parent_id: parentId, name, type: 'directory', created_at: now, updated_at: now });
}

function buildLegacy(db) {
  db.exec(UPSTREAM_SCHEMA);
  const userA = sha256(url('discord.com', FAKE_WEBHOOKS.a));
  // Disbox d'origine hachait l'URL telle que saisie : ce disque est indexé sous l'ancien domaine.
  const userB = sha256(url('discordapp.com', FAKE_WEBHOOKS.b));

  const docs = upstreamDirectory(db, userA, undefined, 'Documents');
  const photos = upstreamDirectory(db, userA, docs, 'Photos été 2024 🌞');
  upstreamFile(db, userA, docs, 'rapport.pdf', 3_145_728, 1);
  upstreamFile(db, userA, photos, 'plage.jpg', 9_437_184, 2);
  upstreamFile(db, userA, photos, 'Crème brûlée.png', 524_288, 1);
  upstreamFile(db, userA, undefined, 'vidéo de vacances.mp4', 26_214_400, 4);
  // Homonymes dans un même dossier (l'origine ne l'empêchait pas côté serveur).
  upstreamFile(db, userA, docs, 'notes.txt', 120, 1);
  upstreamFile(db, userA, docs, 'notes.txt', 240, 1);
  // Envoi jamais terminé : ni taille ni contenu.
  upstreamFile(db, userA, docs, 'envoi abandonné.iso', null, null);
  // Orphelin : son dossier parent a été supprimé.
  upstreamFile(db, userA, 9_999, 'orphelin.doc', 2_048, 1);
  // Cycle créé par un déplacement d'un dossier dans son propre sous-dossier.
  const cycleX = upstreamDirectory(db, userA, undefined, 'Boucle X');
  const cycleY = upstreamDirectory(db, userA, cycleX, 'Boucle Y');
  upstreamUpdate(db, userA, cycleX, { parent_id: cycleY, updated_at: clock() });
  // Un fichier utilisé comme dossier parent.
  const notAFolder = upstreamFile(db, userA, undefined, 'pas-un-dossier.txt', 10, 1);
  upstreamFile(db, userA, notAFolder, 'enfant impossible.txt', 10, 1);
  // Contenus corrompus.
  const broken = upstreamFile(db, userA, docs, 'corrompu.bin', 100, null);
  upstreamUpdate(db, userA, broken, { size: 100, content: '{pas du json', updated_at: clock() });
  const badId = upstreamFile(db, userA, docs, 'identifiant-invalide.bin', 100, null);
  upstreamUpdate(db, userA, badId, { size: 100, content: '["pas-un-identifiant"]', updated_at: clock() });
  // Champs manquants ou absurdes.
  upstreamCreate(db, userA, { parent_id: undefined, name: undefined, type: undefined });
  upstreamCreate(db, userA, { name: 'a/b avec barre', type: 'file', size: -5, created_at: clock() });
  upstreamCreate(db, userA, { name: `${'nom-très-long-'.repeat(25)}.txt`, type: 'file', size: 1, created_at: clock() });
  upstreamCreate(db, userA, { name: '  espaces autour  ', type: 'directory', created_at: clock() });
  // Nom en forme décomposée (NFD) : « é » = e + accent combinant.
  upstreamFile(db, userA, undefined, 'Cafe\u0301.txt', 64, 1);
  // Ligne sans propriétaire.
  db.prepare("INSERT INTO files (user_id, name, type) VALUES ('', 'sans propriétaire', 'file')").run();

  const music = upstreamDirectory(db, userB, undefined, 'Musique 🎵');
  upstreamFile(db, userB, music, 'morceau.flac', 41_943_040, 5);
  upstreamFile(db, userB, undefined, 'readme.md', 900, 1);
}

// --- v2 (code de main) ------------------------------------------------------------------------------

async function buildV2(db, repo) {
  const { migrate } = await load(repo, 'db.ts');
  const { FilesRepo } = await load(repo, 'files-repo.ts');
  const { DrivesRepo } = await load(repo, 'drives-repo.ts');
  // Point de départ réaliste : une base d'origine convertie par main.
  buildLegacy(db);
  migrate(db);
  db.exec('PRAGMA foreign_keys = ON');

  const files = new FilesRepo(db, clock);
  const drives = new DrivesRepo(db, files, clock);

  const a = (await drives.create({ webhookUrl: url('discord.com', FAKE_WEBHOOKS.a), name: 'Disque principal' })).drive;
  // Saisi sous l'ancien domaine : le disque reprend les fichiers indexés sous discordapp.com.
  const b = (await drives.create({ webhookUrl: url('discordapp.com', FAKE_WEBHOOKS.b), name: 'Musique 🎶' })).drive;
  const c = (await drives.create({ webhookUrl: url('canary.discord.com', FAKE_WEBHOOKS.c), name: 'Été — sauvegardes ✨' }))
    .drive;
  // Taille de morceau apprise après un refus de Discord (époque des 10 Mio).
  drives.update(c.id, { chunkSize: 4 * 1024 * 1024 });

  const chunk = (size, seed) => ({ messageId: messageId(), size, sha256: fakeSha(seed) });
  const complete = (driveId, parentId, name, sizes) => {
    const file = files.create(driveId, { parentId, name, type: 'file', status: 'uploading' });
    const chunks = sizes.map((size, index) => chunk(size, `${name}:${index}`));
    files.update(driveId, file.id, { size: sizes.reduce((sum, size) => sum + size, 0), chunks, status: 'complete' });
    return file.id;
  };
  const folder = (driveId, parentId, name) => files.create(driveId, { parentId, name, type: 'directory' }).id;

  // Disque C : arborescence imbriquée, noms accentués et emoji.
  const projets = folder(c.id, null, 'Projets');
  const ete = folder(c.id, projets, 'Été 2026');
  const ecoles = folder(c.id, ete, 'Écoles 🎒');
  folder(c.id, ecoles, 'Dossier vide');
  complete(c.id, ecoles, 'Présentation finale.pptx', [4_194_304, 4_194_304, 1_000_000]);
  complete(c.id, ete, '日本語のメモ.md', [2_345]);
  complete(c.id, projets, 'Ça marche « vraiment ».txt', [17]);
  complete(c.id, null, 'fichier vide.txt', []);
  complete(c.id, null, 'emoji 😀🎉.json', [512]);

  // Morceaux v2 sans taille ni empreinte (l'API les accepte).
  const noSize = files.create(c.id, { parentId: projets, name: 'ancien format.bin', type: 'file', status: 'uploading' });
  files.update(c.id, noSize.id, {
    size: 300,
    chunks: [{ messageId: messageId() }, { messageId: messageId() }],
    status: 'complete',
  });

  // Envoi interrompu : statut « uploading », empreinte de la source et morceaux partiels.
  const sample = sha256('premier et dernier Mio');
  const interrupted = files.create(c.id, {
    parentId: ete,
    name: 'gros fichier interrompu.mkv',
    type: 'file',
    status: 'uploading',
    source: { name: 'gros fichier interrompu.mkv', size: 20_000_000, lastModified: 1_750_000_000_000, sample },
  });
  files.update(c.id, interrupted.id, {
    size: 20_000_000,
    chunks: [chunk(4_194_304, 'interrompu:0'), chunk(4_194_304, 'interrompu:1')],
  });
  // Envoi interrompu avant le premier morceau.
  files.create(c.id, {
    parentId: null,
    name: 'pas commencé.zip',
    type: 'file',
    status: 'uploading',
    source: { name: 'pas commencé.zip', size: 5_000, lastModified: 1_750_000_100_000, sample },
  });
  // Suppression interrompue.
  const deleting = complete(c.id, null, 'à supprimer.tmp', [1_024]);
  files.update(c.id, deleting, { status: 'deleting' });

  // Disque A : ajout récent à côté des fichiers d'origine, renommage et déplacement.
  const docs = files.list(a.id).find((entry) => entry.name === 'Documents');
  const added = complete(a.id, docs?.id ?? null, 'nouveau v2.odt', [8_388_608, 123_456]);
  files.update(a.id, added, { name: 'nouveau v2 (renommé).odt', parentId: null });

  // Disque B : un fichier v2 dans le dossier d'origine.
  const music = files.list(b.id).find((entry) => entry.name === 'Musique 🎵');
  complete(b.id, music?.id ?? null, 'album complet.zip', [8_388_608, 8_388_608, 8_388_608, 42]);
}

// --- 3.0.0, schéma 8 (base chiffrée) ------------------------------------------------------------------

/** Clé maîtresse des tests (`MASTER_KEY` de apps/server/test/helpers.ts). */
const TEST_MASTER_KEY = 'cle-maitresse-de-test-assez-longue-0123456789';

/** Clé publique P-256 au format COSE (CBOR), comme l'enregistre une clé d'accès. */
function coseKey(publicKey) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  return Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(y, 'base64url'),
  ]);
}

/** Remplit une base 3.0.0 et renvoie, avec elle, son contenu en clair (référence des tests). */
async function buildV8(repo) {
  const { openDatabase, schemaVersion } = await load(repo, 'db.ts');
  const { MasterKeyring } = await load(repo, 'crypto/at-rest.ts');
  const { DEFAULT_KDF } = await load(repo, 'crypto/master-key.ts');
  const { FilesRepo } = await load(repo, 'files-repo.ts');
  const { DrivesRepo } = await load(repo, 'drives-repo.ts');
  const { TrashRepo } = await load(repo, 'trash.ts');

  // Argon2id allégé, comme dans les tests : les paramètres sont enregistrés avec la clé.
  const keys = new MasterKeyring(Buffer.from(TEST_MASTER_KEY), { kdf: { ...DEFAULT_KDF, memory: 1024, passes: 1 }, now: clock });
  const { db, cipher } = openDatabase(':memory:', { keys });
  if (schemaVersion(db) !== 8) {
    throw new Error(`schéma ${schemaVersion(db)} au lieu de 8 : --repo-v3 doit désigner une copie de la 3.0.0`);
  }
  const files = new FilesRepo(db, cipher, clock);
  const drives = new DrivesRepo(db, files, cipher, clock);
  const trash = new TrashRepo(db, cipher, files, 30, clock);

  const a = (await drives.create({ webhookUrl: url('discord.com', FAKE_WEBHOOKS.a), name: 'Disque principal 🗄️' })).drive;
  const b = (await drives.create({ webhookUrl: url('discordapp.com', FAKE_WEBHOOKS.b), name: 'Été — musique' })).drive;
  drives.update(a.id, { chunkSize: 50 * 1024 * 1024, chunkProbed: true });
  drives.update(b.id, { encryptContent: false, backupEnabled: false });

  const folder = (driveId, parentId, name) => files.create(driveId, { parentId, name, type: 'directory' }, {}).id;
  /** Fichier complet ; chiffré, chaque morceau pèse 33 octets de plus sur Discord. */
  const complete = (driveId, parentId, name, sizes, encryptContent) => {
    const file = files.create(driveId, { parentId, name, type: 'file', status: 'uploading' }, { encryptContent });
    let offset = 0;
    const chunks = sizes.map((plainSize, index) => {
      const chunk = {
        messageId: messageId(),
        size: plainSize + (encryptContent ? 33 : 0),
        sha256: fakeSha(`${name}:${index}`),
        offset,
        plainSize,
        plainSha256: fakeSha(encryptContent ? `clair:${name}:${index}` : `${name}:${index}`),
      };
      offset += plainSize;
      return chunk;
    });
    files.update(driveId, file.id, { size: offset, chunks, status: 'complete' });
    return file.id;
  };

  // Disque A : contenu chiffré, dossiers imbriqués, noms accentués et emoji.
  const documents = folder(a.id, null, 'Documents');
  const ete = folder(a.id, documents, 'Été 2026 🌞');
  folder(a.id, ete, 'Dossier vide');
  complete(a.id, documents, 'Relevé d’identité.pdf', [1_234_567], true);
  complete(a.id, ete, 'Présentation finale.pptx', [52_428_767, 52_428_767, 1_000], true);
  complete(a.id, ete, '日本語のメモ.md', [2_345], true);
  complete(a.id, null, 'fichier vide.txt', [], true);
  // Envoi interrompu : empreinte de la source, un trou au milieu.
  const interrupted = files.create(
    a.id,
    {
      parentId: ete,
      name: 'film interrompu.mkv',
      type: 'file',
      status: 'uploading',
      source: { name: 'film interrompu.mkv', size: 60_000_000, lastModified: 1_750_000_000_000, sample: sha256('premier et dernier Mio') },
    },
    { encryptContent: true },
  ).id;
  files.update(a.id, interrupted, {
    size: 60_000_000,
    chunks: [
      { messageId: messageId(), size: 20_000_033, sha256: fakeSha('film:0'), offset: 0, plainSize: 20_000_000, plainSha256: fakeSha('film clair:0') },
      { messageId: messageId(), size: 20_000_033, sha256: fakeSha('film:2'), offset: 40_000_000, plainSize: 20_000_000, plainSha256: fakeSha('film clair:2') },
    ],
  });
  // Corbeille : un dossier et son contenu.
  const trashed = folder(a.id, documents, 'À jeter');
  complete(a.id, trashed, 'brouillon.odt', [4_096], true);
  trash.trash(a.id, trashed);

  // Disque B : contenu en clair sur Discord, dont un fichier hérité de Disbox d'origine (ni taille ni empreinte).
  const music = folder(b.id, null, 'Musique 🎵');
  complete(b.id, music, 'morceau.flac', [20_971_520, 12_345], false);
  files.insert(b.id, {
    parentId: music,
    name: 'ancien fichier.bin',
    type: 'file',
    size: 300,
    content: JSON.stringify([messageId(), messageId()]),
    createdAt: clock(),
  });

  // Clé d'accès : vraie paire de clés, pour que les tests puissent s'en servir après la migration.
  const passkey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const passkeyId = randomBytes(16).toString('base64url');
  db.prepare(
    `INSERT INTO passkeys (id, public_key, counter, transports, name, aaguid, backed_up, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    passkeyId,
    coseKey(passkey.publicKey).toString('base64url'),
    0,
    '["internal","hybrid"]',
    'Téléphone 📱',
    '00000000-0000-0000-0000-000000000000',
    1,
    clock(),
  );
  db.prepare("INSERT INTO settings (key, value) VALUES ('passkeys.userId', ?)").run(JSON.stringify(randomBytes(32).toString('base64url')));
  // Sauvegarde déjà envoyée sur le disque A.
  const [part, manifest] = [messageId(), messageId()];
  db.prepare(
    "INSERT INTO backups (drive_id, manifest_id, parts, size, content_sha256, status, created_at) VALUES (?, ?, ?, ?, ?, 'complete', ?)",
  ).run(a.id, manifest, JSON.stringify([part]), 6_789, sha256('contenu sauvegardé'), clock());

  const view = (driveId) => ({
    files: files.list(driveId).map((entry) => {
      const { chunks, encryption, source } = files.detail(driveId, entry.id);
      return { ...entry, chunks, encryption, source, key: files.fileKey(driveId, entry.id)?.toString('base64url') ?? null };
    }),
    trash: trash.list(driveId),
  });
  return {
    db,
    expected: {
      drives: drives.list().map((drive) => ({ ...drive, webhookUrl: drives.webhookOf(drive.id).url, ...view(drive.id) })),
      passkey: { id: passkeyId, name: 'Téléphone 📱', privateKey: passkey.privateKey.export({ format: 'jwk' }) },
      backup: { manifestId: manifest },
    },
  };
}

/** Sauvegarde de la base telle que la 3.0.0 l'envoie sur Discord (format DBXB 1). */
async function backupV8(repo, db) {
  const { backupRecipient, encryptBackup, exportKeyring } = await load(repo, 'crypto/backup-format.ts');
  const dir = mkdtempSync(join(tmpdir(), 'disbox-fixture-'));
  try {
    const copy = join(dir, 'instantane.db');
    db.prepare('VACUUM INTO ?').run(copy);
    const meta = { app: '3.0.0', schema: 8, createdAt: clock() };
    return encryptBackup(readFileSync(copy), meta, backupRecipient(db), exportKeyring(db));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- Export SQL -------------------------------------------------------------------------------------

function literal(value) {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  return `'${String(value).replaceAll("'", "''")}'`;
}

function dump(db, title) {
  const lines = [
    `-- ${title}`,
    '-- Généré par scripts/generate-migration-fixtures.mjs : ne pas modifier à la main.',
    `-- Webhooks factices : ${Object.values(FAKE_WEBHOOKS)
      .map((w) => w.id)
      .join(', ')} (jetons « faux_jeton_disque_* »).`,
    '',
  ];
  const objects = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
    .all();
  for (const table of objects.filter((object) => object.type === 'table')) {
    lines.push(`${table.sql.trim()};`);
    const rows = db.prepare(`SELECT * FROM "${table.name}" ORDER BY rowid`).all();
    for (const row of rows) {
      const columns = Object.keys(row);
      lines.push(`INSERT INTO "${table.name}" (${columns.join(', ')}) VALUES (${columns.map((c) => literal(row[c])).join(', ')});`);
    }
    lines.push('');
  }
  for (const index of objects.filter((object) => object.type === 'index')) {
    lines.push(`${index.sql.trim()};`);
  }
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  lines.push(`PRAGMA user_version = ${version};`, '');
  return lines.join('\n');
}

mkdirSync(out, { recursive: true });

if (args.repo) {
  const legacy = new DatabaseSync(':memory:');
  buildLegacy(legacy);
  writeFileSync(join(out, 'legacy-disbox.sql'), dump(legacy, "Base de Disbox d'origine (schéma de upstream/server/disbox-file.js)"));
  legacy.close();

  const plain = new DatabaseSync(':memory:');
  await buildV2(plain, args.repo);
  writeFileSync(join(out, 'v2-plain.sql'), dump(plain, 'Base Disbox v2 en clair (code de main, dc2389a)'));
  plain.close();
}

if (args['repo-v3']) {
  const { db, expected } = await buildV8(args['repo-v3']);
  writeFileSync(join(out, 'v8-encrypted.sql'), dump(db, 'Base Disbox 3.0.0 chiffrée, schéma 8 (code du commit 1325587), clé maîtresse de test'));
  writeFileSync(join(out, 'v8-encrypted.json'), `${JSON.stringify(expected, null, 2)}\n`);
  const backup = await backupV8(args['repo-v3'], db);
  writeFileSync(join(out, 'v8-backup.txt'), `${backup.toString('base64').replace(/.{1,120}/g, '$&\n').trimEnd()}\n`);
  db.close();
}

console.log(`Fixtures écrites dans ${out}`);
