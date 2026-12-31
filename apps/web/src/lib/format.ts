import { replaceBidiControls } from '@disbox/shared';

/** Nom d'un élément tel qu'il s'affiche : dans l'ordre de ses caractères, marques invisibles comprises. */
export const displayName = replaceBidiControls;

/** Nom d'un élément dans une phrase : « rapport.pdf ». */
export function quoteName(name: string): string {
  return `« ${displayName(name)} »`;
}

const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

const byteFormats = new Map<string, Intl.NumberFormat>();

function byteFormat(unit: (typeof UNITS)[number], fractionDigits: number): Intl.NumberFormat {
  const key = `${unit}:${fractionDigits}`;
  let format = byteFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat('fr-FR', {
      style: 'unit',
      unit,
      unitDisplay: 'short',
      maximumFractionDigits: fractionDigits,
    });
    byteFormats.set(key, format);
  }
  return format;
}

/** Taille lisible en français, en base 1024 : « 12,5 Mo ». */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < UNITS.length - 1) {
    value /= 1024;
    index += 1;
  }
  const unit = UNITS[index] ?? 'byte';
  return byteFormat(unit, index > 0 && value < 100 ? 1 : 0).format(value);
}

const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });

export function formatDate(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? '—' : dateFormat.format(time);
}

const percentFormat = new Intl.NumberFormat('fr-FR', { style: 'percent', maximumFractionDigits: 0 });

export function formatPercent(done: number, total: number): string {
  return percentFormat.format(total > 0 ? Math.min(1, done / total) : 1);
}

const secondFormat = new Intl.NumberFormat('fr-FR', { style: 'unit', unit: 'second', unitDisplay: 'long', maximumFractionDigits: 0 });
const minuteFormat = new Intl.NumberFormat('fr-FR', { style: 'unit', unit: 'minute', unitDisplay: 'long', maximumFractionDigits: 0 });
const hourFormat = new Intl.NumberFormat('fr-FR', { style: 'unit', unit: 'hour', unitDisplay: 'long', maximumFractionDigits: 1 });

/** Durée approximative : « 45 secondes », « 3 minutes », « 1,5 heure ». */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  if (seconds < 60) {
    return secondFormat.format(Math.max(1, Math.round(seconds)));
  }
  if (seconds < 3600) {
    return minuteFormat.format(Math.round(seconds / 60));
  }
  return hourFormat.format(seconds / 3600);
}

const countFormat = new Intl.PluralRules('fr-FR');

/** « 1 élément », « 3 éléments ». */
export function countLabel(count: number, singular: string, plural: string): string {
  return `${count.toLocaleString('fr-FR')} ${countFormat.select(count) === 'one' ? singular : plural}`;
}

const listFormat = new Intl.ListFormat('fr-FR', { type: 'conjunction' });

/** Quelques noms dans une phrase : « a », « b », « c » et 2 autres. */
export function listNames(names: readonly string[], shown = 3): string {
  const quoted = names.slice(0, shown).map(quoteName);
  const others = names.length - quoted.length;
  return listFormat.format(others > 0 ? [...quoted, countLabel(others, 'autre', 'autres')] : quoted);
}

const relative = new Intl.RelativeTimeFormat('fr', { numeric: 'auto' });
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

/** « il y a 3 heures », « hier », « à l’instant » : date passée par rapport à maintenant. */
export function formatRelative(iso: string, now: number = Date.now()): string {
  const elapsed = Date.parse(iso) - now;
  for (const [unit, size] of RELATIVE_UNITS) {
    if (Math.abs(elapsed) >= size) {
      return relative.format(Math.round(elapsed / size), unit);
    }
  }
  return 'à l’instant';
}
