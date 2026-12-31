import { useEffect, useState, type KeyboardEvent } from 'react';
import { MIB, TEXT_PREVIEW_BYTES, previewTypeOf, type FileEntry } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { displayName, formatBytes } from '../lib/format.ts';
import { Icon } from './Icon.tsx';
import { Modal } from './Modal.tsx';
import { Spinner } from './Spinner.tsx';

/** Au-delà, une image n'est chargée qu'après confirmation. */
const LARGE_IMAGE = 50 * MIB;

interface PreviewDialogProps {
  readonly driveId: string;
  /** Fichiers prévisualisables du dossier, dans l'ordre affiché. */
  readonly entries: readonly FileEntry[];
  readonly startId: number;
  readonly onDownload: (entry: FileEntry) => void;
  readonly onClose: () => void;
}

/** Premier Mio d'un fichier texte, affiché tel quel (jamais interprété comme du HTML). */
function TextPreview({ url, size }: { url: string; size: number }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { headers: { range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` }, credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Aperçu impossible (${response.status}).`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, TEXT_PREVIEW_BYTES);
        setText(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(cause));
        }
      });
    return () => controller.abort();
  }, [url]);
  if (error) {
    return <p className="field-error">{error}</p>;
  }
  if (text === null) {
    return <Spinner label="Chargement de l’aperçu…" />;
  }
  return (
    <>
      {size > TEXT_PREVIEW_BYTES && <p className="preview-note">Aperçu tronqué : seul le premier Mio est affiché.</p>}
      <pre className="preview-text" tabIndex={0}>
        {text}
      </pre>
    </>
  );
}

function PreviewBody({ entry, url }: { entry: FileEntry; url: string }) {
  const type = previewTypeOf(entry.name);
  const [confirmed, setConfirmed] = useState(false);
  if (!type) {
    return <p>Pas d’aperçu pour ce type de fichier.</p>;
  }
  switch (type.kind) {
    case 'image':
    case 'svg':
      if (entry.size > LARGE_IMAGE && !confirmed) {
        return (
          <div className="preview-confirm">
            <p>Cette image pèse {formatBytes(entry.size)} : la charger pour l’afficher ?</p>
            <button type="button" className="button primary" onClick={() => setConfirmed(true)}>
              Afficher l’image
            </button>
          </div>
        );
      }
      // Un SVG n'est affiché que par <img> : ses scripts ne s'exécutent jamais.
      return <img className="preview-image" src={url} alt={displayName(entry.name)} decoding="async" />;
    case 'video':
      return <video className="preview-media" src={url} controls preload="metadata" />;
    case 'audio':
      return <audio className="preview-audio" src={url} controls preload="metadata" />;
    case 'pdf':
      return (
        <>
          <iframe className="preview-pdf" src={url} title={displayName(entry.name)} />
          <p className="preview-note">
            <a href={url} target="_blank" rel="noopener">
              Ouvrir le PDF dans un nouvel onglet
            </a>
          </p>
        </>
      );
    case 'text':
      return <TextPreview url={url} size={entry.size} />;
  }
}

/** Visionneuse : `<dialog>` natif, précédent / suivant au clavier, Échap ou clic extérieur pour fermer. */
export function PreviewDialog({ driveId, entries, startId, onDownload, onClose }: PreviewDialogProps) {
  const [index, setIndex] = useState(() => Math.max(0, entries.findIndex((entry) => entry.id === startId)));
  const entry = entries[index];
  if (!entry) {
    return null;
  }
  const url = api.previewUrl(driveId, entry.id);
  const go = (step: number): void => {
    if (entries.length > 1) {
      setIndex((current) => (current + step + entries.length) % entries.length);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Les flèches restent aux lecteurs vidéo et audio et aux zones de texte.
    if (event.target instanceof HTMLMediaElement || event.target instanceof HTMLPreElement) {
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(-1);
    }
  };

  return (
    <Modal title={displayName(entry.name)} onClose={onClose} lightDismiss className="preview">
      {(close) => (
        <div className="preview-body" onKeyDown={onKeyDown}>
          <div className="preview-stage" key={entry.id}>
            <PreviewBody entry={entry} url={url} />
          </div>
          <div className="preview-bar">
            {entries.length > 1 && (
              <>
                <button type="button" className="icon-button" aria-label="Fichier précédent" title="Précédent (←)" onClick={() => go(-1)}>
                  <Icon name="back" />
                </button>
                <span className="preview-position" aria-live="polite">
                  {index + 1} sur {entries.length}
                </span>
                <button
                  type="button"
                  className="icon-button flip"
                  aria-label="Fichier suivant"
                  title="Suivant (→)"
                  onClick={() => go(1)}
                >
                  <Icon name="back" />
                </button>
              </>
            )}
            <span className="preview-size">{formatBytes(entry.size)}</span>
            <button type="button" className="button" onClick={() => onDownload(entry)}>
              <Icon name="download" />
              <span>Télécharger</span>
            </button>
            <button type="button" className="button primary" onClick={close} autoFocus>
              Fermer
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
