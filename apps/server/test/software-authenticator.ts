import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

const FLAGS = { userPresent: 0x01, userVerified: 0x04, backupEligible: 0x08, backedUp: 0x10, attestedCredential: 0x40 } as const;

const sha256 = (data: string | Uint8Array): Buffer => createHash('sha256').update(data).digest();

/** Clé publique P-256 au format COSE (CBOR). */
function coseKey(publicKey: KeyObject): Buffer {
  const { x = '', y = '' } = publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url')]);
}

/** Objet d'attestation « none » (CBOR) : { fmt: 'none', attStmt: {}, authData }. */
function attestationObject(authData: Buffer): Buffer {
  const length = Buffer.alloc(3);
  length.writeUInt8(0x59, 0);
  length.writeUInt16BE(authData.length, 1);
  return Buffer.concat([
    Buffer.from([0xa3, 0x63]),
    Buffer.from('fmt'),
    Buffer.from([0x64]),
    Buffer.from('none'),
    Buffer.from([0x67]),
    Buffer.from('attStmt'),
    Buffer.from([0xa0, 0x68]),
    Buffer.from('authData'),
    length,
    authData,
  ]);
}

/**
 * Clé d'accès logicielle pour les tests : produit de vraies réponses WebAuthn (ES256, attestation « none »),
 * vérifiées par la même bibliothèque qu'en production.
 */
export class SoftwareAuthenticator {
  readonly id: string;
  /** Faux : clé sans code ni biométrie, qui prouve seulement une présence. */
  readonly #verifiesUser: boolean;
  readonly #privateKey: KeyObject;
  readonly #publicKey: KeyObject | null;
  #counter = 0;

  constructor(options: { verifiesUser?: boolean; credential?: { id: string; privateKey: KeyObject } } = {}) {
    this.#verifiesUser = options.verifiesUser ?? true;
    if (options.credential) {
      this.id = options.credential.id;
      this.#privateKey = options.credential.privateKey;
      this.#publicKey = null;
    } else {
      this.id = randomBytes(16).toString('base64url');
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      this.#privateKey = pair.privateKey;
      this.#publicKey = pair.publicKey;
    }
  }

  /** Clé publique telle que le serveur la reçoit (COSE, base64url). */
  get cosePublicKey(): string {
    if (!this.#publicKey) {
      throw new Error('Clé reprise d’une fixture : partie publique absente.');
    }
    return coseKey(this.#publicKey).toString('base64url');
  }

  /** La même clé, sur un appareil qui prouve seulement une présence (ni code ni biométrie). */
  withoutUserVerification(): SoftwareAuthenticator {
    const copy = new SoftwareAuthenticator({ verifiesUser: false, credential: { id: this.id, privateKey: this.#privateKey } });
    copy.#counter = this.#counter;
    return copy;
  }

  #authenticatorData(rpID: string, attested?: Buffer): Buffer {
    const flags =
      FLAGS.userPresent |
      FLAGS.backupEligible |
      FLAGS.backedUp |
      (this.#verifiesUser ? FLAGS.userVerified : 0) |
      (attested ? FLAGS.attestedCredential : 0);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE((this.#counter += 1));
    return Buffer.concat([sha256(rpID), Buffer.from([flags]), counter, attested ?? Buffer.alloc(0)]);
  }

  /** Réponse à une demande d'enregistrement (`navigator.credentials.create`). */
  register(options: { challenge: string; rpID: string; origin: string }): RegistrationResponseJSON {
    if (!this.#publicKey) {
      throw new Error('Clé reprise d’une fixture : déjà enregistrée.');
    }
    const id = Buffer.from(this.id, 'base64url');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    const authData = this.#authenticatorData(options.rpID, Buffer.concat([Buffer.alloc(16), length, id, coseKey(this.#publicKey)]));
    const clientData = JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: options.origin, crossOrigin: false });
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(clientData).toString('base64url'),
        attestationObject: attestationObject(authData).toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  /** Réponse à une demande de connexion (`navigator.credentials.get`). */
  authenticate(options: { challenge: string; rpID: string; origin: string }): AuthenticationResponseJSON {
    const authData = this.#authenticatorData(options.rpID);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: options.origin, crossOrigin: false }));
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.#privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }
}
