import { flushSync } from 'react-dom';

/**
 * Focus conservé quand l'interface retire l'élément actif (ligne supprimée, formulaire refermé) : le
 * navigateur le rend sinon à la page entière, et la navigation au clavier repart du début.
 */

type Target = HTMLElement | null | undefined;

const focusIsLost = (): boolean => document.activeElement === null || document.activeElement === document.body;

/** Affiche un changement, puis place le focus sur l'élément qu'il fait apparaître. */
export function showThenFocus(update: () => void, target: () => Target): void {
  flushSync(update);
  target()?.focus();
}

/** Après la fermeture d'un dialogue dont le bouton d'ouverture a disparu ; sans faire défiler la page. */
export function recoverFocus(target: Target): void {
  if (focusIsLost()) {
    target?.focus({ preventScroll: true });
  }
}

/**
 * Retient la place de l'élément actif. La fonction renvoyée affiche un changement ; si cet élément a
 * disparu, le focus va à la ligne qui prend sa place dans la liste ou le tableau, sinon à `fallback`.
 */
export function holdFocus(fallback: () => Target): (update: () => void) => void {
  const active = document.activeElement;
  const row = active?.closest('tr, li');
  const list = row?.parentElement;
  const index = row && list ? [...list.children].indexOf(row) : -1;
  const held = active !== null && active !== document.body;
  return (update) => {
    flushSync(update);
    if (held && focusIsLost()) {
      const next = list?.isConnected ? list.children[Math.min(index, list.children.length - 1)] : undefined;
      (next?.querySelector<HTMLElement>('a[href], button:enabled, input:enabled') ?? fallback())?.focus();
    }
  };
}
