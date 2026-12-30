import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request } from 'express';
import { PasskeyService, type WebAuthnVerifier } from '../src/passkeys.ts';
import { PASSWORD, memoryStore, startServer, type TestServer } from './helpers.ts';

/** Doublure de @simplewebauthn/server : vérifie le défi et une « signature » convenue. */
function fakeVerifier() {
  const seen: { origin?: string | string[]; rpID?: string | string[] } = {};
  const challenge = (): string => randomBytes(16).toString('base64url');
  const verifier = {
    generateRegistrationOptions: (options: { rpID: string }) => Promise.resolve({ challenge: challenge(), rp: { id: options.rpID, name: 'Disbox' } }),
    verifyRegistrationResponse: async (options: {
      response: { id: string; challenge: string };
      expectedChallenge: (value: string) => boolean | Promise<boolean>;
      expectedOrigin: string | string[];
      expectedRPID?: string | string[];
    }) => {
      seen.origin = options.expectedOrigin;
      seen.rpID = options.expectedRPID;
      if (!(await options.expectedChallenge(options.response.challenge))) {
        throw new Error('défi inattendu');
      }
      return {
        verified: true,
        registrationInfo: {
          credential: { id: options.response.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] },
          aaguid: '00000000-0000-0000-0000-000000000000',
          credentialBackedUp: true,
        },
      };
    },
    generateAuthenticationOptions: (options: { rpID: string }) => Promise.resolve({ challenge: challenge(), rpId: options.rpID }),
    verifyAuthenticationResponse: async (options: {
      response: { id: string; challenge: string; signature: string };
      expectedChallenge: (value: string) => boolean | Promise<boolean>;
      credential: { counter: number };
    }) => {
      const verified = (await options.expectedChallenge(options.response.challenge)) && options.response.signature === 'valide';
      return { verified, authenticationInfo: { newCounter: options.credential.counter + 1, credentialBackedUp: true } };
    },
  };
  return { verifier: verifier as unknown as WebAuthnVerifier, seen };
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe('passkeys', () => {
  async function setup(config: { publicOrigin?: string } = {}) {
    const fake = fakeVerifier();
    const server = await startServer({ webauthn: fake.verifier, config: { publicOrigin: config.publicOrigin ?? null } });
    return { server, fake };
  }

  /** Ajoute une passkey (session ouverte) et renvoie son identifiant. */
  async function register(server: TestServer, name = 'Téléphone'): Promise<string> {
    const options = await json<{ challenge: string }>(
      await server.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } }),
    );
    const id = randomBytes(16).toString('base64url');
    const response = await server.request('/api/passkeys', { method: 'POST', json: { name, response: { id, challenge: options.challenge } } });
    assert.equal(response.status, 201, await response.clone().text());
    return id;
  }

  /** Tente une connexion avec un nouveau navigateur (sans cookie). */
  async function signIn(server: TestServer, id: string, signature = 'valide'): Promise<Response> {
    const options = await json<{ challenge: string }>(
      await fetch(`${server.url}/api/session/passkey/options`, { method: 'POST' }),
    );
    return fetch(`${server.url}/api/session/passkey`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ response: { id, challenge: options.challenge, signature } }),
    });
  }

  it('ajoute une passkey après confirmation du mot de passe, puis s’en sert pour se connecter', async () => {
    const { server, fake } = await setup();
    try {
      assert.equal((await json<{ passkeys: boolean }>(await server.request('/api/session'))).passkeys, false);
      assert.equal((await server.request('/api/passkeys/options', { method: 'POST', json: { password: 'x' } })).status, 401, 'sans session');
      await server.login();
      assert.equal((await server.request('/api/passkeys/options', { method: 'POST', json: { password: 'faux mot de passe' } })).status, 401);
      const id = await register(server);
      assert.equal(String(fake.seen.rpID), '127.0.0.1');
      assert.match(String(fake.seen.origin), /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await json<{ passkeys: boolean }>(await server.request('/api/session'))).passkeys, true);

      const ok = await signIn(server, id);
      assert.equal(ok.status, 204);
      const cookie = ok.headers.getSetCookie()[0]?.split(';')[0] ?? '';
      const drives = await fetch(`${server.url}/api/drives`, { headers: { cookie } });
      assert.equal(drives.status, 200, 'session ouverte par la passkey');
      const [passkey] = (await json<{ passkeys: { lastUsedAt: string | null; backedUp: boolean }[] }>(await server.request('/api/passkeys'))).passkeys;
      assert.ok(passkey?.lastUsedAt);
      assert.equal(passkey?.backedUp, true);
    } finally {
      await server.close();
    }
  });

  it('refuse une signature invalide, une clé inconnue ou un défi rejoué, avec le limiteur de tentatives', async () => {
    const { server } = await setup();
    try {
      await server.login();
      const id = await register(server);
      assert.equal((await signIn(server, id, 'falsifiée')).status, 401);
      assert.equal((await signIn(server, 'inconnue')).status, 404, 'clé inconnue : 404 pour l’API Signal');
      // Un défi ne sert qu'une fois.
      const options = await json<{ challenge: string }>(await fetch(`${server.url}/api/session/passkey/options`, { method: 'POST' }));
      const replay = (): Promise<Response> =>
        fetch(`${server.url}/api/session/passkey`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ response: { id, challenge: options.challenge, signature: 'valide' } }),
        });
      assert.equal((await replay()).status, 204);
      assert.equal((await replay()).status, 401);
      // Cinq échecs : le limiteur bloque aussi les passkeys.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await signIn(server, id, 'falsifiée');
      }
      assert.equal((await signIn(server, id)).status, 429);
    } finally {
      await server.close();
    }
  });

  it('renomme et supprime une passkey', async () => {
    const { server } = await setup();
    try {
      await server.login();
      const id = await register(server, 'Ordinateur');
      assert.equal((await server.request(`/api/passkeys/${id}`, { method: 'PATCH', json: { name: 'Portable' } })).status, 204);
      assert.equal((await server.request(`/api/passkeys/${id}`, { method: 'PATCH', json: { name: '' } })).status, 400);
      const list = await json<{ passkeys: { name: string }[] }>(await server.request('/api/passkeys'));
      assert.deepEqual(list.passkeys.map((passkey) => passkey.name), ['Portable']);
      assert.equal((await server.request(`/api/passkeys/${id}`, { method: 'DELETE' })).status, 204);
      assert.equal((await server.request(`/api/passkeys/${id}`, { method: 'DELETE' })).status, 404);
      assert.equal((await signIn(server, id)).status, 404, 'clé supprimée');
    } finally {
      await server.close();
    }
  });

  it('ne propose aucun défi tant qu’aucune clé d’accès n’est enregistrée', async () => {
    const { server } = await setup();
    try {
      const challenge = (): Promise<Response> => fetch(`${server.url}/api/session/passkey/options`, { method: 'POST' });
      assert.equal((await challenge()).status, 404);
      await server.login();
      const id = await register(server);
      assert.equal((await challenge()).status, 200);
      await server.request(`/api/passkeys/${id}`, { method: 'DELETE' });
      assert.equal((await challenge()).status, 404, 'dernière clé supprimée');
    } finally {
      await server.close();
    }
  });

  it('limite les demandes de défi à 30 par minute et par adresse', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const server = await startServer({ webauthn: fakeVerifier().verifier, now: () => clock });
    try {
      await server.login();
      await register(server);
      const challenge = (): Promise<Response> => fetch(`${server.url}/api/session/passkey/options`, { method: 'POST' });
      for (let count = 0; count < 30; count += 1) {
        assert.equal((await challenge()).status, 200, `demande ${count + 1}`);
      }
      const blocked = await challenge();
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      clock += 60_001;
      assert.equal((await challenge()).status, 200, 'une minute plus tard');
    } finally {
      await server.close();
    }
  });

  it('garde un nombre borné de défis et oublie ceux qui ont expiré', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const { db } = memoryStore();
    try {
      db.exec("INSERT INTO passkeys (id, public_key, name, created_at) VALUES ('cle', 'x', 'Clé', '2026-12-01T00:00:00.000Z')");
      const service = new PasskeyService({ db, publicOrigin: null, verifier: fakeVerifier().verifier, now: () => clock });
      const request = { hostname: 'localhost', protocol: 'http', get: () => 'localhost', headers: {} } as unknown as Request;
      for (let count = 0; count < 1_200; count += 1) {
        await service.authenticationOptions(request);
      }
      assert.equal(service.pendingChallenges, 1_000);
      clock += 5 * 60_000 + 1;
      await service.authenticationOptions(request);
      assert.equal(service.pendingChallenges, 1, 'seul le nouveau défi reste');
    } finally {
      db.close();
    }
  });

  it('prend l’identité du site dans DISBOX_PUBLIC_ORIGIN derrière un proxy', async () => {
    const { server, fake } = await setup({ publicOrigin: 'https://disbox.exemple.fr' });
    try {
      await server.login();
      await register(server);
      assert.equal(fake.seen.rpID, 'disbox.exemple.fr');
      assert.equal(fake.seen.origin, 'https://disbox.exemple.fr');
    } finally {
      await server.close();
    }
  });
});
