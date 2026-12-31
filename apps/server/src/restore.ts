/**
 * Restauration d'une sauvegarde. Tout se prépare et se vérifie dans un fichier temporaire : déchiffrement,
 * schéma comparé à celui que Disbox crée, trousseau ouvert, mise à jour, lecture des disques. La base en
 * service n'est remplacée qu'en dernier, d'un seul coup : un échec avant la laisse intacte.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import type { RestoreSummary } from '@disbox/shared';
import { MasterKeyring } from './crypto/at-rest.ts';
import { BACKUP_VERSION, decryptBackup } from './crypto/backup-format.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { FIRST_KEYRING_SCHEMA } from './crypto/keyring.ts';
import { DEFAULT_KDF } from './crypto/master-key.ts';
import { MIGRATIONS, SCHEMA_VERSION, migrate, schemaVersion } from './db.ts';
import { DrivesRepo } from './drives-repo.ts';
import { FilesRepo } from './files-repo.ts';
import { PASSKEY_REVIEW_SETTING, PURGE_SUSPENDED_SETTING, SettingsRepo } from './settings.ts';

/** Sauvegarde refusée ; le message, en français, est prêt à être affiché. */
export class RestoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RestoreError';
  }
}

export interface PrepareOptions {
  readonly masterKey: Buffer;
  /** Le fichier temporaire est créé dans `<dataDir>/tmp`. */
  readonly dataDir: string;
  /** Accepter le format 1, dont l'origine ne peut pas être vérifiée. */
  readonly allowOldFormat?: boolean;
}

export interface PreparedRestore {
  /** Contenu de la sauvegarde, à montrer avant de confirmer. */
  readonly summary: Omit<RestoreSummary, 'manifestId'>;
  /** `false` pour une sauvegarde à l'ancien format. */
  readonly originVerified: boolean;
  /** Chiffreur de la base restaurée. */
  readonly cipher: FieldCipher;
  /** Remplace la base `targetPath` (écriture transactionnelle, visible des connexions déjà ouvertes). */
  apply(targetPath: string, options: { readonly keepPasskeys: boolean }): Promise<void>;
  /** Efface le fichier temporaire ; à appeler dans tous les cas. */
  discard(): void;
}

/** Objets SQL d'une base : tables et index attendus, et rien d'autre. */
function schemaObjects(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all() as {
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }[];
  return new Map(rows.map((row) => [`${row.type} ${row.name}`, JSON.stringify([row.tbl_name, row.sql?.replace(/\s+/g, ' ').trim() ?? null])]));
}

/** Schéma que Disbox crée à cette version, obtenu en rejouant ses migrations sur une base vide. */
function expectedObjects(version: number): Map<string, string> {
  const db = new DatabaseSync(':memory:');
  try {
    // Trousseau jetable : seule la forme des tables compte.
    const keys = new MasterKeyring(randomBytes(32), { kdf: { ...DEFAULT_KDF, memory: 8, passes: 1 } });
    migrate(db, { keys, steps: MIGRATIONS.filter((step) => step.version <= version) });
    return schemaObjects(db);
  } finally {
    db.close();
  }
}

function requireExpectedSchema(db: DatabaseSync, version: number): void {
  const expected = expectedObjects(version);
  const actual = schemaObjects(db);
  const names = [...new Set([...expected.keys(), ...actual.keys()])].filter((name) => expected.get(name) !== actual.get(name));
  if (names.length > 0) {
    const listed = names.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 80)));
    throw new RestoreError(`La base de cette sauvegarde a un schéma inattendu (${listed.join(', ')}) : restauration refusée.`);
  }
}

/** Vérifie et met à jour la base restaurée, puis en lit le contenu. */
function openRestored(db: DatabaseSync, masterKey: Buffer): { cipher: FieldCipher; drives: RestoreSummary['drives'] } {
  // Base venue de l'extérieur : son schéma ne doit déclencher aucune fonction avant d'avoir été comparé.
  db.exec('PRAGMA trusted_schema = OFF');
  const version = schemaVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new RestoreError(`Sauvegarde créée par une version plus récente de Disbox (schéma ${version}) : mettez Disbox à jour.`);
  }
  if (version < FIRST_KEYRING_SCHEMA) {
    throw new RestoreError(`Schéma ${version} inattendu pour une sauvegarde de Disbox.`);
  }
  requireExpectedSchema(db, version);
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    throw new RestoreError('La base de cette sauvegarde ne passe pas le contrôle d’intégrité SQLite.');
  }
  const keys = new MasterKeyring(masterKey);
  // Trousseau ouvert avant tout changement, puis relu sous sa forme définitive après la mise à jour.
  const opened = keys.cipherFor(db);
  const cipher = migrate(db, { keys }) ? keys.cipherFor(db) : opened;
  const drives = new DrivesRepo(db, new FilesRepo(db, cipher), cipher).list();
  return { cipher, drives: drives.map(({ id, name }) => ({ id, name })) };
}

export function prepareRestore(data: Buffer, { masterKey, dataDir, allowOldFormat = false }: PrepareOptions): PreparedRestore {
  const { database, header } = decryptBackup(data, masterKey, { allowOldFormat });
  const directory = join(dataDir, 'tmp');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `restauration-${randomBytes(8).toString('hex')}.db`);
  let db: DatabaseSync | null = null;
  const discard = (): void => {
    if (db?.isOpen) {
      db.close();
    }
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      rmSync(`${path}${suffix}`, { force: true });
    }
  };
  try {
    writeFileSync(path, database, { mode: 0o600 });
    const restored = new DatabaseSync(path);
    db = restored;
    const { cipher, drives } = openRestored(restored, masterKey);
    // Aucune session d'une sauvegarde ne revient.
    restored.exec('DELETE FROM sessions');
    const { files } = restored.prepare("SELECT count(*) AS files FROM files WHERE type = 'file' AND deleted_at IS NULL").get() as { files: number };
    const passkeys = restored.prepare('SELECT name, created_at AS createdAt FROM passkeys ORDER BY created_at').all() as {
      name: string;
      createdAt: string;
    }[];
    return {
      summary: {
        sha256: createHash('sha256').update(data).digest('hex'),
        createdAt: header.createdAt,
        app: header.app,
        schema: header.schema,
        drives,
        files,
        passkeys: passkeys.map(({ name, createdAt }) => ({ name, createdAt })),
      },
      originVerified: header.version === BACKUP_VERSION,
      cipher,
      async apply(targetPath, { keepPasskeys }) {
        const settings = new SettingsRepo(restored);
        if (keepPasskeys && passkeys.length > 0) {
          settings.set(PASSKEY_REVIEW_SETTING, true);
        } else {
          restored.exec('DELETE FROM passkeys');
          settings.remove(PASSKEY_REVIEW_SETTING);
        }
        settings.set(PURGE_SUSPENDED_SETTING, new Date().toISOString());
        restored.close();
        const source = new DatabaseSync(path, { readOnly: true });
        try {
          await sqliteBackup(source, targetPath);
        } finally {
          source.close();
        }
      },
      discard,
    };
  } catch (error) {
    discard();
    throw error;
  }
}
