import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { driveIdFor } from '@disbox/shared';
import { FilesRepo } from '../src/files-repo.ts';
import { importUpstreamRows } from '../src/upstream-import.ts';
import { WEBHOOK_URL, memoryStore } from './helpers.ts';

const AT = '2025-03-01T08:00:00.000Z';

/** Arborescence telle que la renvoie une instance de Disbox d'origine (aplatie). */
function upstreamRows(driveId: string, extra: readonly { id: number; parent: number | null; name: string; messages: string[] }[] = []) {
  const file = (id: number, parent: number | null, name: string, messages: string[]) => ({
    id,
    user_id: driveId,
    parent_id: parent,
    name,
    type: 'file',
    size: messages.length * 10,
    content: JSON.stringify(messages),
    created_at: AT,
    updated_at: AT,
  });
  return [
    { id: 1, user_id: driveId, parent_id: null, name: 'Photos', type: 'directory', size: null, content: null, created_at: AT, updated_at: AT },
    { id: 2, user_id: driveId, parent_id: 1, name: 'Vacances', type: 'directory', size: null, content: null, created_at: AT, updated_at: AT },
    file(3, 2, 'plage.jpg', ['1100000000000000001', '1100000000000000002']),
    file(4, null, 'notes.txt', ['1100000000000000003']),
    ...extra.map((row) => file(row.id, row.parent, row.name, row.messages)),
  ];
}

describe('import depuis une instance de Disbox d’origine', () => {
  it('n’importe une seconde fois que les fichiers nouveaux, sans dupliquer les messages Discord', async () => {
    const { db, cipher } = memoryStore();
    try {
      const driveId = await driveIdFor(WEBHOOK_URL);
      const files = new FilesRepo(db, cipher);
      const first = await importUpstreamRows(db, cipher, WEBHOOK_URL, driveId, upstreamRows(driveId), AT);
      assert.deepEqual(first, { imported: 4, skipped: 0, folderName: 'Import Disbox 2025-03-01' });

      const again = await importUpstreamRows(db, cipher, WEBHOOK_URL, driveId, upstreamRows(driveId), AT);
      assert.deepEqual(again, { imported: 0, skipped: 2, folderName: null });
      assert.equal(files.list(driveId).length, 5, 'rien de créé');

      // Un fichier ajouté depuis sur l'ancienne instance : seul lui et son chemin sont créés.
      const later = upstreamRows(driveId, [{ id: 5, parent: 2, name: 'coucher.jpg', messages: ['1100000000000000004'] }]);
      const third = await importUpstreamRows(db, cipher, WEBHOOK_URL, driveId, later, AT);
      assert.deepEqual(third, { imported: 3, skipped: 2, folderName: 'Import Disbox 2025-03-01 (1)' });
      const names = files.list(driveId).map((entry) => entry.name).toSorted();
      assert.deepEqual(names, ['Import Disbox 2025-03-01', 'Import Disbox 2025-03-01 (1)', 'Photos', 'Photos', 'Vacances', 'Vacances', 'coucher.jpg', 'notes.txt', 'plage.jpg']);

      const messages = files
        .list(driveId)
        .filter((entry) => entry.type === 'file')
        .flatMap((entry) => files.detail(driveId, entry.id).chunks.map((chunk) => chunk.messageId));
      assert.equal(new Set(messages).size, messages.length, 'aucun message cité deux fois');
    } finally {
      db.close();
    }
  });
});
