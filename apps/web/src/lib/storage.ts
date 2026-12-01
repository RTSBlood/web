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
