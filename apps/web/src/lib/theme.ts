import { useSyncExternalStore } from 'react';
import { readSetting, writeSetting } from './storage.ts';

export type ThemePreference = 'system' | 'light' | 'dark';

/** Même clé que le script de `index.html` qui applique le thème avant le premier rendu. */
const KEY = 'disbox:color-scheme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export function readThemePreference(): ThemePreference {
  const stored = readSetting(KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

/** Le `<meta name="color-scheme">` est relu par la CSS (`:root:has(...)`), qui fixe `color-scheme`. */
export function applyThemePreference(preference: ThemePreference): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = preference === 'system' ? 'light dark' : preference;
  }
  writeSetting(KEY, preference === 'system' ? null : preference);
}

/** Garde les onglets synchronisés quand le thème change ailleurs. */
export function watchThemeFromOtherTabs(): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === KEY) {
      const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
      if (meta) {
        meta.content = event.newValue === 'light' || event.newValue === 'dark' ? event.newValue : 'light dark';
      }
    }
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

function subscribe(callback: () => void): () => void {
  const query = matchMedia(DARK_QUERY);
  query.addEventListener('change', callback);
  return () => query.removeEventListener('change', callback);
}

/** Thème du système, mis à jour en direct (pour afficher « Système (actuellement sombre) »). */
export function useSystemScheme(): 'light' | 'dark' {
  return useSyncExternalStore(
    subscribe,
    () => (matchMedia(DARK_QUERY).matches ? 'dark' : 'light'),
    () => 'light',
  );
}
