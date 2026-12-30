import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { BackupOverview, BackupState, DriveSummary, FileEntry, IntegrityReport, SessionInfo } from '@disbox/shared';
import { openDatabase } from '../src/db.ts';
import { createLogger } from '../src/logger.ts';
import { storageProblem } from '../src/storage-errors.ts';
import { FakeDiscord } from './fake-discord.ts';
import { MASTER_KEY, PASSWORD, WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, cookieFrom, startServer, testKeys } from './helpers.ts';

const HOUR = 3_600_000;

/** Base qui n'accepte plus d'écriture, comme sur un disque plein. */
const setReadOnly = (db: DatabaseSync, value: boolean): void => db.exec(`PRAGMA query_only = ${value ? 'ON' : 'OFF'}`);

describe('pannes de stockage', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-stockage-'));
    dirs.push(dir);
    const path = join(dir, 'disbox.db');
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const lines: string[] = [];
    const clock = { now: Date.now() };
    const server = await startServer({
      fetch: discord.fetch,
      store: openDatabase(path, { keys: testKeys() }),
      config: { dataDir: dir, databasePath: path, sessionTtlMs: 365 * 24 * HOUR },
      masterKey: Buffer.from(MASTER_KEY),
      logger: createLogger('info', (line) => {
        lines.push(line);
      }),
      now: () => clock.now,
      sleep: () => Promise.resolve(),
    });
    await server.login();
    const created = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Disque' } });
    const { drive } = (await created.json()) as { drive: DriveSummary };
    const lastBackup = async (): Promise<BackupState | null> => {
      const overview = (await (await server.request('/api/backups')).json()) as BackupOverview;
      assert.equal(overview.running, false);
      return overview.drives[0]?.last ?? null;
    };
    return { dir, discord, server, clock, lines, base: `/api/drives/${drive.id}`, driveId: drive.id, lastBackup };
  }

  it('affiche une sauvegarde impossible à préparer, puis reprend dès que le problème est réglé', async () => {
    const { dir, discord, server, lines, lastBackup } = await setup();
    try {
      const temporary = join(dir, 'tmp');
      writeFileSync(temporary, 'un fichier à la place du dossier temporaire');
      await server.backups.run({ force: true });
      const failed = await lastBackup();
      assert.equal(failed?.status, 'failed');
      assert.match(failed?.error ?? '', /dossier de données/);
      assert.equal(discord.messages.size, 0, 'rien n’est parti');
      assert.ok(lines.some((line) => /WARN .*sauvegarde/i.test(line)), 'journal');
      rmSync(temporary);
      await server.backups.run({ force: true });
      assert.equal((await lastBackup())?.status, 'complete');
    } finally {
      await server.close();
    }
  });

  it('affiche l’échec même quand il ne peut pas être enregistré dans la base', async () => {
    const { server, lastBackup } = await setup();
    try {
      setReadOnly(server.db, true);
      await server.backups.run({ force: true });
      const failed = await lastBackup();
      assert.equal(failed?.status, 'failed');
      assert.ok(failed?.error);
      setReadOnly(server.db, false);
      await server.backups.run({ force: true });
      assert.equal((await lastBackup())?.status, 'complete');
    } finally {
      await server.close();
    }
  });

  it('reporte la purge de la corbeille et le journalise', async () => {
    const { server, base, lines } = await setup();
    try {
      const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name: 'Dossier', type: 'directory' } });
      const { file } = (await created.json()) as { file: FileEntry };
      await server.request(`${base}/files/${file.id}/trash`, { method: 'POST' });
      assert.equal((await server.request(`${base}/trash`, { method: 'DELETE' })).status, 202);
      await server.purger.idle();
      const remaining = (): number => (server.db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n;
      assert.equal(remaining(), 0);

      setReadOnly(server.db, true);
      server.purger.schedule();
      await server.purger.idle();
      assert.ok(lines.some((line) => /Corbeille : purge reportée/.test(line)), lines.join('\n'));
      setReadOnly(server.db, false);
      server.purger.schedule();
      await server.purger.idle();
    } finally {
      await server.close();
    }
  });

  it('déclare en échec une vérification d’intégrité qui ne peut plus s’enregistrer', async () => {
    const { discord, server, base, driveId } = await setup();
    try {
      await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
      for (const name of ['a', 'b']) {
        const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name, type: 'file', status: 'uploading' } });
        const { file } = (await created.json()) as { file: FileEntry };
        const chunks = [{ messageId: discord.attach(new Uint8Array(3)).id }];
        assert.equal((await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size: 3, status: 'complete' } })).status, 200);
      }
      discord.latencyMs = 30;
      assert.equal((await server.request(`${base}/integrity`, { method: 'POST', json: { deep: false } })).status, 202);
      setReadOnly(server.db, true);
      await server.integrity.idle(driveId);
      const reportOf = async (): Promise<IntegrityReport> =>
        ((await (await server.request(`${base}/integrity`)).json()) as { report: IntegrityReport }).report;
      const failed = await reportOf();
      assert.equal(failed.status, 'failed');
      assert.ok(failed.error);
      setReadOnly(server.db, false);
      assert.equal((await server.request(`${base}/integrity`, { method: 'POST', json: { deep: false } })).status, 202);
      await server.integrity.idle(driveId);
      assert.equal((await reportOf()).status, 'complete');
    } finally {
      await server.close();
    }
  });

  it('démarre même si la base refuse l’écriture, et ne montre pas comme en cours ce qu’un arrêt a interrompu', async () => {
    const { dir, server, base, driveId, lastBackup } = await setup();
    const path = join(dir, 'disbox.db');
    let cookie = '';
    try {
      cookie = server.sessionCookie();
      server.db.prepare("INSERT INTO backups (drive_id, status, created_at) VALUES (?, 'running', ?)").run(driveId, new Date().toISOString());
      server.db
        .prepare("INSERT INTO integrity_reports (drive_id, deep, status, started_at) VALUES (?, 0, 'running', ?)")
        .run(driveId, new Date().toISOString());
      assert.equal((await lastBackup())?.status, 'failed', 'aucune sauvegarde n’est en cours');
    } finally {
      await server.close();
    }
    const store = openDatabase(path, { keys: testKeys() });
    setReadOnly(store.db, true);
    const restarted = await startServer({ store, config: { dataDir: dir, databasePath: path, sessionTtlMs: 365 * 24 * HOUR }, masterKey: Buffer.from(MASTER_KEY) });
    try {
      const read = async <T>(address: string): Promise<T> => {
        const response = await fetch(`${restarted.url}${address}`, { headers: { cookie } });
        assert.equal(response.status, 200);
        return (await response.json()) as T;
      };
      const [state] = (await read<BackupOverview>('/api/backups')).drives;
      assert.equal(state?.last?.status, 'failed');
      assert.match(state?.last?.error ?? '', /Interrompue/);
      assert.equal((await read<{ report: IntegrityReport }>(`${base}/integrity`)).report.status, 'interrupted');
    } finally {
      setReadOnly(store.db, false);
      await restarted.close();
    }
  });

  it('laisse lire l’application avec une session ouverte, et explique le refus d’une écriture', async () => {
    const { server, base, clock } = await setup();
    try {
      setReadOnly(server.db, true);
      clock.now += 2 * HOUR;
      assert.equal((await server.request(`${base}/files`)).status, 200, 'dernier usage impossible à enregistrer');
      const refused = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name: 'x', type: 'directory' } });
      assert.equal(refused.status, 500);
      assert.match(((await refused.json()) as { error: { message: string } }).error.message, /base de données/);
    } finally {
      setReadOnly(server.db, false);
      await server.close();
    }
  });

  it('permet encore de se connecter, de voir sa session et de la fermer', async () => {
    const { server } = await setup();
    const call = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`${server.url}${path}`, init);
    const signIn = async (): Promise<string> => {
      const response = await call('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
      assert.equal(response.status, 204, await response.clone().text());
      return cookieFrom(response, 'disbox_session') ?? '';
    };
    const sessionsOf = async (cookie: string): Promise<SessionInfo[]> =>
      ((await (await call('/api/sessions', { headers: { cookie } })).json()) as { sessions: SessionInfo[] }).sessions;
    try {
      setReadOnly(server.db, true);
      const cookie = await signIn();
      assert.equal((await call('/api/drives', { headers: { cookie } })).status, 200);
      const [mine, ...others] = (await sessionsOf(cookie)).toSorted((a, b) => Number(b.current) - Number(a.current));
      assert.equal(mine?.current, true);
      assert.equal(others.length, 1, 'la session d’avant la panne est toujours là');
      assert.equal((await call('/api/session', { method: 'DELETE', headers: { cookie } })).status, 204);
      assert.equal((await call('/api/drives', { headers: { cookie } })).status, 401);

      const again = await signIn();
      setReadOnly(server.db, false);
      assert.equal((await call('/api/sessions', { method: 'DELETE', headers: { cookie: again } })).status, 204);
      assert.equal((await call('/api/drives', { headers: { cookie: again } })).status, 401, '« Déconnecter tous les appareils » la ferme aussi');
    } finally {
      setReadOnly(server.db, false);
      await server.close();
    }
  });

  it('nomme en français les pannes courantes', () => {
    assert.match(storageProblem(Object.assign(new Error('x'), { code: 'ENOSPC' })) ?? '', /disque du serveur est plein/);
    assert.match(storageProblem(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })) ?? '', /disque du serveur est plein/);
    assert.match(storageProblem(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode: 8 })) ?? '', /base de données/);
    assert.match(storageProblem(Object.assign(new Error('x'), { code: 'EACCES' })) ?? '', /dossier de données/);
    assert.equal(storageProblem(new Error('autre chose')), null);
    assert.equal(storageProblem(null), null);
  });
});
