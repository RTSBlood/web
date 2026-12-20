import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sha256Hex, type DiscordMessage, type DiscordWebhookClient, type FileDetail, type FileEntry } from '@disbox/shared';
import type { Api } from '../src/api.ts';
import { buildTree } from '../src/lib/tree.ts';
import { downloadFolder, folderSummary, planFolderDownload, sameContent } from '../src/transfers/folder-download.ts';
import type { TaskContext } from '../src/transfers/store.ts';

/** Faux dossier local : l'écriture d'un fichier n'est visible qu'à `close()`, comme dans Chromium. */
class MemoryDirectory {
  readonly directories = new Map<string, MemoryDirectory>();
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  aborted = 0;

  getDirectoryHandle(name: string, options: { create?: boolean } = {}): Promise<MemoryDirectory> {
    let directory = this.directories.get(name);
    if (!directory) {
      if (!options.create) {
        return Promise.reject(new DOMException('absent', 'NotFoundError'));
      }
      directory = new MemoryDirectory();
      this.directories.set(name, directory);
    }
    return Promise.resolve(directory);
  }

  getFileHandle(name: string, options: { create?: boolean } = {}) {
    if (!this.files.has(name) && !options.create) {
      return Promise.reject(new DOMException('absent', 'NotFoundError'));
    }
    const { files } = this;
    const commit = (bytes: Uint8Array<ArrayBuffer>): void => {
      files.set(name, bytes);
    };
    const onAbort = (): void => {
      this.aborted += 1;
    };
    return Promise.resolve({
      getFile: () => Promise.resolve(new File([files.get(name) ?? new Uint8Array()], name)),
      createWritable: () => {
        const parts: Uint8Array[] = [];
        return Promise.resolve({
          write: (bytes: Uint8Array) => {
            parts.push(bytes.slice());
            return Promise.resolve();
          },
          close: () => {
            commit(new Uint8Array(Buffer.concat(parts)));
            return Promise.resolve();
          },
          abort: () => {
            onAbort();
            return Promise.resolve();
          },
        });
      },
    });
  }

  /** Arborescence lisible : chemin → contenu (ou « / » pour un dossier). */
  dump(prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, directory] of this.directories) {
      out[`${prefix}${name}/`] = '/';
      Object.assign(out, directory.dump(`${prefix}${name}/`));
    }
    for (const [name, bytes] of this.files) {
      out[`${prefix}${name}`] = new TextDecoder().decode(bytes);
    }
    return out;
  }
}

const entry = (id: number, parentId: number | null, name: string, type: 'file' | 'directory', size = 0, status = 'complete'): FileEntry =>
  ({ id, parentId, name, type, size, status, createdAt: '2026-01-01', updatedAt: '2026-01-01' }) as FileEntry;

const CONTENT = new Map<number, string>([
  [3, 'contenu de a'],
  [4, 'contenu de b, plus long'],
  [5, 'homonyme'],
  [8, 'à la racine'],
]);

const FILES: FileEntry[] = [
  entry(1, null, 'Projets', 'directory'),
  entry(2, 1, 'Sous: dossier', 'directory'),
  entry(3, 1, 'a?.txt', 'file', CONTENT.get(3)?.length),
  entry(4, 2, 'b.txt', 'file', CONTENT.get(4)?.length),
  entry(5, 1, 'A_.TXT', 'file', CONTENT.get(5)?.length),
  entry(6, 1, 'Vide', 'directory'),
  entry(7, 1, 'inachevé.bin', 'file', 10, 'uploading'),
  entry(8, null, 'racine.txt', 'file', 11),
];

async function detailOf(id: number): Promise<FileDetail> {
  const bytes = new TextEncoder().encode(CONTENT.get(id) ?? '');
  const sha = await sha256Hex(bytes);
  const file = FILES.find((item) => item.id === id) as FileEntry;
  return {
    ...file,
    size: bytes.length,
    encryption: null,
    source: null,
    chunks: [{ messageId: String(1_600_000_000_000_000_000n + BigInt(id)), size: bytes.length, sha256: sha, offset: 0, plainSize: bytes.length, plainSha256: sha }],
  };
}

function setup(failing = new Set<number>()) {
  const api = { file: (_driveId: string, id: number) => detailOf(id), fileKey: () => Promise.resolve(null) } as unknown as Api;
  const client = {
    getMessage: (messageId: string): Promise<DiscordMessage> => {
      const id = Number(BigInt(messageId) - 1_600_000_000_000_000_000n);
      if (failing.has(id)) {
        return Promise.reject(new Error('Message introuvable sur Discord'));
      }
      const size = new TextEncoder().encode(CONTENT.get(id) ?? '').length;
      return Promise.resolve({ id: messageId, attachments: [{ id: '1', filename: 'x', size, url: `https://cdn.discordapp.com/a/${id}` }] });
    },
  } as unknown as DiscordWebhookClient;
  const notes: (string | null)[] = [];
  let last = { done: 0, total: 0 };
  const context: TaskContext = {
    signal: new AbortController().signal,
    progress: (done, total) => {
      last = { done, total };
    },
    note: (detail) => notes.push(detail),
    bindFile() {},
  };
  return { deps: { api, driveId: 'disque', client: () => Promise.resolve(client) }, context, notes, progress: () => last };
}

describe('téléchargement de dossiers', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (input) => {
      const id = Number(String(input instanceof Request ? input.url : input).split('/').at(-1));
      return Promise.resolve(new Response(CONTENT.get(id) ?? ''));
    };
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('planifie l’arborescence avec des noms compatibles Windows', () => {
    const tree = buildTree(FILES);
    const plan = planFolderDownload(tree, [FILES[0] as FileEntry, FILES[3] as FileEntry]);
    assert.deepEqual(plan.directories, [['Projets'], ['Projets', 'Sous_ dossier'], ['Projets', 'Vide']]);
    assert.deepEqual(
      plan.files.map((file) => file.path.join('/')),
      ['Projets/Sous_ dossier/b.txt', 'Projets/a_.txt', 'Projets/A_ (1).TXT'],
      'b.txt sélectionné deux fois (lui-même et via son dossier) : une seule copie',
    );
    assert.equal(plan.incomplete, 1);
  });

  it('recrée les dossiers, vides compris, et télécharge chaque fichier', async () => {
    const tree = buildTree(FILES);
    const target = new MemoryDirectory();
    const { deps, context, progress } = setup();
    const plan = planFolderDownload(tree, [FILES[0] as FileEntry, FILES[7] as FileEntry]);
    const result = await downloadFolder(deps, target as unknown as FileSystemDirectoryHandle, plan, { verify: false }, context);
    assert.deepEqual(target.dump(), {
      'Projets/': '/',
      'Projets/Sous_ dossier/': '/',
      'Projets/Sous_ dossier/b.txt': 'contenu de b, plus long',
      'Projets/Vide/': '/',
      'Projets/a_.txt': 'contenu de a',
      'Projets/A_ (1).TXT': 'homonyme',
      'racine.txt': 'à la racine',
    });
    assert.equal(result.downloaded, 4);
    assert.deepEqual(progress(), { done: plan.totalBytes, total: plan.totalBytes });
    assert.equal(folderSummary(result), '4 fichiers téléchargés, 1 envoi inachevé ignoré.');
  });

  it('reprend : ignore les fichiers complets, retélécharge ceux qui diffèrent quand on vérifie', async () => {
    const tree = buildTree(FILES);
    const plan = planFolderDownload(tree, [FILES[0] as FileEntry]);
    const target = new MemoryDirectory();
    const projets = await target.getDirectoryHandle('Projets', { create: true });
    projets.files.set('a_.txt', new TextEncoder().encode('contenu de a'));
    projets.files.set('A_ (1).TXT', new TextEncoder().encode('HOMONYME')); // même taille, autre contenu
    const first = await downloadFolder(setup().deps, target as unknown as FileSystemDirectoryHandle, plan, { verify: false }, setup().context);
    assert.equal(first.present, 2);
    assert.equal(first.downloaded, 1);
    assert.equal(new TextDecoder().decode(projets.files.get('A_ (1).TXT')), 'HOMONYME', 'sans vérification, la taille suffit');

    const second = await downloadFolder(setup().deps, target as unknown as FileSystemDirectoryHandle, plan, { verify: true }, setup().context);
    assert.equal(second.present, 2);
    assert.equal(second.downloaded, 1);
    assert.equal(new TextDecoder().decode(projets.files.get('A_ (1).TXT')), 'homonyme', 'contenu différent : retéléchargé');
  });

  it('continue après un fichier en échec et le signale dans le bilan', async () => {
    const tree = buildTree(FILES);
    const plan = planFolderDownload(tree, [FILES[0] as FileEntry]);
    const target = new MemoryDirectory();
    const { deps, context } = setup(new Set([3]));
    const result = await downloadFolder(deps, target as unknown as FileSystemDirectoryHandle, plan, { verify: false }, context);
    assert.equal(result.downloaded, 2);
    assert.equal(result.failed.length, 1);
    assert.match(folderSummary(result), /2 fichiers téléchargés, 1 en échec.*Échecs : Projets\/a_\.txt \(Message introuvable sur Discord\)/);
    const projets = target.directories.get('Projets');
    assert.equal(projets?.files.has('a_.txt'), false, 'aucun fichier partiel');
  });

  it('compare le contenu morceau par morceau', async () => {
    const detail = await detailOf(3);
    assert.equal(await sameContent(new File(['contenu de a'], 'a'), detail), true);
    assert.equal(await sameContent(new File(['contenu de A'], 'a'), detail), false);
    assert.equal(await sameContent(new File(['court'], 'a'), detail), false);
    assert.equal(await sameContent(new File(['contenu de a'], 'a'), { ...detail, chunks: [{ messageId: '1' }] }), false, 'ancien fichier invérifiable');
  });
});
