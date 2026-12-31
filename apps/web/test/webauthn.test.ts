import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeBase64Url } from '@disbox/shared';
import { credentialToJSON, encodeBase64Url, parseCreationOptions, parseRequestOptions, promptError, webAuthnAvailable } from '../src/lib/webauthn.ts';

describe('WebAuthn : repli sans les méthodes JSON du navigateur', () => {
  it('encode et décode le base64url sans remplissage', () => {
    const bytes = new Uint8Array([251, 255, 0, 1, 2]);
    const encoded = encodeBase64Url(bytes);
    assert.equal(encoded, '-_8AAQI');
    assert.deepEqual(decodeBase64Url(encoded), bytes);
  });

  it('convertit les options du serveur en tampons binaires', () => {
    const creation = parseCreationOptions({
      challenge: 'AQID',
      rp: { id: 'localhost', name: 'Disbox' },
      user: { id: 'BAUG', name: 'disbox', displayName: 'Disbox' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      excludeCredentials: [{ id: 'BwgJ', type: 'public-key', transports: ['internal'] }],
    });
    assert.deepEqual(new Uint8Array(creation.challenge as Uint8Array), new Uint8Array([1, 2, 3]));
    assert.deepEqual(new Uint8Array(creation.user.id as Uint8Array), new Uint8Array([4, 5, 6]));
    assert.deepEqual(new Uint8Array(creation.excludeCredentials?.[0]?.id as Uint8Array), new Uint8Array([7, 8, 9]));
    const request = parseRequestOptions({ challenge: 'AQID', rpId: 'localhost' });
    assert.deepEqual(new Uint8Array(request.challenge as Uint8Array), new Uint8Array([1, 2, 3]));
    assert.equal(request.allowCredentials, undefined, 'clés découvrables');
  });

  it('sérialise une réponse d’authentification', () => {
    const buffer = (values: number[]): ArrayBuffer => new Uint8Array(values).buffer;
    const credential = {
      id: 'Y2xl',
      rawId: buffer([99, 108, 101]),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      getClientExtensionResults: () => ({}),
      response: { clientDataJSON: buffer([1]), authenticatorData: buffer([2]), signature: buffer([3]), userHandle: buffer([4]) },
    } as unknown as PublicKeyCredential;
    assert.deepEqual(credentialToJSON(credential), {
      id: 'Y2xl',
      rawId: 'Y2xl',
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw', userHandle: 'BA' },
    });
  });

  it('explique en français les refus du navigateur, et se tait quand l’utilisateur renonce', () => {
    const refusal = (name: string): Error | null => promptError(new DOMException('The operation failed.', name), 'disbox.exemple.fr');
    assert.equal(refusal('NotAllowedError'), null);
    assert.equal(refusal('AbortError'), null);
    assert.match(refusal('SecurityError')?.message ?? '', /disbox\.exemple\.fr/);
    assert.match(refusal('InvalidStateError')?.message ?? '', /déjà enregistrée/);
    assert.match(refusal('ConstraintError')?.message ?? '', /vérifier votre identité/);
    const other = new Error('Réseau coupé.');
    assert.equal(promptError(other, 'localhost'), other);
  });

  it('se déclare indisponible hors navigateur', () => {
    assert.equal(webAuthnAvailable(), false);
  });
});
