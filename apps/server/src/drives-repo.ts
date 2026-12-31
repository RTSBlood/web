import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { driveIdFor, legacyWebhookUrl, parseWebhookUrl, type DriveSummary, type Webhook } from '@disbox/shared';
import { FieldDecryptionError, type FieldCipher } from './crypto/envelope.ts';
import { HttpError, validationError } from './errors.ts';
import type { FilesRepo } from './files-repo.ts';
import { asBody, readChunkSize, readDriveName, readOptionalBoolean } from './validate.ts';

interface DriveRow {
  readonly id: string;
  readonly name: string;
  readonly webhook_url: string;
  readonly chunk_size: number | null;
  readonly chunk_probe_at: string | null;
  readonly encrypt_content: number;
  readonly backup_enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/** L'identifiant d'un disque est le SHA-256 de l'URL de son webhook : un autre webhook n'est pas le sien. */
export function isWebhookOf(driveId: string, webhookUrl: string): boolean {
  const webhook = parseWebhookUrl(webhookUrl);
  return webhook !== null && createHash('sha256').update(webhook.url).digest('hex') === driveId;
}

/** `name` et `webhook_url` sont chiffrés en base ; cette fonction reçoit une ligne déchiffrée. */
function toSummary(row: DriveRow): DriveSummary {
  return {
    id: row.id,
    name: row.name,
    chunkSize: row.chunk_size,
    chunkProbedAt: row.chunk_probe_at,
    encryptContent: row.encrypt_content === 1,
    backupEnabled: row.backup_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Disques configurés : un disque = un webhook Discord. L'URL du webhook ne sort que via `webhookOf`. */
export class DrivesRepo {
  readonly #db: DatabaseSync;
  readonly #files: FilesRepo;
  readonly #cipher: FieldCipher;
  readonly #now: () => string;

  constructor(db: DatabaseSync, files: FilesRepo, cipher: FieldCipher, now: () => string = () => new Date().toISOString()) {
    this.#db = db;
    this.#files = files;
    this.#cipher = cipher;
    this.#now = now;
  }

  list(): DriveSummary[] {
    const rows = this.#db.prepare('SELECT * FROM drives ORDER BY created_at').all() as unknown as DriveRow[];
    return rows.map((row) => this.#listed(row));
  }

  /** Un disque illisible reste dans la liste, sous un nom de remplacement : les autres restent utilisables. */
  #listed(row: DriveRow): DriveSummary {
    try {
      return toSummary(this.#decode(row));
    } catch (error) {
      if (error instanceof HttpError) {
        return { ...toSummary({ ...row, name: `Disque illisible (${row.id.slice(0, 8)})` }), unreadable: true };
      }
      throw error;
    }
  }

  get(id: string): DriveSummary {
    return toSummary(this.#row(id));
  }

  webhookOf(id: string): Webhook {
    const webhook = parseWebhookUrl(this.#row(id).webhook_url);
    if (!webhook) {
      throw new HttpError('CONFLICT', 'Le webhook enregistré pour ce disque est invalide.');
    }
    return webhook;
  }

  /** Ajoute un disque, ou renvoie le disque existant pour ce webhook. */
  async create(input: unknown): Promise<{ drive: DriveSummary; created: boolean }> {
    const body = asBody(input);
    const webhook = typeof body.webhookUrl === 'string' ? parseWebhookUrl(body.webhookUrl) : null;
    if (!webhook) {
      throw validationError(
        'URL de webhook Discord invalide. Elle doit ressembler à https://discord.com/api/webhooks/123…/abc…',
      );
    }
    const name = body.name === undefined ? 'Mon Disbox' : readDriveName(body.name);
    const id = await driveIdFor(webhook.url);
    const existing = this.#db.prepare('SELECT * FROM drives WHERE id = ?').get(id) as DriveRow | undefined;
    if (existing) {
      return { drive: toSummary(this.#decode(existing)), created: false };
    }

    // Disbox d'origine indexait parfois les données sous l'URL discordapp.com : on les rapatrie.
    const legacyId = await driveIdFor(legacyWebhookUrl(webhook));
    if (this.#files.count(id) === 0 && this.#files.count(legacyId) > 0) {
      this.#files.rekey(legacyId, id);
    }

    const now = this.#now();
    this.#db
      .prepare('INSERT INTO drives (id, name, webhook_url, chunk_size, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)')
      .run(
        id,
        this.#cipher.encrypt('drives', 'name', id, name),
        this.#cipher.encrypt('drives', 'webhook_url', id, webhook.url),
        now,
        now,
      );
    return { drive: this.get(id), created: true };
  }

  update(id: string, input: unknown): DriveSummary {
    const body = asBody(input);
    this.#row(id);
    const now = this.#now();
    if ('name' in body) {
      const name = this.#cipher.encrypt('drives', 'name', id, readDriveName(body.name));
      this.#db.prepare('UPDATE drives SET name = ?, updated_at = ? WHERE id = ?').run(name, now, id);
    }
    if ('chunkSize' in body) {
      // La date de détection est posée par le serveur : l'horloge du navigateur peut être fausse.
      const probed = readOptionalBoolean(body.chunkProbed, 'chunkProbed') === true;
      this.#db
        .prepare('UPDATE drives SET chunk_size = ?, chunk_probe_at = ?, updated_at = ? WHERE id = ?')
        .run(readChunkSize(body.chunkSize), probed ? now : null, now, id);
    }
    for (const [key, column] of [
      ['encryptContent', 'encrypt_content'],
      ['backupEnabled', 'backup_enabled'],
    ] as const) {
      if (key in body) {
        const value = readOptionalBoolean(body[key], key);
        if (value === undefined) {
          throw validationError(`${key} doit valoir true ou false.`);
        }
        // Les noms de colonnes viennent de la liste ci-dessus, jamais du client.
        this.#db.prepare(`UPDATE drives SET ${column} = ?, updated_at = ? WHERE id = ?`).run(value ? 1 : 0, now, id);
      }
    }
    return this.get(id);
  }

  /** Retire le disque de la liste ; ses métadonnées restent pour pouvoir le réajouter plus tard. */
  remove(id: string): void {
    // Sans lire la ligne : un disque illisible se retire aussi.
    if (Number(this.#db.prepare('DELETE FROM drives WHERE id = ?').run(id).changes) === 0) {
      throw new HttpError('NOT_FOUND', 'Disque introuvable.');
    }
  }

  #decode(row: DriveRow): DriveRow {
    let decoded: DriveRow;
    try {
      decoded = {
        ...row,
        name: this.#cipher.decrypt('drives', 'name', row.id, row.name),
        webhook_url: this.#cipher.decrypt('drives', 'webhook_url', row.id, row.webhook_url),
      };
    } catch (error) {
      if (error instanceof FieldDecryptionError) {
        throw new HttpError('CONFLICT', 'Les informations de ce disque sont illisibles (donnée chiffrée altérée).', {
          cause: error,
        });
      }
      throw error;
    }
    if (!isWebhookOf(row.id, decoded.webhook_url)) {
      throw new HttpError('CONFLICT', 'Le webhook enregistré n’est pas celui de ce disque : retirez le disque, puis ajoutez-le à nouveau avec son webhook.');
    }
    return decoded;
  }

  #row(id: string): DriveRow {
    const row = this.#db.prepare('SELECT * FROM drives WHERE id = ?').get(id) as DriveRow | undefined;
    if (!row) {
      throw new HttpError('NOT_FOUND', 'Disque introuvable.');
    }
    return this.#decode(row);
  }
}
