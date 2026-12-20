import { useRef, useState } from 'react';
import { DiscordWebhookClient, parseWebhookUrl, type DriveSummary } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { Logo } from '../components/Icon.tsx';
import { TextField, useField } from '../components/TextField.tsx';

const DEFAULT_NAME = 'Mon Disbox';

interface SetupPageProps {
  readonly canCancel: boolean;
  readonly onCreated: (drive: DriveSummary) => void;
  readonly onCancel: () => void;
  /** Installation vide : restauration possible depuis une sauvegarde Discord. */
  readonly onRestored?: (drives: readonly DriveSummary[]) => void;
}

/** Restaurer une installation vide depuis la sauvegarde chiffrée rangée sur un webhook. */
function RestoreForm({ onRestored }: { onRestored: (drives: readonly DriveSummary[]) => void }) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const urlRef = useRef<HTMLInputElement>(null);
  const manifestRef = useRef<HTMLInputElement>(null);
  const url = useField(
    '',
    (value) => (parseWebhookUrl(value) ? null : 'Collez l’URL du webhook qui reçoit les sauvegardes (https://discord.com/api/webhooks/…).'),
    urlRef,
  );
  const manifest = useField(
    '',
    (value) => (value.trim() === '' || /^\d{17,20}$/.test(value.trim()) ? null : 'L’identifiant du manifeste comporte 17 à 20 chiffres.'),
    manifestRef,
  );
  return (
    <details className="restore">
      <summary>Restaurer une sauvegarde depuis Discord</summary>
      <p>
        Reprend la base sauvegardée sur un webhook (disques, dossiers, noms, clés des fichiers). Il faut la même clé maîtresse
        (<code>DISBOX_MASTER_KEY</code>) que l’installation d’origine.
      </p>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (pending) {
            return;
          }
          const manifestValid = manifest.check();
          if (!url.check()) {
            urlRef.current?.focus();
            return;
          }
          if (!manifestValid) {
            manifestRef.current?.focus();
            return;
          }
          setPending(true);
          setStatus('Téléchargement et déchiffrement de la sauvegarde…');
          api
            .restore(url.value.trim(), manifest.value.trim() || null)
            .then((drives) => {
              setStatus(`Base restaurée : ${drives.length} disque(s).`);
              onRestored(drives);
            })
            .catch((error: unknown) => {
              setStatus('');
              url.setError(errorMessage(error));
              urlRef.current?.focus();
              setPending(false);
            });
        }}
      >
        <TextField
          label="URL du webhook des sauvegardes"
          name="restore-webhook-url"
          type="url"
          inputMode="url"
          required
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="https://discord.com/api/webhooks/…"
          error={url.error}
          inputRef={urlRef}
          {...url.props}
        />
        <TextField
          label="Identifiant du manifeste (facultatif)"
          name="restore-manifest"
          hint="Laissez vide pour prendre la dernière sauvegarde (notée dans le nom du webhook)."
          inputMode="numeric"
          autoComplete="off"
          error={manifest.error}
          inputRef={manifestRef}
          {...manifest.props}
        />
        <p role="status" className="setup-status">
          {status}
        </p>
        <div className="form-actions">
          <button type="submit" className="button" disabled={pending}>
            {pending ? 'Restauration…' : 'Restaurer'}
          </button>
        </div>
      </form>
    </details>
  );
}

export function SetupPage({ canCancel, onCreated, onCancel, onRestored }: SetupPageProps) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const urlRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const url = useField(
    '',
    (value) => {
      if (value.trim() === '') {
        return 'Collez l’URL du webhook.';
      }
      return parseWebhookUrl(value) ? null : 'Ce n’est pas une URL de webhook Discord (https://discord.com/api/webhooks/…).';
    },
    urlRef,
  );
  const name = useField(
    DEFAULT_NAME,
    (value) => (value.trim() === '' ? 'Donnez un nom à ce disque.' : value.trim().length > 100 ? '100 caractères au maximum.' : null),
    nameRef,
  );

  return (
    <main id="contenu" className="setup-page" tabIndex={-1}>
      <title>Ajouter un disque – Disbox</title>
      <div className="setup-card">
        <header className="setup-header">
          <Logo size={40} />
          <h1>Ajouter un disque</h1>
        </header>
        <p>Un disque Disbox correspond à un webhook Discord. Pour en créer un :</p>
        <ol className="setup-steps">
          <li>Dans Discord, créez un serveur privé dont vous êtes le seul membre.</li>
          <li>Créez-y un salon textuel dédié, par exemple <code>#disbox</code>.</li>
          <li>
            Ouvrez <strong>Paramètres du salon</strong> → <strong>Intégrations</strong> → <strong>Webhooks</strong> →{' '}
            <strong>Nouveau webhook</strong>.
          </li>
          <li>
            Cliquez sur <strong>Copier l’URL du webhook</strong> et collez-la ci-dessous.
          </li>
        </ol>
        <p className="notice">
          Cette URL donne un accès complet à vos fichiers. Elle est enregistrée sur votre serveur Disbox : ne la partagez
          avec personne, et ne supprimez ni le webhook ni le salon, qui contiennent vos fichiers.
        </p>
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) {
              return;
            }
            const urlValid = url.check();
            if (!name.check() || !urlValid) {
              if (!urlValid) {
                urlRef.current?.focus();
              }
              return;
            }
            const webhook = parseWebhookUrl(url.value);
            if (!webhook) {
              return;
            }
            setPending(true);
            setStatus('Vérification du webhook auprès de Discord…');
            new DiscordWebhookClient(webhook, { maxAttempts: 2 })
              .getInfo()
              .then((info) => {
                const chosen = name.value.trim();
                return api.createDrive(webhook.url, chosen === DEFAULT_NAME && info.name ? info.name : chosen);
              })
              .then(onCreated)
              .catch((error: unknown) => {
                setStatus('');
                url.setError(errorMessage(error));
                urlRef.current?.focus();
                setPending(false);
              });
          }}
        >
          <TextField
            label="URL du webhook"
            name="webhook-url"
            type="url"
            inputMode="url"
            required
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://discord.com/api/webhooks/…"
            error={url.error}
            inputRef={urlRef}
            {...url.props}
          />
          <TextField
            label="Nom du disque"
            name="drive-name"
            hint="Le nom du webhook est repris si vous laissez la valeur proposée."
            required
            maxLength={100}
            autoComplete="off"
            enterKeyHint="done"
            error={name.error}
            inputRef={nameRef}
            {...name.props}
          />
          <p role="status" className="setup-status">
            {status}
          </p>
          <div className="form-actions">
            {canCancel && (
              <button type="button" className="button" onClick={onCancel}>
                Annuler
              </button>
            )}
            <button type="submit" className="button primary" disabled={pending}>
              {pending ? 'Vérification…' : 'Ajouter le disque'}
            </button>
          </div>
        </form>
        {!canCancel && onRestored && <RestoreForm onRestored={onRestored} />}
      </div>
    </main>
  );
}
