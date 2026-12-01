import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRangeHeader, planRange } from '../src/range.ts';

describe('parseRangeHeader', () => {
  it('gère les formes début-fin, début- et suffixe', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=900-', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRangeHeader('bytes=-100', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRangeHeader('bytes=990-5000', 1000), { start: 990, end: 999 });
    assert.deepEqual(parseRangeHeader('bytes=-5000', 1000), { start: 0, end: 999 });
  });

  it('ignore les en-têtes absents ou non gérés', () => {
    assert.equal(parseRangeHeader(undefined, 1000), null);
    assert.equal(parseRangeHeader('bytes=0-1,5-6', 1000), null);
    assert.equal(parseRangeHeader('items=0-1', 1000), null);
  });

  it('signale les plages impossibles', () => {
    assert.equal(parseRangeHeader('bytes=1000-', 1000), 'invalid');
    assert.equal(parseRangeHeader('bytes=50-10', 1000), 'invalid');
    assert.equal(parseRangeHeader('bytes=-0', 1000), 'invalid');
    assert.equal(parseRangeHeader('bytes=-', 1000), 'invalid');
  });
});

describe('planRange', () => {
  const sizes = [10, 10, 5];

  it('couvre tout le fichier', () => {
    assert.deepEqual(planRange(sizes, { start: 0, end: 24 }), [
      { index: 0, start: 0, end: 9 },
      { index: 1, start: 0, end: 9 },
      { index: 2, start: 0, end: 4 },
    ]);
  });

  it('commence et finit au milieu de morceaux', () => {
    assert.deepEqual(planRange(sizes, { start: 7, end: 21 }), [
      { index: 0, start: 7, end: 9 },
      { index: 1, start: 0, end: 9 },
      { index: 2, start: 0, end: 1 },
    ]);
  });

  it('reste dans un seul morceau si besoin', () => {
    assert.deepEqual(planRange(sizes, { start: 12, end: 13 }), [{ index: 1, start: 2, end: 3 }]);
  });
});
