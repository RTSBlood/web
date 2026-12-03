import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { silentLogger } from '../src/logger.ts';

export const PASSWORD = 'mot-de-passe-de-test';
export const WEBHOOK_ID = '123456789012345678';
export const WEBHOOK_TOKEN = 'T'.repeat(68);
export const WEBHOOK_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`;

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: tmpdir(),
    databasePath: ':memory:',
    webDir: join(tmpdir(), 'disbox-interface-absente'),
    password: PASSWORD,
    sessionSecret: Buffer.alloc(32, 7),
    sessionTtlMs: 3_600_000,
    trustProxy: false,
    defaultChunkSize: 8 * 1024 * 1024,
    logLevel: 'error',
    warnings: [],
    ...overrides,
  };
}

type TestInit = RequestInit & { json?: unknown };

export interface TestServer {
  readonly url: string;
  readonly db: DatabaseSync;
  request(path: string, init?: TestInit): Promise<Response>;
  login(): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(options: { fetch?: typeof fetch; config?: Partial<Config> } = {}): Promise<TestServer> {
  const db = openDatabase(':memory:');
  const app = createApp({
    config: testConfig(options.config),
    db,
    logger: silentLogger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  let cookie: string | undefined;

  const request = (path: string, { json, ...init }: TestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (cookie && !headers.has('cookie')) {
      headers.set('cookie', cookie);
    }
    let { body } = init;
    if (json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(json);
    }
    return fetch(`${url}${path}`, { ...init, headers, body: body ?? null });
  };

  return {
    url,
    db,
    request,
    async login() {
      const response = await request('/api/session', { method: 'POST', json: { password: PASSWORD } });
      assert.equal(response.status, 204);
      const [setCookie] = response.headers.getSetCookie();
      assert.ok(setCookie);
      cookie = setCookie.split(';')[0];
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      });
    },
  };
}

export async function createDrive(server: TestServer): Promise<string> {
  const response = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Test' } });
  assert.equal(response.status, 201);
  const { drive } = (await response.json()) as { drive: { id: string } };
  return drive.id;
}
