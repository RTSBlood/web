import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DiscordError,
  MIB,
  encryptChunk,
  importFileKey,
  sha256Hex,
  type DiscordMessage,
  type DiscordWebhookClient,
  type FileDetail,
  type FileEntry,
} from '@disbox/shared';
import type { Api } from '../src/api.ts';
import { buildTree } from '../src/lib/tree.ts';
import { downloadToHandle } from '../src/transfers/download.ts';
import { fromFileList, planUploads, safeName } from '../src/transfers/plan.ts';
import { TransferStore, type TaskContext, type Transfer } from '../src/transfers/store.ts';
import { UploadSlots } from '../src/transfers/slots.ts';
import { TierSession } from '../src/transfers/tiers.ts';
import { uploadFile, type UploadDeps } from '../src/transfers/upload.ts';

function deferred() {
  return Promise.withResolvers<void>();
}

/** Serveur et webhook factices : `send` décide du sort de chaque morceau (0, 1, 2…). */
function uploadHarness(send: (index: number) => Promise<DiscordMessage>) {
  const entry = { id: 7 } as FileEntry;
  const calls = { updates: 0, deletedFiles: [] as number[] };
  let sent = 0;
  const api = {
    createFile: () => Promise.resolve(entry),
    fileKey: () => Promise.resolve(null),
    updateFile: () => {
      calls.updates += 1;
      return Promise.resolve(entry);
    },
    deleteFile: (_driveId: string, id: number) => {
      calls.deletedFiles.push(id);
      return Promise.resolve();
    },
  } as unknown as Api;
  const client = {
    sendFile: () => send(sent++),
    deleteMessage: () => Promise.resolve(),
  } as unknown as DiscordWebhookClient;
  const deps: UploadDeps = {
    api,
    driveId: 'disque',
    client: () => Promise.resolve(client),
    tiers: new TierSession({ learned: { chunkSize: null, probedAt: null }, ceilingMib: 1, reprobeDays: 30, remember: () => Promise.resolve() }),
    slots: new UploadSlots(() => 1),
  };
  const context: TaskContext = { signal: new AbortController().signal, progress() {}, note() {}, bindFile() {} };
  const file = new File([new Uint8Array(2 * MIB + 10)], 'archive.bin');
  const target = { parentId: null, name: file.name, taken: new Set<string>() };
  return { calls, run: () => uploadFile(deps, file, target, context) };
}

function chunkMessage(id: string, size: number): DiscordMessage {
  return { id, attachments: [{ id, filename: id, size, url: `https://cdn.discordapp.com/attachments/1/2/${id}` }] };
}

describe('file des transferts', () => {
  it('exécute les envois un par un, dans l’ordre', async () => {
    const store = new TransferStore();
    const log: string[] = [];
    const first = deferred();
    const settled: Transfer[] = [];
    store.onSettled((transfer) => settled.push(transfer));
    store.enqueue('upload', 'a', async () => {
      log.push('a:début');
      await first.promise;
      log.push('a:fin');
      return 'a ok';
    });
    store.enqueue('upload', 'b', () => {
      log.push('b:début');
      return Promise.resolve('b ok');
    });
    await Promise.resolve();
    assert.deepEqual(log, ['a:début']);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(log, ['a:début', 'a:fin', 'b:début']);
    assert.deepEqual(settled.map((transfer) => [transfer.label, transfer.status, transfer.detail]), [
      ['a', 'done', 'a ok'],
      ['b', 'done', 'b ok'],
    ]);
  });

  it('envoie jusqu’à trois petits fichiers ensemble, un gros fichier seul', async () => {
    const store = new TransferStore();
    const gates = Array.from({ length: 5 }, deferred);
    const log: string[] = [];
    const task = (name: string, gate: { promise: Promise<void> }) => async () => {
      log.push(`${name}:début`);
      await gate.promise;
      return name;
    };
    for (const [index, name] of ['p1', 'p2', 'p3', 'p4'].entries()) {
      store.enqueue('upload', name, task(name, gates[index] ?? deferred()), null, { parallel: true });
    }
    store.enqueue('upload', 'gros', task('gros', gates[4] ?? deferred()));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(log, ['p1:début', 'p2:début', 'p3:début']);
    gates[0]?.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(log, ['p1:début', 'p2:début', 'p3:début', 'p4:début']);
    gates[1]?.resolve();
    gates[2]?.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(log.length, 4, 'le gros fichier attend la fin des petits');
    gates[3]?.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(log.at(-1), 'gros:début');
    gates[4]?.resolve();
  });

  it('lance les téléchargements sans attendre la file', async () => {
    const store = new TransferStore();
    const blocker = deferred();
    let downloadStarted = false;
    store.enqueue('upload', 'envoi', async () => {
      await blocker.promise;
      return 'ok';
    });
    store.enqueue('download', 'téléchargement', () => {
      downloadStarted = true;
      return Promise.resolve('ok');
    });
    await Promise.resolve();
    assert.ok(downloadStarted);
    blocker.resolve();
  });

  it('annule une tâche en attente ou en cours', async () => {
    const store = new TransferStore();
    const running = store.enqueue('upload', 'long', (context) => new Promise<string>((_resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(context.signal.reason as Error));
    }));
    const queued = store.enqueue('upload', 'suivant', () => Promise.resolve('ok'));
    store.cancel(queued);
    store.cancel(running);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const statuses = store.getSnapshot().map((transfer) => transfer.status);
    assert.deepEqual(statuses, ['cancelled', 'cancelled']);
    assert.ok(!store.hasActiveWork());
  });

  it('arrête tout à la déconnexion : file vidée, transferts en cours annulés', async () => {
    const store = new TransferStore();
    const untilAborted = (context: TaskContext) =>
      new Promise<string>((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(context.signal.reason as Error));
      });
    let queuedRan = false;
    store.enqueue('upload', 'envoi', untilAborted);
    store.enqueue('download', 'téléchargement', untilAborted);
    store.enqueue('delete', 'suppression', () => {
      queuedRan = true;
      return Promise.resolve('ok');
    });
    store.cancelAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      store.getSnapshot().map((transfer) => transfer.status),
      ['cancelled', 'cancelled', 'cancelled'],
    );
    assert.ok(!queuedRan);
    assert.ok(!store.hasActiveWork());
  });

  it('conserve le message d’erreur en français', async () => {
    const store = new TransferStore();
    const originalError = console.error;
    console.error = () => {};
    try {
      store.enqueue('delete', 'x', () => Promise.reject(new Error('Le webhook Discord est invalide.')));
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      console.error = originalError;
    }
    const [transfer] = store.getSnapshot();
    assert.equal(transfer?.status, 'error');
    assert.equal(transfer?.detail, 'Le webhook Discord est invalide.');
  });
});

describe('envoi d’un fichier', () => {
  it('retire la ligne vide quand aucun morceau n’a pu être envoyé', async () => {
    const harness = uploadHarness(() => Promise.reject(new DiscordError('invalid-webhook', { status: 404, code: 10015 })));
    await assert.rejects(harness.run(), (error) => error instanceof DiscordError && error.kind === 'invalid-webhook');
    assert.deepEqual(harness.calls.deletedFiles, [7]);
  });

  it('garde l’envoi interrompu dès qu’un morceau est enregistré', async () => {
    const harness = uploadHarness((index) =>
      index === 0 ? Promise.resolve(chunkMessage('m0', MIB - 64 * 1024)) : Promise.reject(new Error('Connexion perdue.')),
    );
    await assert.rejects(harness.run(), { message: 'Connexion perdue.' });
    assert.equal(harness.calls.updates, 1);
    assert.deepEqual(harness.calls.deletedFiles, []);
  });
});

/** Réponse du CDN servie par morceaux ; `cut` simule une connexion coupée après le dernier morceau. */
function streamed(parts: readonly Uint8Array[], cut: boolean): Response {
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[index++];
        if (part) {
          controller.enqueue(part);
        } else if (cut) {
          controller.error(new TypeError('network error'));
        } else {
          controller.close();
        }
      },
    }),
  );
}

describe('téléchargement direct depuis le CDN', () => {
  it('relit un morceau dont la lecture a été coupée en cours de route', async () => {
    const data = Uint8Array.from({ length: 64 }, (_, index) => index);
    const messageId = '111111111111111111';
    const detail = {
      id: 3,
      name: 'photo.jpg',
      size: data.length,
      chunks: [{ messageId, size: data.length, sha256: await sha256Hex(data) }],
    } as unknown as FileDetail;
    const api = { file: () => Promise.resolve(detail) } as unknown as Api;
    const client = { getMessage: () => Promise.resolve(chunkMessage(messageId, data.length)) } as unknown as DiscordWebhookClient;
    const written: Uint8Array[] = [];
    const writable = {
      write: (bytes: Uint8Array) => {
        written.push(bytes);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
      abort: () => Promise.resolve(),
    };
    const handle = { createWritable: () => Promise.resolve(writable) } as unknown as FileSystemFileHandle;
    const context: TaskContext = { signal: new AbortController().signal, progress() {}, note() {}, bindFile() {} };

    let requests = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      requests += 1;
      const head = data.slice(0, 20);
      return Promise.resolve(requests === 1 ? streamed([head], true) : streamed([head, data.slice(20)], false));
    };
    try {
      const route = await downloadToHandle({ api, driveId: 'disque', client: () => Promise.resolve(client) }, detail, handle, context);
      assert.equal(route, 'direct');
      assert.equal(requests, 2);
      assert.deepEqual(Buffer.concat(written), Buffer.from(data));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('téléchargement direct d’un fichier chiffré', () => {
  it('déchiffre chaque morceau et refuse un morceau altéré', async () => {
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const key = await importFileKey(rawKey);
    const plain = [new TextEncoder().encode('premier morceau'), new TextEncoder().encode('second')];
    const sealed = [await encryptChunk(key, 9, 0, plain[0] ?? new Uint8Array()), await encryptChunk(key, 9, 15, plain[1] ?? new Uint8Array())];
    const ids = ['111111111111111111', '222222222222222222'];
    const chunks = await Promise.all(
      sealed.map(async (bytes, index) => ({
        messageId: ids[index] ?? '',
        size: bytes.length,
        sha256: await sha256Hex(bytes),
        offset: index === 0 ? 0 : 15,
        plainSize: plain[index]?.length,
      })),
    );
    const detail = { id: 9, name: 'secret.txt', size: 21, encryption: 'DBX1-A256GCM', chunks } as unknown as FileDetail;
    const api = {
      file: () => Promise.resolve(detail),
      fileKey: () => Promise.resolve(Buffer.from(rawKey).toString('base64url')),
    } as unknown as Api;
    const bodies = new Map(ids.map((id, index) => [id, sealed[index] ?? new Uint8Array()]));
    const client = {
      getMessage: (id: string) => Promise.resolve(chunkMessage(id, bodies.get(id)?.length ?? 0)),
    } as unknown as DiscordWebhookClient;
    const written: Uint8Array[] = [];
    const writable = {
      write: (bytes: Uint8Array) => {
        written.push(bytes);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
      abort: () => Promise.resolve(),
    };
    const handle = { createWritable: () => Promise.resolve(writable) } as unknown as FileSystemFileHandle;
    const context: TaskContext = { signal: new AbortController().signal, progress() {}, note() {}, bindFile() {} };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input) => {
      const id = String(input instanceof Request ? input.url : input).split('/').at(-1) ?? '';
      return Promise.resolve(new Response(bodies.get(id)));
    };
    try {
      await downloadToHandle({ api, driveId: 'disque', client: () => Promise.resolve(client) }, detail, handle, context);
      assert.equal(new TextDecoder().decode(Buffer.concat(written)), 'premier morceausecond');
      // Morceau altéré (empreinte recalculée pour passer le premier contrôle) : déchiffrement refusé.
      const tampered = (sealed[1] ?? new Uint8Array()).slice();
      tampered[20] = (tampered[20] ?? 0) ^ 1;
      bodies.set(ids[1] ?? '', tampered);
      const second = chunks[1];
      if (second) {
        second.sha256 = await sha256Hex(tampered);
      }
      written.length = 0;
      await assert.rejects(
        downloadToHandle({ api, driveId: 'disque', client: () => Promise.resolve(client) }, detail, handle, context),
        /déchiffrement refusé/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('préparation des envois', () => {
  it('nettoie les noms de fichiers locaux', () => {
    assert.equal(safeName('  rapport.pdf '), 'rapport.pdf');
    assert.equal(safeName('a\u0007b.txt'), 'a_b.txt');
    assert.equal(safeName('a\u202eb\u2066c.txt'), 'a_b_c.txt');
    assert.equal(safeName('..'), 'fichier');
  });

  it('déduit les dossiers relatifs d’un envoi de dossier', () => {
    const file = new File(['x'], 'photo.jpg');
    Object.defineProperty(file, 'webkitRelativePath', { value: 'Vacances/Plage/photo.jpg' });
    assert.deepEqual(fromFileList([file])[0]?.directories, ['Vacances', 'Plage']);
    assert.deepEqual(fromFileList([new File(['y'], 'seul.txt')])[0]?.directories, []);
  });

  it('range un dossier renvoyé dans celui qui existe, même sous un ancien nom à marque invisible', async () => {
    const folder = (id: number, name: string): FileEntry =>
      ({ id, parentId: null, name, type: 'directory', size: 0, status: 'complete', createdAt: '', updatedAt: '' });
    const created: string[] = [];
    const api = {
      createFile: (_driveId: string, body: { name: string }) => {
        created.push(body.name);
        return Promise.resolve(folder(100 + created.length, body.name));
      },
    } as unknown as Api;
    const plan = async (existing: FileEntry[], directory: string) =>
      (await planUploads(api, 'disque', buildTree(existing), null, [{ file: new File(['x'], 'a.jpg'), directories: [directory] }])).map((item) => item.parentId);
    assert.deepEqual(await plan([folder(1, 'Photos\u200f')], 'Photos\u200f'), [1]);
    assert.deepEqual(await plan([folder(1, 'Photos\u200f'), folder(2, 'Photos_')], 'Photos_'), [2], 'le nom exact d’abord');
    assert.deepEqual(created, []);
    assert.deepEqual(await plan([folder(1, 'Photos')], 'Musique'), [101]);
  });
});
