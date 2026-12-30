/** Logique des commandes `key:status` et `key:rotate`, séparée pour être testée. */
import type { DatabaseSync } from 'node:sqlite';
import { activeKeyEntry, hasKeyring, rewrapKeyring, unlockKeyring } from './keyring.ts';
import {
  DEFAULT_KDF,
  MASTER_KEY_SOURCES,
  MasterKeyError,
  WrongMasterKeyError,
  findMasterKey,
  readMasterKeyText,
  type KdfParams,
  type MasterKeySource,
} from './master-key.ts';

export interface KeyStatus {
  readonly schema: number;
  readonly keyring: {
    readonly keys: number;
    readonly activeId: string;
    readonly kem: string;
    readonly createdAt: string;
    readonly kdf: Omit<KdfParams, 'salt'>;
  } | null;
  readonly source: MasterKeySource | null;
  /** `null` : impossible à dire (pas de clé ou pas de trousseau). */
  readonly unlocks: boolean | null;
  /** Trousseau inutilisable alors que la clé maîtresse n'est pas en cause. */
  readonly problem: string | null;
  readonly warnings: readonly string[];
}

export function keyStatus(db: DatabaseSync, env: NodeJS.ProcessEnv, dataDir: string): KeyStatus {
  const { user_version: schema } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  const active = activeKeyEntry(db);
  const keys = hasKeyring(db) ? (db.prepare('SELECT count(*) AS n FROM keyring').get() as { n: number }).n : 0;
  let source: MasterKeySource | null = null;
  let unlocks: boolean | null = null;
  let problem: string | null = null;
  const warnings: string[] = [];
  const masterKey = findMasterKey({ env, dataDir });
  if (masterKey) {
    source = masterKey.source;
    warnings.push(...masterKey.warnings);
    if (active) {
      try {
        unlockKeyring(db, masterKey.secret);
        unlocks = true;
      } catch (error) {
        if (!(error instanceof MasterKeyError)) {
          throw error;
        }
        unlocks = false;
        problem = error instanceof WrongMasterKeyError ? null : error.message;
      }
    }
  }
  return {
    schema,
    keyring: active
      ? {
          keys,
          activeId: active.id,
          kem: active.kem,
          createdAt: active.createdAt,
          kdf: { alg: active.kdf.alg, memory: active.kdf.memory, passes: active.kdf.passes, parallelism: active.kdf.parallelism },
        }
      : null,
    source,
    unlocks,
    problem,
    warnings,
  };
}

export function formatKeyStatus(status: KeyStatus): string {
  const lines = [`Schéma de la base : v${status.schema}`];
  if (status.keyring) {
    const { kdf } = status.keyring;
    lines.push(
      `Trousseau : ${status.keyring.keys} clé(s), clé active ${status.keyring.activeId} (${status.keyring.kem}), créée le ${status.keyring.createdAt}`,
      `Dérivation de la clé maîtresse : Argon2id, ${kdf.memory / 1024} Mio, ${kdf.passes} passe(s), parallélisme ${kdf.parallelism}`,
    );
  } else {
    lines.push('Trousseau : absent (il sera créé au prochain démarrage du serveur)');
  }
  lines.push(`Clé maîtresse : ${status.source ? MASTER_KEY_SOURCES[status.source] : 'aucune source trouvée'}`);
  if (status.problem !== null) {
    lines.push(`La clé maîtresse déverrouille le trousseau : NON. ${status.problem}`);
  } else if (status.unlocks !== null) {
    lines.push(status.unlocks ? 'La clé maîtresse déverrouille le trousseau : oui' : 'La clé maîtresse déverrouille le trousseau : NON (clé incorrecte)');
  }
  lines.push(...status.warnings.map((warning) => `Attention : ${warning}`));
  return lines.join('\n');
}

export interface RotateResult {
  readonly keys: number;
  readonly previousSource: MasterKeySource;
}

/**
 * Remplace la clé maîtresse : l'ancienne vient des sources habituelles, la nouvelle de
 * `DISBOX_NEW_MASTER_KEY`. Seules les clés privées du trousseau sont ré-enveloppées.
 */
export function rotateMasterKey(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
  dataDir: string,
  kdf: Omit<KdfParams, 'salt'> = DEFAULT_KDF,
): RotateResult {
  if (!hasKeyring(db)) {
    throw new MasterKeyError('Cette base n’a pas encore de trousseau : démarrez une fois le serveur Disbox 3 avant de changer de clé.');
  }
  const current = findMasterKey({ env, dataDir });
  if (!current) {
    throw new MasterKeyError('Clé maîtresse actuelle introuvable (DISBOX_MASTER_KEY, DISBOX_MASTER_KEY_FILE ou master-key du dossier de données).');
  }
  const rawNew = env.DISBOX_NEW_MASTER_KEY;
  if (rawNew === undefined || rawNew.trim() === '') {
    throw new MasterKeyError('Indiquez la nouvelle clé dans la variable DISBOX_NEW_MASTER_KEY.');
  }
  const next = readMasterKeyText(rawNew, 'DISBOX_NEW_MASTER_KEY');
  if (next.equals(current.secret)) {
    throw new MasterKeyError('La nouvelle clé est identique à l’actuelle.');
  }
  return { keys: rewrapKeyring(db, current.secret, next, kdf), previousSource: current.source };
}

export function rotateInstructions(result: RotateResult): string {
  const steps = [
    `Clé maîtresse changée : ${result.keys} clé(s) du trousseau ré-enveloppée(s). Aucune donnée n'a été rechiffrée.`,
    'Pour terminer :',
    '  1. mettez la nouvelle valeur dans DISBOX_MASTER_KEY (fichier .env) ou dans le secret Docker (DISBOX_MASTER_KEY_FILE) ;',
    '  2. retirez DISBOX_NEW_MASTER_KEY ;',
  ];
  if (result.previousSource === 'data-dir' || result.previousSource === 'generated') {
    steps.push('  3. supprimez le fichier master-key du dossier de données (il contient l’ancienne clé) ;');
  }
  steps.push(
    `  ${steps.length - 1}. redémarrez Disbox. Le serveur en cours d'exécution continue de fonctionner d'ici là.`,
    'Gardez une copie de la nouvelle clé ailleurs (gestionnaire de mots de passe) : sans elle, la base et ses sauvegardes sont illisibles.',
  );
  return steps.join('\n');
}
