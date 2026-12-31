import { useId, useState, type ChangeEvent, type InputHTMLAttributes, type Ref, type RefObject } from 'react';
import { announceFieldError } from '../lib/announce.ts';
import { Icon } from './Icon.tsx';

/**
 * Validation au bon moment : à la sortie du champ (s'il a été modifié) et à l'envoi ;
 * l'erreur s'efface dès que la saisie redevient valide. `aria-invalid` suit l'état visuel.
 * Une erreur venue du serveur (`fail`) reste affichée tant que la valeur refusée n'a pas changé.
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
  /** Valeur que le serveur a refusée. */
  const [refused, setRefused] = useState<string | null>(null);

  /** Affiche une erreur et place le focus sur le champ, qui la fait lire ; s'il y est déjà, elle est annoncée. */
  const show = (message: string): void => {
    setError(message);
    const input = inputRef.current;
    if (input !== null && document.activeElement === input) {
      announceFieldError(message, input);
    } else {
      input?.focus();
    }
  };

  return {
    value,
    error,
    /** Repart d'une valeur donnée, sans erreur (formulaire rouvert). */
    reset: (next: string): void => {
      setValue(next);
      setError(null);
      setDirty(false);
      setRefused(null);
    },
    /** Erreur du serveur sur la valeur envoyée. */
    fail: (message: string): void => {
      setRefused(value);
      show(message);
    },
    props: {
      value,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        setValue(event.target.value);
        setDirty(true);
        setRefused(null);
        if (error !== null && validate(event.target.value) === null) {
          setError(null);
        }
      },
      onBlur: () => {
        if (!dirty || refused === value) {
          return;
        }
        const message = validate(value);
        setError(message);
        const input = inputRef.current;
        if (message && input) {
          // Laisse le lecteur d'écran annoncer d'abord le champ qui reçoit le focus.
          setTimeout(() => announceFieldError(message, input), 500);
        }
      },
    },
    /** À l'envoi : renvoie `true` si valide, sinon affiche l'erreur et y place le focus. */
    check: (): boolean => {
      const message = validate(value);
      if (message === null) {
        setError(null);
        return true;
      }
      show(message);
      return false;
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
