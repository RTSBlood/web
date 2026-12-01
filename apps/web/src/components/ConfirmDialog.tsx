import { useId, type ReactNode } from 'react';
import { Modal } from './Modal.tsx';

interface ConfirmDialogProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

/** Confirmation : le focus initial va sur « Annuler », l'action sûre. */
export function ConfirmDialog({ title, children, confirmLabel, danger = false, onConfirm, onClose }: ConfirmDialogProps) {
  const descriptionId = useId();
  return (
    <Modal
      title={title}
      describedBy={descriptionId}
      onClose={(value) => {
        if (value === 'confirm') {
          onConfirm();
        }
        onClose();
      }}
    >
      {() => (
        <form method="dialog">
          <div id={descriptionId} className="modal-body">
            {children}
          </div>
          <div className="modal-actions">
            <button type="submit" value="cancel" className="button" autoFocus>
              Annuler
            </button>
            <button type="submit" value="confirm" className={danger ? 'button danger' : 'button primary'}>
              {confirmLabel}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
