import assert from 'node:assert/strict';
import type { JsonWebKey } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriveSummary, FileDetail, FileEntry, TrashItem } from '@disbox/shared';
import type { TestServer } from './helpers.ts';
import { writeFixture } from './migration-helpers.ts';

interface ExpectedDrive extends DriveSummary {
  readonly webhookUrl: string;
  readonly files: readonly (FileDetail & { readonly key: string | null })[];
  readonly trash: readonly TrashItem[];
}

/** Contenu en clair de `v8-encrypted.sql`, relevé par la version qui a créé la base. */
export interface EncryptedFixture {
  readonly drives: readonly ExpectedDrive[];
  readonly passkey: { readonly id: string; readonly name: string; readonly privateKey: JsonWebKey };
  readonly backup: { readonly manifestId: string };
}

const FIXTURES = new URL('./fixtures/', import.meta.url);

export const ENCRYPTED_FIXTURE = JSON.parse(readFileSync(new URL('v8-encrypted.json', FIXTURES), 'utf8')) as EncryptedFixture;

/** Base chiffrée au schéma 8 (Disbox 3.0.0), recopiée dans un dossier de données temporaire. */
export function encryptedFixtureFile(dirs: string[]): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'disbox-v8-'));
  dirs.push(dir);
  const path = join(dir, 'disbox.db');
  writeFixture('v8-encrypted.sql', path);
  return { dir, path };
}

/** Sauvegarde de cette base au format 1, telle que Disbox 3.0.0 l'envoyait sur Discord. */
export function oldFormatBackup(): Buffer {
  return Buffer.from(readFileSync(new URL('v8-backup.txt', FIXTURES), 'utf8'), 'base64');
}

async function apiJson<T>(server: TestServer, path: string): Promise<T> {
  const response = await server.request(path);
  assert.equal(response.status, 200, `${path} : ${await response.clone().text()}`);
  return (await response.json()) as T;
}

/** Vérifie par l'API que disques, arborescence, noms, morceaux, clés et corbeille sont ceux de la fixture. */
export async function assertFixtureContent(server: TestServer): Promise<void> {
  const { drives } = await apiJson<{ drives: DriveSummary[] }>(server, '/api/drives');
  assert.deepEqual(
    drives.map(({ id, name, chunkSize, encryptContent, backupEnabled }) => ({ id, name, chunkSize, encryptContent, backupEnabled })),
    ENCRYPTED_FIXTURE.drives.map(({ id, name, chunkSize, encryptContent, backupEnabled }) => ({ id, name, chunkSize, encryptContent, backupEnabled })),
  );
  for (const expected of ENCRYPTED_FIXTURE.drives) {
    const base = `/api/drives/${expected.id}`;
    assert.equal((await apiJson<{ webhookUrl: string }>(server, `${base}/credentials`)).webhookUrl, expected.webhookUrl);
    const { files } = await apiJson<{ files: FileEntry[] }>(server, `${base}/files`);
    assert.deepEqual(files.map((file) => file.id), expected.files.map((file) => file.id));
    for (const { key, ...wanted } of expected.files) {
      const { file } = await apiJson<{ file: FileDetail }>(server, `${base}/files/${wanted.id}`);
      for (const [field, value] of Object.entries(wanted)) {
        assert.deepEqual(file[field as keyof FileDetail], value, `${field} de « ${wanted.name} »`);
      }
      assert.equal((await apiJson<{ key: string | null }>(server, `${base}/files/${wanted.id}/key`)).key, key, `clé de « ${wanted.name} »`);
    }
    const { items } = await apiJson<{ items: TrashItem[] }>(server, `${base}/trash`);
    assert.deepEqual(
      items.map(({ id, name, count, size, originalPath }) => ({ id, name, count, size, originalPath })),
      expected.trash.map(({ id, name, count, size, originalPath }) => ({ id, name, count, size, originalPath })),
    );
  }
}
