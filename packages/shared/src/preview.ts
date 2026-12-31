/** Aperçu dans le navigateur : liste blanche par extension, tout le reste se télécharge. */
export type PreviewKind = 'image' | 'svg' | 'video' | 'audio' | 'pdf' | 'text';

export interface PreviewType {
  readonly kind: PreviewKind;
  /** Type servi par le serveur ; le texte (HTML compris) est toujours servi en text/plain. */
  readonly contentType: string;
}

const MEDIA_TYPES: Record<string, PreviewType> = {
  jpg: { kind: 'image', contentType: 'image/jpeg' },
  jpeg: { kind: 'image', contentType: 'image/jpeg' },
  png: { kind: 'image', contentType: 'image/png' },
  gif: { kind: 'image', contentType: 'image/gif' },
  webp: { kind: 'image', contentType: 'image/webp' },
  avif: { kind: 'image', contentType: 'image/avif' },
  bmp: { kind: 'image', contentType: 'image/bmp' },
  // SVG : affiché uniquement par <img>, jamais intégré au document (aucun script n'y est exécuté).
  svg: { kind: 'svg', contentType: 'image/svg+xml' },
  mp4: { kind: 'video', contentType: 'video/mp4' },
  webm: { kind: 'video', contentType: 'video/webm' },
  mp3: { kind: 'audio', contentType: 'audio/mpeg' },
  ogg: { kind: 'audio', contentType: 'audio/ogg' },
  opus: { kind: 'audio', contentType: 'audio/ogg' },
  flac: { kind: 'audio', contentType: 'audio/flac' },
  wav: { kind: 'audio', contentType: 'audio/wav' },
  m4a: { kind: 'audio', contentType: 'audio/mp4' },
  aac: { kind: 'audio', contentType: 'audio/aac' },
  pdf: { kind: 'pdf', contentType: 'application/pdf' },
};

const TEXT_EXTENSIONS = [
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'ini', 'conf', 'cfg', 'env', 'toml', 'yml', 'yaml', 'xml',
  'html', 'htm', 'css', 'scss', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'php', 'java', 'kt', 'c', 'h',
  'cpp', 'hpp', 'cs', 'go', 'rs', 'swift', 'sh', 'bash', 'ps1', 'bat', 'sql', 'lua', 'r', 'pl', 'srt', 'vtt',
];
const TEXT_TYPE: PreviewType = { kind: 'text', contentType: 'text/plain; charset=utf-8' };
/** Une `Map` ne répond qu'aux extensions de la liste. */
const TYPES: ReadonlyMap<string, PreviewType> = new Map([
  ...Object.entries(MEDIA_TYPES),
  ...TEXT_EXTENSIONS.map((extension): [string, PreviewType] => [extension, TEXT_TYPE]),
]);

/** Type d'aperçu d'un fichier d'après son nom, ou `null` s'il n'en a pas. */
export function previewTypeOf(name: string): PreviewType | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  return TYPES.get(name.slice(dot + 1).toLowerCase()) ?? null;
}

/** Les aperçus de texte se limitent au premier Mio. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;
