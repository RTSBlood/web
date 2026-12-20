import { useId } from 'react';
import { Modal } from './Modal.tsx';

interface PickDestinationDialogProps {
  /** Nom du dossier qui sera recréé. */
  readonly name: string;
  /** Ouvre le sélecteur de dossier : appelé pendant le clic, comme l'exige le navigateur. */
  readonly onPick: () => void;
  readonly onZip: () => void;
  readonly onClose: () => void;
}

/**
 * Explication avant le premier choix de dossier : Chrome refuse de recréer des dossiers
 * directement dans certains dossiers protégés (« Téléchargements », Bureau, dossier personnel),
 * mais accepte leurs sous-dossiers. Sans elle, son refus (« fichiers système ») déroute.
 */
export function PickDestinationDialog({ name, onPick, onZip, onClose }: PickDestinationDialogProps) {
  const descriptionId = useId();
  return (
    <Modal
      title="Où enregistrer le dossier ?"
      describedBy={descriptionId}
      onClose={(value) => {
        if (value === 'zip') {
          onZip();
        }
        onClose();
      }}
    >
      {(close) => (
        <form method="dialog">
          <div className="modal-body" id={descriptionId}>
            <p>Dans la fenêtre qui va s’ouvrir, choisissez le dossier dans lequel recréer «&nbsp;{name}&nbsp;».</p>
            <p>
              Chrome refuse certains dossiers protégés eux-mêmes, comme «&nbsp;Téléchargements&nbsp;», le Bureau ou votre dossier
              personnel, mais accepte leurs sous-dossiers : ouvrez-en un, ou créez-le avec «&nbsp;Nouveau dossier&nbsp;».
            </p>
            <p className="choice-hint">Ce message ne s’affiche qu’une fois : ensuite, le navigateur rouvre le dernier dossier choisi.</p>
          </div>
          <div className="modal-actions">
            <button type="submit" value="cancel" className="button">
              Annuler
            </button>
            <button type="submit" value="zip" className="button">
              Archive ZIP
            </button>
            <button
              type="button"
              className="button primary"
              autoFocus
              onClick={() => {
                onPick();
                close();
              }}
            >
              Choisir le dossier
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
