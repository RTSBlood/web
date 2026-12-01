import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_NAME_LENGTH } from '../src/constants.ts';
import { nextAvailableName, normalizeName, validateName } from '../src/names.ts';

describe('validateName', () => {
  it('accepte les noms usuels, accents et espaces compris', () => {
    for (const name of ['photo.jpg', 'Été 2026 (copie).tar.gz', '.bashrc', 'a'.repeat(MAX_NAME_LENGTH)]) {
      assert.equal(validateName(name), null, name);
    }
  });

  it('refuse les noms dangereux ou vides avec un message en français', () => {
    for (const name of ['', 'a/b', '.', '..', 'tab\tulation', 'a'.repeat(MAX_NAME_LENGTH + 1)]) {
      const message = validateName(name);
      assert.ok(message, name);
      assert.match(message, /nom|valides|caractères/);
    }
  });

  it('normalise en NFC et retire les espaces superflus', () => {
    assert.equal(normalizeName('  été  '), 'été');
  });
});

describe('nextAvailableName', () => {
  it("garde le nom s'il est libre", () => {
    assert.equal(nextAvailableName('rapport.pdf', new Set()), 'rapport.pdf');
  });

  it("numérote avant l'extension", () => {
    const taken = new Set(['rapport.pdf', 'rapport (1).pdf']);
    assert.equal(nextAvailableName('rapport.pdf', taken), 'rapport (2).pdf');
  });

  it('gère les dossiers et les fichiers cachés', () => {
    assert.equal(nextAvailableName('Nouveau dossier', new Set(['Nouveau dossier'])), 'Nouveau dossier (1)');
    assert.equal(nextAvailableName('.env', new Set(['.env'])), '.env (1)');
  });

  it('reste sous la longueur maximale', () => {
    const long = `${'x'.repeat(MAX_NAME_LENGTH - 4)}.bin`;
    const result = nextAvailableName(long, new Set([long]));
    assert.ok(result.length <= MAX_NAME_LENGTH);
    assert.ok(result.endsWith(' (1).bin'));
  });
});
