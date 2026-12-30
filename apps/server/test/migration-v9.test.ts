import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { openDatabase } from '../src/db.ts';
import { assertFixtureContent, encryptedFixtureFile } from './encrypted-fixture.ts';
import { startServer, testKeys } from './helpers.ts';

describe('base chiffrée de Disbox 3.0 (schéma 8)', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('s’ouvre avec sa clé maîtresse et rend le même contenu', async () => {
    const { path } = encryptedFixtureFile(dirs);
    const server = await startServer({ store: openDatabase(path, { keys: testKeys() }) });
    try {
      await server.login();
      await assertFixtureContent(server);
    } finally {
      await server.close();
    }
  });
});
