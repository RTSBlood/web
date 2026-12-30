import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countLabel, displayName, formatBytes, formatDate, formatDuration, formatPercent, listNames, quoteName } from '../src/lib/format.ts';

/** Intl emploie des espaces insécables (fines) : on les normalise pour comparer. */
const SPACES = new RegExp(`[${String.fromCodePoint(0xa0, 0x202f)}]`, 'g');
const plain = (text: string): string => text.replace(SPACES, ' ');

describe('affichage des noms', () => {
  it('montre un nom dans l’ordre de ses caractères', () => {
    assert.equal(displayName('a\u202ecba.txt'), 'a_cba.txt');
    assert.equal(quoteName('a\u2067b\u2069.txt'), '« a_b_.txt »');
    assert.equal(quoteName('דוח 2026.pdf'), '« דוח 2026.pdf »');
  });

  it('cite quelques noms dans une phrase, puis compte les autres', () => {
    assert.equal(listNames(['a.txt']), '« a.txt »');
    assert.equal(listNames(['a.txt', 'b.txt']), '« a.txt » et « b.txt »');
    assert.equal(listNames(['a', 'b', 'c']), '« a », « b » et « c »');
    assert.equal(plain(listNames(['a', 'b', 'c', 'd'])), '« a », « b », « c » et 1 autre');
    assert.equal(plain(listNames(['a', 'b', 'c', 'd', 'e'])), '« a », « b », « c » et 2 autres');
  });
});

describe('formats français', () => {
  it('affiche les tailles en octets, Ko, Mo, Go', () => {
    assert.equal(plain(formatBytes(0)), '0 o');
    assert.equal(plain(formatBytes(1536)), '1,5 ko');
    assert.equal(plain(formatBytes(12.5 * 1024 * 1024)), '12,5 Mo');
    assert.equal(plain(formatBytes(3 * 1024 ** 3)), '3 Go');
    assert.equal(formatBytes(-1), '—');
  });

  it('formate pourcentages, durées et pluriels', () => {
    assert.equal(plain(formatPercent(42, 100)), '42 %');
    assert.equal(plain(formatPercent(0, 0)), '100 %');
    assert.equal(plain(formatDuration(45)), '45 secondes');
    assert.equal(plain(formatDuration(180)), '3 minutes');
    assert.equal(plain(formatDuration(5400)), '1,5 heure');
    assert.equal(countLabel(1, 'élément', 'éléments'), '1 élément');
    assert.equal(plain(countLabel(1234, 'élément', 'éléments')), '1 234 éléments');
  });

  it('formate les dates ou signale une date invalide', () => {
    assert.match(formatDate('2026-11-29T13:05:00Z'), /2026/);
    assert.equal(formatDate('pas une date'), '—');
  });
});
