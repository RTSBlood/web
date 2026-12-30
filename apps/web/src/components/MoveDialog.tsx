import { useId, useState } from 'react';
import type { FileEntry } from '@disbox/shared';
import { errorMessage } from '../api.ts';
import { countLabel, displayName, quoteName } from '../lib/format.ts';
import { folderOptions, type DriveTree } from '../lib/tree.ts';
import { Modal } from './Modal.tsx';

/** Cadratin : indente les sous-dossiers dans la liste déroulante. */
const INDENT = String.fromCodePoint(0x2003);

interface MoveDialogProps {
  readonly tree: DriveTree;
  readonly moving: readonly FileEntry[];
  /** Éléments illisibles de la sélection, qui ne peuvent pas être déplacés. */
  readonly unreadable: number;
  readonly onSubmit: (targetId: number | null) => Promise<void>;
  readonly onClose: () => void;
}

/** Les éléments déplacés et leurs sous-dossiers ne sont pas proposés comme destination. */
export function MoveDialog({ tree, moving, unreadable, onSubmit, onClose }: MoveDialogProps) {
  const selectId = useId();
  const errorId = useId();
  const options = folderOptions(tree, moving.map((entry) => entry.id));
  const [target, setTarget] = useState<string>('root');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title =
    moving.length === 1 && moving[0] ? `Déplacer ${quoteName(moving[0].name)}` : `Déplacer ${countLabel(moving.length, 'élément', 'éléments')}`;

  return (
    <Modal title={title} onClose={onClose}>
      {(close) => (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) {
              return;
            }
            setPending(true);
            setError(null);
            onSubmit(target === 'root' ? null : Number(target))
              .then(close)
              .catch((cause: unknown) => setError(errorMessage(cause)))
              .finally(() => setPending(false));
          }}
        >
          <div className="modal-body">
            <div className="field">
              <label htmlFor={selectId}>Dossier de destination</label>
              <select
                id={selectId}
                name="destination"
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                aria-describedby={error ? errorId : undefined}
                autoFocus
              >
                {options.map((option) => (
                  <option key={option.id ?? 'root'} value={option.id ?? 'root'}>
                    {`${INDENT.repeat(option.depth)}${displayName(option.label)}`}
                  </option>
                ))}
              </select>
            </div>
            {unreadable > 0 && (
              <p>
                {unreadable === 1
                  ? 'Un élément illisible reste à sa place : il ne peut pas être déplacé.'
                  : `${unreadable} éléments illisibles restent à leur place : ils ne peuvent pas être déplacés.`}
              </p>
            )}
            <p id={errorId} className="field-error" role="alert" hidden={!error}>
              {error}
            </p>
          </div>
          <div className="modal-actions">
            <button type="button" className="button" onClick={close}>
              Annuler
            </button>
            <button type="submit" className="button primary" disabled={pending}>
              {pending ? 'Déplacement…' : 'Déplacer ici'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
