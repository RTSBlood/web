/** Adresse par laquelle une requête arrive : HTTPS ou non, adresse publique, boucle locale, proxy déclaré ou non. */
import type { Request } from 'express';
import type { Config } from './config.ts';

/** En-têtes qu'ajoutent les reverse proxys. Leur contenu n'est utilisé que si le proxy est déclaré. */
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-forwarded-proto'] as const;
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i;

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
    if (!this.#publicOrigin) {
      return false;
    }
    try {
      // Même écriture des deux côtés : minuscules, port par défaut retiré.
      return new URL(`${this.#publicOrigin.protocol}//${req.get('host') ?? ''}`).host === this.#publicOrigin.host;
    } catch {
      return false;
    }
  }

  /** La requête s'adresse à la machine elle-même (maintenance, contrôle de santé du conteneur). */
  isLoopbackHost(req: Request): boolean {
    return LOOPBACK_HOST.test(req.get('host') ?? '');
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
