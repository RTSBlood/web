/**
 * Connexion par passkey (WebAuthn), en plus du mot de passe qui reste toujours disponible.
 * Un seul utilisateur : identifiant aléatoire rangé dans `settings`. Défis en mémoire, à usage
 * unique, valables 5 minutes, en nombre borné, chacun lié au navigateur qui l'a demandé. L'appareil
 * doit vérifier l'utilisateur (code, empreinte ou visage) : la clé remplace le mot de passe.
 *
 * La clé publique est scellée en base, liée à son identifiant : seules les clés enregistrées par ce Disbox
 * servent à se connecter. Les autres lignes sont ignorées et signalées.
 *
 * L'identité du site (rpID, origine) est celle de DISBOX_PUBLIC_ORIGIN. Sans elle, l'accès direct (sans
 * proxy) utilise l'adresse demandée ; derrière un proxy, les clés d'accès sont désactivées.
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
import type { PasskeyInfo } from '@disbox/shared';
import { FieldDecryptionError, type FieldCipher } from './crypto/envelope.ts';
import { HttpError, validationError } from './errors.ts';
import { PASSKEY_REVIEW_SETTING, SettingsRepo } from './settings.ts';
import { storageProblem, tryWrite } from './storage-errors.ts';
import type { Site } from './site.ts';

const CHALLENGE_TTL_MS = 5 * 60_000;
/** Défis gardés en même temps : bien au-delà d'un usage normal, chaque page de connexion en demande un. */
const MAX_CHALLENGES = 1_000;
const USER_ID_SETTING = 'passkeys.userId';

export const PASSKEYS_NEED_ORIGIN =
  'Clés d’accès désactivées : derrière un reverse proxy, elles demandent l’adresse publique de Disbox. Ajoutez ' +
  'DISBOX_PUBLIC_ORIGIN=https://… (votre adresse) dans .env, puis redémarrez. Le mot de passe reste utilisable.';
const USER_NOT_VERIFIED =
  'Cette clé d’accès n’a pas vérifié votre identité (code, empreinte ou visage) : réglez un code sur la clé ou prenez-en une ' +
  'autre. Le mot de passe reste utilisable.';

/** Résultat d'une connexion par clé d'accès. */
export type PasskeyResult = 'ok' | 'unknown' | 'unverified' | 'invalid';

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

/** Refus d'une connexion par clé d'accès, prêt à être renvoyé. */
export function passkeyRefusal(result: Exclude<PasskeyResult, 'ok'>): HttpError {
  switch (result) {
    case 'unknown':
      // 404 : le navigateur peut signaler au gestionnaire de mots de passe une clé qui n'existe plus ici.
      return new HttpError('NOT_FOUND', 'Cette clé d’accès n’est plus enregistrée sur ce Disbox.');
    case 'unverified':
      return new HttpError('BAD_CREDENTIALS', USER_NOT_VERIFIED);
    case 'invalid':
      return new HttpError('BAD_CREDENTIALS', 'Clé d’accès non reconnue.');
  }
}

export interface PasskeyDeps {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
  readonly site: Site;
  readonly now?: () => number;
}

export class PasskeyService {
  readonly #db: DatabaseSync;
  readonly #cipher: FieldCipher;
  readonly #settings: SettingsRepo;
  readonly #site: Site;
  readonly #now: () => number;
  readonly #challenges = new Map<string, { purpose: Purpose; browser: string; expires: number }>();

  constructor(deps: PasskeyDeps) {
    this.#db = deps.db;
    this.#cipher = deps.cipher;
    this.#settings = new SettingsRepo(deps.db);
    this.#site = deps.site;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Identité du site pour WebAuthn : adresse publique configurée ; sinon, en accès direct seulement, celle
   * de la requête. `null` : clés d'accès désactivées.
   */
  relyingParty(req: Request): { rpID: string; origin: string } | null {
    const { publicOrigin } = this.#site;
    if (publicOrigin) {
      return { rpID: new URL(publicOrigin).hostname, origin: publicOrigin };
    }
    if (this.#site.isProxied(req)) {
      return null;
    }
    return { rpID: req.hostname, origin: `${req.protocol}://${req.get('host') ?? req.hostname}` };
  }

  /** Comme `relyingParty`, avec une erreur qui dit quoi régler si les clés d'accès sont désactivées. */
  #requireRelyingParty(req: Request): { rpID: string; origin: string } {
    const relyingParty = this.relyingParty(req);
    if (!relyingParty) {
      throw new HttpError('CONFLICT', PASSKEYS_NEED_ORIGIN);
    }
    return relyingParty;
  }

  /** Défis en attente d'une réponse. */
  get pendingChallenges(): number {
    return this.#challenges.size;
  }

  /** Clé publique d'une ligne, ou `null` si ce Disbox ne l'a pas scellée. */
  #publicKeyOf(row: Pick<PasskeyRow, 'id' | 'public_key'>): string | null {
    try {
      return this.#cipher.decrypt('passkeys', 'public_key', row.id, row.public_key);
    } catch (error) {
      if (error instanceof FieldDecryptionError) {
        return null;
      }
      throw error;
    }
  }

  #countRows(readable: boolean): number {
    const rows = this.#db.prepare('SELECT id, public_key FROM passkeys').all() as { id: string; public_key: string }[];
    return rows.filter((row) => (this.#publicKeyOf(row) !== null) === readable).length;
  }

  /** Clés qui permettent de se connecter. */
  count(): number {
    return this.#countRows(true);
  }

  /** Lignes ignorées à la connexion : abîmées, ou non enregistrées par ce Disbox. */
  ignored(): number {
    return this.#countRows(false);
  }

  /** La liste doit être relue par l'utilisateur (après une mise à jour ou une restauration). */
  get reviewNeeded(): boolean {
    return this.#settings.get(PASSKEY_REVIEW_SETTING, false);
  }

  reviewed(): void {
    this.#settings.set(PASSKEY_REVIEW_SETTING, false);
  }

  /** La page de connexion peut proposer les clés d'accès. */
  usable(req: Request): boolean {
    return this.relyingParty(req) !== null && this.count() > 0;
  }

  list(): PasskeyInfo[] {
    const rows = this.#db.prepare('SELECT * FROM passkeys ORDER BY created_at').all() as unknown as PasskeyRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      backedUp: row.backed_up === 1,
      unreadable: this.#publicKeyOf(row) === null,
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
    if (this.#db.prepare('SELECT 1 FROM passkeys LIMIT 1').get() === undefined) {
      // Plus aucune clé reprise : la liste n'est plus à relire.
      this.#settings.remove(PASSKEY_REVIEW_SETTING);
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

  #remember(challenge: string, purpose: Purpose, browser: string): void {
    const now = this.#now();
    // Même durée pour tous : l'ordre d'insertion est l'ordre d'expiration, on s'arrête au premier encore valable.
    for (const [key, value] of this.#challenges) {
      if (value.expires >= now && this.#challenges.size < MAX_CHALLENGES) {
        break;
      }
      this.#challenges.delete(key);
    }
    this.#challenges.set(challenge, { purpose, browser, expires: now + CHALLENGE_TTL_MS });
  }

  /** Défi à usage unique, pour le navigateur qui l'a demandé : consommé dès la première vérification, réussie ou non. */
  #consume(purpose: Purpose, browser: string | null): (challenge: string) => boolean {
    return (challenge) => {
      const entry = this.#challenges.get(challenge);
      this.#challenges.delete(challenge);
      return entry !== undefined && entry.purpose === purpose && entry.browser === browser && entry.expires >= this.#now();
    };
  }

  async registrationOptions(req: Request, browser: string): Promise<unknown> {
    const { rpID } = this.#requireRelyingParty(req);
    const existing = this.#db.prepare('SELECT id, transports FROM passkeys').all() as { id: string; transports: string }[];
    const options = await generateRegistrationOptions({
      rpName: 'Disbox',
      rpID,
      userName: 'disbox',
      userDisplayName: 'Disbox',
      userID: Buffer.from(this.#userId(), 'base64url'),
      attestationType: 'none',
      excludeCredentials: existing.map((row) => ({ id: row.id, transports: JSON.parse(row.transports) as string[] })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    this.#remember(options.challenge, 'register', browser);
    return options;
  }

  async register(req: Request, body: unknown, browser: string | null): Promise<PasskeyInfo> {
    const { response, name } = (body ?? {}) as { response?: unknown; name?: unknown };
    const label = readPasskeyName(name);
    if (typeof response !== 'object' || response === null) {
      throw validationError('Réponse de la clé d’accès manquante.');
    }
    const { rpID, origin } = this.#requireRelyingParty(req);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: this.#consume('register', browser),
        expectedOrigin: origin,
        expectedRPID: rpID,
        // Contrôlée juste après, pour un message qui dit quoi faire.
        requireUserVerification: false,
      });
    } catch (error) {
      throw new HttpError('VALIDATION', 'Enregistrement de la clé d’accès refusé : recommencez.', { cause: error });
    }
    if (!verification.verified) {
      throw new HttpError('VALIDATION', 'Enregistrement de la clé d’accès refusé : recommencez.');
    }
    const info = verification.registrationInfo;
    if (!info.userVerified) {
      throw new HttpError('VALIDATION', USER_NOT_VERIFIED);
    }
    const now = new Date(this.#now()).toISOString();
    try {
      this.#db
        .prepare(
          `INSERT INTO passkeys (id, public_key, counter, transports, name, aaguid, backed_up, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          info.credential.id,
          this.#cipher.encrypt('passkeys', 'public_key', info.credential.id, Buffer.from(info.credential.publicKey).toString('base64url')),
          info.credential.counter,
          JSON.stringify(info.credential.transports ?? []),
          label,
          info.aaguid,
          info.credentialBackedUp ? 1 : 0,
          now,
        );
    } catch (error) {
      if (storageProblem(error) !== null) {
        throw error;
      }
      throw new HttpError('CONFLICT', 'Cette clé d’accès est déjà enregistrée.', { cause: error });
    }
    return { id: info.credential.id, name: label, createdAt: now, lastUsedAt: null, backedUp: info.credentialBackedUp, unreadable: false };
  }

  async authenticationOptions(req: Request, browser: string): Promise<unknown> {
    const { rpID } = this.#requireRelyingParty(req);
    if (this.count() === 0) {
      throw new HttpError('NOT_FOUND', 'Aucune clé d’accès n’est enregistrée sur ce Disbox : utilisez le mot de passe.');
    }
    // Liste vide : le navigateur propose les clés d'accès découvrables de ce site.
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    this.#remember(options.challenge, 'authenticate', browser);
    return options;
  }

  /** Identifiant WebAuthn de l'utilisateur (base64url), pour synchroniser les gestionnaires de mots de passe. */
  userId(): string {
    return this.#userId();
  }

  /**
   * `ok` si la réponse correspond à une clé d'accès enregistrée (son compteur est mis à jour),
   * `unknown` si la clé n'est pas (ou plus) enregistrée, `unverified` si l'appareil n'a pas vérifié
   * l'utilisateur, `invalid` sinon.
   */
  async authenticate(req: Request, body: unknown, browser: string | null): Promise<PasskeyResult> {
    const response = (body as { response?: unknown } | null)?.response as AuthenticationResponseJSON | undefined;
    if (typeof response !== 'object' || response === null || typeof response.id !== 'string') {
      return 'invalid';
    }
    const row = this.#db.prepare('SELECT * FROM passkeys WHERE id = ?').get(response.id) as PasskeyRow | undefined;
    if (!row) {
      return 'unknown';
    }
    const publicKey = this.#publicKeyOf(row);
    if (publicKey === null) {
      return 'invalid';
    }
    const { rpID, origin } = this.#requireRelyingParty(req);
    try {
      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: this.#consume('authenticate', browser),
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: row.id,
          publicKey: Buffer.from(publicKey, 'base64url'),
          counter: row.counter,
          transports: JSON.parse(row.transports) as string[],
        },
        // Contrôlée juste après, pour un message qui dit quoi faire.
        requireUserVerification: false,
      });
      if (!verification.verified) {
        return 'invalid';
      }
      if (!verification.authenticationInfo.userVerified) {
        return 'unverified';
      }
      const { newCounter, credentialBackedUp } = verification.authenticationInfo;
      // Un disque plein n'empêche pas de se connecter : le compteur suivant restera plus grand que celui-ci.
      tryWrite(() =>
        this.#db
          .prepare('UPDATE passkeys SET counter = ?, last_used_at = ?, backed_up = ? WHERE id = ?')
          .run(newCounter, new Date(this.#now()).toISOString(), credentialBackedUp ? 1 : 0, row.id),
      );
      return 'ok';
    } catch {
      return 'invalid';
    }
  }
}
