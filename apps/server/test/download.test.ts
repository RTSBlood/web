import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FileEntry } from '@disbox/shared';
import { contentDisposition } from '../src/download.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, createDrive, startServer, type TestServer } from './helpers.ts';

const MESSAGES = ['111111111111111111', '222222222222222222', '333333333333333333'];
const DATA = [randomBytes(10), randomBytes(10), randomBytes(5)];
const FULL = Buffer.concat(DATA);
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface FakeState {
  /** Messages dont le prochain flux CDN sera coupé après 3 octets. */
  readonly cutOnce: Set<string>;
  ignoreRange: boolean;
}

function fakeDiscord(state: FakeState): typeof fetch {
  const apiPrefix = `/api/v10/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}/messages/`;
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'discord.com' && url.pathname.startsWith(apiPrefix)) {
      const id = url.pathname.slice(apiPrefix.length);
      const bytes = DATA[MESSAGES.indexOf(id)];
      if (!bytes) {
        return Promise.resolve(Response.json({ message: 'Unknown Message', code: 10008 }, { status: 404 }));
      }
      return Promise.resolve(
        Response.json({
          id,
          attachments: [
            { id: '1', filename: 'x', size: bytes.length, url: `https://cdn.discordapp.com/attachments/1/2/${id}?ex=1&is=2&hm=3` },
          ],
        }),
      );
    }
    if (url.hostname === 'cdn.discordapp.com') {
      const id = url.pathname.split('/').at(-1) ?? '';
      const bytes = DATA[MESSAGES.indexOf(id)] ?? Buffer.alloc(0);
      if (state.cutOnce.delete(id)) {
        let step = 0;
        const broken = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step++ === 0) {
              controller.enqueue(bytes.subarray(0, 3));
            } else {
              controller.error(new Error('coupure réseau simulée'));
            }
          },
        });
        return Promise.resolve(new Response(broken, { status: 200 }));
      }
      const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '');
      if (range && !state.ignoreRange) {
        return Promise.resolve(new Response(bytes.subarray(Number(range[1]), Number(range[2]) + 1), { status: 206 }));
      }
      return Promise.resolve(new Response(bytes, { status: 200 }));
    }
    return Promise.reject(new Error(`URL inattendue : ${url.href}`));
  };
}

describe('API : téléchargement en flux', () => {
  const state: FakeState = { cutOnce: new Set(), ignoreRange: false };
  let server: TestServer;
  let base: string;

  const addFile = async (name: string, hashes: string[] = DATA.map(sha256), status = 'complete'): Promise<number> => {
    const created = await server.request(`${base}/files`, {
      method: 'POST',
      json: { parentId: null, name, type: 'file', status: 'uploading' },
    });
    const { file } = (await created.json()) as { file: FileEntry };
    const chunks = MESSAGES.map((messageId, index) => ({ messageId, size: DATA[index]?.length, sha256: hashes[index] }));
    const updated = await server.request(`${base}/files/${file.id}`, {
      method: 'PATCH',
      json: { chunks, size: FULL.length, status },
    });
    assert.equal(updated.status, 200);
    return file.id;
  };

  const download = (id: number, headers: Record<string, string> = {}): Promise<Response> =>
    server.request(`${base}/files/${id}/download`, { headers });

  before(async () => {
    server = await startServer({ fetch: fakeDiscord(state) });
    await server.login();
    base = `/api/drives/${await createDrive(server)}`;
    // Fichiers en clair sur Discord : le chiffrement du contenu est testé à part.
    await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
  });
  after(() => server.close());

  it('reconstitue le fichier complet', async () => {
    const id = await addFile('Été à Paris.mp4');
    const response = await download(id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(FULL.length));
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-disposition'), contentDisposition('Été à Paris.mp4'));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL);
  });

  it('sert une plage à cheval sur deux morceaux', async () => {
    const id = await addFile('plage.bin');
    const response = await download(id, { range: 'bytes=5-14' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes 5-14/${FULL.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL.subarray(5, 15));
  });

  it("reprend un morceau coupé à l'octet près", async () => {
    const id = await addFile('coupure.bin');
    state.cutOnce.add(MESSAGES[1] ?? '');
    const response = await download(id);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL);
    assert.equal(state.cutOnce.size, 0);
  });

  it('gère un CDN qui ignore les plages', async () => {
    const id = await addFile('sans-plage.bin');
    state.ignoreRange = true;
    try {
      const response = await download(id, { range: 'bytes=12-20' });
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL.subarray(12, 21));
    } finally {
      state.ignoreRange = false;
    }
  });

  it("coupe la connexion si l'empreinte ne correspond pas", async () => {
    const id = await addFile('altéré.bin', [sha256(DATA[0] ?? Buffer.alloc(0)), 'f'.repeat(64), sha256(DATA[2] ?? Buffer.alloc(0))]);
    const response = await download(id);
    await assert.rejects(response.arrayBuffer());
  });

  it('refuse une plage hors limites', async () => {
    const id = await addFile('hors-limites.bin');
    const response = await download(id, { range: `bytes=${FULL.length}-` });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${FULL.length}`);
  });

  it('refuse un fichier dont l’envoi est incomplet', async () => {
    const id = await addFile('incomplet.bin', undefined, 'uploading');
    const response = await download(id);
    assert.equal(response.status, 409);
  });
});

describe('contentDisposition', () => {
  it('fournit un repli ASCII et le nom exact encodé en UTF-8', () => {
    assert.equal(
      contentDisposition('Été "test" (1).txt'),
      `attachment; filename="_t_ _test_ (1).txt"; filename*=UTF-8''%C3%89t%C3%A9%20%22test%22%20%281%29.txt`,
    );
  });
});
