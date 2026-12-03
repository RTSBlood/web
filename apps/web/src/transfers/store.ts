import { errorMessage } from '../api.ts';

export type TransferKind = 'upload' | 'download' | 'delete';
export type TransferStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface Transfer {
  readonly id: number;
  readonly kind: TransferKind;
  /** Objet du transfert, tel qu'affiché : « nom du fichier » ou 3 éléments. */
  readonly label: string;
  readonly status: TransferStatus;
  readonly done: number;
  readonly total: number;
  /** Message secondaire : nouvelle tentative, erreur, résultat. */
  readonly detail: string | null;
  /** Fichier concerné, pour afficher la progression sur sa ligne. */
  readonly fileId: number | null;
  readonly startedAt: number | null;
}

export interface TaskContext {
  readonly signal: AbortSignal;
  progress(done: number, total: number): void;
  note(detail: string | null): void;
  bindFile(fileId: number): void;
}

/** Une tâche renvoie le message de réussite à afficher. */
export type Task = (context: TaskContext) => Promise<string>;

export type SettledListener = (transfer: Transfer) => void;

const PROGRESS_INTERVAL_MS = 150;

/**
 * File des transferts. Les envois et suppressions passent un par un (ils partagent les
 * limites de débit du webhook) ; les téléchargements démarrent immédiatement.
 */
export class TransferStore {
  #items: readonly Transfer[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #settled = new Set<SettledListener>();
  readonly #controllers = new Map<number, AbortController>();
  readonly #queue: { id: number; task: Task }[] = [];
  #exclusiveRunning = false;
  #nextId = 1;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): readonly Transfer[] => this.#items;

  onSettled(listener: SettledListener): () => void {
    this.#settled.add(listener);
    return () => this.#settled.delete(listener);
  }

  enqueue(kind: TransferKind, label: string, task: Task, fileId: number | null = null): number {
    const id = this.#nextId++;
    this.#items = [
      ...this.#items,
      { id, kind, label, status: 'queued', done: 0, total: 0, detail: null, fileId, startedAt: null },
    ];
    this.#emit();
    if (kind === 'download') {
      void this.#run(id, task);
    } else {
      this.#queue.push({ id, task });
      void this.#pump();
    }
    return id;
  }

  cancel(id: number): void {
    const queued = this.#queue.findIndex((entry) => entry.id === id);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      this.#dropQueued(id);
      return;
    }
    this.#controllers.get(id)?.abort(new DOMException('Opération annulée.', 'AbortError'));
  }

  /** Arrête tout (déconnexion) : la file est vidée et les transferts en cours sont annulés. */
  cancelAll(): void {
    for (const { id } of this.#queue.splice(0)) {
      this.#dropQueued(id);
    }
    for (const controller of this.#controllers.values()) {
      controller.abort(new DOMException('Opération annulée.', 'AbortError'));
    }
  }

  dismiss(id: number): void {
    this.#items = this.#items.filter((item) => item.id !== id || item.status === 'running' || item.status === 'queued');
    this.#emit();
  }

  /** Signale une nouvelle tentative sur les envois et suppressions en cours. */
  noteRunning(detail: string): void {
    for (const item of this.#items) {
      if (item.status === 'running' && item.kind !== 'download') {
        this.#patch(item.id, { detail });
      }
    }
  }

  hasActiveWork(): boolean {
    return this.#items.some((item) => item.status === 'running' || item.status === 'queued');
  }

  async #pump(): Promise<void> {
    if (this.#exclusiveRunning) {
      return;
    }
    const next = this.#queue.shift();
    if (!next) {
      return;
    }
    this.#exclusiveRunning = true;
    try {
      await this.#run(next.id, next.task);
    } finally {
      this.#exclusiveRunning = false;
      void this.#pump();
    }
  }

  async #run(id: number, task: Task): Promise<void> {
    const controller = new AbortController();
    this.#controllers.set(id, controller);
    this.#patch(id, { status: 'running', startedAt: Date.now() });
    let lastEmit = 0;
    const context: TaskContext = {
      signal: controller.signal,
      progress: (done, total) => {
        const now = Date.now();
        if (done >= total || now - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now;
          this.#patch(id, { done, total });
        }
      },
      note: (detail) => this.#patch(id, { detail }),
      bindFile: (fileId) => this.#patch(id, { fileId }),
    };
    try {
      const message = await task(context);
      this.#patch(id, { status: 'done', detail: message });
    } catch (error) {
      const cancelled = controller.signal.aborted;
      this.#patch(id, { status: cancelled ? 'cancelled' : 'error', detail: cancelled ? 'Opération annulée.' : errorMessage(error) });
      if (!cancelled) {
        console.error(error);
      }
    } finally {
      this.#controllers.delete(id);
      this.#notifySettled(id);
    }
  }

  #dropQueued(id: number): void {
    this.#patch(id, { status: 'cancelled', detail: 'Annulé avant le démarrage.' });
    this.#notifySettled(id);
  }

  #notifySettled(id: number): void {
    const item = this.#items.find((entry) => entry.id === id);
    if (item) {
      for (const listener of this.#settled) {
        listener(item);
      }
    }
  }

  #patch(id: number, patch: Partial<Transfer>): void {
    this.#items = this.#items.map((item) => (item.id === id ? { ...item, ...patch } : item));
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
