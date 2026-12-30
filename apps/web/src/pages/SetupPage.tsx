import { useEffect, useId, useRef, useState } from 'react';
import { DiscordWebhookClient, isSnowflake, parseWebhookUrl, type DriveSummary, type RestoreSummary } from '@disbox/shared';
import { ApiError, api, errorMessage } from '../api.ts';
import { Logo } from '../components/Icon.tsx';
import { useNotify } from '../components/Notifications.tsx';
import { TextField, useField } from '../components/TextField.tsx';
import { showThenFocus } from '../lib/focus.ts';
import { countLabel, formatDate } from '../lib/format.ts';

const DEFAULT_NAME = 'Mon Disbox';

interface SetupPageProps {
  readonly canCancel: boolean;
  readonly onCreated: (drive: DriveSummary) => void;
  readonly onCancel: () => void;
  /** Installation vide : restauration possible depuis une sauvegarde Discord. */
  readonly onRestored?: (drives: readonly DriveSummary[]) => void;
}

interface RestoreConfirmationProps {
  readonly summary: RestoreSummary;
  readonly pending: boolean;
  readonly onConfirm: (keepPasskeys: boolean) => void;
  readonly onCancel: () => void;
}

/** Second temps de la restauration : contenu de la sauvegarde, à relire avant de confirmer. */
function RestoreConfirmation({ summary, pending, onConfirm, onCancel }: RestoreConfirmationProps) {
  const [keepPasskeys, setKeepPasskeys] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const hintId = useId();
  // Le formulaire laisse place au résumé : le focus le suit.
  useEffect(() => headingRef.current?.focus(), []);
  return (
    <section className="restore-summary" aria-labelledby={titleId}>
      <h2 id={titleId} ref={headingRef} tabIndex={-1}>
        Sauvegarde du {formatDate(summary.createdAt)}
      </h2>
      <p>Vérifiez que c’est bien la vôtre avant de la restaurer.</p>
      <dl>
        <dt>Disques</dt>
        <dd>{summary.drives.length === 0 ? 'Aucun' : summary.drives.map((drive) => drive.name).join(', ')}</dd>
        <dt>Fichiers</dt>
        <dd>{countLabel(summary.files, 'fichier', 'fichiers')}</dd>
        <dt>Faite par</dt>
        <dd>
          Disbox {summary.app}, schéma {summary.schema}
        </dd>
      </dl>
      {summary.passkeys.length > 0 && (
        <label className="choice">
          <input
            type="checkbox"
            checked={keepPasskeys}
            disabled={pending}
            aria-describedby={hintId}
            onChange={(event) => setKeepPasskeys(event.target.checked)}
          />
          <span>
            Reprendre aussi {summary.passkeys.length > 1 ? 'ses clés d’accès' : 'sa clé d’accès'} :{' '}
            {summary.passkeys.map((passkey) => `${passkey.name} (${formatDate(passkey.createdAt)})`).join(', ')}
            <span id={hintId} className="choice-hint">
              Une clé d’accès permet de se connecter sans mot de passe : ne cochez cette case que si vous{' '}
              {summary.passkeys.length > 1 ? 'les reconnaissez toutes' : 'la reconnaissez'}.
            </span>
          </span>
        </label>
      )}
      <div className="form-actions">
        <button type="button" className="button" disabled={pending} onClick={onCancel}>
          Annuler
        </button>
        <button type="button" className="button primary" disabled={pending} onClick={() => onConfirm(keepPasskeys)}>
          {pending ? 'Restauration…' : 'Restaurer cette sauvegarde'}
        </button>
      </div>
    </section>
  );
}

/** Restaurer une installation vide depuis la sauvegarde chiffrée rangée sur un webhook, en deux temps. */
function RestoreForm({ onRestored }: { onRestored: (drives: readonly DriveSummary[]) => void }) {
  const notify = useNotify();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [summary, setSummary] = useState<RestoreSummary | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const manifestRef = useRef<HTMLInputElement>(null);
  const url = useField(
    '',
    (value) => (parseWebhookUrl(value) ? null : 'Collez l’URL du webhook qui reçoit les sauvegardes (https://discord.com/api/webhooks/…).'),
    urlRef,
  );
  const manifest = useField(
    '',
    (value) => (value.trim() === '' || isSnowflake(value.trim()) ? null : 'L’identifiant du manifeste comporte 17 à 20 chiffres.'),
    manifestRef,
  );
  // Résumé refermé (annulation ou échec) : le formulaire reprend sa place, et le focus avec lui.
  const summaryShown = useRef(false);
  useEffect(() => {
    if (summaryShown.current && !summary) {
      urlRef.current?.focus();
    }
    summaryShown.current = summary !== null;
  }, [summary]);

  /**
   * Après un échec : la réponse a pu se perdre (proxy, réseau) alors que la base est restaurée. Si Disbox a
   * maintenant des disques, on y entre ; sinon l'erreur s'affiche sous le champ concerné.
   */
  const explain = async (error: unknown): Promise<void> => {
    const drives = await api.drives().catch(() => []);
    if (drives.length > 0) {
      notify(`Ce Disbox contient déjà ${countLabel(drives.length, 'disque', 'disques')} : les voici.`);
      onRestored(drives);
      return;
    }
    // Manifeste introuvable : c'est son identifiant qu'il faut corriger.
    const missing = error instanceof ApiError && error.status === 404;
    // Le formulaire revient d'abord : masqué, son champ ne pourrait pas recevoir le focus.
    showThenFocus(
      () => {
        setStatus('');
        setSummary(null);
        setPending(false);
      },
      () => (missing ? manifestRef : urlRef).current,
    );
    (missing ? manifest : url).fail(errorMessage(error));
  };
  return (
    <details className="restore">
      <summary>Restaurer une sauvegarde depuis Discord</summary>
      <p>
        Reprend la base sauvegardée sur un webhook (disques, dossiers, noms, clés des fichiers). Il faut la même clé maîtresse
        (<code>DISBOX_MASTER_KEY</code>) que l’installation d’origine.
      </p>
      {summary && (
        <RestoreConfirmation
          summary={summary}
          pending={pending}
          onCancel={() => {
            setSummary(null);
            setStatus('Restauration annulée : rien n’a été modifié.');
          }}
          onConfirm={(keepPasskeys) => {
            setPending(true);
            setStatus('Restauration de la base…');
            api
              .restore({ webhookUrl: url.value.trim(), manifestId: summary.manifestId, sha256: summary.sha256, keepPasskeys })
              .then((drives) => {
                if (drives.length === 0) {
                  setSummary(null);
                  setPending(false);
                  setStatus('Base restaurée : elle ne contient aucun disque.');
                  return;
                }
                notify(
                  `Base restaurée : ${countLabel(drives.length, 'disque', 'disques')}. Vérifiez vos fichiers, puis reprenez les suppressions définitives dans Paramètres → Sauvegardes.`,
                  'success',
                );
                onRestored(drives);
              })
              .catch(explain);
          }}
        />
      )}
      <form
        hidden={summary !== null}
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
            .previewRestore(url.value.trim(), manifest.value.trim() || null)
            .then((found) => {
              setStatus('');
              setPending(false);
              setSummary(found);
            })
            .catch(explain);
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
        <div className="form-actions">
          <button type="submit" className="button" disabled={pending}>
            {pending ? 'Lecture…' : 'Voir cette sauvegarde'}
          </button>
        </div>
      </form>
      <p role="status" className="setup-status">
        {status}
      </p>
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
                url.fail(errorMessage(error));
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
