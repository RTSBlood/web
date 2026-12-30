import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { parseChunkList, type DriveSummary, type FileDetail, type FileEntry, type MigrationBackup } from '@disbox/shared';
import { isSealedField } from '../src/crypto/envelope.ts';
import { hasKeyring } from '../src/crypto/keyring.ts';
import { MasterKeyError } from '../src/crypto/master-key.ts';
import { MigrationError, SCHEMA_VERSION, openDatabase, schemaVersion, type MigrationReport } from '../src/db.ts';
import type { SealResult } from '../src/encrypt-database.ts';
import { silentLogger } from '../src/logger.ts';
import { openStore } from '../src/store.ts';
import { MASTER_KEY, TEST_KDF, startServer, testConfig, testKeys, type TestServer } from './helpers.ts';
import { snapshotFile } from './migration-helpers.ts';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const WEBHOOK_TOKENS = ['faux_jeton_disque_A_', 'faux_jeton_disque_B_', 'faux_jeton_disque_C_'];

interface PlainFile {
  readonly id: number;
  readonly user_id: string;
  readonly parent_id: number | null;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly status: string;
  readonly content: string | null;
  readonly source: string | null;
}

/** Ce que la v2 renverrait : lu directement dans une base v2 en clair. */
function plainView(path: string): { drives: Record<string, unknown>[]; files: PlainFile[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      drives:
        db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'drives'").get() === undefined
          ? []
          : (db.prepare('SELECT id, name, webhook_url, chunk_size FROM drives ORDER BY created_at').all()),
      files: db.prepare('SELECT * FROM files ORDER BY id').all() as unknown as PlainFile[],
    };
  } finally {
    db.close();
  }
}

describe('migration vers le chiffrement au repos (v3)', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  const fixtureFile = (fixture: string): { dir: string; path: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-v3-'));
    dirs.push(dir);
    const path = join(dir, 'disbox.db');
    const db = new DatabaseSync(path);
    db.exec(readFileSync(new URL(fixture, FIXTURES), 'utf8'));
    db.close();
    return { dir, path };
  };

  const serverOn = (path: string, secret = MASTER_KEY): Promise<TestServer> =>
    startServer({ store: openDatabase(path, { keys: testKeys(secret) }) });

  async function apiJson<T>(server: TestServer, path: string): Promise<T> {
    const response = await server.request(path);
    assert.equal(response.status, 200, `${path} : ${await response.clone().text()}`);
    return (await response.json()) as T;
  }

  /** Aucun nom, aucun webhook, aucune liste de morceaux ne doit rester lisible dans le fichier. */
  function assertNothingInClear(path: string, plain: { files: PlainFile[] }): void {
    const dump = snapshotFile(path);
    for (const token of WEBHOOK_TOKENS) {
      assert.ok(!dump.includes(token), `jeton ${token} en clair`);
    }
    for (const file of plain.files) {
      if (typeof file.name === 'string' && file.name.length >= 6) {
        assert.ok(!dump.includes(JSON.stringify(file.name).slice(1, -1)), `nom « ${file.name} » en clair`);
      }
    }
    assert.ok(!dump.includes('130000000000'), 'identifiant de message en clair');
  }

  it('v2 en clair → v3 : mêmes disques, même arborescence, mêmes noms, mêmes morceaux', async () => {
    const { dir, path } = fixtureFile('v2-plain.sql');
    const before = plainView(path);
    const reports: MigrationReport[] = [];
    const store = openDatabase(path, { keys: testKeys(), onMigrated: (report) => reports.push(report) });
    assert.equal(schemaVersion(store.db), SCHEMA_VERSION);
    assert.equal(reports[0]?.from, 2);
    assert.ok(reports[0]?.backupPath && existsSync(reports[0].backupPath), 'copie de sécurité');
    assert.ok(hasKeyring(store.db));
    store.db.close();
    assertNothingInClear(path, before);

    const server = await serverOn(path);
    try {
      await server.login();
      const { drives } = await apiJson<{ drives: DriveSummary[] }>(server, '/api/drives');
      assert.deepEqual(
        drives.map((drive) => ({ id: drive.id, name: drive.name, chunk_size: drive.chunkSize })),
        before.drives.map((drive) => ({ id: drive.id, name: drive.name, chunk_size: drive.chunk_size })),
      );
      for (const drive of before.drives) {
        const driveId = String(drive.id);
        const { webhookUrl } = await apiJson<{ webhookUrl: string }>(server, `/api/drives/${driveId}/credentials`);
        assert.equal(webhookUrl, drive.webhook_url);
        const { files } = await apiJson<{ files: FileEntry[] }>(server, `/api/drives/${driveId}/files`);
        // Les suppressions interrompues de la v2 passent à la corbeille, en attente de purge.
        const expected = before.files.filter((file) => file.user_id === driveId && file.status !== 'deleting');
        const interrupted = before.files.filter((file) => file.user_id === driveId && file.status === 'deleting');
        const { items } = await apiJson<{ items: { name: string; purging: boolean }[] }>(server, `/api/drives/${driveId}/trash`);
        assert.deepEqual(
          items.map((item) => [item.name, item.purging]),
          interrupted.map((file) => [file.name, true]),
        );
        assert.deepEqual(
          files.map((file) => [file.id, file.parentId, file.name, file.type, file.size, file.status]).sort(),
          expected.map((file) => [file.id, file.parent_id, file.name, file.type, file.size, file.status]).sort(),
        );
        for (const file of expected.filter((entry) => entry.type === 'file')) {
          const { file: detail } = await apiJson<{ file: FileDetail }>(server, `/api/drives/${driveId}/files/${file.id}`);
          assert.deepEqual(detail.chunks, parseChunkList(file.content).chunks, `morceaux de ${file.name}`);
          assert.deepEqual(detail.source, file.source === null ? null : JSON.parse(file.source));
          // Les champs de la v2 se retrouvent tels quels.
          const raw = file.content === null ? [] : (JSON.parse(file.content) as { chunks?: { m: string; s?: number }[] });
          const ids = Array.isArray(raw) ? (raw as string[]) : (raw.chunks ?? []).map((chunk) => chunk.m);
          assert.deepEqual(detail.chunks.map((chunk) => chunk.messageId), ids);
        }
      }
    } finally {
      await server.close();
    }

    // Redémarrage : plus rien à migrer, la base ne bouge pas.
    const stable = snapshotFile(path);
    const again: MigrationReport[] = [];
    openDatabase(path, { keys: testKeys(), onMigrated: (report) => again.push(report) }).db.close();
    assert.equal(again.length, 0);
    assert.equal(snapshotFile(path), stable);
    assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  });

  it("base d'origine → v3 : arborescence réparée et chiffrée, disques retrouvés en les réajoutant", async () => {
    const { path } = fixtureFile('legacy-disbox.sql');
    const legacy = plainView(path);
    const store = openDatabase(path, { keys: testKeys() });
    const count = store.db.prepare('SELECT count(*) AS n FROM files').get() as { n: number };
    assert.equal(count.n, 24);
    store.db.close();
    assertNothingInClear(path, legacy);

    const server = await serverOn(path);
    try {
      await server.login();
      // Le disque B était indexé sous discordapp.com : il retrouve ses fichiers une fois ajouté.
      const add = await server.request('/api/drives', {
        method: 'POST',
        json: { webhookUrl: `https://discord.com/api/webhooks/222222222222222222/faux_jeton_disque_B_${'b'.repeat(48)}` },
      });
      assert.equal(add.status, 201);
      const { drive } = (await add.json()) as { drive: DriveSummary };
      const { files } = await apiJson<{ files: FileEntry[] }>(server, `/api/drives/${drive.id}/files`);
      assert.deepEqual(files.map((file) => file.name).sort(), ['Musique 🎵', 'morceau.flac', 'readme.md']);
      const flac = files.find((file) => file.name === 'morceau.flac');
      const { file: detail } = await apiJson<{ file: FileDetail }>(server, `/api/drives/${drive.id}/files/${flac?.id}`);
      assert.equal(detail.chunks.length, 5);

      const addA = await server.request('/api/drives', {
        method: 'POST',
        json: { webhookUrl: `https://discord.com/api/webhooks/111111111111111111/faux_jeton_disque_A_${'a'.repeat(48)}` },
      });
      const driveA = ((await addA.json()) as { drive: DriveSummary }).drive;
      const listA = (await apiJson<{ files: FileEntry[] }>(server, `/api/drives/${driveA.id}/files`)).files;
      const names = new Set(listA.map((file) => file.name));
      for (const expected of ['Documents', 'Photos été 2024 🌞', 'notes.txt', 'notes (1).txt', 'sans-nom-17', 'a_b avec barre', 'Café.txt', 'espaces autour']) {
        assert.ok(names.has(expected), `« ${expected} » présent`);
      }
      // L'unicité des noms tient toujours, sur les noms chiffrés.
      const docs = listA.find((file) => file.name === 'Documents');
      const duplicate = await server.request(`/api/drives/${driveA.id}/files`, {
        method: 'POST',
        json: { parentId: docs?.id, name: 'notes.txt', type: 'file' },
      });
      assert.equal(duplicate.status, 409);
    } finally {
      await server.close();
    }
  });

  it('chiffre les valeurs en clair glissées dans une base déjà en v3', async () => {
    const { path } = fixtureFile('v2-plain.sql');
    openDatabase(path, { keys: testKeys() }).db.close();
    // Ce que ferait une ancienne version lancée par erreur sur la base chiffrée.
    const db = new DatabaseSync(path);
    db.prepare("UPDATE drives SET name = 'Nom en clair' WHERE id = (SELECT min(id) FROM drives)").run();
    db.prepare(
      `INSERT INTO files (id, user_id, parent_id, name, type, size, content, status, created_at, updated_at)
       SELECT 1000, user_id, NULL, 'ajouté par la v2.txt', 'file', 5, '{"v":2,"chunks":[{"m":"1399999999999999999","s":5}]}', 'complete', 'x', 'x'
       FROM files WHERE id = 26`,
    ).run();
    db.prepare("UPDATE files SET name = 'Projets' WHERE id = 30").run();
    db.close();

    const repaired: SealResult[] = [];
    const store = openDatabase(path, { keys: testKeys(), onRepaired: (result) => repaired.push(result) });
    assert.equal(repaired.length, 1);
    assert.equal(repaired[0]?.encrypted, 4);
    assert.equal(repaired[0]?.renamed, 0);
    const rows = store.db.prepare('SELECT name, content, name_hmac FROM files WHERE id IN (30, 1000)').all() as Record<string, string>[];
    for (const row of rows) {
      assert.ok(isSealedField(row.name ?? ''));
      assert.ok(row.name_hmac);
    }
    store.db.close();

    const server = await serverOn(path);
    try {
      await server.login();
      const { drives } = await apiJson<{ drives: DriveSummary[] }>(server, '/api/drives');
      assert.ok(drives.some((drive) => drive.name === 'Nom en clair'));
      const driveC = drives.find((drive) => drive.name.startsWith('Été'));
      const { file } = await apiJson<{ file: FileDetail }>(server, `/api/drives/${driveC?.id}/files/1000`);
      assert.equal(file.name, 'ajouté par la v2.txt');
      assert.equal(file.chunks[0]?.messageId, '1399999999999999999');
    } finally {
      await server.close();
    }
  });

  it('refuse une clé maîtresse incorrecte sans rien modifier, copie comprise', () => {
    const { dir, path } = fixtureFile('v2-plain.sql');
    openDatabase(path, { keys: testKeys() }).db.close();
    rmSync(join(dir, 'backups'), { recursive: true });
    const before = snapshotFile(path);
    assert.throws(() => openDatabase(path, { keys: testKeys('une-tout-autre-cle-maitresse-de-test-0000') }), (error: unknown) => {
      assert.ok(error instanceof MasterKeyError);
      assert.match(error.message, /Clé maîtresse incorrecte/);
      return true;
    });
    assert.equal(snapshotFile(path), before);
    assert.equal(existsSync(join(dir, 'backups')), false);
  });

  it('recrée une installation vide verrouillée par une autre clé (clé générée avant DISBOX_MASTER_KEY)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-v3-'));
    dirs.push(dir);
    const config = testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') });
    const first = openStore(config, { env: {}, logger: silentLogger, kdf: TEST_KDF });
    assert.equal(first.keySource, 'generated');
    first.db.close();

    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => warnings.push(message) };
    const second = openStore(config, { env: { DISBOX_MASTER_KEY: MASTER_KEY }, logger, kdf: TEST_KDF });
    assert.equal(second.keySource, 'env');
    assert.equal(schemaVersion(second.db), SCHEMA_VERSION);
    second.db.close();
    const aside = readdirSync(join(dir, 'backups'));
    assert.equal(aside.length, 1);
    assert.match(aside[0] ?? '', /^disbox-avant-changement-de-cle-[\d-]+\.db$/);
    assert.ok(warnings.some((message) => /mise de côté/.test(message)));

    // La base recréée s'ouvre ensuite normalement avec cette clé.
    openStore(config, { env: { DISBOX_MASTER_KEY: MASTER_KEY }, logger: silentLogger, kdf: TEST_KDF }).db.close();
    assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  });

  it('refuse de démarrer sans clé quand la base a un trousseau, sans rien modifier', () => {
    const { dir, path } = fixtureFile('v2-plain.sql');
    const config = testConfig({ dataDir: dir, databasePath: path });
    const first = openStore(config, { env: { DISBOX_MASTER_KEY: MASTER_KEY }, logger: silentLogger, kdf: TEST_KDF });
    assert.equal(first.keySource, 'env');
    first.db.close();
    const before = snapshotFile(path);
    assert.throws(() => openStore(config, { env: {}, logger: silentLogger, kdf: TEST_KDF }), /aucune clé maîtresse/);
    assert.equal(snapshotFile(path), before);
    assert.equal(existsSync(join(dir, 'master-key')), false, 'aucune clé générée');
  });

  it('génère une clé dans le dossier de données pour une base v2 sans clé fournie (mise à jour Docker sans étape manuelle)', () => {
    const { dir, path } = fixtureFile('v2-plain.sql');
    const config = testConfig({ dataDir: dir, databasePath: path });
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => warnings.push(message) };
    const store = openStore(config, { env: {}, logger, kdf: TEST_KDF });
    assert.equal(store.keySource, 'generated');
    assert.equal(schemaVersion(store.db), SCHEMA_VERSION);
    store.db.close();
    assert.ok(existsSync(join(dir, 'master-key')));
    assert.ok(warnings.some((message) => /générée automatiquement/.test(message)));
    assert.ok(warnings.some((message) => /n'est pas chiffrée/.test(message)), 'avertissement sur la copie');
    // Redémarrage : la clé du dossier de données est relue, avertissement à chaque fois.
    const again = openStore(config, { env: {}, logger, kdf: TEST_KDF });
    assert.equal(again.keySource, 'data-dir');
    again.db.close();
  });

  for (const fixture of ['legacy-disbox.sql', 'v2-plain.sql']) {
    it(`annule tout le chiffrement sur une panne au milieu (${fixture})`, () => {
      const { dir, path } = fixtureFile(fixture);
      const before = snapshotFile(path);
      assert.throws(() => openDatabase(path, { keys: testKeys(), faultAfter: 20 }), (error: unknown) => {
        assert.ok(error instanceof MigrationError);
        assert.match(error.message, /panne simulée/);
        return true;
      });
      assert.equal(snapshotFile(path), before, 'base identique, sans trousseau');
      assert.equal(readdirSync(join(dir, 'backups')).length, 1, 'copie de sécurité présente');
      // Le démarrage suivant migre normalement.
      const store = openDatabase(path, { keys: testKeys() });
      assert.equal(schemaVersion(store.db), SCHEMA_VERSION);
      store.db.close();
    });
  }
});

describe('copies d’avant migration (Paramètres)', () => {
  it('liste et supprime les copies, et rien d’autre', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-copies-'));
    try {
      const path = join(dir, 'disbox.db');
      const db = new DatabaseSync(path);
      db.exec(readFileSync(new URL('v2-plain.sql', FIXTURES), 'utf8'));
      db.close();
      const server = await startServer({
        store: openDatabase(path, { keys: testKeys() }),
        config: testConfig({ dataDir: dir, databasePath: path }),
      });
      try {
        await server.login();
        const { files } = (await (await server.request('/api/migration-backups')).json()) as { files: MigrationBackup[] };
        assert.equal(files.length, 1);
        assert.equal(files[0]?.encrypted, false, 'copie d’une base v2 : en clair');
        assert.match(files[0]?.name ?? '', /^disbox-avant-v\d+-\d{8}-\d{6}\.db$/);
        assert.ok((files[0]?.size ?? 0) > 0);
        assert.equal((await server.request('/api/migration-backups/..%2Fdisbox.db', { method: 'DELETE' })).status, 404, 'hors du dossier : refusé');
        assert.equal((await server.request(`/api/migration-backups/${files[0]?.name}`, { method: 'DELETE' })).status, 204);
        assert.deepEqual(readdirSync(join(dir, 'backups')), []);
        assert.ok(existsSync(path), 'la base, elle, reste');
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
