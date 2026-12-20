import {
  initialTierState,
  nextTier,
  tierAccepted,
  tierRejected,
  tierReleased,
  tierToRemember,
  type ChunkTier,
  type LearnedChunkSize,
  type TierRejection,
  type TierState,
} from '@disbox/shared';

export interface TierSessionOptions {
  readonly learned: LearnedChunkSize;
  readonly ceilingMib: number;
  readonly reprobeDays: number;
  /** Mémorise la taille découverte pour le disque (erreurs ignorées : on réessaiera). */
  readonly remember?: (learned: LearnedChunkSize) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Découverte de la limite de Discord pour un disque, partagée par tous les envois en cours :
 * un refus constaté par un fichier profite aussitôt aux autres.
 */
export class TierSession {
  #state: TierState;
  /** Valeur connue au début de la découverte. */
  #learned: LearnedChunkSize;
  /** Dernière valeur envoyée au serveur pendant cette découverte. */
  #persisted: LearnedChunkSize | null = null;
  readonly #options: TierSessionOptions;
  #save: (learned: LearnedChunkSize) => Promise<void>;
  readonly #now: () => number;

  constructor(options: TierSessionOptions) {
    this.#options = options;
    this.#save = options.remember ?? (() => Promise.resolve());
    this.#now = options.now ?? Date.now;
    this.#learned = options.learned;
    this.#state = this.#initial(options.learned);
  }

  #initial(learned: LearnedChunkSize): TierState {
    return initialTierState({
      learned,
      ceilingMib: this.#options.ceilingMib,
      reprobeDays: this.#options.reprobeDays,
      now: this.#now(),
    });
  }

  /** Palier sûr actuel (affichage). */
  get safeTier(): ChunkTier {
    return this.#state.safe;
  }

  /** Change la façon de mémoriser la taille (branchée par l'interface une fois montée). */
  setRemember(remember: (learned: LearnedChunkSize) => Promise<void>): void {
    this.#save = remember;
  }

  /** Repart de zéro (bouton « Redétecter »). */
  reset(learned: LearnedChunkSize): void {
    this.#learned = learned;
    this.#persisted = null;
    this.#state = this.#initial(learned);
  }

  /** Palier que donnerait `next()`, sans rien réserver. */
  peek(): ChunkTier {
    return nextTier(this.#state).tier;
  }

  next(): { tier: ChunkTier; probe: boolean } {
    const { tier, state, probe } = nextTier(this.#state);
    this.#state = state;
    return { tier, probe };
  }

  accepted(tier: ChunkTier): void {
    this.#state = tierAccepted(this.#state, tier);
    this.#remember();
  }

  rejected(tier: ChunkTier): TierRejection {
    const rejection = tierRejected(this.#state, tier);
    this.#state = rejection.state;
    this.#remember();
    return rejection;
  }

  released(tier: ChunkTier): void {
    this.#state = tierReleased(this.#state, tier);
  }

  #remember(): void {
    const value = tierToRemember(this.#state, this.#learned, this.#now());
    if (value === null) {
      return;
    }
    const last = this.#persisted;
    if (last && value.chunkSize === last.chunkSize && (value.probedAt === null) === (last.probedAt === null)) {
      return;
    }
    this.#persisted = value;
    this.#save(value).catch(() => undefined);
  }
}
