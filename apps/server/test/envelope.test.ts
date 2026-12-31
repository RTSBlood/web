import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { MasterKeyring } from '../src/crypto/at-rest.ts';
import { FieldCipher, FieldDecryptionError, isSealedField } from '../src/crypto/envelope.ts';
import { DEFAULT_KDF, MasterKeyError } from '../src/crypto/master-key.ts';

const cipherWith = (deks: [string, Buffer][], active: string): FieldCipher => new FieldCipher(new Map(deks), active);

describe('enveloppe des champs', () => {
  const k1 = randomBytes(32);
  const cipher = cipherWith([['k1', k1]], 'k1');

  it('chiffre avec le préfixe dbx3 et l’identifiant de clé', () => {
    const sealed = cipher.encrypt('files', 'name', 12, 'Crème brûlée 🍮.png');
    assert.match(sealed, /^dbx3\.k1\.[\w-]+$/);
    assert.ok(isSealedField(sealed));
    assert.ok(!sealed.includes('Crème'));
    assert.equal(cipher.decrypt('files', 'name', 12, sealed), 'Crème brûlée 🍮.png');
    assert.notEqual(cipher.encrypt('files', 'name', 12, 'x'), cipher.encrypt('files', 'name', 12, 'x'), 'nonce aléatoire');
  });

  it('rejette une valeur déplacée sur une autre ligne ou une autre colonne', () => {
    const sealed = cipher.encrypt('drives', 'webhook_url', 'abc', 'https://exemple.invalid/');
    assert.throws(() => cipher.decrypt('drives', 'webhook_url', 'abd', sealed), FieldDecryptionError);
    assert.throws(() => cipher.decrypt('drives', 'name', 'abc', sealed), FieldDecryptionError);
    assert.throws(() => cipher.decrypt('files', 'name', 1, 'dbx3.k9.AAAA'), /clé k9 inconnue/);
    assert.throws(() => cipher.decrypt('files', 'name', 1, 'dbx3.k1.'), FieldDecryptionError);
  });

  it('ne lit que des valeurs chiffrées', () => {
    for (const value of ['nom en clair.txt', '', 'DBX3.k1.AAAA']) {
      assert.throws(() => cipher.decrypt('files', 'name', 1, value), FieldDecryptionError);
      assert.throws(() => cipher.decryptNullable('files', 'source', 1, value), FieldDecryptionError);
    }
    assert.equal(cipher.decryptNullable('files', 'source', 1, null), null);
    assert.equal(cipher.encryptNullable('files', 'source', 1, null), null);
  });

  it('relit les valeurs d’une ancienne clé après en avoir ajouté une nouvelle', () => {
    const old = cipher.encrypt('files', 'name', 3, 'ancien');
    const both = cipherWith([['k1', k1], ['k2', randomBytes(32)]], 'k2');
    assert.equal(both.decrypt('files', 'name', 3, old), 'ancien');
    assert.match(both.encrypt('files', 'name', 3, 'nouveau'), /^dbx3\.k2\./);
  });

  it('calcule une empreinte de nom stable, normalisée, et propre à la clé', () => {
    assert.equal(cipher.nameHmac('Cafe\u0301.txt'), cipher.nameHmac(' Café.txt '));
    assert.notEqual(cipher.nameHmac('a.txt'), cipher.nameHmac('A.txt'));
    assert.match(cipher.nameHmac('a.txt'), /^[0-9a-f]{64}$/);
    assert.notEqual(cipherWith([['k1', randomBytes(32)]], 'k1').nameHmac('a.txt'), cipher.nameHmac('a.txt'));
  });

  it('enveloppe les clés de fichiers avec une sous-clé distincte', () => {
    const key = randomBytes(32);
    const sealed = cipher.sealFileKey(7, key);
    assert.deepEqual(cipher.openFileKey(7, sealed), key);
    assert.throws(() => cipher.openFileKey(8, sealed), FieldDecryptionError);
    assert.throws(() => cipher.decrypt('files', 'file_key', 7, sealed), FieldDecryptionError, 'sous-clé différente');
  });
});

describe('fournisseur de clés', () => {
  const fast = { kdf: { ...DEFAULT_KDF, memory: 1024, passes: 1 } };

  it('crée le trousseau à la première utilisation puis le relit', () => {
    const db = new DatabaseSync(':memory:');
    const secret = Buffer.from('cle-maitresse-de-test-assez-longue-0123456789');
    const first = new MasterKeyring(secret, fast).cipherFor(db);
    const sealed = first.encrypt('files', 'name', 1, 'secret');
    const second = new MasterKeyring(secret, fast).cipherFor(db);
    assert.equal(second.decrypt('files', 'name', 1, sealed), 'secret');
    assert.equal(second.nameHmac('a'), first.nameHmac('a'));
    assert.throws(() => new MasterKeyring(Buffer.from('z'.repeat(40)), fast).cipherFor(db), MasterKeyError);
    db.close();
  });
});
