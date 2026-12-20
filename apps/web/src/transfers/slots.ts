/** Mémoire maximale occupée par les morceaux en vol (lecture, chiffrement, envoi). */
export const MAX_INFLIGHT_BYTES = 256 * 1024 * 1024;

interface Waiter {
  /** Taille du morceau, évaluée au moment où le créneau se libère (le palier a pu changer). */
  readonly bytes: () => number;
  readonly resolve: (release: () => void) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Créneaux d'envoi d'un disque : au plus `limit()` requêtes en vol (réglage « Envois simultanés »),
 * et au plus `maxBytes` de morceaux en mémoire (un seul morceau passe toujours, quelle que soit sa taille).
 * Les demandes sont servies dans l'ordre d'arrivée.
 */
export class UploadSlots {
  readonly #limit: () => number;
  readonly #maxBytes: number;
  #count = 0;
  #bytes = 0;
  readonly #waiters: Waiter[] = [];

  constructor(limit: () => number, maxBytes = MAX_INFLIGHT_BYTES) {
    this.#limit = limit;
    this.#maxBytes = maxBytes;
  }

  get inFlight(): number {
    return this.#count;
  }

  acquire(bytes: () => number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#waiters.length === 0 && this.#fits(bytes())) {
      return Promise.resolve(this.#take(bytes()));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { bytes, resolve, reject };
      this.#waiters.push(waiter);
      signal?.addEventListener(
        'abort',
        () => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) {
            this.#waiters.splice(index, 1);
            reject(signal.reason instanceof Error ? signal.reason : new DOMException('Opération annulée.', 'AbortError'));
            this.#drain();
          }
        },
        { once: true },
      );
    });
  }

  #fits(bytes: number): boolean {
    return this.#count === 0 || (this.#count < Math.max(1, this.#limit()) && this.#bytes + bytes <= this.#maxBytes);
  }

  #take(bytes: number): () => void {
    this.#count += 1;
    this.#bytes += bytes;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.#count -= 1;
      this.#bytes -= bytes;
      this.#drain();
    };
  }

  #drain(): void {
    while (this.#waiters.length > 0) {
      const head = this.#waiters[0];
      const bytes = head?.bytes();
      if (!head || bytes === undefined || !this.#fits(bytes)) {
        return;
      }
      this.#waiters.shift();
      head.resolve(this.#take(bytes));
    }
  }
}
