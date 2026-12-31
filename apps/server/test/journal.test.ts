import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { DriveSummary, SessionInfo } from '@disbox/shared';
import { openDatabase } from '../src/db.ts';
import { createLogger } from '../src/logger.ts';
import { FakeDiscord } from './fake-discord.ts';
import { MASTER_KEY, PASSWORD, TestBrowser, WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, startServer, testKeys } from './helpers.ts';
import { SoftwareAuthenticator } from './software-authenticator.ts';

const CHROME = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' };
const NEW_PASSWORD = 'un-autre-mot-de-passe';

describe('journal des connexions et des actions sensibles', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('laisse une ligne par action, sans jeton, webhook, mot de passe ni nom', async () => {
    const lines: string[] = [];
    const logger = createLogger('info', (line) => void lines.push(line));
    /** Vérifie qu'une action laisse au journal une ligne de cette forme. */
    const expectLine = async (pattern: RegExp, action: () => Promise<unknown>): Promise<void> => {
      const before = lines.length;
      await action();
      const written = lines.slice(before);
      assert.ok(written.some((line) => pattern.test(line)), `${pattern} attendu dans : ${written.join(' | ')}`);
    };

    const dir = mkdtempSync(join(tmpdir(), 'disbox-journal-'));
    dirs.push(dir);
    const path = join(dir, 'disbox.db');
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const start = (password: string) =>
      startServer({
        store: openDatabase(path, { keys: testKeys() }),
        config: { dataDir: dir, databasePath: path, password },
        masterKey: Buffer.from(MASTER_KEY),
        fetch: discord.fetch,
        logger,
      });
    const secrets = [PASSWORD, NEW_PASSWORD, WEBHOOK_TOKEN, 'Téléphone de test', 'Disque privé'];

    const server = await start(PASSWORD);
    const browser = new TestBrowser(server, CHROME);
    const keepToken = (from: TestBrowser): void => void secrets.push(from.cookie('disbox_session') ?? '-');
    try {
      await expectLine(/WARN .*Échec de connexion .*ip=127\.0\.0\.1/, () =>
        browser.request('/api/session', { method: 'POST', json: { password: 'mauvais' } }),
      );
      await expectLine(/INFO .*Connexion réussie .*mot de passe.*Chrome sur Windows.*ip=127\.0\.0\.1/, () => browser.login());
      keepToken(browser);

      // Clé d'accès : ajout, connexion, suppression.
      const key = new SoftwareAuthenticator();
      const identity = { rpID: '127.0.0.1', origin: server.url };
      const challengeOf = async (response: Response): Promise<string> => ((await response.json()) as { challenge: string }).challenge;
      await expectLine(/INFO .*Clé d’accès ajoutée/, async () => {
        const challenge = await challengeOf(await browser.request('/api/passkeys/options', { method: 'POST', json: { password: PASSWORD } }));
        const response = key.register({ challenge, ...identity });
        assert.equal((await browser.request('/api/passkeys', { method: 'POST', json: { name: 'Téléphone de test', response } })).status, 201);
      });
      await expectLine(/INFO .*Connexion réussie .*clé d’accès.*Chrome sur Windows/, async () => {
        const challenge = await challengeOf(await browser.request('/api/session/passkey/options', { method: 'POST' }));
        const response = key.authenticate({ challenge, ...identity });
        assert.equal((await browser.request('/api/session/passkey', { method: 'POST', json: { response } })).status, 204);
      });
      keepToken(browser);
      await expectLine(/INFO .*Clé d’accès supprimée/, () => browser.request(`/api/passkeys/${key.id}`, { method: 'DELETE', json: { password: PASSWORD } }));

      const added = await browser.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Disque privé' } });
      const { drive } = (await added.json()) as { drive: DriveSummary };
      await expectLine(new RegExp(`INFO .*Disque retiré .*${drive.id.slice(0, 12)}`), () => browser.request(`/api/drives/${drive.id}`, { method: 'DELETE' }));

      // Sessions fermées : celle d'un autre appareil, la sienne, puis toutes.
      const other = new TestBrowser(server, CHROME);
      await other.login();
      keepToken(other);
      const { sessions } = (await (await browser.request('/api/sessions')).json()) as { sessions: SessionInfo[] };
      const target = sessions.find((session) => !session.current)?.id ?? '';
      await expectLine(/INFO .*Session fermée .*Chrome sur Windows/, () => browser.request(`/api/sessions/${target}`, { method: 'DELETE' }));
      await expectLine(/INFO .*Session fermée .*Chrome sur Windows/, () => browser.request('/api/session', { method: 'DELETE' }));
      await browser.login();
      await expectLine(/INFO .*Toutes les sessions fermées .*sessions=1/, () => browser.request('/api/sessions', { method: 'DELETE' }));
      await browser.login();
      keepToken(browser);
    } finally {
      await server.close();
    }

    await expectLine(/INFO .*Mot de passe changé depuis le dernier démarrage.*sessions=1/, async () => (await start(NEW_PASSWORD)).close());
    for (const secret of secrets) {
      assert.ok(!lines.some((line) => line.includes(secret)), `« ${secret.slice(0, 6)}… » absent du journal`);
    }
  });
});
