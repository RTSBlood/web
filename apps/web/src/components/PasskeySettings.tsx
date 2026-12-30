import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { PasskeyOverview } from '@disbox/shared';
import { ApiError, api, errorMessage } from '../api.ts';
import { formatDate } from '../lib/format.ts';
import { credentialToJSON, parseCreationOptions, signalAcceptedCredentials, signalUnknownCredential, webAuthnAvailable } from '../lib/webauthn.ts';
import { TextField, useField } from './TextField.tsx';

/**
 * Les gestionnaires de mots de passe oublient les clés supprimées d'ici (API Signal, si elle existe). Rien
 * n'est transmis tant qu'une ligne est abîmée : ils oublieraient une clé qui est peut-être la bonne.
 */
async function syncPasswordManager({ rpID, userId, passkeys }: PasskeyOverview): Promise<void> {
  if (rpID !== null && passkeys.every((passkey) => !passkey.unreadable)) {
    await signalAcceptedCredentials(rpID, userId, passkeys.map((passkey) => passkey.id));
  }
}

/** Paramètres → Clés d'accès : liste, ajout et suppression (mot de passe redemandé), renommage. */
export function PasskeySettings({ onMessage }: { onMessage: (message: string) => void }) {
  const [overview, setOverview] = useState<PasskeyOverview | null>(null);
  const list = overview?.passkeys ?? null;
  const supported = webAuthnAvailable();
  const available = supported && overview !== null && overview.disabledReason === null;
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const removalRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const hintId = useId();
  const removalHintId = useId();
  const name = useField('', (value) => (value.trim() === '' ? 'Donnez un nom à cette clé (ex. : Téléphone).' : value.trim().length > 60 ? '60 caractères au plus.' : null), nameRef);
  const password = useField('', (value) => (value === '' ? 'Confirmez le mot de passe de Disbox.' : null), passwordRef);
  const removal = useField('', (value) => (value === '' ? 'Confirmez le mot de passe de Disbox.' : null), removalRef);
  const rename = useField('', (value) => (value.trim() === '' || value.trim().length > 60 ? 'Entre 1 et 60 caractères.' : null), renameRef);

  const load = useCallback(async () => {
    const result = await api.passkeys();
    setOverview(result);
    await syncPasswordManager(result);
  }, []);

  useEffect(() => {
    let active = true;
    api.passkeys().then(
      (result) => {
        if (active) {
          setOverview(result);
          void syncPasswordManager(result);
        }
      },
      (error: unknown) => onMessage(errorMessage(error)),
    );
    return () => {
      active = false;
    };
  }, [onMessage]);

  const register = async (): Promise<void> => {
    const options = await api.passkeyRegistrationOptions(password.value);
    const publicKey = parseCreationOptions(options);
    let credential: Credential | null;
    try {
      credential = await navigator.credentials.create({ publicKey });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'InvalidStateError') {
        throw new Error('Cette clé d’accès est déjà enregistrée sur Disbox.', { cause: error });
      }
      if (error instanceof DOMException && error.name === 'ConstraintError') {
        throw new Error('Cet appareil ne peut pas vérifier votre identité (code, empreinte ou visage) : réglez un code sur la clé ou prenez-en une autre.', {
          cause: error,
        });
      }
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
        return;
      }
      throw error;
    }
    if (!(credential instanceof PublicKeyCredential)) {
      return;
    }
    const encoded = credentialToJSON(credential);
    try {
      await api.registerPasskey(name.value.trim(), encoded);
    } catch (error) {
      // Enregistrement refusé : le gestionnaire ne doit pas garder une clé inutilisable.
      const rp = (options.rp as { id?: string } | undefined)?.id;
      if (rp) {
        await signalUnknownCredential(rp, String(encoded.id));
      }
      throw error;
    }
    onMessage(`Clé d’accès « ${name.value.trim()} » ajoutée.`);
    setAdding(false);
    await load();
  };

  return (
    <section aria-labelledby="settings-passkeys">
      <h2 id="settings-passkeys" ref={headingRef} tabIndex={-1}>
        Clés d’accès (passkeys)
      </h2>
      {overview?.disabledReason ? (
        <p className="notice">{overview.disabledReason}</p>
      ) : !supported ? (
        <p>
          Les clés d’accès demandent une connexion sécurisée (HTTPS, ou localhost) et un navigateur récent. Ouvrez Disbox en
          HTTPS (derrière un proxy, renseignez <code>DISBOX_PUBLIC_ORIGIN</code>) pour en ajouter. Le mot de passe reste toujours
          utilisable.
        </p>
      ) : (
        <p>Connectez-vous sans mot de passe avec l’empreinte, le visage ou le code de votre appareil. Le mot de passe reste utilisable.</p>
      )}
      {list?.length === 0 && <p className="choice-hint">Aucune clé d’accès enregistrée.</p>}
      {overview?.reviewNeeded && list && list.length > 0 && (
        <div className="notice">
          <p>Cette liste vient d’une mise à jour ou d’une restauration. Vérifiez que vous reconnaissez chaque clé et supprimez les autres.</p>
          <button
            type="button"
            className="button small"
            onClick={() => {
              api
                .passkeysReviewed()
                .then(async () => {
                  onMessage('Liste des clés d’accès vérifiée.');
                  headingRef.current?.focus();
                  await load();
                })
                .catch((error: unknown) => onMessage(errorMessage(error)));
            }}
          >
            J’ai vérifié la liste
          </button>
        </div>
      )}
      {list && list.length > 0 && (
        <ul className="settings-list" role="list">
          {list.map((passkey) => (
            <li key={passkey.id}>
              {editing === passkey.id ? (
                <form
                  className="inline-form"
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!rename.check()) {
                      return;
                    }
                    api
                      .renamePasskey(passkey.id, rename.value.trim())
                      .then(async () => {
                        setEditing(null);
                        await load();
                      })
                      .catch((error: unknown) => rename.setError(errorMessage(error)));
                  }}
                >
                  <TextField label="Nouveau nom" name="passkey-rename" maxLength={60} autoComplete="off" error={rename.error} inputRef={renameRef} {...rename.props} />
                  <button type="submit" className="button">
                    Enregistrer
                  </button>
                  <button type="button" className="button ghost" onClick={() => setEditing(null)}>
                    Annuler
                  </button>
                </form>
              ) : confirmDelete === passkey.id ? (
                <form
                  className="passkey-add"
                  noValidate
                  aria-describedby={removalHintId}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (pending || !removal.check()) {
                      return;
                    }
                    setPending(true);
                    api
                      .deletePasskey(passkey.id, removal.value)
                      .then(async () => {
                        onMessage(`Clé d’accès « ${passkey.name} » supprimée.`);
                        setConfirmDelete(null);
                        // Le formulaire disparaît avec sa ligne : le focus revient au titre de la rubrique.
                        headingRef.current?.focus();
                        await load();
                      })
                      .catch((error: unknown) => {
                        removal.setError(errorMessage(error));
                        removalRef.current?.focus();
                      })
                      .finally(() => setPending(false));
                  }}
                >
                  <p id={removalHintId} className="choice-hint">
                    « {passkey.name} » ne permettra plus de se connecter. Opération sensible : le mot de passe de Disbox est redemandé.
                  </p>
                  <TextField
                    label="Mot de passe de Disbox"
                    name="passkey-removal-password"
                    type="password"
                    autoComplete="current-password"
                    autoFocus
                    error={removal.error}
                    inputRef={removalRef}
                    {...removal.props}
                  />
                  <div className="settings-actions">
                    <button type="button" className="button" onClick={() => setConfirmDelete(null)}>
                      Garder
                    </button>
                    <button type="submit" className="button danger" disabled={pending}>
                      Supprimer la clé d’accès
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div>
                    <strong>{passkey.name}</strong> {passkey.unreadable && <span className="badge badge-danger">ignorée</span>}
                    <span className="choice-hint">
                      {passkey.unreadable ? (
                        'Ligne abîmée, ou non enregistrée par ce Disbox : elle ne permet pas de se connecter. Supprimez-la.'
                      ) : (
                        <>
                          {passkey.backedUp ? 'Synchronisée par votre gestionnaire' : 'Liée à cet appareil'} · ajoutée le{' '}
                          {formatDate(passkey.createdAt)}
                          {passkey.lastUsedAt ? ` · dernière utilisation le ${formatDate(passkey.lastUsedAt)}` : ' · jamais utilisée'}
                        </>
                      )}
                    </span>
                  </div>
                  <div className="settings-actions">
                    {!passkey.unreadable && (
                      <button
                        type="button"
                        className="button small"
                        onClick={() => {
                          rename.setValue(passkey.name);
                          rename.setError(null);
                          setEditing(passkey.id);
                        }}
                      >
                        Renommer<span className="visually-hidden"> « {passkey.name} »</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="button small danger-outline"
                      onClick={() => {
                        removal.setValue('');
                        removal.setError(null);
                        setConfirmDelete(passkey.id);
                      }}
                    >
                      Supprimer…<span className="visually-hidden"> « {passkey.name} »</span>
                    </button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {available &&
        (adding ? (
          <form
            className="passkey-add"
            noValidate
            aria-describedby={hintId}
            onSubmit={(event) => {
              event.preventDefault();
              const nameValid = name.check();
              if (!password.check() || !nameValid) {
                return;
              }
              setPending(true);
              register()
                .catch((error: unknown) => {
                  if (error instanceof ApiError && error.code === 'BAD_CREDENTIALS') {
                    password.setError(error.message);
                    passwordRef.current?.focus();
                  } else {
                    onMessage(errorMessage(error));
                  }
                })
                .finally(() => setPending(false));
            }}
          >
            <p id={hintId} className="choice-hint">
              Opération sensible : le mot de passe de Disbox est redemandé.
            </p>
            <TextField label="Nom de la clé" name="passkey-name" maxLength={60} autoComplete="off" placeholder="Téléphone" error={name.error} inputRef={nameRef} {...name.props} />
            <TextField
              label="Mot de passe de Disbox"
              name="passkey-password"
              type="password"
              autoComplete="current-password"
              error={password.error}
              inputRef={passwordRef}
              {...password.props}
            />
            <div className="settings-actions">
              <button type="button" className="button ghost" onClick={() => setAdding(false)}>
                Annuler
              </button>
              <button type="submit" className="button primary" disabled={pending}>
                {pending ? 'En attente de l’appareil…' : 'Créer la clé d’accès'}
              </button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            className="button"
            onClick={() => {
              name.setValue('');
              name.setError(null);
              password.setValue('');
              password.setError(null);
              setAdding(true);
            }}
          >
            Ajouter une clé d’accès
          </button>
        ))}
    </section>
  );
}
