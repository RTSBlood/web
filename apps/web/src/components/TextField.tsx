import { useId, useState, type ChangeEvent, type InputHTMLAttributes, type Ref, type RefObject } from 'react';
import { announce } from '../lib/announce.ts';
import { Icon } from './Icon.tsx';

/**
 * Validation au bon moment : à la sortie du champ (s'il a été modifié) et à l'envoi ;
 * l'erreur s'efface dès que la saisie redevient valide. `aria-invalid` suit l'état visuel.
 * La référence au champ appartient au composant : elle ne sert qu'à y replacer le focus.
 */
export function useField(
  initial: string,
  validate: (value: string) => string | null,
  inputRef: RefObject<HTMLInputElement | null>,
) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  return {
    value,
    error,
    setError,
    setValue,
    props: {
      value,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        setValue(event.target.value);
        setDirty(true);
        if (error !== null && validate(event.target.value) === null) {
          setError(null);
        }
      },
      onBlur: () => {
        if (!dirty) {
          return;
        }
        const message = validate(value);
        setError(message);
        if (message) {
          // Laisse le lecteur d'écran annoncer d'abord le champ qui reçoit le focus.
          setTimeout(() => announce(message), 500);
        }
      },
    },
    /** À l'envoi : renvoie `true` si valide, sinon affiche l'erreur et y place le focus. */
    check: (): boolean => {
      const message = validate(value);
      setError(message);
      if (message) {
        inputRef.current?.focus();
      }
      return message === null;
    },
  };
}

interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly label: string;
  readonly hint?: string;
  readonly error: string | null;
  readonly inputRef?: Ref<HTMLInputElement>;
}

export function TextField({ label, hint, error, inputRef, id, ...input }: TextFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = `${inputId}-aide`;
  const errorId = `${inputId}-erreur`;
  // Le message d'erreur n'est référencé que lorsqu'il est affiché.
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        ref={inputRef}
        aria-invalid={error ? 'true' : 'false'}
        aria-describedby={describedBy}
        {...input}
      />
      {hint && (
        <p id={hintId} className="field-hint">
          {hint}
        </p>
      )}
      <p id={errorId} className="field-error" hidden={!error}>
        <Icon name="alert" />
        <span>{error}</span>
      </p>
    </div>
  );
}
