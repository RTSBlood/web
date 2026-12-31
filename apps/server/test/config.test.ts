import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

  it('réserve le dossier de données au compte qui exécute Disbox', { skip: process.platform === 'win32' && 'droits POSIX absents sous Windows' }, () => {
    const modeOf = (path: string): number => statSync(path).mode & 0o777;
    const created = join(newDataDir(), 'nouveau', 'data');
    loadConfig(env(created));
    assert.equal(modeOf(created), 0o700, 'dossier créé');
    const existing = newDataDir();
    chmodSync(existing, 0o755);
    loadConfig(env(existing));
    assert.equal(modeOf(existing), 0o700, 'dossier existant');
  });

  it('demande 12 caractères au mot de passe d’une nouvelle installation, sans arrêter une installation existante', () => {
    const short = { DISBOX_PASSWORD: '8-signes' };
    const dataDir = newDataDir();
    assert.throws(() => loadConfig(env(dataDir, short)), /DISBOX_PASSWORD doit contenir au moins 12 caractères.*nouvelle installation/);
    assert.doesNotThrow(() => loadConfig(env(dataDir, short), { command: true }), 'commandes d’administration');
    writeFileSync(join(dataDir, 'disbox.db'), '');
    const existing = loadConfig(env(dataDir, short));
    assert.equal(existing.password, '8-signes');
    assert.ok(existing.warnings.some((warning) => /DISBOX_PASSWORD est court/.test(warning)));
  });

  it('attend le nombre de proxys, pas « true »', () => {
    assert.equal(loadConfig(env(newDataDir())).trustProxy, false);
    assert.equal(loadConfig(env(newDataDir(), { DISBOX_TRUST_PROXY: '1' })).trustProxy, 1);
    assert.equal(loadConfig(env(newDataDir(), { DISBOX_TRUST_PROXY: 'false' })).trustProxy, false);
    assert.throws(() => loadConfig(env(newDataDir(), { DISBOX_TRUST_PROXY: 'true' })), (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /nombre de proxys/);
      assert.match(error.message, /DISBOX_TRUST_PROXY=1/);
      return true;
    });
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
