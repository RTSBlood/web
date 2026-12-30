import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '@disbox/shared';
import { ApiError, api, errorMessage } from '../api.ts';
import { showThenFocus } from '../lib/focus.ts';
import { formatDate, formatRelative } from '../lib/format.ts';

const HOUR_MS = 3_600_000;

/** Le serveur note l'activité une fois par heure au plus : l'affichage n'est pas plus précis. */
const lastActivity = (iso: string): string => (Date.now() - Date.parse(iso) < HOUR_MS ? 'dans la dernière heure' : formatRelative(iso));

interface SessionSettingsProps {
  readonly onMessage: (message: string) => void;
  /** Toutes les sessions sont fermées, celle-ci comprise : retour à l'écran de connexion. */
  readonly onSignedOut: () => void;
}

/** Paramètres → Appareils connectés : sessions ouvertes, fermeture une par une ou toutes ensemble. */
export function SessionSettings({ onMessage, onSignedOut }: SessionSettingsProps) {
  const [sessions, setSessions] = useState<readonly SessionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const closeAllButton = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      setSessions((await api.sessions()).sessions);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  const close = async (session: SessionInfo): Promise<void> => {
    try {
      await api.closeSession(session.id);
      onMessage(`${session.label} : appareil déconnecté.`);
    } catch (cause) {
      onMessage(errorMessage(cause));
      if (!(cause instanceof ApiError && cause.status === 404)) {
        return;
      }
    }
    // La ligne disparaît, que la session ait été fermée ici ou ailleurs : le focus revient au titre de la rubrique.
    showThenFocus(
      () => setSessions((current) => current && current.filter((item) => item.id !== session.id)),
      () => headingRef.current,
    );
    await load();
  };

  useEffect(() => {
    let active = true;
    api.sessions().then(
      (result) => {
        if (active) {
          setSessions(result.sessions);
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

  return (
    <section aria-labelledby="settings-sessions">
      <h2 id="settings-sessions" ref={headingRef} tabIndex={-1}>
        Appareils connectés
      </h2>
      <p>Chaque connexion ouvre une session sur un appareil. Fermez celles que vous ne reconnaissez pas ou qui ne servent plus.</p>
      {error && <p className="field-error">{error}</p>}
      {sessions && (
        <ul className="settings-list" role="list">
          {sessions.map((session) => (
            <li key={session.id}>
              <div>
                <strong>{session.label}</strong> {session.current && <span className="badge badge-progress">cet appareil</span>}
                <span className="choice-hint">
                  Connecté le {formatDate(session.createdAt)}
                  {!session.current && (
                    <>
                      {' '}
                      · dernière activité{' '}
                      <time dateTime={session.lastUsedAt}>{lastActivity(session.lastUsedAt)}</time>
                    </>
                  )}
                </span>
              </div>
              {!session.current && (
                <button type="button" className="button small" onClick={() => void close(session)}>
                  Déconnecter
                  <span className="visually-hidden">
                    {' '}
                    {session.label}, connecté le {formatDate(session.createdAt)}
                  </span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {confirmAll ? (
        <>
          <p className="notice" id="settings-sessions-all">
            Tous les appareils devront se reconnecter, celui-ci compris. Les transferts en cours dans cet onglet s’arrêtent ; les
            envois pourront être repris.
          </p>
          <div className="settings-actions">
            <button type="button" className="button" onClick={() => showThenFocus(() => setConfirmAll(false), () => closeAllButton.current)} autoFocus>
              Annuler
            </button>
            <button
              type="button"
              className="button danger"
              aria-describedby="settings-sessions-all"
              onClick={() => {
                api
                  .closeAllSessions()
                  .then(onSignedOut)
                  .catch((cause: unknown) => onMessage(errorMessage(cause)));
              }}
            >
              Tout déconnecter
            </button>
          </div>
        </>
      ) : (
        <button ref={closeAllButton} type="button" className="button danger-outline" onClick={() => setConfirmAll(true)}>
          Déconnecter tous les appareils…
        </button>
      )}
    </section>
  );
}
