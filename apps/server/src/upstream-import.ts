/**
 * Copie dans un disque l'arborescence d'une instance de Disbox d'origine (outil `import:upstream`).
 * Les fichiers restent sur Discord : seules les métadonnées sont copiées.
 */
import type { DatabaseSync } from 'node:sqlite';
import { nextAvailableName, parseChunkList } from '@disbox/shared';
import type { FieldCipher } from './crypto/envelope.ts';
import { normalizeLegacyRows, type LegacyRow, type NormalizedRow } from './db.ts';
import { DrivesRepo } from './drives-repo.ts';
import { FilesRepo, citedMessageIds } from './files-repo.ts';
import { rollback } from './transaction.ts';

export interface UpstreamImport {
  /** Éléments créés (fichiers et dossiers). */
  readonly imported: number;
  /** Fichiers ignorés parce que déjà présents dans le disque (import précédent). */
  readonly skipped: number;
  /** Dossier créé à la racine du disque, ou `null` si rien n'était nouveau. */
  readonly folderName: string | null;
}

function messagesOf(row: NormalizedRow): string[] {
  try {
    return parseChunkList(row.content).chunks.map((chunk) => chunk.messageId);
  } catch {
    return [];
  }
}

/**
 * Importe les lignes dans un dossier « Import Disbox <date> » du disque, en une transaction. Un
 * fichier dont un message est déjà cité par le disque vient d'un import précédent : il est ignoré,
 * car deux copies partageraient les mêmes messages Discord. Seuls les dossiers qui mènent à un
 * fichier nouveau sont alors recréés.
 */
export async function importUpstreamRows(
  db: DatabaseSync,
  cipher: FieldCipher,
  webhookUrl: string,
  driveId: string,
  rows: readonly LegacyRow[],
  now: string,
): Promise<UpstreamImport> {
  const normalized = normalizeLegacyRows(rows, now);
  const files = new FilesRepo(db, cipher);
  const drives = new DrivesRepo(db, files, cipher);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM drives WHERE id = ?').get(driveId) === undefined) {
      await drives.create({ webhookUrl, name: 'Disbox importé' });
    }
    const known = citedMessageIds(db, cipher, driveId);
    let kept = normalized.filter((row) => row.type !== 'file' || !messagesOf(row).some((id) => known.has(id)));
    const fileCount = (list: readonly NormalizedRow[]): number => list.filter((row) => row.type === 'file').length;
    const skipped = fileCount(normalized) - fileCount(kept);
    if (skipped > 0) {
      const byId = new Map(normalized.map((row) => [row.id, row]));
      const needed = new Set<number>();
      for (const row of kept) {
        for (let parent = row.type === 'file' ? row.parentId : null; parent !== null && !needed.has(parent); ) {
          needed.add(parent);
          parent = byId.get(parent)?.parentId ?? null;
        }
      }
      kept = kept.filter((row) => row.type === 'file' || needed.has(row.id));
    }
    if (kept.length === 0) {
      db.exec('COMMIT');
      return { imported: 0, skipped, folderName: null };
    }

    const folderName = nextAvailableName(`Import Disbox ${now.slice(0, 10)}`, files.namesIn(driveId, null));
    const folderId = files.insert(driveId, { parentId: null, name: folderName, type: 'directory', createdAt: now });
    const ids = new Map<number, number>();
    for (const row of kept) {
      const parentId = row.parentId === null ? folderId : (ids.get(row.parentId) ?? folderId);
      const id = files.insert(driveId, {
        parentId,
        name: row.name,
        type: row.type,
        size: row.size,
        content: row.content,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
      ids.set(row.id, id);
    }
    db.exec('COMMIT');
    return { imported: kept.length, skipped, folderName };
  } catch (error) {
    rollback(db);
    throw error;
  }
}
