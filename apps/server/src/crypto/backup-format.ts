/**
 * Format DBXB : sauvegarde chiffrée de la base, restaurable avec la seule clé maîtresse.
 *
 * 'DBXB' (4 octets) ‖ version (1) ‖ longueur de l'en-tête (u32, petit-boutiste) ‖ en-tête JSON ‖ charge utile
 *
 * L'en-tête (en clair, mais authentifié : son SHA-256 entre dans la donnée associée de chaque segment)
 * porte la version de l'application et du schéma, la date, l'identifiant de clé, le KEM, la clé X25519
 * éphémère, le chiffré ML-KEM et l'export du trousseau (clés privées toujours enveloppées par la clé dérivée
 * de la clé maîtresse, avec la preuve d'intégrité de chaque ligne).
 *
 * Clé de la charge utile = HKDF-SHA-256(secret hybride ‖ secret d'origine). Le secret d'origine est scellé
 * dans le trousseau, avec les clés privées : seule une installation qui a la clé maîtresse peut faire une
 * sauvegarde lisible. Le format 1 (Disbox 3.0) n'a pas ce secret, son origine ne peut pas être vérifiée : il
 * n'est lu que sur demande explicite.
 *
 * Charge utile : base compressée (zstd), en segments de 1 Mio chiffrés en AES-256-GCM ; nonce = préfixe
 * aléatoire de 8 octets ‖ compteur u32 ; donnée associée = SHA-256(en-tête) ‖ indicateur « dernier
 * segment » ; une troncature ou un réordonnancement est donc détecté.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import type { BackupIdentity } from './envelope.ts';
import { ENCAPSULATION_LENGTH, hybridDecapsulate, hybridEncapsulate } from './hybrid-kem.ts';
import { unlockExportedKey, type KeyringRow, type UnlockedKey } from './keyring.ts';
import { MasterKeyError, WrongMasterKeyError } from './master-key.ts';

const MAGIC = Buffer.from('DBXB', 'ascii');
const OLD_VERSION = 1;
export const BACKUP_VERSION = 2;
export const SEGMENT_SIZE = 1024 * 1024;
const TAG_LENGTH = 16;
/** Plafonds de lecture, largement au-dessus d'une vraie sauvegarde. */
const MAX_HEADER_SIZE = 1024 * 1024;
const MAX_KEYRING_LENGTH = 100;
const MAX_DATABASE_SIZE = 1024 * 1024 * 1024;

export interface BackupHeader {
  readonly format: 'DBXB';
  readonly version: number;
  readonly app: string;
  readonly schema: number;
  readonly createdAt: string;
  readonly keyId: string;
  readonly kem: string;
  /** Clé publique X25519 éphémère (32 octets, base64url). */
  readonly ephemeral: string;
  /** Chiffré ML-KEM-768 (base64url). */
  readonly mlkemCiphertext: string;
  readonly keyring: readonly KeyringRow[];
  readonly compression: 'zstd';
  readonly segmentSize: number;
  /** Préfixe des nonces (8 octets, base64url). */
  readonly noncePrefix: string;
}

export class BackupFormatError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackupFormatError';
  }
}

/** Sauvegarde au format 1 : lisible, mais son origine ne peut pas être vérifiée. */
export class OldBackupFormatError extends BackupFormatError {
  constructor() {
    super('Cette sauvegarde est à l’ancien format (Disbox 3.0) : son origine ne peut pas être vérifiée.');
    this.name = 'OldBackupFormatError';
  }
}

/** Clé de la charge utile ; sans secret d'origine pour le format 1. */
function backupKey(sharedSecret: Buffer, originSecret: Buffer | null): Buffer {
  return originSecret
    ? Buffer.from(hkdfSync('sha256', Buffer.concat([sharedSecret, originSecret]), Buffer.alloc(0), 'disbox/v3/backup/2', 32))
    : Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.alloc(0), 'disbox/v3/backup', 32));
}

function segmentNonce(prefix: Buffer, counter: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeUInt32BE(counter, 8);
  return nonce;
}

function segmentAad(headerHash: Buffer, last: boolean): Buffer {
  return Buffer.concat([headerHash, Buffer.from([last ? 1 : 0])]);
}

export function exportKeyring(db: DatabaseSync): KeyringRow[] {
  return db.prepare('SELECT * FROM keyring ORDER BY id').all() as unknown as KeyringRow[];
}

export interface BackupMeta {
  readonly app: string;
  readonly schema: number;
  readonly createdAt: string;
}

/** Chiffre une base (octets du fichier SQLite) vers la clé active du trousseau, avec son secret d'origine. */
export function encryptBackup(database: Buffer, meta: BackupMeta, identity: BackupIdentity, keyring: readonly KeyringRow[]): Buffer {
  const { sharedSecret, encapsulation } = hybridEncapsulate(identity.publicKey);
  const noncePrefix = randomBytes(8);
  const header: BackupHeader = {
    format: 'DBXB',
    version: BACKUP_VERSION,
    app: meta.app,
    schema: meta.schema,
    createdAt: meta.createdAt,
    keyId: identity.id,
    kem: identity.kem,
    ephemeral: encapsulation.subarray(0, 32).toString('base64url'),
    mlkemCiphertext: encapsulation.subarray(32).toString('base64url'),
    keyring,
    compression: 'zstd',
    segmentSize: SEGMENT_SIZE,
    noncePrefix: noncePrefix.toString('base64url'),
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const headerHash = createHash('sha256').update(headerBytes).digest();
  const key = backupKey(sharedSecret, identity.originSecret);
  const compressed = zstdCompressSync(database);
  const parts: Buffer[] = [];
  const prefix = Buffer.alloc(9);
  MAGIC.copy(prefix, 0);
  prefix.writeUInt8(BACKUP_VERSION, 4);
  prefix.writeUInt32LE(headerBytes.length, 5);
  parts.push(prefix, headerBytes);
  const segments = Math.max(1, Math.ceil(compressed.length / SEGMENT_SIZE));
  for (let index = 0; index < segments; index += 1) {
    const plain = compressed.subarray(index * SEGMENT_SIZE, (index + 1) * SEGMENT_SIZE);
    const cipher = createCipheriv('aes-256-gcm', key, segmentNonce(noncePrefix, index), { authTagLength: TAG_LENGTH });
    cipher.setAAD(segmentAad(headerHash, index === segments - 1));
    parts.push(cipher.update(plain), cipher.final(), cipher.getAuthTag());
  }
  return Buffer.concat(parts);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const decodedLength = (value: unknown): number => (typeof value === 'string' ? Buffer.from(value, 'base64url').length : -1);

const KEYRING_FIELDS = ['id', 'status', 'kem', 'kdf', 'public_key', 'private_key_enc', 'dek_wrapped', 'created_at'] as const satisfies (keyof KeyringRow)[];

function isKeyringRow(value: unknown): value is KeyringRow {
  const row = value as Partial<KeyringRow> | null;
  return typeof row === 'object' && row !== null && KEYRING_FIELDS.every((field) => typeof row[field] === 'string');
}

/** L'en-tête est lu avant d'être authentifié : chaque champ est contrôlé avant de servir à quoi que ce soit. */
function isBackupHeader(value: unknown, version: number): value is BackupHeader {
  const header = value as Partial<BackupHeader> | null;
  return (
    typeof header === 'object' &&
    header !== null &&
    header.format === 'DBXB' &&
    header.version === version &&
    isText(header.app) &&
    Number.isSafeInteger(header.schema) &&
    isText(header.createdAt) &&
    !Number.isNaN(Date.parse(header.createdAt)) &&
    isText(header.keyId) &&
    isText(header.kem) &&
    decodedLength(header.ephemeral) === 32 &&
    decodedLength(header.mlkemCiphertext) === ENCAPSULATION_LENGTH - 32 &&
    header.compression === 'zstd' &&
    header.segmentSize === SEGMENT_SIZE &&
    decodedLength(header.noncePrefix) === 8 &&
    Array.isArray(header.keyring) &&
    header.keyring.length > 0 &&
    header.keyring.length <= MAX_KEYRING_LENGTH &&
    (header.keyring as unknown[]).every(isKeyringRow)
  );
}

/** Lit l'en-tête sans rien déchiffrer (affichage, choix de la clé). */
export function readBackupHeader(data: Buffer): { header: BackupHeader; headerBytes: Buffer; payload: Buffer } {
  if (data.length < 9 || !data.subarray(0, 4).equals(MAGIC)) {
    throw new BackupFormatError('Ce fichier n’est pas une sauvegarde Disbox (signature DBXB absente).');
  }
  const version = data[4] ?? 0;
  if (version !== OLD_VERSION && version !== BACKUP_VERSION) {
    throw new BackupFormatError(`Version de sauvegarde ${version} non prise en charge par cette version de Disbox.`);
  }
  const length = data.readUInt32LE(5);
  if (length > MAX_HEADER_SIZE) {
    throw new BackupFormatError('En-tête de sauvegarde trop grand : restauration refusée.');
  }
  if (9 + length > data.length) {
    throw new BackupFormatError('Sauvegarde tronquée (en-tête incomplet).');
  }
  const headerBytes = data.subarray(9, 9 + length);
  let header: unknown;
  try {
    header = JSON.parse(headerBytes.toString('utf8'));
  } catch (error) {
    throw new BackupFormatError('En-tête de sauvegarde illisible.', { cause: error });
  }
  if (!isBackupHeader(header, version)) {
    throw new BackupFormatError('En-tête de sauvegarde incomplet ou incohérent.');
  }
  return { header, headerBytes, payload: data.subarray(9 + length) };
}

export interface DecryptOptions {
  /** Lire aussi le format 1, dont l'origine ne peut pas être vérifiée. */
  readonly allowOldFormat?: boolean;
  /** Taille maximale de la base décompressée, en octets. */
  readonly maxDatabaseSize?: number;
}

/** Clé de la charge utile, retrouvée avec la clé maîtresse. */
function openBackupKey(header: BackupHeader, secret: Buffer): Buffer {
  const row = header.keyring.find((key) => key.id === header.keyId);
  if (!row) {
    throw new BackupFormatError(`Clé ${header.keyId} absente du trousseau de la sauvegarde.`);
  }
  let unlocked: UnlockedKey;
  try {
    unlocked = unlockExportedKey(row, secret, header.version === OLD_VERSION ? 'unbound' : 'bound');
  } catch (error) {
    if (error instanceof WrongMasterKeyError) {
      throw new MasterKeyError(
        'Clé maîtresse incorrecte pour cette sauvegarde : il faut la clé maîtresse de l’installation qui l’a créée.',
        { cause: error },
      );
    }
    throw error;
  }
  if (header.version !== OLD_VERSION && !unlocked.originSecret) {
    throw new BackupFormatError('Trousseau de sauvegarde incomplet.');
  }
  const encapsulation = Buffer.concat([Buffer.from(header.ephemeral, 'base64url'), Buffer.from(header.mlkemCiphertext, 'base64url')]);
  return backupKey(hybridDecapsulate(unlocked.privateKey, unlocked.publicKey, encapsulation), unlocked.originSecret);
}

/** Déchiffre une sauvegarde avec la clé maîtresse ; renvoie les octets du fichier SQLite et l'en-tête authentifié. */
export function decryptBackup(data: Buffer, secret: Buffer, options: DecryptOptions = {}): { database: Buffer; header: BackupHeader } {
  const { header, headerBytes, payload } = readBackupHeader(data);
  if (header.version === OLD_VERSION && options.allowOldFormat !== true) {
    throw new OldBackupFormatError();
  }
  const key = openBackupKey(header, secret);
  const headerHash = createHash('sha256').update(headerBytes).digest();
  const noncePrefix = Buffer.from(header.noncePrefix, 'base64url');
  const segmentBytes = SEGMENT_SIZE + TAG_LENGTH;
  const plain: Buffer[] = [];
  let offset = 0;
  for (let index = 0; offset < payload.length; index += 1) {
    const chunk = payload.subarray(offset, offset + segmentBytes);
    offset += chunk.length;
    if (chunk.length <= TAG_LENGTH) {
      throw new BackupFormatError('Sauvegarde tronquée (segment incomplet).');
    }
    const last = offset >= payload.length;
    const decipher = createDecipheriv('aes-256-gcm', key, segmentNonce(noncePrefix, index), { authTagLength: TAG_LENGTH });
    decipher.setAAD(segmentAad(headerHash, last));
    decipher.setAuthTag(chunk.subarray(chunk.length - TAG_LENGTH));
    try {
      plain.push(decipher.update(chunk.subarray(0, chunk.length - TAG_LENGTH)), decipher.final());
    } catch (error) {
      throw new BackupFormatError(`Sauvegarde altérée ou tronquée (segment ${index + 1}) : restauration refusée.`, { cause: error });
    }
  }
  if (plain.length === 0) {
    throw new BackupFormatError('Sauvegarde vide.');
  }
  const maxOutputLength = options.maxDatabaseSize ?? MAX_DATABASE_SIZE;
  let database: Buffer;
  try {
    database = zstdDecompressSync(Buffer.concat(plain), { maxOutputLength });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      const limit = Math.round(maxOutputLength / (1024 * 1024));
      throw new BackupFormatError(`La base de cette sauvegarde dépasse la taille maximale acceptée (${limit} Mio).`, { cause: error });
    }
    throw new BackupFormatError('Décompression de la sauvegarde impossible.', { cause: error });
  }
  return { database, header };
}
