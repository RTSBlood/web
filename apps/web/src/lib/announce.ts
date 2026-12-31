type Speaker = (Document | HTMLElement) & { ariaNotify?: (announcement: string) => void };

let liveRegion: HTMLElement | null = null;

/** Région `aria-live` présente dès le chargement, utilisée quand `ariaNotify()` n'existe pas. */
export function registerLiveRegion(element: HTMLElement | null): void {
  liveRegion = element;
}

function speak(message: string, speaker: Speaker, region: HTMLElement | null): void {
  if (typeof speaker.ariaNotify === 'function') {
    speaker.ariaNotify(message);
  } else if (region) {
    region.textContent = '';
    setTimeout(() => {
      region.textContent = message;
    }, 50);
  }
}

/**
 * Annonce un message aux lecteurs d'écran. Pendant qu'une boîte de dialogue modale est
 * ouverte, le reste de la page est inerte : l'annonce attend sa fermeture.
 */
export function announce(message: string): void {
  const run = (): void => speak(message, document, liveRegion);
  const modal = document.querySelector('dialog:modal');
  if (modal) {
    modal.addEventListener('close', run, { once: true });
  } else {
    run();
  }
}

/** Annonce l'erreur d'un champ, depuis son dialogue s'il en a un ; rien si le champ a disparu entre-temps. */
export function announceFieldError(message: string, field: HTMLElement): void {
  if (!field.isConnected) {
    return;
  }
  const dialog = field.closest('dialog');
  speak(message, dialog ?? document, dialog ? dialog.querySelector<HTMLElement>(':scope > [aria-live]') : liveRegion);
}
