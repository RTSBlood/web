import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { IntegrityProblem, IntegrityReport } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { holdFocus, showThenFocus } from '../lib/focus.ts';
import { countLabel, displayName, formatBytes, formatDate, formatPercent } from '../lib/format.ts';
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

interface ProblemListProps {
  readonly className: string;
  readonly problems: readonly IntegrityProblem[];
  readonly onOpenFolder: (folderId: number | null) => void;
}

/** Fichiers signalés, avec un lien vers leur dossier. */
function ProblemList({ className, problems, onOpenFolder }: ProblemListProps) {
  return (
    <ul className={className}>
      {problems.map((problem) => (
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
              <bdi>{displayName(problem.name)}</bdi>
            </a>
          )}
          {problem.chunk !== null && ` (morceau ${problem.chunk})`}
          {problem.reason !== 'unverifiable' && ` : ${problem.message}`}
        </li>
      ))}
    </ul>
  );
}

/** Paramètres → Intégrité : vérification rapide ou approfondie, suivi, fichiers abîmés. */
export function IntegritySettings({ driveId, driveBytes, onOpenFolder, onFinished }: IntegritySettingsProps) {
  const progressId = useId();
  const [report, setReport] = useState<IntegrityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeep, setConfirmDeep] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const deepButton = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const { report: value } = await api.integrity(driveId);
      // À la fin d'une vérification, le bouton « Annuler la vérification » disparaît, peut-être avec le focus.
      holdFocus(() => headingRef.current)(() => {
        setReport(value);
        setError(null);
      });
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
  // Sans empreinte à comparer, un fichier n'est ni sain ni abîmé : il est listé à part.
  const problems = report?.problems.filter((problem) => problem.reason !== 'unverifiable') ?? [];
  const unverifiable = report?.problems.filter((problem) => problem.reason === 'unverifiable') ?? [];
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

  /** Les boutons laissent place à l'avancement : le focus va au titre de la rubrique. */
  const start = (deep: boolean): void => {
    showThenFocus(() => setConfirmDeep(false), () => headingRef.current);
    api
      .startIntegrity(driveId, deep)
      .then(({ report: value }) => {
        setReport(value);
        setError(null);
      })
      .catch((cause: unknown) => setError(errorMessage(cause)));
  };

  return (
    <section aria-labelledby="settings-integrity">
      <h2 id="settings-integrity" ref={headingRef} tabIndex={-1}>
        Intégrité des fichiers
      </h2>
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
            {report.status !== 'running' && ` — ${countLabel(problems.length, 'problème', 'problèmes')}`}.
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
          {problems.length > 0 && <ProblemList className="integrity-problems" problems={problems} onOpenFolder={onOpenFolder} />}
          {unverifiable.length > 0 && (
            <details className="integrity-unverifiable">
              <summary>{countLabel(unverifiable.length, 'fichier non vérifiable', 'fichiers non vérifiables')}</summary>
              <p className="choice-hint">
                Envoyés par Disbox d’origine, sans empreinte : leur contenu ne peut pas être comparé. Pour les rendre
                vérifiables, téléchargez-les, puis renvoyez-les.
              </p>
              <ProblemList className="integrity-files" problems={unverifiable} onOpenFolder={onOpenFolder} />
            </details>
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
            <button type="button" className="button" onClick={() => showThenFocus(() => setConfirmDeep(false), () => deepButton.current)} autoFocus>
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
          <button ref={deepButton} type="button" className="button" onClick={() => setConfirmDeep(true)}>
            Vérification approfondie…
          </button>
        </div>
      )}
    </section>
  );
}
