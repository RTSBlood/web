import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { AttemptLimiter } from '../src/auth.ts';
import { clientNetwork } from '../src/client-address.ts';
import { PASSWORD, cookieFrom, startServer, type TestServer } from './helpers.ts';

const MINUTE = 60_000;

interface Visitor {
  /** Adresse annoncée par le proxy déclaré. */
  readonly address?: string;
  readonly cookie?: string;
  readonly password?: string;
}

function signIn(server: TestServer, { address, cookie, password = PASSWORD }: Visitor = {}): Promise<Response> {
  return fetch(`${server.url}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(address ? { 'x-forwarded-for': address } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ password }),
  });
}

describe('réseau d’un visiteur', () => {
  it('garde une adresse IPv4 et ramène une adresse IPv6 à son préfixe /64', () => {
    const cases: [string | undefined, string][] = [
      ['203.0.113.7', '203.0.113.7'],
      ['::ffff:203.0.113.7', '203.0.113.7'],
      ['::ffff:cb00:7107', '203.0.113.7'],
      ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
      ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
      ['2001:db8::1', '2001:db8:0:0::/64'],
      ['fe80::1%eth0', 'fe80:0:0:0::/64'],
      ['::1', '0:0:0:0::/64'],
      ['pas une adresse', 'inconnu'],
      [undefined, 'inconnu'],
    ];
    for (const [address, network] of cases) {
      assert.equal(clientNetwork(address), network, address);
    }
  });
});

describe('limite d’essais de connexion', () => {
  it('compte ensemble les adresses d’un même réseau IPv6', async () => {
    const server = await startServer({ config: { trustProxy: 1 } });
    try {
      for (let host = 1; host <= 5; host += 1) {
        assert.equal((await signIn(server, { address: `2001:db8:1:2::${host}`, password: 'faux' })).status, 401);
      }
      const sixth = await signIn(server, { address: '2001:db8:1:2:ffff::6' });
      assert.equal(sixth.status, 429);
      assert.ok(Number(sixth.headers.get('retry-after')) > 0);
      assert.equal((await signIn(server, { address: '2001:db8:1:3::1' })).status, 204, 'réseau voisin');
    } finally {
      await server.close();
    }
  });

  it('donne à un appareil déjà connu son propre compteur', async () => {
    const server = await startServer();
    try {
      const device = cookieFrom(await signIn(server), 'disbox_device');
      assert.ok(device, 'cookie d’appareil posé à la connexion');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await signIn(server, { password: 'faux' });
      }
      assert.equal((await signIn(server)).status, 429, 'même adresse, appareil inconnu');
      assert.equal((await signIn(server, { cookie: device })).status, 204, 'même adresse, appareil connu');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        assert.equal((await signIn(server, { cookie: device, password: 'faux' })).status, 401);
      }
      assert.equal((await signIn(server, { cookie: device })).status, 429, 'l’appareil connu a aussi sa limite');
    } finally {
      await server.close();
    }
  });

  it('ne reconnaît que les appareils qui se sont déjà connectés ici', async () => {
    const server = await startServer();
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const cookie = `disbox_device=${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
        assert.equal((await signIn(server, { cookie, password: 'faux' })).status, 401);
      }
      assert.equal((await signIn(server)).status, 429, 'ces essais comptent pour l’adresse');
    } finally {
      await server.close();
    }
  });

  it('ralentit les réponses quand les échecs se multiplient, sans jamais bloquer', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const pauses: number[] = [];
    const server = await startServer({
      config: { trustProxy: 1 },
      now: () => clock,
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    try {
      const known = cookieFrom(await signIn(server, { address: '198.51.100.1' }), 'disbox_device');
      assert.deepEqual(pauses, [], 'aucune attente en temps normal');
      for (let host = 1; host <= 80; host += 1) {
        assert.equal((await signIn(server, { address: `203.0.113.${host}`, password: 'faux' })).status, 401, 'jamais bloqué');
      }
      assert.ok(pauses.length > 40);
      assert.ok(pauses.every((ms, index) => ms >= (pauses[index - 1] ?? 0)), 'de plus en plus lent');
      assert.equal(pauses.at(-1), 5_000, 'cinq secondes au plus');

      pauses.length = 0;
      assert.equal((await signIn(server, { address: '192.0.2.1' })).status, 204, 'un nouvel appareil se connecte quand même');
      assert.deepEqual(pauses, [5_000]);
      pauses.length = 0;
      assert.equal((await signIn(server, { address: '192.0.2.2', cookie: known ?? '' })).status, 204);
      assert.deepEqual(pauses, [], 'un appareil connu n’attend pas');

      clock += 15 * MINUTE;
      assert.equal((await signIn(server, { address: '192.0.2.3' })).status, 204);
      assert.deepEqual(pauses, [], 'retour à la normale');
    } finally {
      await server.close();
    }
  });

  it('garde ses limites quand l’horloge du serveur recule', async () => {
    let clock = Date.parse('2026-12-01T12:00:00Z');
    const pauses: number[] = [];
    const server = await startServer({
      config: { trustProxy: 1 },
      now: () => clock,
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    try {
      for (let essay = 0; essay < 5; essay += 1) {
        await signIn(server, { address: '203.0.113.9', password: 'faux' });
      }
      assert.equal((await signIn(server, { address: '203.0.113.9' })).status, 429);
      clock -= 24 * 60 * MINUTE;
      const later = await signIn(server, { address: '203.0.113.9' });
      assert.ok(later.status === 204 || Number(later.headers.get('retry-after')) <= 300, 'cinq minutes d’attente au plus');
      assert.equal((await signIn(server, { address: '192.0.2.50' })).status, 204);
      assert.ok(pauses.every((ms) => ms <= 5_000), `attentes : ${pauses.join(', ')}`);
    } finally {
      await server.close();
    }
  });

  it('suit un nombre borné d’adresses et oublie celles dont la fenêtre est passée', () => {
    let clock = 0;
    const limiter = new AttemptLimiter(5, 5 * MINUTE, () => clock);
    for (let index = 0; index < 25_000; index += 1) {
      limiter.fail(`adresse-${index}`);
    }
    assert.equal(limiter.size, 10_000);
    clock += 5 * MINUTE + 1;
    limiter.fail('nouvelle');
    assert.equal(limiter.size, 1);
  });
});
