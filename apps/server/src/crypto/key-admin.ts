/** Logique des commandes `key:status` et `key:rotate`, séparée pour être testée. */
import type { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { optionOf, readSecret } from '../secret-input.ts';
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

/** Nouvelle clé maîtresse : `--new-key-file=<fichier>` (« - » : entrée standard), ou variable DISBOX_NEW_MASTER_KEY. */
export async function newMasterKeyText(args: readonly string[], env: NodeJS.ProcessEnv, stdin?: Readable): Promise<string> {
  const file = optionOf(args, 'new-key-file');
  const variable = env.DISBOX_NEW_MASTER_KEY ?? '';
  if (file !== undefined && variable.trim() !== '') {
    throw new MasterKeyError('Donnez la nouvelle clé une seule fois : avec --new-key-file, ou dans la variable DISBOX_NEW_MASTER_KEY.');
  }
  if (file !== undefined) {
    return readSecret(file, 'nouvelle clé maîtresse', stdin);
  }
  if (variable.trim() === '') {
    throw new MasterKeyError(
      'Indiquez la nouvelle clé : --new-key-file=<fichier> (« - » pour l’entrée standard), ou la variable DISBOX_NEW_MASTER_KEY.',
    );
  }
  return variable;
}

export interface RotateOptions {
  readonly newKey: string;
  /** Tests : paramètres Argon2id allégés. */
  readonly kdf?: Omit<KdfParams, 'salt'>;
}

export interface RotateResult {
  readonly keys: number;
  readonly previousSource: MasterKeySource;
}

/**
 * Remplace la clé maîtresse : l'ancienne vient des sources habituelles. Seules les clés privées du
 * trousseau sont ré-enveloppées.
 */
export function rotateMasterKey(db: DatabaseSync, env: NodeJS.ProcessEnv, dataDir: string, { newKey, kdf = DEFAULT_KDF }: RotateOptions): RotateResult {
  if (!hasKeyring(db)) {
    throw new MasterKeyError('Cette base n’a pas encore de trousseau : démarrez une fois le serveur Disbox 3 avant de changer de clé.');
  }
  const current = findMasterKey({ env, dataDir });
  if (!current) {
    throw new MasterKeyError('Clé maîtresse actuelle introuvable (DISBOX_MASTER_KEY, DISBOX_MASTER_KEY_FILE ou master-key du dossier de données).');
  }
  const next = readMasterKeyText(newKey, 'nouvelle clé');
  if (next.equals(current.secret)) {
    throw new MasterKeyError('La nouvelle clé est identique à l’actuelle.');
  }
  return { keys: rewrapKeyring(db, current.secret, next, kdf), previousSource: current.source };
}

/** Portée du changement de clé, à connaître si l'ancienne clé a pu être vue par quelqu'un d'autre. */
const ROTATION_SCOPE = [
  'Ce que ce changement protège : l’ancienne clé n’ouvre plus cette base, ni les sauvegardes faites à partir de maintenant.',
  'Ce qu’il ne protège pas : une copie de la base ou une sauvegarde d’avant s’ouvre toujours avec l’ancienne clé, et la clé de ' +
    'données qu’elle contient sert encore. Si l’ancienne clé a pu fuiter, faites plutôt une rotation complète (la même commande avec ' +
    '--full, serveur arrêté), puis supprimez ces copies et ces sauvegardes.',
];

export function rotateInstructions(result: RotateResult): string {
  const steps = [
    `Clé maîtresse changée : ${result.keys} clé(s) du trousseau ré-enveloppée(s). Aucune donnée n'a été rechiffrée.`,
    'Pour terminer :',
    '  1. mettez la nouvelle valeur dans DISBOX_MASTER_KEY (fichier .env) ou dans le secret Docker (DISBOX_MASTER_KEY_FILE) ;',
    '  2. retirez DISBOX_NEW_MASTER_KEY, ou supprimez le fichier de la nouvelle clé ;',
  ];
  if (result.previousSource === 'data-dir' || result.previousSource === 'generated') {
    steps.push('  3. supprimez le fichier master-key du dossier de données (il contient l’ancienne clé) ;');
  }
  steps.push(
    `  ${steps.length - 1}. redémarrez Disbox. Le serveur en cours d'exécution continue de fonctionner d'ici là, sans sauvegarder la base.`,
    'Gardez une copie de la nouvelle clé ailleurs (gestionnaire de mots de passe) : sans elle, la base et ses sauvegardes sont illisibles.',
    ...ROTATION_SCOPE,
  );
  return steps.join('\n');
}
