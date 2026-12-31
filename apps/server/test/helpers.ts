import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createApp, jobsOf } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { MasterKeyring } from '../src/crypto/at-rest.ts';
import type { FieldCipher } from '../src/crypto/envelope.ts';
import { DEFAULT_KDF } from '../src/crypto/master-key.ts';
import { openDatabase, type Store } from '../src/db.ts';
import type { BackupService } from '../src/backup.ts';
import type { IntegrityChecker } from '../src/integrity.ts';
import type { TrashPurger } from '../src/trash.ts';
import { silentLogger, type Logger } from '../src/logger.ts';

export const PASSWORD = 'mot-de-passe-de-test';
export const WEBHOOK_ID = '123456789012345678';
export const WEBHOOK_TOKEN = 'T'.repeat(68);
export const WEBHOOK_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`;

export const MASTER_KEY = 'cle-maitresse-de-test-assez-longue-0123456789';
/** Argon2id allégé : les tests ouvrent beaucoup de bases. */
export const TEST_KDF = { ...DEFAULT_KDF, memory: 1024, passes: 1 };

export function testKeys(secret = MASTER_KEY): MasterKeyring {
  return new MasterKeyring(Buffer.from(secret), { kdf: TEST_KDF });
}

/** Base neuve en mémoire, au schéma courant, avec son trousseau. */
export function memoryStore(): Store {
  return openDatabase(':memory:', { keys: testKeys() });
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: tmpdir(),
    databasePath: ':memory:',
    webDir: join(tmpdir(), 'disbox-interface-absente'),
    password: PASSWORD,
    sessionTtlMs: 3_600_000,
    sessionIdleMs: 0,
    trustProxy: false,
    chunkCeilingMib: 100,
    chunkMode: 'auto',
    chunkReprobeDays: 30,
    trashDays: 30,
    backupIntervalHours: 24,
    backupKeep: 7,
    publicOrigin: null,
    logLevel: 'error',
    warnings: [],
    ...overrides,
  };
}

type TestInit = RequestInit & { json?: unknown };

/** Cookie `nom=valeur` posé par une réponse, prêt à être renvoyé ; `undefined` s'il est absent ou effacé. */
export function cookieFrom(response: Response, name: string): string | undefined {
  const pair = response.headers
    .getSetCookie()
    .map((header) => header.split(';')[0] ?? '')
    .find((cookie) => cookie.startsWith(`${name}=`));
  return pair === `${name}=` ? undefined : pair;
}

export interface TestServer {
  readonly url: string;
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
  readonly purger: TrashPurger;
  readonly backups: BackupService;
  readonly integrity: IntegrityChecker;
  request(path: string, init?: TestInit): Promise<Response>;
  /** Cookie de la session ouverte par `login`. */
  sessionCookie(): string;
  login(): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(
  options: {
    fetch?: typeof fetch;
    config?: Partial<Config>;
    store?: Store;
    now?: () => number;
    /** Remplace les attentes (délais de reprise de Discord, ralentissement des connexions). */
    sleep?: (ms: number) => Promise<void>;
    masterKey?: Buffer;
    logger?: Logger;
  } = {},
): Promise<TestServer> {
  const { db, cipher } = options.store ?? memoryStore();
  const app = createApp({
    config: testConfig(options.config),
    db,
    cipher,
    logger: options.logger ?? silentLogger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.masterKey ? { masterKey: options.masterKey } : {}),
  });
  const { purger, backups, integrity } = jobsOf(app);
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
    cipher,
    purger,
    backups,
    integrity,
    request,
    sessionCookie: () => cookie ?? '',
    async login() {
      const response = await request('/api/session', { method: 'POST', json: { password: PASSWORD } });
      assert.equal(response.status, 204);
      cookie = cookieFrom(response, 'disbox_session') ?? cookieFrom(response, '__Host-disbox_session');
      assert.ok(cookie);
    },
    close() {
      purger.stop();
      backups.stop();
      integrity.stop();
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

/** Navigateur de test : garde ses cookies d'une requête à l'autre, indépendamment des autres. */
export class TestBrowser {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #cookies = new Map<string, string>();

  constructor(server: Pick<TestServer, 'url'>, headers: Record<string, string> = {}) {
    this.#url = server.url;
    this.#headers = headers;
  }

  cookie(name: string): string | undefined {
    return this.#cookies.get(name);
  }

  async request(path: string, { json, ...init }: TestInit = {}): Promise<Response> {
    const headers = new Headers({ ...this.#headers, ...(init.headers as Record<string, string> | undefined) });
    if (this.#cookies.size > 0) {
      headers.set('cookie', [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    if (json !== undefined) {
      headers.set('content-type', 'application/json');
    }
    const response = await fetch(`${this.#url}${path}`, { ...init, headers, body: json === undefined ? (init.body ?? null) : JSON.stringify(json) });
    for (const header of response.headers.getSetCookie()) {
      const [pair = ''] = header.split(';');
      const separator = pair.indexOf('=');
      const [name, value] = [pair.slice(0, separator), pair.slice(separator + 1)];
      if (value === '') {
        this.#cookies.delete(name);
      } else {
        this.#cookies.set(name, value);
      }
    }
    return response;
  }

  async login(password = PASSWORD): Promise<void> {
    const response = await this.request('/api/session', { method: 'POST', json: { password } });
    assert.equal(response.status, 204, await response.clone().text());
  }
}

export async function createDrive(server: TestServer): Promise<string> {
  const response = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Test' } });
  assert.equal(response.status, 201);
  const { drive } = (await response.json()) as { drive: { id: string } };
  return drive.id;
}
