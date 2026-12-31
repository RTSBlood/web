import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DiscordError, DiscordWebhookClient, type RetryEvent, type WebhookClientOptions } from '../src/discord.ts';
import type { Webhook } from '../src/webhook.ts';

const WEBHOOK: Webhook = { id: '1', token: 't', url: 'https://discord.com/api/webhooks/1/t' };

type Responder = (url: string, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Client branché sur une horloge virtuelle : les attentes avancent le temps sans dormir. */
function setup(responders: Responder[], options: WebhookClientOptions = {}) {
  let clock = 0;
  const waits: number[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const retries: RetryEvent[] = [];
  const client = new DiscordWebhookClient(WEBHOOK, {
    ...options,
    now: () => clock,
    random: () => 1,
    sleep: (ms) => {
      if (ms > 0) {
        waits.push(ms);
        clock += ms;
      }
      return Promise.resolve();
    },
    onRetry: (event) => retries.push(event),
    fetch: (input, init = {}) => {
      const responder = responders.shift();
      if (!responder) {
        throw new Error('requête inattendue');
      }
      const url = input instanceof Request ? input.url : String(input);
      calls.push({ url, init });
      return Promise.resolve(responder(url, init));
    },
  });
  return { client, waits, calls, retries };
}

const message = { id: '999999999999999999', attachments: [{ id: '1', filename: 'f', size: 3, url: 'https://cdn.discordapp.com/x' }] };

describe('DiscordWebhookClient', () => {
  it('n’appelle Discord qu’avec un vrai identifiant de message', async () => {
    const { client, calls } = setup([]);
    for (const id of ['', '1', 'message', '9'.repeat(16), '9'.repeat(21), ' 999999999999999999', '999999999999999999\n', '999999999999999999/1']) {
      await assert.rejects(client.getMessage(id), { kind: 'invalid-message-id' }, JSON.stringify(id));
      await assert.rejects(client.deleteMessage(id), { kind: 'invalid-message-id' }, JSON.stringify(id));
    }
    assert.deepEqual(calls, [], 'aucune requête émise');
  });

  it("utilise l'API v10 et envoie le morceau en multipart", async () => {
    const { client, calls } = setup([() => json(message)]);
    const result = await client.sendFile('42_0', new Blob(['abc']));
    assert.equal(result.id, message.id);
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.url, 'https://discord.com/api/v10/webhooks/1/t?wait=true');
    assert.equal(call.init.method, 'POST');
    const form = call.init.body;
    assert.ok(form instanceof FormData);
    const payload = form.get('payload_json');
    assert.equal(typeof payload, 'string');
    const parsed = JSON.parse(payload as string) as { attachments: { filename: string }[] };
    assert.equal(parsed.attachments[0]?.filename, '42_0');
    assert.ok(form.get('files[0]') instanceof Blob);
  });

  it('attend retry_after (en secondes) après une 429 puis réessaie', async () => {
    const { client, waits, retries } = setup([
      () => json({ message: 'You are being rate limited.', retry_after: 1.5, global: false }, 429),
      () => json(message),
    ]);
    await client.getMessage(message.id);
    assert.deepEqual(waits, [1550]);
    assert.equal(retries[0]?.reason, 'rate-limit');
  });

  it('attend la réinitialisation du seau quand il ne reste plus de requêtes', async () => {
    const headers = { 'x-ratelimit-bucket': 'abc', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '2' };
    const { client, waits } = setup([() => json(message, 200, headers), () => json(message)]);
    await client.getMessage(message.id);
    await client.getMessage(message.id);
    assert.deepEqual(waits, [2000]);
  });

  it('une limite globale bloque aussi les autres routes', async () => {
    const { client, waits } = setup(
      [
        () => json({ retry_after: 3, global: true }, 429, { 'x-ratelimit-global': 'true' }),
        () => new Response(null, { status: 204 }),
      ],
      { maxRateLimitRetries: 0 },
    );
    await assert.rejects(client.getMessage(message.id), { kind: 'rate-limited' });
    assert.deepEqual(waits, []);
    await client.deleteMessage(message.id);
    assert.deepEqual(waits, [3050]);
  });

  it('réessaie les erreurs 5xx et réseau avec un délai croissant', async () => {
    const { client, waits, retries } = setup([
      () => new Response('oups', { status: 502 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => json(message),
    ]);
    await client.getMessage(message.id);
    assert.deepEqual(waits, [500, 1000]);
    assert.deepEqual(
      retries.map((event) => event.reason),
      ['server', 'network'],
    );
  });

  it('abandonne après le nombre maximal de tentatives', async () => {
    const failing = () => new Response('panne', { status: 503 });
    const { client } = setup(Array.from({ length: 6 }, () => failing));
    await assert.rejects(client.getMessage(message.id), (error: unknown) => {
      assert.ok(error instanceof DiscordError);
      assert.equal(error.kind, 'http');
      assert.equal(error.status, 503);
      return true;
    });
  });

  it('signale un morceau trop gros sans réessayer', async () => {
    const { client, calls } = setup([() => json({ message: 'Request entity too large', code: 40005 }, 413)]);
    await assert.rejects(client.sendFile('x', new Blob(['x'])), { kind: 'payload-too-large' });
    assert.equal(calls.length, 1);
  });

  it('reconnaît un webhook supprimé', async () => {
    const { client } = setup([() => json({ message: 'Unknown Webhook', code: 10015 }, 404)]);
    await assert.rejects(client.getInfo(), { kind: 'invalid-webhook' });
  });

  it('ignore la suppression d’un message déjà absent', async () => {
    const { client } = setup([() => json({ message: 'Unknown Message', code: 10008 }, 404)]);
    await client.deleteMessage(message.id);
  });

  it("s'arrête immédiatement si l'opération est annulée", async () => {
    const { client, calls } = setup([() => json(message)]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.getMessage(message.id, controller.signal), { name: 'AbortError' });
    assert.equal(calls.length, 0);
  });

  it('limite le nombre de tentatives d’un envoi quand on le demande', async () => {
    const cut = (): Response => {
      throw new TypeError('fetch failed');
    };
    const { client, calls } = setup([cut, cut, cut]);
    await assert.rejects(client.sendFile('x', new Blob(['x']), undefined, { maxAttempts: 2 }), { kind: 'network' });
    assert.equal(calls.length, 2);
  });
});

describe('DiscordWebhookClient sous concurrence', () => {
  /** Horloge virtuelle partagée ; les attentes s'exécutent dans l'ordre de leur échéance. */
  function concurrentSetup(respond: (index: number, at: number) => Response) {
    let clock = 0;
    const timeline: number[] = [];
    let index = 0;
    const sleepers: { until: number; resolve: () => void }[] = [];
    const client = new DiscordWebhookClient(WEBHOOK, {
      now: () => clock,
      random: () => 1,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          sleepers.push({ until: clock + ms, resolve });
        }),
      fetch: () => {
        timeline.push(clock);
        return Promise.resolve(respond(index++, clock));
      },
    });
    /** Avance l'horloge jusqu'à la prochaine échéance tant qu'il reste des attentes. */
    const drain = async (): Promise<void> => {
      for (let round = 0; round < 100; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (sleepers.length === 0) {
          return;
        }
        sleepers.sort((x, y) => x.until - y.until);
        const next = sleepers.shift();
        if (next) {
          clock = Math.max(clock, next.until);
          next.resolve();
        }
      }
    };
    return { client, timeline, drain };
  }

  it('réserve les requêtes du seau : un seul envoi part quand il en reste une', async () => {
    const bucket = (remaining: number) => ({
      'x-ratelimit-bucket': 'envois',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset-after': '2',
    });
    const { client, timeline, drain } = concurrentSetup((index) => json(message, 200, index === 0 ? bucket(1) : bucket(5)));
    await client.sendFile('a', new Blob(['a']));
    const sends = Promise.all([1, 2, 3].map((n) => client.sendFile(String(n), new Blob(['x']))));
    await drain();
    await sends;
    assert.equal(timeline.length, 4);
    assert.deepEqual(timeline.slice(1), [0, 2000, 2000], 'le 2e et le 3e attendent la réinitialisation du seau');
  });

  it('une 429 globale reçue par un envoi fait attendre tous les autres', async () => {
    const { client, timeline, drain } = concurrentSetup((index) =>
      index === 0 ? json({ retry_after: 3, global: true }, 429, { 'x-ratelimit-global': 'true' }) : json(message),
    );
    const first = client.sendFile('a', new Blob(['a']));
    await drain();
    const others = Promise.all([client.getMessage(message.id), client.sendFile('b', new Blob(['b']))]);
    await drain();
    await Promise.all([first, others]);
    assert.equal(timeline[0], 0);
    assert.ok(timeline.slice(1).every((at) => at >= 3050), `${timeline.join(', ')}`);
  });
});
