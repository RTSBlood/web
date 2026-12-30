import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { describe, it } from 'node:test';
import type { ServerConfig } from '@disbox/shared';
import { silentLogger, type Logger } from '../src/logger.ts';
import { PASSWORD, startServer, type TestServer } from './helpers.ts';

const PUBLIC_ORIGIN = 'https://disbox.exemple.fr';

/** Requête HTTP avec un en-tête `Host` choisi, comme la transmet un reverse proxy. */
function call(
  server: TestServer,
  path: string,
  { method = 'GET', headers = {}, json }: { method?: string; headers?: Record<string, string>; json?: unknown } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; cookies: string[]; body: string }> {
  const { port } = new URL(server.url);
  const body = json === undefined ? undefined : JSON.stringify(json);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, cookies: res.headers['set-cookie'] ?? [], body: text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const signIn = (server: TestServer, headers: Record<string, string> = {}) =>
  call(server, '/api/session', { method: 'POST', headers, json: { password: PASSWORD } });

const sessionCookie = (cookies: string[]): string => cookies.find((cookie) => /disbox_session=/.test(cookie)) ?? '';

/** Journal qui garde les avertissements sur la configuration du proxy. */
function recorder(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    if (message.includes('DISBOX_')) {
      warnings.push(message);
    }
  };
  return { warnings, logger: { ...silentLogger, warn } };
}

describe('adresse et proxy', () => {
  it('signale une seule fois un proxy non déclaré, au journal et dans Paramètres, sans se fier à ses en-têtes', async () => {
    const { logger, warnings } = recorder();
    const server = await startServer({ logger });
    try {
      const forwarded = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
      await signIn(server);
      assert.deepEqual(warnings, [], 'rien à signaler sans proxy');
      const first = await signIn(server, forwarded);
      await signIn(server, forwarded);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? '', /DISBOX_TRUST_PROXY=1/);
      assert.match(warnings[0] ?? '', /DISBOX_PUBLIC_ORIGIN/);

      // Les en-têtes ne changent rien au comportement.
      assert.match(sessionCookie(first.cookies), /^disbox_session=/);
      assert.doesNotMatch(sessionCookie(first.cookies), /Secure/);
      assert.equal(first.headers['strict-transport-security'], undefined);

      const cookie = sessionCookie(first.cookies).split(';')[0] ?? '';
      const config = JSON.parse((await call(server, '/api/config', { headers: { cookie } })).body) as ServerConfig;
      assert.deepEqual(config.warnings, warnings);
    } finally {
      await server.close();
    }
  });

  it('ne signale rien quand le proxy est déclaré', async () => {
    const { logger, warnings } = recorder();
    const server = await startServer({ logger, config: { trustProxy: 1, publicOrigin: PUBLIC_ORIGIN } });
    try {
      const response = await signIn(server, { host: 'disbox.exemple.fr', 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' });
      assert.match(sessionCookie(response.cookies), /^__Host-disbox_session=.*Secure/);
      assert.deepEqual(warnings, []);
    } finally {
      await server.close();
    }
  });

  it('sert un cookie __Host- et HSTS à l’adresse publique en HTTPS, même sans proxy déclaré', async () => {
    const server = await startServer({ config: { publicOrigin: PUBLIC_ORIGIN } });
    try {
      for (const host of ['disbox.exemple.fr', 'DISBOX.exemple.fr:443']) {
        const response = await signIn(server, { host });
        assert.equal(response.status, 204);
        const cookie = sessionCookie(response.cookies);
        assert.match(cookie, /^__Host-disbox_session=/, host);
        assert.match(cookie, /; Secure/);
        assert.match(cookie, /; HttpOnly/);
        assert.match(cookie, /; SameSite=Strict/);
        assert.match(cookie, /; Path=\//);
        assert.doesNotMatch(cookie, /Domain/);
        assert.ok(response.cookies.some((value) => value.startsWith('__Host-disbox_device=')));
        assert.equal(response.headers['strict-transport-security'], 'max-age=31536000');
        const headers = { host, cookie: cookie.split(';')[0] ?? '' };
        assert.equal((await call(server, '/api/drives', { headers })).status, 200);
      }
    } finally {
      await server.close();
    }
  });

  it('garde l’accès direct en HTTP par l’adresse de bouclage', async () => {
    const server = await startServer({ config: { publicOrigin: PUBLIC_ORIGIN } });
    try {
      const response = await signIn(server);
      const cookie = sessionCookie(response.cookies);
      assert.match(cookie, /^disbox_session=/);
      assert.doesNotMatch(cookie, /Secure/);
      assert.equal(response.headers['strict-transport-security'], undefined);
      assert.equal((await call(server, '/api/drives', { headers: { cookie: cookie.split(';')[0] ?? '' } })).status, 200);
    } finally {
      await server.close();
    }
  });

  it('n’accepte que le cookie __Host- sur l’adresse publique en HTTPS', async () => {
    const server = await startServer({ config: { publicOrigin: PUBLIC_ORIGIN } });
    try {
      const plain = sessionCookie((await signIn(server)).cookies).split(';')[0] ?? '';
      assert.equal((await call(server, '/api/drives', { headers: { host: 'disbox.exemple.fr', cookie: plain } })).status, 401);
    } finally {
      await server.close();
    }
  });
});

describe('origine des écritures', () => {
  const login = (server: TestServer, headers: Record<string, string>) => signIn(server, headers).then((response) => response.status);

  it('compare Origin à l’adresse demandée quand le navigateur n’envoie pas Fetch Metadata', async () => {
    const server = await startServer();
    try {
      const host = new URL(server.url).host;
      assert.equal(await login(server, { origin: server.url }), 204, 'même origine');
      assert.equal(await login(server, {}), 204, 'outil en ligne de commande : pas d’en-tête Origin');
      assert.equal(await login(server, { host: 'disbox.exemple.fr', origin: 'https://disbox.exemple.fr' }), 204, 'derrière un proxy HTTPS');
      for (const origin of ['https://autre.exemple', `http://${host}.autre.exemple`, 'http://127.0.0.1:1', 'null', 'n’importe quoi']) {
        const response = await signIn(server, { origin: encodeURI(origin) });
        assert.equal(response.status, 403, origin);
        assert.match(response.body, /autre site/);
      }
      assert.equal((await call(server, '/api/session', { headers: { origin: 'https://autre.exemple' } })).status, 200, 'une lecture ne change rien');
    } finally {
      await server.close();
    }
  });

  it('n’accepte les écritures que par l’adresse publique, quand elle est réglée, ou par la boucle locale', async () => {
    const server = await startServer({ config: { publicOrigin: PUBLIC_ORIGIN } });
    try {
      const { port } = new URL(server.url);
      const sameOrigin = { 'sec-fetch-site': 'same-origin' };
      for (const host of ['disbox.exemple.fr', `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
        assert.equal(await login(server, { ...sameOrigin, host }), 204, host);
      }
      for (const host of ['autre.exemple', 'disbox.exemple.fr.autre.exemple', 'disbox.exemple.fr:8443', '192.168.1.10:8080', 'localhost.autre.exemple']) {
        const response = await signIn(server, { ...sameOrigin, host });
        assert.equal(response.status, 403, host);
        assert.match(response.body, /DISBOX_PUBLIC_ORIGIN/);
      }
      assert.equal((await call(server, '/api/health', { headers: { host: 'autre.exemple' } })).status, 200, 'contrôle de santé : lecture');
    } finally {
      await server.close();
    }
  });
});
