import { argon2Sync, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MasterKeySource } from '@disbox/shared';

export type { MasterKeySource };

export const MASTER_KEY_SOURCES: Record<MasterKeySource, string> = {
  env: 'variable DISBOX_MASTER_KEY',
  file: 'fichier DISBOX_MASTER_KEY_FILE',
  'data-dir': 'fichier master-key du dossier de données',
  generated: 'générée au premier démarrage dans le dossier de données',
};

export interface MasterKey {
  /** Octets de la clé, donnés tels quels à Argon2id. */
  readonly secret: Buffer;
  readonly source: MasterKeySource;
  /** Fichier lu ou créé, le cas échéant. */
  readonly path: string | null;
}

export interface ResolvedMasterKey extends MasterKey {
  readonly warnings: readonly string[];
}

/** Clé absente, illisible ou incorrecte : le serveur ne doit pas démarrer. */
export class MasterKeyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MasterKeyError';
  }
}

/** La clé maîtresse fournie ne déverrouille pas le trousseau de la base. */
export class WrongMasterKeyError extends MasterKeyError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WrongMasterKeyError';
  }
}

export const MIN_MASTER_KEY_LENGTH = 32;
export const DATA_DIR_KEY_FILE = 'master-key';

const GENERATE_HINT =
  "Pour en créer une : node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64url'))\"";

/** Valide une clé lue dans une variable ou un fichier (espaces et fin de ligne retirés). */
export function readMasterKeyText(raw: string, origin: string): Buffer {
  const text = raw.trim();
  if (text.length < MIN_MASTER_KEY_LENGTH) {
    throw new MasterKeyError(
      `La clé maîtresse (${origin}) doit contenir au moins ${MIN_MASTER_KEY_LENGTH} caractères. ${GENERATE_HINT}`,
    );
  }
  return Buffer.from(text, 'utf8');
}

function readKeyFile(path: string, origin: string): Buffer {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new MasterKeyError(`Impossible de lire la clé maîtresse (${origin} : ${path}).`, { cause: error });
  }
  return readMasterKeyText(raw, origin);
}

export interface ResolveOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
  /** Vrai si la base contient déjà un trousseau : il ne faut surtout pas générer une autre clé. */
  readonly keyringExists: boolean;
}

/** Comme `resolveMasterKey`, sans jamais générer de clé : `null` si aucune source n'existe. */
export function findMasterKey(options: Omit<ResolveOptions, 'keyringExists'>): ResolvedMasterKey | null {
  const { env, dataDir } = options;
  const hasSource =
    (env.DISBOX_MASTER_KEY ?? '').trim() !== '' ||
    (env.DISBOX_MASTER_KEY_FILE ?? '').trim() !== '' ||
    existsSync(join(dataDir, DATA_DIR_KEY_FILE));
  return hasSource ? resolveMasterKey({ ...options, keyringExists: true }) : null;
}

/**
 * Trouve la clé maîtresse : `DISBOX_MASTER_KEY`, puis `DISBOX_MASTER_KEY_FILE`, puis
 * `<dataDir>/master-key`. Sans aucune source, une clé est générée dans le dossier de données
 * (repli B2), mais seulement si aucun trousseau n'existe encore.
 */
export function resolveMasterKey({ env, dataDir, keyringExists }: ResolveOptions): ResolvedMasterKey {
  const warnings: string[] = [];
  const dataDirFile = join(dataDir, DATA_DIR_KEY_FILE);
  const fromEnv = env.DISBOX_MASTER_KEY;
  const keyFile = (env.DISBOX_MASTER_KEY_FILE ?? '').trim();
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const secret = readMasterKeyText(fromEnv, 'DISBOX_MASTER_KEY');
    if (keyFile !== '') {
      warnings.push('DISBOX_MASTER_KEY et DISBOX_MASTER_KEY_FILE sont définies toutes les deux : la variable est utilisée, le fichier est ignoré. Gardez-en une seule.');
    }
    if (existsSync(dataDirFile)) {
      const same = (() => {
        try {
          return readFileSync(dataDirFile, 'utf8').trim() === fromEnv.trim();
        } catch {
          return false;
        }
      })();
      warnings.push(
        same
          ? `La clé maîtresse est aussi rangée dans ${dataDirFile} : supprimez ce fichier, la variable DISBOX_MASTER_KEY suffit.`
          : `Le fichier ${dataDirFile} est ignoré (DISBOX_MASTER_KEY est prioritaire et différente) : supprimez-le s'il ne sert plus.`,
      );
    }
    return { secret, source: 'env', path: null, warnings };
  }

  if (keyFile !== '') {
    return { secret: readKeyFile(keyFile, 'DISBOX_MASTER_KEY_FILE'), source: 'file', path: keyFile, warnings };
  }

  const dataDirWarning =
    `La clé maîtresse est rangée à côté des données (${dataDirFile}) : une copie volée du dossier de données ` +
    'resterait lisible. Copiez sa valeur dans .env (DISBOX_MASTER_KEY=…), gardez-en une copie ailleurs ' +
    '(gestionnaire de mots de passe), puis supprimez ce fichier.';
  if (existsSync(dataDirFile)) {
    warnings.push(dataDirWarning);
    return { secret: readKeyFile(dataDirFile, DATA_DIR_KEY_FILE), source: 'data-dir', path: dataDirFile, warnings };
  }

  if (keyringExists) {
    throw new MasterKeyError(
      'La base est chiffrée mais aucune clé maîtresse n’est fournie. Renseignez DISBOX_MASTER_KEY dans .env ' +
        `(ou DISBOX_MASTER_KEY_FILE, ou remettez le fichier ${dataDirFile}). Aucune nouvelle clé n'est générée : ` +
        'la base deviendrait illisible.',
    );
  }

  const text = randomBytes(32).toString('base64url');
  try {
    writeFileSync(dataDirFile, `${text}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    throw new MasterKeyError(`Impossible d'enregistrer la clé maîtresse générée (${dataDirFile}).`, { cause: error });
  }
  warnings.push(`Clé maîtresse générée automatiquement. ${dataDirWarning}`);
  return { secret: Buffer.from(text, 'utf8'), source: 'generated', path: dataDirFile, warnings };
}

/** ML-KEM exige OpenSSL ≥ 3.5 (Node.js ≥ 24.7) : on le vérifie avant de toucher à la base. */
export function assertPostQuantumSupport(): void {
  try {
    generateKeyPairSync('ml-kem-768');
  } catch (error) {
    throw new MasterKeyError(
      `ML-KEM-768 n'est pas disponible dans ce Node.js (${process.version}, OpenSSL ${process.versions.openssl}) : ` +
        'Disbox 3 demande Node.js 24.11 ou plus récent avec OpenSSL 3.5.',
      { cause: error },
    );
  }
}

/** Paramètres Argon2id, rangés avec le trousseau pour pouvoir les changer plus tard. */
export interface KdfParams {
  readonly alg: 'argon2id';
  /** Mémoire en Kio. */
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
  /** Sel de 16 octets, en base64url. */
  readonly salt: string;
}

/** 64 Mio, 3 passes : environ 80 ms par dérivation, une seule fois au démarrage. */
export const DEFAULT_KDF: Omit<KdfParams, 'salt'> = { alg: 'argon2id', memory: 65_536, passes: 3, parallelism: 1 };

/** Plafonds des paramètres lus dans un trousseau : de la marge pour les renforcer, sans bloquer le serveur. */
const MAX_KDF = { memory: 1_048_576, passes: 10, parallelism: 4 } as const;
const MAX_SALT_LENGTH = 128;

export function newKdfParams(base: Omit<KdfParams, 'salt'> = DEFAULT_KDF): KdfParams {
  return { ...base, salt: randomBytes(16).toString('base64url') };
}

export function isKdfParams(value: unknown): value is KdfParams {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const params = value as Record<string, unknown>;
  return (
    params.alg === 'argon2id' &&
    (['memory', 'passes', 'parallelism'] as const).every((name) => {
      const number = params[name];
      return Number.isSafeInteger(number) && (number as number) >= 1 && (number as number) <= MAX_KDF[name];
    }) &&
    typeof params.salt === 'string' &&
    params.salt.length <= MAX_SALT_LENGTH &&
    Buffer.from(params.salt, 'base64url').length >= 16
  );
}

/** Clé de chiffrement de clés (KEK) : Argon2id de la clé maîtresse. */
export function deriveKek(secret: Buffer, params: KdfParams): Buffer {
  return argon2Sync('argon2id', {
    message: secret,
    nonce: Buffer.from(params.salt, 'base64url'),
    memory: params.memory,
    passes: params.passes,
    parallelism: params.parallelism,
    tagLength: 32,
  });
}
