import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { decodeBase64Url, encryptChunk, importFileKey, previewTypeOf, type FileEntry } from '@disbox/shared';
import { FakeDiscord } from './fake-discord.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, createDrive, startServer, type TestServer } from './helpers.ts';

describe('aperçu', () => {
  const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
  let server: TestServer;
  let base: string;

  /** Fichier d'un seul morceau, chiffré si le disque le demande. */
  const add = async (name: string, content: string): Promise<number> => {
    const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name, type: 'file', status: 'uploading' } });
    const { file } = (await created.json()) as { file: FileEntry };
    const plain = new TextEncoder().encode(content);
    const { key } = (await (await server.request(`${base}/files/${file.id}/key`)).json()) as { key: string | null };
    const body = key ? await encryptChunk(await importFileKey(decodeBase64Url(key)), file.id, 0, plain) : plain;
    const { id, sha256 } = discord.attach(body);
    await server.request(`${base}/files/${file.id}`, {
      method: 'PATCH',
      json: { chunks: [{ messageId: id, size: body.length, sha256, offset: 0, plainSize: plain.length }], size: plain.length, status: 'complete' },
    });
    return file.id;
  };
  const preview = (id: number, headers: Record<string, string> = {}) => server.request(`${base}/files/${id}/preview`, { headers });

  before(async () => {
    server = await startServer({ fetch: discord.fetch });
    await server.login();
    base = `/api/drives/${await createDrive(server)}`;
  });
  after(() => server.close());

  it('classe les extensions en liste blanche', () => {
    assert.equal(previewTypeOf('photo.JPG')?.contentType, 'image/jpeg');
    assert.equal(previewTypeOf('page.html')?.contentType, 'text/plain; charset=utf-8');
    assert.equal(previewTypeOf('dessin.svg')?.kind, 'svg');
    assert.equal(previewTypeOf('programme.exe'), null);
    assert.equal(previewTypeOf('sans-extension'), null);
  });

  it('sert le HTML comme du texte, en ligne, dans un bac à sable', async () => {
    const id = await add('page.html', '<script>alert(1)</script>');
    const response = await preview(id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(response.headers.get('content-disposition') ?? '', /^inline; filename="page.html"/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /sandbox/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(await response.text(), '<script>alert(1)</script>', 'contenu déchiffré');
  });

  it('autorise seulement le PDF dans un cadre de l’application', async () => {
    const id = await add('rapport.pdf', '%PDF-1.4 factice');
    const response = await preview(id);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.match(response.headers.get('content-security-policy') ?? '', /sandbox; frame-ancestors 'self'/);
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    await response.body?.cancel();
  });

  it('prend en charge Range (lecture vidéo, début d’un texte)', async () => {
    const id = await add('long.txt', 'abcdefghijklmnopqrstuvwxyz');
    const response = await preview(id, { range: 'bytes=0-9' });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), 'abcdefghij');
  });

  it('refuse les types sans aperçu', async () => {
    const id = await add('installeur.exe', 'MZ');
    const response = await preview(id);
    assert.equal(response.status, 415);
    assert.match(((await response.json()) as { error: { message: string } }).error.message, /Pas d’aperçu/);
  });

  it('autorise media-src et frame-src de même origine dans la CSP de l’application', async () => {
    const csp = (await server.request('/api/health')).headers.get('content-security-policy') ?? '';
    assert.match(csp, /media-src 'self'/);
    assert.match(csp, /frame-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
  });
});
