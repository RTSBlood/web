import { useEffect, useRef, useState } from 'react';
import { ApiError, api, errorMessage } from '../api.ts';
import {
  conditionalGetAvailable,
  credentialToJSON,
  parseRequestOptions,
  promptError,
  signalUnknownCredential,
  webAuthnAvailable,
} from '../lib/webauthn.ts';
import { Icon, Logo } from '../components/Icon.tsx';
import { useField } from '../components/TextField.tsx';
import { showThenFocus } from '../lib/focus.ts';

/** Un défi du serveur vaut cinq minutes : la suggestion dans le champ en demande un neuf avant. */
const SUGGESTION_REFRESH_MS = 4 * 60_000;

/** Clé d'accès choisie par l'utilisateur, à faire vérifier par le serveur. */
interface ChosenPasskey {
  readonly rpId: string;
  readonly response: Record<string, unknown>;
}

/**
 * Demande des options au serveur, puis une clé d'accès au navigateur : invite, ou suggestion dans le champ avec
 * `mediation: 'conditional'`. `null` si l'utilisateur a renoncé.
 */
async function askPasskey(signal: AbortSignal, conditional: boolean): Promise<ChosenPasskey | null> {
  const options = await api.passkeyLoginOptions();
  const rpId = String(options.rpId);
  try {
    const credential = await navigator.credentials.get({
      publicKey: parseRequestOptions(options),
      signal,
      ...(conditional ? { mediation: 'conditional' as const } : {}),
    });
    return credential instanceof PublicKeyCredential ? { rpId, response: credentialToJSON(credential) } : null;
  } catch (error) {
    const problem = promptError(error, rpId);
    if (problem) {
      throw problem;
    }
    return null;
  }
}

async function verifyPasskey({ rpId, response }: ChosenPasskey): Promise<void> {
  try {
    await api.passkeyLogin(response);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      // Clé supprimée de Disbox : le gestionnaire de mots de passe peut l'oublier.
      await signalUnknownCredential(rpId, String(response.id));
    }
    throw error;
  }
}

export function LoginPage({ onLoggedIn, passkeys }: { onLoggedIn: () => void; passkeys: boolean }) {
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  /** Change pour réarmer la suggestion dans le champ : défi bientôt périmé, invite terminée sans connexion. */
  const [suggestion, setSuggestion] = useState(0);
  const passwordRef = useRef<HTMLInputElement>(null);
  const passkeyButton = useRef<HTMLButtonElement>(null);
  const conditional = useRef<AbortController | null>(null);
  const password = useField('', (value) => (value === '' ? 'Saisissez le mot de passe.' : null), passwordRef);
  const canUsePasskey = passkeys && webAuthnAvailable();

  // Suggestion des clés d'accès dans le champ du mot de passe (saisie automatique), si le navigateur le permet.
  useEffect(() => {
    if (!canUsePasskey) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    conditional.current = controller;
    const rearm = (): void => setSuggestion((count) => count + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const suggest = async (): Promise<void> => {
      if (!(await conditionalGetAvailable()) || signal.aborted) {
        return;
      }
      timer = setTimeout(() => {
        // Onglet en arrière-plan : rien à demander au serveur avant son retour.
        if (document.visibilityState === 'visible') {
          rearm();
        } else {
          document.addEventListener('visibilitychange', rearm, { once: true, signal });
        }
      }, SUGGESTION_REFRESH_MS);
      // Personne n'a rien demandé : une suggestion impossible (aucune clé, autre adresse, serveur occupé) reste muette.
      const chosen = await askPasskey(signal, true).catch(() => null);
      if (!chosen) {
        return;
      }
      try {
        await verifyPasskey(chosen);
        onLoggedIn();
      } catch (error) {
        setPasskeyError(errorMessage(error));
        rearm();
      }
    };
    void suggest();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [canUsePasskey, onLoggedIn, suggestion]);

  const signInWithPasskey = async (): Promise<void> => {
    // L'invite explicite remplace la suggestion en cours dans le champ.
    conditional.current?.abort();
    setPasskeyError(null);
    setPending(true);
    try {
      const chosen = await askPasskey(new AbortController().signal, false);
      if (chosen) {
        await verifyPasskey(chosen);
        onLoggedIn();
        return;
      }
    } catch (error) {
      setPasskeyError(errorMessage(error));
    }
    showThenFocus(
      () => {
        setPending(false);
        setSuggestion((count) => count + 1);
      },
      () => passkeyButton.current,
    );
  };

  return (
    <main id="contenu" className="auth-page" tabIndex={-1}>
      <title>Connexion – Disbox</title>
      <div className="auth-card">
        <Logo size={48} />
        <h1>Connexion à Disbox</h1>
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (pending || !password.check()) {
              return;
            }
            setPending(true);
            api
              .login(password.value)
              .then(onLoggedIn)
              .catch((error: unknown) => {
                password.fail(errorMessage(error));
                setPending(false);
              });
          }}
        >
          <div className="field">
            <label htmlFor="password">Mot de passe</label>
            <div className="input-with-button">
              <input
                ref={passwordRef}
                id="password"
                name="password"
                type={shown ? 'text' : 'password'}
                autoComplete={canUsePasskey ? 'current-password webauthn' : 'current-password'}
                required
                autoFocus
                enterKeyHint="go"
                aria-invalid={password.error ? 'true' : 'false'}
                aria-describedby={password.error ? 'password-error' : undefined}
                {...password.props}
              />
              <button
                type="button"
                className="icon-button"
                aria-pressed={shown}
                aria-label="Afficher le mot de passe"
                onClick={() => setShown((value) => !value)}
              >
                <Icon name={shown ? 'eye-off' : 'eye'} />
              </button>
            </div>
            <p id="password-error" className="field-error" hidden={!password.error}>
              <Icon name="alert" />
              <span>{password.error}</span>
            </p>
          </div>
          <button type="submit" className="button primary wide" disabled={pending}>
            {pending ? 'Connexion…' : 'Se connecter'}
          </button>
        </form>
        {canUsePasskey && (
          <>
            <button ref={passkeyButton} type="button" className="button wide" disabled={pending} onClick={() => void signInWithPasskey()}>
              <Icon name="key" />
              <span>Se connecter avec une clé d’accès</span>
            </button>
            <p className="field-error" role="alert" hidden={passkeyError === null}>
              <Icon name="alert" />
              <span>{passkeyError}</span>
            </p>
          </>
        )}
        <p className="auth-hint">
          Le mot de passe est celui de la configuration du serveur : <code>DISBOX_PASSWORD</code>, ou le fichier indiqué par{' '}
          <code>DISBOX_PASSWORD_FILE</code>.
        </p>
      </div>
    </main>
  );
}
