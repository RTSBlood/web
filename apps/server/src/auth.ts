import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { FieldCipher } from './crypto/envelope.ts';
import { HttpError } from './errors.ts';
import type { Session, SessionStore } from './sessions.ts';

/** Le préfixe `__Host-` impose HTTPS : en HTTP (réseau local), on garde un nom simple. */
const SECURE_COOKIE = '__Host-disbox_session';
const PLAIN_COOKIE = 'disbox_session';
const SECURE_DEVICE_COOKIE = '__Host-disbox_device';
const PLAIN_DEVICE_COOKIE = 'disbox_device';
const DEVICE_COOKIE_AGE_MS = 365 * 86_400_000;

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

const deviceProof = (id: string, cipher: FieldCipher): string => cipher.mac('device', id).toString('base64url');

/** Identifiant d'un appareil qui s'est déjà connecté ici, d'après son cookie signé ; `null` sinon. */
export function deviceIdOf(req: Request, cipher: FieldCipher): string | null {
  const value = readCookie(req.headers.cookie, SECURE_DEVICE_COOKIE) ?? readCookie(req.headers.cookie, PLAIN_DEVICE_COOKIE);
  const [id = '', proof = '', ...rest] = (value ?? '').split('.');
  if (!/^[\w-]{22}$/.test(id) || rest.length > 0) {
    return null;
  }
  const given = Buffer.from(proof, 'utf8');
  const expected = Buffer.from(deviceProof(id, cipher), 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}

/** Connexion réussie : l'appareil sera reconnu la prochaine fois (il garde son identifiant s'il en a un). */
export function setDeviceCookie(req: Request, res: Response, cipher: FieldCipher, knownId: string | null): void {
  const id = knownId ?? randomBytes(16).toString('base64url');
  res.cookie(req.secure ? SECURE_DEVICE_COOKIE : PLAIN_DEVICE_COOKIE, `${id}.${deviceProof(id, cipher)}`, {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    path: '/',
    maxAge: DEVICE_COOKIE_AGE_MS,
  });
}

export function requireSession(sessions: SessionStore): RequestHandler {
  return (req, res, next) => {
    const session = sessions.find(sessionTokenOf(req));
    if (!session) {
      next(new HttpError('UNAUTHENTICATED', 'Session expirée ou absente : reconnectez-vous.'));
      return;
    }
    res.locals.session = session;
    next();
  };
}

/** Session de la requête (routes placées après `requireSession`). */
export function sessionOf(res: Response): Session {
  return res.locals.session as Session;
}

/** Nombre de compteurs suivis en même temps par un limiteur. */
const MAX_TRACKED = 10_000;

/** Limite un nombre d'essais par clé (appareil, réseau) sur une fenêtre fixe, dans une table bornée. */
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

  /** Clés suivies en ce moment. */
  get size(): number {
    return this.#attempts.size;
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
    if (entry && entry.resetAt > now) {
      entry.count += 1;
      return;
    }
    // Même fenêtre pour tous : l'ordre d'insertion est l'ordre d'expiration. On retire les entrées passées,
    // et la plus ancienne si la table est pleine, en s'arrêtant à la première encore utile.
    this.#attempts.delete(key);
    for (const [oldest, value] of this.#attempts) {
      if (value.resetAt > now && this.#attempts.size < MAX_TRACKED) {
        break;
      }
      this.#attempts.delete(oldest);
    }
    this.#attempts.set(key, { count: 1, resetAt: now + this.#windowMs });
  }

  reset(key: string): void {
    this.#attempts.delete(key);
  }
}
