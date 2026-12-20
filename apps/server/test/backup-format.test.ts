import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  BackupFormatError,
  SEGMENT_SIZE,
  backupRecipient,
  decryptBackup,
  encryptBackup,
  exportKeyring,
  readBackupHeader,
} from '../src/crypto/backup-format.ts';
import { MasterKeyError } from '../src/crypto/master-key.ts';
import { openDatabase } from '../src/db.ts';
import { MASTER_KEY, testKeys } from './helpers.ts';

describe('format de sauvegarde DBXB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'disbox-dbxb-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  /** Base réelle (trousseau compris) avec ~3 Mio incompressibles : plusieurs segments. */
  const snapshot = (() => {
    const path = join(dir, 'source.db');
    const { db } = openDatabase(path, { keys: testKeys() });
    db.exec('CREATE TABLE lest (data BLOB)');
    db.prepare('INSERT INTO lest VALUES (?)').run(randomBytes(3 * SEGMENT_SIZE));
    const copy = join(dir, 'instantane.db');
    db.prepare('VACUUM INTO ?').run(copy);
    const entry = backupRecipient(db);
    const keyring = exportKeyring(db);
    db.close();
    return { bytes: readFileSync(copy), entry, keyring };
  })();
  const meta = { app: '3.0.0', schema: 6, createdAt: '2026-12-20T12:00:00.000Z' };
  const sealed = encryptBackup(snapshot.bytes, meta, snapshot.entry, snapshot.keyring);

  it('fait un aller-retour avec la seule clé maîtresse', () => {
    const { header } = readBackupHeader(sealed);
    assert.equal(header.kem, 'X25519MLKEM768');
    assert.equal(header.keyId, 'k1');
    assert.equal(header.keyring.length, 1);
    assert.ok(!sealed.includes(MASTER_KEY), 'la clé maîtresse n’apparaît pas');
    const { database } = decryptBackup(sealed, Buffer.from(MASTER_KEY));
    assert.deepEqual(database, snapshot.bytes);
    const restored = join(dir, 'restauree.db');
    writeFileSync(restored, database);
    const db = new DatabaseSync(restored, { readOnly: true });
    assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    db.close();
  });

  it('refuse une mauvaise clé maîtresse', () => {
    assert.throws(() => decryptBackup(sealed, Buffer.from('une-tout-autre-cle-maitresse-de-test-0000')), MasterKeyError);
  });

  it('détecte une altération, une troncature, des segments permutés ou un en-tête modifié', () => {
    const { payload } = readBackupHeader(sealed);
    const start = sealed.length - payload.length;
    const tampered = Buffer.from(sealed);
    tampered[start + 100] = (tampered[start + 100] ?? 0) ^ 1;
    assert.throws(() => decryptBackup(tampered, Buffer.from(MASTER_KEY)), BackupFormatError);

    const segment = SEGMENT_SIZE + 16;
    assert.ok(payload.length > 2 * segment, 'plusieurs segments');
    const truncated = sealed.subarray(0, start + 2 * segment);
    assert.throws(() => decryptBackup(truncated, Buffer.from(MASTER_KEY)), /tronquée|altérée/);

    const swapped = Buffer.concat([
      sealed.subarray(0, start),
      payload.subarray(segment, 2 * segment),
      payload.subarray(0, segment),
      payload.subarray(2 * segment),
    ]);
    assert.throws(() => decryptBackup(swapped, Buffer.from(MASTER_KEY)), BackupFormatError);

    const headerText = sealed.subarray(9, start).toString('utf8').replace('"app":"3.0.0"', '"app":"3.0.1"');
    const rewritten = Buffer.concat([sealed.subarray(0, 9), Buffer.from(headerText, 'utf8'), payload]);
    assert.throws(() => decryptBackup(rewritten, Buffer.from(MASTER_KEY)), BackupFormatError);
  });

  it('refuse ce qui n’est pas une sauvegarde', () => {
    assert.throws(() => readBackupHeader(Buffer.from('pas une sauvegarde')), /signature DBXB/);
  });
});
