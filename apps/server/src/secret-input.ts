/**
 * Secrets donnés autrement que sur la ligne de commande, qui reste dans l'historique du terminal : un fichier d'une
 * ligne, ou l'entrée standard. Les messages d'erreur ne citent jamais le contenu.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

/** Valeur de l'option `--nom=valeur`, ou `undefined`. */
export function optionOf(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

/** Secret rangé dans un fichier d'une seule ligne : seule la fin de ligne est retirée, les espaces restent. */
export function readSecretFile(path: string, name: string): string {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`Impossible de lire le fichier ${path} (${name}).`, { cause: error });
  }
  const text = raw.replace(/^\ufeff/, '').replace(/\r?\n$/, '');
  if (/[\r\n]/.test(text)) {
    throw new Error(`Le fichier ${path} (${name}) doit contenir une seule ligne.`);
  }
  return text;
}

async function readFirstLine(input: Readable, name: string): Promise<string> {
  if ((input as { isTTY?: boolean }).isTTY === true) {
    process.stderr.write(`Collez la valeur (${name}), puis appuyez sur Entrée : `);
  }
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of lines) {
      return line;
    }
    return '';
  } finally {
    lines.close();
  }
}

/**
 * Secret lu dans un fichier, ou sur l'entrée standard si `path` vaut « - ». Un chemin relatif part du dossier où la
 * commande a été lancée : npm exécute les scripts depuis celui du serveur, et garde l'autre dans INIT_CWD.
 */
export async function readSecret(path: string, name: string, stdin: Readable = process.stdin): Promise<string> {
  return path === '-' ? readFirstLine(stdin, name) : readSecretFile(resolve(process.env.INIT_CWD ?? '', path), name);
}

/** URL du webhook : premier argument, ou `--webhook-file=<fichier>` ; vide si elle n'est pas donnée. */
export async function readWebhookArgument(args: readonly string[], stdin?: Readable): Promise<string> {
  const direct = args.find((arg) => !arg.startsWith('--'));
  const file = optionOf(args, 'webhook-file');
  if (file === undefined) {
    return direct ?? '';
  }
  if (direct !== undefined) {
    throw new Error('Donnez l’URL du webhook une seule fois : en argument, ou avec --webhook-file.');
  }
  return readSecret(file, 'URL du webhook', stdin);
}
