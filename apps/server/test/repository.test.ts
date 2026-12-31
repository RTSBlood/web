import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT } from '../src/config.ts';

/** Fichiers qui contiennent, ou pourraient contenir, un secret de l'installation. */
const PRIVATE_FILES = ['.env', '.env.local', 'disbox_master_key.txt', 'master-key', 'session-secret', 'data/disbox.db', 'disbox.db'];

describe('fichiers privés de l’installation', () => {
  it('sont ignorés par Git, où qu’ils soient dans le dépôt', { skip: !existsSync(join(REPO_ROOT, '.git')) }, () => {
    const paths = [...PRIVATE_FILES, 'apps/server/master-key', 'apps/server/disbox_master_key'];
    const { stdout, status } = spawnSync('git', ['check-ignore', ...paths], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.deepEqual(stdout.trim().split('\n').toSorted(), paths.toSorted());
    assert.equal(status, 0);
  });

  it('n’entrent pas dans l’image Docker', () => {
    const ignored = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8').split(/\r?\n/);
    for (const pattern of ['.env', '.env.*', 'data', '**/disbox_master_key*', '**/master-key', '**/session-secret', '**/*.db*']) {
      assert.ok(ignored.includes(pattern), pattern);
    }
  });

  it('ont, dans l’exemple Compose, une clé maîtresse rangée hors du dépôt', () => {
    const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    const [, file] = /^# {5}file: (\S+)$/m.exec(compose) ?? [];
    assert.ok(file, 'exemple de secret présent');
    assert.match(file, /^\.\.\/|^\//);
  });
});
