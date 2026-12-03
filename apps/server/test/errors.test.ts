import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startServer, type TestServer } from './helpers.ts';

const errorCode = async (response: Response): Promise<string> =>
  ((await response.json()) as { error: { code: string } }).error.code;

describe('API : erreurs du client', () => {
  let server: TestServer;
  let webDir: string;

  before(async () => {
    webDir = mkdtempSync(join(tmpdir(), 'disbox-web-'));
    mkdirSync(join(webDir, 'assets'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Disbox</title>');
    server = await startServer({ config: { webDir } });
    await server.login();
  });
  after(async () => {
    await server.close();
    rmSync(webDir, { recursive: true, force: true });
  });

  it('répond 404 pour un fichier de l’interface absent (onglet resté sur une ancienne version)', async () => {
    const response = await server.request('/assets/index-ancien.js');
    assert.equal(response.status, 404);
    assert.equal(await errorCode(response), 'NOT_FOUND');
  });

  it('répond 400 à une adresse mal encodée', async () => {
    for (const path of ['/%E0%A4%A', '/api/drives/%E0%A4%A']) {
      const response = await server.request(path);
      assert.equal(response.status, 400, path);
      assert.equal(await errorCode(response), 'VALIDATION');
    }
  });

  it('répond 415 à un corps JSON dans un jeu de caractères non géré', async () => {
    const response = await server.request('/api/drives', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=latin1' },
      body: '{}',
    });
    assert.equal(response.status, 415);
    assert.equal(await errorCode(response), 'UNSUPPORTED_MEDIA_TYPE');
  });

  it('ne lit que de petits corps tant que la session n’est pas ouverte', async () => {
    const login = await server.request('/api/session', { method: 'POST', json: { password: 'x'.repeat(64 * 1024) } });
    assert.equal(login.status, 413);
    assert.equal(await errorCode(login), 'PAYLOAD_TOO_LARGE');
    const anonymous = await server.request('/api/drives', {
      method: 'POST',
      headers: { cookie: 'autre=1' },
      json: { webhookUrl: 'x', remplissage: 'x'.repeat(1024 * 1024) },
    });
    assert.equal(anonymous.status, 401);
  });
});
