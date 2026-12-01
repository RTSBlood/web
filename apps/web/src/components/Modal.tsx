import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';

interface ModalProps {
  readonly title: string;
  /** Appelé après la fermeture, avec la valeur du bouton `<form method="dialog">` utilisé (ou ''). */
  readonly onClose: (returnValue: string) => void;
  readonly children: (close: () => void) => ReactNode;
  /** Fermeture par clic à l'extérieur, en plus d'Échap (amélioration progressive). */
  readonly lightDismiss?: boolean;
  readonly wide?: boolean;
  readonly describedBy?: string;
}

/**
 * Boîte de dialogue native ouverte avec `showModal()` : page inerte, focus contenu,
 * Échap et retour du focus sur le déclencheur sont gérés par le navigateur.
 */
export function Modal({ title, onClose, children, lightDismiss = false, wide = false, describedBy }: ModalProps) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, [dialog]);

  const close = useCallback(() => dialog?.close(), [dialog]);

  return (
    <dialog
      ref={setDialog}
      className={wide ? 'modal modal-wide' : 'modal'}
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      {...(lightDismiss ? { closedby: 'any' } : {})}
      onClose={(event) => {
        const element = event.currentTarget;
        const value = element.returnValue;
        // Échap ne fixe aucune valeur : on évite qu'une ancienne valeur ne fuite.
        element.returnValue = '';
        onClose(value);
      }}
    >
      <h1 id={titleId} className="modal-title">
        {title}
      </h1>
      {children(close)}
    </dialog>
  );
}
