import { useCallback, useEffect, useState } from 'react';
import type { MigrationBackup } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { formatBytes, formatDate } from '../lib/format.ts';

/** Paramètres → Copies d'avant migration : affiché seulement s'il en reste. */
export function MigrationBackups({ onMessage }: { onMessage: (message: string) => void }) {
  const [files, setFiles] = useState<readonly MigrationBackup[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFiles((await api.migrationBackups()).files);
  }, []);

  useEffect(() => {
    let active = true;
    api.migrationBackups().then(
      ({ files: list }) => {
        if (active) {
          setFiles(list);
        }
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);

  if (files.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="settings-migration-copies">
      <h2 id="settings-migration-copies">Copies d’avant migration</h2>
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
                  <button type="button" className="button small" onClick={() => setConfirm(null)} autoFocus>
                    Garder
                  </button>
                  <button
                    type="button"
                    className="button small danger"
                    onClick={() => {
                      api
                        .deleteMigrationBackup(file.name)
                        .then(async () => {
                          onMessage('Copie d’avant migration supprimée.');
                          setConfirm(null);
                          await load();
                        })
                        .catch((error: unknown) => onMessage(errorMessage(error)));
                    }}
                  >
                    Supprimer définitivement
                  </button>
                </>
              ) : (
                <button type="button" className="button small danger-outline" onClick={() => setConfirm(file.name)}>
                  Supprimer…
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
