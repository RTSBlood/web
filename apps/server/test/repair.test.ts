import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { FileDetail, FileEntry } from '@disbox/shared';
import { isSealedField } from '../src/crypto/envelope.ts';
import { openDatabase } from '../src/db.ts';
import { silentLogger } from '../src/logger.ts';
import { repairCommand } from '../src/repair-command.ts';
import { openStore } from '../src/store.ts';
import { ENCRYPTED_FIXTURE, encryptedFixtureFile } from './encrypted-fixture.ts';
import { MASTER_KEY, TEST_KDF, startServer, testConfig, testKeys } from './helpers.ts';
import { snapshotFile } from './migration-helpers.ts';

const [DRIVE, OTHER_DRIVE] = ENCRYPTED_FIXTURE.drives;
const MESSAGE_ID = '1399999999999999999';

describe('valeurs non chiffrées dans une base chiffrée', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  /** Base à jour dans laquelle un autre outil a écrit des valeurs en clair. */
  function setup() {
    const { dir, path } = encryptedFixtureFile(dirs);
    openDatabase(path, { keys: testKeys() }).db.close();
    rmSync(join(dir, 'backups'), { recursive: true });
    const db = new DatabaseSync(path);
    db.prepare("UPDATE drives SET name = 'Nom en clair' WHERE id = ?").run(DRIVE?.id ?? '');
    db.prepare('UPDATE drives SET webhook_url = ? WHERE id = ?').run(`https://discord.com/api/webhooks/999999999999999999/${'Z'.repeat(68)}`, OTHER_DRIVE?.id ?? '');
    db.prepare(
      `INSERT INTO files (id, user_id, parent_id, name, type, size, content, status, created_at, updated_at)
       VALUES (1000, ?, NULL, 'écrit ailleurs.txt', 'file', 5, ?, 'complete', 'x', 'x')`,
    ).run(DRIVE?.id ?? '', JSON.stringify({ v: 2, chunks: [{ m: MESSAGE_ID, s: 5 }] }));
    db.close();
    const config = testConfig({ dataDir: dir, databasePath: path });
    const env = { DISBOX_MASTER_KEY: MASTER_KEY };
    const lines: string[] = [];
    const repair = (...args: string[]): void => repairCommand({ args, env, config, log: (line) => lines.push(line) });
    return { dir, path, config, env, lines, repair };
  }

  it('le démarrage les signale sans les lire ni les chiffrer', async () => {
    const { path, config, env } = setup();
    const before = snapshotFile(path);
    const warnings: string[] = [];
    const store = openStore(config, { env, logger: { ...silentLogger, warn: (line) => void warnings.push(line) }, kdf: TEST_KDF });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /^4 valeurs de la base ne sont pas chiffrées.*db:repair/);
    const server = await startServer({ store, config, fetch: () => Promise.reject(new Error('réseau inattendu')) });
    try {
      await server.login();
      assert.equal((await server.request(`/api/drives/${DRIVE?.id}/files/1000`)).status, 409);
      assert.equal((await server.request(`/api/drives/${OTHER_DRIVE?.id}/credentials`)).status, 409);
    } finally {
      await server.close();
    }
    const read = (dump: string): unknown => (JSON.parse(dump) as { tables: { drives: unknown; files: unknown } }).tables;
    const [was, is] = [read(before), read(snapshotFile(path))] as { drives: unknown; files: unknown }[];
    assert.deepEqual([is?.drives, is?.files], [was?.drives, was?.files], 'valeurs laissées telles quelles');
  });

  it('la commande de réparation annonce ce qu’elle a trouvé, puis n’agit qu’avec --confirm', async () => {
    const { dir, path, lines, repair } = setup();
    const before = snapshotFile(path);
    repair();
    const announced = lines.join('\n');
    assert.match(announced, /4 valeurs/);
    assert.match(announced, /écrit ailleurs\.txt/);
    assert.match(announced, /--confirm/);
    assert.ok(!announced.includes('Z'.repeat(68)) && !announced.includes(MASTER_KEY), 'ni webhook ni clé');
    assert.equal(snapshotFile(path), before, 'rien de modifié');
    assert.equal(existsSync(join(dir, 'backups')), false);

    lines.length = 0;
    repair('--confirm');
    assert.match(lines.join('\n'), /3 valeurs chiffrées/);
    assert.match(lines.join('\n'), /ne correspond pas à ce disque/, 'webhook d’un autre salon : laissé de côté');
    assert.equal(readdirSync(join(dir, 'backups')).length, 1, 'copie de sécurité');
    const server = await startServer({ store: openDatabase(path, { keys: testKeys() }) });
    try {
      await server.login();
      const row = server.db.prepare('SELECT name, content, name_hmac FROM files WHERE id = 1000').get() as Record<string, string>;
      assert.ok(isSealedField(row.name ?? '') && isSealedField(row.content ?? '') && row.name_hmac);
      const { file } = (await (await server.request(`/api/drives/${DRIVE?.id}/files/1000`)).json()) as { file: FileDetail };
      assert.equal(file.name, 'écrit ailleurs.txt');
      assert.equal(file.chunks[0]?.messageId, MESSAGE_ID);
      const { files } = (await (await server.request(`/api/drives/${DRIVE?.id}/files`)).json()) as { files: FileEntry[] };
      assert.equal(files.length, (DRIVE?.files.length ?? 0) + 1);
      assert.equal((await server.request(`/api/drives/${OTHER_DRIVE?.id}/credentials`)).status, 409);
    } finally {
      await server.close();
    }
  });

  it('ne trouve rien à réparer dans une base saine', () => {
    const { dir, path } = encryptedFixtureFile(dirs);
    openDatabase(path, { keys: testKeys() }).db.close();
    const lines: string[] = [];
    const before = snapshotFile(path);
    repairCommand({ args: ['--confirm'], env: { DISBOX_MASTER_KEY: MASTER_KEY }, config: testConfig({ dataDir: dir, databasePath: path }), log: (line) => lines.push(line) });
    assert.match(lines.join('\n'), /Rien à réparer/);
    assert.equal(snapshotFile(path), before);
  });
});
