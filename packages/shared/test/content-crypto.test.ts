import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  ContentDecryptionError,
  DBX1_OVERHEAD,
  chunkAad,
  decodeBase64Url,
  decryptChunk,
  encryptChunk,
  importFileKey,
} from '../src/content-crypto.ts';

const RAW_KEY = new Uint8Array(32).map((_, index) => index + 1);

describe('chiffrement du contenu (DBX1)', () => {
  it('fait un aller-retour et ajoute 33 octets', async () => {
    const key = await importFileKey(RAW_KEY);
    const plain = new TextEncoder().encode('contenu secret du morceau');
    const sealed = await encryptChunk(key, 42, 1024, plain);
    assert.equal(sealed.length, plain.length + DBX1_OVERHEAD);
    assert.equal(new TextDecoder().decode(sealed.subarray(0, 4)), 'DBX1');
    assert.equal(sealed[4], 1);
    assert.deepEqual(await decryptChunk(key, 42, 1024, plain.length, sealed), plain);
    assert.notDeepEqual(await encryptChunk(key, 42, 1024, plain), sealed, 'nonce aléatoire');
  });

  it('refuse un morceau déplacé, altéré ou chiffré avec une autre clé', async () => {
    const key = await importFileKey(RAW_KEY);
    const plain = new Uint8Array(100).fill(7);
    const sealed = await encryptChunk(key, 42, 0, plain);
    await assert.rejects(decryptChunk(key, 42, 100, 100, sealed), ContentDecryptionError, 'autre position');
    await assert.rejects(decryptChunk(key, 43, 0, 100, sealed), ContentDecryptionError, 'autre fichier');
    const tampered = sealed.slice();
    tampered[50] = (tampered[50] ?? 0) ^ 1;
    await assert.rejects(decryptChunk(key, 42, 0, 100, tampered), ContentDecryptionError);
    const other = await importFileKey(new Uint8Array(32).fill(9));
    await assert.rejects(decryptChunk(other, 42, 0, 100, sealed), ContentDecryptionError);
    await assert.rejects(decryptChunk(key, 42, 0, 99, sealed), /mal formé/);
  });

  it('se déchiffre avec node:crypto (lecture côté serveur)', async () => {
    const plain = new TextEncoder().encode('interopérable');
    const sealed = await encryptChunk(await importFileKey(RAW_KEY), 5, 10, plain);
    const decipher = createDecipheriv('aes-256-gcm', RAW_KEY, sealed.subarray(5, 17));
    decipher.setAAD(chunkAad(5, 10, plain.length));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const out = Buffer.concat([decipher.update(sealed.subarray(17, sealed.length - 16)), decipher.final()]);
    assert.equal(out.toString(), 'interopérable');
  });

  it('décode le base64url', () => {
    assert.deepEqual(decodeBase64Url(Buffer.from(RAW_KEY).toString('base64url')), RAW_KEY);
  });
});
