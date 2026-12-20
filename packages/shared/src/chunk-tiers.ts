import { MIB } from './constants.ts';

/**
 * Paliers de taille des morceaux, en Mio (1 Mio = 1 048 576 octets, comme la documentation de Discord).
 * Discord garantit 20 Mio par fichier depuis août 2026 ; 50 et 100 Mio sont usuels sur les serveurs
 * boostés mais non documentés pour les webhooks : on les découvre par essai.
 */
export const CHUNK_TIERS_MIB = [100, 50, 20, 10, 8, 4, 2, 1] as const;
export type ChunkTier = (typeof CHUNK_TIERS_MIB)[number];

/** Palier accepté par tout serveur Discord : point de départ de la découverte. */
export const GUARANTEED_TIER_MIB: ChunkTier = 20;
/** Marge retirée de chaque palier : enveloppe multipart, en-tête et tag d'un morceau chiffré. */
export const CHUNK_MARGIN = 64 * 1024;

const ASCENDING: readonly ChunkTier[] = CHUNK_TIERS_MIB.toSorted((a, b) => a - b);

/** Taille utile (en clair) d'un morceau envoyé à ce palier. */
export function chunkPayloadSize(tier: ChunkTier): number {
  return tier * MIB - CHUNK_MARGIN;
}

/** Plus grand palier inférieur ou égal à `mib` ; le plus petit palier si `mib` est en dessous. */
export function tierAtMost(mib: number): ChunkTier {
  return CHUNK_TIERS_MIB.find((tier) => tier <= mib) ?? 1;
}

/** Palier correspondant à une taille de morceau en octets (anciennes valeurs apprises comprises). */
export function tierForBytes(bytes: number): ChunkTier {
  return tierAtMost(Math.floor((bytes + CHUNK_MARGIN) / MIB));
}

export function tierAbove(tier: ChunkTier): ChunkTier | null {
  return ASCENDING.find((candidate) => candidate > tier) ?? null;
}

export function tierBelow(tier: ChunkTier): ChunkTier | null {
  return CHUNK_TIERS_MIB.find((candidate) => candidate < tier) ?? null;
}

export function isChunkTier(value: unknown): value is ChunkTier {
  return (CHUNK_TIERS_MIB as readonly unknown[]).includes(value);
}

/** Ce que le disque a retenu des envois précédents. */
export interface LearnedChunkSize {
  /** Taille de morceau en octets (`drives.chunk_size`), ou `null`. */
  readonly chunkSize: number | null;
  /** Date de la dernière détection complète (`drives.chunk_probe_at`), ou `null` si à refaire. */
  readonly probedAt: string | null;
}

export interface TierOptions {
  readonly learned: LearnedChunkSize;
  /** Plafond configuré en Mio (`DISBOX_CHUNK_SIZE_MIB`, 100 en mode `auto`). */
  readonly ceilingMib: number;
  /** Ancienneté (jours) au-delà de laquelle on retente un palier plus haut ; 0 = jamais. */
  readonly reprobeDays: number;
  readonly now: number;
}

/**
 * État de la découverte de la limite de Discord pendant un envoi. Valeur immuable : chaque
 * transition renvoie un nouvel état, ce qui rend la machine facile à tester et à partager.
 */
export interface TierState {
  readonly ceiling: ChunkTier;
  /** Palier sûr : les morceaux ordinaires y sont découpés, y compris en parallèle. */
  readonly safe: ChunkTier;
  /** Le palier sûr a été accepté au moins une fois pendant cet envoi (ou lors d'une détection récente). */
  readonly safeConfirmed: boolean;
  /** Palier supérieur en cours d'essai : un seul morceau à la fois. */
  readonly probe: ChunkTier | null;
  /** Plus petit palier refusé par Discord pendant cet envoi. */
  readonly rejected: ChunkTier | null;
  /** Vrai tant qu'on cherche à monter. */
  readonly climbing: boolean;
  /** La valeur apprise était récente au début de l'envoi : rien à redécouvrir. */
  readonly freshAtStart: boolean;
}

function isFresh(probedAt: string | null, reprobeDays: number, now: number): boolean {
  if (probedAt === null) {
    return false;
  }
  if (reprobeDays === 0) {
    return true;
  }
  const at = Date.parse(probedAt);
  return Number.isFinite(at) && now - at < reprobeDays * 86_400_000;
}

export function initialTierState({ learned, ceilingMib, reprobeDays, now }: TierOptions): TierState {
  const ceiling = tierAtMost(ceilingMib);
  const stored = learned.chunkSize === null ? null : tierForBytes(learned.chunkSize);
  const cap = (tier: ChunkTier): ChunkTier => (tier > ceiling ? ceiling : tier);
  if (stored !== null && learned.probedAt !== null) {
    const fresh = isFresh(learned.probedAt, reprobeDays, now);
    // Détection récente : on s'y tient. Ancienne : on repart de là et on retente plus haut.
    return {
      ceiling,
      safe: cap(stored),
      safeConfirmed: fresh,
      probe: null,
      rejected: null,
      climbing: !fresh,
      freshAtStart: fresh,
    };
  }
  // Rien d'appris, ou valeur d'avant la v3 (époque des 10 Mio) : on repart du palier garanti.
  const start = stored !== null && stored > GUARANTEED_TIER_MIB ? stored : GUARANTEED_TIER_MIB;
  return { ceiling, safe: cap(start), safeConfirmed: false, probe: null, rejected: null, climbing: true, freshAtStart: false };
}

function nextProbe(state: TierState): ChunkTier | null {
  if (!state.climbing || !state.safeConfirmed || state.probe !== null) {
    return null;
  }
  const candidate = tierAbove(state.safe);
  if (candidate === null || candidate > state.ceiling || (state.rejected !== null && candidate >= state.rejected)) {
    return null;
  }
  return candidate;
}

/** Palier du prochain morceau. Un seul morceau d'essai au palier supérieur est en vol à la fois. */
export function nextTier(state: TierState): { tier: ChunkTier; state: TierState; probe: boolean } {
  const probe = nextProbe(state);
  if (probe !== null) {
    return { tier: probe, state: { ...state, probe }, probe: true };
  }
  return { tier: state.safe, state, probe: false };
}

/** Discord a accepté un morceau de ce palier. */
export function tierAccepted(state: TierState, tier: ChunkTier): TierState {
  const probe = state.probe === tier ? null : state.probe;
  if (tier > state.safe && (state.rejected === null || tier < state.rejected) && tier <= state.ceiling) {
    return { ...state, safe: tier, safeConfirmed: true, probe };
  }
  if (tier === state.safe) {
    return { ...state, safeConfirmed: true, probe };
  }
  return { ...state, probe };
}

/** Morceau abandonné pour une autre raison (annulation, erreur réseau) : l'essai peut être refait. */
export function tierReleased(state: TierState, tier: ChunkTier): TierState {
  return state.probe === tier ? { ...state, probe: null } : state;
}

export interface TierChange {
  readonly from: ChunkTier;
  readonly to: ChunkTier;
}

export type TierRejection =
  | { readonly state: TierState; readonly change: TierChange | null; readonly exhausted: false }
  | { readonly state: TierState; readonly change: null; readonly exhausted: true };

/**
 * Discord a refusé un morceau de ce palier (trop gros). On redescend d'un palier ; en dessous
 * de 1 Mio, `exhausted` signale une vraie erreur. `change` décrit la nouvelle taille de découpe
 * (morceaux en vol plus gros à annuler et à remettre en file).
 */
export function tierRejected(state: TierState, tier: ChunkTier): TierRejection {
  const rejected = state.rejected === null || tier < state.rejected ? tier : state.rejected;
  const probe = state.probe === tier ? null : state.probe;
  if (tier > state.safe) {
    // Essai au palier supérieur refusé : on reste au palier sûr et on cesse de monter.
    const change = state.probe === tier ? { from: tier, to: state.safe } : null;
    return { state: { ...state, rejected, probe, climbing: false }, change, exhausted: false };
  }
  const lower = tierBelow(tier);
  if (lower === null) {
    return { state: { ...state, rejected, probe }, change: null, exhausted: true };
  }
  const safe = lower < state.safe ? lower : state.safe;
  return {
    state: { ...state, safe, safeConfirmed: false, rejected, probe: null, climbing: false },
    change: { from: tier, to: safe },
    exhausted: false,
  };
}

/**
 * Valeur à mémoriser pour le disque, ou `null` s'il n'y a rien de nouveau à retenir.
 * La date de détection n'est posée que si la découverte est allée au bout (plafond atteint ou
 * palier supérieur refusé) : sinon, le prochain envoi reprendra la montée.
 */
export function tierToRemember(state: TierState, learned: LearnedChunkSize, now: number): LearnedChunkSize | null {
  if (!state.safeConfirmed && state.rejected === null) {
    return null;
  }
  const learnedTier = learned.chunkSize === null ? null : tierForBytes(learned.chunkSize);
  const chunkSize = state.safe * MIB;
  const above = tierAbove(state.safe);
  const complete = state.safe === state.ceiling || (state.rejected !== null && above !== null && state.rejected <= above);
  if (state.rejected === null && learnedTier !== null && learnedTier > state.safe && state.safe === state.ceiling) {
    // Plafond de la configuration plus bas que la valeur apprise : on ne l'écrase pas.
    return null;
  }
  if (!complete) {
    return state.safeConfirmed && learned.chunkSize !== chunkSize ? { chunkSize, probedAt: null } : null;
  }
  if (state.freshAtStart && learned.chunkSize === chunkSize) {
    return null;
  }
  return { chunkSize, probedAt: new Date(now).toISOString() };
}
