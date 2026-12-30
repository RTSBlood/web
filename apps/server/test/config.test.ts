import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';

const DAY = 86_400_000;

describe('configuration', () => {
  const created: string[] = [];
  const newDataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-config-'));
    created.push(dir);
    return dir;
  };
  const env = (dataDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    DISBOX_PASSWORD: 'mot-de-passe-de-test',
    DISBOX_DATA_DIR: dataDir,
    ...extra,
  });
  after(() => {
    for (const dir of created) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('n’écrit rien dans le dossier de données', () => {
    const dataDir = newDataDir();
    const config = loadConfig(env(dataDir));
    assert.deepEqual(readdirSync(dataDir), []);
    assert.deepEqual(config.warnings, []);
  });

  it('accepte encore DISBOX_SESSION_SECRET, en disant qu’il ne sert plus', () => {
    for (const value of ['un-secret-de-session-tout-a-fait-valable-0123', 'court']) {
      const config = loadConfig(env(newDataDir(), { DISBOX_SESSION_SECRET: value }));
      const [warning] = config.warnings;
      assert.match(warning ?? '', /DISBOX_SESSION_SECRET ne sert plus/);
      assert.ok(!JSON.stringify(config).includes(value), 'valeur jamais reprise');
    }
  });

  it('règle la durée des sessions et leur limite d’inactivité (0 pour la désactiver)', () => {
    const defaults = loadConfig(env(newDataDir()));
    assert.equal(defaults.sessionTtlMs, 30 * DAY);
    assert.equal(defaults.sessionIdleMs, 14 * DAY);
    assert.equal(loadConfig(env(newDataDir(), { DISBOX_SESSION_IDLE_DAYS: '0' })).sessionIdleMs, 0);
    assert.equal(loadConfig(env(newDataDir(), { DISBOX_SESSION_IDLE_DAYS: '3' })).sessionIdleMs, 3 * DAY);
    assert.throws(() => loadConfig(env(newDataDir(), { DISBOX_SESSION_IDLE_DAYS: '-1' })), (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /DISBOX_SESSION_IDLE_DAYS doit être un entier entre 0 et 365/);
      return true;
    });
  });
});
