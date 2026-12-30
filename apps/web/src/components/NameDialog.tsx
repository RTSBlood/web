import { useEffect, useRef, useState } from 'react';
import { normalizeName, replaceBidiControls, validateName } from '@disbox/shared';
import { errorMessage } from '../api.ts';
import { splitName } from '../lib/files.ts';
import { Modal } from './Modal.tsx';
import { TextField, useField } from './TextField.tsx';

interface NameDialogProps {
  readonly title: string;
  readonly label: string;
  readonly submitLabel: string;
  readonly initialName: string;
  /** Noms déjà pris dans le dossier de destination. */
  readonly siblings: ReadonlySet<string>;
  /** Pour un renommage : sélectionne le nom sans l'extension. */
  readonly selectBaseName?: boolean;
  readonly onSubmit: (name: string) => Promise<void>;
  readonly onClose: () => void;
}

export function NameDialog({ title, label, submitLabel, initialName, siblings, selectBaseName = false, onSubmit, onClose }: NameDialogProps) {
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Un ancien nom peut contenir des marques d'écriture que les nouveaux n'acceptent plus.
  const suggestedName = replaceBidiControls(initialName);
  const field = useField(
    suggestedName,
    (value) => {
      const name = normalizeName(value);
      const problem = validateName(name);
      if (problem) {
        return problem;
      }
      return name !== initialName && siblings.has(name) ? 'Un élément portant ce nom existe déjà dans ce dossier.' : null;
    },
    inputRef,
  );

  useEffect(() => {
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus();
    if (selectBaseName) {
      input.setSelectionRange(0, splitName(suggestedName).base.length);
    } else {
      input.select();
    }
  }, [suggestedName, inputRef, selectBaseName]);

  return (
    <Modal title={title} onClose={onClose}>
      {(close) => (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (pending || !field.check()) {
              return;
            }
            const name = normalizeName(field.value);
            if (name === initialName) {
              close();
              return;
            }
            setPending(true);
            onSubmit(name)
              .then(close)
              .catch((error: unknown) => {
                field.setError(errorMessage(error));
                inputRef.current?.focus();
              })
              .finally(() => setPending(false));
          }}
        >
          <div className="modal-body">
            <TextField
              label={label}
              name="name"
              required
              maxLength={255}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              error={field.error}
              inputRef={inputRef}
              {...field.props}
            />
          </div>
          <div className="modal-actions">
            <button type="button" className="button" onClick={close}>
              Annuler
            </button>
            <button type="submit" className="button primary" disabled={pending}>
              {pending ? 'Enregistrement…' : submitLabel}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
