// @ts-check

/** Hôtes du CDN Discord : les seuls dont l'extension modifie les réponses. */
export const CDN_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net'];

const STORAGE_KEY = 'origins';
const RULE_ID = 1;

/**
 * Ramène une saisie à une origine (`http://localhost:8080`), ou `null` si elle est invalide.
 * @param {string} input
 * @returns {string | null}
 */
export function normalizeOrigin(input) {
  try {
    const url = new URL(input.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/** @param {string} origin */
export function permissionPattern(origin) {
  return `${origin}/*`;
}

/** @returns {Promise<string[]>} */
export async function readOrigins() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const origins = stored[STORAGE_KEY];
  return Array.isArray(origins) ? origins.filter((origin) => typeof origin === 'string') : [];
}

/**
 * Une seule règle dynamique : elle ajoute `Access-Control-Allow-Origin` aux réponses du CDN,
 * uniquement pour les requêtes émises par les adresses autorisées.
 * @param {readonly string[]} origins
 */
export async function applyRules(origins) {
  const initiatorDomains = [...new Set(origins.map((origin) => new URL(origin).hostname))];
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [RULE_ID],
    addRules:
      initiatorDomains.length === 0
        ? []
        : [
            {
              id: RULE_ID,
              priority: 1,
              action: {
                type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
                responseHeaders: [
                  {
                    header: 'Access-Control-Allow-Origin',
                    operation: chrome.declarativeNetRequest.HeaderOperation.SET,
                    value: '*',
                  },
                ],
              },
              condition: {
                requestDomains: CDN_HOSTS,
                initiatorDomains,
                resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
              },
            },
          ],
  });
}

/** @param {readonly string[]} origins */
export async function writeOrigins(origins) {
  await chrome.storage.local.set({ [STORAGE_KEY]: [...origins] });
  await applyRules(origins);
}

/** @returns {Promise<boolean>} */
export async function ruleIsActive() {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  return rules.some((rule) => rule.id === RULE_ID);
}
