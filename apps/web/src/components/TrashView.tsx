import { useCallback, useEffect, useId, useState, type RefObject } from 'react';
import type { TrashItem } from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { categoryOf } from '../lib/files.ts';
import { holdFocus } from '../lib/focus.ts';
import { countLabel, displayName, formatBytes, formatDate, quoteName } from '../lib/format.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { FileName } from './FileName.tsx';
import { Icon } from './Icon.tsx';
import { useNotify } from './Notifications.tsx';
import { Spinner } from './Spinner.tsx';

interface TrashViewProps {
  readonly driveId: string;
  readonly retentionDays: number;
  /** Titre de la vue : il reçoit le focus quand la dernière ligne disparaît. */
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  /** Appelé après une restauration ou une suppression (compteur, liste des fichiers). */
  readonly onChanged: () => void;
  /** Nombre d'éléments lus, pour le compteur affiché en haut de la page. */
  readonly onCount: (count: number) => void;
  readonly onBack: () => void;
}

type Pending = { readonly kind: 'purge'; readonly item: TrashItem } | { readonly kind: 'empty' } | null;

/** Vue Corbeille : restaurer, supprimer définitivement, vider. */
export function TrashView({ driveId, retentionDays, headingRef, onChanged, onCount, onBack }: TrashViewProps) {
  const notify = useNotify();
  const captionId = useId();
  const [items, setItems] = useState<readonly TrashItem[] | null>(null);
  /** Date de la restauration depuis laquelle rien n'est supprimé définitivement, ou `null`. */
  const [suspendedSince, setSuspendedSince] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState<ReadonlySet<number>>(new Set());

  /** Lit la corbeille ; renvoie de quoi l'afficher, pour que l'appelant choisisse quand. */
  const read = useCallback(
    async (signal?: AbortSignal): Promise<() => void> => {
      try {
        const listing = await api.trash(driveId, signal);
        return () => {
          setItems(listing.items);
          setSuspendedSince(listing.suspendedSince);
          setError(null);
          onCount(listing.items.length);
        };
      } catch (cause) {
        return () => setError(errorMessage(cause));
      }
    },
    [driveId, onCount],
  );
  const load = useCallback(async () => (await read())(), [read]);

  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then((show) => {
      if (!controller.signal.aborted) {
        show();
      }
    });
    return () => controller.abort();
  }, [read]);

  // Pendant une suppression définitive (faite par le serveur), la liste est relue régulièrement.
  const suspended = suspendedSince !== null;
  const purging = !suspended && (items?.some((item) => item.purging) ?? false);
  useEffect(() => {
    if (!purging) {
      return;
    }
    const timer = setInterval(() => {
      void load().then(onChanged);
    }, 3_000);
    return () => clearInterval(timer);
  }, [purging, load, onChanged]);

  const withBusy = async (id: number, action: () => Promise<void>): Promise<void> => {
    // La ligne et ses boutons vont disparaître : le focus passera à la ligne voisine.
    const showKeepingFocus = holdFocus(() => headingRef.current);
    setBusy((current) => new Set(current).add(id));
    try {
      await action();
    } catch (cause) {
      notify(errorMessage(cause), 'error');
    }
    const show = await read();
    showKeepingFocus(() => {
      show();
      setBusy((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    });
    onChanged();
  };

  const restore = (item: TrashItem): void => {
    void withBusy(item.id, async () => {
      const result = await api.restoreTrash(driveId, item.id);
      const where = result.movedToRoot ? ' à la racine (son dossier d’origine n’existe plus)' : '';
      const renamed = result.renamedTo ? ` sous le nom ${quoteName(result.renamedTo)}` : '';
      notify(`${quoteName(item.name)} a été restauré${where}${renamed}.`, 'success');
    });
  };

  const purge = (item: TrashItem): void => {
    void withBusy(item.id, async () => {
      await api.purgeTrash(driveId, item.id);
      notify(`Suppression définitive de ${quoteName(item.name)} en cours sur Discord.`);
    });
  };

  const empty = (): void => {
    void withBusy(0, async () => {
      await api.emptyTrash(driveId);
      notify('La corbeille est en cours de vidage : les messages Discord sont supprimés par le serveur.');
    });
  };

  const retention =
    retentionDays > 0
      ? `Les éléments sont supprimés définitivement ${countLabel(retentionDays, 'jour', 'jours')} après leur mise à la corbeille.`
      : suspended
        ? 'Aucune durée de conservation (DISBOX_TRASH_DAYS=0) : ces éléments seront supprimés dès la reprise des suppressions.'
        : 'Suppression définitive immédiate (DISBOX_TRASH_DAYS=0).';

  return (
    <>
      <div className="trash-bar">
        <button type="button" className="button ghost" onClick={onBack}>
          <Icon name="back" />
          <span>Retour aux fichiers</span>
        </button>
        <p className="trash-hint">{retention}</p>
        {items !== null && items.length > 0 && (
          <button type="button" className="button danger-outline" onClick={() => setPending({ kind: 'empty' })} disabled={busy.has(0) || suspended}>
            <Icon name="trash" />
            <span>Vider la corbeille</span>
          </button>
        )}
      </div>

      {suspendedSince !== null && (
        <p className="notice trash-notice">
          Base restaurée le <time dateTime={suspendedSince}>{formatDate(suspendedSince)}</time> : les suppressions définitives sont
          suspendues. Vérifiez vos fichiers, puis reprenez les suppressions dans <strong>Paramètres → Sauvegardes</strong>.
        </p>
      )}

      {items === null && error === null ? (
        <Spinner label="Chargement de la corbeille…" />
      ) : error !== null ? (
        <div className="panel-error" role="alert">
          <p>{error}</p>
          <button type="button" className="button" onClick={() => void load()}>
            Réessayer
          </button>
        </div>
      ) : items?.length === 0 ? (
        <div className="empty-state">
          <Icon name="trash" className="empty-icon" />
          <p>La corbeille est vide.</p>
        </div>
      ) : (
        <div className="table-region" role="region" aria-labelledby={captionId} tabIndex={0}>
          <table className="files trash">
            <caption id={captionId} className="visually-hidden">
              Éléments dans la corbeille
            </caption>
            <thead>
              <tr>
                <th scope="col">Nom</th>
                <th scope="col" className="col-location">
                  Emplacement d’origine
                </th>
                <th scope="col" className="col-size">
                  Taille
                </th>
                <th scope="col" className="col-date">
                  Supprimé le
                </th>
                <th scope="col" className="col-date">
                  Suppression définitive
                </th>
                <th scope="col" className="col-actions">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items?.map((item) => {
                const quoted = quoteName(item.name);
                const disabled = busy.has(item.id) || item.purging;
                return (
                  <tr key={item.id} aria-busy={busy.has(item.id) || undefined}>
                    <th scope="row" className="col-name">
                      {/* La cellule reste une cellule de tableau : la mise en ligne se fait dans ce bloc. */}
                      <div className="name-cell">
                        <span className="entry-link">
                          <Icon
                            name={item.type === 'directory' ? 'folder' : 'file'}
                            className={item.type === 'directory' ? 'entry-icon folder' : `entry-icon file-${categoryOf(item.name)}`}
                          />
                          <FileName name={item.name} />
                        </span>
                        {item.unreadable && (
                          <span className="badge badge-danger" title="Son nom est abîmé dans la base : il ne peut pas être restauré">
                            <Icon name="alert" />
                            Illisible
                            <span className="visually-hidden"> : ne peut pas être restauré</span>
                          </span>
                        )}
                        {item.count > 1 && <span className="badge">{countLabel(item.count - 1, 'élément', 'éléments')} dedans</span>}
                      </div>
                    </th>
                    <td className="col-location" data-label="Emplacement d’origine">
                      <span className="truncate" title={item.originalPath === null ? undefined : displayName(item.originalPath)}>
                        {item.originalPath === null ? 'Dossier supprimé (restauration à la racine)' : displayName(item.originalPath)}
                      </span>
                    </td>
                    <td className="col-size" data-label="Taille">
                      {formatBytes(item.size)}
                    </td>
                    <td className="col-date" data-label="Supprimé le">
                      <time dateTime={item.deletedAt}>{formatDate(item.deletedAt)}</time>
                    </td>
                    <td className="col-date" data-label="Suppression définitive">
                      {suspended ? (
                        'Suspendue'
                      ) : item.purging ? (
                        <span className="badge badge-progress">En cours</span>
                      ) : item.purgeAt ? (
                        <time dateTime={item.purgeAt}>{formatDate(item.purgeAt)}</time>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="col-actions">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Restaurer ${quoted}`}
                          title="Restaurer"
                          disabled={disabled || item.unreadable}
                          onClick={() => restore(item)}
                        >
                          <Icon name="restore" />
                        </button>
                        <button
                          type="button"
                          className="icon-button danger"
                          aria-label={`Supprimer définitivement ${quoted}`}
                          title="Supprimer définitivement"
                          disabled={disabled || suspended}
                          onClick={() => setPending({ kind: 'purge', item })}
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pending?.kind === 'purge' && (
        <ConfirmDialog
          title={`Supprimer définitivement ${quoteName(pending.item.name)} ?`}
          confirmLabel="Supprimer définitivement"
          danger
          onConfirm={() => purge(pending.item)}
          onClose={() => setPending(null)}
        >
          <p>
            {pending.item.count > 1
              ? `${quoteName(pending.item.name)} et ${countLabel(pending.item.count - 1, 'élément qu’il contient', 'éléments qu’il contient')} seront supprimés de Discord.`
              : `${quoteName(pending.item.name)} sera supprimé de Discord.`}{' '}
            Cette action est irréversible.
          </p>
        </ConfirmDialog>
      )}
      {pending?.kind === 'empty' && (
        <ConfirmDialog title="Vider la corbeille ?" confirmLabel="Vider la corbeille" danger onConfirm={empty} onClose={() => setPending(null)}>
          <p>
            {countLabel(items?.length ?? 0, 'élément sera supprimé', 'éléments seront supprimés')} définitivement de Discord. Cette
            action est irréversible.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
