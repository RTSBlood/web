import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FileEntry } from '@disbox/shared';
import {
  ancestorsOf,
  buildTree,
  childrenOf,
  descendantsOf,
  folderOptions,
  isSameOrInside,
  pathOf,
  search,
  sortEntries,
} from '../src/lib/tree.ts';

let nextId = 1;
function entry(name: string, parentId: number | null, type: FileEntry['type'] = 'file', size = 0, updatedAt = '2026-01-01T00:00:00Z'): FileEntry {
  return { id: nextId++, parentId, name, type, size, status: 'complete', createdAt: updatedAt, updatedAt };
}

const docs = entry('Documents', null, 'directory');
const photos = entry('Photos', null, 'directory');
const ete = entry('Été 2026', photos.id, 'directory');
const report = entry('Rapport annuel.pdf', docs.id, 'file', 2048, '2026-03-01T00:00:00Z');
const invoice2 = entry('facture 2.pdf', docs.id, 'file', 10, '2026-02-01T00:00:00Z');
const invoice10 = entry('facture 10.pdf', docs.id, 'file', 5, '2026-04-01T00:00:00Z');
const beach = entry('plage.jpg', ete.id, 'file', 4096);
const orphan = entry('orphelin.txt', 999);
const tree = buildTree([docs, photos, ete, report, invoice2, invoice10, beach, orphan]);

describe('arbre du disque', () => {
  it('range les orphelins à la racine', () => {
    assert.deepEqual(
      childrenOf(tree, null).map((item) => item.name).toSorted(),
      ['Documents', 'orphelin.txt', 'Photos'].toSorted(),
    );
  });

  it('reconstitue ancêtres et chemins', () => {
    assert.deepEqual(ancestorsOf(tree, beach.id).map((item) => item.name), ['Photos', 'Été 2026']);
    assert.equal(pathOf(tree, beach.id), '/Photos/Été 2026/plage.jpg');
    assert.ok(isSameOrInside(tree, ete.id, photos.id));
    assert.ok(!isSameOrInside(tree, docs.id, photos.id));
  });

  it('résiste à un cycle dans les données', () => {
    const a: FileEntry = { ...entry('A', null, 'directory') };
    const b: FileEntry = { ...entry('B', a.id, 'directory') };
    const cyclic = buildTree([{ ...a, parentId: b.id }, b]);
    assert.ok(ancestorsOf(cyclic, a.id).length <= 1);
    assert.ok(descendantsOf(cyclic, a.id).length <= 1);
  });

  it('liste le contenu enfants d’abord, pour la suppression', () => {
    const order = descendantsOf(tree, photos.id).map((item) => item.name);
    assert.deepEqual(order, ['plage.jpg', 'Été 2026']);
  });

  it('exclut les dossiers déplacés et leur contenu des destinations', () => {
    const labels = folderOptions(tree, [photos.id]).map((option) => option.label);
    assert.deepEqual(labels, ['Mes fichiers (racine)', 'Documents']);
  });
});

describe('recherche', () => {
  it('ignore accents et casse', () => {
    assert.deepEqual(search(tree, 'ete').map((item) => item.name), ['Été 2026']);
    assert.deepEqual(search(tree, 'RAPPORT annuel').map((item) => item.name), ['Rapport annuel.pdf']);
  });

  it('filtre par extension avec ext:', () => {
    assert.deepEqual(
      search(tree, 'ext:pdf facture').map((item) => item.name).toSorted(),
      ['facture 10.pdf', 'facture 2.pdf'],
    );
    assert.deepEqual(search(tree, 'ext:.jpg').map((item) => item.name), ['plage.jpg']);
  });

  it('ne renvoie rien pour une requête vide', () => {
    assert.deepEqual(search(tree, '   '), []);
  });
});

describe('tri', () => {
  const entries = childrenOf(tree, docs.id);

  it('trie les noms de façon naturelle (2 avant 10)', () => {
    assert.deepEqual(sortEntries(entries, 'name', 'ascending').map((item) => item.name), [
      'facture 2.pdf',
      'facture 10.pdf',
      'Rapport annuel.pdf',
    ]);
  });

  it('trie par taille et par date, dans les deux sens', () => {
    assert.deepEqual(sortEntries(entries, 'size', 'descending').map((item) => item.size), [2048, 10, 5]);
    assert.deepEqual(sortEntries(entries, 'updatedAt', 'ascending').map((item) => item.name), [
      'facture 2.pdf',
      'Rapport annuel.pdf',
      'facture 10.pdf',
    ]);
  });

  it('garde les dossiers en tête et ne modifie pas la liste d’origine', () => {
    const mixed = [beach, ete];
    assert.deepEqual(sortEntries(mixed, 'name', 'descending').map((item) => item.type), ['directory', 'file']);
    assert.deepEqual(mixed, [beach, ete]);
  });
});

describe('mise à la corbeille', () => {
  it('ne met pas deux fois un élément déjà compris dans un dossier choisi', async () => {
    const { trashRoots } = await import('../src/transfers/remove.ts');
    const files = [
      { id: 1, parentId: null, name: 'A', type: 'directory' },
      { id: 2, parentId: 1, name: 'b.txt', type: 'file' },
      { id: 3, parentId: null, name: 'c.txt', type: 'file' },
    ] as FileEntry[];
    const tree = buildTree(files);
    assert.deepEqual(
      trashRoots(tree, files).map((entry) => entry.id),
      [1, 3],
    );
  });
});
