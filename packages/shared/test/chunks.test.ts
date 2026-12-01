import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isChunkRef, knownTotalSize, parseChunks, serializeChunks } from '../src/chunks.ts';

const M1 = '111111111111111111';
const M2 = '222222222222222222';
const HASH = 'a'.repeat(64);

describe('format des morceaux', () => {
  it("lit le format de Disbox d'origine (liste d'identifiants)", () => {
    assert.deepEqual(parseChunks(JSON.stringify([M1, M2])), [{ messageId: M1 }, { messageId: M2 }]);
  });

  it('fait un aller-retour avec le format v2', () => {
    const chunks = [
      { messageId: M1, size: 10, sha256: HASH },
      { messageId: M2, size: 5 },
    ];
    assert.deepEqual(parseChunks(serializeChunks(chunks)), chunks);
  });

  it('considère un contenu vide comme sans morceau', () => {
    assert.deepEqual(parseChunks(null), []);
    assert.deepEqual(parseChunks(''), []);
  });

  it('rejette un contenu corrompu', () => {
    for (const content of ['{', '[42]', '["abc"]', '{"v":3,"chunks":[]}', `{"v":2,"chunks":[{"m":"${M1}","s":-1}]}`]) {
      assert.throws(() => parseChunks(content), Error, content);
    }
  });

  it('valide les morceaux reçus par l’API', () => {
    assert.ok(isChunkRef({ messageId: M1, size: 1, sha256: HASH }));
    assert.ok(!isChunkRef({ messageId: 'x' }));
    assert.ok(!isChunkRef({ messageId: M1, size: 0 }));
    assert.ok(!isChunkRef({ messageId: M1, sha256: 'ABC' }));
  });

  it('additionne les tailles seulement si elles sont toutes connues', () => {
    assert.equal(knownTotalSize([{ messageId: M1, size: 3 }, { messageId: M2, size: 4 }]), 7);
    assert.equal(knownTotalSize([{ messageId: M1, size: 3 }, { messageId: M2 }]), null);
    assert.equal(knownTotalSize([]), 0);
  });
});
