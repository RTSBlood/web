import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  DiscordWebhookClient,
  decodeBase64Url,
  encryptChunk,
  importFileKey,
  parseWebhookUrl,
  type ByteRange,
  type FileDetail,
  type FileEntry,
} from '@disbox/shared';
import { contentDisposition, fileReader } from '../src/download.ts';
import { silentLogger } from '../src/logger.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, createDrive, startServer, type TestServer } from './helpers.ts';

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

  const register = async (name: string, chunks: object[], size: number, status = 'complete'): Promise<number> => {
    const created = await server.request(`${base}/files`, {
      method: 'POST',
      json: { parentId: null, name, type: 'file', status: 'uploading' },
    });
    const { file } = (await created.json()) as { file: FileEntry };
    const updated = await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size, status } });
    assert.equal(updated.status, 200, await updated.clone().text());
    return file.id;
  };

  const addFile = (name: string, hashes: string[] = DATA.map(sha256), status = 'complete'): Promise<number> =>
    register(
      name,
      MESSAGES.map((messageId, index) => ({ messageId, size: DATA[index]?.length, sha256: hashes[index] })),
      FULL.length,
      status,
    );

  const download = (id: number, headers: Record<string, string> = {}): Promise<Response> =>
    server.request(`${base}/files/${id}/download`, { headers });

  /** Octets que le lecteur remet à son destinataire, et l'erreur qui l'arrête (`null` s'il va au bout). */
  const deliver = async (id: number, range: ByteRange | null): Promise<{ delivered: Buffer; error: unknown }> => {
    const { file } = (await (await server.request(`${base}/files/${id}`)).json()) as { file: FileDetail };
    const webhook = parseWebhookUrl(WEBHOOK_URL);
    assert.ok(webhook);
    const discord = fakeDiscord(state);
    const deps = { client: new DiscordWebhookClient(webhook, { fetch: discord }), fetch: discord, logger: silentLogger };
    const delivered: Uint8Array[] = [];
    const error = await fileReader(file, range, deps, new AbortController().signal)
      .pipe((bytes) => {
        delivered.push(Uint8Array.from(bytes));
        return Promise.resolve();
      })
      .then(
        () => null,
        (reason: unknown) => reason,
      );
    return { delivered: Buffer.concat(delivered), error };
  };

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

  it('ne livre aucun octet d’un morceau dont l’empreinte diffère, même le dernier, même par plage', async () => {
    const id = await addFile('fin-différente.bin', [sha256(DATA[0] ?? Buffer.alloc(0)), sha256(DATA[1] ?? Buffer.alloc(0)), 'f'.repeat(64)]);
    const cases: { range: ByteRange | null; intact: Buffer }[] = [
      { range: null, intact: FULL.subarray(0, 20) },
      { range: { start: 15, end: 22 }, intact: FULL.subarray(15, 20) },
      { range: { start: 21, end: 23 }, intact: Buffer.alloc(0) },
    ];
    for (const { range, intact } of cases) {
      const { delivered, error } = await deliver(id, range);
      assert.match(String(error), /Empreinte SHA-256 invalide pour le morceau 3/);
      assert.deepEqual(delivered, intact, 'morceaux intacts seulement');
      const response = await download(id, range ? { range: `bytes=${range.start}-${range.end}` } : {});
      await assert.rejects(response.arrayBuffer(), 'la réponse échoue');
    }
    // Une plage qui n'y touche pas reste disponible.
    assert.deepEqual(Buffer.from(await (await download(id, { range: 'bytes=2-12' })).arrayBuffer()), FULL.subarray(2, 13));
  });

  it('livre en entier un ancien fichier de taille inconnue, sans annoncer de taille', async () => {
    for (const declared of [0, 7, 1_000]) {
      const id = await register(`ancien-${declared}.bin`, MESSAGES.map((messageId) => ({ messageId })), declared);
      const response = await download(id, { range: 'bytes=0-3' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-length'), null);
      assert.equal(response.headers.get('accept-ranges'), 'none');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL, `taille enregistrée : ${declared}`);
      const head = await server.request(`${base}/files/${id}/download`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), null);
    }
  });

  it('signale par une coupure un ancien fichier dont un morceau a disparu', async () => {
    const missing = '444444444444444444';
    for (const declared of [0, 10, 20]) {
      const id = await register(`ancien-incomplet-${declared}.bin`, [{ messageId: MESSAGES[0] }, { messageId: missing }], declared);
      await assert.rejects((await download(id)).arrayBuffer(), `taille enregistrée : ${declared}`);
    }
  });

  it('refuse une plage hors limites', async () => {
    const id = await addFile('hors-limites.bin');
    const response = await download(id, { range: `bytes=${FULL.length}-` });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${FULL.length}`);
  });

  it('sert encore un fichier dont le nom, enregistré par une version précédente, ne serait plus accepté', async () => {
    const id = await addFile('nom.bin');
    const name = 'ancien\u202enom.bin';
    server.db.prepare('UPDATE files SET name = ?, name_hmac = ? WHERE id = ?').run(server.cipher.encrypt('files', 'name', id, name), server.cipher.nameHmac(name), id);
    const list = (await (await server.request(`${base}/files`)).json()) as { files: FileEntry[] };
    assert.equal(list.files.find((file) => file.id === id)?.name, name);
    const response = await download(id);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FULL);
    assert.equal(response.headers.get('content-disposition'), contentDisposition('ancien_nom.bin'));
    const rename = (value: string): Promise<Response> => server.request(`${base}/files/${id}`, { method: 'PATCH', json: { name: value } });
    assert.equal((await rename(name)).status, 400);
    assert.equal((await rename('ancien_nom.bin')).status, 200);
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

  it('remplace les marques d’écriture bidirectionnelle', () => {
    assert.equal(contentDisposition('a\u202eb.txt'), `attachment; filename="a_b.txt"; filename*=UTF-8''a_b.txt`);
  });
});

describe('API : téléchargement d’un fichier chiffré', () => {
  const stored = new Map<string, Buffer>();
  let server: TestServer;
  let base: string;

  const discord: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'discord.com') {
      const id = url.pathname.split('/').at(-1) ?? '';
      const bytes = stored.get(id);
      return Promise.resolve(
        bytes
          ? Response.json({ id, attachments: [{ id: '1', filename: 'x.bin', size: bytes.length, url: `https://cdn.discordapp.com/a/${id}` }] })
          : Response.json({ code: 10008 }, { status: 404 }),
      );
    }
    const bytes = stored.get(url.pathname.split('/').at(-1) ?? '') ?? Buffer.alloc(0);
    const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '');
    return Promise.resolve(
      range ? new Response(bytes.subarray(Number(range[1]), Number(range[2]) + 1), { status: 206 }) : new Response(bytes),
    );
  };

  /** Envoie un fichier chiffré comme le ferait l'interface : morceaux de 7 octets en clair. */
  const upload = async (name: string, plain: Buffer): Promise<{ id: number; chunks: { messageId: string }[] }> => {
    const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name, type: 'file', status: 'uploading' } });
    const { file } = (await created.json()) as { file: FileEntry };
    const { key } = (await (await server.request(`${base}/files/${file.id}/key`)).json()) as { key: string };
    const cryptoKey = await importFileKey(decodeBase64Url(key));
    const chunks = [];
    for (let offset = 0, index = 0; offset < plain.length; offset += 7, index += 1) {
      const part = plain.subarray(offset, offset + 7);
      const sealed = Buffer.from(await encryptChunk(cryptoKey, file.id, offset, new Uint8Array(part)));
      const messageId = String(1_400_000_000_000_000_000n + BigInt(file.id * 100 + index));
      stored.set(messageId, sealed);
      chunks.push({ messageId, size: sealed.length, sha256: sha256(sealed), offset, plainSize: part.length, plainSha256: sha256(part) });
    }
    const updated = await server.request(`${base}/files/${file.id}`, {
      method: 'PATCH',
      json: { chunks, size: plain.length, status: 'complete' },
    });
    assert.equal(updated.status, 200);
    return { id: file.id, chunks };
  };

  before(async () => {
    server = await startServer({ fetch: discord });
    await server.login();
    base = `/api/drives/${await createDrive(server)}`;
  });
  after(() => server.close());

  const PLAIN = Buffer.from('Contenu secret de vingt-cinq octets !!', 'utf8');

  it('déchiffre le fichier complet', async () => {
    const { id } = await upload('secret.txt', PLAIN);
    const response = await server.request(`${base}/files/${id}/download`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(PLAIN.length));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PLAIN);
  });

  it('sert une plage en clair à cheval sur plusieurs morceaux', async () => {
    const { id } = await upload('plage-secrète.txt', PLAIN);
    const response = await server.request(`${base}/files/${id}/download`, { headers: { range: 'bytes=5-17' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes 5-17/${PLAIN.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PLAIN.subarray(5, 18));
  });

  it('coupe la connexion sur un morceau altéré, avant d’en livrer le moindre octet', async () => {
    const { id, chunks } = await upload('altéré-secret.txt', PLAIN);
    const target = chunks[1]?.messageId ?? '';
    const tampered = Buffer.from(stored.get(target) ?? Buffer.alloc(0));
    tampered[20] = (tampered[20] ?? 0) ^ 1;
    stored.set(target, tampered);
    const response = await server.request(`${base}/files/${id}/download`);
    const received: number[] = [];
    await assert.rejects(async () => {
      for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
        received.push(...piece);
      }
    });
    assert.ok(received.length <= 7, 'seul le premier morceau a été livré');
  });

  it('refuse deux morceaux permutés sur Discord', async () => {
    const { id, chunks } = await upload('permuté.txt', PLAIN);
    const [first, second] = [chunks[0]?.messageId ?? '', chunks[1]?.messageId ?? ''];
    const a = stored.get(first);
    const b = stored.get(second);
    if (a && b) {
      stored.set(first, b);
      stored.set(second, a);
    }
    const response = await server.request(`${base}/files/${id}/download`);
    await assert.rejects(response.arrayBuffer());
  });
});
