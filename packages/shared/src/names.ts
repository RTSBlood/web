import { MAX_NAME_LENGTH } from './constants.ts';

// eslint-disable-next-line no-control-regex -- on cherche précisément les caractères de contrôle
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
/** Marques d'écriture bidirectionnelle (U+200E, U+202E, U+2066…) : invisibles, elles changent l'ordre d'affichage du texte. */
const BIDI_CONTROL = /\p{Bidi_Control}/u;
const BIDI_CONTROLS = /\p{Bidi_Control}/gu;

export function normalizeName(name: string): string {
  return name.normalize('NFC').trim();
}

/** Rend visibles les marques d'écriture bidirectionnelle d'un nom : il se lit alors dans l'ordre de ses caractères. */
export function replaceBidiControls(name: string): string {
  return name.replace(BIDI_CONTROLS, '_');
}

/** Contrôle d'un nom donné par l'utilisateur : message d'erreur en français, ou `null` s'il est utilisable. */
export function validateName(name: string): string | null {
  const problem = validateStoredName(name);
  if (problem === null && BIDI_CONTROL.test(name)) {
    return 'Le nom contient des marques d’écriture invisibles (sens de lecture), non autorisées.';
  }
  return problem;
}

/** Contrôle d'un nom qui existe déjà (ancienne base) : message d'erreur en français, ou `null` s'il est utilisable. */
export function validateStoredName(name: string): string | null {
  if (name.length === 0) {
    return 'Le nom ne peut pas être vide.';
  }
  if (name.length > MAX_NAME_LENGTH) {
    return `Le nom ne peut pas dépasser ${MAX_NAME_LENGTH} caractères.`;
  }
  if (name.includes('/')) {
    return 'Le nom ne peut pas contenir de barre oblique (« / »).';
  }
  if (name === '.' || name === '..') {
    return '« . » et « .. » ne sont pas des noms valides.';
  }
  if (CONTROL_CHARACTERS.test(name)) {
    return 'Le nom contient des caractères de contrôle non autorisés.';
  }
  return null;
}

/** « photo.jpg » devient « photo (1).jpg », puis « photo (2).jpg »… si le nom est pris. */
export function nextAvailableName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) {
    return name;
  }
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const base = dot > 0 ? name.slice(0, dot) : name;
  for (let index = 1; ; index += 1) {
    const suffix = ` (${index})`;
    const room = MAX_NAME_LENGTH - suffix.length - extension.length;
    const candidate = `${base.slice(0, Math.max(1, room))}${suffix}${extension}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

// eslint-disable-next-line no-control-regex -- caractères interdits par Windows, contrôles compris
const WINDOWS_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;

/**
 * Nom utilisable sur Windows (et donc partout) pour un fichier ou un dossier recréé sur le disque
 * local ou dans un ZIP : caractères interdits et marques d'écriture bidirectionnelle remplacés, points et
 * espaces finaux retirés, noms réservés suffixés, 255 caractères au plus.
 */
export function localFileName(name: string): string {
  let safe = replaceBidiControls(name.normalize('NFC')).replace(WINDOWS_FORBIDDEN, '_').replace(/[. ]+$/, '');
  const dot = safe.indexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  if (WINDOWS_RESERVED.test(base.trimEnd())) {
    safe = `${base}_${dot > 0 ? safe.slice(dot) : ''}`;
  }
  if (safe.length > MAX_NAME_LENGTH) {
    const extension = safe.lastIndexOf('.');
    const tail = extension > 0 && safe.length - extension <= 16 ? safe.slice(extension) : '';
    safe = `${safe.slice(0, MAX_NAME_LENGTH - tail.length).replace(/[. ]+$/, '')}${tail}`;
  }
  return safe === '' || safe === '.' || safe === '..' ? '_' : safe;
}

/**
 * Attribue un nom local libre dans un dossier : `taken` contient les noms déjà pris, en minuscules
 * (Windows et macOS ne distinguent pas « A.txt » de « a.txt »).
 */
export function uniqueLocalName(name: string, taken: Set<string>): string {
  const view = { has: (candidate: string) => taken.has(candidate.toLowerCase()) } as ReadonlySet<string>;
  const chosen = nextAvailableName(localFileName(name), view);
  taken.add(chosen.toLowerCase());
  return chosen;
}
