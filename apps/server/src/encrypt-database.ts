/**
 * Chiffrement des valeurs en clair de la base (A1) : URL de webhooks, noms des disques, noms des
 * fichiers et dossiers, listes de morceaux, empreintes d'envoi ; calcul de l'empreinte HMAC des noms.
 * Sert à la migration vers le schéma 3 (tout est en clair) et à la commande de réparation d'une base déjà
 * chiffrée. En dehors de ces deux cas, une valeur en clair n'est ni lue ni chiffrée.
 */
import type { DatabaseSync } from 'node:sqlite';
import { nextAvailableName } from '@disbox/shared';
import { isSealedField, type FieldCipher } from './crypto/envelope.ts';
import { rollback } from './transaction.ts';

export interface SealOptions {
  /** Migration depuis une base en clair : aucune valeur n'est considérée comme déjà chiffrée. */
  readonly allPlain: boolean;
  /** Appelé après chaque ligne écrite (injection de panne). */
  readonly row?: () => void;
  /** Enregistre une vérification à exécuter avant `COMMIT`. */
  readonly check: (label: string, verify: () => void) => void;
  /** Réparation : valeurs à laisser telles quelles. */
  readonly skip?: (value: PlainValue) => boolean;
}

/** Valeur en clair trouvée dans une base chiffrée. */
export interface PlainValue {
  readonly table: 'drives' | 'files';
  readonly column: 'name' | 'webhook_url' | 'content' | 'source';
  readonly id: string | number;
  readonly value: string;
}

export interface SealResult {
  /** Valeurs chiffrées. */
  readonly encrypted: number;
  /** Éléments renommés parce que leur nom normalisé existait déjà dans le dossier. */
  readonly renamed: number;
}

interface FileRow {
  readonly id: number;
  readonly user_id: string;
  readonly parent_id: number | null;
  readonly name: string;
  readonly content: string | null;
  readonly source: string | null;
  readonly name_hmac: string | null;
}

interface Expected {
  readonly table: 'drives' | 'files';
  readonly column: string;
  readonly id: string | number;
  readonly plain: string;
}

const NEEDS_WORK_FILES = `
  SELECT id, user_id, parent_id, name, content, source, name_hmac FROM files
  WHERE name_hmac IS NULL OR substr(name, 1, 5) <> 'dbx3.'
     OR (content IS NOT NULL AND substr(content, 1, 5) <> 'dbx3.')
     OR (source IS NOT NULL AND substr(source, 1, 5) <> 'dbx3.')
  ORDER BY id`;

const NEEDS_WORK_DRIVES = `
  SELECT id, name, webhook_url FROM drives
  WHERE substr(name, 1, 5) <> 'dbx3.' OR substr(webhook_url, 1, 5) <> 'dbx3.'`;

/** Valeurs en clair d'une base chiffrée : elles n'ont pas été écrites par Disbox. */
export function findPlainValues(db: DatabaseSync): PlainValue[] {
  const found: PlainValue[] = [];
  const collect = (table: PlainValue['table'], columns: readonly PlainValue['column'][], rows: readonly Record<string, unknown>[]): void => {
    for (const row of rows) {
      for (const column of columns) {
        const value = row[column];
        if (typeof value === 'string' && !isSealedField(value)) {
          found.push({ table, column, id: row.id as string | number, value });
        }
      }
    }
  };
  collect('drives', ['name', 'webhook_url'], db.prepare(NEEDS_WORK_DRIVES).all());
  collect('files', ['name', 'content', 'source'], db.prepare(NEEDS_WORK_FILES).all());
  return found;
}

/** Éléments sans empreinte de nom : l'unicité des noms ne les couvre pas. */
export function countMissingNameHmacs(db: DatabaseSync): number {
  return (db.prepare('SELECT count(*) AS total FROM files WHERE name_hmac IS NULL').get() as { total: number }).total;
}

const groupKey = (userId: string, parentId: number | null): string => `${userId}\u0000${parentId ?? 0}`;

/** Chiffre ce qui est en clair et vérifie, avant validation, que tout se relit à l'identique. */
export function sealPlainValues(db: DatabaseSync, cipher: FieldCipher, options: SealOptions): SealResult {
  const sealed = (value: string): boolean => !options.allPlain && isSealedField(value);
  const expected: Expected[] = [];
  let encrypted = 0;
  let renamed = 0;

  const drives = db
    .prepare(options.allPlain ? 'SELECT id, name, webhook_url FROM drives' : NEEDS_WORK_DRIVES)
    .all() as { id: string; name: string; webhook_url: string }[];
  const updateDrive = db.prepare('UPDATE drives SET name = ?, webhook_url = ? WHERE id = ?');
  for (const drive of drives) {
    const values = { name: drive.name, webhook_url: drive.webhook_url };
    for (const column of ['name', 'webhook_url'] as const) {
      if (!sealed(values[column]) && !options.skip?.({ table: 'drives', column, id: drive.id, value: values[column] })) {
        expected.push({ table: 'drives', column, id: drive.id, plain: values[column] });
        values[column] = cipher.encrypt('drives', column, drive.id, values[column]);
        encrypted += 1;
      }
    }
    updateDrive.run(values.name, values.webhook_url, drive.id);
    options.row?.();
  }

  const files = db
    .prepare(options.allPlain ? 'SELECT id, user_id, parent_id, name, content, source, name_hmac FROM files ORDER BY id' : NEEDS_WORK_FILES)
    .all() as unknown as FileRow[];
  // Empreintes déjà prises par dossier, chargées à la demande (hors corbeille quand elle existe).
  const hasTrash = (db.prepare("SELECT 1 FROM pragma_table_info('files') WHERE name = 'deleted_at'").get() ?? null) !== null;
  const live = hasTrash ? ' AND deleted_at IS NULL' : '';
  const groups = new Map<string, Set<string>>();
  const takenHmacs = (row: FileRow): Set<string> => {
    const key = groupKey(row.user_id, row.parent_id);
    let set = groups.get(key);
    if (!set) {
      const rows = db
        .prepare(`SELECT name_hmac FROM files WHERE user_id = ? AND ifnull(parent_id, 0) = ? AND name_hmac IS NOT NULL${live}`)
        .all(row.user_id, row.parent_id ?? 0) as { name_hmac: string }[];
      set = new Set(rows.map((entry) => entry.name_hmac));
      groups.set(key, set);
    }
    return set;
  };
  const siblingNames = (row: FileRow): Set<string> => {
    const rows = db
      .prepare(`SELECT id, name FROM files WHERE user_id = ? AND ifnull(parent_id, 0) = ?${live}`)
      .all(row.user_id, row.parent_id ?? 0) as { id: number; name: string }[];
    // Pendant ce travail, un dossier mêle des noms déjà chiffrés et des noms encore en clair.
    return new Set(rows.map((entry) => (isSealedField(entry.name) ? cipher.decrypt('files', 'name', entry.id, entry.name) : entry.name)));
  };

  const updateFile = db.prepare('UPDATE files SET name = ?, name_hmac = ?, content = ?, source = ? WHERE id = ?');
  for (const row of files) {
    let name = sealed(row.name) ? cipher.decrypt('files', 'name', row.id, row.name) : row.name;
    const nameWasPlain = !sealed(row.name);
    let nameHmac = row.name_hmac;
    if (nameHmac === null || nameWasPlain) {
      const taken = takenHmacs(row);
      if (row.name_hmac !== null) {
        taken.delete(row.name_hmac);
      }
      nameHmac = cipher.nameHmac(name);
      if (taken.has(nameHmac)) {
        // Deux noms identiques une fois normalisés : le plus récent est renommé, comme à l'import.
        const names = siblingNames(row);
        while (taken.has(nameHmac)) {
          names.add(name);
          name = nextAvailableName(name, names);
          nameHmac = cipher.nameHmac(name);
        }
        renamed += 1;
      }
      taken.add(nameHmac);
    }
    let storedName = row.name;
    if (nameWasPlain || name !== cipher.decrypt('files', 'name', row.id, row.name)) {
      expected.push({ table: 'files', column: 'name', id: row.id, plain: name });
      storedName = cipher.encrypt('files', 'name', row.id, name);
      encrypted += 1;
    }
    const seal = (column: 'content' | 'source', value: string | null): string | null => {
      if (value === null || sealed(value)) {
        return value;
      }
      expected.push({ table: 'files', column, id: row.id, plain: value });
      encrypted += 1;
      return cipher.encrypt('files', column, row.id, value);
    };
    updateFile.run(storedName, nameHmac, seal('content', row.content), seal('source', row.source), row.id);
    options.row?.();
  }

  options.check('valeurs chiffrées relues à l’identique', () => {
    const readDrive = db.prepare('SELECT name, webhook_url FROM drives WHERE id = ?');
    const readFile = db.prepare('SELECT name, content, source FROM files WHERE id = ?');
    for (const item of expected) {
      const stored = (item.table === 'drives' ? readDrive.get(item.id) : readFile.get(item.id)) as
        | Record<string, string | null>
        | undefined;
      const value = stored?.[item.column];
      if (typeof value !== 'string' || !isSealedField(value)) {
        throw new Error(`${item.table}.${item.column} n°${item.id} n'est pas chiffré`);
      }
      if (cipher.decrypt(item.table, item.column, item.id, value) !== item.plain) {
        throw new Error(`${item.table}.${item.column} n°${item.id} ne se relit pas à l'identique`);
      }
    }
    const missing = countMissingNameHmacs(db);
    if (missing > 0) {
      throw new Error(`${missing} élément(s) sans empreinte de nom`);
    }
  });
  return { encrypted, renamed };
}

/**
 * Réparation d'une base déjà chiffrée, à la demande de l'administrateur : chiffre les valeurs en clair (sauf
 * celles que `skip` écarte) et complète les empreintes de noms, dans une transaction vérifiée.
 */
export function repairPlainValues(db: DatabaseSync, cipher: FieldCipher, skip: (value: PlainValue) => boolean): SealResult {
  const checks: (() => void)[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = sealPlainValues(db, cipher, { allPlain: false, skip, check: (_label, verify) => checks.push(verify) });
    for (const verify of checks) {
      verify();
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollback(db);
    throw error;
  }
}
