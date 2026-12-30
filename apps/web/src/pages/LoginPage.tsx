import { useEffect, useRef, useState } from 'react';
import { ApiError, api, errorMessage } from '../api.ts';
import {
  conditionalGetAvailable,
  credentialToJSON,
  parseRequestOptions,
  signalUnknownCredential,
  webAuthnAvailable,
} from '../lib/webauthn.ts';
import { Icon, Logo } from '../components/Icon.tsx';
import { useField } from '../components/TextField.tsx';

/**
 * Connexion par passkey : demande d'options au serveur, invite du navigateur (ou suggestion dans le champ
 * avec `mediation: 'conditional'`), puis vérification. Renvoie `false` si l'utilisateur a annulé.
 */
async function signInWithPasskey(signal: AbortSignal, conditional: boolean): Promise<boolean> {
  let options: Record<string, unknown>;
  try {
    options = await api.passkeyLoginOptions();
  } catch (error) {
    // Suggestion que personne n'a demandée : plus de clé enregistrée (404) ou trop de chargements (429), rien à signaler.
    if (conditional && error instanceof ApiError && (error.status === 404 || error.status === 429)) {
      return false;
    }
    throw error;
  }
  const publicKey = parseRequestOptions(options);
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey, signal, ...(conditional ? { mediation: 'conditional' as const } : {}) });
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
      return false;
    }
    throw error;
  }
  if (!(credential instanceof PublicKeyCredential)) {
    return false;
  }
  const encoded = credentialToJSON(credential);
  try {
    await api.passkeyLogin(encoded);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && typeof options.rpId === 'string') {
      // Clé supprimée de Disbox : le gestionnaire de mots de passe peut l'oublier.
      await signalUnknownCredential(options.rpId, String(encoded.id));
    }
    throw error;
  }
}

export function LoginPage({ onLoggedIn, passkeys }: { onLoggedIn: () => void; passkeys: boolean }) {
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  /** Change à chaque invite explicite annulée, pour réarmer la suggestion dans le champ. */
  const [suggestion, setSuggestion] = useState(0);
  const passwordRef = useRef<HTMLInputElement>(null);
  const conditional = useRef<AbortController | null>(null);
  const password = useField('', (value) => (value === '' ? 'Saisissez le mot de passe.' : null), passwordRef);
  const canUsePasskey = passkeys && webAuthnAvailable();

  // Suggestion des clés d'accès dans le champ du mot de passe (saisie automatique), si le navigateur le permet.
  useEffect(() => {
    if (!canUsePasskey) {
      return;
    }
    const controller = new AbortController();
    conditional.current = controller;
    void conditionalGetAvailable().then((available) => {
      if (available && !controller.signal.aborted) {
        signInWithPasskey(controller.signal, true)
          .then((ok) => {
            if (ok) {
              onLoggedIn();
            }
          })
          .catch((error: unknown) => setPasskeyError(errorMessage(error)));
      }
    });
    return () => controller.abort();
  }, [canUsePasskey, onLoggedIn, suggestion]);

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
                password.setError(errorMessage(error));
                passwordRef.current?.focus();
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
            <button
              type="button"
              className="button wide"
              disabled={pending}
              onClick={() => {
                // L'invite explicite remplace la suggestion en cours dans le champ.
                conditional.current?.abort();
                setPasskeyError(null);
                setPending(true);
                signInWithPasskey(new AbortController().signal, false)
                  .then((ok) => {
                    if (ok) {
                      onLoggedIn();
                    } else {
                      setPending(false);
                      setSuggestion((count) => count + 1);
                    }
                  })
                  .catch((error: unknown) => {
                    setPasskeyError(errorMessage(error));
                    setPending(false);
                  });
              }}
            >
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
          Le mot de passe est défini dans le fichier <code>.env</code> du serveur (<code>DISBOX_PASSWORD</code>).
        </p>
      </div>
    </main>
  );
}
