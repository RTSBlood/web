import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { AuthenticationError, open, seal } from '../src/crypto/aead.ts';
import {
  ENCAPSULATION_LENGTH,
  exportPrivateKey,
  exportPublicKey,
  generateHybridKeyPair,
  hybridDecapsulate,
  hybridEncapsulate,
  importPrivateKey,
  importPublicKey,
  type SerializedKeyPair,
} from '../src/crypto/hybrid-kem.ts';
import {
  activeKeyEntry,
  createKeyEntry,
  hasKeyring,
  rewrapKeyring,
  unlockKeyring,
  wrapDek,
} from '../src/crypto/keyring.ts';
import { DEFAULT_KDF, MasterKeyError, WrongMasterKeyError } from '../src/crypto/master-key.ts';

const SECRET = Buffer.from('cle-maitresse-de-test-assez-longue-0123456789');
const OTHER = Buffer.from('une-autre-cle-maitresse-tout-aussi-longue-987');
const FAST_KDF = { ...DEFAULT_KDF, memory: 1024, passes: 1 };
const NOW = '2026-12-20T12:00:00.000Z';

describe('AES-256-GCM', () => {
  it('lie le chiffré à ses données associées', () => {
    const key = Buffer.alloc(32, 1);
    const sealed = seal(key, Buffer.from('bonjour'), 'disbox/v3/files/name/1');
    assert.equal(open(key, sealed, 'disbox/v3/files/name/1').toString(), 'bonjour');
    assert.throws(() => open(key, sealed, 'disbox/v3/files/name/2'), AuthenticationError);
    assert.throws(() => open(Buffer.alloc(32, 2), sealed, 'disbox/v3/files/name/1'), AuthenticationError);
    const tampered = Buffer.from(sealed);
    tampered[14] = (tampered[14] ?? 0) ^ 1;
    assert.throws(() => open(key, tampered, 'disbox/v3/files/name/1'), AuthenticationError);
    assert.notDeepEqual(seal(key, Buffer.from('bonjour'), 'x'), seal(key, Buffer.from('bonjour'), 'x'), 'nonce aléatoire');
  });
});

describe('KEM hybride X25519 + ML-KEM-768', () => {
  it('retrouve le même secret après sérialisation des clés', () => {
    const { publicKey, privateKey } = generateHybridKeyPair();
    const pub = importPublicKey(JSON.parse(JSON.stringify(exportPublicKey(publicKey))) as ReturnType<typeof exportPublicKey>);
    const priv = importPrivateKey(exportPrivateKey(privateKey));
    const { sharedSecret, encapsulation } = hybridEncapsulate(pub);
    assert.equal(sharedSecret.length, 32);
    assert.equal(encapsulation.length, ENCAPSULATION_LENGTH);
    assert.deepEqual(hybridDecapsulate(priv, pub, encapsulation), sharedSecret);
  });

  it('dépend des deux secrets : altérer une moitié change le résultat', () => {
    const { publicKey, privateKey } = generateHybridKeyPair();
    const { sharedSecret, encapsulation } = hybridEncapsulate(publicKey);
    const mlkemPart = Buffer.from(encapsulation);
    mlkemPart[100] = (mlkemPart[100] ?? 0) ^ 1;
    assert.notDeepEqual(hybridDecapsulate(privateKey, publicKey, mlkemPart), sharedSecret);
    const x25519Part = Buffer.from(encapsulation);
    x25519Part[3] = (x25519Part[3] ?? 0) ^ 1;
    assert.notDeepEqual(hybridDecapsulate(privateKey, publicKey, x25519Part), sharedSecret);
    const other = generateHybridKeyPair();
    assert.notDeepEqual(hybridDecapsulate(other.privateKey, other.publicKey, encapsulation), sharedSecret);
  });

  it('refuse une clé du mauvais type', () => {
    const { publicKey } = generateHybridKeyPair();
    const serialized = exportPublicKey(publicKey);
    assert.throws(() => importPublicKey({ x25519: serialized.mlkem, mlkem: serialized.x25519 }), /attendue/);
  });
});

describe('trousseau', () => {
  const fresh = (): DatabaseSync => new DatabaseSync(':memory:');

  it('crée une clé active et la déverrouille avec la clé maîtresse', () => {
    const db = fresh();
    assert.equal(hasKeyring(db), false);
    const created = createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    assert.equal(created.id, 'k1');
    assert.equal(hasKeyring(db), true);
    const { active, keys } = unlockKeyring(db, SECRET);
    assert.equal(active.id, 'k1');
    assert.equal(keys.size, 1);
    assert.deepEqual(active.dek, created.dek);
    assert.equal(activeKeyEntry(db)?.kem, 'X25519MLKEM768');
    // Rien de secret n'est stocké en clair.
    const row = db.prepare('SELECT * FROM keyring').get() as Record<string, string>;
    const stored = JSON.stringify(row);
    assert.ok(!stored.includes(created.dek.toString('base64url')));
    assert.ok(!stored.includes(exportPrivateKey(created.privateKey).mlkem));
    assert.ok(!stored.includes(SECRET.toString()));
    db.close();
  });

  it('refuse une clé maîtresse incorrecte sans rien modifier', () => {
    const db = fresh();
    createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    const before = JSON.stringify(db.prepare('SELECT * FROM keyring').all());
    assert.throws(() => unlockKeyring(db, OTHER), (error: unknown) => {
      assert.ok(error instanceof MasterKeyError);
      assert.match(error.message, /Clé maîtresse incorrecte/);
      return true;
    });
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM keyring').all()), before);
    db.close();
  });

  it('détecte une clé de données altérée', () => {
    const db = fresh();
    createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    const { dek_wrapped: wrapped } = db.prepare('SELECT dek_wrapped FROM keyring').get() as { dek_wrapped: string };
    const bytes = Buffer.from(wrapped, 'base64url');
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    db.prepare('UPDATE keyring SET dek_wrapped = ?').run(bytes.toString('base64url'));
    assert.throws(() => unlockKeyring(db, SECRET), /Trousseau altéré/);
    db.close();
  });

  it('change de clé maîtresse sans changer la clé de données', () => {
    const db = fresh();
    const created = createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    assert.equal(rewrapKeyring(db, SECRET, OTHER, FAST_KDF), 1);
    assert.deepEqual(unlockKeyring(db, OTHER).active.dek, created.dek);
    assert.throws(() => unlockKeyring(db, SECRET), /Clé maîtresse incorrecte/);
    // Mauvaise ancienne clé : rien ne change.
    assert.throws(() => rewrapKeyring(db, SECRET, Buffer.from('x'.repeat(40)), FAST_KDF), MasterKeyError);
    assert.deepEqual(unlockKeyring(db, OTHER).active.dek, created.dek);
    db.close();
  });

  /** Champs de la ligne `k1`, et leur remplacement par une autre valeur bien formée. */
  const alterations: Record<string, (row: Record<string, string>) => Record<string, string>> = {
    'clé publique X25519': (row) => ({
      public_key: JSON.stringify({ ...(JSON.parse(row.public_key ?? '') as SerializedKeyPair), x25519: exportPublicKey(generateHybridKeyPair().publicKey).x25519 }),
    }),
    'clé publique ML-KEM': (row) => ({
      public_key: JSON.stringify({ ...(JSON.parse(row.public_key ?? '') as SerializedKeyPair), mlkem: exportPublicKey(generateHybridKeyPair().publicKey).mlkem }),
    }),
    algorithme: () => ({ kem: 'AUTRE' }),
    'clé de données': (row) => ({
      dek_wrapped: wrapDek(importPublicKey(JSON.parse(row.public_key ?? '') as SerializedKeyPair), 'k1', randomBytes(32)),
    }),
    'date de création': () => ({ created_at: '2020-01-01T00:00:00.000Z' }),
  };
  const alter = (db: DatabaseSync, change: (row: Record<string, string>) => Record<string, string>): void => {
    const row = db.prepare("SELECT * FROM keyring WHERE id = 'k1'").get() as Record<string, string>;
    for (const [column, value] of Object.entries(change(row))) {
      db.prepare(`UPDATE keyring SET ${column} = ? WHERE id = 'k1'`).run(value);
    }
  };

  for (const [field, change] of Object.entries(alterations)) {
    it(`n’ouvre qu’un trousseau intact (${field})`, () => {
      const db = fresh();
      createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
      assert.doesNotThrow(() => unlockKeyring(db, SECRET));
      alter(db, change);
      assert.throws(() => unlockKeyring(db, SECRET), (error: unknown) => {
        assert.ok(error instanceof MasterKeyError);
        assert.ok(!(error instanceof WrongMasterKeyError), 'la clé maîtresse n’est pas en cause');
        return true;
      });
      db.close();
    });
  }

  it('authentifie aussi l’état de chaque clé', () => {
    const db = fresh();
    createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    assert.equal(unlockKeyring(db, SECRET).active.id, 'k2');
    db.exec("UPDATE keyring SET status = 'retired'; UPDATE keyring SET status = 'active' WHERE id = 'k1'");
    assert.throws(() => unlockKeyring(db, SECRET), /Trousseau altéré/);
    db.close();
  });

  it('refait la preuve au changement de clé maîtresse : seule la nouvelle clé ouvre', () => {
    const db = fresh();
    createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    rewrapKeyring(db, SECRET, OTHER, FAST_KDF);
    assert.doesNotThrow(() => unlockKeyring(db, OTHER));
    assert.throws(() => unlockKeyring(db, SECRET), WrongMasterKeyError);
    alter(db, alterations['clé de données'] ?? (() => ({})));
    assert.throws(() => unlockKeyring(db, OTHER), /Trousseau altéré/);
    db.close();
  });

  it('garde les anciennes clés lisibles après l’ajout d’une nouvelle clé active', () => {
    const db = fresh();
    const first = createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    const second = createKeyEntry(db, SECRET, { now: NOW, kdf: FAST_KDF });
    const { active, keys } = unlockKeyring(db, SECRET);
    assert.equal(active.id, second.id);
    assert.equal(keys.get('k1')?.status, 'retired');
    assert.deepEqual(keys.get('k1')?.dek, first.dek);
    db.close();
  });
});
