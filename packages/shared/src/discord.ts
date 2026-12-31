import { DISCORD_API_BASE } from './constants.ts';
import type { Webhook } from './webhook.ts';

export interface DiscordAttachment {
  readonly id: string;
  readonly filename: string;
  readonly size: number;
  readonly url: string;
}

export interface DiscordMessage {
  readonly id: string;
  /** Texte du message (manifeste de sauvegarde). */
  readonly content?: string;
  readonly attachments: readonly DiscordAttachment[];
}

export interface DiscordWebhookInfo {
  readonly id: string;
  readonly name: string | null;
  readonly channel_id: string;
  readonly guild_id?: string | null;
}

/** Identifiant Discord : 17 à 20 chiffres. */
export function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{17,20}$/.test(value);
}

export type DiscordErrorKind =
  | 'invalid-webhook'
  | 'payload-too-large'
  | 'unknown-message'
  | 'invalid-message-id'
  | 'rate-limited'
  | 'network'
  | 'timeout'
  | 'http';

const MESSAGES: Record<DiscordErrorKind, string> = {
  'invalid-webhook': 'Le webhook Discord est invalide ou a été supprimé.',
  'payload-too-large': 'Discord a refusé ce morceau : il dépasse la taille autorisée sur ce serveur.',
  'unknown-message': 'Message Discord introuvable : le morceau a peut-être été supprimé.',
  'invalid-message-id': 'Identifiant de message Discord invalide (17 à 20 chiffres attendus).',
  'rate-limited': 'Discord limite le débit et les nouvelles tentatives sont épuisées. Réessayez plus tard.',
  network: 'Impossible de joindre Discord. Vérifiez votre connexion.',
  timeout: 'Discord ne répond pas : délai dépassé.',
  http: 'Discord a renvoyé une erreur inattendue.',
};

export class DiscordError extends Error {
  readonly kind: DiscordErrorKind;
  readonly status: number | undefined;
  readonly code: number | undefined;

  constructor(kind: DiscordErrorKind, options: { status?: number; code?: number; detail?: string; cause?: unknown } = {}) {
    super(options.detail ? `${MESSAGES[kind]} (${options.detail})` : MESSAGES[kind], { cause: options.cause });
    this.name = 'DiscordError';
    this.kind = kind;
    this.status = options.status;
    this.code = options.code;
  }
}

export interface RetryEvent {
  readonly reason: 'rate-limit' | 'network' | 'server';
  readonly attempt: number;
  readonly waitMs: number;
}

export interface WebhookClientOptions {
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
  /** Tentatives maximales sur erreur réseau ou 5xx. */
  readonly maxAttempts?: number;
  /** Nombre maximal de réponses 429 tolérées pour une même requête. */
  readonly maxRateLimitRetries?: number;
  /** Délai par tentative pour les requêtes courtes. */
  readonly timeoutMs?: number;
  /** Délai par tentative pour un envoi de morceau. */
  readonly uploadTimeoutMs?: number;
  readonly onRetry?: (event: RetryEvent) => void;
}

type Route = 'info' | 'send' | 'get' | 'delete' | 'modify';

interface Bucket {
  remaining: number;
  resetAt: number;
}

interface RequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly body?: () => RequestInit['body'];
  readonly timeoutMs?: number;
  readonly maxAttempts?: number | undefined;
  readonly headers?: Record<string, string>;
}

export interface SendFileOptions {
  /**
   * Tentatives sur erreur réseau ou délai dépassé. Au-dessus du palier garanti, un envoi coupé
   * deux fois de suite peut signifier que Discord refuse la taille sans répondre.
   */
  readonly maxAttempts?: number;
}

/** Attente interruptible par un `AbortSignal`. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Chemin d'un message du webhook ; seul un identifiant bien formé entre dans une adresse. */
function messagePath(messageId: string): string {
  if (!isSnowflake(messageId)) {
    throw new DiscordError('invalid-message-id');
  }
  return `/messages/${messageId}`;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await response.json();
    return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readRateLimit(response: Response): Promise<{ waitMs: number; global: boolean }> {
  let global =
    response.headers.get('x-ratelimit-global') === 'true' || response.headers.get('x-ratelimit-scope') === 'global';
  const body = await readJson(response);
  let seconds = typeof body?.retry_after === 'number' ? body.retry_after : Number.NaN;
  if (body?.global === true) {
    global = true;
  }
  if (!Number.isFinite(seconds) && response.headers.has('retry-after')) {
    seconds = Number(response.headers.get('retry-after'));
  }
  if (!Number.isFinite(seconds) || seconds < 0) {
    // Corps non JSON (page Cloudflare, par exemple) : on temporise prudemment.
    seconds = 5;
  }
  return { waitMs: Math.ceil(seconds * 1000) + 50, global };
}

async function toDiscordError(response: Response): Promise<DiscordError> {
  const body = await readJson(response);
  const code = typeof body?.code === 'number' ? body.code : undefined;
  const status = response.status;
  if (status === 413 || code === 40005) {
    return new DiscordError('payload-too-large', { status, code });
  }
  if (status === 404 && code === 10008) {
    return new DiscordError('unknown-message', { status, code });
  }
  if (status === 401 || status === 403 || (status === 404 && code === 10015)) {
    return new DiscordError('invalid-webhook', { status, code });
  }
  const detail = typeof body?.message === 'string' ? `${status} : ${body.message}` : String(status);
  return new DiscordError('http', { status, code, detail });
}

/**
 * Client minimal d'un webhook Discord (API v10).
 * Respecte les seaux `X-RateLimit-Bucket`, la limite globale et `retry_after`, réessaie
 * les erreurs réseau et 5xx avec un délai exponentiel, et s'annule via `AbortSignal`.
 */
export class DiscordWebhookClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #maxAttempts: number;
  readonly #maxRateLimitRetries: number;
  readonly #timeoutMs: number;
  readonly #uploadTimeoutMs: number;
  readonly #onRetry: ((event: RetryEvent) => void) | undefined;
  readonly #routeBuckets = new Map<Route, string>();
  readonly #buckets = new Map<string, Bucket>();
  #globalUntil = 0;

  constructor(webhook: Webhook, options: WebhookClientOptions = {}) {
    this.#base = `${DISCORD_API_BASE}/webhooks/${webhook.id}/${webhook.token}`;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? abortableSleep;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#maxAttempts = options.maxAttempts ?? 6;
    this.#maxRateLimitRetries = options.maxRateLimitRetries ?? 20;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#uploadTimeoutMs = options.uploadTimeoutMs ?? 10 * 60_000;
    this.#onRetry = options.onRetry;
  }

  async getInfo(signal?: AbortSignal): Promise<DiscordWebhookInfo> {
    const response = await this.#request('info', 'GET', '', { signal });
    return (await response.json()) as DiscordWebhookInfo;
  }

  /** Envoie un morceau ; `?wait=true` renvoie le message créé avec sa pièce jointe. */
  async sendFile(filename: string, data: Blob, signal?: AbortSignal, options: SendFileOptions = {}): Promise<DiscordMessage> {
    const response = await this.#request('send', 'POST', '?wait=true', {
      signal,
      timeoutMs: this.#uploadTimeoutMs,
      maxAttempts: options.maxAttempts,
      body: () => {
        const form = new FormData();
        form.set('payload_json', JSON.stringify({ attachments: [{ id: 0, filename }] }));
        form.set('files[0]', data, filename);
        return form;
      },
    });
    return (await response.json()) as DiscordMessage;
  }

  /** Envoie un message texte (2 000 caractères au plus), sans mention possible. */
  async sendMessage(content: string, signal?: AbortSignal): Promise<DiscordMessage> {
    const response = await this.#request('send', 'POST', '?wait=true', {
      signal,
      body: () => {
        const form = new FormData();
        form.set('payload_json', JSON.stringify({ content, allowed_mentions: { parse: [] } }));
        return form;
      },
    });
    return (await response.json()) as DiscordMessage;
  }

  /** Renomme le webhook (80 caractères au plus ; ni « clyde » ni « discord »). */
  async rename(name: string, signal?: AbortSignal): Promise<void> {
    const response = await this.#request('modify', 'PATCH', '', {
      signal,
      body: () => JSON.stringify({ name }),
      headers: { 'content-type': 'application/json' },
    });
    await response.body?.cancel();
  }

  /** Relit un message : Discord y place une URL de CDN fraîchement signée. */
  async getMessage(messageId: string, signal?: AbortSignal): Promise<DiscordMessage> {
    const response = await this.#request('get', 'GET', messagePath(messageId), { signal });
    return (await response.json()) as DiscordMessage;
  }

  /** Supprime un message ; un message déjà absent n'est pas une erreur. */
  async deleteMessage(messageId: string, signal?: AbortSignal): Promise<void> {
    try {
      const response = await this.#request('delete', 'DELETE', messagePath(messageId), { signal });
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof DiscordError && error.kind === 'unknown-message') {
        return;
      }
      throw error;
    }
  }

  async #request(route: Route, method: string, path: string, options: RequestOptions): Promise<Response> {
    const { signal } = options;
    let failures = 0;
    let rateLimits = 0;
    for (;;) {
      signal?.throwIfAborted();
      // Vérification et réservation dans le même tour de boucle : des envois parallèles ne
      // peuvent pas consommer tous ensemble la dernière requête d'un seau.
      for (let wait = this.#delayFor(route); wait > 0; wait = this.#delayFor(route)) {
        await this.#sleep(wait, signal);
        signal?.throwIfAborted();
      }
      this.#consume(route);
      const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
      let response: Response;
      try {
        response = await this.#fetch(`${this.#base}${path}`, {
          method,
          ...(options.headers ? { headers: options.headers } : {}),
          body: options.body?.(),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason as Error;
        }
        failures += 1;
        if (failures >= (options.maxAttempts ?? this.#maxAttempts)) {
          throw new DiscordError(isTimeout(error) ? 'timeout' : 'network', { cause: error });
        }
        await this.#backoff('network', failures, signal);
        continue;
      }

      this.#learn(route, response.headers);
      if (response.ok) {
        return response;
      }
      if (response.status === 429) {
        rateLimits += 1;
        const { waitMs, global } = await readRateLimit(response);
        // On mémorise la limite avant d'abandonner : les requêtes suivantes doivent la respecter.
        this.#block(route, waitMs, global);
        if (rateLimits > this.#maxRateLimitRetries) {
          throw new DiscordError('rate-limited', { status: 429 });
        }
        this.#onRetry?.({ reason: 'rate-limit', attempt: rateLimits, waitMs });
        continue;
      }
      if (response.status >= 500) {
        failures += 1;
        await response.body?.cancel();
        if (failures >= this.#maxAttempts) {
          throw new DiscordError('http', { status: response.status, detail: String(response.status) });
        }
        await this.#backoff('server', failures, signal);
        continue;
      }
      throw await toDiscordError(response);
    }
  }

  #bucketOf(route: Route): Bucket | undefined {
    const id = this.#routeBuckets.get(route);
    return id === undefined ? undefined : this.#buckets.get(id);
  }

  #delayFor(route: Route): number {
    const now = this.#now();
    let wait = this.#globalUntil - now;
    const bucket = this.#bucketOf(route);
    if (bucket && bucket.remaining <= 0) {
      wait = Math.max(wait, bucket.resetAt - now);
    }
    return Math.max(0, wait);
  }

  /** Réserve une requête dans le seau pour que des appels concurrents attendent leur tour. */
  #consume(route: Route): void {
    const bucket = this.#bucketOf(route);
    if (bucket && bucket.resetAt > this.#now()) {
      bucket.remaining -= 1;
    }
  }

  #learn(route: Route, headers: Headers): void {
    const id = headers.get('x-ratelimit-bucket');
    if (!id || !headers.has('x-ratelimit-remaining') || !headers.has('x-ratelimit-reset-after')) {
      return;
    }
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const resetAfter = Number(headers.get('x-ratelimit-reset-after'));
    if (!Number.isFinite(remaining) || !Number.isFinite(resetAfter)) {
      return;
    }
    this.#routeBuckets.set(route, id);
    this.#buckets.set(id, { remaining, resetAt: this.#now() + resetAfter * 1000 });
  }

  #block(route: Route, waitMs: number, global: boolean): void {
    const until = this.#now() + waitMs;
    if (global) {
      this.#globalUntil = Math.max(this.#globalUntil, until);
      return;
    }
    let id = this.#routeBuckets.get(route);
    if (id === undefined) {
      id = `route:${route}`;
      this.#routeBuckets.set(route, id);
    }
    this.#buckets.set(id, { remaining: 0, resetAt: until });
  }

  async #backoff(reason: 'network' | 'server', attempt: number, signal: AbortSignal | undefined): Promise<void> {
    const base = Math.min(30_000, 500 * 2 ** (attempt - 1));
    const waitMs = Math.round(base * (0.5 + this.#random() / 2));
    this.#onRetry?.({ reason, attempt, waitMs });
    await this.#sleep(waitMs, signal);
  }
}
