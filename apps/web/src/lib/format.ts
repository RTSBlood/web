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
