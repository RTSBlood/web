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
}

export const RENAME_WEBHOOK_SETTING = 'backup.renameWebhook';
/** La liste des clés d'accès vient d'une mise à jour ou d'une restauration : l'utilisateur doit la relire. */
export const PASSKEY_REVIEW_SETTING = 'passkeys.reviewNeeded';
