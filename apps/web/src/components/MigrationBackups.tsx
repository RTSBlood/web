import { useCallback, useEffect, useRef, useState } from 'react';
import type { MigrationBackup } from '@disbox/shared';
import { ApiError, api, errorMessage } from '../api.ts';
import { showThenFocus } from '../lib/focus.ts';
import { formatBytes, formatDate } from '../lib/format.ts';

/** Bouton « Supprimer… » d'une copie, retrouvé quand sa confirmation se referme. */
const removeButtonId = (name: string): string => `copie-supprimer-${name}`;

/** Paramètres → Copies d'avant migration : affiché s'il en reste, ou si leur liste est illisible. */
export function MigrationBackups({ onMessage }: { onMessage: (message: string) => void }) {
  const [files, setFiles] = useState<readonly MigrationBackup[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  /** Une copie vient d'être supprimée : la rubrique reste, même vide, jusqu'à la fermeture des paramètres. */
  const [cleared, setCleared] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      const { files: list } = await api.migrationBackups();
      setFiles(list);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  const remove = async (name: string): Promise<void> => {
    try {
      await api.deleteMigrationBackup(name);
      onMessage('Copie d’avant migration supprimée.');
    } catch (cause) {
      onMessage(errorMessage(cause));
      if (!(cause instanceof ApiError && cause.status === 404)) {
        return;
      }
    }
    showThenFocus(
      () => {
        setConfirm(null);
        setFiles((current) => current.filter((file) => file.name !== name));
        setCleared(true);
      },
      () => headingRef.current,
    );
    await load();
  };

  useEffect(() => {
    let active = true;
    api.migrationBackups().then(
      ({ files: list }) => {
        if (active) {
          setFiles(list);
        }
      },
      (cause: unknown) => {
        if (active) {
          setError(errorMessage(cause));
        }
      },
    );
    return () => {
      active = false;
    };
  }, []);

  if (files.length === 0 && error === null && !cleared) {
    return null;
  }
  return (
    <section aria-labelledby="settings-migration-copies">
      <h2 id="settings-migration-copies" ref={headingRef} tabIndex={-1}>
        Copies d’avant migration
      </h2>
      {error && <p className="field-error">Liste des copies indisponible : {error}</p>}
      {cleared && files.length === 0 && <p className="choice-hint">Il n’en reste aucune.</p>}
      {files.length > 0 && (
        <p className="notice">
          Copies de la base faites avant une mise à jour, une restauration ou un changement de clé : supprimez-les une fois que
          tout fonctionne.
          {files.some((file) => !file.encrypted) && (
            <>
              {' '}
              Une copie <strong>non chiffrée</strong> contient les webhooks en clair : commencez par elle.
            </>
          )}
        </p>
      )}
      <ul className="settings-list" role="list">
        {files.map((file) => (
          <li key={file.name}>
            <div>
              <code>{file.name}</code>
              <span className="choice-hint">
                {formatBytes(file.size)} · {formatDate(file.createdAt)} · {file.encrypted ? 'chiffrée' : <strong>non chiffrée</strong>}
              </span>
            </div>
            <div className="settings-actions">
              {confirm === file.name ? (
                <>
                  <button
                    type="button"
                    className="button small"
                    onClick={() => showThenFocus(() => setConfirm(null), () => document.getElementById(removeButtonId(file.name)))}
                    autoFocus
                  >
                    Garder
                  </button>
                  <button type="button" className="button small danger" onClick={() => void remove(file.name)}>
                    Supprimer définitivement<span className="visually-hidden"> {file.name}</span>
                  </button>
                </>
              ) : (
                <button
                  id={removeButtonId(file.name)}
                  type="button"
                  className="button small danger-outline"
                  onClick={() => setConfirm(file.name)}
                >
                  Supprimer…<span className="visually-hidden"> {file.name}</span>
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
