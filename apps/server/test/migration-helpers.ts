import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Charge une fixture SQL (`test/fixtures/*.sql`) dans une base en mémoire. */
export function loadFixture(name: string): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
  return db;
}

/** Écrit une fixture dans un fichier, en une seule transaction (une synchronisation du disque, pas une par ligne). */
export function writeFixture(name: string, path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`BEGIN;\n${readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')}\nCOMMIT;`);
  } finally {
    db.close();
  }
}

/** Représentation complète d'une base (schéma, lignes, version) pour vérifier qu'elle n'a pas bougé. */
export function snapshot(db: DatabaseSync): string {
  const objects = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as { type: string; name: string; sql: string | null }[];
  const tables = Object.fromEntries(
    objects
      .filter((object) => object.type === 'table')
      .map((table) => [table.name, db.prepare(`SELECT * FROM "${table.name}" ORDER BY rowid`).all()]),
  );
  return JSON.stringify({ version: db.prepare('PRAGMA user_version').get(), objects, tables });
}

/** Octets de la base et de ses journaux, tels qu'ils sont sur le disque (base fermée). */
export function rawBytes(path: string): Buffer {
  return Buffer.concat(['', '-wal', '-shm', '-journal'].map((suffix) => `${path}${suffix}`).filter(existsSync).map((file) => readFileSync(file)));
}

/** Comme `snapshot`, pour une base sur disque ouverte en lecture seule puis refermée. */
export function snapshotFile(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return snapshot(db);
  } finally {
    db.close();
  }
}
