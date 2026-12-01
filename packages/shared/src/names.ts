import { MAX_NAME_LENGTH } from './constants.ts';

// eslint-disable-next-line no-control-regex -- on cherche précisément les caractères de contrôle
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export function normalizeName(name: string): string {
  return name.normalize('NFC').trim();
}

/** Renvoie un message d'erreur en français, ou `null` si le nom est utilisable. */
export function validateName(name: string): string | null {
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
