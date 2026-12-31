import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_CHUNK_SIZE, MIB, MIN_CHUNK_SIZE } from '@disbox/shared';
import { readSecretFile } from './secret-input.ts';

/** Racine du dépôt : les chemins relatifs de la configuration sont résolus depuis ici. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LOG_LEVELS: readonly string[] = ['debug', 'info', 'warn', 'error'];

export interface Config {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly databasePath: string;
  readonly webDir: string;
  readonly password: string;
  readonly sessionTtlMs: number;
  /** Durée sans usage au-delà de laquelle une session se ferme ; 0 : pas de limite. */
  readonly sessionIdleMs: number;
  /** Nombre de reverse proxys déclarés devant Disbox, ou `false`. */
  readonly trustProxy: false | number;
  /** Plafond des morceaux en Mio (100 en mode `auto`). */
  readonly chunkCeilingMib: number;
  /** `auto` : le maximum accepté par Discord ; `fixed` : plafond choisi par l'administrateur. */
  readonly chunkMode: 'auto' | 'fixed';
  /** Ancienneté (jours) d'une détection au-delà de laquelle un palier plus haut est retenté ; 0 = jamais. */
  readonly chunkReprobeDays: number;
  /** Jours en corbeille avant la suppression définitive ; 0 = suppression immédiate. */
  readonly trashDays: number;
  /** Heures entre deux sauvegardes de la base sur Discord (si elle a changé) ; 0 = désactivé. */
  readonly backupIntervalHours: number;
  /** Sauvegardes conservées par disque. */
  readonly backupKeep: number;
  /** Adresse publique (https://disbox.exemple.fr) : identité des passkeys derrière un proxy. */
  readonly publicOrigin: string | null;
  readonly logLevel: LogLevel;
  readonly warnings: readonly string[];
}

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Configuration invalide : ${problems.join(' ; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function readInteger(
  raw: string | undefined,
  fallback: number,
  [min, max]: [number, number],
  name: string,
  problems: string[],
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} doit être un entier entre ${min} et ${max} (valeur reçue : « ${raw} »).`);
    return fallback;
  }
  return value;
}

function resolveFromRoot(raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  return isAbsolute(raw) ? raw : resolve(REPO_ROOT, raw);
}

function readTrustProxy(raw: string | undefined, problems: string[]): false | number {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'false' || value === '0') {
    return false;
  }
  const hops = Number(value);
  if (Number.isInteger(hops) && hops > 0 && hops < 10) {
    return hops;
  }
  problems.push(
    'DISBOX_TRUST_PROXY attend le nombre de proxys placés devant Disbox : DISBOX_TRUST_PROXY=1 avec un seul proxy (Caddy, ' +
      `Traefik, nginx…), le cas habituel, ou false sans proxy (valeur reçue : « ${raw?.trim() ?? ''} »).`,
  );
  return false;
}

/** Mot de passe : DISBOX_PASSWORD, ou le fichier DISBOX_PASSWORD_FILE ; `null` si le fichier est illisible (déjà signalé). */
function readPassword(env: NodeJS.ProcessEnv, problems: string[], warnings: string[]): string | null {
  const direct = env.DISBOX_PASSWORD ?? '';
  const file = resolveFromRoot(env.DISBOX_PASSWORD_FILE, '');
  if (file === '') {
    return direct;
  }
  if (direct !== '') {
    warnings.push('DISBOX_PASSWORD et DISBOX_PASSWORD_FILE sont définies toutes les deux : la variable est utilisée, le fichier est ignoré. Gardez-en une seule.');
    return direct;
  }
  try {
    return readSecretFile(file, 'DISBOX_PASSWORD_FILE');
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** Crée le dossier de données, réservé au compte qui exécute Disbox (droits sans effet sous Windows). */
function prepareDataDir(path: string, warnings: string[]): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32' || (statSync(path).mode & 0o077) === 0) {
    return;
  }
  try {
    chmodSync(path, 0o700);
  } catch {
    warnings.push(`Le dossier de données (${path}) est ouvert à d’autres comptes de la machine, et Disbox ne peut pas en changer les droits : chmod 700.`);
  }
}

export interface LoadOptions {
  /** Commande d'administration : la longueur du mot de passe se juge au premier démarrage du serveur. */
  readonly command?: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: LoadOptions = {}): Config {
  const problems: string[] = [];
  const warnings: string[] = [];

  const host = env.HOST?.trim() || '127.0.0.1';
  const port = readInteger(env.PORT, 8080, [1, 65_535], 'PORT', problems);
  const dataDir = resolveFromRoot(env.DISBOX_DATA_DIR, join(REPO_ROOT, 'data'));
  const databasePath = join(dataDir, 'disbox.db');
  const webDir = resolveFromRoot(env.DISBOX_WEB_DIR, join(REPO_ROOT, 'apps', 'web', 'dist'));

  const password = readPassword(env, problems, warnings);
  if (password === '') {
    problems.push("DISBOX_PASSWORD est obligatoire (ou DISBOX_PASSWORD_FILE) : c'est le mot de passe de l'interface.");
  } else if (password === null) {
    // Fichier illisible : déjà signalé.
  } else if (password.length < 8) {
    problems.push('DISBOX_PASSWORD doit contenir au moins 8 caractères.');
  } else if (password.length < 12) {
    if (options.command !== true && !existsSync(databasePath)) {
      problems.push('DISBOX_PASSWORD doit contenir au moins 12 caractères pour une nouvelle installation.');
    }
    warnings.push('DISBOX_PASSWORD est court : 12 caractères ou plus sont recommandés.');
  }

  const rawChunk = (env.DISBOX_CHUNK_SIZE_MIB ?? '').trim().toLowerCase();
  const chunkMode = rawChunk === '' || rawChunk === 'auto' ? 'auto' : 'fixed';
  const chunkCeilingMib =
    chunkMode === 'auto'
      ? MAX_CHUNK_SIZE / MIB
      : readInteger(rawChunk, MAX_CHUNK_SIZE / MIB, [MIN_CHUNK_SIZE / MIB, MAX_CHUNK_SIZE / MIB], 'DISBOX_CHUNK_SIZE_MIB', problems);
  if (chunkMode === 'fixed' && chunkCeilingMib === 8) {
    warnings.push(
      'DISBOX_CHUNK_SIZE_MIB=8 limite les morceaux à 8 Mio (ancienne valeur par défaut) : mettez « auto » pour utiliser le maximum accepté par Discord.',
    );
  }
  const chunkReprobeDays = readInteger(env.DISBOX_CHUNK_REPROBE_DAYS, 30, [0, 3650], 'DISBOX_CHUNK_REPROBE_DAYS', problems);
  const trashDays = readInteger(env.DISBOX_TRASH_DAYS, 30, [0, 3650], 'DISBOX_TRASH_DAYS', problems);
  const backupIntervalHours = readInteger(env.DISBOX_BACKUP_INTERVAL_HOURS, 24, [0, 8760], 'DISBOX_BACKUP_INTERVAL_HOURS', problems);
  const backupKeep = readInteger(env.DISBOX_BACKUP_KEEP, 7, [1, 100], 'DISBOX_BACKUP_KEEP', problems);
  let publicOrigin: string | null = null;
  const rawOrigin = (env.DISBOX_PUBLIC_ORIGIN ?? '').trim();
  if (rawOrigin !== '') {
    try {
      const url = new URL(rawOrigin);
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.pathname !== '/' || url.search !== '') {
        throw new TypeError('origine');
      }
      publicOrigin = url.origin;
    } catch {
      problems.push('DISBOX_PUBLIC_ORIGIN doit être une origine, par exemple https://disbox.exemple.fr (sans chemin).');
    }
  }
  const sessionDays = readInteger(env.DISBOX_SESSION_DAYS, 30, [1, 365], 'DISBOX_SESSION_DAYS', problems);
  const sessionIdleDays = readInteger(env.DISBOX_SESSION_IDLE_DAYS, 14, [0, 365], 'DISBOX_SESSION_IDLE_DAYS', problems);
  if ((env.DISBOX_SESSION_SECRET ?? '').trim() !== '') {
    warnings.push('DISBOX_SESSION_SECRET ne sert plus (les sessions sont rangées dans la base) : vous pouvez retirer cette variable.');
  }
  const trustProxy = readTrustProxy(env.DISBOX_TRUST_PROXY, problems);

  const rawLevel = (env.DISBOX_LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (!LOG_LEVELS.includes(rawLevel)) {
    problems.push('DISBOX_LOG_LEVEL doit valoir debug, info, warn ou error.');
  }
  const logLevel = (LOG_LEVELS.includes(rawLevel) ? rawLevel : 'info') as LogLevel;

  if (problems.length > 0 || password === null) {
    throw new ConfigError(problems);
  }

  prepareDataDir(dataDir, warnings);

  return {
    host,
    port,
    dataDir,
    databasePath,
    webDir,
    password,
    sessionTtlMs: sessionDays * 86_400_000,
    sessionIdleMs: sessionIdleDays * 86_400_000,
    trustProxy,
    chunkCeilingMib,
    chunkMode,
    chunkReprobeDays,
    trashDays,
    backupIntervalHours,
    backupKeep,
    publicOrigin,
    logLevel,
    warnings,
  };
}
