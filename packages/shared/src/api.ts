import type { ChunkRef, ContentEncryption } from './chunks.ts';

/* Contrat de l'API HTTP entre l'interface et le serveur (préfixe `/api`). */

export type FileType = 'file' | 'directory';

/** `uploading` : envoi interrompu, reprenable. `deleting` : suppression interrompue. */
export type FileStatus = 'complete' | 'uploading' | 'deleting';

export interface FileEntry {
  readonly id: number;
  readonly parentId: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly size: number;
  readonly status: FileStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Nom abîmé en base, remplacé ici : l'élément peut seulement être supprimé (un dossier s'ouvre encore). */
  readonly unreadable?: true;
}

/** Empreinte du fichier local, pour reprendre un envoi interrompu avec le bon fichier. */
export interface UploadSource {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  /** SHA-256 du premier et du dernier Mio du fichier. */
  readonly sample: string;
}

export interface FileDetail extends FileEntry {
  readonly chunks: readonly ChunkRef[];
  /** Chiffrement du contenu sur Discord (`null` : en clair). */
  readonly encryption: ContentEncryption;
  readonly source: UploadSource | null;
}

export interface DriveSummary {
  /** SHA-256 de l'URL canonique du webhook. */
  readonly id: string;
  readonly name: string;
  /** Taille de morceau apprise pour ce disque (palier accepté par Discord), sinon `null`. */
  readonly chunkSize: number | null;
  /** Date de la dernière détection complète de la limite, ou `null` si elle est à refaire. */
  readonly chunkProbedAt: string | null;
  /** Les nouveaux fichiers de ce disque sont chiffrés avant l'envoi à Discord. */
  readonly encryptContent: boolean;
  /** La base est sauvegardée (chiffrée) sur ce disque. */
  readonly backupEnabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Nom ou webhook abîmé en base : le disque ne s'ouvre pas, il peut seulement être retiré. */
  readonly unreadable?: true;
}

/** D'où vient la clé maîtresse : variable, fichier, ou dossier de données (`generated` : créée à ce démarrage). */
export type MasterKeySource = 'env' | 'file' | 'data-dir' | 'generated';

export interface ServerConfig {
  readonly version: string;
  /** Schéma de la base. */
  readonly schema: number;
  /** Chiffrement au repos : clé active et origine de la clé maîtresse (jamais la clé). */
  readonly encryption: { readonly keyId: string; readonly keySource: MasterKeySource | null };
  /** Plafond des morceaux en Mio (`DISBOX_CHUNK_SIZE_MIB`, 100 en mode `auto`). */
  readonly chunkCeilingMib: number;
  readonly chunkMode: 'auto' | 'fixed';
  /** Jours avant de retenter un palier plus haut ; 0 = jamais. */
  readonly chunkReprobeDays: number;
  /** Jours en corbeille avant suppression définitive ; 0 = suppression immédiate. */
  readonly trashDays: number;
  /** Heures entre deux sauvegardes automatiques de la base sur Discord ; 0 = désactivées. */
  readonly backupIntervalHours: number;
  /** Réglages à revoir, en français : proxy non déclaré, variable devenue inutile… */
  readonly warnings: readonly string[];
}

/** Appareil connecté : une session ouverte. */
export interface SessionInfo {
  readonly id: string;
  /** Navigateur et système, relevés à la connexion : « Firefox sur Linux ». */
  readonly label: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  /** Fermeture automatique si l'appareil ne sert plus d'ici là. */
  readonly expiresAt: string;
  /** Session de l'appareil qui fait la demande. */
  readonly current: boolean;
}

export interface PasskeyInfo {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  /** Synchronisée par le gestionnaire de mots de passe, ou liée à un appareil. */
  readonly backedUp: boolean;
  /** Ligne abîmée ou non enregistrée par ce Disbox : ignorée à la connexion, à supprimer. */
  readonly unreadable: boolean;
}

export interface PasskeyOverview {
  readonly passkeys: readonly PasskeyInfo[];
  /** Identité du site pour WebAuthn, ou `null` si les clés d'accès sont désactivées. */
  readonly rpID: string | null;
  readonly userId: string;
  /** Pourquoi les clés d'accès sont désactivées, en français ; `null` si elles sont utilisables. */
  readonly disabledReason: string | null;
  /** La liste vient d'une mise à jour ou d'une restauration : à relire par l'utilisateur. */
  readonly reviewNeeded: boolean;
}

export type IntegrityReason =
  | 'missing-message'
  | 'missing-attachment'
  | 'unexpected-host'
  | 'size-mismatch'
  | 'hash-mismatch'
  | 'unreadable-list'
  /** Vérification approfondie : aucune empreinte enregistrée, rien à comparer (le fichier n'est pas déclaré abîmé). */
  | 'unverifiable';

export interface IntegrityProblem {
  readonly fileId: number;
  /** Nom et dossier actuels du fichier (`null` s'il a disparu depuis). */
  readonly name: string | null;
  readonly parentId: number | null;
  /** Numéro du morceau (à partir de 1), ou `null` pour le fichier entier. */
  readonly chunk: number | null;
  readonly reason: IntegrityReason;
  /** Raison en français. */
  readonly message: string;
}

export interface IntegrityReport {
  readonly id: number;
  readonly deep: boolean;
  readonly status: 'running' | 'complete' | 'cancelled' | 'interrupted' | 'failed';
  readonly checkedFiles: number;
  readonly totalFiles: number;
  readonly checkedChunks: number;
  readonly totalChunks: number;
  /** Volume à télécharger en mode approfondi. */
  readonly totalBytes: number;
  readonly problems: readonly IntegrityProblem[];
  readonly error: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface BackupState {
  readonly driveId: string;
  readonly createdAt: string;
  readonly manifestId: string | null;
  readonly size: number;
  readonly status: 'running' | 'complete' | 'failed';
  readonly error: string | null;
}

export interface BackupOverview {
  readonly intervalHours: number;
  readonly keep: number;
  readonly renameWebhook: boolean;
  readonly running: boolean;
  /**
   * Date de la restauration depuis laquelle plus rien n'est supprimé sur Discord (corbeille, anciennes
   * sauvegardes), jusqu'à l'accord de l'utilisateur ; `null` en temps normal.
   */
  readonly purgeSuspendedSince: string | null;
  readonly drives: readonly {
    readonly driveId: string;
    readonly name: string;
    readonly backupEnabled: boolean;
    readonly last: BackupState | null;
  }[];
}

/** Contenu d'une sauvegarde, à vérifier avant de la restaurer. */
export interface RestoreSummary {
  readonly manifestId: string;
  /** Empreinte de la sauvegarde : la confirmation ne vaut que pour elle. */
  readonly sha256: string;
  /** Date de la sauvegarde, authentifiée par la clé maîtresse (sauf ancien format). */
  readonly createdAt: string;
  /** Version de Disbox et schéma de la base au moment de la sauvegarde. */
  readonly app: string;
  readonly schema: number;
  readonly drives: readonly { readonly id: string; readonly name: string }[];
  /** Nombre de fichiers, hors corbeille. */
  readonly files: number;
  /** Clés d'accès qu'elle contient : reprises seulement avec un accord explicite. */
  readonly passkeys: readonly { readonly name: string; readonly createdAt: string }[];
}

export interface RestoreBody {
  readonly webhookUrl: string;
  readonly manifestId: string;
  readonly sha256: string;
  readonly keepPasskeys: boolean;
}

/** Copie de la base faite avant une migration, une restauration ou un changement de clé. */
export interface MigrationBackup {
  readonly name: string;
  readonly size: number;
  readonly createdAt: string;
  /** Chiffrée comme la base dont elle vient ; sinon (base v2), elle contient les webhooks en clair. */
  readonly encrypted: boolean;
}

/** Élément mis à la corbeille par l'utilisateur (avec tout ce qu'il contient). */
export interface TrashItem {
  readonly id: number;
  readonly name: string;
  readonly type: FileType;
  /** Taille totale des fichiers concernés. */
  readonly size: number;
  /** Nombre d'éléments concernés, l'élément lui-même compris. */
  readonly count: number;
  readonly deletedAt: string;
  /** Chemin du dossier d'origine (« / » pour la racine), ou `null` s'il n'existe plus. */
  readonly originalPath: string | null;
  /** Date de suppression définitive automatique, ou `null` si la purge est immédiate. */
  readonly purgeAt: string | null;
  /** Suppression définitive en cours. */
  readonly purging: boolean;
  /** Nom abîmé en base, remplacé ici : l'élément ne peut pas être restauré. */
  readonly unreadable?: true;
}

export interface RestoreResult {
  readonly file: FileEntry;
  /** Nouveau nom, si un élément du même nom occupait déjà la place. */
  readonly renamedTo: string | null;
  /** Le dossier d'origine n'existe plus : restauré à la racine. */
  readonly movedToRoot: boolean;
}

export interface CreateDriveBody {
  readonly webhookUrl: string;
  readonly name?: string;
}

export interface UpdateDriveBody {
  readonly name?: string;
  /** Taille apprise ; `null` pour tout redétecter. */
  readonly chunkSize?: number | null;
  /** Avec `chunkSize` : la détection est allée au bout (date posée par le serveur). */
  readonly chunkProbed?: boolean;
  readonly encryptContent?: boolean;
  readonly backupEnabled?: boolean;
}

export interface CreateFileBody {
  readonly parentId: number | null;
  readonly name: string;
  readonly type: FileType;
  readonly status?: FileStatus;
  readonly source?: UploadSource | null;
}

export interface UpdateFileBody {
  readonly name?: string;
  readonly parentId?: number | null;
  readonly size?: number;
  readonly status?: FileStatus;
  readonly chunks?: readonly ChunkRef[];
  readonly source?: UploadSource | null;
}

export type ApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'BAD_CREDENTIALS'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'NAME_TAKEN'
  | 'NOT_EMPTY'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'UPSTREAM'
  | 'INTERNAL';

export interface ApiErrorBody {
  readonly error: {
    readonly code: ApiErrorCode;
    /** Message prêt à afficher, en français. */
    readonly message: string;
  };
}
