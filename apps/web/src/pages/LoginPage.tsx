import { useRef, useState } from 'react';
import { api, errorMessage } from '../api.ts';
import { Icon, Logo } from '../components/Icon.tsx';
import { useField } from '../components/TextField.tsx';

export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const password = useField('', (value) => (value === '' ? 'Saisissez le mot de passe.' : null), passwordRef);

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
                autoComplete="current-password"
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
        <p className="auth-hint">
          Le mot de passe est défini dans le fichier <code>.env</code> du serveur (<code>DISBOX_PASSWORD</code>).
        </p>
      </div>
    </main>
  );
}
