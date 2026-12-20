import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { SCHEMA_VERSION, migrate, normalizeLegacyRows } from '../src/db.ts';

const LEGACY_SCHEMA = `
CREATE TABLE files (
  id INTEGER PRIMARY KEY, user_id TEXT, parent_id INTEGER, name TEXT, type TEXT,
  size INTEGER, content TEXT, created_at TEXT, updated_at TEXT
)`;

describe('normalizeLegacyRows', () => {
  it('répare parents absents, cycles, homonymes et champs manquants', () => {
    const rows = normalizeLegacyRows(
      [
        { id: 1, user_id: 'u', parent_id: null, name: 'Docs', type: 'directory' },
        { id: 2, user_id: 'u', parent_id: 1, name: 'a.txt', type: 'file', size: 3, content: '["111111111111111111"]' },
        { id: 3, user_id: 'u', parent_id: 1, name: 'a.txt', type: 'file', size: 4 },
        { id: 4, user_id: 'u', parent_id: 99, name: 'orphelin', type: 'file' },
        { id: 5, user_id: 'u', parent_id: 6, name: 'X', type: 'directory' },
        { id: 6, user_id: 'u', parent_id: 5, name: 'Y', type: 'directory' },
        { id: 7, user_id: 'u', parent_id: 2, name: 'sous-fichier', type: 'file' },
        { id: 8, user_id: 'u', parent_id: null, name: null, type: 'bizarre', content: '{corrompu' },
        { id: 9, user_id: '', name: 'sans propriétaire', type: 'file' },
      ],
      '2026-01-01T00:00:00.000Z',
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.equal(rows.length, 8, 'la ligne sans propriétaire est ignorée');
    assert.equal(byId.get(3)?.name, 'a (1).txt', 'homonyme renommé');
    assert.equal(byId.get(4)?.parentId, null, 'orphelin rattaché à la racine');
    assert.equal(byId.get(7)?.parentId, null, 'un fichier ne peut pas être parent');
    const cycle = [byId.get(5), byId.get(6)];
    assert.equal(cycle.filter((row) => row?.parentId === null).length, 1, 'cycle rompu une seule fois');
    assert.equal(byId.get(8)?.name, 'sans-nom-8');
    assert.equal(byId.get(8)?.type, 'file');
    assert.equal(byId.get(8)?.content, null, 'contenu corrompu écarté');
    assert.equal(byId.get(8)?.createdAt, '2026-01-01T00:00:00.000Z');
    const position = new Map(rows.map((row, index) => [row.id, index]));
    for (const row of rows) {
      if (row.parentId !== null) {
        assert.ok((position.get(row.parentId) ?? Infinity) < (position.get(row.id) ?? -1), 'parent avant enfant');
      }
    }
  });
});

describe('migrate', () => {
  it("convertit une base de Disbox d'origine en conservant ses identifiants", () => {
    const db = new DatabaseSync(':memory:');
    db.exec(LEGACY_SCHEMA);
    const insert = db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run(10, 'u', null, 'Dossier', 'directory', null, null, '2024-01-01', '2024-01-01');
    insert.run(11, 'u', 10, 'f.bin', 'file', 42, '["111111111111111111"]', '2024-01-02', null);
    insert.run(12, 'u', 10, 'f.bin', 'file', 1, null, null, null);

    migrate(db);
    db.exec('PRAGMA foreign_keys = ON');

    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
    const rows = db.prepare('SELECT id, parent_id, name, status, updated_at FROM files ORDER BY id').all();
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { id: 10, parent_id: null, name: 'Dossier', status: 'complete', updated_at: '2024-01-01' },
        { id: 11, parent_id: 10, name: 'f.bin', status: 'complete', updated_at: '2024-01-02' },
        { id: 12, parent_id: 10, name: 'f (1).bin', status: 'complete', updated_at: rows[2]?.updated_at },
      ],
    );
    assert.throws(
      () => db.prepare("INSERT INTO files (user_id, parent_id, name, type, created_at, updated_at) VALUES ('u', 10, 'f.bin', 'file', 'x', 'x')").run(),
      /UNIQUE/,
    );
    db.prepare('DELETE FROM files WHERE id = 10').run();
    assert.equal((db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n, 0, 'suppression en cascade');
    db.close();
  });

  it('est idempotente', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    migrate(db);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'drives'").get());
    db.close();
  });
});

describe('fixtures de migration', () => {
  const load = (name: string): DatabaseSync => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
    return db;
  };

  it("la base d'origine passe en v2", () => {
    const db = load('legacy-disbox.sql');
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
    assert.equal((db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n, 24);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  });

  it('la base v2 est cohérente', () => {
    const db = load('v2-plain.sql');
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2);
    assert.equal((db.prepare('SELECT count(*) AS n FROM drives').get() as { n: number }).n, 3);
    assert.equal((db.prepare("SELECT count(*) AS n FROM files WHERE status = 'uploading'").get() as { n: number }).n, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  });
});
