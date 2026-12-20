import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { decodeBase64Url, encryptChunk, importFileKey, type FileEntry } from '@disbox/shared';
import { ZipWriter, archiveSize, writeArchive, type ArchiveItem } from '../src/zip.ts';
import { createDrive, startServer, type TestServer } from './helpers.ts';

interface ZipEntry {
  readonly name: string;
  readonly crc: number;
  readonly size: number;
  readonly offset: number;
  readonly flags: number;
  readonly data: Buffer;
}

/** Lecteur minimal : fin d'archive (ZIP64 compris), répertoire central, puis données de chaque entrée. */
function readZip(zip: Buffer, base = 0): { entries: ZipEntry[]; zip64: boolean } {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'fin d’archive');
  let count = zip.readUInt16LE(eocd + 10);
  let centralSize = zip.readUInt32LE(eocd + 12);
  let centralStart = zip.readUInt32LE(eocd + 16);
  const zip64 = centralStart === 0xffffffff || count === 0xffff;
  if (zip64) {
    const locator = eocd - 20;
    assert.equal(zip.readUInt32LE(locator), 0x07064b50, 'localisateur ZIP64');
    const end64 = Number(zip.readBigUInt64LE(locator + 8)) - base;
    assert.equal(zip.readUInt32LE(end64), 0x06064b50, 'fin ZIP64');
    count = Number(zip.readBigUInt64LE(end64 + 32));
    centralSize = Number(zip.readBigUInt64LE(end64 + 40));
    centralStart = Number(zip.readBigUInt64LE(end64 + 48));
  }
  const entries: ZipEntry[] = [];
  let position = centralStart - base;
  for (let index = 0; index < count; index += 1) {
    assert.equal(zip.readUInt32LE(position), 0x02014b50, 'en-tête central');
    const flags = zip.readUInt16LE(position + 8);
    const crc = zip.readUInt32LE(position + 16);
    let size = zip.readUInt32LE(position + 24);
    const nameLength = zip.readUInt16LE(position + 28);
    const extraLength = zip.readUInt16LE(position + 30);
    const commentLength = zip.readUInt16LE(position + 32);
    let offset = zip.readUInt32LE(position + 42);
    const name = zip.subarray(position + 46, position + 46 + nameLength).toString('utf8');
    const extra = zip.subarray(position + 46 + nameLength, position + 46 + nameLength + extraLength);
    for (let cursor = 0; cursor < extra.length; ) {
      const id = extra.readUInt16LE(cursor);
      const length = extra.readUInt16LE(cursor + 2);
      if (id === 0x0001) {
        let field = cursor + 4;
        if (size === 0xffffffff) {
          size = Number(extra.readBigUInt64LE(field));
          field += 16;
        }
        if (offset === 0xffffffff) {
          offset = Number(extra.readBigUInt64LE(field));
        }
      }
      cursor += 4 + length;
    }
    let data: Buffer = Buffer.alloc(0);
    const local = offset - base;
    if (local >= 0 && local < zip.length) {
      assert.equal(zip.readUInt32LE(local), 0x04034b50, `en-tête local de ${name}`);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      data = zip.subarray(start, start + size);
      assert.equal(crc32(data) >>> 0, crc, `CRC de ${name}`);
    }
    entries.push({ name, crc, size, offset, flags, data });
    position += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(position, centralStart - base + centralSize, 'taille du répertoire central');
  return { entries, zip64 };
}

async function zipToBuffer(items: readonly ArchiveItem[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  await writeArchive(
    new ZipWriter((bytes) => {
      parts.push(Buffer.from(bytes));
      return Promise.resolve();
    }),
    items,
  );
  return Buffer.concat(parts);
}

const fileItem = (path: string, data: Buffer, known = true): ArchiveItem => ({
  kind: 'file',
  path,
  modified: new Date('2026-12-20T10:11:12Z'),
  size: known ? data.length : null,
  write: async (sink) => {
    for (let offset = 0; offset < data.length; offset += 3) {
      await sink(data.subarray(offset, offset + 3));
    }
  },
});

/** bsdtar (intégré à Windows, ou présent sur le système) sait extraire un ZIP. */
function bsdtar(): string | null {
  const candidates = process.platform === 'win32' ? ['C:\\Windows\\System32\\tar.exe'] : ['bsdtar'];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0 && /bsdtar|libarchive/i.test(probe.stdout)) {
      return candidate;
    }
  }
  return null;
}

describe('écriture ZIP en flux', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  const ITEMS: ArchiveItem[] = [
    { kind: 'directory', path: 'Projets/', modified: new Date('2026-01-02T03:04:05Z') },
    fileItem('Projets/Été 🎒.txt', Buffer.from('bonjour le monde')),
    fileItem('Projets/vide.bin', Buffer.alloc(0)),
    { kind: 'directory', path: 'Projets/Dossier vide/', modified: new Date('2026-01-02T03:04:05Z') },
    fileItem('Projets/taille inconnue.dat', Buffer.from('0123456789'), false),
  ];

  it('produit une archive lisible : noms UTF-8, CRC, dossiers vides', async () => {
    const zip = await zipToBuffer(ITEMS);
    const { entries, zip64 } = readZip(zip);
    assert.equal(zip64, false);
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ['Projets/', 'Projets/Été 🎒.txt', 'Projets/vide.bin', 'Projets/Dossier vide/', 'Projets/taille inconnue.dat'],
    );
    assert.ok(entries.every((entry) => (entry.flags & 0x0800) !== 0), 'noms en UTF-8');
    assert.equal(entries[1]?.data.toString(), 'bonjour le monde');
    assert.equal(entries[4]?.data.toString(), '0123456789');
  });

  it('annonce la taille exacte quand toutes les tailles sont connues', async () => {
    const known = ITEMS.slice(0, 4);
    assert.equal(await archiveSize(known), (await zipToBuffer(known)).length);
    assert.equal(await archiveSize(ITEMS), null);
  });

  it('refuse un fichier qui ne fait pas la taille annoncée', async () => {
    const wrong: ArchiveItem = { ...fileItem('faux.txt', Buffer.from('abc')), size: 10 } as ArchiveItem;
    await assert.rejects(zipToBuffer([wrong]), /3 octets lus au lieu de 10/);
  });

  it('s’extrait avec tar (bsdtar)', async (context) => {
    const tar = bsdtar();
    if (!tar) {
      context.skip('bsdtar indisponible');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'disbox-zip-'));
    dirs.push(dir);
    // Le tar.exe de Windows ne sait pas écrire un nom hors du plan de base (emoji) : noms accentués seulement.
    const items = ITEMS.map((item) => ({ ...item, path: item.path.replace(' 🎒', '') }));
    writeFileSync(join(dir, 'archive.zip'), await zipToBuffer(items));
    const out = join(dir, 'extrait');
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out);
    const result = spawnSync(tar, ['-xf', join(dir, 'archive.zip'), '-C', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(out, 'Projets', 'Été.txt'), 'utf8'), 'bonjour le monde');
    assert.equal(statSync(join(out, 'Projets', 'vide.bin')).size, 0);
    assert.ok(statSync(join(out, 'Projets', 'Dossier vide')).isDirectory());
    assert.deepEqual(readdirSync(join(out, 'Projets', 'Dossier vide')), []);
    assert.equal(readFileSync(join(out, 'Projets', 'taille inconnue.dat'), 'utf8'), '0123456789');
  });

  it('passe en ZIP64 au-delà de 4 Gio', { timeout: 60_000 }, async () => {
    const size = 2 ** 32 + 10;
    const block = Buffer.alloc(16 * 1024 * 1024);
    let total = 0;
    let tail = Buffer.alloc(0);
    const writer = new ZipWriter((bytes) => {
      total += bytes.length;
      // On ne garde que la fin (répertoire central) : les 4 Gio de zéros sont jetés au fil de l'eau.
      tail = Buffer.concat([tail, Buffer.from(bytes)]).subarray(-4096);
      return Promise.resolve();
    });
    const big: ArchiveItem = {
      kind: 'file',
      path: 'énorme.bin',
      modified: new Date(),
      size,
      write: async (sink) => {
        for (let sent = 0; sent < size; sent += block.length) {
          await sink(block.subarray(0, Math.min(block.length, size - sent)));
        }
      },
    };
    const small = fileItem('après.txt', Buffer.from('toujours lisible'));
    await writeArchive(writer, [big, small]);
    assert.equal(await archiveSize([big, small]), total);
    let expectedCrc = 0;
    for (let sent = 0; sent < size; sent += block.length) {
      expectedCrc = crc32(block.subarray(0, Math.min(block.length, size - sent)), expectedCrc);
    }
    const { entries, zip64 } = readZip(tail, total - tail.length);
    assert.equal(zip64, true);
    assert.equal(entries[0]?.size, size);
    assert.equal(entries[0]?.crc, expectedCrc >>> 0);
    assert.ok((entries[1]?.offset ?? 0) > 2 ** 32, 'position au-delà de 4 Gio');
  });
});

describe('API : archives ZIP', () => {
  const stored = new Map<string, Buffer>();
  let server: TestServer;
  let base: string;
  const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

  const discord: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const id = url.pathname.split('/').at(-1) ?? '';
    const bytes = stored.get(id) ?? Buffer.alloc(0);
    if (url.hostname === 'discord.com') {
      return Promise.resolve(Response.json({ id, attachments: [{ id: '1', filename: 'x', size: bytes.length, url: `https://cdn.discordapp.com/a/${id}` }] }));
    }
    return Promise.resolve(new Response(bytes));
  };

  let messages = 0;
  const create = async (parentId: number | null, name: string, type: 'file' | 'directory'): Promise<FileEntry> => {
    const response = await server.request(`${base}/files`, { method: 'POST', json: { parentId, name, type, ...(type === 'file' ? { status: 'uploading' } : {}) } });
    assert.equal(response.status, 201);
    return ((await response.json()) as { file: FileEntry }).file;
  };
  const addFile = async (parentId: number | null, name: string, content: Buffer, complete = true): Promise<FileEntry> => {
    const file = await create(parentId, name, 'file');
    const { key } = (await (await server.request(`${base}/files/${file.id}/key`)).json()) as { key: string | null };
    const body = key ? Buffer.from(await encryptChunk(await importFileKey(decodeBase64Url(key)), file.id, 0, new Uint8Array(content))) : content;
    const messageId = String(1_500_000_000_000_000_000n + BigInt((messages += 1)));
    stored.set(messageId, body);
    const chunks = content.length === 0 ? [] : [{ messageId, size: body.length, sha256: sha256(body), offset: 0, plainSize: content.length, plainSha256: sha256(content) }];
    const updated = await server.request(`${base}/files/${file.id}`, {
      method: 'PATCH',
      json: { chunks, size: content.length, ...(complete ? { status: 'complete' } : {}) },
    });
    assert.equal(updated.status, 200);
    return file;
  };

  before(async () => {
    server = await startServer({ fetch: discord });
    await server.login();
    base = `/api/drives/${await createDrive(server)}`;
  });
  after(() => server.close());

  it('télécharge un dossier en ZIP : arborescence, dossiers vides, fichiers chiffrés ou non, noms Windows', async () => {
    const root = await create(null, 'Été: 2026', 'directory');
    const sub = await create(root.id, 'Photos', 'directory');
    await create(root.id, 'Vide', 'directory');
    await addFile(root.id, 'chiffré.txt', Buffer.from('contenu chiffré sur Discord'));
    await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
    await addFile(sub.id, 'en clair?.txt', Buffer.from('contenu en clair'));
    await addFile(sub.id, 'EN CLAIR_.TXT', Buffer.from('homonyme après nettoyage'));
    await addFile(root.id, 'inachevé.bin', Buffer.from('xx'), false);
    await server.request(base, { method: 'PATCH', json: { encryptContent: true } });

    const prepared = await server.request(`${base}/archives`, { method: 'POST', json: { ids: [root.id, sub.id] } });
    assert.equal(prepared.status, 201);
    const { name, url } = (await prepared.json()) as { name: string; url: string };
    assert.equal(name, 'Été_ 2026.zip');
    const response = await server.request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    const zip = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get('content-length'), String(zip.length));
    const { entries } = readZip(zip);
    const byName = new Map(entries.map((entry) => [entry.name, entry.data.toString()]));
    assert.deepEqual([...byName.keys()].sort(), [
      'Été_ 2026/',
      'Été_ 2026/Photos/',
      'Été_ 2026/Photos/EN CLAIR_ (1).TXT',
      'Été_ 2026/Photos/en clair_.txt',
      'Été_ 2026/Vide/',
      'Été_ 2026/chiffré.txt',
    ]);
    assert.equal(byName.get('Été_ 2026/chiffré.txt'), 'contenu chiffré sur Discord');
    assert.equal(byName.get('Été_ 2026/Photos/en clair_.txt'), 'contenu en clair');
  });

  it('nomme une sélection multiple d’après la date et refuse un jeton inconnu', async () => {
    const a = await addFile(null, 'a.txt', Buffer.from('a'));
    const b = await addFile(null, 'b.txt', Buffer.from('b'));
    const prepared = await server.request(`${base}/archives`, { method: 'POST', json: { ids: [a.id, b.id] } });
    const { name } = (await prepared.json()) as { name: string };
    assert.match(name, /^Disbox-\d{4}-\d{2}-\d{2}\.zip$/);
    assert.equal((await server.request(`${base}/archives/inconnu/download`)).status, 404);
    assert.equal((await server.request(`${base}/archives`, { method: 'POST', json: { ids: [] } })).status, 400);
    assert.equal((await server.request(`${base}/archives`, { method: 'POST', json: { ids: [999_999] } })).status, 404);
  });
});
