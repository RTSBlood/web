/**
 * Trousseau (table `keyring`, dans la base) : la base et la clé maîtresse suffisent à tout relire.
 *
 * clé maîtresse ─Argon2id→ KEK ─AES-256-GCM→ clés privées X25519 + ML-KEM-768
 *                                                 └─KEM hybride→ clé de données (DEK)
 *
 * La clé publique hybride reste en clair. `kem` et l'identifiant de clé (`k1`, `k2`…) permettent de
 * changer d'algorithme plus tard.
 *
 * Chaque ligne est authentifiée : l'empreinte de tous ses autres champs (état, algorithme, clé publique,
 * clé de données enveloppée…) est scellée avec ses clés privées, donc sous la clé maîtresse. La preuve suit la ligne
 * partout : changement de clé maîtresse, export dans l'en-tête des sauvegardes.
 *
 * Avec elles est scellé un secret d'origine, propre à la ligne : il entre dans la clé des sauvegardes, qui ne
 * peuvent donc être faites que par une installation ayant la clé maîtresse.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AuthenticationError, open, seal } from './aead.ts';
import {
  ENCAPSULATION_LENGTH,
  HYBRID_KEM,
  exportPrivateKey,
  exportPublicKey,
  generateHybridKeyPair,
  hybridDecapsulate,
  hybridEncapsulate,
  importPrivateKey,
  importPublicKey,
  type HybridKeyPair,
  type SerializedKeyPair,
} from './hybrid-kem.ts';
import { DEFAULT_KDF, MasterKeyError, WrongMasterKeyError, deriveKek, isKdfParams, newKdfParams, type KdfParams } from './master-key.ts';
import { rollback } from '../transaction.ts';

export const CREATE_KEYRING = `
CREATE TABLE IF NOT EXISTS keyring (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  kem TEXT NOT NULL,
  kdf TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,
  dek_wrapped TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS keyring_single_active ON keyring (status) WHERE status = 'active';`;

/** Ligne du trousseau, telle qu'elle est en base et dans l'en-tête des sauvegardes. */
export interface KeyringRow {
  readonly id: string;
  readonly status: 'active' | 'retired';
  readonly kem: string;
  readonly kdf: string;
  readonly public_key: string;
  readonly private_key_enc: string;
  readonly dek_wrapped: string;
  readonly created_at: string;
}

export interface KeyEntry {
  readonly id: string;
  readonly status: 'active' | 'retired';
  readonly kem: string;
  readonly kdf: KdfParams;
  readonly publicKey: HybridKeyPair;
  readonly createdAt: string;
}

export interface UnlockedKey extends KeyEntry {
  readonly privateKey: HybridKeyPair;
  /** La ligne porte la preuve de son intégrité. */
  readonly bound: boolean;
  /** Secret d'origine des sauvegardes ; `null` avant le schéma 9. À ne jamais journaliser. */
  readonly originSecret: Buffer | null;
  /** Clé de données : 32 octets, à ne jamais journaliser. */
  readonly dek: Buffer;
}

export interface UnlockedKeyring {
  readonly active: UnlockedKey;
  readonly keys: ReadonlyMap<string, UnlockedKey>;
}

/** Schéma à partir duquel chaque ligne du trousseau porte la preuve de son intégrité. */
const BOUND_KEYRING_SCHEMA = 9;
/** Premier schéma doté d'un trousseau. */
export const FIRST_KEYRING_SCHEMA = 3;

/**
 * Format attendu des lignes : `bound` (preuve obligatoire), `unbound` (base d'avant le schéma 9) ou
 * `any` (trousseau en cours de création, dans la transaction de migration).
 */
export type KeyringFormat = 'bound' | 'unbound' | 'any';

/** Contenu scellé par la clé dérivée de la clé maîtresse. */
interface SealedKeys extends SerializedKeyPair {
  /** Empreinte des autres champs de la ligne ; absente avant le schéma 9. */
  readonly row?: string;
  /** Secret d'origine des sauvegardes (32 octets, base64url) ; absent avant le schéma 9. */
  readonly origin?: string;
}

const privateAad = (id: string): string => `disbox/v3/keyring/${id}`;
const dekAad = (id: string): string => `disbox/v3/keyring/${id}/dek`;

export function keyringTableExists(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'keyring'").get() !== undefined;
}

/** Vrai si la base contient au moins une clé : générer une autre clé maîtresse la rendrait illisible. */
export function hasKeyring(db: DatabaseSync): boolean {
  return keyringTableExists(db) && db.prepare('SELECT 1 FROM keyring LIMIT 1').get() !== undefined;
}

function expectedFormat(db: DatabaseSync): KeyringFormat {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version >= BOUND_KEYRING_SCHEMA) {
    return 'bound';
  }
  return version >= FIRST_KEYRING_SCHEMA ? 'unbound' : 'any';
}

function readRows(db: DatabaseSync): KeyringRow[] {
  return db.prepare('SELECT * FROM keyring ORDER BY id').all() as unknown as KeyringRow[];
}

/** Empreinte de tout ce que la ligne porte hors de ses clés privées. */
function rowDigest(row: Omit<KeyringRow, 'private_key_enc'>): string {
  const fields = [row.id, row.status, row.kem, row.kdf, row.public_key, row.dek_wrapped, row.created_at];
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('base64url');
}

/**
 * Scelle les clés privées, avec l'empreinte de la ligne telle qu'elle sera enregistrée et le secret
 * d'origine des sauvegardes. Sans secret d'origine : format d'avant le schéma 9, gardé tel quel.
 */
function sealPrivateKey(kek: Buffer, row: Omit<KeyringRow, 'private_key_enc'>, privateKey: HybridKeyPair, originSecret: Buffer | null): string {
  const content: SealedKeys = {
    ...exportPrivateKey(privateKey),
    ...(originSecret ? { row: rowDigest(row), origin: originSecret.toString('base64url') } : {}),
  };
  return seal(kek, Buffer.from(JSON.stringify(content), 'utf8'), privateAad(row.id)).toString('base64url');
}

/** Clés dérivées de la clé maîtresse (une par jeu de paramètres), effacées de la mémoire après usage. */
function withKeks<T>(secret: Buffer, use: (kekFor: (kdf: string, id: string) => Buffer) => T): T {
  const keks = new Map<string, Buffer>();
  try {
    return use((raw, id) => {
      let kek = keks.get(raw);
      if (!kek) {
        kek = deriveKek(secret, parseKdf(raw, id));
        keks.set(raw, kek);
      }
      return kek;
    });
  } finally {
    for (const kek of keks.values()) {
      kek.fill(0);
    }
  }
}

function parseKdf(raw: string, id: string): KdfParams {
  let kdf: unknown;
  try {
    kdf = JSON.parse(raw);
  } catch {
    kdf = null;
  }
  if (!isKdfParams(kdf)) {
    throw new MasterKeyError(`Trousseau illisible : paramètres de dérivation inconnus pour la clé ${id}.`);
  }
  return kdf;
}

function parseEntry(row: KeyringRow): KeyEntry {
  const kdf = parseKdf(row.kdf, row.id);
  if (row.kem !== HYBRID_KEM) {
    throw new MasterKeyError(`Trousseau : algorithme ${row.kem} non pris en charge par cette version de Disbox.`);
  }
  return {
    id: row.id,
    status: row.status,
    kem: row.kem,
    kdf,
    publicKey: importPublicKey(JSON.parse(row.public_key) as SerializedKeyPair),
    createdAt: row.created_at,
  };
}

/** Clé active, sans la déverrouiller : état du trousseau. */
export function activeKeyEntry(db: DatabaseSync): KeyEntry | null {
  if (!keyringTableExists(db)) {
    return null;
  }
  const row = db.prepare("SELECT * FROM keyring WHERE status = 'active'").get() as KeyringRow | undefined;
  return row ? parseEntry(row) : null;
}

export function wrapDek(publicKey: HybridKeyPair, id: string, dek: Buffer): string {
  const { sharedSecret, encapsulation } = hybridEncapsulate(publicKey);
  return Buffer.concat([encapsulation, seal(sharedSecret, dek, dekAad(id))]).toString('base64url');
}

function unwrapDek(entry: KeyEntry, privateKey: HybridKeyPair, wrapped: string): Buffer {
  const data = Buffer.from(wrapped, 'base64url');
  const secret = hybridDecapsulate(privateKey, entry.publicKey, data.subarray(0, ENCAPSULATION_LENGTH));
  return open(secret, data.subarray(ENCAPSULATION_LENGTH), dekAad(entry.id));
}

export interface CreateKeyOptions {
  readonly now: string;
  readonly kdf?: Omit<KdfParams, 'salt'>;
}

/** Identifiant de la clé suivante : jamais celui d'une clé qui a déjà servi. */
const nextKeyId = (rows: readonly KeyringRow[]): string => `k${Math.max(0, ...rows.map((row) => Number(row.id.slice(1)) || 0)) + 1}`;

/** Ajoute une clé active entièrement neuve : clés privées, clé de données et secret d'origine. */
function insertNewKey(db: DatabaseSync, id: string, kekFor: (kdf: string, id: string) => Buffer, options: CreateKeyOptions): UnlockedKey {
  const kdf = newKdfParams(options.kdf ?? DEFAULT_KDF);
  const { publicKey, privateKey } = generateHybridKeyPair();
  const dek = randomBytes(32);
  const originSecret = randomBytes(32);
  const row: Omit<KeyringRow, 'private_key_enc'> = {
    id,
    status: 'active',
    kem: HYBRID_KEM,
    kdf: JSON.stringify(kdf),
    public_key: JSON.stringify(exportPublicKey(publicKey)),
    dek_wrapped: wrapDek(publicKey, id, dek),
    created_at: options.now,
  };
  db.prepare(
    `INSERT INTO keyring (id, status, kem, kdf, public_key, private_key_enc, dek_wrapped, created_at)
     VALUES (:id, :status, :kem, :kdf, :public_key, :private_key_enc, :dek_wrapped, :created_at)`,
  ).run({ ...row, private_key_enc: sealPrivateKey(kekFor(row.kdf, id), row, privateKey, originSecret) });
  return { id, status: 'active', kem: HYBRID_KEM, kdf, publicKey, privateKey, bound: true, originSecret, dek, createdAt: options.now };
}

/**
 * Crée la première clé du trousseau (ou une nouvelle clé active, les autres passant en retrait). La clé
 * maîtresse doit ouvrir les clés déjà présentes : leur état change, donc leur preuve aussi.
 */
export function createKeyEntry(db: DatabaseSync, secret: Buffer, options: CreateKeyOptions): UnlockedKey {
  db.exec(CREATE_KEYRING);
  return withKeks(secret, (kekFor) => {
    const rows = readRows(db);
    const retire = db.prepare("UPDATE keyring SET status = 'retired', private_key_enc = ? WHERE id = ?");
    for (const row of rows) {
      const { privateKey, originSecret } = unlockRow(row, kekFor, 'any');
      retire.run(sealPrivateKey(kekFor(row.kdf, row.id), { ...row, status: 'retired' }, privateKey, originSecret), row.id);
    }
    return insertNewKey(db, nextKeyId(rows), kekFor, options);
  });
}

/**
 * Rotation complète : une clé neuve, sous une autre clé maîtresse, remplace tout le trousseau. À appeler dans une
 * transaction qui rechiffre aussi toutes les valeurs : elles seraient illisibles sans les anciennes clés.
 */
export function replaceKeyring(db: DatabaseSync, secret: Buffer, options: CreateKeyOptions): UnlockedKey {
  const id = nextKeyId(readRows(db));
  db.exec('DELETE FROM keyring');
  return withKeks(secret, (kekFor) => insertNewKey(db, id, kekFor, options));
}

/**
 * Ouvre une ligne du trousseau : clés privées, preuve d'intégrité, puis clé de données. Rien de ce que
 * la ligne porte en clair n'est utilisé avant d'avoir été comparé à la preuve.
 */
function unlockRow(row: KeyringRow, kekFor: (kdf: string, id: string) => Buffer, format: KeyringFormat): UnlockedKey {
  let sealed: SealedKeys;
  try {
    const serialized = open(kekFor(row.kdf, row.id), Buffer.from(row.private_key_enc, 'base64url'), privateAad(row.id));
    sealed = JSON.parse(serialized.toString('utf8')) as SealedKeys;
  } catch (error) {
    if (error instanceof AuthenticationError) {
      throw new WrongMasterKeyError(
        'Clé maîtresse incorrecte : elle ne déverrouille pas le trousseau de cette base. Vérifiez DISBOX_MASTER_KEY ' +
          '(ou DISBOX_MASTER_KEY_FILE). La base n’a pas été modifiée.',
        { cause: error },
      );
    }
    throw error;
  }
  const bound = sealed.row !== undefined;
  if (bound && format === 'unbound') {
    throw new MasterKeyError(
      'La base est incohérente : son trousseau est plus récent que le schéma qu’elle annonce. Elle a été modifiée hors ' +
        'de Disbox : remettez une copie saine. Rien n’a été modifié.',
    );
  }
  if (bound ? sealed.row !== rowDigest(row) : format === 'bound') {
    throw new MasterKeyError(
      `Trousseau altéré : la clé ${row.id} ne correspond plus à ce que Disbox a enregistré. La base a été modifiée hors ` +
        'de Disbox : remettez une copie saine. Rien n’a été modifié.',
    );
  }
  const entry = parseEntry(row);
  const originSecret = sealed.origin === undefined ? null : Buffer.from(sealed.origin, 'base64url');
  const privateKey = importPrivateKey(sealed);
  let dek: Buffer;
  try {
    dek = unwrapDek(entry, privateKey, row.dek_wrapped);
  } catch (error) {
    throw new MasterKeyError(`Trousseau altéré : la clé de données ${row.id} est illisible.`, { cause: error });
  }
  return { ...entry, privateKey, bound, originSecret, dek };
}

/** Ouvre une ligne du trousseau exportée dans l'en-tête d'une sauvegarde. */
export function unlockExportedKey(row: KeyringRow, secret: Buffer, format: KeyringFormat): UnlockedKey {
  return withKeks(secret, (kekFor) => unlockRow(row, kekFor, format));
}

/** Déverrouille toutes les clés du trousseau ; `MasterKeyError` si la clé maîtresse est incorrecte ou le trousseau altéré. */
export function unlockKeyring(db: DatabaseSync, secret: Buffer): UnlockedKeyring {
  const format = expectedFormat(db);
  const keys = withKeks(secret, (kekFor) => new Map(readRows(db).map((row) => [row.id, unlockRow(row, kekFor, format)])));
  const active = [...keys.values()].find((key) => key.status === 'active');
  if (!active) {
    throw new MasterKeyError('Trousseau incomplet : aucune clé active.');
  }
  return { active, keys };
}

/**
 * Migration vers le schéma 9 : ajoute à chaque ligne la preuve de son intégrité et son secret d'origine,
 * dans la transaction en cours, puis relit le trousseau. Renvoie le nombre de lignes complétées.
 */
export function bindKeyring(db: DatabaseSync, secret: Buffer): number {
  const format = expectedFormat(db);
  return withKeks(secret, (kekFor) => {
    const update = db.prepare('UPDATE keyring SET private_key_enc = ? WHERE id = ?');
    let completed = 0;
    for (const row of readRows(db)) {
      const { privateKey, bound } = unlockRow(row, kekFor, format);
      if (!bound) {
        update.run(sealPrivateKey(kekFor(row.kdf, row.id), row, privateKey, randomBytes(32)), row.id);
        completed += 1;
      }
    }
    for (const row of readRows(db)) {
      unlockRow(row, kekFor, 'bound');
    }
    return completed;
  });
}

/**
 * Changement de clé maîtresse : ré-enveloppe les clés privées avec la nouvelle KEK (nouveau sel).
 * La clé de données ne change pas : aucune donnée n'est rechiffrée. Une seule transaction.
 */
export function rewrapKeyring(
  db: DatabaseSync,
  oldSecret: Buffer,
  newSecret: Buffer,
  kdfBase: Omit<KdfParams, 'salt'> = DEFAULT_KDF,
): number {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { keys } = unlockKeyring(db, oldSecret);
    const kdf = JSON.stringify(newKdfParams(kdfBase));
    const update = db.prepare('UPDATE keyring SET kdf = ?, private_key_enc = ? WHERE id = ?');
    withKeks(newSecret, (kekFor) => {
      for (const row of readRows(db)) {
        const key = keys.get(row.id);
        if (key) {
          update.run(kdf, sealPrivateKey(kekFor(kdf, row.id), { ...row, kdf }, key.privateKey, key.originSecret), row.id);
        }
      }
    });
    // Preuve avant de valider : la nouvelle clé déverrouille bien tout le trousseau.
    unlockKeyring(db, newSecret);
    db.exec('COMMIT');
    return keys.size;
  } catch (error) {
    rollback(db);
    throw error;
  }
}
