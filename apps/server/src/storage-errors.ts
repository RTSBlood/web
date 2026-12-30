/** Codes primaires de SQLite (les codes étendus les gardent dans leurs 8 bits de poids faible). */
const SQLITE_READONLY = 8;
const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

const DATA_DIR_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'EEXIST', 'ENOTDIR', 'EIO']);

function sqliteCode(error: unknown): number | null {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' ? errcode & 0xff : null;
}

/** Le fichier de la base est abîmé : ce n'est plus une base SQLite, ou son contenu est incohérent. */
export function isDamagedDatabase(error: unknown): boolean {
  const sqlite = sqliteCode(error);
  return sqlite === SQLITE_CORRUPT || sqlite === SQLITE_NOTADB;
}

/** Panne de stockage courante, expliquée en français et sans détail interne ; `null` pour toute autre erreur. */
export function storageProblem(error: unknown): string | null {
  const { code } = (error ?? {}) as { code?: unknown };
  const sqlite = sqliteCode(error);
  if (code === 'ENOSPC' || code === 'EDQUOT' || sqlite === SQLITE_FULL) {
    return 'Le disque du serveur est plein : libérez de la place, puis réessayez.';
  }
  if (sqlite === SQLITE_READONLY || sqlite === SQLITE_IOERR || sqlite === SQLITE_CANTOPEN) {
    return 'La base de données refuse cette opération : vérifiez la place libre et les droits du dossier de données du serveur.';
  }
  if (typeof code === 'string' && DATA_DIR_CODES.has(code)) {
    return 'Impossible d’écrire dans le dossier de données du serveur : vérifiez ses droits et l’état du disque.';
  }
  return null;
}

/** Écriture facultative : `false` si le stockage la refuse (disque plein) ; toute autre erreur ressort. */
export function tryWrite(write: () => unknown): boolean {
  try {
    write();
    return true;
  } catch (error) {
    if (storageProblem(error) === null) {
      throw error;
    }
    return false;
  }
}

/** Cause d'un échec, prête à être affichée dans les paramètres. */
export function failureReason(error: unknown): string {
  return (storageProblem(error) ?? (error instanceof Error ? error.message : String(error))).slice(0, 500);
}
