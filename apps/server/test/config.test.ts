import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';

describe('configuration : secret de session', () => {
  const created: string[] = [];
  const newDataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-config-'));
    created.push(dir);
    return dir;
  };
  const env = (dataDir: string) => ({ DISBOX_PASSWORD: 'mot-de-passe-de-test', DISBOX_DATA_DIR: dataDir });
  after(() => {
    for (const dir of created) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('génère un secret de 32 octets puis le réutilise', () => {
    const dataDir = newDataDir();
    const first = loadConfig(env(dataDir));
    assert.equal(first.sessionSecret.length, 32);
    assert.deepEqual(loadConfig(env(dataDir)).sessionSecret, first.sessionSecret);
  });

  it('remplace un secret enregistré vide ou tronqué au lieu de signer avec une clé triviale', () => {
    for (const stored of ['', 'YWJj']) {
      const dataDir = newDataDir();
      const path = join(dataDir, 'session-secret');
      writeFileSync(path, stored);
      const config = loadConfig(env(dataDir));
      assert.equal(config.sessionSecret.length, 32, JSON.stringify(stored));
      assert.ok(config.warnings.some((warning) => warning.includes('secret de session')));
      assert.deepEqual(Buffer.from(readFileSync(path, 'utf8'), 'base64url'), config.sessionSecret);
    }
  });
});
