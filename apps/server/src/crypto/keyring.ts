/**
 * Trousseau (table `keyring`, dans la base) : la base et la clé maîtresse suffisent à tout relire.
 *
 * clé maîtresse ─Argon2id→ KEK ─AES-256-GCM→ clés privées X25519 + ML-KEM-768
 *                                                 └─KEM hybride→ clé de données (DEK)
 *
 * La clé publique hybride reste en clair : elle permet de chiffrer (sauvegardes) sans la clé
 * maîtresse. `kem` et l'identifiant de clé (`k1`, `k2`…) permettent de changer d'algorithme plus tard.
 */
import { randomBytes } from 'node:crypto';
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

interface KeyringRow {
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
  /** Clé de données : 32 octets, à ne jamais journaliser. */
  readonly dek: Buffer;
}

export interface UnlockedKeyring {
  readonly active: UnlockedKey;
  readonly keys: ReadonlyMap<string, UnlockedKey>;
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

function parseEntry(row: KeyringRow): KeyEntry {
  const kdf: unknown = JSON.parse(row.kdf);
  if (!isKdfParams(kdf)) {
    throw new MasterKeyError(`Trousseau illisible : paramètres de dérivation inconnus pour la clé ${row.id}.`);
  }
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

/** Clé publique active : suffit pour chiffrer une sauvegarde, sans clé maîtresse. */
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

/** Crée la première clé du trousseau (ou une nouvelle clé active, les autres passant en retrait). */
export function createKeyEntry(db: DatabaseSync, secret: Buffer, options: CreateKeyOptions): UnlockedKey {
  db.exec(CREATE_KEYRING);
  const { count } = db.prepare('SELECT count(*) AS count FROM keyring').get() as { count: number };
  const id = `k${count + 1}`;
  const kdf = newKdfParams(options.kdf ?? DEFAULT_KDF);
  const { publicKey, privateKey } = generateHybridKeyPair();
  const dek = randomBytes(32);
  const kek = deriveKek(secret, kdf);
  const privateKeyEnc = seal(kek, Buffer.from(JSON.stringify(exportPrivateKey(privateKey)), 'utf8'), privateAad(id));
  db.exec("UPDATE keyring SET status = 'retired' WHERE status = 'active'");
  db.prepare(
    `INSERT INTO keyring (id, status, kem, kdf, public_key, private_key_enc, dek_wrapped, created_at)
     VALUES (?, 'active', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    HYBRID_KEM,
    JSON.stringify(kdf),
    JSON.stringify(exportPublicKey(publicKey)),
    privateKeyEnc.toString('base64url'),
    wrapDek(publicKey, id, dek),
    options.now,
  );
  return { id, status: 'active', kem: HYBRID_KEM, kdf, publicKey, privateKey, dek, createdAt: options.now };
}

function unlockRow(row: KeyringRow, secret: Buffer, keks: Map<string, Buffer>): UnlockedKey {
  const entry = parseEntry(row);
  let kek = keks.get(row.kdf);
  if (!kek) {
    kek = deriveKek(secret, entry.kdf);
    keks.set(row.kdf, kek);
  }
  let privateKey: HybridKeyPair;
  try {
    const serialized = open(kek, Buffer.from(row.private_key_enc, 'base64url'), privateAad(row.id));
    privateKey = importPrivateKey(JSON.parse(serialized.toString('utf8')) as SerializedKeyPair);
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
  let dek: Buffer;
  try {
    dek = unwrapDek(entry, privateKey, row.dek_wrapped);
  } catch (error) {
    throw new MasterKeyError(`Trousseau altéré : la clé de données ${row.id} est illisible.`, { cause: error });
  }
  return { ...entry, privateKey, dek };
}

/** Déverrouille toutes les clés du trousseau ; `MasterKeyError` si la clé maîtresse est incorrecte. */
export function unlockKeyring(db: DatabaseSync, secret: Buffer): UnlockedKeyring {
  const rows = db.prepare('SELECT * FROM keyring ORDER BY id').all() as unknown as KeyringRow[];
  const keks = new Map<string, Buffer>();
  const keys = new Map<string, UnlockedKey>();
  for (const row of rows) {
    keys.set(row.id, unlockRow(row, secret, keks));
  }
  const active = [...keys.values()].find((key) => key.status === 'active');
  if (!active) {
    throw new MasterKeyError('Trousseau incomplet : aucune clé active.');
  }
  return { active, keys };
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
    const kdf = newKdfParams(kdfBase);
    const kek = deriveKek(newSecret, kdf);
    const update = db.prepare('UPDATE keyring SET kdf = ?, private_key_enc = ? WHERE id = ?');
    for (const key of keys.values()) {
      const sealed = seal(kek, Buffer.from(JSON.stringify(exportPrivateKey(key.privateKey)), 'utf8'), privateAad(key.id));
      update.run(JSON.stringify(kdf), sealed.toString('base64url'), key.id);
    }
    // Preuve avant de valider : la nouvelle clé déverrouille bien tout le trousseau.
    unlockKeyring(db, newSecret);
    db.exec('COMMIT');
    return keys.size;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
