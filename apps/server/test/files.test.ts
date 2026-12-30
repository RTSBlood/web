import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FileDetail, FileEntry } from '@disbox/shared';
import { FilesRepo } from '../src/files-repo.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, createDrive, startServer, type TestServer } from './helpers.ts';

const M1 = '111111111111111111';
const M2 = '222222222222222222';

describe('API : disques et fichiers', () => {
  let server: TestServer;
  let driveId: string;
  const files = () => `/api/drives/${driveId}/files`;

  const create = async (body: Record<string, unknown>): Promise<Response> =>
    server.request(files(), { method: 'POST', json: body });
  const createOk = async (body: Record<string, unknown>): Promise<FileEntry> => {
    const response = await create(body);
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as { file: FileEntry }).file;
  };
  const errorCode = async (response: Response): Promise<string> =>
    ((await response.json()) as { error: { code: string } }).error.code;

  before(async () => {
    server = await startServer();
    await server.login();
    driveId = await createDrive(server);
  });
  after(() => server.close());

  it("identifie le disque par le SHA-256 de l'URL canonique", () => {
    assert.equal(driveId, createHash('sha256').update(WEBHOOK_URL).digest('hex'));
  });

  it('refuse une URL de webhook invalide', async () => {
    const response = await server.request('/api/drives', { method: 'POST', json: { webhookUrl: 'https://example.com' } });
    assert.equal(response.status, 400);
    assert.equal(await errorCode(response), 'VALIDATION');
  });

  it("ne divulgue l'URL du webhook que via la route dédiée", async () => {
    const list = await (await server.request('/api/drives')).text();
    assert.ok(!list.includes(WEBHOOK_TOKEN));
    const credentials = (await (await server.request(`/api/drives/${driveId}/credentials`)).json()) as { webhookUrl: string };
    assert.equal(credentials.webhookUrl, WEBHOOK_URL);
  });

  it('n’utilise un webhook que s’il est celui du disque', async () => {
    const isolated = await startServer();
    try {
      await isolated.login();
      const id = await createDrive(isolated);
      const credentials = (): Promise<Response> => isolated.request(`/api/drives/${id}/credentials`);
      assert.equal((await credentials()).status, 200);
      const other = `https://discord.com/api/webhooks/999999999999999999/${'Z'.repeat(68)}`;
      isolated.db.prepare('UPDATE drives SET webhook_url = ? WHERE id = ?').run(isolated.cipher.encrypt('drives', 'webhook_url', id, other), id);
      const refused = await credentials();
      assert.equal(refused.status, 409);
      assert.ok(!(await refused.text()).includes('Z'.repeat(68)));
    } finally {
      await isolated.close();
    }
  });

  it('crée des dossiers et des fichiers imbriqués', async () => {
    const folder = await createOk({ parentId: null, name: 'Photos', type: 'directory' });
    const file = await createOk({ parentId: folder.id, name: 'vacances.jpg', type: 'file', status: 'uploading' });
    assert.equal(file.parentId, folder.id);
    assert.equal(file.status, 'uploading');
    const list = ((await (await server.request(files())).json()) as { files: FileEntry[] }).files;
    assert.deepEqual(
      list.map((entry) => entry.name).toSorted(),
      ['Photos', 'vacances.jpg'],
    );
  });

  it('refuse les homonymes dans un même dossier', async () => {
    await createOk({ parentId: null, name: 'doublon.txt', type: 'file' });
    const response = await create({ parentId: null, name: 'doublon.txt', type: 'file' });
    assert.equal(response.status, 409);
    assert.equal(await errorCode(response), 'NAME_TAKEN');
  });

  it('refuse les noms invalides', async () => {
    for (const name of ['', 'a/b', '..']) {
      const response = await create({ parentId: null, name, type: 'file' });
      assert.equal(response.status, 400, name);
    }
  });

  it("refuse de déplacer un dossier dans son propre sous-dossier", async () => {
    const parent = await createOk({ parentId: null, name: 'A', type: 'directory' });
    const child = await createOk({ parentId: parent.id, name: 'B', type: 'directory' });
    const intoChild = await server.request(`${files()}/${parent.id}`, { method: 'PATCH', json: { parentId: child.id } });
    assert.equal(intoChild.status, 409);
    const intoSelf = await server.request(`${files()}/${parent.id}`, { method: 'PATCH', json: { parentId: parent.id } });
    assert.equal(intoSelf.status, 409);
    const toRoot = await server.request(`${files()}/${child.id}`, { method: 'PATCH', json: { parentId: null } });
    assert.equal(toRoot.status, 200);
  });

  it('refuse de mettre un élément dans un fichier', async () => {
    const file = await createOk({ parentId: null, name: 'notes.txt', type: 'file' });
    const response = await create({ parentId: file.id, name: 'x', type: 'file' });
    assert.equal(response.status, 400);
  });

  it('refuse de supprimer un dossier non vide', async () => {
    const folder = await createOk({ parentId: null, name: 'Plein', type: 'directory' });
    const file = await createOk({ parentId: folder.id, name: 'f', type: 'file' });
    const response = await server.request(`${files()}/${folder.id}`, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.equal(await errorCode(response), 'NOT_EMPTY');
    assert.equal((await server.request(`${files()}/${file.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await server.request(`${files()}/${folder.id}`, { method: 'DELETE' })).status, 204);
  });

  it('enregistre les morceaux et les relit', async () => {
    await server.request(`/api/drives/${driveId}`, { method: 'PATCH', json: { encryptContent: false } });
    const file = await createOk({ parentId: null, name: 'gros.bin', type: 'file', status: 'uploading' });
    await server.request(`/api/drives/${driveId}`, { method: 'PATCH', json: { encryptContent: true } });
    const chunks = [{ messageId: M1, size: 10, sha256: 'a'.repeat(64) }];
    const response = await server.request(`${files()}/${file.id}`, {
      method: 'PATCH',
      json: { chunks, size: 10, status: 'complete' },
    });
    assert.equal(response.status, 200);
    const detail = ((await (await server.request(`${files()}/${file.id}`)).json()) as { file: FileDetail }).file;
    // Un client v2 envoie des morceaux sans position : le serveur les déduit de l'ordre.
    assert.deepEqual(detail.chunks, [{ ...chunks[0], offset: 0, plainSize: 10, plainSha256: 'a'.repeat(64) }]);
    assert.equal(detail.encryption, null);
    assert.equal(detail.status, 'complete');
    assert.equal(detail.size, 10);
  });

  it('chiffre le contenu des nouveaux fichiers et en sert la clé', async () => {
    const file = await createOk({ parentId: null, name: 'secret.bin', type: 'file', status: 'uploading' });
    const keyResponse = await server.request(`${files()}/${file.id}/key`);
    assert.equal(keyResponse.status, 200);
    assert.equal(keyResponse.headers.get('cache-control'), 'no-store');
    const { key } = (await keyResponse.json()) as { key: string };
    assert.equal(Buffer.from(key, 'base64url').length, 32);
    const stored = server.db.prepare('SELECT file_key FROM files WHERE id = ?').get(file.id) as { file_key: string };
    assert.match(stored.file_key, /^dbx3\.k1\./);
    assert.ok(!stored.file_key.includes(key));
    const patch = (json: unknown): Promise<Response> => server.request(`${files()}/${file.id}`, { method: 'PATCH', json });
    assert.equal((await patch({ size: 5, chunks: [{ messageId: M1, size: 38 }] })).status, 400, 'positions exigées');
    const chunk = { messageId: M1, size: 38, sha256: 'a'.repeat(64), offset: 0, plainSize: 5, plainSha256: 'b'.repeat(64) };
    assert.equal((await patch({ size: 5, chunks: [chunk], status: 'complete' })).status, 200);
    const detail = ((await (await server.request(`${files()}/${file.id}`)).json()) as { file: FileDetail }).file;
    assert.equal(detail.encryption, 'DBX1-A256GCM');
    assert.deepEqual(detail.chunks, [chunk]);
    // Un dossier n'a pas de clé ; un disque qui ne chiffre plus crée des fichiers en clair.
    const folder = await createOk({ parentId: null, name: 'dossier-clé', type: 'directory' });
    assert.deepEqual(await (await server.request(`${files()}/${folder.id}/key`)).json(), { key: null });
  });

  it('refuse une liste de morceaux incohérente', async () => {
    const file = await createOk({ parentId: null, name: 'trous.bin', type: 'file', status: 'uploading' });
    const patch = (json: unknown): Promise<Response> => server.request(`${files()}/${file.id}`, { method: 'PATCH', json });
    const at = (messageId: string, offset: number, plainSize: number): Record<string, unknown> => ({
      messageId,
      size: plainSize,
      offset,
      plainSize,
    });
    // Envoi parallèle : un trou est permis tant que le fichier n'est pas complet.
    assert.equal((await patch({ size: 20, chunks: [at(M2, 10, 10)] })).status, 200);
    const incomplete = await patch({ status: 'complete' });
    assert.equal(incomplete.status, 400);
    assert.match(((await incomplete.json()) as { error: { message: string } }).error.message, /manque/);
    assert.equal((await patch({ chunks: [at(M1, 0, 11), at(M2, 10, 10)] })).status, 400, 'chevauchement');
    assert.equal((await patch({ chunks: [at(M1, 15, 10)] })).status, 400, 'hors des bornes');
    assert.equal((await patch({ chunks: [at(M1, 0, 10), at(M2, 10, 10)], status: 'complete' })).status, 200);
  });

  it('enregistre la liste de morceaux d’un fichier de plus de 32 Gio', async () => {
    const file = await createOk({ parentId: null, name: 'image-disque.iso', type: 'file', status: 'uploading' });
    // Au-delà d'environ 4 100 morceaux, la liste dépassait l'ancienne limite de 512 Kio du corps JSON.
    const chunkSize = 8 * 1024 * 1024;
    const chunks = Array.from({ length: 10_000 }, (_, index) => ({
      messageId: String(1_300_000_000_000_000_000n + BigInt(index)),
      size: chunkSize + 33,
      sha256: 'b'.repeat(64),
      offset: index * chunkSize,
      plainSize: chunkSize,
      plainSha256: 'c'.repeat(64),
    }));
    const response = await server.request(`${files()}/${file.id}`, {
      method: 'PATCH',
      json: { chunks, size: chunks.length * chunkSize },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const detail = ((await (await server.request(`${files()}/${file.id}`)).json()) as { file: FileDetail }).file;
    assert.equal(detail.chunks.length, chunks.length);
  });

  it('refuse des morceaux mal formés', async () => {
    const file = await createOk({ parentId: null, name: 'mauvais.bin', type: 'file' });
    for (const chunks of [[{ messageId: 'abc' }], [{ messageId: M1, size: -1 }], 'pas un tableau']) {
      const response = await server.request(`${files()}/${file.id}`, { method: 'PATCH', json: { chunks } });
      assert.equal(response.status, 400);
    }
  });

  it("rapatrie les données indexées sous l'ancien domaine discordapp.com", async () => {
    const isolated = await startServer();
    try {
      await isolated.login();
      const legacyId = createHash('sha256')
        .update(`https://discordapp.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`)
        .digest('hex');
      new FilesRepo(isolated.db, isolated.cipher).insert(legacyId, { parentId: null, name: 'ancien.txt', type: 'file' });
      const id = await createDrive(isolated);
      const list = ((await (await isolated.request(`/api/drives/${id}/files`)).json()) as { files: FileEntry[] }).files;
      assert.deepEqual(
        list.map((entry) => entry.name),
        ['ancien.txt'],
      );
    } finally {
      await isolated.close();
    }
  });
});
