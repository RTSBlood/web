import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { BackupOverview, DriveSummary, FileEntry, RestoreSummary, SessionInfo } from '@disbox/shared';
import { manifestIdFromName, parseManifest } from '../src/backup.ts';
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

  it('ne garde que les dernières sauvegardes et supprime les anciennes de Discord', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const { instance } = await server(discord, { keep: 2 });
    try {
      await addDrive(instance);
      const manifests: string[] = [];
      for (let round = 0; round < 3; round += 1) {
        await backupNow(instance);
        manifests.push((await overview(instance)).drives[0]?.last?.manifestId ?? '');
      }
      assert.equal(discord.message(manifests[0] ?? ''), undefined, 'la plus ancienne a disparu de Discord');
      assert.ok(discord.message(manifests[1] ?? ''));
      assert.ok(discord.message(manifests[2] ?? ''));
      assert.equal((instance.db.prepare('SELECT count(*) AS n FROM backups').get() as { n: number }).n, 2);
    } finally {
      await instance.close();
    }
  });

  it('garde une sauvegarde terminée même si le nettoyage des anciennes échoue', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const { instance } = await server(discord, { keep: 1 });
    try {
      await addDrive(instance);
      await backupNow(instance);
      // Ancienne sauvegarde à la liste de parties illisible : son nettoyage échoue.
      instance.db.prepare("UPDATE backups SET parts = 'illisible'").run();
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
