import { useId, useState } from 'react';
import { Modal } from './Modal.tsx';

export type FolderExistsChoice = { readonly kind: 'resume'; readonly verify: boolean } | { readonly kind: 'new' };

interface FolderExistsDialogProps {
  readonly name: string;
  /** Nom proposé pour un nouveau dossier, par exemple « Photos (2) ». */
  readonly alternative: string;
  readonly onChoose: (choice: FolderExistsChoice) => void;
  readonly onClose: () => void;
}

/** Le dossier de destination existe déjà : reprendre dedans, en créer un autre, ou annuler. */
export function FolderExistsDialog({ name, alternative, onChoose, onClose }: FolderExistsDialogProps) {
  const [verify, setVerify] = useState(false);
  const descriptionId = useId();
  return (
    <Modal
      title="Ce dossier existe déjà"
      describedBy={descriptionId}
      onClose={(value) => {
        if (value === 'resume') {
          onChoose({ kind: 'resume', verify });
        } else if (value === 'new') {
          onChoose({ kind: 'new' });
        }
        onClose();
      }}
    >
      {() => (
        <form method="dialog">
          <div className="modal-body">
            <p id={descriptionId}>
              Le dossier choisi contient déjà « {name} ». Vous pouvez reprendre le téléchargement dedans : les fichiers déjà
              complets sont ignorés.
            </p>
            <label className="choice">
              <input type="checkbox" checked={verify} onChange={(event) => setVerify(event.target.checked)} />
              <span>
                Vérifier le contenu des fichiers déjà présents
                <span className="choice-hint">Plus lent : chaque fichier est relu et comparé à son empreinte.</span>
              </span>
            </label>
          </div>
          <div className="modal-actions">
            <button type="submit" value="cancel" className="button">
              Annuler
            </button>
            <button type="submit" value="new" className="button">
              Créer « {alternative} »
            </button>
            <button type="submit" value="resume" className="button primary" autoFocus>
              Reprendre dans ce dossier
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
