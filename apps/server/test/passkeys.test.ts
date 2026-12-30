import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import type { Request } from 'express';
import type { PasskeyOverview, ServerConfig } from '@disbox/shared';
import type { Config } from '../src/config.ts';
import { isSealedField } from '../src/crypto/envelope.ts';
import { openDatabase, type Store } from '../src/db.ts';
import { silentLogger } from '../src/logger.ts';
import { PasskeyService } from '../src/passkeys.ts';
import { Site } from '../src/site.ts';
import { ENCRYPTED_FIXTURE, encryptedFixtureFile } from './encrypted-fixture.ts';
import { PASSWORD, TestBrowser, memoryStore, startServer, testKeys, type TestServer } from './helpers.ts';
import { SoftwareAuthenticator } from './software-authenticator.ts';

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

const errorOf = async (response: Response): Promise<string> => (await json<{ error: { message: string } }>(response)).error.message;

interface Identity {
  readonly rpID: string;
  readonly origin: string;
}

/** Identité du site quand rien n'est réglé : celle de la requête. */
const localIdentity = (server: TestServer): Identity => ({ rpID: '127.0.0.1', origin: server.url });

/** Ajoute une clé d'accès depuis un navigateur connecté. */
async function register(browser: TestBrowser, key: SoftwareAuthenticator, identity: Identity, name = 'Téléphone'): Promise<Response> {
  const options = await browser.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } });
  assert.equal(options.status, 200, await options.clone().text());
  const { challenge } = await json<{ challenge: string }>(options);
  return browser.request('/api/passkeys', { method: 'POST', json: { name, response: key.register({ challenge, ...identity }) } });
}

const askChallenge = (browser: TestBrowser): Promise<Response> => browser.request('/api/session/passkey/options', { method: 'POST' });

/** Connexion par clé d'accès ; `alter` modifie la réponse avant l'envoi. */
async function signIn(
  browser: TestBrowser,
  key: SoftwareAuthenticator,
  identity: Identity,
  alter: (response: ReturnType<SoftwareAuthenticator['authenticate']>) => void = () => {},
): Promise<Response> {
  const { challenge } = await json<{ challenge: string }>(await askChallenge(browser));
  const response = key.authenticate({ challenge, ...identity });
  alter(response);
  return browser.request('/api/session/passkey', { method: 'POST', json: { response } });
}

describe('passkeys', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  async function setup(options: { config?: Partial<Config>; store?: Store; now?: () => number } = {}) {
    const server = await startServer(options);
    const owner = new TestBrowser(server);
    await owner.login();
    return { server, owner, identity: localIdentity(server) };
  }

  it('ajoute une passkey après confirmation du mot de passe, puis s’en sert pour se connecter', async () => {
    const { server, owner, identity } = await setup();
    try {
      const visitor = new TestBrowser(server);
      assert.equal((await json<{ passkeys: boolean }>(await visitor.request('/api/session'))).passkeys, false);
      assert.equal((await visitor.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } })).status, 401, 'sans session');
      assert.equal((await owner.request('/api/passkeys/options', { method: 'POST', json: { password: 'faux mot de passe' } })).status, 401);
      const key = new SoftwareAuthenticator();
      assert.equal((await register(owner, key, identity)).status, 201);
      assert.equal((await register(owner, key, identity)).status, 409, 'déjà enregistrée');
      assert.equal((await json<{ passkeys: boolean }>(await visitor.request('/api/session'))).passkeys, true);

      assert.equal((await signIn(visitor, key, identity)).status, 204);
      assert.equal((await visitor.request('/api/drives')).status, 200, 'session ouverte par la passkey');
      const [passkey] = (await json<{ passkeys: { lastUsedAt: string | null; backedUp: boolean }[] }>(await owner.request('/api/passkeys'))).passkeys;
      assert.ok(passkey?.lastUsedAt);
      assert.equal(passkey?.backedUp, true);
    } finally {
      await server.close();
    }
  });

  it('refuse une signature invalide, une clé inconnue ou un défi rejoué, avec le limiteur de tentatives', async () => {
    const { server, owner, identity } = await setup();
    try {
      const key = new SoftwareAuthenticator();
      await register(owner, key, identity);
      const visitor = new TestBrowser(server);
      const spoil = (response: { response: { signature: string } }): void => {
        const signature = Buffer.from(response.response.signature, 'base64url');
        signature[signature.length - 1] = (signature[signature.length - 1] ?? 0) ^ 1;
        response.response.signature = signature.toString('base64url');
      };
      assert.equal((await signIn(visitor, key, identity, spoil)).status, 401);
      assert.equal((await signIn(visitor, new SoftwareAuthenticator(), identity)).status, 404, 'clé inconnue : 404 pour l’API Signal');
      // Un défi ne sert qu'une fois.
      const { challenge } = await json<{ challenge: string }>(await askChallenge(visitor));
      const answer = (): Promise<Response> =>
        visitor.request('/api/session/passkey', { method: 'POST', json: { response: key.authenticate({ challenge, ...identity }) } });
      assert.equal((await answer()).status, 204);
      assert.equal((await answer()).status, 401);
      // Cinq échecs : le limiteur bloque aussi les passkeys.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await signIn(visitor, key, identity, spoil);
      }
      assert.equal((await signIn(visitor, key, identity)).status, 429);
    } finally {
      await server.close();
    }
  });

  it('exige la vérification de l’utilisateur, à l’enregistrement comme à la connexion', async () => {
    const { server, owner, identity } = await setup();
    try {
      const options = await json<{ authenticatorSelection: { userVerification: string } }>(
        await owner.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } }),
      );
      assert.equal(options.authenticatorSelection.userVerification, 'required');
      const refused = await register(owner, new SoftwareAuthenticator({ verifiesUser: false }), identity);
      assert.equal(refused.status, 400);
      assert.match(await errorOf(refused), /code, empreinte ou visage.*mot de passe/);

      const key = new SoftwareAuthenticator();
      await register(owner, key, identity);
      const visitor = new TestBrowser(server);
      assert.equal((await json<{ userVerification: string }>(await askChallenge(visitor))).userVerification, 'required');
      // Même clé, mais une réponse qui prouve seulement une présence.
      const row = server.db.prepare('SELECT id FROM passkeys').get() as { id: string };
      assert.equal(row.id, key.id);
      const present = key.withoutUserVerification();
      const response = await signIn(visitor, present, identity);
      assert.equal(response.status, 401);
      assert.match(await errorOf(response), /code, empreinte ou visage.*mot de passe/);
      assert.equal((await signIn(visitor, key, identity)).status, 204);
    } finally {
      await server.close();
    }
  });

  it('lie chaque défi au navigateur qui l’a demandé', async () => {
    const { server, owner, identity } = await setup();
    try {
      const key = new SoftwareAuthenticator();
      await register(owner, key, identity);
      const [first, second] = [new TestBrowser(server), new TestBrowser(server)];
      const { challenge } = await json<{ challenge: string }>(await askChallenge(first));
      await askChallenge(second);
      const answer = (browser: TestBrowser): Promise<Response> =>
        browser.request('/api/session/passkey', { method: 'POST', json: { response: key.authenticate({ challenge, ...identity }) } });
      assert.equal((await answer(second)).status, 401);

      // Deux onglets du même navigateur : le défi du premier reste valable.
      const { challenge: earlier } = await json<{ challenge: string }>(await askChallenge(first));
      await askChallenge(first);
      const response = key.authenticate({ challenge: earlier, ...identity });
      assert.equal((await first.request('/api/session/passkey', { method: 'POST', json: { response } })).status, 204);
    } finally {
      await server.close();
    }
  });

  it('renomme une passkey, et redemande le mot de passe pour la supprimer', async () => {
    const { server, owner, identity } = await setup();
    try {
      const key = new SoftwareAuthenticator();
      await register(owner, key, identity, 'Ordinateur');
      const path = `/api/passkeys/${key.id}`;
      assert.equal((await owner.request(path, { method: 'PATCH', json: { name: 'Portable' } })).status, 204);
      assert.equal((await owner.request(path, { method: 'PATCH', json: { name: '' } })).status, 400);
      const names = async (): Promise<string[]> =>
        (await json<{ passkeys: { name: string }[] }>(await owner.request('/api/passkeys'))).passkeys.map((passkey) => passkey.name);
      assert.deepEqual(await names(), ['Portable']);

      assert.equal((await owner.request(path, { method: 'DELETE' })).status, 401, 'sans mot de passe');
      assert.equal((await owner.request(path, { method: 'DELETE', json: { password: 'faux' } })).status, 401);
      assert.deepEqual(await names(), ['Portable']);
      assert.equal((await owner.request(path, { method: 'DELETE', json: { password: PASSWORD } })).status, 204);
      assert.deepEqual(await names(), []);
      assert.equal((await owner.request(path, { method: 'DELETE', json: { password: PASSWORD } })).status, 404);
    } finally {
      await server.close();
    }
  });

  it('ne propose aucun défi tant qu’aucune clé d’accès n’est enregistrée', async () => {
    const { server, owner, identity } = await setup();
    try {
      const visitor = new TestBrowser(server);
      assert.equal((await askChallenge(visitor)).status, 404);
      const key = new SoftwareAuthenticator();
      await register(owner, key, identity);
      assert.equal((await askChallenge(visitor)).status, 200);
      await owner.request(`/api/passkeys/${key.id}`, { method: 'DELETE', json: { password: PASSWORD } });
      assert.equal((await askChallenge(visitor)).status, 404, 'dernière clé supprimée');
    } finally {
      await server.close();
    }
  });

  it('limite les demandes de défi à 30 par minute et par adresse', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const { server, owner, identity } = await setup({ now: () => clock });
    try {
      await register(owner, new SoftwareAuthenticator(), identity);
      for (let count = 0; count < 30; count += 1) {
        assert.equal((await askChallenge(new TestBrowser(server))).status, 200, `demande ${count + 1}`);
      }
      const blocked = await askChallenge(new TestBrowser(server));
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      clock += 60_001;
      assert.equal((await askChallenge(new TestBrowser(server))).status, 200, 'une minute plus tard');
    } finally {
      await server.close();
    }
  });

  it('garde un nombre borné de défis et oublie ceux qui ont expiré', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const { db, cipher } = memoryStore();
    try {
      db.prepare("INSERT INTO passkeys (id, public_key, name, created_at) VALUES ('cle', ?, 'Clé', '2026-12-01T00:00:00.000Z')").run(
        cipher.encrypt('passkeys', 'public_key', 'cle', 'x'),
      );
      const site = new Site({ publicOrigin: 'https://disbox.exemple.fr', trustProxy: 1 });
      const service = new PasskeyService({ db, cipher, site, now: () => clock });
      const request = { headers: {} } as unknown as Request;
      for (let count = 0; count < 1_200; count += 1) {
        await service.authenticationOptions(request, 'navigateur');
      }
      assert.equal(service.pendingChallenges, 1_000);
      clock += 5 * 60_000 + 1;
      await service.authenticationOptions(request, 'navigateur');
      assert.equal(service.pendingChallenges, 1, 'seul le nouveau défi reste');
    } finally {
      db.close();
    }
  });

  it('prend toujours l’identité du site dans DISBOX_PUBLIC_ORIGIN, jamais dans la requête', async () => {
    const { server, owner } = await setup({ config: { publicOrigin: 'https://disbox.exemple.fr', trustProxy: 1 } });
    try {
      const publicIdentity = { rpID: 'disbox.exemple.fr', origin: 'https://disbox.exemple.fr' };
      assert.equal((await register(owner, new SoftwareAuthenticator(), localIdentity(server))).status, 400);
      const key = new SoftwareAuthenticator();
      assert.equal((await register(owner, key, publicIdentity)).status, 201);
      assert.equal((await json<{ rpID: string }>(await owner.request('/api/passkeys'))).rpID, 'disbox.exemple.fr');
      const visitor = new TestBrowser(server);
      assert.equal((await signIn(visitor, key, localIdentity(server))).status, 401);
      assert.equal((await signIn(visitor, key, publicIdentity)).status, 204);
    } finally {
      await server.close();
    }
  });

  it('désactive les clés d’accès derrière un proxy sans adresse publique, en le disant', async () => {
    const forwarded = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
    for (const trustProxy of [1, false] as const) {
      const server = await startServer({ config: { trustProxy, warnings: [] } });
      try {
        // Accès direct, sans proxy : les clés d'accès restent possibles si aucun proxy n'est déclaré.
        const direct = new TestBrowser(server);
        await direct.login();
        const key = new SoftwareAuthenticator();
        if (trustProxy === false) {
          assert.equal((await register(direct, key, localIdentity(server))).status, 201);
        }
        const proxied = new TestBrowser(server, forwarded);
        assert.equal((await json<{ passkeys: boolean }>(await proxied.request('/api/session'))).passkeys, false);
        assert.notEqual((await askChallenge(proxied)).status, 200);
        await proxied.login();
        const options = await proxied.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } });
        assert.equal(options.status, 409);
        assert.match(await errorOf(options), /DISBOX_PUBLIC_ORIGIN/);
        const list = await json<{ rpID: string | null; disabledReason: string | null }>(await proxied.request('/api/passkeys'));
        assert.equal(list.rpID, null);
        assert.match(list.disabledReason ?? '', /DISBOX_PUBLIC_ORIGIN/);
        const { warnings } = await json<ServerConfig>(await proxied.request('/api/config'));
        assert.ok(warnings.some((warning) => /clés d’accès/i.test(warning) && warning.includes('DISBOX_PUBLIC_ORIGIN')));
      } finally {
        await server.close();
      }
    }
  });

  it('ignore une clé d’accès que ce Disbox n’a pas scellée, et la signale', async () => {
    const logged: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => void logged.push(message) };
    const store = memoryStore();
    const [kept, unsealed, moved] = [new SoftwareAuthenticator(), new SoftwareAuthenticator(), new SoftwareAuthenticator()];
    const insert = store.db.prepare("INSERT INTO passkeys (id, public_key, name, created_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z')");
    insert.run(kept.id, store.cipher.encrypt('passkeys', 'public_key', kept.id, kept.cosePublicKey), 'Téléphone');
    insert.run(unsealed.id, unsealed.cosePublicKey, 'Sans sceau');
    insert.run(moved.id, store.cipher.encrypt('passkeys', 'public_key', kept.id, moved.cosePublicKey), 'Sceau d’une autre ligne');
    const server = await startServer({ store, logger });
    try {
      const identity = localIdentity(server);
      assert.equal((await signIn(new TestBrowser(server), kept, identity)).status, 204);
      for (const key of [unsealed, moved]) {
        assert.equal((await signIn(new TestBrowser(server), key, identity)).status, 401);
      }
      const owner = new TestBrowser(server);
      await owner.login();
      const { passkeys } = await json<PasskeyOverview>(await owner.request('/api/passkeys'));
      assert.deepEqual(
        passkeys.map(({ id, unreadable }) => [id, unreadable]).sort(),
        [
          [kept.id, false],
          [unsealed.id, true],
          [moved.id, true],
        ].sort(),
      );
      assert.ok(logged.some((line) => /^2 clés d’accès ignorées/.test(line)));
      const { warnings } = await json<ServerConfig>(await owner.request('/api/config'));
      assert.ok(warnings.some((warning) => /^2 clés d’accès ignorées/.test(warning)));

      // Il ne reste que des lignes ignorées : la connexion par clé d'accès n'est plus proposée.
      const remove = (key: SoftwareAuthenticator): Promise<Response> => owner.request(`/api/passkeys/${key.id}`, { method: 'DELETE', json: { password: PASSWORD } });
      assert.equal((await remove(kept)).status, 204);
      assert.equal((await json<{ passkeys: boolean }>(await owner.request('/api/session'))).passkeys, false);
      assert.equal((await remove(unsealed)).status, 204, 'une ligne ignorée se supprime');
    } finally {
      await server.close();
    }
  });

  it('permet encore de se connecter quand la base refuse l’écriture', async () => {
    const { server, owner, identity } = await setup();
    try {
      const key = new SoftwareAuthenticator();
      assert.equal((await register(owner, key, identity)).status, 201);
      server.db.exec('PRAGMA query_only = ON');
      const refused = await register(owner, new SoftwareAuthenticator(), identity, 'Autre téléphone');
      assert.equal(refused.status, 500);
      assert.match(await errorOf(refused), /place libre/);
      const browser = new TestBrowser(server);
      assert.equal((await signIn(browser, key, identity)).status, 204);
      assert.equal((await browser.request('/api/drives')).status, 200);
      server.db.exec('PRAGMA query_only = OFF');
      assert.equal((await signIn(new TestBrowser(server), key, identity)).status, 204);
    } finally {
      server.db.exec('PRAGMA query_only = OFF');
      await server.close();
    }
  });

  it('invite à relire les clés d’accès après la mise à jour, une seule fois', async () => {
    const { path } = encryptedFixtureFile(dirs);
    const { server, owner } = await setup({ store: openDatabase(path, { keys: testKeys() }) });
    try {
      const review = async (): Promise<boolean> => (await json<PasskeyOverview>(await owner.request('/api/passkeys'))).reviewNeeded;
      const row = server.db.prepare('SELECT public_key FROM passkeys').get() as { public_key: string };
      assert.ok(isSealedField(row.public_key), 'clé scellée par la migration');
      assert.equal(await review(), true);
      assert.equal((await owner.request('/api/passkeys/reviewed', { method: 'POST' })).status, 204);
      assert.equal(await review(), false);
    } finally {
      await server.close();
    }
    // Toutes les clés reprises ont été supprimées : il n'y a plus rien à relire.
    const { path: other } = encryptedFixtureFile(dirs);
    const emptied = await setup({ store: openDatabase(other, { keys: testKeys() }) });
    try {
      const { id } = emptied.server.db.prepare('SELECT id FROM passkeys').get() as { id: string };
      assert.equal((await emptied.owner.request(`/api/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE', json: { password: PASSWORD } })).status, 204);
      assert.equal((await json<PasskeyOverview>(await emptied.owner.request('/api/passkeys'))).reviewNeeded, false);
    } finally {
      await emptied.server.close();
    }
    const fresh = await setup();
    try {
      assert.equal((await json<PasskeyOverview>(await fresh.owner.request('/api/passkeys'))).reviewNeeded, false, 'installation neuve');
    } finally {
      await fresh.server.close();
    }
  });

  it('accepte encore après la mise à jour une clé d’accès enregistrée avec Disbox 3.0', async () => {
    const { path } = encryptedFixtureFile(dirs);
    const { server, identity } = await setup({ store: openDatabase(path, { keys: testKeys() }) });
    try {
      const { id, privateKey } = ENCRYPTED_FIXTURE.passkey;
      const key = new SoftwareAuthenticator({ credential: { id, privateKey: createPrivateKey({ key: privateKey, format: 'jwk' }) } });
      assert.equal((await signIn(new TestBrowser(server), key, identity)).status, 204);
    } finally {
      await server.close();
    }
  });
});
