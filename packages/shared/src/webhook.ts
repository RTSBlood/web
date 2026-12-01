import { sha256Hex } from './hash.ts';

export interface Webhook {
  readonly id: string;
  readonly token: string;
  /** Forme canonique `https://discord.com/api/webhooks/{id}/{token}`. */
  readonly url: string;
}

const WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
  'ptb.discordapp.com',
  'canary.discordapp.com',
]);

const WEBHOOK_PATH = /^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,20})\/([\w-]{30,128})\/?$/;

/**
 * Valide une URL de webhook et la ramène à sa forme canonique : ancien domaine,
 * sous-domaines ptb/canary, chemin versionné, barre finale et paramètres sont acceptés.
 */
export function parseWebhookUrl(input: string): Webhook | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !WEBHOOK_HOSTS.has(url.hostname.toLowerCase())) {
    return null;
  }
  const match = WEBHOOK_PATH.exec(url.pathname);
  const id = match?.[1];
  const token = match?.[2];
  if (!id || !token) {
    return null;
  }
  return { id, token, url: `https://discord.com/api/webhooks/${id}/${token}` };
}

/** Même webhook sur l'ancien domaine : Disbox d'origine pouvait indexer les données sous cette forme. */
export function legacyWebhookUrl(webhook: Webhook): string {
  return `https://discordapp.com/api/webhooks/${webhook.id}/${webhook.token}`;
}

/** Identifiant de disque : SHA-256 de l'URL (compatible avec le `user_id` de Disbox d'origine). */
export function driveIdFor(webhookUrl: string): Promise<string> {
  return sha256Hex(webhookUrl);
}

/** Masque le jeton d'un webhook avant d'écrire un texte dans les journaux. */
export function redactWebhookUrl(text: string): string {
  return text.replace(/(\/webhooks\/\d+\/)[\w-]+/g, '$1***');
}
