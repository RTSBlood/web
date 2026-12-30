import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { PasskeyOverview, SessionInfo } from '@disbox/shared';
import { decryptBackup, encryptBackup, exportKeyring } from '../src/crypto/backup-format.ts';
import { FieldCipher, FieldDecryptionError } from '../src/crypto/envelope.ts';
import { unlockKeyring } from '../src/crypto/keyring.ts';
import { WrongMasterKeyError } from '../src/crypto/master-key.ts';
import { SCHEMA_VERSION, openDatabase } from '../src/db.ts';
import { rotateAllKeys, type FullRotationOptions } from '../src/full-rotation.ts';
import { BACKUP_REQUIRED_SETTING, REWRITE_SETTING, SettingsRepo } from '../src/settings.ts';
import { assertFixtureContent, encryptedFixtureFile } from './encrypted-fixture.ts';
import { MASTER_KEY, TEST_KDF, WEBHOOK_URL, startServer, testConfig, testKeys } from './helpers.ts';
import { rawBytes, snapshotFile } from './migration-helpers.ts';

const OLD = Buffer.from(MASTER_KEY);
const NEW_KEY = 'nouvelle-cle-maitresse-de-test-0123456789-abc';
const NEW = Buffer.from(NEW_KEY);
const SEALED: Record<string, readonly string[]> = {
  drives: ['name', 'webhook_url'],
  files: ['name', 'content', 'source', 'file_key'],
  passkeys: ['public_key'],
};

describe('rotation complète des clés', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  /** Base de référence au schéma courant, avec une session ouverte, fermée et prête pour la commande. */
  async function migrated() {
    const { dir, path } = encryptedFixtureFile(dirs);
    const config = testConfig({ dataDir: dir, databasePath: path });
    const server = await startServer({ store: openDatabase(path, { keys: testKeys() }), config });
    await server.login();
    await server.close();
    const rotate = (options: Partial<FullRotationOptions> = {}): string => {
      const lines: string[] = [];
      rotateAllKeys({
        config,
        env: { DISBOX_MASTER_KEY: MASTER_KEY },
        newKey: NEW_KEY,
        confirm: true,
        kdf: TEST_KDF,
        log: (line) => {
          lines.push(line);
        },
        ...options,
      });
      return lines.join('\n');
    };
    return { dir, path, config, rotate };
  }

  const read = <T>(path: string, use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const keyIds = (path: string): string[] => read(path, (db) => (db.prepare('SELECT id FROM keyring').all() as { id: string }[]).map((row) => row.id));

  it('rechiffre tout avec une clé de données neuve : seule la nouvelle clé maîtresse ouvre, et tout se relit', async () => {
    const { path, config, rotate } = await migrated();
    const text = rotate();
    assert.match(text, /Rotation complète terminée/);
    assert.match(text, /DISBOX_MASTER_KEY/);
    assert.match(text, /anciennes sauvegardes/);
    assert.ok(!text.includes(MASTER_KEY) && !text.includes(NEW_KEY));
    assert.deepEqual(keyIds(path), ['k2'], 'ancienne entrée retirée');
    assert.throws(() => openDatabase(path, { keys: testKeys() }), WrongMasterKeyError);

    const server = await startServer({ store: openDatabase(path, { keys: testKeys(NEW_KEY) }), config });
    try {
      await server.login();
      await assertFixtureContent(server);
      const { passkeys } = (await (await server.request('/api/passkeys')).json()) as PasskeyOverview;
      assert.deepEqual(passkeys.map((passkey) => passkey.unreadable), [false]);
      const { sessions } = (await (await server.request('/api/sessions')).json()) as { sessions: SessionInfo[] };
      assert.equal(sessions.length, 1, 'les sessions d’avant sont fermées');
      // L'unicité des noms tient toujours : empreintes recalculées.
      const [first] = server.db.prepare("SELECT user_id FROM files WHERE deleted_at IS NULL AND parent_id IS NULL AND type = 'directory' LIMIT 1").all() as { user_id: string }[];
      const base = `/api/drives/${first?.user_id}`;
      const { files } = (await (await server.request(`${base}/files`)).json()) as { files: { name: string; parentId: number | null }[] };
      const taken = files.find((file) => file.parentId === null);
      const duplicate = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name: taken?.name, type: 'directory' } });
      assert.equal(duplicate.status, 409);
    } finally {
      await server.close();
    }
  });

  it('rend inutiles, pour ce qui est écrit après, l’ancienne clé et une copie d’avant', async () => {
    const { dir, path, config, rotate } = await migrated();
    const copy = join(dir, 'copie-d-avant.db');
    copyFileSync(path, copy);
    const before = read(copy, (db) => unlockKeyring(db, OLD));
    const oldCipher = FieldCipher.fromKeyring(before);
    rotate();
    const server = await startServer({ store: openDatabase(path, { keys: testKeys(NEW_KEY) }), config });
    await server.login();
    const created = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Disque d’après' } });
    assert.equal(created.status, 201);
    const { backupIdentity } = server.cipher;
    assert.ok(backupIdentity);
    const backup = encryptBackup(Buffer.from('contenu'), { app: '3.1.0', schema: SCHEMA_VERSION, createdAt: new Date().toISOString() }, backupIdentity, exportKeyring(server.db));
    await server.close();

    read(path, (db) => {
      const current = unlockKeyring(db, NEW);
      assert.notDeepEqual(current.active.dek, before.active.dek);
      assert.notDeepEqual(current.active.originSecret, before.active.originSecret);
      let values = 0;
      for (const [table, columns] of Object.entries(SEALED)) {
        for (const row of db.prepare(`SELECT id, ${columns.join(', ')} FROM ${table}`).all() as Record<string, string | number | null>[]) {
          for (const column of columns) {
            const value = row[column];
            if (typeof value !== 'string') {
              continue;
            }
            values += 1;
            assert.match(value, /^dbx3\.k2\./);
            // Même en la présentant sous l'ancien identifiant de clé.
            const relabelled = value.replace('dbx3.k2.', 'dbx3.k1.');
            const attempt = (): unknown =>
              column === 'file_key' ? oldCipher.openFileKey(Number(row.id), relabelled) : oldCipher.decrypt(table, column, row.id ?? 0, relabelled);
            assert.throws(attempt, FieldDecryptionError);
          }
        }
      }
      assert.ok(values > 20, `${values} valeurs contrôlées`);
    });
    assert.throws(() => decryptBackup(backup, OLD), /Clé maîtresse incorrecte/);
    assert.equal(decryptBackup(backup, NEW).database.toString(), 'contenu');
  });

  it('ne laisse dans le fichier aucune valeur chiffrée avec l’ancienne clé', async () => {
    const { path, rotate } = await migrated();
    const [row] = read(path, exportKeyring);
    rotate();
    const bytes = rawBytes(path);
    assert.ok(!bytes.includes('dbx3.k1.'));
    assert.ok(row && !bytes.includes(row.private_key_enc.slice(0, 60)) && !bytes.includes(row.dek_wrapped.slice(0, 60)));
    assert.equal(read(path, (db) => new SettingsRepo(db).get(REWRITE_SETTING, false)), false);
  });

  it('demande une sauvegarde neuve, et ne prend pas la rotation pour un changement de mot de passe', async () => {
    const { path, config, rotate } = await migrated();
    rotate();
    assert.notEqual(read(path, (db) => new SettingsRepo(db).get<string | null>(BACKUP_REQUIRED_SETTING, null)), null);
    const lines: string[] = [];
    const log = (line: string) => (_message: string, _fields?: unknown): void => void lines.push(line + _message);
    const server = await startServer({
      store: openDatabase(path, { keys: testKeys(NEW_KEY) }),
      config,
      logger: { debug: log(''), info: log(''), warn: log(''), error: log('') },
    });
    await server.close();
    assert.doesNotMatch(lines.join('\n'), /mot de passe a changé/i);
  });

  it('laisse la base intacte si une panne survient, à n’importe quel moment', async () => {
    const { path, rotate } = await migrated();
    const before = snapshotFile(path);
    for (const faultAfter of [0, 1, 2, 8, 15]) {
      assert.throws(() => rotate({ faultAfter }), /panne simulée[\s\S]*Aucune modification n’a été enregistrée/, `après ${faultAfter} lignes`);
      assert.equal(snapshotFile(path), before);
    }
    openDatabase(path, { keys: testKeys() }).db.close();
    assert.match(rotate(), /terminée/, 'la rotation reste possible ensuite');
  });

  it('montre d’abord ce qui sera fait, sans rien modifier', async () => {
    const { dir, path, rotate } = await migrated();
    const before = snapshotFile(path);
    const copies = readdirSync(join(dir, 'backups'));
    const text = rotate({ confirm: false });
    assert.match(text, /2 disques/);
    assert.match(text, /Rien n’a été modifié[\s\S]*--confirm/);
    assert.equal(snapshotFile(path), before);
    assert.deepEqual(readdirSync(join(dir, 'backups')), copies);
  });

  it('garde une copie de sécurité de la base d’avant, et le dit', async () => {
    const { dir, path, rotate } = await migrated();
    const before = snapshotFile(path);
    const text = rotate();
    const copy = readdirSync(join(dir, 'backups')).find((name) => name.startsWith('disbox-avant-rotation-'));
    assert.ok(copy);
    assert.ok(text.includes(copy));
    assert.equal(snapshotFile(join(dir, 'backups', copy)), before);
  });

  it('refuse de commencer quand Disbox est ouvert, ou quand une valeur ne se relit pas', async () => {
    const { path, rotate } = await migrated();
    const running = openDatabase(path, { keys: testKeys() });
    const before = snapshotFile(path);
    assert.throws(() => rotate(), /arrêtez Disbox/);
    assert.equal(snapshotFile(path), before);

    const { id, name } = running.db.prepare('SELECT id, name FROM files WHERE deleted_at IS NULL LIMIT 1').get() as { id: number; name: string };
    const setName = (value: string): void => void running.db.prepare('UPDATE files SET name = ? WHERE id = ?').run(value, id);
    setName('valeur en clair');
    assert.throws(() => rotate(), /db:repair/);
    setName(`${name.slice(0, -4)}AAAA`);
    assert.throws(() => rotate(), new RegExp(`illisible[\\s\\S]*n° ${id}`));
    setName(name);
    // Une clé d'accès abîmée ou non scellée se supprime dans Paramètres : la commande de réparation ne la traite pas.
    const { public_key: publicKey } = running.db.prepare('SELECT public_key FROM passkeys').get() as { public_key: string };
    running.db.prepare('UPDATE passkeys SET public_key = ?').run('valeur en clair');
    assert.throws(() => rotate(), (error: unknown) => {
      assert.match(String(error), /illisible[\s\S]*clé d’accès/);
      assert.doesNotMatch(String(error), /db:repair/);
      return true;
    });
    running.db.prepare('UPDATE passkeys SET public_key = ?').run(publicKey);
    running.db.close();
    assert.equal(snapshotFile(path), before);
    assert.match(rotate(), /terminée/);
  });

  it('refuse une clé trop courte, identique, ou une ancienne clé incorrecte', async () => {
    const { path, rotate } = await migrated();
    const before = snapshotFile(path);
    assert.throws(() => rotate({ newKey: 'courte' }), /au moins 32/);
    assert.throws(() => rotate({ newKey: MASTER_KEY }), /identique/);
    assert.throws(() => rotate({ env: { DISBOX_MASTER_KEY: NEW_KEY }, newKey: 'encore-une-autre-cle-maitresse-de-test-01' }), WrongMasterKeyError);
    assert.throws(() => rotate({ env: {} }), /introuvable/);
    assert.equal(snapshotFile(path), before);
  });

  it('ne réutilise jamais l’identifiant d’une ancienne clé', async () => {
    const { path, rotate } = await migrated();
    rotate();
    assert.deepEqual(keyIds(path), ['k2']);
    rotate({ env: { DISBOX_MASTER_KEY: NEW_KEY }, newKey: MASTER_KEY });
    assert.deepEqual(keyIds(path), ['k3']);
  });

  it('dit si la réécriture du fichier a échoué, et la laisse à faire au prochain démarrage', async () => {
    const { path, rotate } = await migrated();
    const text = rotate({
      rewrite: () => {
        throw new Error('disque plein');
      },
    });
    assert.match(text, /disque plein/);
    assert.equal(read(path, (db) => new SettingsRepo(db).get(REWRITE_SETTING, false)), true);
    openDatabase(path, { keys: testKeys(NEW_KEY) }).db.close();
    assert.ok(!rawBytes(path).includes('dbx3.k1.'), 'réécrit à l’ouverture suivante');
  });

  it('demande une base à jour', () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-rotation-'));
    dirs.push(dir);
    const { dir: old, path } = encryptedFixtureFile(dirs);
    const options = { env: { DISBOX_MASTER_KEY: MASTER_KEY }, newKey: NEW_KEY, confirm: true, log: () => undefined };
    assert.throws(() => rotateAllKeys({ ...options, config: testConfig({ dataDir: old, databasePath: path }) }), /schéma 8.*démarrez d’abord le serveur/);
    assert.throws(() => rotateAllKeys({ ...options, config: testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') }) }), /Aucune base/);
  });
});
