import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_NAME_LENGTH } from '../src/constants.ts';
import {
  localFileName,
  nextAvailableName,
  normalizeName,
  replaceBidiControls,
  uniqueLocalName,
  validateName,
  validateStoredName,
} from '../src/names.ts';
import { previewTypeOf } from '../src/preview.ts';

/** Marques d'écriture bidirectionnelle d'Unicode (propriété Bidi_Control). */
const BIDI_CONTROLS = [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((code) =>
  String.fromCodePoint(code),
);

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

  it('refuse dans un nouveau nom les marques d’écriture bidirectionnelle, pas dans un nom déjà enregistré', () => {
    for (const mark of BIDI_CONTROLS) {
      const name = `rapport${mark}.pdf`;
      assert.match(validateName(name) ?? '', /marques d’écriture/);
      assert.equal(validateStoredName(name), null);
      assert.equal(replaceBidiControls(name), 'rapport_.pdf');
    }
    for (const name of ['تقرير.pdf', 'דוח.pdf', 'Été 🎒.png']) {
      assert.equal(validateName(name), null, 'écritures de droite à gauche acceptées');
      assert.equal(replaceBidiControls(name), name);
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

describe('previewTypeOf', () => {
  it('ne connaît que les extensions de sa liste', () => {
    assert.equal(previewTypeOf('photo.JPG')?.contentType, 'image/jpeg');
    assert.equal(previewTypeOf('notes.md')?.kind, 'text');
    for (const name of ['rapport.constructor', 'rapport.__proto__', 'rapport.valueOf', 'rapport.', 'rapport']) {
      assert.equal(previewTypeOf(name), null, name);
    }
  });
});

describe('noms de fichiers locaux (Windows)', () => {
  it('remplace les caractères interdits et retire points et espaces finaux', () => {
    assert.equal(localFileName('a<b>c:d"e/f\\g|h?i*j.txt'), 'a_b_c_d_e_f_g_h_i_j.txt');
    assert.equal(localFileName('fin. . '), 'fin');
    assert.equal(localFileName('tab\tnul\u0000.txt'), 'tab_nul_.txt');
    assert.equal(localFileName('...'), '_');
    assert.equal(localFileName('Été 🎒.png'), 'Été 🎒.png');
  });

  it('ne laisse passer aucune marque d’écriture bidirectionnelle', () => {
    for (const mark of BIDI_CONTROLS) {
      assert.equal(localFileName(`${mark}a${mark}b.txt${mark}`), '_a_b.txt_');
    }
  });

  it('suffixe les noms réservés, avec ou sans extension', () => {
    assert.equal(localFileName('CON'), 'CON_');
    assert.equal(localFileName('nul.txt'), 'nul_.txt');
    assert.equal(localFileName('com1.tar.gz'), 'com1_.tar.gz');
    assert.equal(localFileName('Lpt9'), 'Lpt9_');
    assert.equal(localFileName('console.txt'), 'console.txt');
  });

  it('limite à 255 caractères en gardant l’extension', () => {
    const name = localFileName(`${'x'.repeat(300)}.pdf`);
    assert.equal(name.length, 255);
    assert.ok(name.endsWith('.pdf'));
  });

  it('départage les homonymes après nettoyage, sans tenir compte de la casse', () => {
    const taken = new Set<string>();
    assert.equal(uniqueLocalName('a:b.txt', taken), 'a_b.txt');
    assert.equal(uniqueLocalName('a?b.txt', taken), 'a_b (1).txt');
    assert.equal(uniqueLocalName('A_B.TXT', taken), 'A_B (2).TXT');
  });
});
