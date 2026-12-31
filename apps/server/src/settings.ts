import type { DatabaseSync } from 'node:sqlite';

/** Réglages de l'instance rangés dans la table `settings` (valeurs JSON). */
export class SettingsRepo {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get<T>(key: string, fallback: T): T {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) {
      return fallback;
    }
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  set(key: string, value: unknown): void {
    this.#db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  remove(key: string): void {
    this.#db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}

/** Le fichier de la base reste à réécrire : posé par chaque migration, retiré une fois la réécriture faite. */
export const REWRITE_SETTING = 'db.rewriteNeeded';
/** Date (ISO) depuis laquelle une sauvegarde neuve est attendue, sans attendre l'intervalle habituel. */
export const BACKUP_REQUIRED_SETTING = 'backup.requiredSince';
export const RENAME_WEBHOOK_SETTING = 'backup.renameWebhook';
/** La liste des clés d'accès vient d'une mise à jour ou d'une restauration : l'utilisateur doit la relire. */
export const PASSKEY_REVIEW_SETTING = 'passkeys.reviewNeeded';
/**
 * Date (ISO) de la restauration depuis laquelle plus rien n'est supprimé sur Discord (corbeille, anciennes
 * sauvegardes) : la base restaurée est plus ancienne que ce qui s'y trouve. L'utilisateur reprend les suppressions.
 */
export const PURGE_SUSPENDED_SETTING = 'purge.suspendedSince';
