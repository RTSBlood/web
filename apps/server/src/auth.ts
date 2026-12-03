import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { HttpError } from './errors.ts';

const TOKEN_VERSION = 'v1';
/** Le préfixe `__Host-` impose HTTPS : en HTTP (réseau local), on garde un nom simple. */
const SECURE_COOKIE = '__Host-disbox_session';
const PLAIN_COOKIE = 'disbox_session';

/** Jeton sans état : `v1.<expiration>.<aléa>.<HMAC-SHA256>`. */
export function createSessionToken(secret: Buffer, expiresAt: number): string {
  const payload = `${TOKEN_VERSION}.${expiresAt}.${randomBytes(16).toString('base64url')}`;
  const mac = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}

export function verifySessionToken(token: string, secret: Buffer, now: number): boolean {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_VERSION) {
    return false;
  }
  const [version, expires, nonce, mac = ''] = parts;
  const expected = createHmac('sha256', secret).update(`${version}.${expires}.${nonce}`).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return false;
  }
  const expiresAt = Number(expires);
  return Number.isSafeInteger(expiresAt) && expiresAt > now;
}

/** Comparaison en temps constant, quelle que soit la longueur des mots de passe. */
export function passwordMatches(input: unknown, expected: string): boolean {
  if (typeof input !== 'string') {
    return false;
  }
  const given = createHash('sha256').update(input).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(given, wanted);
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        // Valeur mal encodée (cookie posé par une autre application du même hôte…) : comme absente.
        return undefined;
      }
    }
  }
  return undefined;
}

export function sessionTokenOf(req: Request): string | undefined {
  return readCookie(req.headers.cookie, SECURE_COOKIE) ?? readCookie(req.headers.cookie, PLAIN_COOKIE);
}

export function setSessionCookie(req: Request, res: Response, token: string, maxAgeMs: number): void {
  res.cookie(req.secure ? SECURE_COOKIE : PLAIN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    path: '/',
    maxAge: maxAgeMs,
  });
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(SECURE_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'strict' });
  res.clearCookie(PLAIN_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict' });
}

export function requireSession(secret: Buffer, now: () => number): RequestHandler {
  return (req, _res, next) => {
    const token = sessionTokenOf(req);
    if (token === undefined || !verifySessionToken(token, secret, now())) {
      next(new HttpError('UNAUTHENTICATED', 'Session expirée ou absente : reconnectez-vous.'));
      return;
    }
    next();
  };
}

/** Limite les essais de mot de passe par adresse IP sur une fenêtre fixe. */
export class AttemptLimiter {
  readonly #maxAttempts: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(maxAttempts: number, windowMs: number, now: () => number = Date.now) {
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Millisecondes à attendre avant un nouvel essai, 0 si l'essai est permis. */
  blockedFor(key: string): number {
    const entry = this.#attempts.get(key);
    if (!entry) {
      return 0;
    }
    const remaining = entry.resetAt - this.#now();
    if (remaining <= 0) {
      this.#attempts.delete(key);
      return 0;
    }
    return entry.count >= this.#maxAttempts ? remaining : 0;
  }

  fail(key: string): void {
    const now = this.#now();
    const entry = this.#attempts.get(key);
    if (!entry || entry.resetAt <= now) {
      this.#attempts.set(key, { count: 1, resetAt: now + this.#windowMs });
    } else {
      entry.count += 1;
    }
    if (this.#attempts.size > 10_000) {
      for (const [entryKey, value] of this.#attempts) {
        if (value.resetAt <= now) {
          this.#attempts.delete(entryKey);
        }
      }
    }
  }

  reset(key: string): void {
    this.#attempts.delete(key);
  }
}
