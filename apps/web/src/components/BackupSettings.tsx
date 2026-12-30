import { useCallback, useEffect, useRef, useState } from 'react';
import type { BackupOverview, DriveSummary } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { formatBytes, formatDate, formatRelative } from '../lib/format.ts';

interface BackupSettingsProps {
  readonly drive: DriveSummary;
  readonly onBackupEnabledChange: (enabled: boolean) => Promise<void>;
  /** Les suppressions définitives, suspendues par une restauration, viennent de reprendre. */
  readonly onPurgesResumed: () => void;
  readonly onMessage: (message: string) => void;
}

/** Paramètres → Sauvegardes : état par disque, « Sauvegarder maintenant », réglages. */
export function BackupSettings({ drive, onBackupEnabledChange, onPurgesResumed, onMessage }: BackupSettingsProps) {
  const [overview, setOverview] = useState<BackupOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await api.backups());
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.backups().then(
      (value) => {
        if (!cancelled) {
          setOverview(value);
        }
      },
      (cause: unknown) => {
        if (!cancelled) {
          setError(errorMessage(cause));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Pendant une sauvegarde, l'état est relu toutes les 2 secondes (tant que les paramètres sont ouverts).
  const running = overview?.running ?? false;
  useEffect(() => {
    if (!running) {
      return;
    }
    const timer = setInterval(() => void load(), 2_000);
    return () => clearInterval(timer);
  }, [running, load]);

  const schedule =
    overview === null
      ? ''
      : overview.intervalHours > 0
        ? `La base (chiffrée) est sauvegardée automatiquement sur Discord toutes les ${overview.intervalHours} h si elle a changé. Restent pour chaque disque : toutes les sauvegardes du dernier jour, et la plus récente de chacune des ${overview.keep} dernières périodes de ${overview.intervalHours} h qui en ont une.`
        : 'Sauvegardes automatiques désactivées (DISBOX_BACKUP_INTERVAL_HOURS=0) ; « Sauvegarder maintenant » reste possible.';

  return (
    <section aria-labelledby="settings-backups">
      <h2 id="settings-backups" ref={headingRef} tabIndex={-1}>
        Sauvegardes
      </h2>
      {overview?.purgeSuspendedSince && (
        <div className="notice">
          <p>
            Base restaurée le <time dateTime={overview.purgeSuspendedSince}>{formatDate(overview.purgeSuspendedSince)}</time>. Depuis,
            rien n’est supprimé sur Discord : ni la corbeille, ni les anciennes sauvegardes. Avant de reprendre les suppressions,
            vérifiez vos fichiers et sortez de la corbeille ceux que vous gardez : ce qui a dépassé sa durée de conservation sera
            supprimé aussitôt.
          </p>
          <button
            type="button"
            className="button small"
            onClick={() => {
              api
                .resumePurges()
                .then(async () => {
                  onMessage('Les suppressions définitives ont repris.');
                  onPurgesResumed();
                  headingRef.current?.focus();
                  await load();
                })
                .catch((cause: unknown) => onMessage(errorMessage(cause)));
            }}
          >
            Reprendre les suppressions
          </button>
        </div>
      )}
      <p>{schedule}</p>
      {error && <p className="field-error">{error}</p>}
      {overview && (
        <ul className="backup-list">
          {overview.drives.map((item) => {
            const last = item.last;
            return (
              <li key={item.driveId}>
                <strong>{item.name}</strong>
                {' — '}
                {!item.backupEnabled ? (
                  'sauvegarde désactivée'
                ) : last === null ? (
                  'aucune sauvegarde pour l’instant'
                ) : last.status === 'running' ? (
                  'sauvegarde en cours…'
                ) : last.status === 'failed' ? (
                  <span className="backup-error">
                    échec <time dateTime={last.createdAt}>{formatRelative(last.createdAt)}</time> : {last.error}
                  </span>
                ) : (
                  <>
                    dernière sauvegarde{' '}
                    <time dateTime={last.createdAt} title={formatDate(last.createdAt)}>
                      {formatRelative(last.createdAt)}
                    </time>{' '}
                    ({formatBytes(last.size)}), manifeste <code>{last.manifestId}</code>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        className="button"
        disabled={saving || running}
        onClick={() => {
          setSaving(true);
          api
            .backupNow()
            .then(async () => {
              onMessage('Sauvegarde lancée.');
              await load();
            })
            .catch((cause: unknown) => onMessage(errorMessage(cause)))
            .finally(() => setSaving(false));
        }}
      >
        {running ? 'Sauvegarde en cours…' : 'Sauvegarder maintenant'}
      </button>
      <label className="choice">
        <input
          type="checkbox"
          checked={drive.backupEnabled}
          onChange={(event) => {
            const value = event.target.checked;
            onBackupEnabledChange(value)
              .then(load)
              .catch((cause: unknown) => onMessage(errorMessage(cause)));
          }}
        />
        <span>
          Sauvegarder la base sur ce disque
          <span className="choice-hint">La base entière est envoyée, chiffrée, dans le salon de ce webhook.</span>
        </span>
      </label>
      {overview && (
        <label className="choice">
          <input
            type="checkbox"
            checked={overview.renameWebhook}
            onChange={(event) => {
              const value = event.target.checked;
              api
                .setRenameWebhook(value)
                .then(load)
                .catch((cause: unknown) => onMessage(errorMessage(cause)));
            }}
          />
          <span>
            Noter la dernière sauvegarde dans le nom du webhook
            <span className="choice-hint">
              Un webhook ne sait pas lister ses messages : sans cela, il faudra fournir l’identifiant du manifeste pour restaurer.
            </span>
          </span>
        </label>
      )}
    </section>
  );
}
