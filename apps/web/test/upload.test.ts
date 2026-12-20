import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHUNK_MARGIN,
  DBX1_OVERHEAD,
  DiscordError,
  MIB,
  decodeBase64Url,
  decryptChunk,
  importFileKey,
  missingRanges,
  type ChunkRef,
  type DiscordMessage,
  type DiscordWebhookClient,
  type FileDetail,
  type FileEntry,
  type LearnedChunkSize,
  type UpdateFileBody,
} from '@disbox/shared';
import { ApiError, type Api } from '../src/api.ts';
import { UploadSlots } from '../src/transfers/slots.ts';
import type { TaskContext } from '../src/transfers/store.ts';
import { TierSession } from '../src/transfers/tiers.ts';
import { uploadFile, type UploadDeps } from '../src/transfers/upload.ts';

const FILE_ID = 7;

interface FakeOptions {
  /** Taille maximale acceptée par le faux Discord. */
  readonly limit: number;
  /** Au-delà de la limite, Discord coupe la connexion au lieu de répondre 413. */
  readonly cutInsteadOf413?: boolean;
  /** `getInfo` échoue aussi : vraie coupure réseau. */
  readonly offline?: boolean;
  /** Clé du fichier (base64url) si le disque chiffre le contenu. */
  readonly key?: string | null;
  /** Échec forcé du n-ième envoi (0, 1…). */
  readonly failSend?: number;
  readonly ceilingMib?: number;
  readonly concurrency?: number;
  readonly learned?: LearnedChunkSize;
  readonly existing?: readonly ChunkRef[];
  /** Le n-ième enregistrement de la liste (0, 1…) est appliqué mais sa réponse n'arrive pas. */
  readonly lostUpdate?: number;
  /** La relecture du fichier échoue (serveur injoignable). */
  readonly fileUnreachable?: boolean;
  /** Appelé quand Discord refuse un morceau trop gros. */
  readonly onTooLarge?: () => void;
}

/** Faux serveur Disbox et faux webhook Discord, en mémoire. */
function harness(options: FakeOptions) {
  const stored = new Map<string, Uint8Array>();
  const names: string[] = [];
  const deleted: string[] = [];
  const updates: UpdateFileBody[] = [];
  const remembered: LearnedChunkSize[] = [];
  const notes: (string | null)[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let updatesInFlight = 0;
  let maxUpdatesInFlight = 0;
  let sends = 0;
  let nextId = 1_300_000_000_000_000_000n;
  let updateCalls = 0;
  /** Liste des morceaux telle que le serveur l'a enregistrée. */
  let serverChunks: readonly ChunkRef[] = options.existing ?? [];
  const entry = { id: FILE_ID } as FileEntry;

  const api = {
    createFile: () => Promise.resolve(entry),
    fileKey: () => Promise.resolve(options.key ?? null),
    deleteFile: () => Promise.resolve(),
    updateFile: async (_driveId: string, _id: number, body: UpdateFileBody) => {
      updatesInFlight += 1;
      maxUpdatesInFlight = Math.max(maxUpdatesInFlight, updatesInFlight);
      const call = updateCalls++;
      updates.push(structuredClone(body));
      await new Promise((resolve) => setTimeout(resolve, 1));
      updatesInFlight -= 1;
      serverChunks = structuredClone(body.chunks ?? serverChunks);
      if (call === options.lostUpdate) {
        throw new ApiError(400, 'VALIDATION', 'Réponse perdue.');
      }
      return entry;
    },
    file: () =>
      options.fileUnreachable
        ? Promise.reject(new ApiError(0, 'NETWORK', 'Serveur injoignable.'))
        : Promise.resolve({ id: FILE_ID, chunks: serverChunks } as unknown as FileDetail),
  } as unknown as Api;

  const client = {
    async sendFile(filename: string, data: Blob, signal?: AbortSignal): Promise<DiscordMessage> {
      const index = sends++;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        signal?.throwIfAborted();
        if (index === options.failSend) {
          throw new DiscordError('invalid-webhook', { status: 404, code: 10015 });
        }
        if (data.size > options.limit) {
          options.onTooLarge?.();
          throw options.cutInsteadOf413 ? new DiscordError('network') : new DiscordError('payload-too-large', { status: 413 });
        }
        const id = String((nextId += 7n));
        stored.set(id, new Uint8Array(await data.arrayBuffer()));
        names.push(filename);
        return { id, attachments: [{ id, filename, size: data.size, url: `https://cdn.discordapp.com/attachments/1/2/${id}` }] };
      } finally {
        inFlight -= 1;
      }
    },
    getInfo: () => (options.offline ? Promise.reject(new DiscordError('network')) : Promise.resolve({ id: '1', name: null, channel_id: '2' })),
    deleteMessage: (id: string) => {
      deleted.push(id);
      stored.delete(id);
      return Promise.resolve();
    },
  } as unknown as DiscordWebhookClient;

  const tiers = new TierSession({
    learned: options.learned ?? { chunkSize: null, probedAt: null },
    ceilingMib: options.ceilingMib ?? 100,
    reprobeDays: 30,
    remember: (learned) => {
      remembered.push(learned);
      return Promise.resolve();
    },
  });
  const deps: UploadDeps = {
    api,
    driveId: 'disque',
    client: () => Promise.resolve(client),
    tiers,
    slots: new UploadSlots(() => options.concurrency ?? 3),
  };
  const controller = new AbortController();
  let progress = 0;
  const context: TaskContext = {
    signal: controller.signal,
    progress: (done) => {
      progress = done;
    },
    note: (detail) => notes.push(detail),
    bindFile() {},
  };

  const run = (file: File) => {
    const target = options.existing
      ? { resume: { id: FILE_ID, chunks: options.existing, source: null, encryption: null } as unknown as FileDetail }
      : { parentId: null, name: file.name, taken: new Set<string>() };
    return uploadFile(deps, file, target, context);
  };

  /** Reconstitue le fichier à partir de la dernière liste enregistrée et des pièces jointes. */
  const rebuild = async (size: number): Promise<Uint8Array> => {
    const final = updates.at(-1)?.chunks ?? [];
    const out = new Uint8Array(size);
    const key = options.key ? await importFileKey(decodeBase64Url(options.key)) : null;
    for (const chunk of final) {
      let bytes = stored.get(chunk.messageId);
      assert.ok(bytes, `morceau ${chunk.messageId} présent sur Discord`);
      if (key) {
        bytes = await decryptChunk(key, FILE_ID, chunk.offset ?? -1, chunk.plainSize ?? -1, bytes as Uint8Array<ArrayBuffer>);
      }
      out.set(bytes, chunk.offset);
    }
    return out;
  };

  return {
    run,
    rebuild,
    controller,
    stored,
    names,
    deleted,
    updates,
    remembered,
    notes,
    get maxInFlight() {
      return maxInFlight;
    },
    get maxUpdatesInFlight() {
      return maxUpdatesInFlight;
    },
    get progress() {
      return progress;
    },
    get serverChunks() {
      return serverChunks;
    },
  };
}

/** Morceau dont la lecture attend un signal : il est encore en préparation quand on l'annule. */
class GatedBlob extends Blob {
  readonly #gate: Promise<void>;

  constructor(part: Blob, gate: Promise<void>) {
    super([part]);
    this.#gate = gate;
  }

  override async arrayBuffer(): Promise<ArrayBuffer> {
    await this.#gate;
    return super.arrayBuffer();
  }
}

/** Fichier dont seul le premier morceau se lit tout de suite ; les autres attendent `gate`. */
class GatedFile extends File {
  readonly #gate: Promise<void>;

  constructor(data: Uint8Array<ArrayBuffer>, name: string, gate: Promise<void>) {
    super([data], name);
    this.#gate = gate;
  }

  override slice(start?: number, end?: number, type?: string): Blob {
    const part = super.slice(start, end, type);
    return start ? new GatedBlob(part, this.#gate) : part;
  }
}

function randomFile(size: number, name = 'données.bin'): File {
  const data = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 65_536) {
    crypto.getRandomValues(data.subarray(offset, Math.min(size, offset + 65_536)));
  }
  return new File([data], name);
}

async function bytesOf(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

function assertCovers(chunks: readonly ChunkRef[], size: number): void {
  assert.deepEqual(missingRanges(chunks, size), []);
  const total = chunks.reduce((sum, chunk) => sum + (chunk.plainSize ?? 0), 0);
  assert.equal(total, size, 'aucun chevauchement');
}

describe('envoi : paliers de morceaux', () => {
  it('monte 20 → 50 → 100 Mio puis mémorise la taille détectée', async () => {
    const fake = harness({ limit: 100 * MIB, concurrency: 1 });
    const file = randomFile(180 * MIB);
    await fake.run(file);
    const final = fake.updates.at(-1);
    assert.equal(final?.status, 'complete');
    const sizes = (final?.chunks ?? []).map((chunk) => (chunk.plainSize ?? 0) + CHUNK_MARGIN);
    assert.deepEqual(sizes.slice(0, 3), [20 * MIB, 50 * MIB, 100 * MIB]);
    assertCovers(final?.chunks ?? [], file.size);
    assert.deepEqual(await fake.rebuild(file.size), await bytesOf(file));
    assert.equal(fake.remembered.at(-1)?.chunkSize, 100 * MIB);
    assert.notEqual(fake.remembered.at(-1)?.probedAt, null);
  });

  it('redescend d’un palier sur refus sans bloquer l’envoi', async () => {
    const fake = harness({ limit: 50 * MIB, concurrency: 1 });
    const file = randomFile(130 * MIB);
    await fake.run(file);
    assert.ok(fake.notes.includes('Discord refuse les morceaux de 100 Mio sur ce serveur : passage à 50 Mio.'));
    const final = fake.updates.at(-1)?.chunks ?? [];
    assertCovers(final, file.size);
    assert.ok(final.every((chunk) => (chunk.size ?? 0) <= 50 * MIB));
    assert.deepEqual(await fake.rebuild(file.size), await bytesOf(file));
    assert.deepEqual(fake.remembered.at(-1)?.chunkSize, 50 * MIB);
  });

  it('prend une coupure répétée au-dessus de 20 Mio pour un refus si Discord répond encore', async () => {
    const fake = harness({ limit: 20 * MIB, cutInsteadOf413: true, concurrency: 1 });
    const file = randomFile(45 * MIB);
    await fake.run(file);
    assert.ok(fake.notes.some((note) => note?.includes('passage à 20 Mio')));
    assertCovers(fake.updates.at(-1)?.chunks ?? [], file.size);
  });

  it('une vraie coupure réseau reste une erreur', async () => {
    const fake = harness({ limit: 20 * MIB, cutInsteadOf413: true, offline: true, concurrency: 1 });
    await assert.rejects(fake.run(randomFile(45 * MIB)), (error) => error instanceof DiscordError && error.kind === 'network');
  });
});

describe('envoi : parallélisme et enregistrement', () => {
  it('monte aussi de palier quand les morceaux partent en parallèle', async () => {
    const fake = harness({ limit: 100 * MIB, concurrency: 3 });
    const file = randomFile(260 * MIB);
    await fake.run(file);
    // Le minutage décide quels morceaux partent à quel palier ; la montée, elle, est certaine.
    const largest = Math.max(...(fake.updates.at(-1)?.chunks ?? []).map((chunk) => chunk.plainSize ?? 0));
    assert.ok(largest > 20 * MIB, `plus gros morceau : ${largest}`);
    assert.ok(fake.remembered.some((learned) => (learned.chunkSize ?? 0) >= 50 * MIB));
    assertCovers(fake.updates.at(-1)?.chunks ?? [], file.size);
    assert.deepEqual(await fake.rebuild(file.size), await bytesOf(file));
  });

  it('envoie plusieurs morceaux à la fois sans dépasser le réglage', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 3 });
    const file = randomFile(12 * MIB);
    await fake.run(file);
    assert.equal(fake.maxInFlight, 3);
    assert.equal(fake.maxUpdatesInFlight, 1, 'un seul enregistrement en vol');
    // Chaque liste enregistrée contient toute la précédente.
    let previous = new Set<string>();
    for (const update of fake.updates) {
      const ids = new Set((update.chunks ?? []).map((chunk) => chunk.messageId));
      assert.ok([...previous].every((id) => ids.has(id)), 'liste sur-ensemble de la précédente');
      previous = ids;
    }
    assert.ok(fake.updates.length < 13, 'enregistrements regroupés');
    assert.ok(fake.updates.length > 1, 'enregistrement au fur et à mesure');
    assertCovers(fake.updates.at(-1)?.chunks ?? [], file.size);
    assert.deepEqual(await fake.rebuild(file.size), await bytesOf(file));
    assert.equal(fake.progress, file.size);
  });

  it('respecte un seul envoi à la fois si on le demande', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 1 });
    await fake.run(randomFile(4 * MIB));
    assert.equal(fake.maxInFlight, 1);
  });

  it('reprend un envoi interrompu en ne renvoyant que les trous', async () => {
    const payload = MIB - CHUNK_MARGIN;
    const file = randomFile(4 * payload);
    const existing: ChunkRef[] = [
      { messageId: '1200000000000000001', size: payload, offset: 0, plainSize: payload },
      { messageId: '1200000000000000002', size: payload, offset: 2 * payload, plainSize: payload },
    ];
    const fake = harness({ limit: MIB, ceilingMib: 1, existing });
    await fake.run(file);
    const final = fake.updates.at(-1)?.chunks ?? [];
    assertCovers(final, file.size);
    const sent = final.filter((chunk) => !chunk.messageId.startsWith('12'));
    assert.deepEqual(
      sent.map((chunk) => chunk.offset).sort((a, b) => (a ?? 0) - (b ?? 0)),
      [payload, 3 * payload],
    );
  });

  it('retire de Discord les morceaux envoyés mais non enregistrés après un échec', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 3, failSend: 4 });
    await assert.rejects(fake.run(randomFile(10 * MIB)), (error) => error instanceof DiscordError && error.kind === 'invalid-webhook');
    const saved = new Set((fake.updates.at(-1)?.chunks ?? []).map((chunk) => chunk.messageId));
    assert.deepEqual([...fake.stored.keys()].filter((id) => !saved.has(id)), [], 'aucun morceau orphelin');
  });

  it('relit la liste du serveur après un enregistrement sans réponse et garde ce qu’il a enregistré', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 1, lostUpdate: 1 });
    await assert.rejects(fake.run(randomFile(6 * MIB)), { message: 'Réponse perdue.' });
    assert.ok(fake.serverChunks.length > 0);
    for (const chunk of fake.serverChunks) {
      assert.ok(fake.stored.has(chunk.messageId), `morceau ${chunk.messageId} enregistré et toujours sur Discord`);
    }
    const recorded = new Set(fake.serverChunks.map((chunk) => chunk.messageId));
    assert.deepEqual([...fake.stored.keys()].filter((id) => !recorded.has(id)), [], 'aucun morceau orphelin');
  });

  it('ne supprime rien quand le serveur ne répond plus après un enregistrement sans réponse', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 1, lostUpdate: 1, fileUnreachable: true });
    await assert.rejects(fake.run(randomFile(6 * MIB)), { message: 'Réponse perdue.' });
    assert.deepEqual(fake.deleted, []);
  });

  it('redécoupe un morceau annulé avant même son envoi', async () => {
    const opened = Promise.withResolvers<void>();
    const fake = harness({
      limit: 20 * MIB,
      concurrency: 3,
      learned: { chunkSize: 50 * MIB, probedAt: new Date().toISOString() },
      onTooLarge: () => setTimeout(opened.resolve, 5),
    });
    const data = (await bytesOf(randomFile(120 * MIB))) as Uint8Array<ArrayBuffer>;
    const file = new GatedFile(data, 'données.bin', opened.promise);
    await fake.run(file);
    assert.ok(fake.notes.some((note) => note?.includes('passage à 20 Mio')));
    const final = fake.updates.at(-1);
    assert.equal(final?.status, 'complete');
    assertCovers(final?.chunks ?? [], file.size);
    assert.deepEqual(await fake.rebuild(file.size), data);
  });

  it('s’arrête à l’annulation', async () => {
    const fake = harness({ limit: MIB, ceilingMib: 1, concurrency: 2 });
    const pending = fake.run(randomFile(20 * MIB));
    setTimeout(() => fake.controller.abort(new DOMException('Opération annulée.', 'AbortError')), 15);
    await assert.rejects(pending, { name: 'AbortError' });
    const saved = new Set((fake.updates.at(-1)?.chunks ?? []).map((chunk) => chunk.messageId));
    assert.deepEqual([...fake.stored.keys()].filter((id) => !saved.has(id)), []);
  });
});

describe('envoi : chiffrement du contenu', () => {
  it('chiffre chaque morceau avec une pièce jointe au nom neutre', async () => {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const fake = harness({ limit: MIB, ceilingMib: 1, key });
    const file = randomFile(3 * MIB, 'Relevé bancaire.pdf');
    await fake.run(file);
    const final = fake.updates.at(-1)?.chunks ?? [];
    assertCovers(final, file.size);
    for (const chunk of final) {
      assert.equal(chunk.size, (chunk.plainSize ?? 0) + DBX1_OVERHEAD);
      assert.notEqual(chunk.sha256, chunk.plainSha256);
    }
    assert.ok(fake.names.every((name) => /^7_\d+\.bin$/.test(name)));
    for (const bytes of fake.stored.values()) {
      assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'DBX1');
    }
    assert.deepEqual(await fake.rebuild(file.size), await bytesOf(file));
  });
});
