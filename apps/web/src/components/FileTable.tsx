import { useEffect, useId, useRef } from 'react';
import { previewTypeOf, type FileEntry } from '@disbox/shared';
import { categoryOf, splitName } from '../lib/files.ts';
import { formatBytes, formatDate, formatPercent } from '../lib/format.ts';
import { folderHref, isPlainClick } from '../lib/navigation.ts';
import type { SortDirection, SortKey } from '../lib/tree.ts';
import type { Transfer } from '../transfers/store.ts';
import { Icon } from './Icon.tsx';

export interface RowActions {
  readonly open: (entry: FileEntry) => void;
  readonly download: (entry: FileEntry) => void;
  readonly rename: (entry: FileEntry) => void;
  readonly move: (entry: FileEntry) => void;
  readonly remove: (entry: FileEntry) => void;
  readonly resume: (entry: FileEntry) => void;
  /** Aperçu dans le navigateur (types pris en charge seulement). */
  readonly preview: (entry: FileEntry) => void;
}

interface FileTableProps {
  readonly caption: string;
  readonly entries: readonly FileEntry[];
  /** Emplacement de chaque élément, affiché en mode recherche. */
  readonly locationOf?: (entry: FileEntry) => string;
  readonly sort: { readonly key: SortKey; readonly direction: SortDirection };
  readonly onSort: (key: SortKey) => void;
  readonly selection: ReadonlySet<number>;
  readonly onSelect: (id: number, selected: boolean) => void;
  readonly onSelectAll: (selected: boolean) => void;
  readonly transfers: ReadonlyMap<number, Transfer>;
  /** Fichiers signalés abîmés par la dernière vérification d'intégrité. */
  readonly damaged?: ReadonlySet<number>;
  readonly actions: RowActions;
}

const UNREADABLE_HINT: Record<FileEntry['type'], string> = {
  file: 'son nom est abîmé dans la base, il peut seulement être supprimé',
  directory: 'son nom est abîmé dans la base, son contenu reste accessible',
};

function FileName({ name }: { name: string }) {
  const { base, extension } = splitName(name);
  // L'extension reste visible quand le nom est tronqué ; le nom complet reste le nom accessible.
  return (
    <span className="filename" title={name}>
      <span className="filename-base">{base}</span>
      {extension}
    </span>
  );
}

function SortHeader({ label, column, sort, onSort }: { label: string; column: SortKey; sort: FileTableProps['sort']; onSort: (key: SortKey) => void }) {
  return (
    <th scope="col" aria-sort={sort.key === column ? sort.direction : undefined}>
      <button type="button" className="sort-button" onClick={() => onSort(column)}>
        {label}
        <Icon name="sort" className="sort-icon" />
      </button>
    </th>
  );
}

function Row({ entry, locationOf, selected, onSelect, transfer, damaged, actions }: {
  entry: FileEntry;
  damaged: boolean;
  locationOf: FileTableProps['locationOf'];
  selected: boolean;
  onSelect: FileTableProps['onSelect'];
  transfer: Transfer | undefined;
  actions: RowActions;
}) {
  const busy = transfer !== undefined && (transfer.status === 'running' || transfer.status === 'queued');
  const isFolder = entry.type === 'directory';
  const quoted = `« ${entry.name} »`;
  // Illisible : l'élément se supprime, et un dossier s'ouvre encore ; rien d'autre.
  const usable = entry.status === 'complete' && !entry.unreadable;
  const previewable = !isFolder && usable && previewTypeOf(entry.name) !== null;
  return (
    <tr
      data-status={entry.status}
      aria-busy={busy || undefined}
      onDoubleClick={previewable ? () => actions.preview(entry) : undefined}
    >
      <td className="col-select">
        <input
          type="checkbox"
          checked={selected}
          aria-label={`Sélectionner ${quoted}`}
          onChange={(event) => onSelect(entry.id, event.target.checked)}
        />
      </td>
      <th scope="row" className="col-name">
        <div className="name-cell">
        {isFolder ? (
          <a
            className="entry-link"
            href={folderHref(entry.id)}
            onClick={(event) => {
              if (isPlainClick(event)) {
                event.preventDefault();
                actions.open(entry);
              }
            }}
          >
            <Icon name="folder" className="entry-icon folder" />
            <FileName name={entry.name} />
          </a>
        ) : previewable ? (
          // Entrée, clic ou double-clic sur le nom : aperçu.
          <button type="button" className="entry-link entry-button" onClick={() => actions.preview(entry)}>
            <Icon name="file" className={`entry-icon file-${categoryOf(entry.name)}`} />
            <FileName name={entry.name} />
          </button>
        ) : (
          <span className="entry-link">
            <Icon name="file" className={`entry-icon file-${categoryOf(entry.name)}`} />
            <FileName name={entry.name} />
          </span>
        )}
        {busy && transfer ? (
          <span className="badge badge-progress">
            {transfer.status === 'queued' ? 'En attente' : formatPercent(transfer.done, transfer.total)}
          </span>
        ) : entry.status === 'uploading' ? (
          <span className="badge badge-warning">Envoi interrompu</span>
        ) : entry.status === 'deleting' ? (
          <span className="badge badge-warning">Suppression interrompue</span>
        ) : entry.unreadable ? (
          <span className="badge badge-danger" title={UNREADABLE_HINT[entry.type]}>
            <Icon name="alert" />
            Illisible
            <span className="visually-hidden"> : {UNREADABLE_HINT[entry.type]}</span>
          </span>
        ) : damaged ? (
          <span className="badge badge-danger" title="Signalé par la dernière vérification d’intégrité (Paramètres)">
            <Icon name="alert" />
            Abîmé
          </span>
        ) : null}
        </div>
      </th>
      {locationOf && (
        <td className="col-location" data-label="Emplacement">
          <span className="truncate">{locationOf(entry)}</span>
        </td>
      )}
      <td className="col-size" data-label="Taille">
        {isFolder ? '—' : formatBytes(entry.size)}
      </td>
      <td className="col-date" data-label="Modifié le">
        <time dateTime={entry.updatedAt}>{formatDate(entry.updatedAt)}</time>
      </td>
      <td className="col-actions">
        <div className="row-actions">
          {previewable && (
            <button type="button" className="icon-button" aria-label={`Aperçu de ${quoted}`} title="Aperçu" onClick={() => actions.preview(entry)}>
              <Icon name="eye" />
            </button>
          )}
          {usable && (
            <button
              type="button"
              className="icon-button"
              aria-label={isFolder ? `Télécharger le dossier ${quoted}` : `Télécharger ${quoted}`}
              title={isFolder ? 'Télécharger le dossier' : 'Télécharger'}
              onClick={() => actions.download(entry)}
            >
              <Icon name="download" />
            </button>
          )}
          {entry.status === 'uploading' && !busy && (
            <button type="button" className="icon-button" aria-label={`Reprendre l’envoi de ${quoted}`} title="Reprendre l’envoi" onClick={() => actions.resume(entry)}>
              <Icon name="resume" />
            </button>
          )}
          {usable && (
            <>
              <button type="button" className="icon-button" aria-label={`Renommer ${quoted}`} title="Renommer" onClick={() => actions.rename(entry)} disabled={busy}>
                <Icon name="rename" />
              </button>
              <button type="button" className="icon-button" aria-label={`Déplacer ${quoted}`} title="Déplacer" onClick={() => actions.move(entry)} disabled={busy}>
                <Icon name="move" />
              </button>
            </>
          )}
          <button type="button" className="icon-button danger" aria-label={`Supprimer ${quoted}`} title="Supprimer" onClick={() => actions.remove(entry)} disabled={busy}>
            <Icon name="trash" />
          </button>
        </div>
      </td>
    </tr>
  );
}

export function FileTable({ caption, entries, locationOf, sort, onSort, selection, onSelect, onSelectAll, transfers, damaged, actions }: FileTableProps) {
  const captionId = useId();
  const allRef = useRef<HTMLInputElement>(null);
  const selectedCount = entries.filter((entry) => selection.has(entry.id)).length;

  useEffect(() => {
    if (allRef.current) {
      allRef.current.indeterminate = selectedCount > 0 && selectedCount < entries.length;
    }
  }, [selectedCount, entries.length]);

  return (
    <div className="table-region" role="region" aria-labelledby={captionId} tabIndex={0}>
      <table className={locationOf ? 'files with-location' : 'files'}>
        <caption id={captionId} className="visually-hidden">
          {caption}
        </caption>
        <thead>
          <tr>
            <th scope="col" className="col-select">
              <input
                ref={allRef}
                type="checkbox"
                aria-label="Tout sélectionner"
                checked={entries.length > 0 && selectedCount === entries.length}
                onChange={(event) => onSelectAll(event.target.checked)}
              />
            </th>
            <SortHeader label="Nom" column="name" sort={sort} onSort={onSort} />
            {locationOf && <th scope="col">Emplacement</th>}
            <SortHeader label="Taille" column="size" sort={sort} onSort={onSort} />
            <SortHeader label="Modifié le" column="updatedAt" sort={sort} onSort={onSort} />
            <th scope="col" className="col-actions">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <Row
              key={entry.id}
              entry={entry}
              locationOf={locationOf}
              selected={selection.has(entry.id)}
              onSelect={onSelect}
              transfer={transfers.get(entry.id)}
              damaged={damaged?.has(entry.id) ?? false}
              actions={actions}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
