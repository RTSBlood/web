/**
 * Vérification d'intégrité d'un disque, côté serveur : pour chaque morceau des fichiers complets,
 * le message existe-t-il encore, porte-t-il sa pièce jointe, sur le CDN attendu, à la bonne taille ?
 * En mode approfondi, la pièce jointe est téléchargée et son SHA-256 comparé (sans clé : c'est
 * l'empreinte de ce qui est sur Discord). Un fichier de Disbox d'origine, sans empreinte, est signalé
 * comme non vérifiable. Limite : un webhook ne liste pas ses messages, les messages
 * orphelins ne peuvent pas être détectés.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DiscordError,
  type DiscordWebhookClient,
  type IntegrityProblem,
  type IntegrityReason,
  type IntegrityReport,
} from '@disbox/shared';
import { CdnAddressError, fetchFromCdn, isCdnUrl } from './cdn.ts';
import { HttpError } from './errors.ts';
import type { FilesRepo } from './files-repo.ts';
import type { Logger } from './logger.ts';
import { failureReason, tryWrite } from './storage-errors.ts';

export const INTEGRITY_REASONS: Record<IntegrityReason, string> = {
  'missing-message': 'Message introuvable sur Discord',
  'missing-attachment': 'Pièce jointe absente',
  'unexpected-host': 'Adresse de pièce jointe inattendue',
  'size-mismatch': 'Taille différente',
  'hash-mismatch': 'Empreinte différente',
  'unreadable-list': 'Liste des morceaux illisible',
  unverifiable: 'Contenu non vérifiable (aucune empreinte enregistrée)',
};

interface StoredProblem {
  readonly fileId: number;
  readonly chunk: number | null;
  readonly reason: IntegrityReason;
}

interface ReportRow {
  readonly id: number;
  readonly drive_id: string;
  readonly deep: number;
  readonly status: IntegrityReport['status'];
  readonly checked_files: number;
  readonly total_files: number;
  readonly checked_chunks: number;
  readonly total_chunks: number;
  readonly total_bytes: number;
  readonly problems: string;
  readonly error: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface IntegrityDeps {
  readonly db: DatabaseSync;
  readonly files: FilesRepo;
  readonly clientFor: (driveId: string) => DiscordWebhookClient;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  readonly now?: () => number;
}

const SAVE_EVERY_MS = 1_000;

/** Vérifications en cours (une par disque) et rapports conservés en base. */
export class IntegrityChecker {
  readonly #deps: IntegrityDeps;
  readonly #now: () => number;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** Dernier échec de chaque disque que la base n'a pas pu enregistrer (disque plein). */
  readonly #unrecorded = new Map<string, { reportId: number; error: string; finishedAt: string }>();

  constructor(deps: IntegrityDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    // Une vérification « en cours » au démarrage a été interrompue par l'arrêt du serveur.
    tryWrite(() =>
      deps.db.prepare("UPDATE integrity_reports SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(new Date(this.#now()).toISOString()),
    );
  }

  /** Lance une vérification ; une seule à la fois par disque. */
  start(driveId: string, deep: boolean): IntegrityReport {
    if (this.#running.has(driveId)) {
      throw new HttpError('CONFLICT', 'Une vérification est déjà en cours pour ce disque.');
    }
    const files = this.#deps.files
      .list(driveId)
      .filter((entry) => entry.type === 'file' && entry.status === 'complete')
      .map((entry) => entry.id);
    let totalChunks = 0;
    let totalBytes = 0;
    for (const id of files) {
      try {
        const { chunks } = this.#deps.files.detail(driveId, id);
        totalChunks += chunks.length;
        totalBytes += chunks.reduce((sum, chunk) => sum + (chunk.size ?? 0), 0);
      } catch {
        // Liste illisible : signalée pendant la vérification.
      }
    }
    const result = this.#deps.db
      .prepare(
        `INSERT INTO integrity_reports (drive_id, deep, status, total_files, total_chunks, total_bytes, started_at)
         VALUES (?, ?, 'running', ?, ?, ?, ?)`,
      )
      .run(driveId, deep ? 1 : 0, files.length, totalChunks, totalBytes, new Date(this.#now()).toISOString());
    const reportId = Number(result.lastInsertRowid);
    const controller = new AbortController();
    const done = this.#run(driveId, reportId, files, deep, controller.signal)
      .catch((error: unknown) => {
        this.#deps.logger.warn('Rapport d’intégrité impossible à enregistrer', { drive: driveId.slice(0, 12), error });
        this.#unrecorded.set(driveId, { reportId, error: failureReason(error), finishedAt: new Date(this.#now()).toISOString() });
      })
      .finally(() => {
        this.#running.delete(driveId);
      });
    this.#running.set(driveId, { controller, done });
    return this.report(driveId) as IntegrityReport;
  }

  cancel(driveId: string): void {
    const running = this.#running.get(driveId);
    if (!running) {
      throw new HttpError('NOT_FOUND', 'Aucune vérification en cours pour ce disque.');
    }
    running.controller.abort(new DOMException('Vérification annulée.', 'AbortError'));
  }

  /** Attend la fin de la vérification d'un disque (tests). */
  async idle(driveId: string): Promise<void> {
    await this.#running.get(driveId)?.done;
  }

  stop(): void {
    for (const { controller } of this.#running.values()) {
      controller.abort(new DOMException('Arrêt du serveur.', 'AbortError'));
    }
  }

  /** Dernier rapport du disque, avec les noms actuels des fichiers concernés. */
  report(driveId: string): IntegrityReport | null {
    const row = this.#deps.db
      .prepare('SELECT * FROM integrity_reports WHERE drive_id = ? ORDER BY id DESC LIMIT 1')
      .get(driveId) as ReportRow | undefined;
    if (!row) {
      return null;
    }
    const live = new Map(this.#deps.files.list(driveId).map((entry) => [entry.id, entry]));
    const problems: IntegrityProblem[] = (JSON.parse(row.problems) as StoredProblem[]).map((problem) => {
      const entry = live.get(problem.fileId);
      return {
        ...problem,
        name: entry?.name ?? null,
        parentId: entry?.parentId ?? null,
        message: INTEGRITY_REASONS[problem.reason],
      };
    });
    const noted = this.#unrecorded.get(driveId);
    const failure = noted?.reportId === row.id ? noted : null;
    const status = row.status === 'running' && !this.#running.has(driveId) ? 'interrupted' : row.status;
    return {
      id: row.id,
      deep: row.deep === 1,
      status: failure ? 'failed' : status,
      checkedFiles: row.checked_files,
      totalFiles: row.total_files,
      checkedChunks: row.checked_chunks,
      totalChunks: row.total_chunks,
      totalBytes: row.total_bytes,
      problems,
      error: failure?.error ?? row.error,
      startedAt: row.started_at,
      finishedAt: failure?.finishedAt ?? row.finished_at,
    };
  }

  /** Fichiers signalés abîmés par le dernier rapport terminé (icône d'alerte dans le tableau). */
  damagedFiles(driveId: string): number[] {
    const row = this.#deps.db
      .prepare("SELECT problems FROM integrity_reports WHERE drive_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
      .get(driveId) as { problems: string } | undefined;
    const problems = row ? (JSON.parse(row.problems) as StoredProblem[]) : [];
    return [...new Set(problems.filter((problem) => problem.reason !== 'unverifiable').map((problem) => problem.fileId))];
  }

  async #run(driveId: string, reportId: number, fileIds: readonly number[], deep: boolean, signal: AbortSignal): Promise<void> {
    const { db, files, logger } = this.#deps;
    const problems: StoredProblem[] = [];
    let checkedFiles = 0;
    let checkedChunks = 0;
    let lastSave = 0;
    const save = (force = false): void => {
      if (!force && this.#now() - lastSave < SAVE_EVERY_MS) {
        return;
      }
      lastSave = this.#now();
      db.prepare('UPDATE integrity_reports SET checked_files = ?, checked_chunks = ?, problems = ? WHERE id = ?').run(
        checkedFiles,
        checkedChunks,
        JSON.stringify(problems),
        reportId,
      );
    };
    const finish = (status: IntegrityReport['status'], error: string | null): void => {
      save(true);
      db.prepare('UPDATE integrity_reports SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(
        status,
        error,
        new Date(this.#now()).toISOString(),
        reportId,
      );
    };

    try {
      const client = this.#deps.clientFor(driveId);
      for (const fileId of fileIds) {
        signal.throwIfAborted();
        let chunks;
        try {
          chunks = files.detail(driveId, fileId).chunks;
        } catch (error) {
          if (error instanceof HttpError && error.code === 'NOT_FOUND') {
            // Fichier supprimé ou mis à la corbeille pendant la vérification.
            checkedFiles += 1;
            continue;
          }
          problems.push({ fileId, chunk: null, reason: 'unreadable-list' });
          checkedFiles += 1;
          continue;
        }
        if (deep && chunks.some((chunk) => chunk.sha256 === undefined)) {
          problems.push({ fileId, chunk: null, reason: 'unverifiable' });
        }
        for (const [index, chunk] of chunks.entries()) {
          signal.throwIfAborted();
          const reason = await this.#checkChunk(client, chunk, deep, signal);
          if (reason) {
            problems.push({ fileId, chunk: index + 1, reason });
          }
          checkedChunks += 1;
          save();
        }
        checkedFiles += 1;
        save();
      }
      finish('complete', null);
      logger.info('Vérification d’intégrité terminée', {
        drive: driveId.slice(0, 12),
        deep,
        chunks: checkedChunks,
        problems: problems.filter((problem) => problem.reason !== 'unverifiable').length,
        unverifiable: problems.filter((problem) => problem.reason === 'unverifiable').length,
      });
    } catch (error) {
      if (signal.aborted) {
        finish('cancelled', null);
        return;
      }
      logger.warn('Vérification d’intégrité interrompue', { drive: driveId.slice(0, 12), error });
      finish('failed', failureReason(error));
    }
  }

  async #checkChunk(
    client: DiscordWebhookClient,
    chunk: { messageId: string; size?: number; sha256?: string },
    deep: boolean,
    signal: AbortSignal,
  ): Promise<IntegrityReason | null> {
    let message;
    try {
      message = await client.getMessage(chunk.messageId, signal);
    } catch (error) {
      if (error instanceof DiscordError && error.kind === 'unknown-message') {
        return 'missing-message';
      }
      throw error;
    }
    const attachment = message.attachments[0];
    if (!attachment) {
      return 'missing-attachment';
    }
    if (!isCdnUrl(attachment.url)) {
      return 'unexpected-host';
    }
    if (chunk.size !== undefined && attachment.size !== chunk.size) {
      return 'size-mismatch';
    }
    if (deep && chunk.sha256 !== undefined) {
      let response: Response;
      try {
        response = await fetchFromCdn(this.#deps.fetch, attachment.url, { signal });
      } catch (error) {
        if (error instanceof CdnAddressError) {
          return 'unexpected-host';
        }
        throw error;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Le CDN Discord a répondu ${response.status}.`);
      }
      const hash = createHash('sha256');
      for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
        hash.update(piece);
      }
      if (hash.digest('hex') !== chunk.sha256) {
        return 'hash-mismatch';
      }
    }
    return null;
  }
}
