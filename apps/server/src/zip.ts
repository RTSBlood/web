/**
 * Écriture d'un ZIP en flux, sans dépendance : entrées stockées (méthode 0, pas de compression),
 * descripteur de données après chaque fichier (bit 3, le CRC n'est connu qu'à la fin), noms en
 * UTF-8 (bit 11), ZIP64 dès qu'une taille ou une position dépasse 4 Gio − 1, entrées de dossiers,
 * date DOS et champ étendu 0x5455 (heure UTC exacte). La taille totale est calculable d'avance
 * quand toutes les tailles sont connues (`Content-Length` exact).
 */
import { crc32 } from 'node:zlib';

const LOCAL_HEADER = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const ZIP64_END_OF_CENTRAL = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX_32 = 0xffffffff;
const MAX_16 = 0xffff;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;
/** Fabriqué « sous UNIX » : les attributs externes portent les droits. */
const MADE_BY_UNIX = 3 << 8;

export type ZipSink = (bytes: Uint8Array) => Promise<void>;

interface CentralEntry {
  readonly name: Buffer;
  readonly directory: boolean;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly unixTime: number;
  readonly offset: number;
  readonly zip64: boolean;
  crc: number;
  size: number;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function extendedTimestamp(unixTime: number): Buffer {
  const field = Buffer.alloc(9);
  field.writeUInt16LE(0x5455, 0);
  field.writeUInt16LE(5, 2);
  field.writeUInt8(1, 4); // heure de modification présente
  field.writeUInt32LE(unixTime >>> 0, 5);
  return field;
}

/** Champ ZIP64 (0x0001) avec les valeurs 64 bits données, dans l'ordre imposé. */
function zip64Field(values: readonly number[]): Buffer {
  const field = Buffer.alloc(4 + 8 * values.length);
  field.writeUInt16LE(0x0001, 0);
  field.writeUInt16LE(8 * values.length, 2);
  values.forEach((value, index) => field.writeBigUInt64LE(BigInt(value), 4 + 8 * index));
  return field;
}

export interface ZipFileOptions {
  /** Taille en octets si elle est connue d'avance (sinon l'entrée est en ZIP64 par prudence). */
  readonly size: number | null;
  readonly modified: Date;
}

/** Écrit un ZIP vers `sink` ; avec `measure`, ne fait que compter (calcul de `Content-Length`). */
export class ZipWriter {
  readonly #sink: ZipSink;
  readonly #measure: boolean;
  readonly #entries: CentralEntry[] = [];
  #offset = 0;
  #finished = false;

  constructor(sink: ZipSink, options: { measure?: boolean } = {}) {
    this.#sink = sink;
    this.#measure = options.measure === true;
  }

  /** Octets écrits jusqu'ici. */
  get offset(): number {
    return this.#offset;
  }

  async #write(bytes: Uint8Array): Promise<void> {
    this.#offset += bytes.length;
    if (!this.#measure) {
      await this.#sink(bytes);
    }
  }

  async #localHeader(path: string, directory: boolean, modified: Date, zip64: boolean): Promise<CentralEntry> {
    const name = Buffer.from(path, 'utf8');
    const { time, date } = dosDateTime(modified);
    const unixTime = Math.floor(modified.getTime() / 1000);
    const extras = [zip64 ? zip64Field([0, 0]) : Buffer.alloc(0), extendedTimestamp(unixTime)];
    const extra = Buffer.concat(extras);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_HEADER, 0);
    header.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 4);
    header.writeUInt16LE(FLAG_UTF8 | (directory ? 0 : FLAG_DATA_DESCRIPTOR), 6);
    header.writeUInt16LE(0, 8); // méthode : stockée
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    // CRC et tailles : dans le descripteur qui suit les données (bit 3), ou nuls pour un dossier.
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(zip64 ? MAX_32 : 0, 18);
    header.writeUInt32LE(zip64 ? MAX_32 : 0, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(extra.length, 28);
    const entry: CentralEntry = { name, directory, dosTime: time, dosDate: date, unixTime, offset: this.#offset, zip64, crc: 0, size: 0 };
    await this.#write(Buffer.concat([header, name, extra]));
    return entry;
  }

  /** Entrée de dossier (chemin terminé par « / »), utile pour les dossiers vides. */
  async addDirectory(path: string, modified: Date): Promise<void> {
    const entry = await this.#localHeader(path.endsWith('/') ? path : `${path}/`, true, modified, false);
    this.#entries.push(entry);
  }

  /**
   * Ajoute un fichier ; `write` reçoit un destinataire à appeler pour chaque bloc de données.
   * Si la taille annoncée ne correspond pas aux octets reçus, l'archive serait fausse : erreur.
   */
  async addFile(path: string, options: ZipFileOptions, write: (sink: ZipSink) => Promise<void>): Promise<void> {
    const zip64 = options.size === null || options.size >= MAX_32;
    const entry = await this.#localHeader(path, false, options.modified, zip64);
    let crc = 0;
    let size = 0;
    if (this.#measure) {
      size = options.size ?? 0;
      this.#offset += size;
    } else {
      await write(async (bytes) => {
        crc = crc32(bytes, crc);
        size += bytes.length;
        await this.#write(bytes);
      });
      if (options.size !== null && size !== options.size) {
        throw new Error(`« ${path} » : ${size} octets lus au lieu de ${options.size}.`);
      }
    }
    entry.crc = crc;
    entry.size = size;
    const descriptor = Buffer.alloc(zip64 ? 24 : 16);
    descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    if (zip64) {
      descriptor.writeBigUInt64LE(BigInt(size), 8);
      descriptor.writeBigUInt64LE(BigInt(size), 16);
    } else {
      descriptor.writeUInt32LE(size, 8);
      descriptor.writeUInt32LE(size, 12);
    }
    await this.#write(descriptor);
    this.#entries.push(entry);
  }

  /** Écrit le répertoire central et la fin d'archive (ZIP64 si nécessaire). */
  async finish(): Promise<void> {
    if (this.#finished) {
      return;
    }
    this.#finished = true;
    const centralStart = this.#offset;
    for (const entry of this.#entries) {
      const bigSize = entry.size >= MAX_32;
      const bigOffset = entry.offset >= MAX_32;
      const zip64Values = [...(bigSize ? [entry.size, entry.size] : []), ...(bigOffset ? [entry.offset] : [])];
      const extra = Buffer.concat([
        zip64Values.length > 0 ? zip64Field(zip64Values) : Buffer.alloc(0),
        extendedTimestamp(entry.unixTime),
      ]);
      const needs64 = zip64Values.length > 0 || entry.zip64;
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL_HEADER, 0);
      header.writeUInt16LE(MADE_BY_UNIX | (needs64 ? VERSION_ZIP64 : VERSION_DEFAULT), 4);
      header.writeUInt16LE(needs64 ? VERSION_ZIP64 : VERSION_DEFAULT, 6);
      header.writeUInt16LE(FLAG_UTF8 | (entry.directory ? 0 : FLAG_DATA_DESCRIPTOR), 8);
      header.writeUInt16LE(0, 10);
      header.writeUInt16LE(entry.dosTime, 12);
      header.writeUInt16LE(entry.dosDate, 14);
      header.writeUInt32LE(entry.crc >>> 0, 16);
      header.writeUInt32LE(bigSize ? MAX_32 : entry.size, 20);
      header.writeUInt32LE(bigSize ? MAX_32 : entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt16LE(0, 32); // commentaire
      header.writeUInt16LE(0, 34); // disque
      header.writeUInt16LE(0, 36); // attributs internes
      // Droits UNIX (rwxr-xr-x / rw-r--r--) et attribut MS-DOS « dossier ».
      header.writeUInt32LE(entry.directory ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0, 38);
      header.writeUInt32LE(bigOffset ? MAX_32 : entry.offset, 42);
      await this.#write(Buffer.concat([header, entry.name, extra]));
    }
    const centralSize = this.#offset - centralStart;
    const count = this.#entries.length;
    const needs64 = count >= MAX_16 || centralStart >= MAX_32 || centralSize >= MAX_32;
    if (needs64) {
      const zip64End = Buffer.alloc(56);
      zip64End.writeUInt32LE(ZIP64_END_OF_CENTRAL, 0);
      zip64End.writeBigUInt64LE(44n, 4);
      zip64End.writeUInt16LE(MADE_BY_UNIX | VERSION_ZIP64, 12);
      zip64End.writeUInt16LE(VERSION_ZIP64, 14);
      zip64End.writeUInt32LE(0, 16);
      zip64End.writeUInt32LE(0, 20);
      zip64End.writeBigUInt64LE(BigInt(count), 24);
      zip64End.writeBigUInt64LE(BigInt(count), 32);
      zip64End.writeBigUInt64LE(BigInt(centralSize), 40);
      zip64End.writeBigUInt64LE(BigInt(centralStart), 48);
      const zip64EndOffset = this.#offset;
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(ZIP64_LOCATOR, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(zip64EndOffset), 8);
      locator.writeUInt32LE(1, 16);
      await this.#write(Buffer.concat([zip64End, locator]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_OF_CENTRAL, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(needs64 ? MAX_16 : count, 8);
    end.writeUInt16LE(needs64 ? MAX_16 : count, 10);
    end.writeUInt32LE(needs64 ? MAX_32 : centralSize, 12);
    end.writeUInt32LE(needs64 ? MAX_32 : centralStart, 16);
    end.writeUInt16LE(0, 20);
    await this.#write(end);
  }
}

/** Élément à mettre dans une archive. */
export type ArchiveItem =
  | { readonly kind: 'directory'; readonly path: string; readonly modified: Date }
  | {
      readonly kind: 'file';
      readonly path: string;
      readonly modified: Date;
      readonly size: number | null;
      readonly write: (sink: ZipSink) => Promise<void>;
    };

/** Taille exacte de l'archive, ou `null` si une taille de fichier est inconnue. */
export async function archiveSize(items: readonly ArchiveItem[]): Promise<number | null> {
  if (items.some((item) => item.kind === 'file' && item.size === null)) {
    return null;
  }
  const writer = new ZipWriter(() => Promise.resolve(), { measure: true });
  await writeArchive(writer, items);
  return writer.offset;
}

export async function writeArchive(writer: ZipWriter, items: readonly ArchiveItem[]): Promise<void> {
  for (const item of items) {
    if (item.kind === 'directory') {
      await writer.addDirectory(item.path, item.modified);
    } else {
      await writer.addFile(item.path, { size: item.size, modified: item.modified }, item.write);
    }
  }
  await writer.finish();
}
