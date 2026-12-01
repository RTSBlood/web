// @ts-check
import { applyRules, permissionPattern, readOrigins, writeOrigins } from './rules.js';

/** Les règles dynamiques persistent ; on les réaligne malgré tout sur la configuration enregistrée. */
async function syncRules() {
  await applyRules(await readOrigins());
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await syncRules();
  if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
    await chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await syncRules();
});

// Si l'utilisateur retire une autorisation depuis chrome://extensions, l'adresse est oubliée.
chrome.permissions.onRemoved.addListener(async ({ origins: removed = [] }) => {
  const origins = await readOrigins();
  const kept = origins.filter((origin) => !removed.includes(permissionPattern(origin)));
  if (kept.length !== origins.length) {
    await writeOrigins(kept);
  }
});
