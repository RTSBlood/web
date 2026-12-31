import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { DISCORD_CDN_HOSTS } from '@disbox/shared';
import { HttpError } from './errors.ts';
import type { Site } from './site.ts';

/** Empreintes SHA-256 (base64) des scripts en ligne d'une page, pour une CSP par empreintes. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const content = match[1] ?? '';
    if (content.trim() !== '') {
      hashes.push(createHash('sha256').update(content, 'utf8').digest('base64'));
    }
  }
  return hashes;
}

/**
 * CSP stricte pour un SPA servi en statique : aucun tiers, aucun style en ligne, et seuls
 * les scripts en ligne de `index.html` (thème sans flash) autorisés par leur empreinte.
 * `connect-src` se limite à l'API Discord (envois) et au CDN (téléchargements directs).
 */
export function buildContentSecurityPolicy(scriptHashes: readonly string[] = []): string {
  return [
    "default-src 'self'",
    `script-src ${["'self'", ...scriptHashes.map((hash) => `'sha256-${hash}'`)].join(' ')}`,
    "style-src 'self'",
    "img-src 'self'",
    // Aperçus : vidéo et audio, PDF dans un cadre, servis par l'API de même origine.
    "media-src 'self'",
    "frame-src 'self'",
    "font-src 'self'",
    `connect-src 'self' https://discord.com ${DISCORD_CDN_HOSTS.map((host) => `https://${host}`).join(' ')}`,
    "manifest-src 'self'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
}

export function securityHeaders(contentSecurityPolicy: string, site: Site): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', contentSecurityPolicy);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (site.isSecure(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    next();
  };
}

/**
 * CSP propre à une ressource d'aperçu : rien ne s'exécute (bac à sable), aucune requête vers ailleurs.
 * Seul un PDF peut être affiché dans un cadre de l'application.
 */
export function previewSecurityHeaders(framed: boolean): Record<string, string> {
  const policy = [
    "default-src 'none'",
    "img-src 'self'",
    "media-src 'self'",
    "style-src 'unsafe-inline'",
    // Vérifié dans Chromium : sa visionneuse PDF fonctionne aussi dans un document en bac à sable.
    'sandbox',
    framed ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': policy,
    'X-Frame-Options': framed ? 'SAMEORIGIN' : 'DENY',
    'X-Content-Type-Options': 'nosniff',
  };
}

/** Fetch Metadata : l'API n'accepte que des requêtes de même origine (ou hors navigateur). */
export const fetchMetadataGuard: RequestHandler = (req, res, next) => {
  res.vary('Sec-Fetch-Site');
  const site = req.get('sec-fetch-site');
  if (site === undefined || site === 'same-origin' || site === 'none') {
    next();
    return;
  }
  next(new HttpError('FORBIDDEN', 'Requête provenant d’un autre site refusée.'));
};

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Écritures : l'hôte demandé doit être celui de l'adresse publique (quand elle est réglée) ou la boucle
 * locale, et `Origin` prend le relais de Fetch Metadata dans les navigateurs qui ne l'envoient pas.
 */
export function writeOriginGuard(site: Site): RequestHandler {
  return (req, _res, next) => {
    if (READ_METHODS.has(req.method)) {
      next();
    } else if (!site.allowsWrites(req)) {
      next(
        new HttpError(
          'FORBIDDEN',
          `Adresse inattendue : ouvrez Disbox par ${site.publicOrigin ?? ''} (DISBOX_PUBLIC_ORIGIN). Si c’est déjà le cas, réglez votre ` +
            'reverse proxy pour qu’il transmette l’en-tête Host d’origine.',
        ),
      );
    } else if (req.get('sec-fetch-site') === undefined && !site.isSameOrigin(req)) {
      next(new HttpError('FORBIDDEN', 'Requête provenant d’un autre site refusée.'));
    } else {
      next();
    }
  };
}

/** Les écritures n'acceptent que du JSON : un formulaire tiers ne peut pas les déclencher. */
export const requireJsonBody: RequestHandler = (req, _res, next) => {
  const hasBody = req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && (hasBody || req.headers['transfer-encoding'])) {
    if (!req.is('application/json')) {
      next(new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Le corps de la requête doit être au format JSON.'));
      return;
    }
  }
  next();
};
