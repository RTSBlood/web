import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { formatKeyStatus, keyStatus, rotateInstructions, rotateMasterKey } from '../src/crypto/key-admin.ts';
import { MasterKeyError } from '../src/crypto/master-key.ts';
import { openDatabase } from '../src/db.ts';
import { MASTER_KEY, TEST_KDF, testKeys } from './helpers.ts';

const NEW_KEY = 'nouvelle-cle-maitresse-de-test-0123456789-abc';

describe('commandes de clé', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const setup = (): { dir: string; db: DatabaseSync } => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-cle-admin-'));
    dirs.push(dir);
    const { db } = openDatabase(join(dir, 'disbox.db'), { keys: testKeys() });
    return { dir, db };
  };

  it('affiche l’état sans jamais afficher la clé', () => {
    const { dir, db } = setup();
    const status = keyStatus(db, { DISBOX_MASTER_KEY: MASTER_KEY }, dir);
    assert.equal(status.source, 'env');
    assert.equal(status.unlocks, true);
    assert.equal(status.keyring?.activeId, 'k1');
    const text = formatKeyStatus(status);
    assert.match(text, /X25519MLKEM768/);
    assert.match(text, /déverrouille le trousseau : oui/);
    assert.ok(!text.includes(MASTER_KEY));

    const wrong = keyStatus(db, { DISBOX_MASTER_KEY: NEW_KEY }, dir);
    assert.equal(wrong.unlocks, false);
    assert.match(formatKeyStatus(wrong), /NON \(clé incorrecte\)/);
    const none = keyStatus(db, {}, dir);
    assert.equal(none.source, null);
    assert.equal(none.unlocks, null);
    db.close();
  });

  it('distingue un trousseau altéré d’une clé maîtresse incorrecte', () => {
    const { dir, db } = setup();
    db.exec("UPDATE keyring SET created_at = '2020-01-01T00:00:00.000Z'");
    const status = keyStatus(db, { DISBOX_MASTER_KEY: MASTER_KEY }, dir);
    assert.equal(status.unlocks, false);
    const text = formatKeyStatus(status);
    assert.match(text, /Trousseau altéré/);
    assert.doesNotMatch(text, /clé incorrecte/);
    db.close();
  });

  it('change la clé maîtresse et explique la suite', () => {
    const { dir, db } = setup();
    assert.throws(() => rotateMasterKey(db, { DISBOX_MASTER_KEY: MASTER_KEY }, dir, TEST_KDF), /DISBOX_NEW_MASTER_KEY/);
    assert.throws(
      () => rotateMasterKey(db, { DISBOX_MASTER_KEY: MASTER_KEY, DISBOX_NEW_MASTER_KEY: MASTER_KEY }, dir, TEST_KDF),
      /identique/,
    );
    assert.throws(
      () => rotateMasterKey(db, { DISBOX_MASTER_KEY: MASTER_KEY, DISBOX_NEW_MASTER_KEY: 'trop-courte' }, dir, TEST_KDF),
      /au moins 32/,
    );
    const result = rotateMasterKey(db, { DISBOX_MASTER_KEY: MASTER_KEY, DISBOX_NEW_MASTER_KEY: NEW_KEY }, dir, TEST_KDF);
    assert.equal(result.keys, 1);
    assert.equal(keyStatus(db, { DISBOX_MASTER_KEY: NEW_KEY }, dir).unlocks, true);
    assert.equal(keyStatus(db, { DISBOX_MASTER_KEY: MASTER_KEY }, dir).unlocks, false);
    assert.match(rotateInstructions(result), /3\. redémarrez/);
    db.close();
    // La base se rouvre avec la nouvelle clé.
    openDatabase(join(dir, 'disbox.db'), { keys: testKeys(NEW_KEY) }).db.close();
  });

  it('rappelle de supprimer le fichier de clé du dossier de données', () => {
    const { dir, db } = setup();
    writeFileSync(join(dir, 'master-key'), MASTER_KEY);
    const result = rotateMasterKey(db, { DISBOX_NEW_MASTER_KEY: NEW_KEY }, dir, TEST_KDF);
    assert.equal(result.previousSource, 'data-dir');
    assert.match(rotateInstructions(result), /supprimez le fichier master-key[\s\S]*4\. redémarrez/);
    db.close();
  });

  it('refuse de tourner une base sans trousseau', () => {
    const db = new DatabaseSync(':memory:');
    assert.throws(() => rotateMasterKey(db, { DISBOX_MASTER_KEY: MASTER_KEY, DISBOX_NEW_MASTER_KEY: NEW_KEY }, tmpdir()), MasterKeyError);
    db.close();
  });
});
