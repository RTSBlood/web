import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkChunkLayout,
  isChunkRef,
  knownTotalSize,
  missingRanges,
  parseChunkList,
  parseChunks,
  serializeChunks,
  type ChunkRef,
} from '../src/chunks.ts';

const M1 = '111111111111111111';
const M2 = '222222222222222222';
const HASH = 'a'.repeat(64);

describe('format des morceaux', () => {
  it("lit le format de Disbox d'origine (liste d'identifiants)", () => {
    assert.deepEqual(parseChunks(JSON.stringify([M1, M2])), [{ messageId: M1 }, { messageId: M2 }]);
  });

  it('lit le format v2 et en déduit les positions en clair', () => {
    const v2 = JSON.stringify({ v: 2, chunks: [{ m: M1, s: 10, h: HASH }, { m: M2, s: 5 }] });
    assert.deepEqual(parseChunkList(v2), {
      encryption: null,
      chunks: [
        { messageId: M1, size: 10, sha256: HASH, offset: 0, plainSize: 10, plainSha256: HASH },
        { messageId: M2, size: 5, offset: 10, plainSize: 5 },
      ],
    });
    const unknownSize = JSON.stringify({ v: 2, chunks: [{ m: M1, s: 10 }, { m: M2 }] });
    assert.deepEqual(parseChunks(unknownSize), [{ messageId: M1, size: 10 }, { messageId: M2 }], 'positions inconnues');
  });

  it('fait un aller-retour avec le format v3, chiffré ou non, trié par position', () => {
    const chunks: ChunkRef[] = [
      { messageId: M2, size: 38, sha256: HASH, offset: 5, plainSize: 5, plainSha256: 'b'.repeat(64) },
      { messageId: M1, size: 38, sha256: HASH, offset: 0, plainSize: 5, plainSha256: 'c'.repeat(64) },
    ];
    const stored = serializeChunks(chunks, 'DBX1-A256GCM');
    assert.equal((JSON.parse(stored) as { v: number }).v, 3);
    assert.deepEqual(parseChunkList(stored), { encryption: 'DBX1-A256GCM', chunks: [chunks[1], chunks[0]] });
    assert.deepEqual(parseChunkList(serializeChunks([])), { encryption: null, chunks: [] });
  });

  it('considère un contenu vide comme sans morceau', () => {
    assert.deepEqual(parseChunks(null), []);
    assert.deepEqual(parseChunks(''), []);
  });

  it('rejette un contenu corrompu', () => {
    for (const content of ['{', '[42]', '["abc"]', '{"v":3,"chunks":[]}', '{"v":3,"enc":"ROT13","chunks":[]}', '{"v":4,"enc":null,"chunks":[]}', `{"v":2,"chunks":[{"m":"${M1}","s":-1}]}`]) {
      assert.throws(() => parseChunks(content), Error, content);
    }
  });

  it('valide les morceaux reçus par l’API', () => {
    assert.ok(isChunkRef({ messageId: M1, size: 1, sha256: HASH }));
    assert.ok(!isChunkRef({ messageId: 'x' }));
    assert.ok(!isChunkRef({ messageId: M1, size: 0 }));
    assert.ok(!isChunkRef({ messageId: M1, sha256: 'ABC' }));
    assert.ok(isChunkRef({ messageId: M1, size: 33, offset: 0, plainSize: 1, plainSha256: HASH }));
    assert.ok(!isChunkRef({ messageId: M1, offset: -1 }));
    assert.ok(!isChunkRef({ messageId: M1, offset: 1.5 }));
    assert.ok(!isChunkRef({ messageId: M1, plainSize: 0 }));
  });

  it('additionne les tailles seulement si elles sont toutes connues', () => {
    assert.equal(knownTotalSize([{ messageId: M1, size: 3 }, { messageId: M2, size: 4 }]), 7);
    assert.equal(knownTotalSize([{ messageId: M1, size: 3 }, { messageId: M2 }]), null);
    assert.equal(knownTotalSize([]), 0);
  });

  it('vérifie la disposition des morceaux', () => {
    const at = (messageId: string, offset: number, plainSize: number): ChunkRef => ({ messageId, offset, plainSize });
    const M3 = '333333333333333333';
    assert.equal(checkChunkLayout([at(M1, 0, 5), at(M2, 5, 5)], 10, true), null);
    assert.equal(checkChunkLayout([at(M2, 5, 5), at(M1, 0, 5)], 10, true), null, 'ordre indifférent');
    assert.equal(checkChunkLayout([at(M2, 5, 5)], 10, false), null, 'trou permis pendant l’envoi');
    assert.match(checkChunkLayout([at(M2, 5, 5)], 10, true) ?? '', /manque/);
    assert.match(checkChunkLayout([at(M1, 0, 5)], 10, true) ?? '', /manque/);
    assert.match(checkChunkLayout([at(M1, 0, 6), at(M2, 5, 5)], 10, false) ?? '', /chevauchent/);
    assert.match(checkChunkLayout([at(M1, 8, 5)], 10, false) ?? '', /dépasse/);
    assert.match(checkChunkLayout([at(M1, 0, 5), at(M1, 5, 5)], 10, true) ?? '', /deux fois/);
    assert.match(checkChunkLayout([at(M1, 0, 5), { messageId: M3 }], 10, false) ?? '', /incomplètes/);
    assert.equal(checkChunkLayout([{ messageId: M1 }, { messageId: M2 }], 10, true), null, 'ancien format');
    assert.equal(checkChunkLayout([], 0, true), null, 'fichier vide');
  });

  it('calcule les trous à renvoyer', () => {
    const at = (messageId: string, offset: number, plainSize: number): ChunkRef => ({ messageId, offset, plainSize });
    assert.deepEqual(missingRanges([], 10), [{ start: 0, end: 10 }]);
    assert.deepEqual(missingRanges([at(M1, 0, 4), at(M2, 6, 2)], 10), [
      { start: 4, end: 6 },
      { start: 8, end: 10 },
    ]);
    assert.deepEqual(missingRanges([at(M1, 0, 10)], 10), []);
  });
});
