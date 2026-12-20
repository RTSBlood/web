/**
 * KEM hybride X25519 + ML-KEM-768 : un secret partagé reste sûr tant que l'un des deux tient
 * (X25519 contre les attaques classiques actuelles, ML-KEM contre un futur ordinateur quantique).
 *
 * Combinaison des deux secrets dans l'esprit de X-Wing (draft-connolly-cfrg-xwing-kem-11,
 * section 5.3) : `SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ XWingLabel)`, où `ss_M` est le secret
 * ML-KEM, `ss_X` le secret X25519, `ct_X` la clé publique X25519 éphémère, `pk_X` la clé publique
 * X25519 du destinataire, et `XWingLabel` les 6 octets `\.//^\` (5c2e2f2f5e5c). Différence avec
 * X-Wing : les deux paires de clés sont générées séparément par OpenSSL (pas de graine commune),
 * d'où un identifiant propre, `X25519MLKEM768`.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto';

export const HYBRID_KEM = 'X25519MLKEM768';
export type KemId = typeof HYBRID_KEM;

const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex');
const X25519_LENGTH = 32;
const MLKEM768_CIPHERTEXT_LENGTH = 1088;
/** Longueur d'une encapsulation : clé X25519 éphémère puis chiffré ML-KEM. */
export const ENCAPSULATION_LENGTH = X25519_LENGTH + MLKEM768_CIPHERTEXT_LENGTH;

export interface HybridKeyPair {
  readonly x25519: KeyObject;
  readonly mlkem: KeyObject;
}

/** Clés publiques ou privées sérialisées (SPKI / PKCS#8 DER en base64url). */
export interface SerializedKeyPair {
  readonly x25519: string;
  readonly mlkem: string;
}

export function generateHybridKeyPair(): { publicKey: HybridKeyPair; privateKey: HybridKeyPair } {
  const x25519 = generateKeyPairSync('x25519');
  const mlkem = generateKeyPairSync('ml-kem-768');
  return {
    publicKey: { x25519: x25519.publicKey, mlkem: mlkem.publicKey },
    privateKey: { x25519: x25519.privateKey, mlkem: mlkem.privateKey },
  };
}

export function exportPublicKey(key: HybridKeyPair): SerializedKeyPair {
  const der = (object: KeyObject): string => object.export({ type: 'spki', format: 'der' }).toString('base64url');
  return { x25519: der(key.x25519), mlkem: der(key.mlkem) };
}

export function exportPrivateKey(key: HybridKeyPair): SerializedKeyPair {
  const der = (object: KeyObject): string => object.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
  return { x25519: der(key.x25519), mlkem: der(key.mlkem) };
}

function checkType(key: KeyObject, expected: string): KeyObject {
  if (key.asymmetricKeyType !== expected) {
    throw new TypeError(`Clé ${expected} attendue, ${key.asymmetricKeyType ?? 'inconnue'} reçue.`);
  }
  return key;
}

export function importPublicKey(serialized: SerializedKeyPair): HybridKeyPair {
  const load = (value: string): KeyObject => createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
  return { x25519: checkType(load(serialized.x25519), 'x25519'), mlkem: checkType(load(serialized.mlkem), 'ml-kem-768') };
}

export function importPrivateKey(serialized: SerializedKeyPair): HybridKeyPair {
  const load = (value: string): KeyObject =>
    createPrivateKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'pkcs8' });
  return { x25519: checkType(load(serialized.x25519), 'x25519'), mlkem: checkType(load(serialized.mlkem), 'ml-kem-768') };
}

function rawX25519(key: KeyObject): Buffer {
  const { x } = key.export({ format: 'jwk' });
  if (typeof x !== 'string') {
    throw new TypeError('Clé X25519 illisible.');
  }
  return Buffer.from(x, 'base64url');
}

function combine(ssM: Buffer, ssX: Buffer, ctX: Buffer, pkX: Buffer): Buffer {
  return createHash('sha3-256').update(ssM).update(ssX).update(ctX).update(pkX).update(XWING_LABEL).digest();
}

/** Encapsule un secret de 32 octets vers une clé publique hybride. */
export function hybridEncapsulate(publicKey: HybridKeyPair): { sharedSecret: Buffer; encapsulation: Buffer } {
  const ephemeral = generateKeyPairSync('x25519');
  const ssX = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKey.x25519 });
  const ctX = rawX25519(ephemeral.publicKey);
  const { sharedKey: ssM, ciphertext: ctM } = encapsulate(publicKey.mlkem);
  return { sharedSecret: combine(ssM, ssX, ctX, rawX25519(publicKey.x25519)), encapsulation: Buffer.concat([ctX, ctM]) };
}

/** Retrouve le secret à partir de l'encapsulation et des clés privées (et publiques) du destinataire. */
export function hybridDecapsulate(privateKey: HybridKeyPair, publicKey: HybridKeyPair, encapsulation: Buffer): Buffer {
  if (encapsulation.length !== ENCAPSULATION_LENGTH) {
    throw new TypeError('Encapsulation hybride de longueur inattendue.');
  }
  const ctX = encapsulation.subarray(0, X25519_LENGTH);
  const ctM = encapsulation.subarray(X25519_LENGTH);
  const ephemeral = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: ctX.toString('base64url') }, format: 'jwk' });
  const ssX = diffieHellman({ privateKey: privateKey.x25519, publicKey: ephemeral });
  const ssM = decapsulate(privateKey.mlkem, ctM);
  return combine(ssM, ssX, ctX, rawX25519(publicKey.x25519));
}
