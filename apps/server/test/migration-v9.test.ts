import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { MigrationBackup } from '@disbox/shared';
import { rewrapKeyring } from '../src/crypto/keyring.ts';
import { MasterKeyError } from '../src/crypto/master-key.ts';
import { MigrationError, openDatabase, schemaVersion, type MigrationReport } from '../src/db.ts';
import { assertFixtureContent, encryptedFixtureFile } from './encrypted-fixture.ts';
import { silentLogger } from '../src/logger.ts';
import { openStore } from '../src/store.ts';
import { MASTER_KEY, TEST_KDF, startServer, testConfig, testKeys } from './helpers.ts';
import { rawBytes, snapshotFile } from './migration-helpers.ts';

describe('mise à jour d’une base chiffrée de Disbox 3.0 (schéma 8 → 9)', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('garde le même contenu, avec une copie de sécurité, et ne migre qu’une fois', async () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    const before = snapshotFile(path);
    const reports: MigrationReport[] = [];
    const onMigrated = (report: MigrationReport): void => void reports.push(report);
    openDatabase(path, { keys: testKeys(), onMigrated }).db.close();
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.from, 8);
    assert.equal(reports[0]?.to, 9);
    assert.deepEqual(reports[0]?.warnings, []);
    assert.ok(reports[0]?.backupPath && existsSync(reports[0].backupPath), 'copie de sécurité');
    assert.equal(snapshotFile(reports[0].backupPath), before, 'copie identique à la base d’avant');

    const server = await startServer({ store: openDatabase(path, { keys: testKeys(), onMigrated }) });
    try {
      assert.equal(schemaVersion(server.db), 9);
      await server.login();
      await assertFixtureContent(server);
    } finally {
      await server.close();
    }
    assert.equal(reports.length, 1, 'redémarrage sans nouvelle migration');
    assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  });

  const MARKER = 'valeur-supprimee-avant-la-mise-a-jour';
  /** Laisse dans les pages libres du fichier une valeur supprimée avant la mise à jour. */
  const leaveRemains = (path: string): void => {
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA secure_delete = OFF; CREATE TABLE reste (texte TEXT); INSERT INTO reste VALUES ('${MARKER}'); DROP TABLE reste;`);
    db.close();
    assert.ok(rawBytes(path).includes(MARKER), 'présente dans les octets avant la mise à jour');
  };

  it('réécrit le fichier de la base : rien de ce qui a été supprimé n’y reste', () => {
    const { path } = encryptedFixtureFile(dirs);
    leaveRemains(path);
    openDatabase(path, { keys: testKeys() }).db.close();
    assert.ok(!rawBytes(path).includes(MARKER));

    // Ensuite, ce qui est supprimé est effacé au fur et à mesure.
    const later = 'valeur-supprimee-apres-la-mise-a-jour';
    const db = openDatabase(path, { keys: testKeys() }).db;
    db.prepare("INSERT INTO settings (key, value) VALUES ('essai', ?)").run(later);
    db.exec("DELETE FROM settings WHERE key = 'essai'");
    db.close();
    assert.ok(!rawBytes(path).includes(later));
  });

  it('signale une réécriture impossible sans arrêter le serveur, et réessaie au démarrage suivant', async () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    leaveRemains(path);
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
    const rewrite = (): void => {
      throw new Error('database or disk is full');
    };
    const config = testConfig({ dataDir: dir, databasePath: path });
    const store = openStore(config, { env: { DISBOX_MASTER_KEY: MASTER_KEY }, logger, kdf: TEST_KDF, rewrite });
    assert.ok(warnings.some((message) => /réécriture.*database or disk is full/.test(message)));
    const server = await startServer({ store, config });
    try {
      assert.equal(schemaVersion(server.db), 9);
      await server.login();
      await assertFixtureContent(server);
    } finally {
      await server.close();
    }
    openDatabase(path, { keys: testKeys() }).db.close();
    assert.ok(!rawBytes(path).includes(MARKER), 'réécrite au démarrage suivant');
    const attempts: number[] = [];
    openDatabase(path, { keys: testKeys(), rewrite: () => void attempts.push(1) }).db.close();
    assert.deepEqual(attempts, [], 'une seule fois');
  });

  it('annonce une copie d’avant migration chiffrée comme la base', async () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    const config = testConfig({ dataDir: dir, databasePath: path });
    const lines: string[] = [];
    const logger = { ...silentLogger, info: (message: string) => void lines.push(message), warn: (message: string) => void lines.push(message) };
    const store = openStore(config, { env: { DISBOX_MASTER_KEY: MASTER_KEY }, logger, kdf: TEST_KDF });
    const copy = lines.find((line) => line.startsWith('Copie de la base d'));
    assert.match(copy ?? '', /chiffrée comme la base dont elle vient/);
    assert.doesNotMatch(copy ?? '', /en clair/);
    const server = await startServer({ store, config });
    try {
      await server.login();
      const { files } = (await (await server.request('/api/migration-backups')).json()) as { files: MigrationBackup[] };
      assert.deepEqual(files.map((file) => file.encrypted), [true]);
    } finally {
      await server.close();
    }
  });

  it('annule tout sur une panne au milieu, puis migre au démarrage suivant', () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    const before = snapshotFile(path);
    assert.throws(() => openDatabase(path, { keys: testKeys(), faultAfter: 0 }), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.match(error.message, /étape 9.*panne simulée/);
      return true;
    });
    assert.equal(snapshotFile(path), before, 'base identique');
    assert.equal(readdirSync(join(dir, 'backups')).length, 1, 'copie de sécurité présente');
    const { db } = openDatabase(path, { keys: testKeys() });
    assert.equal(schemaVersion(db), 9);
    db.close();
  });

  it('refuse une clé maîtresse incorrecte sans rien modifier', () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    const before = snapshotFile(path);
    assert.throws(() => openDatabase(path, { keys: testKeys('une-tout-autre-cle-maitresse-de-test-0000') }), /Clé maîtresse incorrecte/);
    assert.equal(snapshotFile(path), before);
    assert.equal(existsSync(join(dir, 'backups')), false);
  });

  it('accepte une base dont la clé maîtresse a été changée juste avant la mise à jour', () => {
    const { path } = encryptedFixtureFile(dirs);
    const next = 'nouvelle-cle-maitresse-de-test-0123456789-abc';
    const db = new DatabaseSync(path);
    rewrapKeyring(db, Buffer.from(MASTER_KEY), Buffer.from(next), TEST_KDF);
    db.close();
    openDatabase(path, { keys: testKeys(next) }).db.close();
    assert.throws(() => openDatabase(path, { keys: testKeys() }), /Clé maîtresse incorrecte/);
  });

  it('authentifie le trousseau : une ligne modifiée ensuite n’ouvre plus la base', () => {
    const { path } = encryptedFixtureFile(dirs);
    openDatabase(path, { keys: testKeys() }).db.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE keyring SET created_at = '2020-01-01T00:00:00.000Z'");
    db.close();
    assert.throws(() => openDatabase(path, { keys: testKeys() }), (error: unknown) => {
      assert.ok(error instanceof MasterKeyError);
      assert.match(error.message, /Trousseau altéré/);
      return true;
    });
  });

  it('refuse une base chiffrée dont le trousseau a disparu, sans en créer un autre', () => {
    for (const statement of ['DELETE FROM keyring', 'DROP TABLE keyring']) {
      const { path } = encryptedFixtureFile(dirs);
      openDatabase(path, { keys: testKeys() }).db.close();
      const db = new DatabaseSync(path);
      db.exec(statement);
      db.close();
      const before = snapshotFile(path);
      assert.throws(() => openDatabase(path, { keys: testKeys() }), (error: unknown) => {
        assert.ok(error instanceof MigrationError);
        assert.match(error.message, /trousseau.*remettez une copie saine/s);
        return true;
      });
      assert.equal(snapshotFile(path), before);
    }
  });

  it('refuse une base dont le schéma annoncé ne correspond pas à son trousseau', () => {
    const { path } = encryptedFixtureFile(dirs);
    // Trousseau d'avant la migration dans une base au schéma courant.
    let db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 9');
    db.close();
    assert.throws(() => openDatabase(path, { keys: testKeys() }), /Trousseau altéré/);

    // Trousseau authentifié dans une base qui se dit plus ancienne.
    db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 8');
    db.close();
    openDatabase(path, { keys: testKeys() }).db.close();
    for (const version of [8, 2]) {
      db = new DatabaseSync(path);
      db.exec(`PRAGMA user_version = ${version}`);
      db.close();
      const before = snapshotFile(path);
      assert.throws(() => openDatabase(path, { keys: testKeys() }), /incohérente/, `schéma ${version}`);
      assert.equal(snapshotFile(path), before);
    }
  });
});
