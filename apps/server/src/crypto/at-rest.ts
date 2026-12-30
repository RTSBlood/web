import type { DatabaseSync } from 'node:sqlite';
import { FieldCipher } from './envelope.ts';
import { bindKeyring, createKeyEntry, hasKeyring, unlockKeyring } from './keyring.ts';
import { DEFAULT_KDF, type KdfParams } from './master-key.ts';

/** Donne le chiffreur d'une base : crée le trousseau au besoin, sinon le déverrouille. */
export interface KeyProvider {
  cipherFor(db: DatabaseSync): FieldCipher;
  /** Migration vers le schéma 9 : authentifie les lignes du trousseau ; renvoie leur nombre. */
  bindKeyring(db: DatabaseSync): number;
}

export interface MasterKeyringOptions {
  readonly kdf?: Omit<KdfParams, 'salt'>;
  readonly now?: () => string;
}

/** Fournisseur de clés à partir de la clé maîtresse. */
export class MasterKeyring implements KeyProvider {
  readonly #secret: Buffer;
  readonly #kdf: Omit<KdfParams, 'salt'>;
  readonly #now: () => string;

  constructor(secret: Buffer, options: MasterKeyringOptions = {}) {
    this.#secret = secret;
    this.#kdf = options.kdf ?? DEFAULT_KDF;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  cipherFor(db: DatabaseSync): FieldCipher {
    if (!hasKeyring(db)) {
      // Appelé dans la transaction de migration : si elle échoue, le trousseau disparaît avec elle.
      const created = createKeyEntry(db, this.#secret, { now: this.#now(), kdf: this.#kdf });
      return FieldCipher.fromKeyring({ active: created, keys: new Map([[created.id, created]]) });
    }
    return FieldCipher.fromKeyring(unlockKeyring(db, this.#secret));
  }

  bindKeyring(db: DatabaseSync): number {
    return bindKeyring(db, this.#secret);
  }
}
