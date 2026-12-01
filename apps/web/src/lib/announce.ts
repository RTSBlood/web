type NotifyingDocument = Document & { ariaNotify?: (announcement: string) => void };

let liveRegion: HTMLElement | null = null;

/** Région `aria-live` présente dès le chargement, utilisée quand `ariaNotify()` n'existe pas. */
export function registerLiveRegion(element: HTMLElement | null): void {
  liveRegion = element;
}

/**
 * Annonce un message aux lecteurs d'écran. Pendant qu'une boîte de dialogue modale est
 * ouverte, le reste de la page est inerte : l'annonce attend sa fermeture.
 */
export function announce(message: string): void {
  const run = (): void => {
    const doc = document as NotifyingDocument;
    if (typeof doc.ariaNotify === 'function') {
      doc.ariaNotify(message);
      return;
    }
    if (liveRegion) {
      const region = liveRegion;
      region.textContent = '';
      setTimeout(() => {
        region.textContent = message;
      }, 50);
    }
  };
  const modal = document.querySelector('dialog:modal');
  if (modal) {
    modal.addEventListener('close', run, { once: true });
  } else {
    run();
  }
}
