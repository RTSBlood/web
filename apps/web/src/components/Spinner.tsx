import { useId } from 'react';

/** Indicateur d'activité : un `<progress>` indéterminé, annoncé correctement. */
export function Spinner({ label }: { label: string }) {
  const labelId = useId();
  return (
    <div className="loading">
      <progress className="loading-spinner" aria-labelledby={labelId} />
      <p id={labelId}>{label}</p>
    </div>
  );
}
