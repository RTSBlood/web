/**
 * Connexion par passkey (WebAuthn), en plus du mot de passe qui reste toujours disponible.
 * Un seul utilisateur : identifiant aléatoire rangé dans `settings`. Défis en mémoire, à usage
 * unique, valables 5 minutes, en nombre borné. L'identité du site (rpID, origine) vient de DISBOX_PUBLIC_ORIGIN si
 * elle est définie, sinon de la requête (derrière un proxy, avec DISBOX_TRUST_PROXY).
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Request } from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { HttpError, validationError } from './errors.ts';
import { SettingsRepo } from './settings.ts';

const CHALLENGE_TTL_MS = 5 * 60_000;
/** Défis gardés en même temps : bien au-delà d'un usage normal, chaque page de connexion en demande un. */
const MAX_CHALLENGES = 1_000;
const USER_ID_SETTING = 'passkeys.userId';

/** Fonctions de @simplewebauthn/server, remplaçables par des doublures dans les tests. */
export interface WebAuthnVerifier {
  readonly generateRegistrationOptions: typeof generateRegistrationOptions;
  readonly verifyRegistrationResponse: typeof verifyRegistrationResponse;
  readonly generateAuthenticationOptions: typeof generateAuthenticationOptions;
  readonly verifyAuthenticationResponse: typeof verifyAuthenticationResponse;
}

export const SIMPLE_WEBAUTHN: WebAuthnVerifier = {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
};

export interface PasskeySummary {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  /** Synchronisée par le gestionnaire (sauvegardée dans le nuage) ou liée à un appareil. */
  readonly backedUp: boolean;
}

interface PasskeyRow {
  readonly id: string;
  readonly public_key: string;
  readonly counter: number;
  readonly transports: string;
  readonly name: string;
  readonly aaguid: string | null;
  readonly backed_up: number;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

type Purpose = 'register' | 'authenticate';

function readPasskeyName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name === '' || name.length > 60) {
    throw validationError('Donnez un nom à cette clé d’accès (60 caractères au plus).');
  }
  return name;
}

export interface PasskeyDeps {
  readonly db: DatabaseSync;
  readonly publicOrigin: string | null;
  readonly verifier?: WebAuthnVerifier;
  readonly now?: () => number;
}

export class PasskeyService {
  readonly #db: DatabaseSync;
  readonly #settings: SettingsRepo;
  readonly #publicOrigin: string | null;
  readonly #verifier: WebAuthnVerifier;
  readonly #now: () => number;
  readonly #challenges = new Map<string, { purpose: Purpose; expires: number }>();

  constructor(deps: PasskeyDeps) {
    this.#db = deps.db;
    this.#settings = new SettingsRepo(deps.db);
    this.#publicOrigin = deps.publicOrigin;
    this.#verifier = deps.verifier ?? SIMPLE_WEBAUTHN;
    this.#now = deps.now ?? Date.now;
  }

  /** Identité du site pour WebAuthn : adresse publique configurée, sinon celle de la requête. */
  relyingParty(req: Request): { rpID: string; origin: string } {
    if (this.#publicOrigin) {
      return { rpID: new URL(this.#publicOrigin).hostname, origin: this.#publicOrigin };
    }
    return { rpID: req.hostname, origin: `${req.protocol}://${req.get('host') ?? req.hostname}` };
  }

  /** Défis en attente d'une réponse. */
  get pendingChallenges(): number {
    return this.#challenges.size;
  }

  count(): number {
    return (this.#db.prepare('SELECT count(*) AS n FROM passkeys').get() as { n: number }).n;
  }

  list(): PasskeySummary[] {
    const rows = this.#db.prepare('SELECT * FROM passkeys ORDER BY created_at').all() as unknown as PasskeyRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      backedUp: row.backed_up === 1,
    }));
  }

  rename(id: string, name: unknown): void {
    const result = this.#db.prepare('UPDATE passkeys SET name = ? WHERE id = ?').run(readPasskeyName(name), id);
    if (Number(result.changes) === 0) {
      throw new HttpError('NOT_FOUND', 'Clé d’accès introuvable.');
    }
  }

  remove(id: string): void {
    const result = this.#db.prepare('DELETE FROM passkeys WHERE id = ?').run(id);
    if (Number(result.changes) === 0) {
      throw new HttpError('NOT_FOUND', 'Clé d’accès introuvable.');
    }
  }

  #userId(): string {
    let id = this.#settings.get<string | null>(USER_ID_SETTING, null);
    if (!id) {
      id = randomBytes(32).toString('base64url');
      this.#settings.set(USER_ID_SETTING, id);
    }
    return id;
  }

  #remember(challenge: string, purpose: Purpose): void {
    const now = this.#now();
    // Même durée pour tous : l'ordre d'insertion est l'ordre d'expiration, on s'arrête au premier encore valable.
    for (const [key, value] of this.#challenges) {
      if (value.expires >= now && this.#challenges.size < MAX_CHALLENGES) {
        break;
      }
      this.#challenges.delete(key);
    }
    this.#challenges.set(challenge, { purpose, expires: now + CHALLENGE_TTL_MS });
  }

  /** Défi à usage unique : consommé dès la première vérification, réussie ou non. */
  #consume(purpose: Purpose): (challenge: string) => boolean {
    return (challenge) => {
      const entry = this.#challenges.get(challenge);
      this.#challenges.delete(challenge);
      return entry !== undefined && entry.purpose === purpose && entry.expires >= this.#now();
    };
  }

  async registrationOptions(req: Request): Promise<unknown> {
    const { rpID } = this.relyingParty(req);
    const existing = this.#db.prepare('SELECT id, transports FROM passkeys').all() as { id: string; transports: string }[];
    const options = await this.#verifier.generateRegistrationOptions({
      rpName: 'Disbox',
      rpID,
      userName: 'disbox',
      userDisplayName: 'Disbox',
      userID: Buffer.from(this.#userId(), 'base64url'),
      attestationType: 'none',
      excludeCredentials: existing.map((row) => ({ id: row.id, transports: JSON.parse(row.transports) as string[] })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    this.#remember(options.challenge, 'register');
    return options;
  }

  async register(req: Request, body: unknown): Promise<PasskeySummary> {
    const { response, name } = (body ?? {}) as { response?: unknown; name?: unknown };
    const label = readPasskeyName(name);
    if (typeof response !== 'object' || response === null) {
      throw validationError('Réponse de la clé d’accès manquante.');
    }
    const { rpID, origin } = this.relyingParty(req);
    let verification;
    try {
      verification = await this.#verifier.verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: this.#consume('register'),
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
      });
    } catch (error) {
      throw new HttpError('VALIDATION', 'Enregistrement de la clé d’accès refusé : recommencez.', { cause: error });
    }
    if (!verification.verified) {
      throw new HttpError('VALIDATION', 'Enregistrement de la clé d’accès refusé : recommencez.');
    }
    const info = verification.registrationInfo;
    const now = new Date(this.#now()).toISOString();
    try {
      this.#db
        .prepare(
          `INSERT INTO passkeys (id, public_key, counter, transports, name, aaguid, backed_up, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          info.credential.id,
          Buffer.from(info.credential.publicKey).toString('base64url'),
          info.credential.counter,
          JSON.stringify(info.credential.transports ?? []),
          label,
          info.aaguid,
          info.credentialBackedUp ? 1 : 0,
          now,
        );
    } catch (error) {
      throw new HttpError('CONFLICT', 'Cette clé d’accès est déjà enregistrée.', { cause: error });
    }
    return { id: info.credential.id, name: label, createdAt: now, lastUsedAt: null, backedUp: info.credentialBackedUp };
  }

  async authenticationOptions(req: Request): Promise<unknown> {
    if (this.count() === 0) {
      throw new HttpError('NOT_FOUND', 'Aucune clé d’accès n’est enregistrée sur ce Disbox : utilisez le mot de passe.');
    }
    const { rpID } = this.relyingParty(req);
    // Liste vide : le navigateur propose les clés d'accès découvrables de ce site.
    const options = await this.#verifier.generateAuthenticationOptions({ rpID, userVerification: 'preferred' });
    this.#remember(options.challenge, 'authenticate');
    return options;
  }

  /** Identifiant WebAuthn de l'utilisateur (base64url), pour synchroniser les gestionnaires de mots de passe. */
  userId(): string {
    return this.#userId();
  }

  /**
   * `ok` si la réponse correspond à une clé d'accès enregistrée (son compteur est mis à jour),
   * `unknown` si la clé n'est pas (ou plus) enregistrée, `invalid` sinon.
   */
  async authenticate(req: Request, body: unknown): Promise<'ok' | 'unknown' | 'invalid'> {
    const response = (body as { response?: unknown } | null)?.response as AuthenticationResponseJSON | undefined;
    if (typeof response !== 'object' || response === null || typeof response.id !== 'string') {
      return 'invalid';
    }
    const row = this.#db.prepare('SELECT * FROM passkeys WHERE id = ?').get(response.id) as PasskeyRow | undefined;
    if (!row) {
      return 'unknown';
    }
    const { rpID, origin } = this.relyingParty(req);
    try {
      const verification = await this.#verifier.verifyAuthenticationResponse({
        response,
        expectedChallenge: this.#consume('authenticate'),
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: row.id,
          publicKey: Buffer.from(row.public_key, 'base64url'),
          counter: row.counter,
          transports: JSON.parse(row.transports) as string[],
        },
        requireUserVerification: false,
      });
      if (!verification.verified) {
        return 'invalid';
      }
      this.#db
        .prepare('UPDATE passkeys SET counter = ?, last_used_at = ?, backed_up = ? WHERE id = ?')
        .run(
          verification.authenticationInfo.newCounter,
          new Date(this.#now()).toISOString(),
          verification.authenticationInfo.credentialBackedUp ? 1 : 0,
          row.id,
        );
      return 'ok';
    } catch {
      return 'invalid';
    }
  }
}
