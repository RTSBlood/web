import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  DEFAULT_KDF,
  MasterKeyError,
  assertPostQuantumSupport,
  deriveKek,
  isKdfParams,
  newKdfParams,
  resolveMasterKey,
} from '../src/crypto/master-key.ts';

const KEY = 'cle-maitresse-de-test-assez-longue-0123456789';

describe('clé maîtresse', () => {
  const dirs: string[] = [];
  const dataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-cle-'));
    dirs.push(dir);
    return dir;
  };
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('prend la variable en priorité', () => {
    const dir = dataDir();
    const key = resolveMasterKey({ env: { DISBOX_MASTER_KEY: ` ${KEY}\n` }, dataDir: dir, keyringExists: true });
    assert.equal(key.source, 'env');
    assert.equal(key.secret.toString(), KEY);
    assert.deepEqual(key.warnings, []);
    assert.equal(existsSync(join(dir, 'master-key')), false, 'rien n’est écrit');
  });

  it('lit un fichier de secret (Docker)', () => {
    const dir = dataDir();
    const secret = join(dir, 'secret');
    writeFileSync(secret, `${KEY}\n`);
    const key = resolveMasterKey({ env: { DISBOX_MASTER_KEY_FILE: secret }, dataDir: dir, keyringExists: true });
    assert.equal(key.source, 'file');
    assert.equal(key.secret.toString(), KEY);
    assert.throws(
      () => resolveMasterKey({ env: { DISBOX_MASTER_KEY_FILE: join(dir, 'absent') }, dataDir: dir, keyringExists: true }),
      /Impossible de lire la clé maîtresse/,
      'pas de repli silencieux sur une autre source',
    );
  });

  it('refuse une clé trop courte sans l’afficher', () => {
    assert.throws(
      () => resolveMasterKey({ env: { DISBOX_MASTER_KEY: 'courte' }, dataDir: dataDir(), keyringExists: false }),
      (error: unknown) => {
        assert.ok(error instanceof MasterKeyError);
        assert.match(error.message, /au moins 32 caractères/);
        assert.doesNotMatch(error.message, /courte/);
        return true;
      },
    );
  });

  it('génère une clé dans le dossier de données au premier démarrage (repli B2)', () => {
    const dir = dataDir();
    const first = resolveMasterKey({ env: {}, dataDir: dir, keyringExists: false });
    assert.equal(first.source, 'generated');
    assert.match(first.warnings.join(' '), /générée automatiquement.*DISBOX_MASTER_KEY/);
    const file = join(dir, 'master-key');
    assert.equal(readFileSync(file, 'utf8').trim(), first.secret.toString());
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    // Démarrages suivants : même clé, avertissement à chaque fois.
    const again = resolveMasterKey({ env: {}, dataDir: dir, keyringExists: true });
    assert.equal(again.source, 'data-dir');
    assert.deepEqual(again.secret, first.secret);
    assert.match(again.warnings.join(' '), /rangée à côté des données/);
  });

  it('refuse de démarrer sans clé quand un trousseau existe, sans en générer', () => {
    const dir = dataDir();
    assert.throws(() => resolveMasterKey({ env: {}, dataDir: dir, keyringExists: true }), /aucune clé maîtresse/);
    assert.equal(existsSync(join(dir, 'master-key')), false);
  });

  it('signale le fichier devenu inutile quand la variable est définie', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'master-key'), `${KEY}\n`);
    const same = resolveMasterKey({ env: { DISBOX_MASTER_KEY: KEY }, dataDir: dir, keyringExists: true });
    assert.match(same.warnings.join(' '), /supprimez ce fichier/);
    const other = resolveMasterKey({ env: { DISBOX_MASTER_KEY: `${KEY}-autre` }, dataDir: dir, keyringExists: true });
    assert.match(other.warnings.join(' '), /est ignoré/);
  });

  it('dérive une clé de 32 octets avec Argon2id, dépendante du sel', () => {
    const fast = { ...DEFAULT_KDF, memory: 1024, passes: 1 };
    const params = newKdfParams(fast);
    const kek = deriveKek(Buffer.from(KEY), params);
    assert.equal(kek.length, 32);
    assert.deepEqual(deriveKek(Buffer.from(KEY), params), kek);
    assert.notDeepEqual(deriveKek(Buffer.from(KEY), newKdfParams(fast)), kek);
    assert.notDeepEqual(deriveKek(Buffer.from(`${KEY}!`), params), kek);
  });

  it('n’accepte que des paramètres Argon2id raisonnables', () => {
    const params = newKdfParams();
    assert.ok(isKdfParams(params));
    assert.ok(isKdfParams({ ...params, memory: 1_048_576, passes: 10, parallelism: 4 }), 'marge pour les renforcer plus tard');
    const refused = [
      { memory: 1_048_577 },
      { memory: 0 },
      { memory: 1.5 },
      { passes: 11 },
      { passes: 0 },
      { parallelism: 5 },
      { parallelism: 0 },
      { salt: 'court' },
      { salt: 'a'.repeat(1_000) },
      { alg: 'argon2i' },
    ];
    for (const change of refused) {
      assert.equal(isKdfParams({ ...params, ...change }), false, JSON.stringify(change));
    }
  });

  it('vérifie que ML-KEM est disponible', () => {
    assert.doesNotThrow(assertPostQuantumSupport);
  });
});
