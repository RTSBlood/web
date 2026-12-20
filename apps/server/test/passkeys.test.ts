import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import type { WebAuthnVerifier } from '../src/passkeys.ts';
import { PASSWORD, startServer, type TestServer } from './helpers.ts';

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
