/**
 * Sessions ouvertes, rangées dans la base : une session fermée ne vaut plus rien, où que soit le cookie.
 *
 * Le cookie porte un jeton aléatoire de 256 bits, dont la base ne garde que le SHA-256. Chaque ligne est
 * scellée par une empreinte à clé, dérivée de la clé de données : seules les lignes écrites par Disbox
 * sont acceptées. Aucun secret propre aux sessions n'est rangé sur le disque.
 *
 * Quand la base refuse l'écriture (disque plein), une nouvelle session reste en mémoire jusqu'à ce qu'elle
 * puisse être enregistrée : on peut toujours se connecter pour voir le problème.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionInfo } from '@disbox/shared';
import type { FieldCipher } from './crypto/envelope.ts';
import type { Logger } from './logger.ts';
import { SettingsRepo } from './settings.ts';
import { tryWrite } from './storage-errors.ts';

const TOKEN_BYTES = 32;
const TOKEN = /^[\w-]{43}$/;
/** Le dernier usage s'enregistre au plus une fois par heure : lire une page n'écrit rien dans la base. */
const TOUCH_INTERVAL_MS = 3_600_000;
const PASSWORD_PROOF_SETTING = 'auth.passwordProof';

export interface Session {
  readonly id: string;
  readonly tokenHash: string;
  readonly label: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
}

interface SessionRow {
  readonly id: string;
  readonly token_hash: string;
  readonly label: string;
  readonly created_at: string;
  readonly last_used_at: string;
  readonly expires_at: string;
  readonly seal: string;
}

export interface SessionStoreDeps {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
  /** Durée totale d'une session. */
  readonly ttlMs: number;
  /** Durée sans usage au-delà de laquelle une session se ferme ; 0 : pas de limite. */
  readonly idleMs: number;
  readonly now?: () => number;
}

const toIso = (time: number): string => new Date(time).toISOString();

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

export class SessionStore {
  readonly #db: DatabaseSync;
  readonly #cipher: FieldCipher;
  readonly #settings: SettingsRepo;
  readonly #ttlMs: number;
  readonly #idleMs: number;
  readonly #now: () => number;
  /** Sessions que la base n'a pas encore pu enregistrer, par empreinte de jeton. */
  readonly #unsaved = new Map<string, Session>();

  constructor(deps: SessionStoreDeps) {
    this.#db = deps.db;
    this.#cipher = deps.cipher;
    this.#settings = new SettingsRepo(deps.db);
    this.#ttlMs = deps.ttlMs;
    this.#idleMs = deps.idleMs;
    this.#now = deps.now ?? Date.now;
  }

  /** Ouvre une session et renvoie le jeton à placer dans le cookie : il n'est connu nulle part ailleurs. */
  create(label: string): string {
    tryWrite(() => this.#sweep());
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const now = this.#now();
    this.#save({
      id: randomBytes(12).toString('base64url'),
      tokenHash: hashToken(token),
      label,
      createdAt: toIso(now),
      lastUsedAt: toIso(now),
      expiresAt: toIso(now + this.#ttlMs),
    });
    return token;
  }

  /** Session en cours pour ce jeton, ou `null` : inconnue, fermée, expirée, inactive ou non scellée. */
  find(token: string | undefined): Session | null {
    if (token === undefined || !TOKEN.test(token)) {
      return null;
    }
    const tokenHash = hashToken(token);
    const unsaved = this.#unsaved.get(tokenHash);
    if (unsaved) {
      this.#unsaved.delete(tokenHash);
      if (this.#endOf(unsaved) <= this.#now()) {
        return null;
      }
      this.#save(unsaved);
      return unsaved;
    }
    const row = this.#db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash) as SessionRow | undefined;
    if (!row) {
      return null;
    }
    const session = toSession(row);
    if (!this.#isSealed(row) || this.#endOf(session) <= this.#now()) {
      tryWrite(() => this.close(session.id));
      return null;
    }
    const now = this.#now();
    if (now - Date.parse(session.lastUsedAt) < TOUCH_INTERVAL_MS) {
      return session;
    }
    const used = { ...session, lastUsedAt: toIso(now) };
    // Une base qui refuse l'écriture (disque plein) n'empêche pas de lire l'application.
    const saved = tryWrite(() =>
      this.#db.prepare('UPDATE sessions SET last_used_at = ?, seal = ? WHERE id = ?').run(used.lastUsedAt, this.#seal(used), used.id),
    );
    return saved ? used : session;
  }

  /** Appareils connectés, le plus récemment utilisé d'abord. */
  list(currentId: string): SessionInfo[] {
    tryWrite(() => this.#sweep());
    const rows = this.#db.prepare('SELECT * FROM sessions').all() as unknown as SessionRow[];
    return [...this.#unsaved.values(), ...rows.filter((row) => this.#isSealed(row)).map(toSession)]
      .filter((session) => this.#endOf(session) > this.#now())
      .sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt) || Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((session) => ({
        id: session.id,
        label: session.label,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        expiresAt: toIso(this.#endOf(session)),
        current: session.id === currentId,
      }));
  }

  /** Ferme une session et la renvoie ; `null` si elle n'existe pas ou plus. */
  close(id: string): Session | null {
    for (const [tokenHash, session] of this.#unsaved) {
      if (session.id === id) {
        this.#unsaved.delete(tokenHash);
        return session;
      }
    }
    const row = this.#db.prepare('DELETE FROM sessions WHERE id = ? RETURNING *').get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  /** Ferme toutes les sessions ; renvoie leur nombre. */
  closeAll(): number {
    const unsaved = this.#unsaved.size;
    this.#unsaved.clear();
    return unsaved + Number(this.#db.prepare('DELETE FROM sessions').run().changes);
  }

  /** Garde ouverte une session après le remplacement de la base (restauration d'une sauvegarde). */
  reopen(session: Session): void {
    this.#save(session);
  }

  /**
   * Compare le mot de passe à celui du démarrage précédent : s'il a changé, toutes les sessions se
   * ferment. La base ne garde qu'une empreinte à clé. Renvoie le nombre de sessions fermées, ou `null` si le mot de
   * passe est le même (ou connu pour la première fois).
   */
  syncPassword(password: string): number | null {
    const proof = this.#cipher.mac('password', password).toString('base64url');
    const known = this.#settings.get<string | null>(PASSWORD_PROOF_SETTING, null);
    if (known === proof) {
      return null;
    }
    const closed = this.closeAll();
    this.#settings.set(PASSWORD_PROOF_SETTING, proof);
    return known === null ? null : closed;
  }

  #save(session: Session): void {
    const { id, tokenHash, label, createdAt, lastUsedAt, expiresAt } = session;
    const saved = tryWrite(() =>
      this.#db
        .prepare('INSERT INTO sessions (id, token_hash, label, created_at, last_used_at, expires_at, seal) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, tokenHash, label, createdAt, lastUsedAt, expiresAt, this.#seal(session)),
    );
    if (!saved) {
      this.#unsaved.set(tokenHash, session);
    }
  }

  #seal(session: Session): string {
    const fields = [session.id, session.tokenHash, session.label, session.createdAt, session.lastUsedAt, session.expiresAt];
    return this.#cipher.mac('session', JSON.stringify(fields)).toString('base64url');
  }

  #isSealed(row: SessionRow): boolean {
    const given = Buffer.from(row.seal, 'utf8');
    const expected = Buffer.from(this.#seal(toSession(row)), 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Fin de la session : durée totale écoulée, ou limite d'inactivité. */
  #endOf(session: Session): number {
    const end = Date.parse(session.expiresAt);
    return this.#idleMs > 0 ? Math.min(end, Date.parse(session.lastUsedAt) + this.#idleMs) : end;
  }

  /** Retire les sessions terminées. */
  #sweep(): void {
    const now = this.#now();
    for (const [tokenHash, session] of this.#unsaved) {
      if (this.#endOf(session) <= now) {
        this.#unsaved.delete(tokenHash);
      }
    }
    const idleLimit = this.#idleMs > 0 ? toIso(now - this.#idleMs) : '';
    this.#db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_used_at <= ?').run(toIso(now), idleLimit);
  }
}

/** Après une rotation complète des clés, les sceaux d'avant ne valent plus rien : tout repart de zéro. */
export function forgetSessions(db: DatabaseSync): void {
  db.exec('DELETE FROM sessions');
  new SettingsRepo(db).remove(PASSWORD_PROOF_SETTING);
}

/** Les versions précédentes rangeaient un secret de session dans le dossier de données : il ne sert plus. */
export function removeLegacySessionSecret(dataDir: string, logger: Logger): void {
  const path = join(dataDir, 'session-secret');
  try {
    rmSync(path);
    logger.info('Ancien secret de session supprimé du dossier de données : les sessions sont maintenant rangées dans la base');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Ancien secret de session impossible à supprimer : supprimez ce fichier, il ne sert plus', { file: path, error });
    }
  }
}
