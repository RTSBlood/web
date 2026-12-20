/**
 * Chiffrement du contenu des fichiers sur Discord (format `DBX1`), en WebCrypto standard
 * (AES-256-GCM), utilisable dans le navigateur comme dans Node.js.
 *
 * Morceau sur Discord : `'DBX1'` (4 octets) ‖ version (1 octet) ‖ nonce aléatoire (12) ‖ chiffré ‖ tag (16).
 * Donnée associée : `disbox/v3/chunk/<id du fichier>/<position en clair>/<taille en clair>`, ce qui
 * empêche de réordonner, de déplacer ou de substituer des morceaux. Le nonce est toujours aléatoire :
 * après un changement de palier, un même index de morceau peut porter un autre contenu.
 */
import { toHex } from './hash.ts';

export const DBX1_MAGIC = new Uint8Array([0x44, 0x42, 0x58, 0x31]); // « DBX1 »
export const DBX1_VERSION = 1;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_LENGTH = DBX1_MAGIC.length + 1 + NONCE_LENGTH;
/** Octets ajoutés à chaque morceau chiffré (33). */
export const DBX1_OVERHEAD = HEADER_LENGTH + TAG_LENGTH;

/** Clé WebCrypto d'un fichier (type commun au navigateur et à Node.js). */
export type FileKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export class ContentDecryptionError extends Error {
  constructor(message = 'Morceau chiffré illisible : altéré, déplacé ou clé incorrecte.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'ContentDecryptionError';
  }
}

export function chunkAad(fileId: number, offset: number, plainSize: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`disbox/v3/chunk/${fileId}/${offset}/${plainSize}`);
}

/** Importe la clé d'un fichier (32 octets) ; non extractible. */
export function importFileKey(raw: Uint8Array<ArrayBuffer>): Promise<FileKey> {
  if (raw.length !== 32) {
    throw new TypeError('Clé de fichier invalide.');
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function encryptChunk(
  key: FileKey,
  fileId: number,
  offset: number,
  plain: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: chunkAad(fileId, offset, plain.length), tagLength: TAG_LENGTH * 8 },
      key,
      plain,
    ),
  );
  const out = new Uint8Array(HEADER_LENGTH + sealed.length);
  out.set(DBX1_MAGIC, 0);
  out[DBX1_MAGIC.length] = DBX1_VERSION;
  out.set(nonce, DBX1_MAGIC.length + 1);
  out.set(sealed, HEADER_LENGTH);
  return out;
}

/** Déchiffre un morceau entier : le tag est vérifié avant de rendre le moindre octet. */
export async function decryptChunk(
  key: FileKey,
  fileId: number,
  offset: number,
  plainSize: number,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (data.length !== plainSize + DBX1_OVERHEAD || !DBX1_MAGIC.every((byte, index) => data[index] === byte)) {
    throw new ContentDecryptionError('Morceau chiffré mal formé (en-tête ou taille inattendus).');
  }
  if (data[DBX1_MAGIC.length] !== DBX1_VERSION) {
    throw new ContentDecryptionError(`Version de chiffrement ${data[DBX1_MAGIC.length]} inconnue.`);
  }
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: data.subarray(DBX1_MAGIC.length + 1, HEADER_LENGTH),
        additionalData: chunkAad(fileId, offset, plainSize),
        tagLength: TAG_LENGTH * 8,
      },
      key,
      data.subarray(HEADER_LENGTH),
    );
    return new Uint8Array(plain);
  } catch (error) {
    throw new ContentDecryptionError(undefined, { cause: error });
  }
}

/** Empreinte SHA-256 en hexadécimal d'un tampon. */
export async function sha256Bytes(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', data));
}
