/**
 * Protection des vérifications de mot de passe et de clé d'accès.
 *
 * - Cinq échecs par tranche de cinq minutes, comptés par appareil connu, sinon par réseau. Un appareil
 *   connu s'est déjà connecté ici : il porte un cookie signé par une sous-clé de la clé de données, et les
 *   essais des autres ne le concernent pas.
 * - Quand les échecs se multiplient, toutes adresses confondues, les réponses aux appareils inconnus
 *   ralentissent (cinq secondes au plus). Rien n'est jamais bloqué pour tout le monde.
 */
import type { Request, Response } from 'express';
import { AttemptLimiter, deviceIdOf } from './auth.ts';
import { clientNetwork } from './client-address.ts';
import type { FieldCipher } from './crypto/envelope.ts';
import { HttpError } from './errors.ts';
import type { Logger } from './logger.ts';
import type { Site } from './site.ts';

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 5 * 60_000;

/** Ralentissement : au-delà de 20 échecs récents, jusqu'à 5 s à partir de 60 ; un échec s'oublie en 15 s. */
const SLOW_FROM = 20;
const SLOWEST_AT = 60;
const FORGET_ONE_MS = 15_000;
const MAX_PAUSE_MS = 5_000;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface LoginAttempt {
  /** Compteur concerné : appareil connu, sinon réseau. */
  readonly key: string;
  /** Identifiant de l'appareil s'il s'est déjà connecté ici. */
  readonly deviceId: string | null;
  /** Réseau du visiteur, pour le journal. */
  readonly network: string;
}

export interface LoginGuardDeps {
  readonly cipher: FieldCipher;
  readonly site: Site;
  readonly logger: Logger;
  readonly now: () => number;
  readonly sleep: Sleep;
}

export class LoginGuard {
  readonly #deps: LoginGuardDeps;
  readonly #attempts: AttemptLimiter;
  /** Échecs récents d'appareils inconnus : ce niveau redescend tout seul avec le temps. */
  #failures = 0;
  #updatedAt = 0;
  #slow = false;

  constructor(deps: LoginGuardDeps) {
    this.#deps = deps;
    this.#attempts = new AttemptLimiter(MAX_ATTEMPTS, WINDOW_MS, deps.now);
  }

  attemptOf(req: Request): LoginAttempt {
    const { cipher, site } = this.#deps;
    const deviceId = deviceIdOf(req, cipher, site.isSecure(req));
    const network = clientNetwork(req.ip);
    return { key: deviceId === null ? `réseau ${network}` : `appareil ${deviceId}`, deviceId, network };
  }

  /** Refuse l'essai si la limite est atteinte (429, avec le délai à attendre). */
  check(attempt: LoginAttempt, res: Response): void {
    const waitMs = this.#attempts.blockedFor(attempt.key);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
      throw new HttpError('RATE_LIMITED', 'Trop de tentatives : réessayez dans quelques minutes.');
    }
  }

  failed(attempt: LoginAttempt): void {
    this.#attempts.fail(attempt.key);
    if (attempt.deviceId === null) {
      this.#settle();
      this.#failures = Math.min(SLOWEST_AT, this.#failures + 1);
      if (!this.#slow && this.#failures > SLOW_FROM) {
        this.#slow = true;
        this.#deps.logger.warn('Nombreux échecs de connexion : les réponses aux appareils inconnus ralentissent');
      }
    }
  }

  succeeded(attempt: LoginAttempt): void {
    this.#attempts.reset(attempt.key);
  }

  /**
   * Attend avant de répondre à un appareil inconnu quand les échecs se multiplient. Renvoie `false` si le
   * visiteur est parti entre-temps.
   */
  async pause(attempt: LoginAttempt, res: Response): Promise<boolean> {
    const delay = attempt.deviceId === null ? this.#delay() : 0;
    if (delay > 0) {
      const controller = new AbortController();
      const leave = (): void => controller.abort();
      res.once('close', leave);
      try {
        await this.#deps.sleep(delay, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) {
          throw error;
        }
      } finally {
        res.off('close', leave);
      }
    }
    return !res.destroyed;
  }

  #settle(): void {
    const now = this.#deps.now();
    // Une horloge qui recule ne compte pas comme du temps passé.
    this.#failures = Math.max(0, this.#failures - Math.max(0, now - this.#updatedAt) / FORGET_ONE_MS);
    this.#updatedAt = now;
    if (this.#failures <= SLOW_FROM) {
      this.#slow = false;
    }
  }

  #delay(): number {
    this.#settle();
    return Math.round((MAX_PAUSE_MS * Math.max(0, this.#failures - SLOW_FROM)) / (SLOWEST_AT - SLOW_FROM));
  }
}
