import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHUNK_MARGIN,
  chunkPayloadSize,
  initialTierState,
  nextTier,
  tierAccepted,
  tierAtMost,
  tierForBytes,
  tierRejected,
  tierReleased,
  tierToRemember,
  type ChunkTier,
  type LearnedChunkSize,
  type TierOptions,
  type TierState,
} from '../src/chunk-tiers.ts';
import { MIB } from '../src/constants.ts';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = 86_400_000;
const NOTHING: LearnedChunkSize = { chunkSize: null, probedAt: null };

function start(overrides: Partial<TierOptions> = {}): TierState {
  return initialTierState({ learned: NOTHING, ceilingMib: 100, reprobeDays: 30, now: NOW, ...overrides });
}

/** Simule un envoi : `limit` est la taille maximale acceptée par le faux Discord. */
function simulate(state: TierState, chunks: number, limit: number): { state: TierState; tiers: ChunkTier[] } {
  const tiers: ChunkTier[] = [];
  let current = state;
  for (let sent = 0; sent < chunks; ) {
    const next = nextTier(current);
    current = next.state;
    tiers.push(next.tier);
    if (next.tier <= limit) {
      current = tierAccepted(current, next.tier);
      sent += 1;
    } else {
      const rejection = tierRejected(current, next.tier);
      assert.equal(rejection.exhausted, false);
      current = rejection.state;
    }
  }
  return { state: current, tiers };
}

describe('paliers de morceaux', () => {
  it('convertit tailles et paliers', () => {
    assert.equal(chunkPayloadSize(20), 20 * MIB - CHUNK_MARGIN);
    assert.equal(tierAtMost(30), 20);
    assert.equal(tierAtMost(100), 100);
    assert.equal(tierAtMost(0.5), 1);
    assert.equal(tierForBytes(4 * MIB), 4, 'ancienne valeur apprise (v2)');
    assert.equal(tierForBytes(chunkPayloadSize(50)), 50);
    assert.equal(tierForBytes(25 * MIB), 20);
  });

  it('démarre au palier garanti puis monte 20 → 50 → 100', () => {
    const { tiers, state } = simulate(start(), 5, 100);
    assert.deepEqual(tiers, [20, 50, 100, 100, 100]);
    assert.equal(state.safe, 100);
    assert.deepEqual(tierToRemember(state, NOTHING, NOW), { chunkSize: 100 * MIB, probedAt: new Date(NOW).toISOString() });
  });

  it('un refus ne coûte qu’un morceau au palier supérieur, sans bloquer', () => {
    const { tiers, state } = simulate(start(), 4, 50);
    assert.deepEqual(tiers, [20, 50, 100, 50, 50]);
    assert.equal(state.safe, 50);
    assert.equal(state.climbing, false);
    assert.deepEqual(tierToRemember(state, NOTHING, NOW), { chunkSize: 50 * MIB, probedAt: new Date(NOW).toISOString() });
  });

  it('redescend sous le palier garanti si Discord le refuse', () => {
    const { tiers, state } = simulate(start(), 2, 8);
    assert.deepEqual(tiers, [20, 10, 8, 8]);
    assert.equal(state.safe, 8);
    assert.equal(tierToRemember(state, NOTHING, NOW)?.chunkSize, 8 * MIB);
  });

  it('signale une vraie erreur en dessous de 1 Mio', () => {
    let state = start({ ceilingMib: 1 });
    const next = nextTier(state);
    assert.equal(next.tier, 1);
    state = next.state;
    const rejection = tierRejected(state, 1);
    assert.equal(rejection.exhausted, true);
  });

  it('respecte le plafond de la configuration', () => {
    assert.deepEqual(simulate(start({ ceilingMib: 8 }), 3, 100).tiers, [8, 8, 8]);
    assert.deepEqual(simulate(start({ ceilingMib: 60 }), 3, 100).tiers, [20, 50, 50]);
  });

  it('se tient à une détection récente', () => {
    const learned = { chunkSize: 50 * MIB, probedAt: new Date(NOW - 2 * DAY).toISOString() };
    const { tiers, state } = simulate(start({ learned }), 3, 100);
    assert.deepEqual(tiers, [50, 50, 50]);
    assert.equal(tierToRemember(state, learned, NOW), null, 'rien de nouveau');
  });

  it('retente un palier plus haut quand la détection est ancienne', () => {
    const learned = { chunkSize: 50 * MIB, probedAt: new Date(NOW - 40 * DAY).toISOString() };
    const { tiers, state } = simulate(start({ learned }), 3, 50);
    assert.deepEqual(tiers, [50, 100, 50, 50]);
    assert.deepEqual(tierToRemember(state, learned, NOW), { chunkSize: 50 * MIB, probedAt: new Date(NOW).toISOString() });
    assert.deepEqual(simulate(start({ learned, reprobeDays: 0 }), 3, 100).tiers, [50, 50, 50], '0 = jamais');
  });

  it('considère les valeurs d’avant la v3 comme à re-tester', () => {
    const learned = { chunkSize: 4 * MIB, probedAt: null };
    assert.deepEqual(simulate(start({ learned }), 3, 100).tiers, [20, 50, 100]);
  });

  it('reprend une découverte inachevée là où elle s’était arrêtée', () => {
    const first = simulate(start(), 2, 100);
    assert.deepEqual(first.tiers, [20, 50]);
    const learned = tierToRemember(first.state, NOTHING, NOW);
    assert.deepEqual(learned, { chunkSize: 50 * MIB, probedAt: null });
    assert.deepEqual(simulate(start({ learned: learned ?? NOTHING }), 2, 100).tiers, [50, 100]);
  });

  it('ne lance qu’un morceau d’essai à la fois, les autres restent au palier sûr', () => {
    let state = start();
    state = tierAccepted(nextTier(state).state, 20);
    const probe = nextTier(state);
    assert.equal(probe.tier, 50);
    assert.equal(probe.probe, true);
    const other = nextTier(probe.state);
    assert.equal(other.tier, 20, 'pendant l’essai, découpe au palier sûr');
    // Essai abandonné (annulation, réseau) : il peut être refait.
    assert.equal(nextTier(tierReleased(other.state, 50)).tier, 50);
  });

  it('un refus du palier sûr indique les morceaux en vol à redécouper', () => {
    const learned = { chunkSize: 100 * MIB, probedAt: new Date(NOW - DAY).toISOString() };
    const state = start({ learned });
    const rejection = tierRejected(state, 100);
    assert.deepEqual(rejection.change, { from: 100, to: 50 });
    // Un deuxième refus du même palier, arrivé en retard, ne redescend pas plus bas.
    const late = tierRejected(rejection.state, 100);
    assert.equal(late.state.safe, 50);
    assert.deepEqual(tierToRemember(rejection.state, learned, NOW), {
      chunkSize: 50 * MIB,
      probedAt: new Date(NOW).toISOString(),
    });
  });

  it('n’écrase pas une valeur apprise plus haute que le plafond configuré', () => {
    const learned = { chunkSize: 100 * MIB, probedAt: new Date(NOW - DAY).toISOString() };
    const { state } = simulate(start({ learned, ceilingMib: 20 }), 2, 100);
    assert.equal(state.safe, 20);
    assert.equal(tierToRemember(state, learned, NOW), null);
  });
});
