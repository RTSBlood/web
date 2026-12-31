import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FileEntry, IntegrityReport } from '@disbox/shared';
import { FakeDiscord } from './fake-discord.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, createDrive, startServer } from './helpers.ts';

describe('vérification d’intégrité', () => {
  async function setup() {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const server = await startServer({ fetch: discord.fetch, sleep: () => Promise.resolve() });
    await server.login();
    const base = `/api/drives/${await createDrive(server)}`;
    await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
    /** Fichier dont chaque morceau est une vraie pièce jointe du faux Discord. */
    const addFile = async (name: string, parts: string[]): Promise<{ file: FileEntry; ids: string[] }> => {
      const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name, type: 'file', status: 'uploading' } });
      const { file } = (await created.json()) as { file: FileEntry };
      let offset = 0;
      const chunks = parts.map((text) => {
        const bytes = new TextEncoder().encode(text);
        const { id, sha256 } = discord.attach(bytes);
        const chunk = { messageId: id, size: bytes.length, sha256, offset, plainSize: bytes.length, plainSha256: sha256 };
        offset += bytes.length;
        return chunk;
      });
      await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size: offset, status: 'complete' } });
      return { file, ids: chunks.map((chunk) => chunk.messageId) };
    };
    const run = async (deep: boolean): Promise<IntegrityReport> => {
      const started = await server.request(`${base}/integrity`, { method: 'POST', json: { deep } });
      assert.equal(started.status, 202);
      await server.integrity.idle(base.split('/').at(-1) ?? '');
      return ((await (await server.request(`${base}/integrity`)).json()) as { report: IntegrityReport }).report;
    };
    return { discord, server, base, addFile, run };
  }

  it('signale messages disparus, pièces jointes de mauvaise taille et empreintes différentes', async () => {
    const { discord, server, base, addFile, run } = await setup();
    try {
      await addFile('sain.txt', ['bonjour', ' le monde']);
      const gone = await addFile('disparu.txt', ['un', 'deux', 'trois']);
      const resized = await addFile('tronqué.txt', ['contenu complet']);
      const altered = await addFile('altéré.txt', ['même taille']);
      discord.messages.delete(gone.ids[1] ?? '');
      const resizedMessage = discord.message(resized.ids[0] ?? '');
      const attachment = resizedMessage?.attachments[0];
      if (attachment) {
        attachment.size = 3;
      }
      const path = [...discord.files.keys()].find((key) => key.includes(altered.ids[0] ?? '-')) ?? '';
      discord.files.set(path, new TextEncoder().encode('MÊME TAILLE'.slice(0, 11)));

      const quick = await run(false);
      assert.equal(quick.status, 'complete');
      assert.equal(quick.totalFiles, 4);
      assert.equal(quick.checkedChunks, 7);
      assert.deepEqual(
        quick.problems.map((problem) => [problem.name, problem.chunk, problem.message]),
        [
          ['disparu.txt', 2, 'Message introuvable sur Discord'],
          ['tronqué.txt', 1, 'Taille différente'],
        ],
      );

      const deep = await run(true);
      assert.ok(deep.problems.some((problem) => problem.name === 'altéré.txt' && problem.reason === 'hash-mismatch'));
      const listing = (await (await server.request(`${base}/files`)).json()) as { damaged: number[] };
      assert.deepEqual(listing.damaged.sort(), [gone.file.id, resized.file.id, altered.file.id].sort());
      assert.equal((await server.request(`${base}/integrity`, { method: 'DELETE' })).status, 404, 'rien à annuler');
    } finally {
      await server.close();
    }
  });

  it('en mode approfondi, dit quels fichiers ne peuvent pas être vérifiés, sans les déclarer abîmés', async () => {
    const { discord, server, base, addFile, run } = await setup();
    try {
      await addFile('vérifiable.txt', ['contenu']);
      const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name: 'ancien.txt', type: 'file', status: 'uploading' } });
      const { file } = (await created.json()) as { file: FileEntry };
      const chunks = ['un', 'deux'].map((text) => ({ messageId: discord.attach(new TextEncoder().encode(text)).id }));
      await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size: 6, status: 'complete' } });

      assert.deepEqual((await run(false)).problems, [], 'la vérification rapide ne lit pas les empreintes');
      const deep = await run(true);
      assert.equal(deep.status, 'complete');
      assert.deepEqual(
        deep.problems.map((problem) => [problem.name, problem.chunk, problem.reason]),
        [['ancien.txt', null, 'unverifiable']],
        'une seule ligne par fichier',
      );
      const listing = (await (await server.request(`${base}/files`)).json()) as { damaged: number[] };
      assert.deepEqual(listing.damaged, []);
    } finally {
      await server.close();
    }
  });

  it('s’annule, n’en lance qu’une par disque, et échoue proprement si le webhook a disparu', async () => {
    const { discord, server, base, addFile, run } = await setup();
    try {
      for (let index = 0; index < 5; index += 1) {
        await addFile(`f${index}.txt`, ['a', 'b', 'c']);
      }
      discord.latencyMs = 50;
      const started = await server.request(`${base}/integrity`, { method: 'POST', json: { deep: false } });
      assert.equal(started.status, 202);
      assert.equal((await server.request(`${base}/integrity`, { method: 'POST', json: { deep: false } })).status, 409);
      assert.equal((await server.request(`${base}/integrity`, { method: 'DELETE' })).status, 202);
      await server.integrity.idle(base.split('/').at(-1) ?? '');
      const cancelled = ((await (await server.request(`${base}/integrity`)).json()) as { report: IntegrityReport }).report;
      assert.equal(cancelled.status, 'cancelled');

      discord.latencyMs = 0;
      discord.down = true;
      const failed = await run(false);
      assert.equal(failed.status, 'failed');
      assert.ok(failed.error);
    } finally {
      await server.close();
    }
  });
});
