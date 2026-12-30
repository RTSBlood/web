import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  DiscordWebhookClient,
  MIB,
  parseWebhookUrl,
  type BackupOverview,
  type DriveSummary,
  type FileEntry,
  type RestoreSummary,
  type SessionInfo,
} from '@disbox/shared';
import { downloadBackup, expiredBackups, formatManifest, manifestIdFromName, parseManifest, type BackupPart } from '../src/backup.ts';
import { openDatabase } from '../src/db.ts';
import { restoreCommand } from '../src/restore-command.ts';
import { FakeDiscord } from './fake-discord.ts';
import { MASTER_KEY, WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, startServer, testConfig, testKeys, type TestServer } from './helpers.ts';

const OTHER_KEY = 'une-tout-autre-cle-maitresse-de-test-0000';

describe('sauvegardes chiffrées sur Discord', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  async function server(discord: FakeDiscord, options: { key?: string; keep?: number; ceiling?: number; now?: () => number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-sauvegarde-'));
    dirs.push(dir);
    const path = join(dir, 'disbox.db');
    const key = options.key ?? MASTER_KEY;
    const instance = await startServer({
      fetch: discord.fetch,
      store: openDatabase(path, { keys: testKeys(key) }),
      config: {
        ...testConfig({ dataDir: dir, databasePath: path }),
        backupKeep: options.keep ?? 7,
        chunkCeilingMib: options.ceiling ?? 100,
        sessionTtlMs: 365 * 86_400_000,
      },
      masterKey: Buffer.from(key),
      ...(options.now ? { now: options.now } : {}),
    });
    await instance.login();
    return { instance, dir };
  }

  async function addDrive(instance: TestServer): Promise<string> {
    const response = await instance.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Mes archives 🗄️' } });
    return ((await response.json()) as { drive: DriveSummary }).drive.id;
  }

  async function overview(instance: TestServer): Promise<BackupOverview> {
    return (await (await instance.request('/api/backups')).json()) as BackupOverview;
  }

  /** Restauration depuis l'écran d'accueil : résumé, puis confirmation (sans les clés d'accès). */
  async function restore(instance: TestServer, body: { webhookUrl: string; manifestId?: string }): Promise<Response> {
    const preview = await instance.request('/api/restore/preview', { method: 'POST', json: body });
    if (preview.status !== 200) {
      return preview;
    }
    const { summary } = (await preview.json()) as { summary: RestoreSummary };
    const confirmation = { webhookUrl: body.webhookUrl, manifestId: summary.manifestId, sha256: summary.sha256, keepPasskeys: false };
    return instance.request('/api/restore', { method: 'POST', json: confirmation });
  }

  async function backupNow(instance: TestServer): Promise<void> {
    assert.equal((await instance.request('/api/backups', { method: 'POST' })).status, 202);
    await instance.backups.run({ force: false });
  }

  it('envoie une sauvegarde chiffrée, un manifeste, et note son identifiant dans le nom du webhook', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const { instance, dir } = await server(discord);
    try {
      const driveId = await addDrive(instance);
      await instance.request(`/api/drives/${driveId}/files`, { method: 'POST', json: { parentId: null, name: 'Relevés', type: 'directory' } });
      await backupNow(instance);
      const state = await overview(instance);
      const last = state.drives[0]?.last;
      assert.equal(last?.status, 'complete');
      assert.ok(last?.manifestId);
      assert.equal(manifestIdFromName(discord.name), last?.manifestId);
      const manifest = parseManifest(discord.message(last?.manifestId ?? '')?.content ?? '');
      assert.ok(manifest);
      assert.equal(manifest?.parts.length, 1);
      assert.equal(manifest?.size, last?.size);
      // Rien de lisible dans ce qui part sur Discord.
      const [part] = manifest?.parts ?? [];
      const attachment = [...discord.files.values()].find((bytes) => bytes.length === part?.s);
      const text = Buffer.from(attachment ?? new Uint8Array()).toString('latin1');
      assert.ok(text.startsWith('DBXB'));
      assert.ok(!text.includes('Relevés') && !text.includes(WEBHOOK_TOKEN));
      assert.deepEqual(readdirSync(join(dir, 'tmp')), [], 'instantané effacé');
    } finally {
      await instance.close();
    }
  });

  it('découpe selon les paliers, redescend sur refus, et ne sauvegarde que si la base a changé', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN, { maxUpload: 1_500_000 });
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const { instance } = await server(discord, { ceiling: 2, now: () => clock });
    try {
      await addDrive(instance);
      // Lest incompressible : environ 3 Mio de sauvegarde, donc plusieurs parties.
      instance.db.prepare("INSERT INTO settings (key, value) VALUES ('lest', ?)").run(JSON.stringify(randomBytes(2_200_000).toString('base64')));
      await backupNow(instance);
      const first = (await overview(instance)).drives[0]?.last;
      const manifest = parseManifest(discord.message(first?.manifestId ?? '')?.content ?? '');
      assert.ok((manifest?.parts.length ?? 0) >= 3, `${manifest?.parts.length} parties`);
      assert.ok(manifest?.parts.every((part) => part.s <= 1_500_000), 'palier de 2 Mio refusé, 1 Mio retenu');

      const count = (): number => (instance.db.prepare("SELECT count(*) AS n FROM backups WHERE status = 'complete'").get() as { n: number }).n;
      clock += 25 * 3_600_000;
      await instance.backups.run({ force: false });
      assert.equal(count(), 1, 'base inchangée : pas de nouvelle sauvegarde');
      instance.db.prepare("INSERT INTO settings (key, value) VALUES ('changement', '1')").run();
      clock += 3_600_000;
      await instance.backups.run({ force: false });
      assert.equal(count(), 2, 'base modifiée et délai écoulé : nouvelle sauvegarde');
      const second = (await overview(instance)).drives[0]?.last;
      assert.equal(parseManifest(discord.message(second?.manifestId ?? '')?.content ?? '')?.previous, first?.manifestId);
    } finally {
      await instance.close();
    }
  });

  it('ne garde que la dernière sauvegarde de chaque jour et supprime les plus anciennes de Discord', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const { instance } = await server(discord, { keep: 2, now: () => clock });
    try {
      await addDrive(instance);
      const manifests: string[] = [];
      for (let round = 0; round < 3; round += 1) {
        await backupNow(instance);
        manifests.push((await overview(instance)).drives[0]?.last?.manifestId ?? '');
        clock += 25 * 3_600_000;
      }
      assert.equal(discord.message(manifests[0] ?? ''), undefined, 'la plus ancienne a disparu de Discord');
      assert.ok(discord.message(manifests[1] ?? ''));
      assert.ok(discord.message(manifests[2] ?? ''));
      assert.equal((instance.db.prepare('SELECT count(*) AS n FROM backups').get() as { n: number }).n, 2);
    } finally {
      await instance.close();
    }
  });

  it('garde les sauvegardes des jours précédents après plusieurs sauvegardes à la demande', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const { instance } = await server(discord, { keep: 2, now: () => clock });
    try {
      await addDrive(instance);
      const manifests: string[] = [];
      const backup = async (): Promise<void> => {
        await backupNow(instance);
        manifests.push((await overview(instance)).drives[0]?.last?.manifestId ?? '');
      };
      await backup();
      clock += 25 * 3_600_000;
      for (let round = 0; round < 4; round += 1) {
        await backup();
        clock += 60_000;
      }
      assert.deepEqual(manifests.map((id) => discord.message(id) !== undefined), [true, true, true, true, true]);
      clock += 25 * 3_600_000;
      await backup();
      // Deux périodes : celle d'aujourd'hui, et la dernière sauvegarde de la veille.
      assert.deepEqual(manifests.map((id) => discord.message(id) !== undefined), [false, false, false, false, true, true]);
    } finally {
      await instance.close();
    }
  });

  it('choisit les sauvegardes à retirer : dernier jour gardé en entier, puis une par période', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const HOUR = 3_600_000;
    const at = (...hours: number[]) => hours.map((age, id) => ({ id, createdAt: new Date(now - age * HOUR).toISOString() }));
    const expired = (hours: number[], keep: number, periodHours = 24): number[] =>
      expiredBackups(at(...hours), { keep, periodMs: periodHours * HOUR, now }).map(({ id }) => id);
    assert.deepEqual(expired([], 2), []);
    assert.deepEqual(expired([1, 2, 3, 4, 23], 1), [], 'moins de 24 h');
    assert.deepEqual(expired([1, 25, 49, 73], 3), [3]);
    assert.deepEqual(expired([1, 40, 41, 42], 3), [2, 3], 'la plus récente de sa période');
    assert.deepEqual(expired([1, 500, 2_000, 9_000], 4), [], 'base rarement modifiée : l’âge seul ne compte pas');
    assert.deepEqual(expired([900], 1), [], 'jamais la dernière');
    assert.deepEqual(expired([1, 25, 31, 37, 43], 7, 6), [], 'périodes plus courtes');
    assert.deepEqual(expired([-5, 30], 1), [1], 'horloge reculée');
  });

  it('relit chaque sauvegarde avant de l’envoyer : celle qui ne se relit pas est signalée, et ne part pas', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const { instance, dir } = await server(discord);
    try {
      await addDrive(instance);
      const { created_at: original } = instance.db.prepare('SELECT created_at FROM keyring').get() as { created_at: string };
      instance.db.prepare('UPDATE keyring SET created_at = ?').run('2020-01-01T00:00:00.000Z');
      await backupNow(instance);
      const failed = (await overview(instance)).drives[0]?.last;
      assert.equal(failed?.status, 'failed');
      assert.match(failed?.error ?? '', /ne se relit pas.*Trousseau altéré/);
      assert.equal(discord.messages.size, 0);
      assert.deepEqual(readdirSync(join(dir, 'tmp')), [], 'fichiers temporaires effacés');
      instance.db.prepare('UPDATE keyring SET created_at = ?').run(original);
      await backupNow(instance);
      assert.equal((await overview(instance)).drives[0]?.last?.status, 'complete');
    } finally {
      await instance.close();
    }
  });

  it('ne garde que le dernier échec de chaque disque', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const { instance } = await server(discord, { now: () => clock });
    try {
      await addDrive(instance);
      await backupNow(instance);
      const { manifestId } = (await overview(instance)).drives[0]?.last ?? {};
      instance.db.prepare('UPDATE keyring SET created_at = ?').run('2020-01-01T00:00:00.000Z');
      for (let round = 0; round < 3; round += 1) {
        clock += 3_600_000;
        await instance.backups.run({ force: true });
      }
      const rows = instance.db.prepare('SELECT status, manifest_id, created_at FROM backups ORDER BY id').all() as Record<string, string | null>[];
      assert.deepEqual(rows.map((row) => row.status), ['complete', 'failed']);
      assert.equal(rows[0]?.manifest_id, manifestId, 'sauvegarde réussie gardée');
      assert.equal(rows[1]?.created_at, new Date(clock).toISOString());
    } finally {
      await instance.close();
    }
  });

  it('dit en français qu’une sauvegarde a été interrompue par l’arrêt du serveur', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const { instance } = await server(discord);
    try {
      await addDrive(instance);
      discord.latencyMs = 200;
      const running = instance.backups.run({ force: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      instance.backups.stop();
      await running;
      const last = (await overview(instance)).drives[0]?.last;
      assert.equal(last?.status, 'failed');
      assert.match(last?.error ?? '', /arrêt du serveur/);
    } finally {
      await instance.close();
    }
  });

  it('garde une sauvegarde terminée même si le nettoyage des anciennes échoue', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const { instance } = await server(discord, { keep: 1, now: () => clock });
    try {
      await addDrive(instance);
      await backupNow(instance);
      // Ancienne sauvegarde à la liste de parties illisible : son nettoyage échoue.
      instance.db.prepare("UPDATE backups SET parts = 'illisible'").run();
      clock += 25 * 3_600_000;
      await backupNow(instance);
      const last = (await overview(instance)).drives[0]?.last;
      assert.equal(last?.status, 'complete');
      assert.ok(discord.message(last?.manifestId ?? ''), 'manifeste toujours sur Discord');
      assert.equal(manifestIdFromName(discord.name), last?.manifestId);
    } finally {
      await instance.close();
    }
  });

  it('restaure une installation vide depuis Discord, avec la seule clé maîtresse', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const source = await server(discord);
    let names: string[];
    try {
      const driveId = await addDrive(source.instance);
      for (const name of ['Été 2026 ☀️', 'Factures']) {
        await source.instance.request(`/api/drives/${driveId}/files`, { method: 'POST', json: { parentId: null, name, type: 'directory' } });
      }
      names = ((await (await source.instance.request(`/api/drives/${driveId}/files`)).json()) as { files: FileEntry[] }).files.map((file) => file.name);
      await backupNow(source.instance);
    } finally {
      await source.instance.close();
    }

    // Mauvaise clé maîtresse : refus explicite, rien n'est restauré.
    const wrong = await server(discord, { key: OTHER_KEY });
    try {
      const response = await restore(wrong.instance, { webhookUrl: discord.url });
      assert.equal(response.status, 409);
      assert.match(((await response.json()) as { error: { message: string } }).error.message, /autre clé maîtresse/);
      assert.deepEqual(((await (await wrong.instance.request('/api/drives')).json()) as { drives: unknown[] }).drives, []);
    } finally {
      await wrong.instance.close();
    }

    const target = await server(discord);
    try {
      const response = await restore(target.instance, { webhookUrl: discord.url });
      assert.equal(response.status, 200, await response.clone().text());
      const { drives } = (await response.json()) as { drives: DriveSummary[] };
      assert.equal(drives[0]?.name, 'Mes archives 🗄️');
      const files = ((await (await target.instance.request(`/api/drives/${drives[0]?.id}/files`)).json()) as { files: FileEntry[] }).files;
      assert.deepEqual(files.map((file) => file.name), names);
      const sessions = ((await (await target.instance.request('/api/sessions')).json()) as { sessions: SessionInfo[] }).sessions;
      assert.deepEqual(sessions.map((session) => session.current), [true], 'seule reste la session qui a lancé la restauration');
      // Une installation qui n'est plus vide refuse une nouvelle restauration.
      const again = await restore(target.instance, { webhookUrl: discord.url });
      assert.equal(again.status, 409);
    } finally {
      await target.instance.close();
    }
  });

  it('refuse une sauvegarde altérée et retrouve une sauvegarde précise par son manifeste', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const source = await server(discord);
    let manifestId: string;
    try {
      await source.instance.request('/api/backups', { method: 'PATCH', json: { renameWebhook: false } });
      await addDrive(source.instance);
      await backupNow(source.instance);
      manifestId = (await overview(source.instance)).drives[0]?.last?.manifestId ?? '';
      assert.equal(discord.name, 'Webhook', 'renommage désactivé');
    } finally {
      await source.instance.close();
    }
    const target = await server(discord);
    try {
      const missing = await restore(target.instance, { webhookUrl: discord.url });
      assert.equal(missing.status, 502);
      assert.match(((await missing.json()) as { error: { message: string } }).error.message, /Aucune sauvegarde trouvée/);
      const [path, bytes] = [...discord.files.entries()].find(([, value]) => value.length > 1000) ?? ['', new Uint8Array()];
      const tampered = bytes.slice();
      tampered[500] = (tampered[500] ?? 0) ^ 1;
      discord.files.set(path, tampered);
      const altered = await restore(target.instance, { webhookUrl: discord.url, manifestId });
      assert.notEqual(altered.status, 200);
      assert.match(((await altered.json()) as { error: { message: string } }).error.message, /altérée/);
      discord.files.set(path, bytes);
      const ok = await restore(target.instance, { webhookUrl: discord.url, manifestId });
      assert.equal(ok.status, 200, await ok.clone().text());
    } finally {
      await target.instance.close();
    }
  });

  describe('téléchargement borné', () => {
    /** Client dont on note les adresses demandées ; `cdn` remplace éventuellement les réponses du CDN. */
    const spyOn = (discord: FakeDiscord, cdn?: () => Response) => {
      const requested: string[] = [];
      const spy: typeof fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        return cdn && url.startsWith('https://cdn.') ? Promise.resolve(cdn()) : discord.fetch(input, init);
      };
      const webhook = parseWebhookUrl(discord.url);
      assert.ok(webhook);
      return { requested, download: (id: string) => downloadBackup(new DiscordWebhookClient(webhook, { fetch: spy }), spy, id) };
    };
    const manifestOf = (parts: BackupPart[]): string =>
      formatManifest({
        format: 'disbox-backup',
        version: 1,
        createdAt: '2026-12-20T12:00:00.000Z',
        app: '3.1.0',
        schema: 9,
        size: parts.reduce((total, part) => total + part.s, 0),
        sha256: 'a'.repeat(64),
        parts,
        previous: null,
      });

    it('refuse sur son seul manifeste une sauvegarde trop grande ou en trop de parties', async () => {
      const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
      const { requested, download } = spyOn(discord);
      const part = { m: '1900000000000000001', h: 'a'.repeat(64) };
      const tooMany = discord.post(manifestOf(Array.from({ length: 1_001 }, () => ({ ...part, s: 10 }))));
      await assert.rejects(download(tooMany), /hors limites/);
      const tooBig = discord.post(manifestOf(Array.from({ length: 6 }, () => ({ ...part, s: 90 * MIB }))));
      await assert.rejects(download(tooBig), /hors limites/);
      assert.deepEqual(requested.map((url) => url.split('/').at(-1)), [tooMany, tooBig], 'aucune partie demandée');
    });

    it('n’accepte dans un manifeste que des identifiants, tailles et empreintes bien formés', () => {
      const part = { m: '1900000000000000001', s: 10, h: 'a'.repeat(64) };
      assert.ok(parseManifest(manifestOf([part])));
      assert.equal(parseManifest(manifestOf([])), null, 'aucune partie');
      for (const change of [{ m: 'message' }, { m: '12' }, { s: 0 }, { s: 1.5 }, { s: 200 * MIB }, { h: 'zz' }]) {
        assert.equal(parseManifest(manifestOf([{ ...part, ...change }])), null, JSON.stringify(change));
      }
    });

    it('ne télécharge pas une partie dont la taille annoncée par Discord diffère', async () => {
      const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
      const { requested, download } = spyOn(discord);
      const { id, sha256 } = discord.attach(new Uint8Array(2_000));
      const manifest = discord.post(manifestOf([{ m: id, s: 1_000, h: sha256 }]));
      await assert.rejects(download(manifest), /Partie 1 de la sauvegarde altérée ou incomplète/);
      assert.deepEqual(requested.filter((url) => url.startsWith('https://cdn.')), []);
    });

    it('cesse de lire une réponse plus longue qu’annoncé', async () => {
      const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
      let pulled = 0;
      const { download } = spyOn(
        discord,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulled += 1;
                controller.enqueue(new Uint8Array(1_000));
                if (pulled === 500) {
                  controller.close();
                }
              },
            }),
          ),
      );
      const { id, sha256 } = discord.attach(new Uint8Array(2_000));
      const manifest = discord.post(manifestOf([{ m: id, s: 2_000, h: sha256 }]));
      await assert.rejects(download(manifest), /Partie 1 de la sauvegarde altérée ou incomplète/);
      assert.ok(pulled < 20, `${pulled} blocs lus`);
    });
  });

  it('restaure en ligne de commande, sans écraser une base non vide sauf avec --force', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const source = await server(discord);
    try {
      await addDrive(source.instance);
      await backupNow(source.instance);
    } finally {
      await source.instance.close();
    }
    const dir = mkdtempSync(join(tmpdir(), 'disbox-restauration-'));
    dirs.push(dir);
    const config = testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') });
    const lines: string[] = [];
    const run = (args: string[], key = MASTER_KEY) =>
      restoreCommand({ args, env: { DISBOX_MASTER_KEY: key }, config, fetch: discord.fetch, log: (line) => lines.push(line) });
    await assert.rejects(run([discord.url, '--confirm'], OTHER_KEY), /Clé maîtresse incorrecte/);
    assert.equal(await run([discord.url, '--confirm']), 1);
    await assert.rejects(run([discord.url, '--confirm']), /n’est pas vide.*--force/);
    assert.equal(await run([discord.url, '--confirm', '--force']), 1);
    assert.equal(readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('disbox-avant-restauration-')).length, 1);
    assert.ok(lines.some((line) => /^Copie de sécurité .*chiffrée comme la base dont elle vient/.test(line)));
    assert.ok(lines.some((line) => line.includes('Base restaurée : 1 disque(s)')));
    await assert.rejects(run(['pas une url']), /Usage/);
  });
});
