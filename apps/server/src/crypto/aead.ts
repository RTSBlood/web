import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
/** Octets ajoutés par `seal` : nonce et tag. */
export const SEAL_OVERHEAD = NONCE_LENGTH + TAG_LENGTH;

/** Échec d'authentification AES-GCM : mauvaise clé, donnée altérée ou déplacée. */
export class AuthenticationError extends Error {
  constructor(message = 'Donnée chiffrée illisible : clé incorrecte ou donnée altérée.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AuthenticationError';
  }
}

/** AES-256-GCM, nonce aléatoire : renvoie `nonce ‖ chiffré ‖ tag`. */
export function seal(key: Buffer, plaintext: Uint8Array, aad: string | Uint8Array): Buffer {
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(typeof aad === 'string' ? Buffer.from(aad, 'utf8') : aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

export function open(key: Buffer, sealed: Uint8Array, aad: string | Uint8Array): Buffer {
  if (sealed.length < SEAL_OVERHEAD) {
    throw new AuthenticationError('Donnée chiffrée tronquée.');
  }
  const data = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, NONCE_LENGTH), { authTagLength: TAG_LENGTH });
  decipher.setAAD(typeof aad === 'string' ? Buffer.from(aad, 'utf8') : aad);
  decipher.setAuthTag(data.subarray(data.length - TAG_LENGTH));
  try {
    return Buffer.concat([decipher.update(data.subarray(NONCE_LENGTH, data.length - TAG_LENGTH)), decipher.final()]);
  } catch (error) {
    throw new AuthenticationError(undefined, { cause: error });
  }
}
