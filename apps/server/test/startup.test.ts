import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MASTER_KEY, PASSWORD, cookieFrom } from './helpers.ts';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

/** Vrai serveur (`index.ts`) dans un processus à part, avec un fichier d'environnement jetable. */
async function startProcess(dataDir: string, variables: Record<string, string> = {}) {
  const port = await freePort();
  const envFile = join(dataDir, '..', `${port}.env`);
  const settings: Record<string, string> = {
    HOST: '127.0.0.1',
    PORT: String(port),
    DISBOX_DATA_DIR: dataDir,
    DISBOX_WEB_DIR: join(dataDir, 'interface-absente'),
    DISBOX_PASSWORD: PASSWORD,
    DISBOX_MASTER_KEY: MASTER_KEY,
    DISBOX_BACKUP_INTERVAL_HOURS: '0',
    ...variables,
  };
  writeFileSync(envFile, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(''));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DISBOX_|HOST$|PORT$)/.test(key)));
  const child: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY], {
    env: { ...inherited, DISBOX_ENV_FILE: envFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const ready = new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (output.includes('prêt sur')) {
        resolve();
      }
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.once('exit', (code) => reject(new Error(`arrêt inattendu (code ${code}) :\n${output}`)));
  });
  await ready;
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => output,
    async stop(): Promise<void> {
      child.kill();
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, 'exit');
      }
    },
  };
}

describe('démarrage du serveur', () => {
  const dirs: string[] = [];
  const newDataDir = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'disbox-demarrage-'));
    dirs.push(root);
    return mkdtempSync(join(root, 'data-'));
  };
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

  it('ne range aucun secret de session sur le disque, et retire celui des versions précédentes', async () => {
    const dataDir = newDataDir();
    const secretFile = join(dataDir, 'session-secret');
    const first = await startProcess(dataDir);
    try {
      assert.equal(existsSync(secretFile), false, 'dossier neuf');
      const login = await fetch(`${first.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 204);
      const cookie = cookieFrom(login, 'disbox_session') ?? '';
      assert.equal((await fetch(`${first.url}/api/drives`, { headers: { cookie } })).status, 200);
      assert.equal(existsSync(secretFile), false, 'après une connexion');
      assert.doesNotMatch(first.output(), /secret de session/i);
    } finally {
      await first.stop();
    }

    writeFileSync(secretFile, 'valeur-d-un-ancien-secret-de-session-0123456');
    const second = await startProcess(dataDir);
    try {
      assert.equal(existsSync(secretFile), false, 'fichier d’une version précédente retiré');
      assert.match(second.output(), /ancien secret de session supprimé/i);
      assert.doesNotMatch(second.output(), /valeur-d-un-ancien-secret/);
    } finally {
      await second.stop();
    }
  });
});
