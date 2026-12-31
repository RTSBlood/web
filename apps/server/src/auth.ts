import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { FieldCipher } from './crypto/envelope.ts';
import { HttpError } from './errors.ts';
import type { Session, SessionStore } from './sessions.ts';
import type { Site } from './site.ts';

const SESSION_COOKIE = 'disbox_session';
const DEVICE_COOKIE = 'disbox_device';
const DEVICE_COOKIE_AGE_MS = 365 * 86_400_000;
const CEREMONY_COOKIE = 'disbox_passkey';
const CEREMONY_COOKIE_AGE_MS = 5 * 60_000;
/** Tous les cookies de Disbox : `setCookie` n'en accepte pas d'autre, et la déconnexion les efface tous. */
const COOKIES = [SESSION_COOKIE, DEVICE_COOKIE, CEREMONY_COOKIE] as const;
type DisboxCookie = (typeof COOKIES)[number];
const RANDOM_ID = /^[\w-]{22}$/;
const randomId = (): string => randomBytes(16).toString('base64url');

/**
 * Le préfixe `__Host-` impose HTTPS, le chemin `/` et cet hôte seul : c'est le seul nom accepté quand le
 * visiteur est en HTTPS. En HTTP (réseau local, boucle locale), on garde un nom simple.
 */
const cookieName = (name: DisboxCookie, secure: boolean): string => (secure ? `__Host-${name}` : name);

function setCookie(res: Response, name: DisboxCookie, value: string, secure: boolean, maxAgeMs: number): void {
  res.cookie(cookieName(name, secure), value, { httpOnly: true, sameSite: 'strict', secure, path: '/', maxAge: maxAgeMs });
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

export function sessionTokenOf(req: Request, secure: boolean): string | undefined {
  return readCookie(req.headers.cookie, cookieName(SESSION_COOKIE, secure));
}

export function setSessionCookie(res: Response, token: string, secure: boolean, maxAgeMs: number): void {
  setCookie(res, SESSION_COOKIE, token, secure, maxAgeMs);
}

/**
 * Déconnexion : le navigateur oublie les cookies et le cache de Disbox. Les cookies sont effacés par leur nom, car
 * la directive `"cookies"` de `Clear-Site-Data` vaut pour tout le domaine, autres services compris. Les préférences
 * (thème, réglages de téléchargement), rangées dans le stockage local, restent.
 */
export function signOutBrowser(res: Response): void {
  res.setHeader('Clear-Site-Data', '"cache"');
  for (const name of COOKIES) {
    // Avec et sans préfixe : le même navigateur a pu passer par HTTP, puis par HTTPS.
    for (const secure of [true, false]) {
      res.clearCookie(cookieName(name, secure), { path: '/', secure, httpOnly: true, sameSite: 'strict' });
    }
  }
}

const deviceProof = (id: string, cipher: FieldCipher): string => cipher.mac('device', id).toString('base64url');

/** Identifiant d'un appareil qui s'est déjà connecté ici, d'après son cookie signé ; `null` sinon. */
export function deviceIdOf(req: Request, cipher: FieldCipher, secure: boolean): string | null {
  const value = readCookie(req.headers.cookie, cookieName(DEVICE_COOKIE, secure));
  const [id = '', proof = '', ...rest] = (value ?? '').split('.');
  if (!RANDOM_ID.test(id) || rest.length > 0) {
    return null;
  }
  const given = Buffer.from(proof, 'utf8');
  const expected = Buffer.from(deviceProof(id, cipher), 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}

/** Connexion réussie : l'appareil sera reconnu la prochaine fois (il garde son identifiant s'il en a un). */
export function setDeviceCookie(res: Response, cipher: FieldCipher, knownId: string | null, secure: boolean): void {
  const id = knownId ?? randomId();
  setCookie(res, DEVICE_COOKIE, `${id}.${deviceProof(id, cipher)}`, secure, DEVICE_COOKIE_AGE_MS);
}

/** Navigateur qui répond à un défi de clé d'accès, ou `null` s'il n'en a pas demandé récemment. */
export function ceremonyBrowserOf(req: Request, secure: boolean): string | null {
  const id = readCookie(req.headers.cookie, cookieName(CEREMONY_COOKIE, secure)) ?? '';
  return RANDOM_ID.test(id) ? id : null;
}

/** Identifie, le temps d'un défi, le navigateur qui le demande ; commun à tous ses onglets. */
export function startCeremony(req: Request, res: Response, secure: boolean): string {
  const id = ceremonyBrowserOf(req, secure) ?? randomId();
  setCookie(res, CEREMONY_COOKIE, id, secure, CEREMONY_COOKIE_AGE_MS);
  return id;
}

export function requireSession(sessions: SessionStore, site: Site): RequestHandler {
  return (req, res, next) => {
    const session = sessions.find(sessionTokenOf(req, site.isSecure(req)));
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

  /** Fenêtre en cours ; une fin trop lointaine vient d'une horloge qui a reculé depuis. */
  #isCurrent({ resetAt }: { readonly resetAt: number }, now: number): boolean {
    return resetAt > now && resetAt <= now + this.#windowMs;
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
    const now = this.#now();
    if (!this.#isCurrent(entry, now)) {
      this.#attempts.delete(key);
      return 0;
    }
    return entry.count >= this.#maxAttempts ? entry.resetAt - now : 0;
  }

  fail(key: string): void {
    const now = this.#now();
    const entry = this.#attempts.get(key);
    if (entry && this.#isCurrent(entry, now)) {
      entry.count += 1;
      return;
    }
    // Même fenêtre pour tous : l'ordre d'insertion est l'ordre d'expiration. On retire les entrées passées,
    // et la plus ancienne si la table est pleine, en s'arrêtant à la première encore utile.
    this.#attempts.delete(key);
    for (const [oldest, value] of this.#attempts) {
      if (this.#isCurrent(value, now) && this.#attempts.size < MAX_TRACKED) {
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
