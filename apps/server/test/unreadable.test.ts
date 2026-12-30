import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BackupOverview, DriveSummary, FileEntry, IntegrityReport, TrashItem } from '@disbox/shared';
import { WEBHOOK_URL, createDrive, startServer, type TestServer } from './helpers.ts';

const OTHER_WEBHOOK = `https://discord.com/api/webhooks/987654321098765432/${'U'.repeat(68)}`;

/** Abîme une valeur chiffrée sans changer sa forme. */
function damage(server: TestServer, table: 'drives' | 'files', column: string, id: string | number): void {
  const row = server.db.prepare(`SELECT ${column} AS value FROM ${table} WHERE id = ?`).get(id) as { value: string };
  const [prefix, key, body = ''] = row.value.split('.');
  const bytes = Buffer.from(body, 'base64url');
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
  server.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(`${prefix}.${key}.${bytes.toString('base64url')}`, id);
}

async function json<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const settled = await response;
  assert.equal(settled.status, status, await settled.clone().text());
  return (await settled.json()) as T;
}

describe('donnée illisible', () => {
  async function setup() {
    const server = await startServer({ fetch: () => Promise.reject(new Error('réseau inattendu')) });
    await server.login();
    const driveId = await createDrive(server);
    const base = `/api/drives/${driveId}`;
    const create = async (parentId: number | null, name: string, type: FileEntry['type']): Promise<FileEntry> =>
      (await json<{ file: FileEntry }>(server.request(`${base}/files`, { method: 'POST', json: { parentId, name, type } }), 201)).file;
    const list = async (): Promise<FileEntry[]> => (await json<{ files: FileEntry[] }>(server.request(`${base}/files`))).files;
    const trash = async (): Promise<TrashItem[]> => (await json<{ items: TrashItem[] }>(server.request(`${base}/trash`))).items;
    return { server, driveId, base, create, list, trash };
  }

  it('un fichier illisible reste affiché, signalé et supprimable, et le reste du disque fonctionne', async () => {
    const { server, base, create, list, trash } = await setup();
    try {
      const folder = await create(null, 'Photos', 'directory');
      const broken = await create(folder.id, 'abîmé.jpg', 'file');
      const healthy = await create(folder.id, 'intact.jpg', 'file');
      damage(server, 'files', 'name', broken.id);

      const files = await list();
      assert.equal(files.length, 3);
      const listed = files.find((file) => file.id === broken.id);
      assert.equal(listed?.unreadable, true);
      assert.match(listed?.name ?? '', /illisible/i);
      assert.equal(listed?.parentId, folder.id);
      assert.equal(files.find((file) => file.id === healthy.id)?.name, 'intact.jpg');
      assert.equal(files.find((file) => file.id === healthy.id)?.unreadable, undefined);

      assert.equal((await server.request(`${base}/files/${broken.id}/download`)).status, 409);
      assert.equal((await server.request(`${base}/files/${broken.id}/preview`)).status, 409);
      assert.equal((await server.request(`${base}/files/${healthy.id}/download`)).status, 200);
      assert.equal((await create(folder.id, 'nouveau.jpg', 'file')).name, 'nouveau.jpg');

      const moved = await json<{ item: TrashItem }>(server.request(`${base}/files/${broken.id}/trash`, { method: 'POST' }));
      assert.equal(moved.item.unreadable, true);
      assert.equal((await trash()).length, 1);
      assert.equal((await server.request(`${base}/trash/${broken.id}`, { method: 'DELETE' })).status, 202);
      await server.purger.idle();
      assert.deepEqual(await trash(), []);
      assert.equal((await list()).length, 3);
    } finally {
      await server.close();
    }
  });

  it('une archive contient tout ce qui est lisible, et dit ce qui manque', async () => {
    const { server, base, create } = await setup();
    const archive = async (id: number): Promise<{ omitted: string[]; zip: string }> => {
      const { url, omitted } = await json<{ url: string; omitted: string[] }>(server.request(`${base}/archives`, { method: 'POST', json: { ids: [id] } }), 201);
      const response = await server.request(url);
      assert.equal(response.status, 200);
      return { omitted, zip: Buffer.from(await response.arrayBuffer()).toString('latin1') };
    };
    try {
      const folder = await create(null, 'Photos', 'directory');
      await create(folder.id, 'intact.jpg', 'file');
      assert.deepEqual((await archive(folder.id)).omitted, []);
      const [name, content, key] = [await create(folder.id, 'nom.jpg', 'file'), await create(folder.id, 'morceaux.jpg', 'file'), await create(folder.id, 'cle.jpg', 'file')];
      damage(server, 'files', 'name', name.id);
      server.db.prepare('UPDATE files SET content = ? WHERE id = ?').run(server.cipher.encrypt('files', 'content', content.id, 'pas une liste'), content.id);
      damage(server, 'files', 'file_key', key.id);
      const { omitted, zip } = await archive(folder.id);
      assert.equal(omitted.length, 3);
      assert.ok(omitted.includes('morceaux.jpg') && omitted.includes('cle.jpg') && omitted.some((label) => /illisible/i.test(label)));
      assert.ok(zip.includes('Photos/intact.jpg'));
      assert.ok(!zip.includes('morceaux.jpg') && !zip.includes('cle.jpg') && !/illisible/i.test(zip));
    } finally {
      await server.close();
    }
  });

  it('le contenu d’un dossier illisible reste accessible', async () => {
    const { server, create, list } = await setup();
    try {
      const folder = await create(null, 'Dossier abîmé', 'directory');
      const inside = await create(folder.id, 'dedans.txt', 'file');
      damage(server, 'files', 'name', folder.id);
      const files = await list();
      assert.equal(files.find((file) => file.id === folder.id)?.unreadable, true);
      assert.equal(files.find((file) => file.id === folder.id)?.type, 'directory');
      assert.deepEqual([files.find((file) => file.id === inside.id)?.name, files.find((file) => file.id === inside.id)?.parentId], ['dedans.txt', folder.id]);
    } finally {
      await server.close();
    }
  });

  it('un élément illisible de la corbeille n’empêche ni de la lire ni de restaurer le reste', async () => {
    const { server, base, create, trash } = await setup();
    try {
      const [broken, healthy] = [await create(null, 'abîmé.txt', 'file'), await create(null, 'intact.txt', 'file')];
      for (const { id } of [broken, healthy]) {
        await server.request(`${base}/files/${id}/trash`, { method: 'POST' });
      }
      damage(server, 'files', 'name', broken.id);
      const items = await trash();
      assert.deepEqual(
        items.map((item) => [item.id, item.unreadable === true]).sort(),
        [
          [broken.id, true],
          [healthy.id, false],
        ].sort(),
      );
      const refused = await json<{ error: { message: string } }>(server.request(`${base}/trash/${broken.id}/restore`, { method: 'POST' }), 409);
      assert.match(refused.error.message, /illisible/);
      assert.equal((await server.request(`${base}/trash/${healthy.id}/restore`, { method: 'POST' })).status, 200);
    } finally {
      await server.close();
    }
  });

  it('un disque illisible n’empêche pas d’utiliser les autres, et se retire', async () => {
    const { server, driveId, base } = await setup();
    try {
      const other = (await json<{ drive: DriveSummary }>(server.request('/api/drives', { method: 'POST', json: { webhookUrl: OTHER_WEBHOOK, name: 'Second' } }), 201)).drive;
      damage(server, 'drives', 'webhook_url', driveId);
      const { drives } = await json<{ drives: DriveSummary[] }>(server.request('/api/drives'));
      assert.deepEqual(
        drives.map((drive) => [drive.id, drive.unreadable === true]).sort(),
        [
          [driveId, true],
          [other.id, false],
        ].sort(),
      );
      assert.match(drives.find((drive) => drive.id === driveId)?.name ?? '', /illisible/i);
      assert.equal((await server.request(`${base}/files`)).status, 409);
      assert.equal((await server.request(`/api/drives/${other.id}/files`)).status, 200);
      assert.equal((await json<BackupOverview>(server.request('/api/backups'))).drives.length, 2);

      assert.equal((await server.request(base, { method: 'DELETE' })).status, 204);
      // Ses métadonnées restent : le même webhook le retrouve.
      const again = await json<{ drive: DriveSummary }>(server.request('/api/drives', { method: 'POST', json: { webhookUrl: WEBHOOK_URL, name: 'Retrouvé' } }), 201);
      assert.equal(again.drive.id, driveId);
      assert.equal(again.drive.unreadable, undefined);
    } finally {
      await server.close();
    }
  });

  it('la vérification d’intégrité signale une liste de morceaux illisible', async () => {
    const { server, driveId, base, create } = await setup();
    try {
      const file = await create(null, 'liste abîmée.bin', 'file');
      server.db.prepare("UPDATE files SET content = 'dbx3.k1.AAAA' WHERE id = ?").run(file.id);
      await json(server.request(`${base}/integrity`, { method: 'POST', json: {} }), 202);
      await server.integrity.idle(driveId);
      const { report } = await json<{ report: IntegrityReport }>(server.request(`${base}/integrity`));
      assert.deepEqual(report.problems.map((problem) => [problem.name, problem.reason]), [['liste abîmée.bin', 'unreadable-list']]);
    } finally {
      await server.close();
    }
  });
});
