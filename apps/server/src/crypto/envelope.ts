/**
 * Enveloppe des champs chiffrés en base : `dbx3.<id de clé>.<base64url(nonce ‖ chiffré ‖ tag)>`,
 * en AES-256-GCM avec une donnée associée qui lie la valeur à sa ligne :
 * `disbox/v3/<table>/<colonne>/<id de ligne>` (une valeur copiée sur une autre ligne est rejetée).
 *
 * Une valeur sans ce préfixe n'a pas été écrite par Disbox : elle est refusée. Seuls la migration depuis une
 * base en clair et la commande de réparation (`encrypt-database.ts`) savent en lire.
 */
import { createHmac, hkdfSync } from 'node:crypto';
import { normalizeName } from '@disbox/shared';
import { AuthenticationError, open, seal } from './aead.ts';
import type { KeyEntry, UnlockedKey, UnlockedKeyring } from './keyring.ts';

export const FIELD_PREFIX = 'dbx3.';
const KEY_ID = /^k\d{1,6}$/;

export function isSealedField(value: string): boolean {
  return value.startsWith(FIELD_PREFIX);
}

/** Usages des empreintes à clé : sceau d'une session, comparaison du mot de passe d'un démarrage à l'autre, appareil connu. */
const MAC_PURPOSES = ['session', 'password', 'device'] as const;
export type MacPurpose = (typeof MAC_PURPOSES)[number];

/** Sous-clés de la clé de données, une par usage. */
export interface DataKeys {
  readonly field: Buffer;
  readonly nameHmac: Buffer;
  readonly fileKey: Buffer;
  readonly mac: Readonly<Record<MacPurpose, Buffer>>;
}

function subkey(dek: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', dek, Buffer.alloc(0), info, 32));
}

export function deriveDataKeys(dek: Buffer): DataKeys {
  return {
    field: subkey(dek, 'disbox/v3/field'),
    nameHmac: subkey(dek, 'disbox/v3/name-hmac'),
    fileKey: subkey(dek, 'disbox/v3/file-key'),
    mac: Object.fromEntries(MAC_PURPOSES.map((purpose) => [purpose, subkey(dek, `disbox/v3/mac/${purpose}`)])) as Record<MacPurpose, Buffer>,
  };
}

/** Valeur chiffrée illisible : altérée, déplacée sur une autre ligne, ou clé inconnue. */
export class FieldDecryptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FieldDecryptionError';
  }
}

/** Ce qu'il faut pour faire une sauvegarde : clé publique active et secret d'origine (à ne jamais journaliser). */
export interface BackupIdentity extends KeyEntry {
  readonly originSecret: Buffer;
}

export type RowId = string | number;

const fieldAad = (table: string, column: string, rowId: RowId): string => `disbox/v3/${table}/${column}/${rowId}`;

function identityOf({ id, status, kem, kdf, publicKey, createdAt, originSecret }: UnlockedKey): BackupIdentity | null {
  return originSecret ? { id, status, kem, kdf, publicKey, createdAt, originSecret } : null;
}

/** Chiffre et déchiffre les colonnes sensibles de la base ; testable avec une clé fixe. */
export class FieldCipher {
  #keys: ReadonlyMap<string, DataKeys>;
  #activeId: string;
  #active: DataKeys;
  #backupIdentity: BackupIdentity | null = null;

  constructor(deks: ReadonlyMap<string, Buffer>, activeKeyId: string) {
    const keys = new Map<string, DataKeys>();
    for (const [id, dek] of deks) {
      if (!KEY_ID.test(id)) {
        throw new TypeError(`Identifiant de clé invalide : ${id}`);
      }
      keys.set(id, deriveDataKeys(dek));
    }
    const active = keys.get(activeKeyId);
    if (!active) {
      throw new TypeError(`Clé active ${activeKeyId} absente.`);
    }
    this.#keys = keys;
    this.#activeId = activeKeyId;
    this.#active = active;
  }

  static fromKeyring({ active, keys }: UnlockedKeyring): FieldCipher {
    const cipher = new FieldCipher(new Map([...keys].map(([id, key]) => [id, key.dek])), active.id);
    cipher.#backupIdentity = identityOf(active);
    return cipher;
  }

  /** Identité des sauvegardes de cette base ; `null` pour un trousseau d'avant le schéma 9. */
  get backupIdentity(): BackupIdentity | null {
    return this.#backupIdentity;
  }

  get activeKeyId(): string {
    return this.#activeId;
  }

  /**
   * Reprend les clés d'un autre chiffreur (base restaurée depuis une sauvegarde) : les dépôts qui
   * partagent ce chiffreur lisent aussitôt les données restaurées.
   */
  adopt(other: FieldCipher): void {
    this.#keys = other.#keys;
    this.#activeId = other.#activeId;
    this.#active = other.#active;
    this.#backupIdentity = other.#backupIdentity;
  }

  #seal(key: Buffer, aad: string, plaintext: Buffer): string {
    return `${FIELD_PREFIX}${this.#activeId}.${seal(key, plaintext, aad).toString('base64url')}`;
  }

  #open(pick: (keys: DataKeys) => Buffer, aad: string, value: string): Buffer {
    const [, keyId = '', body = '', ...rest] = value.split('.');
    const keys = this.#keys.get(keyId);
    if (!keys || rest.length > 0 || body === '') {
      throw new FieldDecryptionError(`Valeur chiffrée inutilisable (${aad}) : clé ${keyId || '?'} inconnue ou format invalide.`);
    }
    try {
      return open(pick(keys), Buffer.from(body, 'base64url'), aad);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        throw new FieldDecryptionError(`Valeur chiffrée altérée ou déplacée (${aad}).`, { cause: error });
      }
      throw error;
    }
  }

  encrypt(table: string, column: string, rowId: RowId, value: string): string {
    return this.#seal(this.#active.field, fieldAad(table, column, rowId), Buffer.from(value, 'utf8'));
  }

  decrypt(table: string, column: string, rowId: RowId, value: string): string {
    if (!isSealedField(value)) {
      throw new FieldDecryptionError(`Valeur non chiffrée refusée (${fieldAad(table, column, rowId)}).`);
    }
    return this.#open((keys) => keys.field, fieldAad(table, column, rowId), value).toString('utf8');
  }

  encryptNullable(table: string, column: string, rowId: RowId, value: string | null): string | null {
    return value === null ? null : this.encrypt(table, column, rowId, value);
  }

  decryptNullable(table: string, column: string, rowId: RowId, value: string | null): string | null {
    return value === null ? null : this.decrypt(table, column, rowId, value);
  }

  /** Empreinte du nom normalisé : garde l'unicité des noms dans un dossier sans révéler le nom. */
  nameHmac(name: string): string {
    return createHmac('sha256', this.#active.nameHmac).update(normalizeName(name), 'utf8').digest('hex');
  }

  /** Empreinte à clé (HMAC-SHA-256) d'un texte, avec la clé active : ne peut être refaite sans le trousseau. */
  mac(purpose: MacPurpose, text: string): Buffer {
    return createHmac('sha256', this.#active.mac[purpose]).update(text, 'utf8').digest();
  }

  sealFileKey(fileId: number, key: Buffer): string {
    return this.#seal(this.#active.fileKey, fieldAad('files', 'file_key', fileId), key);
  }

  openFileKey(fileId: number, value: string): Buffer {
    return this.#open((keys) => keys.fileKey, fieldAad('files', 'file_key', fileId), value);
  }
}
