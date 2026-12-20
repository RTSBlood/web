/** `localStorage` peut être bloqué (navigation privée, données refusées) : on ne plante jamais. */
export function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSetting(key: string, value: string | null): void {
  try {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // Préférence non conservée : elle reste appliquée pour la session en cours.
  }
}

export type DownloadMode = 'auto' | 'server';

const DOWNLOAD_MODE_KEY = 'disbox:download-mode';
const DRIVE_KEY = 'disbox:drive';

export function readDownloadMode(): DownloadMode {
  return readSetting(DOWNLOAD_MODE_KEY) === 'server' ? 'server' : 'auto';
}

export function writeDownloadMode(mode: DownloadMode): void {
  writeSetting(DOWNLOAD_MODE_KEY, mode === 'auto' ? null : mode);
}

export function readLastDrive(): string | null {
  return readSetting(DRIVE_KEY);
}

export function writeLastDrive(driveId: string): void {
  writeSetting(DRIVE_KEY, driveId);
}

const CONCURRENCY_KEY = 'disbox:upload-concurrency';
export const UPLOAD_CONCURRENCY_CHOICES = [1, 2, 3, 4] as const;
export const DEFAULT_UPLOAD_CONCURRENCY = 3;

/** Réglage « Envois simultanés » : nombre maximal de morceaux envoyés en même temps. */
export function readUploadConcurrency(): number {
  const value = Number(readSetting(CONCURRENCY_KEY));
  return Number.isInteger(value) && value >= 1 && value <= 4 ? value : DEFAULT_UPLOAD_CONCURRENCY;
}

export function writeUploadConcurrency(value: number): void {
  writeSetting(CONCURRENCY_KEY, value === DEFAULT_UPLOAD_CONCURRENCY ? null : String(value));
}

export type FolderDownloadMode = 'auto' | 'folders' | 'zip';
const FOLDER_MODE_KEY = 'disbox:folder-download';

/** Réglage « Téléchargement de dossiers » : recréer les dossiers (Chrome, Edge) ou archive ZIP. */
export function readFolderDownloadMode(): FolderDownloadMode {
  const value = readSetting(FOLDER_MODE_KEY);
  return value === 'folders' || value === 'zip' ? value : 'auto';
}

export function writeFolderDownloadMode(mode: FolderDownloadMode): void {
  writeSetting(FOLDER_MODE_KEY, mode === 'auto' ? null : mode);
}

const FOLDER_PICKED_KEY = 'disbox:folder-picked';

/**
 * Vrai une fois qu'un dossier de destination a été accepté : le navigateur rouvre ensuite son
 * sélecteur dans le dernier dossier choisi, l'explication préalable devient inutile.
 */
export function readFolderPicked(): boolean {
  return readSetting(FOLDER_PICKED_KEY) === '1';
}

export function writeFolderPicked(): void {
  writeSetting(FOLDER_PICKED_KEY, '1');
}
