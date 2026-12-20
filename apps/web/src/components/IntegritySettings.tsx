import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { IntegrityReport } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { countLabel, formatBytes, formatDate, formatPercent } from '../lib/format.ts';
import { folderHref, isPlainClick } from '../lib/navigation.ts';

interface IntegritySettingsProps {
  readonly driveId: string;
  /** Volume des fichiers du disque : ce que la vérification approfondie téléchargera. */
  readonly driveBytes: number;
  readonly onOpenFolder: (folderId: number | null) => void;
  readonly onFinished: () => void;
}

const STATUS: Record<IntegrityReport['status'], string> = {
  running: 'en cours',
  complete: 'terminée',
  cancelled: 'annulée',
  interrupted: 'interrompue par un redémarrage du serveur',
  failed: 'en échec',
};

/** Paramètres → Intégrité : vérification rapide ou approfondie, suivi, fichiers abîmés. */
export function IntegritySettings({ driveId, driveBytes, onOpenFolder, onFinished }: IntegritySettingsProps) {
  const progressId = useId();
  const [report, setReport] = useState<IntegrityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeep, setConfirmDeep] = useState(false);

  const load = useCallback(async () => {
    try {
      setReport((await api.integrity(driveId)).report);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [driveId]);

  useEffect(() => {
    let cancelled = false;
    api.integrity(driveId).then(
      ({ report: value }) => {
        if (!cancelled) {
          setReport(value);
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
  }, [driveId]);

  // Interrogation toutes les 2 secondes tant qu'une vérification tourne et que le panneau est ouvert.
  const running = report?.status === 'running';
  useEffect(() => {
    if (!running) {
      return;
    }
    const timer = setInterval(() => {
      void load();
    }, 2_000);
    return () => clearInterval(timer);
  }, [running, load]);

  // Fin d'une vérification : la liste des fichiers est relue (icônes d'alerte).
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) {
      onFinished();
    }
    wasRunning.current = running;
  }, [running, onFinished]);

  const start = (deep: boolean): void => {
    setConfirmDeep(false);
    api
      .startIntegrity(driveId, deep)
      .then(({ report: value }) => setReport(value))
      .catch((cause: unknown) => setError(errorMessage(cause)));
  };

  return (
    <section aria-labelledby="settings-integrity">
      <h2 id="settings-integrity">Intégrité des fichiers</h2>
      <p>
        Vérifie que chaque morceau est toujours sur Discord, avec la bonne taille. La vérification approfondie télécharge
        aussi chaque morceau pour comparer son empreinte. Les messages en trop ne peuvent pas être détectés (un webhook ne
        liste pas ses messages).
      </p>
      {error && <p className="field-error">{error}</p>}
      {report && (
        <div className="integrity-report">
          <p>
            Dernière vérification {report.deep ? 'approfondie' : 'rapide'} du{' '}
            <time dateTime={report.startedAt}>{formatDate(report.startedAt)}</time> : {STATUS[report.status]}
            {report.status !== 'running' && ` — ${countLabel(report.problems.length, 'problème', 'problèmes')}`}.
            {report.error && ` ${report.error}`}
          </p>
          {running && (
            <>
              <progress id={progressId} max={Math.max(1, report.totalChunks)} value={report.checkedChunks} aria-label="Avancement de la vérification" />
              <p className="choice-hint">
                {formatPercent(report.checkedChunks, Math.max(1, report.totalChunks))} · {report.checkedChunks} sur{' '}
                {countLabel(report.totalChunks, 'morceau', 'morceaux')}
              </p>
            </>
          )}
          {report.problems.length > 0 && (
            <ul className="integrity-problems">
              {report.problems.map((problem) => (
                <li key={`${problem.fileId}-${problem.chunk ?? 0}-${problem.reason}`}>
                  {problem.name === null ? (
                    <span>Fichier supprimé depuis</span>
                  ) : (
                    <a
                      href={folderHref(problem.parentId)}
                      onClick={(event) => {
                        if (isPlainClick(event)) {
                          event.preventDefault();
                          onOpenFolder(problem.parentId);
                        }
                      }}
                    >
                      {problem.name}
                    </a>
                  )}
                  {problem.chunk !== null && ` (morceau ${problem.chunk})`} : {problem.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {running ? (
        <button
          type="button"
          className="button"
          onClick={() => {
            api
              .cancelIntegrity(driveId)
              .then(load)
              .catch((cause: unknown) => setError(errorMessage(cause)));
          }}
        >
          Annuler la vérification
        </button>
      ) : confirmDeep ? (
        <div className="inline-confirm" role="group" aria-label="Confirmer la vérification approfondie">
          <p>
            La vérification approfondie télécharge environ <strong>{formatBytes(driveBytes)}</strong> depuis Discord. Continuer ?
          </p>
          <div className="settings-actions">
            <button type="button" className="button" onClick={() => setConfirmDeep(false)}>
              Annuler
            </button>
            <button type="button" className="button primary" onClick={() => start(true)}>
              Lancer la vérification approfondie
            </button>
          </div>
        </div>
      ) : (
        <div className="settings-actions">
          <button type="button" className="button" onClick={() => start(false)}>
            Vérification rapide
          </button>
          <button type="button" className="button" onClick={() => setConfirmDeep(true)}>
            Vérification approfondie…
          </button>
        </div>
      )}
    </section>
  );
}
