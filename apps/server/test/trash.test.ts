import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { FileEntry, RestoreResult, TrashItem } from '@disbox/shared';
import { openDatabase } from '../src/db.ts';
import { PURGE_SUSPENDED_SETTING, SettingsRepo } from '../src/settings.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, startServer, testKeys } from './helpers.ts';
import { loadFixture } from './migration-helpers.ts';

/** Faux webhook : garde la trace des messages supprimés ; `down` simule Discord injoignable. */
function fakeDiscord() {
  const state = { deleted: [] as string[], down: false };
  const prefix = `/api/v10/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}/messages/`;
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (state.down) {
      return Promise.resolve(new Response('indisponible', { status: 503 }));
    }
    if (init?.method === 'DELETE' && url.pathname.startsWith(prefix)) {
      state.deleted.push(url.pathname.slice(prefix.length));
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`inattendu : ${url.href}`));
  };
  return { state, fetchImpl };
}

describe('corbeille', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  let messages = 1_800_000_000_000_000_000n;

  async function setup(options: { trashDays?: number; path?: string; now?: () => number } = {}) {
    const discord = fakeDiscord();
    const server = await startServer({
      fetch: discord.fetchImpl,
      sleep: () => Promise.resolve(),
      config: { trashDays: options.trashDays ?? 30 },
      ...(options.path ? { store: openDatabase(options.path, { keys: testKeys() }) } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    await server.login();
    // Au redémarrage, le disque existe déjà : 200 au lieu de 201.
    const added = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Test' } });
    assert.ok(added.status === 200 || added.status === 201);
    const base = `/api/drives/${((await added.json()) as { drive: { id: string } }).drive.id}`;
    await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
    const create = async (parentId: number | null, name: string, type: 'file' | 'directory', chunkCount = 0): Promise<FileEntry> => {
      const response = await server.request(`${base}/files`, {
        method: 'POST',
        json: { parentId, name, type, ...(type === 'file' ? { status: 'uploading' } : {}) },
      });
      const { file } = (await response.json()) as { file: FileEntry };
      if (type === 'file') {
        const chunks = Array.from({ length: chunkCount }, (_, index) => ({
          messageId: String((messages += 1n)),
          size: 10,
          offset: index * 10,
          plainSize: 10,
        }));
        await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size: chunkCount * 10, status: 'complete' } });
      }
      return file;
    };
    const list = async (): Promise<{ files: FileEntry[]; trashCount: number }> =>
      (await (await server.request(`${base}/files`)).json()) as { files: FileEntry[]; trashCount: number };
    const trashList = async (): Promise<TrashItem[]> => ((await (await server.request(`${base}/trash`)).json()) as { items: TrashItem[] }).items;
    const toTrash = (id: number) => server.request(`${base}/files/${id}/trash`, { method: 'POST' });
    return { server, base, discord, create, list, trashList, toTrash };
  }

  it('met un dossier et tout son contenu à la corbeille, puis le restaure à sa place', async () => {
    const { server, base, create, list, trashList, toTrash } = await setup();
    try {
      const parent = await create(null, 'Parent', 'directory');
      const folder = await create(parent.id, 'Vacances', 'directory');
      const inner = await create(folder.id, 'Plage', 'directory');
      await create(inner.id, 'photo.jpg', 'file', 2);
      await create(folder.id, 'notes.txt', 'file', 1);
      const response = await toTrash(folder.id);
      assert.equal(response.status, 200);
      const { item } = (await response.json()) as { item: TrashItem };
      assert.equal(item.count, 4);
      assert.equal(item.size, 30);
      assert.equal(item.originalPath, '/Parent');
      assert.equal(item.purging, false);
      assert.ok(item.purgeAt && Date.parse(item.purgeAt) - Date.parse(item.deletedAt) === 30 * 86_400_000);

      const { files, trashCount } = await list();
      assert.deepEqual(files.map((file) => file.name), ['Parent']);
      assert.equal(trashCount, 1);
      assert.equal((await server.request(`${base}/files/${inner.id}`)).status, 404, 'invisible hors de la corbeille');
      // Le nom est libéré dans le dossier d'origine.
      const reused = await create(parent.id, 'Vacances', 'directory');

      const restore = await server.request(`${base}/trash/${folder.id}/restore`, { method: 'POST' });
      const result = (await restore.json()) as RestoreResult;
      assert.equal(result.renamedTo, 'Vacances (1)');
      assert.equal(result.movedToRoot, false);
      assert.equal(result.file.parentId, parent.id);
      const after = (await list()).files;
      assert.equal(after.length, 6);
      assert.ok(after.some((file) => file.id === reused.id));
      assert.equal((await trashList()).length, 0);
    } finally {
      await server.close();
    }
  });

  it('restaure à la racine quand le dossier d’origine a disparu', async () => {
    const { server, base, create, toTrash } = await setup();
    try {
      const folder = await create(null, 'Dossier', 'directory');
      const file = await create(folder.id, 'seul.txt', 'file', 1);
      await toTrash(file.id);
      await toTrash(folder.id);
      const result = (await (await server.request(`${base}/trash/${file.id}/restore`, { method: 'POST' })).json()) as RestoreResult;
      assert.equal(result.movedToRoot, true);
      assert.equal(result.file.parentId, null);
    } finally {
      await server.close();
    }
  });

  it('supprime définitivement : messages Discord puis métadonnées', async () => {
    const { server, base, discord, create, trashList, toTrash } = await setup();
    try {
      const folder = await create(null, 'À jeter', 'directory');
      await create(folder.id, 'a.bin', 'file', 3);
      await create(folder.id, 'b.bin', 'file', 12);
      await toTrash(folder.id);
      const response = await server.request(`${base}/trash/${folder.id}`, { method: 'DELETE' });
      assert.equal(response.status, 202);
      await server.purger.idle();
      assert.equal(discord.state.deleted.length, 15);
      assert.equal((await trashList()).length, 0);
      assert.equal(
        (server.db.prepare('SELECT count(*) AS n FROM files WHERE trash_root = ?').get(folder.id) as { n: number }).n,
        0,
      );
      assert.equal((await server.request(`${base}/trash/${folder.id}/restore`, { method: 'POST' })).status, 404);
    } finally {
      await server.close();
    }
  });

  it('garde sur Discord les messages encore cités par un autre fichier (import en double)', async () => {
    const { server, base, discord, create, toTrash } = await setup();
    try {
      const original = await create(null, 'photo.jpg', 'file', 3);
      const { file: detail } = (await (await server.request(`${base}/files/${original.id}`)).json()) as { file: { chunks: { messageId: string }[] } };
      const shared = detail.chunks.map((chunk) => chunk.messageId);
      // Deuxième import du même disque : une autre ligne qui cite les mêmes messages, plus un message à elle.
      const copy = await create(null, 'photo (2).jpg', 'file');
      const own = String((messages += 1n));
      const chunks = [...shared, own].map((messageId, index) => ({ messageId, size: 10, offset: index * 10, plainSize: 10 }));
      await server.request(`${base}/files/${copy.id}`, { method: 'PATCH', json: { chunks, size: 40, status: 'complete' } });

      await toTrash(copy.id);
      assert.equal((await server.request(`${base}/trash/${copy.id}`, { method: 'DELETE' })).status, 202);
      await server.purger.idle();
      assert.deepEqual(discord.state.deleted, [own], 'seul le message propre à la copie est supprimé');
      const kept = (await (await server.request(`${base}/files/${original.id}`)).json()) as { file: { chunks: { messageId: string }[] } };
      assert.deepEqual(
        kept.file.chunks.map((chunk) => chunk.messageId),
        shared,
      );

      // Plus personne ne les cite : la purge de l'original les supprime.
      await toTrash(original.id);
      await server.request(`${base}/trash/${original.id}`, { method: 'DELETE' });
      await server.purger.idle();
      assert.deepEqual(discord.state.deleted.toSorted(), [own, ...shared].toSorted());
    } finally {
      await server.close();
    }
  });

  it('vide la corbeille et purge ce qui a dépassé la durée de conservation', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const { server, base, discord, create, trashList, toTrash } = await setup({ now: () => clock });
    try {
      const old = await create(null, 'ancien.bin', 'file', 1);
      await toTrash(old.id);
      // Horodatage de mise à la corbeille vieilli de 31 jours.
      server.db.prepare("UPDATE files SET deleted_at = '2026-10-30T00:00:00.000Z' WHERE id = ?").run(old.id);
      const recent = await create(null, 'récent.bin', 'file', 1);
      await toTrash(recent.id);
      server.purger.schedule();
      await server.purger.idle();
      assert.deepEqual((await trashList()).map((item) => item.name), ['récent.bin']);
      clock += 1;
      const empty = await server.request(`${base}/trash`, { method: 'DELETE' });
      assert.equal(empty.status, 202);
      await server.purger.idle();
      assert.equal((await trashList()).length, 0);
      assert.equal(discord.state.deleted.length, 2);
    } finally {
      await server.close();
    }
  });

  it('reprend au redémarrage une purge interrompue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-corbeille-'));
    dirs.push(dir);
    const path = join(dir, 'disbox.db');
    const first = await setup({ path });
    const file = await first.create(null, 'gros.bin', 'file', 25);
    await first.toTrash(file.id);
    first.discord.state.down = true;
    await first.server.request(`${first.base}/trash/${file.id}`, { method: 'DELETE' });
    await first.server.purger.idle();
    assert.equal((await first.trashList())[0]?.purging, true, 'toujours en attente de purge');
    await first.server.close();

    const second = await setup({ path });
    try {
      second.server.purger.schedule();
      await second.server.purger.idle();
      assert.equal(second.discord.state.deleted.length, 25);
      assert.equal((await second.trashList()).length, 0);
    } finally {
      await second.server.close();
    }
  });

  it('supprime immédiatement quand la durée de conservation vaut 0', async () => {
    const { server, discord, create, trashList, toTrash } = await setup({ trashDays: 0 });
    try {
      const file = await create(null, 'immédiat.bin', 'file', 2);
      const { purging } = (await (await toTrash(file.id)).json()) as { purging: boolean };
      assert.equal(purging, true);
      await server.purger.idle();
      assert.equal(discord.state.deleted.length, 2);
      assert.equal((await trashList()).length, 0);
    } finally {
      await server.close();
    }
  });

  it('supprime à la reprise ce qui a été mis à la corbeille pendant la suspension, quand la durée vaut 0', async () => {
    const { server, discord, create, list, trashList, toTrash } = await setup({ trashDays: 0 });
    try {
      new SettingsRepo(server.db).set(PURGE_SUSPENDED_SETTING, '2026-12-01T00:00:00.000Z');
      assert.equal(((await list()) as { purgeSuspended?: boolean }).purgeSuspended, true, 'l’interface le sait avant de confirmer');
      const file = await create(null, 'pendant la suspension.bin', 'file', 2);
      const { purging } = (await (await toTrash(file.id)).json()) as { purging: boolean };
      assert.equal(purging, false);
      await server.purger.idle();
      assert.deepEqual((await trashList()).map((item) => [item.name, item.purging]), [['pendant la suspension.bin', false]]);
      assert.equal((await server.request('/api/purges/resume', { method: 'POST' })).status, 204);
      await server.purger.idle();
      assert.deepEqual(await trashList(), []);
      assert.equal(discord.state.deleted.length, 2);
      assert.equal(((await list()) as { purgeSuspended?: boolean }).purgeSuspended, false);
    } finally {
      await server.close();
    }
  });

  it('réserve la suppression directe à ce qui n’a rien sur Discord', async () => {
    const { server, base, create } = await setup();
    try {
      const empty = await create(null, 'envoi abandonné.bin', 'file', 0);
      assert.equal((await server.request(`${base}/files/${empty.id}`, { method: 'DELETE' })).status, 204);
      const full = await create(null, 'plein.bin', 'file', 1);
      assert.equal((await server.request(`${base}/files/${full.id}`, { method: 'DELETE' })).status, 409);
    } finally {
      await server.close();
    }
  });

  it('la migration met les suppressions interrompues de la v2 à la corbeille', () => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-corbeille-v2-'));
    dirs.push(dir);
    // Base v2 réelle : « à supprimer.tmp » avait le statut « deleting ».
    const fixture = loadFixture('v2-plain.sql');
    const path = join(dir, 'disbox.db');
    fixture.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
    fixture.close();
    const { db: v3 } = openDatabase(path, { keys: testKeys() });
    const row = v3.prepare("SELECT deleted_at, trash_root, parent_id, status FROM files WHERE status = 'deleting'").get() as Record<string, unknown>;
    assert.ok(row.deleted_at);
    assert.equal(row.parent_id, null);
    v3.close();
  });
});
