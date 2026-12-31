import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  MigrationError,
  SCHEMA_VERSION,
  migrate,
  normalizeLegacyRows,
  openDatabase,
  schemaVersion,
  type MigrationStep,
} from '../src/db.ts';
import { testKeys } from './helpers.ts';
import { loadFixture, snapshot, snapshotFile, writeFixture } from './migration-helpers.ts';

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

    const keys = testKeys();
    migrate(db, { keys });
    db.exec('PRAGMA foreign_keys = ON');
    const cipher = keys.cipherFor(db);

    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
    const rows = (db.prepare('SELECT id, parent_id, name, status, updated_at FROM files ORDER BY id').all() as { id: number; name: string; updated_at: string }[]).map(
      (row) => ({ ...row, name: cipher.decrypt('files', 'name', row.id, row.name) }),
    );
    assert.deepEqual(
      rows,
      [
        { id: 10, parent_id: null, name: 'Dossier', status: 'complete', updated_at: '2024-01-01' },
        { id: 11, parent_id: 10, name: 'f.bin', status: 'complete', updated_at: '2024-01-02' },
        { id: 12, parent_id: 10, name: 'f (1).bin', status: 'complete', updated_at: rows[2]?.updated_at },
      ],
    );
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO files (user_id, parent_id, name, name_hmac, type, created_at, updated_at) VALUES ('u', 10, 'x', ?, 'file', 'x', 'x')")
          .run(cipher.nameHmac('f.bin')),
      /UNIQUE/,
      'unicité des noms par leur empreinte',
    );
    db.prepare('DELETE FROM files WHERE id = 10').run();
    assert.equal((db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n, 0, 'suppression en cascade');
    db.close();
  });

  it('est idempotente', () => {
    const db = new DatabaseSync(':memory:');
    const keys = testKeys();
    assert.ok(migrate(db, { keys }));
    assert.equal(migrate(db, { keys }), null);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'drives'").get());
    db.close();
  });
});

describe('fixtures de migration', () => {
  it("la base d'origine passe au schéma courant", () => {
    const db = loadFixture('legacy-disbox.sql');
    assert.equal(schemaVersion(db), 0);
    const report = migrate(db, { keys: testKeys() });
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    assert.equal(report?.from, 0);
    assert.equal(report?.stats.converted, 24);
    assert.ok((report?.stats.encrypted ?? 0) > 24);
    assert.equal((db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n, 24);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  });

  it('la base v2 est cohérente', () => {
    const db = loadFixture('v2-plain.sql');
    assert.equal(schemaVersion(db), 2);
    assert.equal((db.prepare('SELECT count(*) AS n FROM drives').get() as { n: number }).n, 3);
    assert.equal((db.prepare("SELECT count(*) AS n FROM files WHERE status = 'uploading'").get() as { n: number }).n, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  });
});

describe('cadre de migrations', () => {
  const dirs: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-migration-'));
    dirs.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Base sur disque remplie à partir d'une fixture. */
  const fileDatabase = (fixture: string): { dir: string; path: string } => {
    const dir = tempDir();
    const path = join(dir, 'disbox.db');
    writeFixture(fixture, path);
    return { dir, path };
  };

  it('fait une copie de sécurité puis migre une base existante', () => {
    const { dir, path } = fileDatabase('legacy-disbox.sql');
    const before = snapshotFile(path);
    const reports: unknown[] = [];
    const { db } = openDatabase(path, {
      keys: testKeys(),
      now: () => new Date(2026, 11, 20, 9, 5, 7),
      onMigrated: (report) => reports.push(report),
    });
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    db.close();
    const backup = join(dir, 'backups', `disbox-avant-v${SCHEMA_VERSION}-20261220-090507.db`);
    assert.ok(existsSync(backup), 'copie de sécurité présente');
    assert.equal(snapshotFile(backup), before, 'copie identique à la base d’avant');
    assert.equal(reports.length, 1);
    // Redémarrage : plus rien à migrer, aucune nouvelle copie.
    openDatabase(path, { keys: testKeys(), onMigrated: (report) => reports.push(report) }).db.close();
    assert.equal(reports.length, 1);
    assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  });

  it('ne fait pas de copie pour une base neuve', () => {
    const dir = tempDir();
    openDatabase(join(dir, 'disbox.db'), { keys: testKeys() }).db.close();
    assert.equal(existsSync(join(dir, 'backups')), false);
  });

  for (const fixture of ['legacy-disbox.sql', 'v2-plain.sql']) {
    it(`annule tout sur une panne au milieu (${fixture})`, () => {
      const db = loadFixture(fixture);
      const before = snapshot(db);
      const steps: MigrationStep[] = [
        { version: 50, description: 'étape factice', up: (context) => context.db.exec('CREATE TABLE trace (x)') },
        {
          version: 51,
          description: 'réécriture ligne à ligne',
          up(context) {
            for (const { id } of context.db.prepare('SELECT id FROM files').all() as { id: number }[]) {
              context.db.prepare("UPDATE files SET name = name || ' (modifié)' WHERE id = ?").run(id);
              context.row();
            }
          },
        },
      ];
      assert.throws(() => migrate(db, { steps, faultAfter: 3 }), (error: unknown) => {
        assert.ok(error instanceof MigrationError);
        assert.match(error.message, /étape 51.*panne simulée après 3 ligne/);
        assert.match(error.message, /Aucune modification/);
        return true;
      });
      assert.equal(snapshot(db), before, 'base identique');
      db.close();
    });
  }

  it('rétablit les clés étrangères après la migration, réussie ou non', () => {
    const foreignKeys = (db: DatabaseSync): number => (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
    const steps: MigrationStep[] = [{ version: 60, description: 'étape factice', up: (context) => context.db.exec('CREATE TABLE trace (x)') }];
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, { steps });
    assert.equal(foreignKeys(db), 1);
    assert.throws(() => migrate(db, { steps: [...steps, { version: 61, description: 'panne', up: () => { throw new Error('panne'); } }] }), MigrationError);
    assert.equal(foreignKeys(db), 1);
    db.close();
  });

  it('annule tout si une vérification échoue', () => {
    const db = loadFixture('v2-plain.sql');
    const before = snapshot(db);
    const steps: MigrationStep[] = [
      {
        version: 9,
        description: 'étape vérifiée',
        up(context) {
          context.db.exec('DELETE FROM drives');
          context.check('nombre de disques', () => {
            throw new Error('0 disque au lieu de 3');
          });
        },
      },
    ];
    assert.throws(() => migrate(db, { steps }), /vérification « nombre de disques » : 0 disque au lieu de 3/);
    assert.equal(snapshot(db), before);
    db.close();
  });

  it('exécute les travaux d’après-validation hors transaction, une fois la base validée', () => {
    const db = loadFixture('v2-plain.sql');
    const versions: number[] = [];
    const steps: MigrationStep[] = [
      {
        version: 9,
        description: 'étape avec travail différé',
        up(context) {
          context.db.exec('CREATE TABLE trace (x)');
          context.afterCommit('réécriture de la base', () => {
            versions.push(schemaVersion(context.db));
            // Interdit dans une transaction : la preuve que la validation a déjà eu lieu.
            context.db.exec('VACUUM');
          });
        },
      },
    ];
    const report = migrate(db, { steps });
    assert.deepEqual(versions, [9], 'exécuté une fois, au schéma cible');
    assert.deepEqual(report?.warnings, []);
    db.close();
  });

  it('signale un travail d’après-validation en échec sans remettre en cause la migration', () => {
    const db = loadFixture('v2-plain.sql');
    const done: string[] = [];
    const steps: MigrationStep[] = [
      {
        version: 9,
        description: 'étape avec travaux différés',
        up(context) {
          context.db.exec('CREATE TABLE trace (x)');
          context.afterCommit('réécriture de la base', () => {
            throw new Error('espace disque insuffisant');
          });
          context.afterCommit('travail suivant', () => done.push('fait'));
        },
      },
    ];
    const report = migrate(db, { steps });
    assert.equal(schemaVersion(db), 9, 'base migrée et validée');
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'trace'").get());
    assert.equal(report?.warnings.length, 1);
    assert.match(report?.warnings[0] ?? '', /réécriture de la base.*espace disque insuffisant/);
    assert.deepEqual(done, ['fait'], 'les autres travaux ont lieu');
    db.close();
  });

  it('n’exécute aucun travail d’après-validation si la migration est annulée', () => {
    const db = loadFixture('v2-plain.sql');
    const before = snapshot(db);
    const done: string[] = [];
    const steps: MigrationStep[] = [
      {
        version: 9,
        description: 'étape refusée',
        up(context) {
          context.afterCommit('travail différé', () => done.push('fait'));
          context.check('contrôle', () => {
            throw new Error('refus');
          });
        },
      },
    ];
    assert.throws(() => migrate(db, { steps }), /vérification « contrôle » : refus/);
    assert.deepEqual(done, []);
    assert.equal(snapshot(db), before);
    db.close();
  });

  it('refuse de migrer si les références de dossiers sont cassées', () => {
    const db = loadFixture('v2-plain.sql');
    const steps: MigrationStep[] = [
      { version: 3, description: 'casse', up: (context) => context.db.exec('UPDATE files SET parent_id = 9999 WHERE id = 2') },
    ];
    assert.throws(() => migrate(db, { steps }), /référence\(s\) de dossier parent invalide/);
    assert.equal(schemaVersion(db), 2);
    db.close();
  });

  it('s’arrête proprement si la copie de sécurité échoue (disque plein, lecture seule)', () => {
    const { dir, path } = fileDatabase('v2-plain.sql');
    const before = snapshotFile(path);
    const steps: MigrationStep[] = [{ version: 3, description: 'x', up: (context) => context.db.exec('DELETE FROM files') }];
    const full = (): void => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    assert.throws(() => openDatabase(path, { keys: testKeys(), steps, backup: full }), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.match(error.message, /copie de sécurité.*La base n'a pas été modifiée/);
      return true;
    });
    // Dossier de copies impossible à créer : un fichier porte déjà ce nom.
    rmSync(join(dir, 'backups'), { recursive: true, force: true });
    writeFileSync(join(dir, 'backups'), '');
    assert.throws(() => openDatabase(path, { keys: testKeys(), steps }), MigrationError);
    assert.equal(snapshotFile(path), before);
  });

  it('retire une copie de sécurité restée incomplète', () => {
    const { dir, path } = fileDatabase('v2-plain.sql');
    const steps: MigrationStep[] = [{ version: 3, description: 'x', up: () => undefined }];
    const partial = (_db: DatabaseSync, target: string): void => {
      writeFileSync(target, 'début de copie');
      throw new Error('database or disk is full');
    };
    assert.throws(() => openDatabase(path, { keys: testKeys(), steps, backup: partial }), MigrationError);
    assert.deepEqual(readdirSync(join(dir, 'backups')), []);
  });

  it('dit pourquoi la validation a échoué quand SQLite a déjà tout annulé', () => {
    const db = loadFixture('v2-plain.sql');
    const before = snapshot(db);
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (sql === 'COMMIT') {
        exec('ROLLBACK');
        throw new Error('database or disk is full');
      }
      exec(sql);
    };
    const steps: MigrationStep[] = [{ version: 50, description: 'étape factice', up: (context) => context.db.exec('DELETE FROM files') }];
    assert.throws(() => migrate(db, { steps }), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.match(error.message, /database or disk is full.*Aucune modification/);
      return true;
    });
    assert.equal(snapshot(db), before);
    db.close();
  });

  it('dit quoi faire quand le fichier de la base est abîmé', () => {
    const { path } = fileDatabase('v2-plain.sql');
    writeFileSync(path, 'x'.repeat(8192));
    assert.throws(() => openDatabase(path, { keys: testKeys() }), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.match(error.message, /abîmé.*Sauvegardes et restauration/s);
      return true;
    });
  });

  it('refuse une base créée par une version plus récente', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 999');
    assert.throws(() => migrate(db), /version plus récente/);
    db.close();
  });
});
