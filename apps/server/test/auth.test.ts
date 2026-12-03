import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AttemptLimiter, createSessionToken, passwordMatches, verifySessionToken } from '../src/auth.ts';
import { PASSWORD, startServer, type TestServer } from './helpers.ts';

describe('jetons de session', () => {
  const secret = Buffer.alloc(32, 1);

  it('valide un jeton signé et non expiré', () => {
    assert.ok(verifySessionToken(createSessionToken(secret, 2_000), secret, 1_000));
  });

  it('refuse un jeton expiré, modifié ou signé avec un autre secret', () => {
    const token = createSessionToken(secret, 2_000);
    assert.ok(!verifySessionToken(token, secret, 3_000));
    assert.ok(!verifySessionToken(token.replace('.2000.', '.9999.'), secret, 1_000));
    assert.ok(!verifySessionToken(token, Buffer.alloc(32, 2), 1_000));
    assert.ok(!verifySessionToken('n’importe quoi', secret, 1_000));
  });

  it('compare les mots de passe sans accepter autre chose qu’une chaîne', () => {
    assert.ok(passwordMatches('secret', 'secret'));
    assert.ok(!passwordMatches('Secret', 'secret'));
    assert.ok(!passwordMatches(undefined, 'secret'));
  });

  it('bloque après trop d’essais puis débloque à la fin de la fenêtre', () => {
    let clock = 0;
    const limiter = new AttemptLimiter(2, 1_000, () => clock);
    limiter.fail('ip');
    assert.equal(limiter.blockedFor('ip'), 0);
    limiter.fail('ip');
    assert.equal(limiter.blockedFor('ip'), 1_000);
    clock = 1_001;
    assert.equal(limiter.blockedFor('ip'), 0);
  });
});

describe('API : authentification et en-têtes', () => {
  let server: TestServer;
  before(async () => {
    server = await startServer();
  });
  after(() => server.close());

  it('expose un état de santé sans authentification', async () => {
    const response = await server.request('/api/health');
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { status: string }).status, 'ok');
  });

  it('pose des en-têtes de sécurité stricts', async () => {
    const response = await server.request('/api/health');
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /require-trusted-types-for 'script'/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  it('refuse l’accès sans session, avec un message en français', async () => {
    const response = await server.request('/api/drives');
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'UNAUTHENTICATED');
    assert.match(body.error.message, /reconnectez-vous/);
  });

  it('refuse les requêtes intersites (Fetch Metadata)', async () => {
    const response = await server.request('/api/health', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(response.status, 403);
  });

  it('refuse un corps qui n’est pas du JSON', async () => {
    const response = await server.request('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: PASSWORD,
    });
    assert.equal(response.status, 415);
  });

  it('pose un cookie HttpOnly SameSite=Strict avec le bon mot de passe', async () => {
    const response = await server.request('/api/session', { method: 'POST', json: { password: PASSWORD } });
    assert.equal(response.status, 204);
    const [cookie = ''] = response.headers.getSetCookie();
    assert.match(cookie, /^disbox_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    await server.login();
    assert.equal((await server.request('/api/drives')).status, 200);
    assert.equal(((await (await server.request('/api/session')).json()) as { authenticated: boolean }).authenticated, true);
  });

  it('refuse un cookie falsifié', async () => {
    const response = await server.request('/api/drives', { headers: { cookie: 'disbox_session=v1.99999999999999.x.y' } });
    assert.equal(response.status, 401);
  });

  it('traite un cookie mal encodé comme absent, sans erreur 500', async () => {
    const headers = { cookie: 'disbox_session=%E0%A4%A' };
    const state = await server.request('/api/session', { headers });
    assert.equal(state.status, 200);
    assert.equal(((await state.json()) as { authenticated: boolean }).authenticated, false);
    assert.equal((await server.request('/api/drives', { headers })).status, 401);
  });

  it('limite les essais de mot de passe', async () => {
    const isolated = await startServer();
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await isolated.request('/api/session', { method: 'POST', json: { password: 'faux' } });
        assert.equal(response.status, 401);
      }
      const blocked = await isolated.request('/api/session', { method: 'POST', json: { password: PASSWORD } });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    } finally {
      await isolated.close();
    }
  });

  it('efface le cookie à la déconnexion', async () => {
    const response = await server.request('/api/session', { method: 'DELETE' });
    assert.equal(response.status, 204);
    assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith('disbox_session=;')));
  });
});
