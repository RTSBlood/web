import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  BackupFormatError,
  OldBackupFormatError,
  SEGMENT_SIZE,
  decryptBackup,
  encryptBackup,
  exportKeyring,
  readBackupHeader,
} from '../src/crypto/backup-format.ts';
import { importPublicKey, type SerializedKeyPair } from '../src/crypto/hybrid-kem.ts';
import { rewrapKeyring } from '../src/crypto/keyring.ts';
import { MasterKeyError } from '../src/crypto/master-key.ts';
import { SCHEMA_VERSION, openDatabase } from '../src/db.ts';
import { ENCRYPTED_FIXTURE, encryptedFixtureFile, oldFormatBackup } from './encrypted-fixture.ts';
import { MASTER_KEY, TEST_KDF, testKeys } from './helpers.ts';

const KEY = Buffer.from(MASTER_KEY);

describe('format de sauvegarde DBXB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'disbox-dbxb-'));
  const dirs = [dir];
  after(() => dirs.forEach((path) => rmSync(path, { recursive: true, force: true })));

  /** Base réelle (trousseau compris) avec ~3 Mio incompressibles : plusieurs segments. */
  const snapshot = (() => {
    const { db, cipher } = openDatabase(join(dir, 'source.db'), { keys: testKeys() });
    db.exec('CREATE TABLE lest (data BLOB)');
    db.prepare('INSERT INTO lest VALUES (?)').run(randomBytes(3 * SEGMENT_SIZE));
    const copy = join(dir, 'instantane.db');
    db.prepare('VACUUM INTO ?').run(copy);
    const { backupIdentity: identity } = cipher;
    assert.ok(identity);
    const keyring = exportKeyring(db);
    db.close();
    return { bytes: readFileSync(copy), identity, keyring };
  })();
  const meta = { app: '3.1.0', schema: SCHEMA_VERSION, createdAt: '2026-12-20T12:00:00.000Z' };
  const sealed = encryptBackup(snapshot.bytes, meta, snapshot.identity, snapshot.keyring);

  it('fait un aller-retour avec la seule clé maîtresse', () => {
    const { header } = readBackupHeader(sealed);
    assert.equal(header.version, 2);
    assert.equal(header.kem, 'X25519MLKEM768');
    assert.equal(header.keyId, 'k1');
    assert.equal(header.keyring.length, 1);
    assert.ok(!sealed.includes(MASTER_KEY), 'la clé maîtresse n’apparaît pas');
    const { database, header: read } = decryptBackup(sealed, KEY);
    assert.deepEqual(database, snapshot.bytes);
    assert.equal(read.createdAt, meta.createdAt);
    const restored = join(dir, 'restauree.db');
    writeFileSync(restored, database);
    const db = new DatabaseSync(restored, { readOnly: true });
    assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    db.close();
  });

  it('refuse une mauvaise clé maîtresse', () => {
    assert.throws(() => decryptBackup(sealed, Buffer.from('une-tout-autre-cle-maitresse-de-test-0000')), MasterKeyError);
  });

  it('n’accepte que les sauvegardes faites par une installation qui a la clé maîtresse', () => {
    // Ce que l'en-tête d'une sauvegarde contient de public : clé publique et trousseau exporté.
    const { header } = readBackupHeader(sealed);
    const [row] = header.keyring;
    const publicIdentity = {
      ...snapshot.identity,
      publicKey: importPublicKey(JSON.parse(row?.public_key ?? '') as SerializedKeyPair),
      originSecret: randomBytes(32),
    };
    const other = encryptBackup(snapshot.bytes, meta, publicIdentity, header.keyring);
    assert.throws(() => decryptBackup(other, KEY), BackupFormatError);
    assert.ok(!sealed.includes(snapshot.identity.originSecret) && !JSON.stringify(header).includes(snapshot.identity.originSecret.toString('base64url')));
  });

  it('refuse un trousseau d’en-tête modifié', () => {
    const { header } = readBackupHeader(sealed);
    const altered = header.keyring.map((row) => ({ ...row, created_at: '2020-01-01T00:00:00.000Z' }));
    assert.throws(() => decryptBackup(encryptBackup(snapshot.bytes, meta, snapshot.identity, altered), KEY), /Trousseau altéré/);
  });

  it('se relit après un changement de clé maîtresse, avec la clé du moment de la sauvegarde', () => {
    const { path } = encryptedFixtureFile(dirs);
    const { db, cipher } = openDatabase(path, { keys: testKeys() });
    const next = Buffer.from('nouvelle-cle-maitresse-de-test-0123456789-abc');
    assert.ok(cipher.backupIdentity, 'sauvegardes possibles dès la mise à jour, sans redémarrage');
    const before = encryptBackup(Buffer.from('avant'), meta, cipher.backupIdentity, exportKeyring(db));
    rewrapKeyring(db, KEY, next, TEST_KDF);
    const afterwards = encryptBackup(Buffer.from('après'), meta, cipher.backupIdentity, exportKeyring(db));
    db.close();
    assert.equal(decryptBackup(before, KEY).database.toString(), 'avant');
    assert.throws(() => decryptBackup(before, next), MasterKeyError);
    assert.equal(decryptBackup(afterwards, next).database.toString(), 'après');
    assert.throws(() => decryptBackup(afterwards, KEY), MasterKeyError);
  });

  it('refuse l’ancien format, sauf demande explicite', () => {
    const old = oldFormatBackup();
    assert.throws(() => decryptBackup(old, KEY), OldBackupFormatError);
    const { database, header } = decryptBackup(old, KEY, { allowOldFormat: true });
    assert.equal(header.version, 1);
    const path = join(dir, 'ancienne.db');
    writeFileSync(path, database);
    const db = new DatabaseSync(path, { readOnly: true });
    const { total } = db.prepare('SELECT count(*) AS total FROM files WHERE deleted_at IS NULL').get() as { total: number };
    db.close();
    assert.equal(total, ENCRYPTED_FIXTURE.drives.reduce((sum, drive) => sum + drive.files.length, 0));
    assert.throws(() => decryptBackup(old, Buffer.from('une-tout-autre-cle-maitresse-de-test-0000'), { allowOldFormat: true }), MasterKeyError);
  });

  it('ne laisse pas une sauvegarde changer de format', () => {
    const relabelled = Buffer.from(sealed);
    relabelled.writeUInt8(1, 4);
    assert.throws(() => decryptBackup(relabelled, KEY, { allowOldFormat: true }), BackupFormatError);
    const old = Buffer.from(oldFormatBackup());
    old.writeUInt8(2, 4);
    assert.throws(() => decryptBackup(old, KEY), BackupFormatError);
    old.writeUInt8(9, 4);
    assert.throws(() => decryptBackup(old, KEY), /Version de sauvegarde 9/);
  });

  it('détecte une altération, une troncature, des segments permutés ou un en-tête modifié', () => {
    const { payload } = readBackupHeader(sealed);
    const start = sealed.length - payload.length;
    const tampered = Buffer.from(sealed);
    tampered[start + 100] = (tampered[start + 100] ?? 0) ^ 1;
    assert.throws(() => decryptBackup(tampered, KEY), BackupFormatError);

    const segment = SEGMENT_SIZE + 16;
    assert.ok(payload.length > 2 * segment, 'plusieurs segments');
    const truncated = sealed.subarray(0, start + 2 * segment);
    assert.throws(() => decryptBackup(truncated, KEY), /tronquée|altérée/);

    const swapped = Buffer.concat([
      sealed.subarray(0, start),
      payload.subarray(segment, 2 * segment),
      payload.subarray(0, segment),
      payload.subarray(2 * segment),
    ]);
    assert.throws(() => decryptBackup(swapped, KEY), BackupFormatError);

    const headerText = sealed.subarray(9, start).toString('utf8').replace('"createdAt":"2026-12-20', '"createdAt":"2026-12-29');
    const rewritten = Buffer.concat([sealed.subarray(0, 9), Buffer.from(headerText, 'utf8'), payload]);
    assert.throws(() => decryptBackup(rewritten, KEY), BackupFormatError);
  });

  /** La même sauvegarde, avec un en-tête réécrit. */
  const withHeader = (change: object): Buffer => {
    const { header, payload } = readBackupHeader(sealed);
    const bytes = Buffer.from(JSON.stringify({ ...header, ...change }), 'utf8');
    const prefix = Buffer.from(sealed.subarray(0, 9));
    prefix.writeUInt32LE(bytes.length, 5);
    return Buffer.concat([prefix, bytes, payload]);
  };

  it('refuse sans rien calculer un en-tête incomplet ou hors limites', () => {
    const [row] = snapshot.keyring;
    const kdf = JSON.parse(row?.kdf ?? '') as object;
    const cases: Record<string, object> = {
      'segments d’une autre taille': { segmentSize: 1 },
      'taille de segment en texte': { segmentSize: String(SEGMENT_SIZE) },
      'date illisible': { createdAt: 'hier' },
      'version de l’application': { app: 42 },
      'schéma en texte': { schema: '9' },
      'compression inconnue': { compression: 'gzip' },
      'préfixe de nonce absent': { noncePrefix: '' },
      'clé éphémère tronquée': { ephemeral: 'AAAA' },
      'chiffré ML-KEM tronqué': { mlkemCiphertext: 'AAAA' },
      'trousseau vide': { keyring: [] },
      'ligne de trousseau incomplète': { keyring: [{ id: 'k1' }] },
    };
    for (const [label, change] of Object.entries(cases)) {
      assert.throws(() => readBackupHeader(withHeader(change)), /En-tête de sauvegarde incomplet ou incohérent/, label);
    }
    assert.throws(() => readBackupHeader(withHeader({ app: 'x'.repeat(1_100_000) })), /En-tête de sauvegarde trop grand/);
    const costly = { ...row, kdf: JSON.stringify({ ...kdf, passes: 11 }) };
    assert.throws(() => decryptBackup(withHeader({ keyring: [costly] }), KEY), /paramètres de dérivation/);
    assert.equal(decryptBackup(withHeader({}), KEY).database.length, snapshot.bytes.length, 'en-tête d’origine accepté');
  });

  it('refuse une base décompressée plus grande que le plafond', () => {
    assert.throws(() => decryptBackup(sealed, KEY, { maxDatabaseSize: SEGMENT_SIZE }), /dépasse la taille maximale/);
    assert.equal(decryptBackup(sealed, KEY, { maxDatabaseSize: snapshot.bytes.length }).database.length, snapshot.bytes.length);
  });

  it('refuse ce qui n’est pas une sauvegarde', () => {
    assert.throws(() => readBackupHeader(Buffer.from('pas une sauvegarde')), /signature DBXB/);
  });
});
