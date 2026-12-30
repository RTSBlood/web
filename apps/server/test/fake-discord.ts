import { createHash } from 'node:crypto';

interface StoredMessage {
  readonly id: string;
  readonly content: string;
  readonly attachments: { id: string; filename: string; size: number; url: string }[];
}

export interface FakeDiscordOptions {
  /** Taille maximale d'une pièce jointe (refus 413 au-delà). */
  readonly maxUpload?: number;
}

/**
 * Faux Discord en mémoire pour un webhook : envoi de messages et de pièces jointes, lecture,
 * suppression, informations et renommage du webhook, CDN avec prise en charge de `Range`.
 */
export class FakeDiscord {
  readonly messages = new Map<string, StoredMessage>();
  readonly files = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];
  name = 'Webhook';
  down = false;
  /** Latence de chaque réponse de l'API (ms). */
  latencyMs = 0;
  #next = 1_900_000_000_000_000_000n;
  readonly #webhookId: string;
  readonly #token: string;
  readonly #options: FakeDiscordOptions;

  constructor(webhookId: string, token: string, options: FakeDiscordOptions = {}) {
    this.#webhookId = webhookId;
    this.#token = token;
    this.#options = options;
  }

  get url(): string {
    return `https://discord.com/api/webhooks/${this.#webhookId}/${this.#token}`;
  }

  /** Message (contenu et pièces jointes) par identifiant. */
  message(id: string): StoredMessage | undefined {
    return this.messages.get(id);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input instanceof Request ? input.url : String(input), init);
    const url = new URL(request.url);
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }
    if (this.down) {
      return new Response('indisponible', { status: 503 });
    }
    if (url.hostname === 'cdn.discordapp.com') {
      const bytes = this.files.get(url.pathname);
      if (!bytes) {
        return new Response('absent', { status: 404 });
      }
      const range = /bytes=(\d+)-(\d+)/.exec(request.headers.get('range') ?? '');
      return range
        ? new Response(bytes.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 })
        : new Response(bytes.slice());
    }
    const base = `/api/v10/webhooks/${this.#webhookId}/${this.#token}`;
    if (!url.pathname.startsWith(base)) {
      return Response.json({ code: 10015, message: 'Unknown Webhook' }, { status: 404 });
    }
    const rest = url.pathname.slice(base.length);
    if (rest === '' && request.method === 'GET') {
      return Response.json({ id: this.#webhookId, name: this.name, channel_id: '42' });
    }
    if (rest === '' && request.method === 'PATCH') {
      const body = (await request.json()) as { name?: string };
      this.name = body.name ?? this.name;
      return Response.json({ id: this.#webhookId, name: this.name, channel_id: '42' });
    }
    if (rest === '' && request.method === 'POST') {
      const form = await request.formData();
      const raw = form.get('payload_json');
      const payload = JSON.parse(typeof raw === 'string' ? raw : '{}') as { content?: string };
      const id = String((this.#next += 1n));
      const attachments: StoredMessage['attachments'] = [];
      const file = form.get('files[0]');
      if (file instanceof Blob) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (this.#options.maxUpload !== undefined && bytes.length > this.#options.maxUpload) {
          return Response.json({ code: 40005, message: 'Request entity too large' }, { status: 413 });
        }
        const name = file instanceof File ? file.name : 'fichier.bin';
        const path = `/attachments/42/${id}/${name}`;
        this.files.set(path, bytes);
        attachments.push({ id, filename: name, size: bytes.length, url: `https://cdn.discordapp.com${path}?ex=1&is=2&hm=3` });
      }
      const message = { id, content: payload.content ?? '', attachments };
      this.messages.set(id, message);
      return Response.json(message);
    }
    const match = /^\/messages\/(\d+)$/.exec(rest);
    if (match?.[1]) {
      const message = this.messages.get(match[1]);
      if (!message) {
        return Response.json({ code: 10008, message: 'Unknown Message' }, { status: 404 });
      }
      if (request.method === 'DELETE') {
        this.messages.delete(match[1]);
        this.deleted.push(match[1]);
        return new Response(null, { status: 204 });
      }
      return Response.json(message);
    }
    return new Response('route inconnue', { status: 400 });
  };

  /** Ajoute directement un message texte (manifeste de sauvegarde). */
  post(content: string): string {
    const id = String((this.#next += 1n));
    this.messages.set(id, { id, content, attachments: [] });
    return id;
  }

  /** Ajoute directement une pièce jointe (tests d'intégrité). */
  attach(bytes: Uint8Array, filename = 'morceau.bin'): { id: string; sha256: string } {
    const id = String((this.#next += 1n));
    const path = `/attachments/42/${id}/${filename}`;
    this.files.set(path, bytes);
    this.messages.set(id, {
      id,
      content: '',
      attachments: [{ id, filename, size: bytes.length, url: `https://cdn.discordapp.com${path}?ex=1&is=2&hm=3` }],
    });
    return { id, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
}
