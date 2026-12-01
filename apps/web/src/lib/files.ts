import { MIB, sha256Hex, type UploadSource } from '@disbox/shared';
import { extensionOf } from './tree.ts';

export type FileCategory = 'image' | 'video' | 'audio' | 'archive' | 'document' | 'code' | 'other';

const CATEGORIES: Record<Exclude<FileCategory, 'other'>, readonly string[]> = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'svg', 'bmp', 'tif', 'tiff', 'raw'],
  video: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'wmv'],
  audio: ['mp3', 'flac', 'wav', 'ogg', 'opus', 'm4a', 'aac'],
  archive: ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso'],
  document: ['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp', 'epub'],
  code: ['js', 'ts', 'tsx', 'jsx', 'json', 'html', 'css', 'py', 'java', 'c', 'cpp', 'h', 'rs', 'go', 'sh', 'yml', 'yaml', 'xml', 'sql'],
};

export function categoryOf(name: string): FileCategory {
  const extension = extensionOf(name);
  for (const [category, extensions] of Object.entries(CATEGORIES)) {
    if (extensions.includes(extension)) {
      return category as FileCategory;
    }
  }
  return 'other';
}

/** Sépare le nom de son extension pour garder « .pdf » visible quand le nom est tronqué. */
export function splitName(name: string): { base: string; extension: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot > 12) {
    return { base: name, extension: '' };
  }
  return { base: name.slice(0, dot), extension: name.slice(dot) };
}

/** Empreinte légère (taille, date, SHA-256 du premier et du dernier Mio) pour reprendre un envoi. */
export async function fingerprint(file: File): Promise<UploadSource> {
  const head = file.slice(0, MIB);
  const tail = file.size > MIB ? file.slice(Math.max(MIB, file.size - MIB)) : new Blob();
  const sample = await sha256Hex(new Uint8Array(await new Blob([head, tail]).arrayBuffer()));
  return { name: file.name, size: file.size, lastModified: file.lastModified, sample };
}

export function sameSource(a: UploadSource, b: UploadSource): boolean {
  return a.size === b.size && a.sample === b.sample;
}
