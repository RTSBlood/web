/**
 * Requêtes du serveur vers le CDN de Discord. L'adresse d'une pièce jointe vient de l'extérieur : le serveur ne
 * demande que les hôtes prévus, en HTTPS. Les redirections sont suivies ici, une par une et en nombre limité, avec le
 * même contrôle à chaque étape.
 */
import { DISCORD_CDN_HOSTS } from '@disbox/shared';

const REDIRECTIONS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTIONS = 3;

/** Adresse refusée : aucune requête n'est partie vers elle, et réessayer ne servirait à rien. */
export class CdnAddressError extends Error {
  constructor(message = 'Adresse de pièce jointe inattendue : requête refusée.') {
    super(message);
    this.name = 'CdnAddressError';
  }
}

function parseCdnUrl(value: string, base?: URL): URL | null {
  const url = URL.parse(value, base?.href);
  return url?.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && DISCORD_CDN_HOSTS.includes(url.hostname)
    ? url
    : null;
}

/** Adresse d'une pièce jointe sur l'un des hôtes prévus, en HTTPS, sans port ni identifiants. */
export function isCdnUrl(value: string): boolean {
  return parseCdnUrl(value) !== null;
}

/** `fetch` limité au CDN de Discord, redirections comprises. */
export async function fetchFromCdn(fetchImpl: typeof fetch, address: string, init: RequestInit = {}): Promise<Response> {
  let url = parseCdnUrl(address);
  for (let followed = 0; url; followed += 1) {
    const response = await fetchImpl(url.href, { ...init, redirect: 'manual' });
    if (!REDIRECTIONS.has(response.status)) {
      return response;
    }
    await response.body?.cancel();
    if (followed >= MAX_REDIRECTIONS) {
      throw new CdnAddressError('Le CDN Discord renvoie trop de redirections.');
    }
    url = parseCdnUrl(response.headers.get('location') ?? '', url);
  }
  throw new CdnAddressError();
}
