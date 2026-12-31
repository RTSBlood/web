import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SessionInfo } from '@disbox/shared';
import { contentFingerprint } from '../src/backup.ts';
import { openDatabase } from '../src/db.ts';
import { deviceLabel } from '../src/device-label.ts';
import { PASSWORD, TestBrowser, cookieFrom, startServer, testKeys, type TestServer } from './helpers.ts';
import { snapshot } from './migration-helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHROME_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const FIREFOX_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

/** Connexion depuis un autre navigateur : renvoie son cookie de session. */
async function signIn(server: TestServer, userAgent: string, password = PASSWORD): Promise<string> {
  const response = await fetch(`${server.url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': userAgent },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 204, await response.clone().text());
  return cookieFrom(response, 'disbox_session') ?? '';
}

const statusOf = async (server: TestServer, cookie: string): Promise<number> =>
  (await fetch(`${server.url}/api/drives`, { headers: { cookie } })).status;

const listOf = async (server: TestServer, cookie: string): Promise<SessionInfo[]> =>
  ((await (await fetch(`${server.url}/api/sessions`, { headers: { cookie } })).json()) as { sessions: SessionInfo[] }).sessions;

describe('sessions', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('ferme la session côté serveur à la déconnexion', async () => {
    const server = await startServer();
    try {
      const cookie = await signIn(server, CHROME_WINDOWS);
      assert.equal(await statusOf(server, cookie), 200);
      assert.equal((await fetch(`${server.url}/api/session`, { method: 'DELETE', headers: { cookie } })).status, 204);
      assert.equal(await statusOf(server, cookie), 401);
      assert.equal((await fetch(`${server.url}/api/session`, { method: 'DELETE', headers: { cookie } })).status, 204, 'sans effet la seconde fois');
    } finally {
      await server.close();
    }
  });

  it('liste les appareils connectés, marque la session en cours et en ferme un seul', async () => {
    const server = await startServer();
    try {
      const mine = await signIn(server, CHROME_WINDOWS);
      const other = await signIn(server, FIREFOX_LINUX);
      const sessions = await listOf(server, mine);
      assert.deepEqual(
        sessions.map(({ label, current }) => [label, current]).sort(),
        [
          ['Chrome sur Windows', true],
          ['Firefox sur Linux', false],
        ],
      );
      const token = other.split('=')[1] ?? '-';
      const body = JSON.stringify(sessions);
      assert.ok(!body.includes(token) && !body.includes(createHash('sha256').update(token).digest('hex')), 'ni jeton ni empreinte dans la liste');

      const target = sessions.find((session) => !session.current);
      const close = (id: string): Promise<Response> => fetch(`${server.url}/api/sessions/${id}`, { method: 'DELETE', headers: { cookie: mine } });
      assert.equal((await close(target?.id ?? '')).status, 204);
      assert.equal(await statusOf(server, other), 401);
      assert.equal(await statusOf(server, mine), 200);
      assert.equal((await close(target?.id ?? '')).status, 404, 'déjà fermée');
    } finally {
      await server.close();
    }
  });

  it('« Déconnecter tous les appareils » ferme toutes les sessions, celle-ci comprise', async () => {
    const server = await startServer();
    try {
      const cookies = [await signIn(server, CHROME_WINDOWS), await signIn(server, FIREFOX_LINUX)];
      const response = await fetch(`${server.url}/api/sessions`, { method: 'DELETE', headers: { cookie: cookies[0] ?? '' } });
      assert.equal(response.status, 204);
      for (const cookie of cookies) {
        assert.equal(await statusOf(server, cookie), 401);
      }
      assert.equal(await statusOf(server, await signIn(server, CHROME_WINDOWS)), 200, 'une nouvelle connexion fonctionne');
    } finally {
      await server.close();
    }
  });

  it('fait oublier au navigateur les cookies et le cache de Disbox à la déconnexion, et rien d’autre', async () => {
    const server = await startServer({ config: { trustProxy: 1 } });
    try {
      const https = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
      for (const [prefix, headers] of [
        ['', {}],
        ['__Host-', https],
      ] as const) {
        const names = ['disbox_session', 'disbox_device', 'disbox_passkey'].map((name) => `${prefix}${name}`);
        for (const route of ['/api/session', '/api/sessions', '/api/sessions/:current']) {
          const browser = new TestBrowser(server, headers);
          await browser.request('/api/session/passkey/options', { method: 'POST' });
          await browser.login();
          assert.deepEqual(names.filter((name) => !browser.cookie(name)), [], 'les trois cookies sont posés');

          const { sessions } = (await (await browser.request('/api/sessions')).json()) as { sessions: SessionInfo[] };
          const path = route.replace(':current', sessions.find((session) => session.current)?.id ?? '-');
          const response = await browser.request(path, { method: 'DELETE' });
          assert.equal(response.status, 204);
          // Ni `"cookies"`, qui vaut pour tout le domaine (autres services compris), ni `"storage"` (préférences).
          assert.equal(response.headers.get('clear-site-data'), '"cache"', route);
          assert.deepEqual(names.filter((name) => browser.cookie(name)), [], `${route} : aucun cookie de Disbox ne reste`);
          for (const header of response.headers.getSetCookie()) {
            // Un navigateur n'efface un cookie `__Host-` qu'avec `Secure`, le chemin `/` et sans `Domain`.
            assert.match(header, /^(?:__Host-)?disbox_\w+=; Path=\/; Expires=Thu, 01 Jan 1970 00:00:00 GMT;/);
            assert.equal(header.includes('; Secure'), header.startsWith('__Host-'), header);
            assert.doesNotMatch(header, /Domain/i);
          }
        }
      }

      const mine = await signIn(server, CHROME_WINDOWS);
      const other = await signIn(server, FIREFOX_LINUX);
      const target = (await listOf(server, mine)).find((session) => session.label === 'Firefox sur Linux')?.id ?? '';
      const closed = await fetch(`${server.url}/api/sessions/${target}`, { method: 'DELETE', headers: { cookie: mine } });
      assert.equal(closed.headers.get('clear-site-data'), null, 'autre appareil : ce navigateur garde tout');
      assert.deepEqual(closed.headers.getSetCookie(), []);
      assert.equal(await statusOf(server, other), 401);
      assert.equal(await statusOf(server, mine), 200);
    } finally {
      await server.close();
    }
  });

  it('garde les sessions au redémarrage, et les ferme si le mot de passe a changé', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-sessions-'));
    dirs.push(dir);
    const start = (password: string): Promise<TestServer> =>
      startServer({ store: openDatabase(join(dir, 'disbox.db'), { keys: testKeys() }), config: { password } });
    const first = await start(PASSWORD);
    const cookie = await signIn(first, CHROME_WINDOWS);
    await first.close();

    const same = await start(PASSWORD);
    assert.equal(await statusOf(same, cookie), 200, 'même mot de passe : session gardée');
    await same.close();

    const changed = await start('un-autre-mot-de-passe');
    try {
      assert.equal(await statusOf(changed, cookie), 401);
      assert.equal(await statusOf(changed, await signIn(changed, CHROME_WINDOWS, 'un-autre-mot-de-passe')), 200);
      const stored = snapshot(changed.db);
      const bare = createHash('sha256').update('un-autre-mot-de-passe').digest();
      for (const text of ['un-autre-mot-de-passe', bare.toString('hex'), bare.toString('base64url')]) {
        assert.ok(!stored.includes(text), 'ni mot de passe ni empreinte simple dans la base');
      }
    } finally {
      await changed.close();
    }
  });

  it('n’accepte que les lignes de session scellées par Disbox', async () => {
    const server = await startServer();
    try {
      const cookie = await signIn(server, CHROME_WINDOWS);
      // Ligne modifiée hors de Disbox : date de fin repoussée.
      server.db.exec("UPDATE sessions SET expires_at = '2999-01-01T00:00:00.000Z'");
      assert.equal(await statusOf(server, cookie), 401);

      // Ligne ajoutée hors de Disbox.
      const token = randomBytes(32).toString('base64url');
      server.db
        .prepare(
          `INSERT INTO sessions (id, token_hash, label, created_at, last_used_at, expires_at, seal)
           VALUES ('ajoutee', ?, 'Chrome sur Windows', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', ?)`,
        )
        .run(createHash('sha256').update(token).digest('hex'), randomBytes(32).toString('base64url'));
      assert.equal(await statusOf(server, `disbox_session=${token}`), 401);
      const mine = await signIn(server, FIREFOX_LINUX);
      assert.deepEqual((await listOf(server, mine)).map((session) => session.label), ['Firefox sur Linux'], 'absente de la liste');
    } finally {
      await server.close();
    }
  });

  it('refuse une session inactive au-delà de la limite, prolonge celle qui sert, et respecte la durée totale', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const server = await startServer({ now: () => clock, config: { sessionTtlMs: 30 * DAY, sessionIdleMs: 14 * DAY } });
    try {
      const idle = await signIn(server, CHROME_WINDOWS);
      const used = await signIn(server, FIREFOX_LINUX);
      clock += 13 * DAY;
      assert.equal(await statusOf(server, used), 200);
      clock += 1 * DAY + 1;
      assert.equal(await statusOf(server, idle), 401, '14 jours sans usage');
      assert.equal(await statusOf(server, used), 200, 'utilisée la veille');
      clock += 13 * DAY;
      assert.equal(await statusOf(server, used), 200);
      clock += 3 * DAY;
      assert.equal(await statusOf(server, used), 401, '30 jours écoulés depuis la connexion');
    } finally {
      await server.close();
    }
  });

  it('peut se passer de limite d’inactivité', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const server = await startServer({ now: () => clock, config: { sessionTtlMs: 30 * DAY, sessionIdleMs: 0 } });
    try {
      const cookie = await signIn(server, CHROME_WINDOWS);
      clock += 29 * DAY;
      assert.equal(await statusOf(server, cookie), 200);
    } finally {
      await server.close();
    }
  });

  it('n’écrit le dernier usage qu’une fois par heure, et une visite ne compte pas comme un changement de la base', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const server = await startServer({ now: () => clock, config: { sessionTtlMs: 30 * DAY } });
    try {
      const before = contentFingerprint(server.db);
      const cookie = await signIn(server, CHROME_WINDOWS);
      const lastUsed = (): string => (server.db.prepare('SELECT last_used_at AS at FROM sessions').get() as { at: string }).at;
      const first = lastUsed();
      clock += HOUR / 2;
      await statusOf(server, cookie);
      assert.equal(lastUsed(), first, 'une demi-heure après : rien d’écrit');
      clock += HOUR / 2;
      await statusOf(server, cookie);
      assert.equal(lastUsed(), new Date(clock).toISOString());
      assert.equal(contentFingerprint(server.db), before);
    } finally {
      await server.close();
    }
  });

  it('ne garde dans la base que l’empreinte du jeton', async () => {
    const server = await startServer();
    try {
      const cookie = await signIn(server, CHROME_WINDOWS);
      const token = cookie.split('=')[1] ?? '';
      assert.ok(Buffer.from(token, 'base64url').length >= 32, '256 bits aléatoires');
      assert.ok(!snapshot(server.db).includes(token));
    } finally {
      await server.close();
    }
  });

  it('refuse un cookie de la version 3.0', async () => {
    const server = await startServer();
    try {
      const payload = `v1.${Date.now() + DAY}.${randomBytes(16).toString('base64url')}`;
      const mac = createHmac('sha256', Buffer.alloc(32, 7)).update(payload).digest('base64url');
      assert.equal(await statusOf(server, `disbox_session=${payload}.${mac}`), 401);
    } finally {
      await server.close();
    }
  });
});

describe('libellé d’appareil', () => {
  it('résume le navigateur et le système en quelques mots', () => {
    const cases: [string | undefined, string][] = [
      [CHROME_WINDOWS, 'Chrome sur Windows'],
      [FIREFOX_LINUX, 'Firefox sur Linux'],
      [`${CHROME_WINDOWS} Edg/140.0.0.0`, 'Edge sur Windows'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1', 'Safari sur iPhone'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15', 'Safari sur macOS'],
      ['Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', 'Chrome sur Android'],
      ['curl/8.17.0', 'Appareil inconnu'],
      [undefined, 'Appareil inconnu'],
      ['\n<b>texte libre</b>', 'Appareil inconnu'],
    ];
    for (const [userAgent, label] of cases) {
      assert.equal(deviceLabel(userAgent), label);
    }
  });
});
