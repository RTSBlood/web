import type {
  ApiErrorBody,
  BackupOverview,
  CreateFileBody,
  DriveSummary,
  FileDetail,
  FileEntry,
  IntegrityReport,
  MigrationBackup,
  PasskeyInfo,
  PasskeyOverview,
  RestoreBody,
  RestoreResult,
  RestoreSummary,
  ServerConfig,
  SessionInfo,
  TrashItem,
  UpdateDriveBody,
  UpdateFileBody,
} from '@disbox/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let onSessionLost: (() => void) | undefined;

/** Appelé quand le serveur signale une session expirée, pour réafficher la connexion. */
export function setSessionLostHandler(handler: (() => void) | undefined): void {
  onSessionLost = handler;
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? null : JSON.stringify(body),
      credentials: 'same-origin',
      signal: signal ?? null,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw new ApiError(0, 'NETWORK', 'Impossible de joindre le serveur Disbox. Vérifiez qu’il est démarré.', {
      cause: error,
    });
  }
  if (response.status === 204) {
    return undefined as T;
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (data as ApiErrorBody | null)?.error;
    if (error?.code === 'UNAUTHENTICATED') {
      onSessionLost?.();
    }
    throw new ApiError(response.status, error?.code ?? 'INTERNAL', error?.message ?? `Erreur du serveur (${response.status}).`);
  }
  return data as T;
}

const drivePath = (driveId: string): string => `/drives/${driveId}`;
const filePath = (driveId: string, id: number): string => `${drivePath(driveId)}/files/${id}`;

export const api = {
  session: () => request<{ authenticated: boolean; passkeys: boolean }>('GET', '/session'),
  passkeyLoginOptions: () => request<Record<string, unknown>>('POST', '/session/passkey/options'),
  passkeyLogin: (response: Record<string, unknown>) => request<void>('POST', '/session/passkey', { response }),
  passkeys: () => request<PasskeyOverview>('GET', '/passkeys'),
  passkeyRegistrationOptions: (password: string) => request<Record<string, unknown>>('POST', '/passkeys/options', { password }),
  registerPasskey: (name: string, response: Record<string, unknown>) =>
    request<{ passkey: PasskeyInfo }>('POST', '/passkeys', { name, response }),
  /** La liste reprise d'une mise à jour ou d'une restauration a été relue. */
  passkeysReviewed: () => request<void>('POST', '/passkeys/reviewed'),
  renamePasskey: (id: string, name: string) => request<void>('PATCH', `/passkeys/${encodeURIComponent(id)}`, { name }),
  deletePasskey: (id: string, password: string) => request<void>('DELETE', `/passkeys/${encodeURIComponent(id)}`, { password }),
  login: (password: string) => request<void>('POST', '/session', { password }),
  logout: () => request<void>('DELETE', '/session'),
  sessions: () => request<{ sessions: SessionInfo[] }>('GET', '/sessions'),
  closeSession: (id: string) => request<void>('DELETE', `/sessions/${encodeURIComponent(id)}`),
  /** Ferme toutes les sessions, celle-ci comprise. */
  closeAllSessions: () => request<void>('DELETE', '/sessions'),
  config: () => request<ServerConfig>('GET', '/config'),

  drives: async () => (await request<{ drives: DriveSummary[] }>('GET', '/drives')).drives,
  createDrive: async (webhookUrl: string, name: string) =>
    (await request<{ drive: DriveSummary }>('POST', '/drives', { webhookUrl, name })).drive,
  updateDrive: async (driveId: string, body: UpdateDriveBody) =>
    (await request<{ drive: DriveSummary }>('PATCH', drivePath(driveId), body)).drive,
  removeDrive: (driveId: string) => request<void>('DELETE', drivePath(driveId)),
  webhookUrl: async (driveId: string) =>
    (await request<{ webhookUrl: string }>('GET', `${drivePath(driveId)}/credentials`)).webhookUrl,

  /** Arborescence (hors corbeille) et nombre d'éléments dans la corbeille. */
  files: (driveId: string, signal?: AbortSignal) =>
    request<{
      files: FileEntry[];
      trashCount: number;
      damaged: number[];
      /** Base restaurée : rien n'est supprimé définitivement avant l'accord de l'utilisateur. */
      purgeSuspended: boolean;
    }>('GET', `${drivePath(driveId)}/files`, undefined, signal),
  file: async (driveId: string, id: number) => (await request<{ file: FileDetail }>('GET', filePath(driveId, id))).file,
  createFile: async (driveId: string, body: CreateFileBody) =>
    (await request<{ file: FileEntry }>('POST', `${drivePath(driveId)}/files`, body)).file,
  updateFile: async (driveId: string, id: number, body: UpdateFileBody) =>
    (await request<{ file: FileEntry }>('PATCH', filePath(driveId, id), body)).file,
  deleteFile: (driveId: string, id: number) => request<void>('DELETE', filePath(driveId, id)),
  /** Clé du contenu (base64url) d'un fichier chiffré, `null` pour un fichier en clair. */
  fileKey: async (driveId: string, id: number) =>
    (await request<{ key: string | null }>('GET', `${filePath(driveId, id)}/key`)).key,

  downloadUrl: (driveId: string, id: number) => `/api${filePath(driveId, id)}/download`,
  previewUrl: (driveId: string, id: number) => `/api${filePath(driveId, id)}/preview`,
  trashFile: (driveId: string, id: number) =>
    request<{ item: TrashItem; purging: boolean }>('POST', `${filePath(driveId, id)}/trash`),
  trash: (driveId: string, signal?: AbortSignal) =>
    request<{ items: TrashItem[]; retentionDays: number; suspendedSince: string | null }>('GET', `${drivePath(driveId)}/trash`, undefined, signal),
  restoreTrash: (driveId: string, rootId: number) =>
    request<RestoreResult>('POST', `${drivePath(driveId)}/trash/${rootId}/restore`),
  purgeTrash: (driveId: string, rootId: number) => request<{ purging: boolean }>('DELETE', `${drivePath(driveId)}/trash/${rootId}`),
  emptyTrash: (driveId: string) => request<{ purging: boolean }>('DELETE', `${drivePath(driveId)}/trash`),
  integrity: (driveId: string) => request<{ report: IntegrityReport | null }>('GET', `${drivePath(driveId)}/integrity`),
  startIntegrity: (driveId: string, deep: boolean) =>
    request<{ report: IntegrityReport }>('POST', `${drivePath(driveId)}/integrity`, { deep }),
  cancelIntegrity: (driveId: string) => request<{ cancelled: boolean }>('DELETE', `${drivePath(driveId)}/integrity`),
  migrationBackups: () => request<{ files: MigrationBackup[] }>('GET', '/migration-backups'),
  deleteMigrationBackup: (name: string) => request<void>('DELETE', `/migration-backups/${encodeURIComponent(name)}`),
  backups: () => request<BackupOverview>('GET', '/backups'),
  backupNow: () => request<{ running: boolean }>('POST', '/backups'),
  setRenameWebhook: (renameWebhook: boolean) => request<{ renameWebhook: boolean }>('PATCH', '/backups', { renameWebhook }),
  /** Après une restauration : la corbeille et les anciennes sauvegardes peuvent de nouveau être supprimées de Discord. */
  resumePurges: () => request<void>('POST', '/purges/resume'),
  /** Contenu d'une sauvegarde (la dernière si `manifestId` est `null`), sans rien restaurer. */
  previewRestore: async (webhookUrl: string, manifestId: string | null) =>
    (await request<{ summary: RestoreSummary }>('POST', '/restore/preview', { webhookUrl, ...(manifestId ? { manifestId } : {}) })).summary,
  /** Restaure, sur une installation vide, la sauvegarde dont le résumé a été confirmé. */
  restore: async (body: RestoreBody) => (await request<{ drives: DriveSummary[] }>('POST', '/restore', body)).drives,
  /**
   * Prépare une archive ZIP ; `url` se télécharge ensuite par le navigateur (valable 10 minutes).
   * `omitted` : fichiers illisibles, absents de l'archive.
   */
  createArchive: (driveId: string, ids: readonly number[]) =>
    request<{ name: string; url: string; omitted: string[] }>('POST', `${drivePath(driveId)}/archives`, { ids }),
};

export type Api = typeof api;

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return 'Opération annulée.';
  }
  return error instanceof Error ? error.message : 'Erreur inconnue.';
}
