import { useCallback, useEffect, useState } from 'react';
import type { DriveSummary, ServerConfig } from '@disbox/shared';
import { api, errorMessage, setSessionLostHandler } from './api.ts';
import { IconSprite } from './components/Icon.tsx';
import { NotificationsProvider } from './components/Notifications.tsx';
import { Spinner } from './components/Spinner.tsx';
import { registerLiveRegion } from './lib/announce.ts';
import { replaceFolder } from './lib/navigation.ts';
import { readLastDrive, writeLastDrive } from './lib/storage.ts';
import { watchThemeFromOtherTabs } from './lib/theme.ts';
import { DrivePage } from './pages/DrivePage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { SetupPage } from './pages/SetupPage.tsx';
import { TransferStore } from './transfers/store.ts';

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'login'; readonly passkeys: boolean }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly config: ServerConfig; readonly drives: readonly DriveSummary[] };

/** État initial de l'application, lu auprès du serveur. */
async function fetchPhase(): Promise<Phase> {
  try {
    const { authenticated, passkeys } = await api.session();
    if (!authenticated) {
      return { kind: 'login', passkeys };
    }
    const [config, drives] = await Promise.all([api.config(), api.drives()]);
    return { kind: 'ready', config, drives };
  } catch (error) {
    return { kind: 'error', message: errorMessage(error) };
  }
}

export function App() {
  const [store] = useState(() => new TransferStore());
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [driveId, setDriveId] = useState<string | null>(readLastDrive);

  const load = useCallback(() => {
    setPhase({ kind: 'loading' });
    setAttempt((count) => count + 1);
  }, []);

  useEffect(() => {
    let active = true;
    void fetchPhase().then((next) => {
      if (active) {
        setPhase(next);
      }
    });
    return () => {
      active = false;
    };
  }, [attempt]);

  useEffect(() => {
    // Session perdue : on relit l'état du serveur (affiche la connexion, avec ou sans clé d'accès).
    setSessionLostHandler(load);
    return () => setSessionLostHandler(undefined);
  }, [load]);

  useEffect(() => watchThemeFromOtherTabs(), []);

  const selectDrive = useCallback((id: string) => {
    writeLastDrive(id);
    replaceFolder(null);
    setDriveId(id);
  }, []);

  const updateDrive = useCallback((drive: DriveSummary) => {
    setPhase((current) =>
      current.kind === 'ready'
        ? { ...current, drives: current.drives.map((item) => (item.id === drive.id ? drive : item)) }
        : current,
    );
  }, []);

  let content;
  if (phase.kind === 'loading') {
    content = (
      <main id="contenu" className="center-page" tabIndex={-1}>
        <Spinner label="Connexion au serveur Disbox…" />
      </main>
    );
  } else if (phase.kind === 'error') {
    content = (
      <main id="contenu" className="center-page" tabIndex={-1}>
        <div className="panel-error" role="alert">
          <h1>Serveur injoignable</h1>
          <p>{phase.message}</p>
          <button type="button" className="button primary" onClick={load}>
            Réessayer
          </button>
        </div>
      </main>
    );
  } else if (phase.kind === 'login') {
    content = <LoginPage onLoggedIn={load} passkeys={phase.passkeys} />;
  } else if (phase.drives.length === 0 || adding) {
    content = (
      <SetupPage
        canCancel={phase.drives.length > 0}
        onCancel={() => setAdding(false)}
        onCreated={(drive) => {
          setAdding(false);
          setPhase({ ...phase, drives: [...phase.drives.filter((item) => item.id !== drive.id), drive] });
          selectDrive(drive.id);
        }}
        onRestored={(drives) => {
          setPhase({ ...phase, drives });
          const [first] = drives;
          if (first) {
            selectDrive(first.id);
          }
        }}
      />
    );
  } else {
    // Sans choix précédent, un disque lisible d'abord.
    const drive = phase.drives.find((item) => item.id === driveId) ?? phase.drives.find((item) => !item.unreadable) ?? phase.drives[0];
    if (drive) {
      content = (
        <DrivePage
          key={drive.id}
          drive={drive}
          drives={phase.drives}
          config={phase.config}
          onSelectDrive={selectDrive}
          onDriveChanged={updateDrive}
          onAddDrive={() => setAdding(true)}
          onRemoveDrive={async (id) => {
            await api.removeDrive(id);
            load();
          }}
          onLogout={() => {
            // Comme l'annonce la confirmation : rien ne continue en arrière-plan sans session.
            store.cancelAll();
            api
              .logout()
              .catch(() => undefined)
              .finally(load);
          }}
        />
      );
    }
  }

  return (
    <NotificationsProvider store={store}>
      <IconSprite />
      <a className="skip-link" href="#contenu">
        Aller au contenu
      </a>
      {content}
      <div ref={registerLiveRegion} className="visually-hidden" aria-live="polite" />
    </NotificationsProvider>
  );
}
