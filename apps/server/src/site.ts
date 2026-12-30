/** Adresse par laquelle une requête arrive : HTTPS ou non, adresse publique, boucle locale, proxy déclaré ou non. */
import type { Request } from 'express';
import type { Config } from './config.ts';

/** En-têtes qu'ajoutent les reverse proxys. Leur contenu n'est utilisé que si le proxy est déclaré. */
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-forwarded-proto'] as const;
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i;

/** L'en-tête `Host` désigne l'hôte de cette origine : même écriture des deux côtés, port par défaut retiré. */
function isHostOf(origin: URL, req: Request): boolean {
  const requested = `${origin.protocol}//${req.get('host') ?? ''}`;
  return origin.host !== '' && URL.canParse(requested) && new URL(requested).host === origin.host;
}

export class Site {
  readonly #publicOrigin: URL | null;
  readonly #proxyDeclared: boolean;

  constructor({ publicOrigin, trustProxy }: Pick<Config, 'publicOrigin' | 'trustProxy'>) {
    this.#publicOrigin = publicOrigin === null ? null : new URL(publicOrigin);
    this.#proxyDeclared = trustProxy !== false;
  }

  /** Adresse publique réglée par DISBOX_PUBLIC_ORIGIN, ou `null`. */
  get publicOrigin(): string | null {
    return this.#publicOrigin?.origin ?? null;
  }

  /** La requête s'adresse à l'hôte de l'adresse publique. */
  isPublicHost(req: Request): boolean {
    return this.#publicOrigin !== null && isHostOf(this.#publicOrigin, req);
  }

  /** La requête s'adresse à la machine elle-même (maintenance, contrôle de santé du conteneur). */
  isLoopbackHost(req: Request): boolean {
    return LOOPBACK_HOST.test(req.get('host') ?? '');
  }

  /** Écritures : par l'adresse publique quand elle est réglée, ou depuis la machine elle-même. */
  allowsWrites(req: Request): boolean {
    return this.#publicOrigin === null || this.isPublicHost(req) || this.isLoopbackHost(req);
  }

  /**
   * L'en-tête `Origin` désigne bien l'hôte demandé. Il est absent hors d'un navigateur : rien à comparer.
   * Le protocole n'est pas comparé, un proxy non déclaré ne permet pas de le connaître.
   */
  isSameOrigin(req: Request): boolean {
    const origin = req.get('origin');
    if (origin === undefined) {
      return true;
    }
    return URL.canParse(origin) && isHostOf(new URL(origin), req);
  }

  /**
   * Le visiteur est en HTTPS : le proxy déclaré le dit, ou la requête s'adresse à une adresse publique en
   * `https://`. Cookies `Secure` et HSTS en dépendent.
   */
  isSecure(req: Request): boolean {
    return req.secure || (this.#publicOrigin?.protocol === 'https:' && this.isPublicHost(req));
  }

  /** La requête est passée par un proxy, déclaré ou non. */
  isProxied(req: Request): boolean {
    return this.#proxyDeclared || FORWARDED_HEADERS.some((name) => req.headers[name] !== undefined);
  }

  /** La requête est passée par un proxy que la configuration ne déclare pas : à signaler, rien de plus. */
  isUndeclaredProxy(req: Request): boolean {
    return !this.#proxyDeclared && this.isProxied(req);
  }
}
