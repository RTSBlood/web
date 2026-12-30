import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DiscordWebhookClient, parseWebhookUrl, type FileEntry, type IntegrityReport } from '@disbox/shared';
import { CdnAddressError, fetchFromCdn, isCdnUrl } from '../src/cdn.ts';
import { downloadBackup, formatManifest } from '../src/backup.ts';
import { FakeDiscord } from './fake-discord.ts';
import { WEBHOOK_ID, WEBHOOK_TOKEN, createDrive, startServer } from './helpers.ts';

const CDN = 'https://cdn.discordapp.com/attachments/1/2/x.bin?ex=1';
const MEDIA = 'https://media.discordapp.net/attachments/1/2/x.bin?ex=1';

/** Répond selon la table, et garde la trace des requêtes. */
function scripted(responses: Record<string, () => Response>) {
  const requests: { url: string; range: string | null }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, range: new Headers(init?.headers).get('range') });
    assert.equal(init?.redirect, 'manual');
    return Promise.resolve(responses[url]?.() ?? new Response('absent', { status: 404 }));
  };
  return { requests, fetchImpl };
}
const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });

describe('requêtes vers le CDN', () => {
  it('n’accepte que les hôtes prévus, en HTTPS, sans port ni identifiants', () => {
    for (const url of [CDN, MEDIA, 'https://cdn.discordapp.com:443/x']) {
      assert.equal(isCdnUrl(url), true, url);
    }
    for (const url of [
      'http://cdn.discordapp.com/x',
      'https://cdn.discordapp.com:8443/x',
      'https://disbox.example/x',
      'https://cdn.discordapp.com.example/x',
      'https://utilisateur@cdn.discordapp.com/x',
      'ftp://cdn.discordapp.com/x',
      'pas une adresse',
      '',
    ]) {
      assert.equal(isCdnUrl(url), false, url);
    }
  });

  it('suit une redirection entre les hôtes prévus, avec la même plage demandée', async () => {
    const { requests, fetchImpl } = scripted({ [CDN]: redirectTo(MEDIA), [MEDIA]: () => new Response('contenu') });
    const response = await fetchFromCdn(fetchImpl, CDN, { headers: { range: 'bytes=0-6' } });
    assert.equal(await response.text(), 'contenu');
    assert.deepEqual(requests, [
      { url: CDN, range: 'bytes=0-6' },
      { url: MEDIA, range: 'bytes=0-6' },
    ]);
  });

  it('suit une redirection relative', async () => {
    const { fetchImpl } = scripted({ [CDN]: redirectTo('/ailleurs.bin'), 'https://cdn.discordapp.com/ailleurs.bin': () => new Response('contenu') });
    assert.equal(await (await fetchFromCdn(fetchImpl, CDN)).text(), 'contenu');
  });

  it('refuse une redirection vers une autre adresse, sans la demander', async () => {
    for (const location of ['https://disbox.example/x', 'http://cdn.discordapp.com/x', 'https://127.0.0.1/x', 'https://cdn.discordapp.com:8443/x']) {
      const { requests, fetchImpl } = scripted({ [CDN]: redirectTo(location) });
      await assert.rejects(fetchFromCdn(fetchImpl, CDN), CdnAddressError, location);
      assert.equal(requests.length, 1, location);
    }
    const { requests, fetchImpl } = scripted({});
    await assert.rejects(fetchFromCdn(fetchImpl, 'https://disbox.example/x'), CdnAddressError);
    assert.equal(requests.length, 0);
  });

  it('s’arrête après trois redirections', async () => {
    const { requests, fetchImpl } = scripted({ [CDN]: redirectTo(MEDIA), [MEDIA]: redirectTo(CDN) });
    await assert.rejects(fetchFromCdn(fetchImpl, CDN), /redirections/);
    assert.equal(requests.length, 4);
  });

  it('s’applique au téléchargement d’une sauvegarde', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const webhook = parseWebhookUrl(discord.url);
    assert.ok(webhook);
    const { id, sha256 } = discord.attach(new Uint8Array(3));
    const attachment = discord.message(id)?.attachments[0];
    assert.ok(attachment);
    const manifest = discord.post(
      formatManifest({
        format: 'disbox-backup',
        version: 1,
        createdAt: '2026-12-20T12:00:00.000Z',
        app: '3.1.0',
        schema: 9,
        size: 3,
        sha256,
        parts: [{ m: id, s: 3, h: sha256 }],
        previous: null,
      }),
    );
    const download = () => downloadBackup(new DiscordWebhookClient(webhook, { fetch: discord.fetch }), discord.fetch, manifest);
    assert.equal((await download()).data.length, 3);
    attachment.url = attachment.url.replace('https:', 'http:');
    await assert.rejects(download(), /Pièce jointe de sauvegarde introuvable/);
  });

  it('s’applique au téléchargement et à la vérification d’intégrité', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const bytes = new TextEncoder().encode('contenu');
    const { id, sha256 } = discord.attach(bytes);
    const fetched: string[] = [];
    let redirect = false;
    const server = await startServer({
      sleep: () => Promise.resolve(),
      fetch: (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        fetched.push(url);
        return redirect && url.startsWith('https://cdn.') ? Promise.resolve(redirectTo('https://disbox.example/x')()) : discord.fetch(input, init);
      },
    });
    try {
      await server.login();
      const driveId = await createDrive(server);
      const base = `/api/drives/${driveId}`;
      await server.request(base, { method: 'PATCH', json: { encryptContent: false } });
      const created = await server.request(`${base}/files`, { method: 'POST', json: { parentId: null, name: 'a.bin', type: 'file', status: 'uploading' } });
      const { file } = (await created.json()) as { file: FileEntry };
      const chunks = [{ messageId: id, size: bytes.length, sha256 }];
      assert.equal((await server.request(`${base}/files/${file.id}`, { method: 'PATCH', json: { chunks, size: bytes.length, status: 'complete' } })).status, 200);
      const reasons = async (): Promise<string[]> => {
        await server.request(`${base}/integrity`, { method: 'POST', json: { deep: true } });
        await server.integrity.idle(driveId);
        const { report } = (await (await server.request(`${base}/integrity`)).json()) as { report: IntegrityReport };
        return report.problems.map((problem) => problem.reason);
      };
      assert.deepEqual(await reasons(), []);

      const attachment = discord.message(id)?.attachments[0];
      assert.ok(attachment);
      const { url } = attachment;
      attachment.url = url.replace('https:', 'http:');
      assert.equal((await server.request(`${base}/files/${file.id}/download`)).status, 502);
      assert.deepEqual(await reasons(), ['unexpected-host']);

      attachment.url = url;
      redirect = true;
      const cdnRequests = (): number => fetched.filter((address) => address.startsWith('https://cdn.')).length;
      const before = cdnRequests();
      await assert.rejects((await server.request(`${base}/files/${file.id}/download`)).arrayBuffer());
      assert.equal(cdnRequests() - before, 1, 'sans nouvelle tentative');
      assert.deepEqual(await reasons(), ['unexpected-host']);
      assert.deepEqual(fetched.filter((address) => !/^https:\/\/(discord\.com|cdn\.discordapp\.com)\//.test(address)), []);
    } finally {
      await server.close();
    }
  });
});
