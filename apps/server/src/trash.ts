import type { DatabaseSync } from 'node:sqlite';
import {
  nextAvailableName,
  parseChunkList,
  serializeChunks,
  type DiscordWebhookClient,
  type FileType,
  type RestoreResult,
  type TrashItem,
} from '@disbox/shared';
import { FieldDecryptionError, type FieldCipher } from './crypto/envelope.ts';
import { HttpError } from './errors.ts';
import { citedMessageIds, unreadableName, type FilesRepo } from './files-repo.ts';
import type { Logger } from './logger.ts';
import { PURGE_SUSPENDED_SETTING, SettingsRepo } from './settings.ts';
import { rollbackTo } from './transaction.ts';

const DAY_MS = 86_400_000;

interface TrashRoot {
  readonly id: number;
  readonly name: string;
  readonly type: FileType;
  readonly deleted_at: string;
  readonly original_parent_id: number | null;
  readonly count: number;
  readonly size: number;
  readonly purging: number;
}

/** Sous-arbre vivant d'un élément (lui compris), insensible aux cycles. */
const SUBTREE = `
  WITH RECURSIVE subtree (id) AS (
    SELECT id FROM files WHERE user_id = :driveId AND id = :id AND deleted_at IS NULL
    UNION
    SELECT f.id FROM files f JOIN subtree s ON f.parent_id = s.id WHERE f.user_id = :driveId AND f.deleted_at IS NULL
  )`;

/** Corbeille : mise à la corbeille, liste, restauration et préparation des suppressions définitives. */
export class TrashRepo {
  readonly #db: DatabaseSync;
  readonly #cipher: FieldCipher;
  readonly #files: FilesRepo;
  readonly #retentionDays: number;
  readonly #now: () => string;

  constructor(db: DatabaseSync, cipher: FieldCipher, files: FilesRepo, retentionDays: number, now: () => string = () => new Date().toISOString()) {
    this.#db = db;
    this.#cipher = cipher;
    this.#files = files;
    this.#retentionDays = retentionDays;
    this.#now = now;
  }

  /** Met un élément et tout son contenu à la corbeille, en une transaction. */
  trash(driveId: string, id: number): TrashItem {
    this.#files.requireEntry(driveId, id);
    const now = this.#now();
    this.#db.exec('SAVEPOINT trash');
    try {
      this.#db
        .prepare(`${SUBTREE} UPDATE files SET deleted_at = :now, trash_root = :id WHERE id IN (SELECT id FROM subtree)`)
        .run({ driveId, id, now });
      // La racine est détachée de son dossier : une suppression en cascade ne pourra pas l'emporter.
      this.#db.prepare('UPDATE files SET original_parent_id = parent_id, parent_id = NULL WHERE user_id = ? AND id = ?').run(driveId, id);
      this.#db.exec('RELEASE trash');
    } catch (error) {
      rollbackTo(this.#db, 'trash');
      throw error;
    }
    return this.#item(driveId, id);
  }

  list(driveId: string): TrashItem[] {
    const live = new Map(this.#files.list(driveId).map((entry) => [entry.id, entry]));
    return this.#roots(driveId)
      .map((root) => this.#toItem(root, live))
      .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  count(driveId: string): number {
    const row = this.#db
      .prepare('SELECT count(*) AS total FROM files WHERE user_id = ? AND deleted_at IS NOT NULL AND id = trash_root')
      .get(driveId) as { total: number };
    return row.total;
  }

  /** Remet l'élément à sa place (ou à la racine si son dossier n'existe plus), sous un nom libre. */
  restore(driveId: string, rootId: number): RestoreResult {
    const root = this.#roots(driveId, rootId)[0];
    if (!root) {
      throw new HttpError('NOT_FOUND', 'Élément introuvable dans la corbeille.');
    }
    if (root.purging) {
      throw new HttpError('CONFLICT', 'La suppression définitive de cet élément est déjà en cours.');
    }
    const parent =
      root.original_parent_id === null
        ? null
        : (this.#db
            .prepare("SELECT id FROM files WHERE user_id = ? AND id = ? AND type = 'directory' AND deleted_at IS NULL")
            .get(driveId, root.original_parent_id) as { id: number } | undefined);
    const destination = parent?.id ?? null;
    const name = this.#nameOf(root);
    if (name === null) {
      throw new HttpError('CONFLICT', 'Cet élément est illisible (donnée chiffrée altérée) : il peut seulement être supprimé.');
    }
    const free = nextAvailableName(name, this.#files.namesIn(driveId, destination));
    this.#db.exec('SAVEPOINT restore');
    try {
      // Place et nom libres d'abord (la racine est encore à la corbeille, hors de l'index d'unicité).
      this.#db
        .prepare('UPDATE files SET parent_id = ?, original_parent_id = NULL, name = ?, name_hmac = ?, updated_at = ? WHERE id = ?')
        .run(destination, this.#cipher.encrypt('files', 'name', rootId, free), this.#cipher.nameHmac(free), this.#now(), rootId);
      this.#db
        .prepare('UPDATE files SET deleted_at = NULL, trash_root = NULL WHERE user_id = ? AND trash_root = ?')
        .run(driveId, rootId);
      this.#db.exec('RELEASE restore');
    } catch (error) {
      rollbackTo(this.#db, 'restore');
      throw error;
    }
    const [file] = this.#files.list(driveId).filter((entry) => entry.id === rootId);
    if (!file) {
      throw new HttpError('INTERNAL', 'Restauration incomplète.');
    }
    return { file, renamedTo: free === name ? null : free, movedToRoot: root.original_parent_id !== null && destination === null };
  }

  /** Demande la suppression définitive d'un élément de la corbeille, ou de toute la corbeille. */
  markForPurge(driveId: string, rootId: number | null): number {
    const result =
      rootId === null
        ? this.#db.prepare("UPDATE files SET status = 'deleting' WHERE user_id = ? AND deleted_at IS NOT NULL").run(driveId)
        : this.#db
            .prepare("UPDATE files SET status = 'deleting' WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_root = ?")
            .run(driveId, rootId);
    if (rootId !== null && Number(result.changes) === 0) {
      throw new HttpError('NOT_FOUND', 'Élément introuvable dans la corbeille.');
    }
    return Number(result.changes);
  }

  #roots(driveId: string, rootId?: number): TrashRoot[] {
    return this.#db
      .prepare(
        `SELECT r.id, r.name, r.type, r.deleted_at, r.original_parent_id,
                count(f.id) AS count,
                sum(CASE WHEN f.type = 'file' THEN f.size ELSE 0 END) AS size,
                max(f.status = 'deleting') AS purging
         FROM files r JOIN files f ON f.user_id = r.user_id AND f.trash_root = r.id AND f.deleted_at IS NOT NULL
         WHERE r.user_id = :driveId AND r.deleted_at IS NOT NULL AND r.id = r.trash_root ${rootId === undefined ? '' : 'AND r.id = :rootId'}
         GROUP BY r.id`,
      )
      .all(rootId === undefined ? { driveId } : { driveId, rootId }) as unknown as TrashRoot[];
  }

  #item(driveId: string, rootId: number): TrashItem {
    const root = this.#roots(driveId, rootId)[0];
    if (!root) {
      throw new HttpError('NOT_FOUND', 'Élément introuvable dans la corbeille.');
    }
    return this.#toItem(root, new Map(this.#files.list(driveId).map((entry) => [entry.id, entry])));
  }

  /** Nom de l'élément, ou `null` si la base ne permet plus de le lire. */
  #nameOf(root: TrashRoot): string | null {
    try {
      return this.#cipher.decrypt('files', 'name', root.id, root.name);
    } catch (error) {
      if (error instanceof FieldDecryptionError) {
        return null;
      }
      throw error;
    }
  }

  #toItem(root: TrashRoot, live: ReadonlyMap<number, { id: number; parentId: number | null; name: string }>): TrashItem {
    let originalPath: string | null = '/';
    if (root.original_parent_id !== null) {
      const names: string[] = [];
      const seen = new Set<number>();
      let current = live.get(root.original_parent_id);
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        names.unshift(current.name);
        current = current.parentId === null ? undefined : live.get(current.parentId);
      }
      originalPath = names.length === 0 ? null : `/${names.join('/')}`;
    }
    const name = this.#nameOf(root);
    return {
      id: root.id,
      name: name ?? unreadableName(root.type, root.id),
      ...(name === null ? { unreadable: true } : {}),
      type: root.type,
      size: root.size,
      count: root.count,
      deletedAt: root.deleted_at,
      originalPath,
      purgeAt: this.#retentionDays > 0 ? new Date(Date.parse(root.deleted_at) + this.#retentionDays * DAY_MS).toISOString() : null,
      purging: root.purging === 1,
    };
  }
}

export interface PurgerDeps {
  readonly db: DatabaseSync;
  readonly cipher: FieldCipher;
  /** Client Discord du disque, ou `null` si le disque a été retiré de Disbox. */
  readonly clientFor: (driveId: string) => DiscordWebhookClient | null;
  readonly logger: Logger;
  readonly retentionDays: number;
  readonly now?: () => number;
}

/**
 * Suppressions définitives, côté serveur (le navigateur peut être fermé) : messages Discord d'abord,
 * au rythme permis par Discord, puis lignes de la base. Une purge interrompue (redémarrage, Discord
 * injoignable) reprend au passage suivant : les éléments concernés gardent le statut `deleting`.
 * Après la restauration d'une sauvegarde, rien n'est supprimé avant l'accord de l'utilisateur (`resume`).
 */
export class TrashPurger {
  readonly #deps: PurgerDeps;
  readonly #settings: SettingsRepo;
  readonly #now: () => number;
  readonly #controller = new AbortController();
  #running: Promise<void> | null = null;
  #again = false;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: PurgerDeps) {
    this.#deps = deps;
    this.#settings = new SettingsRepo(deps.db);
    this.#now = deps.now ?? Date.now;
  }

  /** Date de la restauration depuis laquelle les suppressions définitives sont suspendues, ou `null`. */
  get suspendedSince(): string | null {
    return this.#settings.get<string | null>(PURGE_SUSPENDED_SETTING, null);
  }

  /** L'utilisateur a vérifié la base restaurée : les suppressions reprennent. */
  resume(): void {
    if (this.#deps.retentionDays === 0) {
      // Sans durée de conservation, ce qui est resté à la corbeille pendant la suspension part maintenant.
      this.#deps.db.prepare("UPDATE files SET status = 'deleting' WHERE deleted_at IS NOT NULL").run();
    }
    this.#settings.remove(PURGE_SUSPENDED_SETTING);
    this.schedule();
  }

  /** Premier passage tout de suite, puis toutes les heures. */
  start(intervalMs = 3_600_000): void {
    const since = this.suspendedSince;
    if (since !== null) {
      this.#deps.logger.warn(
        'Suppressions définitives suspendues depuis la restauration de la base : vérifiez vos fichiers, puis reprenez-les dans Paramètres → Sauvegardes',
        { since },
      );
    }
    this.schedule();
    this.#timer ??= setInterval(() => this.schedule(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#controller.abort();
  }

  schedule(): void {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = this.#run()
      .catch((error: unknown) => {
        // Base inaccessible (disque plein) : les éléments gardent leur statut, la purge reprend au passage suivant.
        this.#deps.logger.warn('Corbeille : purge reportée', { error });
      })
      .finally(() => {
        this.#running = null;
        if (this.#again) {
          this.#again = false;
          this.schedule();
        }
      });
  }

  /** Attend la fin des purges en cours (tests, arrêt propre). */
  async idle(): Promise<void> {
    while (this.#running) {
      await this.#running;
    }
  }

  async #run(): Promise<void> {
    const { db, retentionDays } = this.#deps;
    if (this.suspendedSince !== null) {
      return;
    }
    if (retentionDays > 0) {
      const cutoff = new Date(this.#now() - retentionDays * DAY_MS).toISOString();
      db.prepare("UPDATE files SET status = 'deleting' WHERE deleted_at IS NOT NULL AND deleted_at <= ? AND status <> 'deleting'").run(cutoff);
    }
    const skipped = new Set<string>();
    for (;;) {
      if (this.#controller.signal.aborted) {
        return;
      }
      const next = db
        .prepare(
          "SELECT DISTINCT user_id, trash_root FROM files WHERE deleted_at IS NOT NULL AND status = 'deleting' ORDER BY trash_root",
        )
        .all() as { user_id: string; trash_root: number }[];
      const target = next.find((row) => !skipped.has(`${row.user_id}/${row.trash_root}`));
      if (!target) {
        return;
      }
      try {
        await this.#purge(target.user_id, target.trash_root);
      } catch (error) {
        skipped.add(`${target.user_id}/${target.trash_root}`);
        if (this.#controller.signal.aborted) {
          return;
        }
        this.#deps.logger.warn('Corbeille : suppression définitive reportée', {
          drive: target.user_id.slice(0, 12),
          item: target.trash_root,
          error,
        });
      }
    }
  }

  async #purge(driveId: string, rootId: number): Promise<void> {
    const { db, cipher, logger } = this.#deps;
    const client = this.#deps.clientFor(driveId);
    if (!client) {
      throw new Error('disque retiré de Disbox : ses messages Discord ne peuvent plus être supprimés');
    }
    const files = db
      .prepare("SELECT id, content FROM files WHERE user_id = ? AND trash_root = ? AND type = 'file' AND content IS NOT NULL")
      .all(driveId, rootId) as { id: number; content: string }[];
    const save = db.prepare('UPDATE files SET content = ? WHERE id = ?');
    // Messages encore cités ailleurs (import en double d'une ancienne instance, par exemple) : ils
    // restent sur Discord, sinon l'autre copie deviendrait illisible. Ils partiront avec la dernière.
    const elsewhere = citedMessageIds(db, cipher, driveId, rootId);
    let deleted = 0;
    let kept = 0;
    for (const file of files) {
      let chunks: ReturnType<typeof parseChunkList>;
      try {
        chunks = parseChunkList(cipher.decrypt('files', 'content', file.id, file.content));
      } catch {
        // Liste illisible : rien de sûr à supprimer sur Discord.
        chunks = { encryption: null, chunks: [] };
      }
      let remaining = [...chunks.chunks];
      while (remaining.length > 0) {
        const [chunk, ...rest] = remaining;
        if (chunk && elsewhere.has(chunk.messageId)) {
          kept += 1;
        } else if (chunk) {
          await client.deleteMessage(chunk.messageId, this.#controller.signal);
          deleted += 1;
        }
        remaining = rest;
        // Avancement enregistré régulièrement : une reprise ne refait pas tout.
        if (remaining.length > 0 && remaining.length % 10 === 0) {
          save.run(cipher.encrypt('files', 'content', file.id, serializeChunks(remaining, chunks.encryption)), file.id);
        }
      }
      save.run(null, file.id);
    }
    const removed = db.prepare('DELETE FROM files WHERE user_id = ? AND trash_root = ?').run(driveId, rootId);
    logger.info('Corbeille : élément supprimé définitivement', {
      drive: driveId.slice(0, 12),
      item: rootId,
      elements: Number(removed.changes),
      messages: deleted,
      ...(kept > 0 ? { kept } : {}),
    });
  }
}
