import assert from 'node:assert/strict';
import { createHash, createPrivateKey } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { BackupOverview, DriveSummary, PasskeyOverview, RestoreSummary, TrashItem } from '@disbox/shared';
import { formatManifest } from '../src/backup.ts';
import { encryptBackup, exportKeyring, readBackupHeader } from '../src/crypto/backup-format.ts';
import { SCHEMA_VERSION, openDatabase } from '../src/db.ts';
import { restoreCommand } from '../src/restore-command.ts';
import { ENCRYPTED_FIXTURE, assertFixtureContent, encryptedFixtureFile, oldFormatBackup } from './encrypted-fixture.ts';
import { FakeDiscord } from './fake-discord.ts';
import { MASTER_KEY, TEST_KDF, TestBrowser, WEBHOOK_ID, WEBHOOK_TOKEN, startServer, testConfig, testKeys, type TestServer } from './helpers.ts';
import { snapshotFile } from './migration-helpers.ts';
import { SoftwareAuthenticator } from './software-authenticator.ts';

const KEY = Buffer.from(MASTER_KEY);
const CREATED_AT = '2026-12-20T12:00:00.000Z';
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

async function json<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const settled = await response;
  assert.equal(settled.status, status, await settled.clone().text());
  return (await settled.json()) as T;
}

const errorOf = async (response: Response | Promise<Response>, status: number): Promise<string> =>
  (await json<{ error: { message: string } }>(response, status)).error.message;

/** Dépose une sauvegarde et son manifeste dans le salon ; renvoie l'identifiant du manifeste. */
function publish(discord: FakeDiscord, data: Buffer): string {
  const part = discord.attach(data, 'sauvegarde.bin');
  const { header } = readBackupHeader(data);
  return discord.post(
    formatManifest({
      format: 'disbox-backup',
      version: 1,
      createdAt: header.createdAt,
      app: header.app,
      schema: header.schema,
      size: data.length,
      sha256: sha256(data),
      parts: [{ m: part.id, s: data.length, h: part.sha256 }],
      previous: null,
    }),
  );
}

describe('restauration d’une sauvegarde', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  const newDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-restauration-'));
    dirs.push(dir);
    return dir;
  };

  /** Sauvegarde authentique de la base de référence ; `edit` modifie l'instantané avant le chiffrement. */
  function makeBackup(edit: (db: DatabaseSync) => void = () => {}): Buffer {
    const { dir, path } = encryptedFixtureFile(dirs);
    const { db, cipher } = openDatabase(path, { keys: testKeys() });
    const copy = join(dir, 'instantane.db');
    db.prepare('VACUUM INTO ?').run(copy);
    const keyring = exportKeyring(db);
    const { backupIdentity: identity } = cipher;
    assert.ok(identity);
    db.close();
    const snapshot = new DatabaseSync(copy);
    edit(snapshot);
    snapshot.close();
    return encryptBackup(readFileSync(copy), { app: '3.1.0', schema: SCHEMA_VERSION, createdAt: CREATED_AT }, identity, keyring);
  }

  /** Installation neuve, vide, qui a la clé maîtresse de l'installation d'origine. */
  async function emptyInstance(discord: FakeDiscord, options: { backupKeep?: number } = {}) {
    const dir = newDir();
    const path = join(dir, 'disbox.db');
    const server = await startServer({
      fetch: discord.fetch,
      store: openDatabase(path, { keys: testKeys() }),
      config: { ...testConfig({ dataDir: dir, databasePath: path }), backupIntervalHours: 0, ...options },
      masterKey: KEY,
    });
    await server.login();
    const preview = (body: object): Promise<Response> => server.request('/api/restore/preview', { method: 'POST', json: { webhookUrl: discord.url, ...body } });
    const restore = (body: object): Promise<Response> => server.request('/api/restore', { method: 'POST', json: { webhookUrl: discord.url, ...body } });
    return { server, dir, preview, restore };
  }

  const drivesOf = async (server: TestServer): Promise<DriveSummary[]> => (await json<{ drives: DriveSummary[] }>(server.request('/api/drives'))).drives;

  it('montre d’abord un résumé, sans rien modifier, puis restaure la sauvegarde confirmée', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const data = makeBackup();
    const manifestId = publish(discord, data);
    const { server, dir, preview, restore } = await emptyInstance(discord);
    try {
      const { summary } = await json<{ summary: RestoreSummary }>(preview({ manifestId }));
      assert.equal(summary.manifestId, manifestId);
      assert.equal(summary.sha256, sha256(data));
      assert.equal(summary.createdAt, CREATED_AT);
      assert.deepEqual(summary.drives.map((drive) => drive.name), ENCRYPTED_FIXTURE.drives.map((drive) => drive.name));
      assert.equal(summary.files, ENCRYPTED_FIXTURE.drives.flatMap((drive) => drive.files).filter((file) => file.type === 'file').length);
      assert.deepEqual(summary.passkeys.map((passkey) => passkey.name), [ENCRYPTED_FIXTURE.passkey.name]);
      assert.deepEqual(await drivesOf(server), [], 'rien n’est restauré par le résumé');
      assert.deepEqual(readdirSync(join(dir, 'tmp')), [], 'fichier temporaire effacé');

      assert.equal((await restore({ manifestId })).status, 400, 'sans confirmation');
      assert.equal((await preview({ manifestId: '123' })).status, 400, 'identifiant mal formé : pas de repli sur la dernière');
      assert.match(await errorOf(restore({ manifestId, sha256: 'a'.repeat(64), keepPasskeys: false }), 409), /changé/);
      assert.deepEqual(await drivesOf(server), []);

      await json(restore({ manifestId, sha256: summary.sha256, keepPasskeys: false }));
      await assertFixtureContent(server);
      assert.deepEqual(readdirSync(join(dir, 'tmp')), []);
      assert.equal((await restore({ manifestId, sha256: summary.sha256, keepPasskeys: false })).status, 409, 'l’installation n’est plus vide');
    } finally {
      await server.close();
    }
  });

  it('ne reprend les clés d’accès qu’avec un accord explicite', async () => {
    for (const keepPasskeys of [false, true]) {
      const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
      const data = makeBackup();
      const manifestId = publish(discord, data);
      const { server, restore } = await emptyInstance(discord);
      try {
        await json(restore({ manifestId, sha256: sha256(data), keepPasskeys }));
        const { passkeys, reviewNeeded } = await json<PasskeyOverview>(server.request('/api/passkeys'));
        assert.equal(passkeys.length, keepPasskeys ? 1 : 0);
        assert.equal(reviewNeeded, keepPasskeys, 'liste à relire');
        const browser = new TestBrowser(server);
        const options = await browser.request('/api/session/passkey/options', { method: 'POST' });
        assert.equal(options.status, keepPasskeys ? 200 : 404);
        if (keepPasskeys) {
          const { id, privateKey } = ENCRYPTED_FIXTURE.passkey;
          const key = new SoftwareAuthenticator({ credential: { id, privateKey: createPrivateKey({ key: privateKey, format: 'jwk' }) } });
          const { challenge } = (await options.json()) as { challenge: string };
          const response = key.authenticate({ challenge, rpID: '127.0.0.1', origin: server.url });
          assert.equal((await browser.request('/api/session/passkey', { method: 'POST', json: { response } })).status, 204);
        }
      } finally {
        await server.close();
      }
    }
  });

  const unexpected: Record<string, { sql: string; named: RegExp }> = {
    'un déclencheur': { sql: "CREATE TRIGGER surprise AFTER INSERT ON files BEGIN DELETE FROM settings WHERE key = 'x'; END", named: /surprise/ },
    'une vue': { sql: 'CREATE VIEW surprise AS SELECT 1 AS x', named: /surprise/ },
    'une table de plus': { sql: 'CREATE TABLE surprise (x)', named: /surprise/ },
    'une table modifiée': { sql: 'ALTER TABLE settings ADD COLUMN surprise TEXT', named: /settings/ },
    'un index manquant': { sql: 'DROP INDEX files_in_trash', named: /files_in_trash/ },
  };
  for (const [label, { sql, named }] of Object.entries(unexpected)) {
    it(`refuse une base au schéma inattendu (${label}) et laisse la base en service intacte`, async () => {
      const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
      const data = makeBackup((db) => db.exec(sql));
      const manifestId = publish(discord, data);
      const { server, preview, restore } = await emptyInstance(discord);
      try {
        for (const attempt of [preview({ manifestId }), restore({ manifestId, sha256: sha256(data), keepPasskeys: true })]) {
          const message = await errorOf(attempt, 409);
          assert.match(message, named);
          assert.match(message, /schéma inattendu/);
        }
        assert.deepEqual(await drivesOf(server), []);
      } finally {
        await server.close();
      }
    });
  }

  it('ouvre le trousseau de la sauvegarde avant de toucher à la base en service', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const data = makeBackup((db) => db.exec("UPDATE keyring SET created_at = '2020-01-01T00:00:00.000Z'"));
    const manifestId = publish(discord, data);
    const { server, dir, restore } = await emptyInstance(discord);
    try {
      const added = await json<{ sessions: unknown[] }>(server.request('/api/sessions'));
      assert.match(await errorOf(restore({ manifestId, sha256: sha256(data), keepPasskeys: false }), 409), /Trousseau altéré/);
      assert.deepEqual(await json(server.request('/api/sessions')), added, 'session et base inchangées');
      assert.deepEqual(readdirSync(join(dir, 'tmp')), []);
      // L'installation fonctionne toujours, et une sauvegarde saine se restaure ensuite.
      const healthy = makeBackup();
      const healthyId = publish(discord, healthy);
      await json(restore({ manifestId: healthyId, sha256: sha256(healthy), keepPasskeys: false }));
      await assertFixtureContent(server);
    } finally {
      await server.close();
    }
  });

  it('dit ce qui manque sur Discord : le manifeste ou une partie de la sauvegarde', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, makeBackup());
    const { server, preview } = await emptyInstance(discord);
    try {
      assert.match(await errorOf(preview({ manifestId: '1999999999999999999' }), 404), /manifeste 1999999999999999999 est introuvable/);
      const part = [...discord.messages.keys()].find((id) => id !== manifestId) ?? '';
      discord.messages.delete(part);
      assert.match(await errorOf(preview({ manifestId }), 502), /Partie 1 de la sauvegarde introuvable/);
      discord.name = `Disbox · ${part}`;
      assert.match(await errorOf(preview({}), 404), /notée dans le nom du webhook/);
    } finally {
      await server.close();
    }
  });

  it('refuse l’ancien format et nomme la commande qui le lit', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, oldFormatBackup());
    const { server, preview } = await emptyInstance(discord);
    try {
      const message = await errorOf(preview({ manifestId }), 409);
      assert.match(message, /ancien format/);
      assert.match(message, /npm run restore.*--webhook-file=webhook\.txt --allow-old-format/);
      assert.deepEqual(await drivesOf(server), []);
    } finally {
      await server.close();
    }
  });

  it('en ligne de commande, demande d’arrêter Disbox avant de remplacer sa base', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, makeBackup());
    const { dir, path } = encryptedFixtureFile(dirs);
    const running = openDatabase(path, { keys: testKeys() });
    const before = snapshotFile(path);
    const run = (): Promise<number | null> =>
      restoreCommand({
        args: [discord.url, `--manifest=${manifestId}`, '--confirm', '--force'],
        env: { DISBOX_MASTER_KEY: MASTER_KEY },
        config: testConfig({ dataDir: dir, databasePath: path }),
        fetch: discord.fetch,
        kdf: TEST_KDF,
        log: () => undefined,
      });
    await assert.rejects(run(), /arrêtez Disbox/);
    assert.equal(snapshotFile(path), before);
    running.db.close();
    assert.equal(await run(), 2);
  });

  it('en ligne de commande, met de côté une base abîmée avant de la remplacer', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, makeBackup());
    const garbage = Buffer.alloc(8192, 'x');
    const partial = (path: string): void => {
      // En-tête et schéma lisibles, mais le reste des pages est abîmé.
      const bytes = readFileSync(path);
      bytes.fill(0xff, 5 * 4096);
      writeFileSync(path, bytes);
    };
    for (const spoil of [(path: string) => writeFileSync(path, garbage), partial]) {
      const { dir, path } = encryptedFixtureFile(dirs);
      openDatabase(path, { keys: testKeys() }).db.close();
      rmSync(join(dir, 'backups'), { recursive: true });
      spoil(path);
      const before = readFileSync(path);
      const lines: string[] = [];
      const run = (...extra: string[]): Promise<number | null> =>
        restoreCommand({
          args: [discord.url, `--manifest=${manifestId}`, ...extra],
          env: { DISBOX_MASTER_KEY: MASTER_KEY },
          config: testConfig({ dataDir: dir, databasePath: path }),
          fetch: discord.fetch,
          kdf: TEST_KDF,
          log: (line) => void lines.push(line),
        });
      assert.equal(await run(), null, 'le résumé se lit sans la base actuelle');
      await assert.rejects(run('--confirm'), /--force/);
      assert.deepEqual(readFileSync(path), before);
      assert.equal(await run('--confirm', '--force'), 2);
      const [aside = '', ...others] = readdirSync(join(dir, 'backups'));
      assert.deepEqual(others, []);
      assert.deepEqual(readFileSync(join(dir, 'backups', aside)), before, 'gardée telle quelle');
      assert.ok(lines.some((line) => /abîmée.*mise de côté/.test(line) && line.includes(aside)));
    }
  });

  it('ne prévient de l’ancien format que pour une sauvegarde qui l’utilise', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, makeBackup());
    const dir = newDir();
    const lines: string[] = [];
    await restoreCommand({
      args: [discord.url, `--manifest=${manifestId}`, '--allow-old-format'],
      env: { DISBOX_MASTER_KEY: MASTER_KEY },
      config: testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') }),
      fetch: discord.fetch,
      kdf: TEST_KDF,
      log: (line) => lines.push(line),
    });
    assert.match(lines.join('\n'), /Rien n’a été modifié/);
    assert.doesNotMatch(lines.join('\n'), /ancien format/);
  });

  it('en ligne de commande : résumé, puis confirmation, clés d’accès et ancien format sur option', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const manifestId = publish(discord, oldFormatBackup());
    const dir = newDir();
    const config = testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') });
    let lines: string[] = [];
    const run = async (...args: string[]): Promise<string> => {
      lines = [];
      await restoreCommand({
        args: [discord.url, `--manifest=${manifestId}`, ...args],
        env: { DISBOX_MASTER_KEY: MASTER_KEY },
        config,
        fetch: discord.fetch,
        kdf: TEST_KDF,
        log: (line) => lines.push(line),
      });
      return lines.join('\n');
    };
    await assert.rejects(run('--confirm'), /ancien format[\s\S]*--allow-old-format/);

    const summary = await run('--allow-old-format');
    assert.match(summary, /origine de cette sauvegarde ne peut pas être vérifiée/);
    assert.match(summary, /Disque principal/);
    assert.match(summary, /1 clé d’accès/);
    assert.match(summary, /Rien n’a été modifié[\s\S]*--confirm/);
    assert.equal(existsSync(config.databasePath), false, 'le résumé ne crée rien');

    assert.match(await run('--allow-old-format', '--confirm'), /Base restaurée : 2 disque\(s\)/);
    const count = (table: string): number => {
      const db = new DatabaseSync(config.databasePath, { readOnly: true });
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
      db.close();
      return n;
    };
    assert.equal(count('passkeys'), 0);
    const before = snapshotFile(config.databasePath);
    await assert.rejects(run('--allow-old-format', '--confirm'), /n’est pas vide.*--force/);
    assert.equal(snapshotFile(config.databasePath), before);
    await run('--allow-old-format', '--confirm', '--force', '--with-passkeys');
    assert.equal(count('passkeys'), 1);

    const server = await startServer({ store: openDatabase(config.databasePath, { keys: testKeys() }), config });
    try {
      await server.login();
      await assertFixtureContent(server);
    } finally {
      await server.close();
    }
  });

  it('ne supprime rien sur Discord après une restauration tant que l’utilisateur ne l’a pas accepté', async () => {
    const [drive] = ENCRYPTED_FIXTURE.drives;
    const discord = new FakeDiscord('111111111111111111', `faux_jeton_disque_A_${'a'.repeat(48)}`);
    // Sauvegardes anciennes, listées par la base restaurée.
    const old = ['ancienne 1', 'ancienne 2'].map((text) => discord.post(text));
    const data = makeBackup((db) => {
      const insert = db.prepare("INSERT INTO backups (drive_id, status, manifest_id, created_at) VALUES (?, 'complete', ?, ?)");
      old.forEach((id, index) => insert.run(drive?.id ?? '', id, `2025-01-0${index + 1}T00:00:00.000Z`));
    });
    const manifestId = publish(discord, data);
    const { server, restore } = await emptyInstance(discord, { backupKeep: 1 });
    try {
      await json(restore({ manifestId, sha256: sha256(data), keepPasskeys: false }));
      const base = `/api/drives/${drive?.id}`;
      const trash = (): Promise<{ items: TrashItem[]; suspendedSince: string | null }> => json(server.request(`${base}/trash`));
      const settle = async (): Promise<void> => {
        server.purger.schedule();
        await server.purger.idle();
        await server.backups.run({ force: true });
      };
      const kept = drive?.trash.map((item) => item.id);
      await settle();
      const before = await trash();
      assert.deepEqual(before.items.map((item) => item.id), kept, 'élément de 2025 toujours dans la corbeille');
      assert.ok(before.suspendedSince);
      assert.deepEqual(discord.deleted, []);
      for (const path of [`${base}/trash`, `${base}/trash/${kept?.[0]}`]) {
        assert.match(await errorOf(server.request(path, { method: 'DELETE' }), 409), /suspendues.*Paramètres/);
      }
      assert.deepEqual((await trash()).items.map((item) => item.purging), [false]);
      assert.equal((await json<BackupOverview>(server.request('/api/backups'))).purgeSuspendedSince, before.suspendedSince);

      assert.equal((await server.request('/api/purges/resume', { method: 'POST' })).status, 204);
      await settle();
      assert.deepEqual(await trash(), { items: [], retentionDays: 30, suspendedSince: null });
      assert.deepEqual(discord.deleted.toSorted(), old.toSorted(), 'anciennes sauvegardes retirées');
      assert.equal((await json<BackupOverview>(server.request('/api/backups'))).purgeSuspendedSince, null);
    } finally {
      await server.close();
    }
  });

  it('fait partir une sauvegarde au nouveau format dès la première vérification après la mise à jour', async () => {
    const [driveA] = ENCRYPTED_FIXTURE.drives;
    const discord = new FakeDiscord('111111111111111111', `faux_jeton_disque_A_${'a'.repeat(48)}`);
    const { dir, path } = encryptedFixtureFile(dirs);
    // Dernière sauvegarde de la 3.0 il y a une heure : rien ne presse, selon l'intervalle habituel.
    const db = new DatabaseSync(path);
    db.prepare('UPDATE backups SET created_at = ?').run(new Date(Date.now() - 3_600_000).toISOString());
    db.close();
    const start = (): Promise<TestServer> =>
      startServer({
        fetch: discord.fetch,
        store: openDatabase(path, { keys: testKeys() }),
        config: { dataDir: dir, databasePath: path, backupIntervalHours: 24 },
        masterKey: KEY,
      });
    const server = await start();
    try {
      await server.login();
      await server.backups.run({ force: false });
      const overview = await json<BackupOverview>(server.request('/api/backups'));
      const last = overview.drives.find((drive) => drive.driveId === driveA?.id)?.last;
      assert.equal(last?.status, 'complete', last?.error ?? '');
      assert.notEqual(last?.manifestId, ENCRYPTED_FIXTURE.backup.manifestId);
      const sent = [...discord.files.values()].map((bytes) => Buffer.from(bytes)).find((bytes) => bytes.subarray(0, 4).toString() === 'DBXB');
      assert.equal(sent?.[4], 2, 'format 2');
      const uploads = discord.messages.size;
      await server.backups.run({ force: false });
      assert.equal(discord.messages.size, uploads, 'une seule fois');
    } finally {
      await server.close();
    }
  });
});
