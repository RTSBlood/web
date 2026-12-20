import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DiscordWebhookClient,
  chunkPayloadSize,
  nextAvailableName,
  parseWebhookUrl,
  type DriveSummary,
  type FileEntry,
  type RetryEvent,
  type ServerConfig,
} from '@disbox/shared';
import { api, errorMessage } from '../api.ts';
import { Breadcrumbs } from '../components/Breadcrumbs.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { FileTable, type RowActions } from '../components/FileTable.tsx';
import { Icon, Logo } from '../components/Icon.tsx';
import { MoveDialog } from '../components/MoveDialog.tsx';
import { NameDialog } from '../components/NameDialog.tsx';
import { useNotify, useTransferList, useTransfers } from '../components/Notifications.tsx';
import { SettingsDialog } from '../components/SettingsDialog.tsx';
import { Spinner } from '../components/Spinner.tsx';
import { countLabel, formatDuration } from '../lib/format.ts';
import { pushFolder, readFolderFromUrl, replaceFolder } from '../lib/navigation.ts';
import { readDownloadMode, readUploadConcurrency } from '../lib/storage.ts';
import {
  ancestorsOf,
  buildTree,
  childrenOf,
  descendantsOf,
  pathOf,
  search,
  sortEntries,
  type SortDirection,
  type SortKey,
} from '../lib/tree.ts';
import { canSaveWithPicker, downloadToHandle, pickSaveTarget, startBrowserDownload } from '../transfers/download.ts';
import { fromDataTransfer, fromFileList, planUploads, type PickedFile } from '../transfers/plan.ts';
import { removeEntries } from '../transfers/remove.ts';
import { UploadSlots } from '../transfers/slots.ts';
import { TierSession } from '../transfers/tiers.ts';
import { uploadFile, type UploadDeps } from '../transfers/upload.ts';

type DialogState =
  | { readonly kind: 'new-folder' }
  | { readonly kind: 'rename'; readonly entry: FileEntry }
  | { readonly kind: 'move'; readonly entries: readonly FileEntry[] }
  | { readonly kind: 'delete'; readonly entries: readonly FileEntry[] }
  | { readonly kind: 'settings' }
  | { readonly kind: 'remove-drive' }
  | { readonly kind: 'logout' }
  | null;

interface DrivePageProps {
  readonly drive: DriveSummary;
  readonly drives: readonly DriveSummary[];
  readonly config: ServerConfig;
  readonly onSelectDrive: (driveId: string) => void;
  readonly onDriveChanged: (drive: DriveSummary) => void;
  readonly onAddDrive: () => void;
  readonly onRemoveDrive: (driveId: string) => Promise<void>;
  readonly onLogout: () => void;
}

const SORT_LABELS: Record<SortKey, string> = { name: 'nom', size: 'taille', updatedAt: 'date de modification' };

function retryMessage(event: RetryEvent): string {
  const wait = formatDuration(event.waitMs / 1000);
  return event.reason === 'rate-limit'
    ? `Limite de débit Discord : reprise dans ${wait}.`
    : `Connexion à Discord perturbée : nouvelle tentative dans ${wait}.`;
}

function deleteDescription(entries: readonly FileEntry[], contentCount: number): string {
  const first = entries[0];
  if (entries.length === 1 && first) {
    if (first.type === 'directory') {
      return contentCount > 0
        ? `Le dossier « ${first.name} » et ${countLabel(contentCount, 'élément qu’il contient', 'éléments qu’il contient')} seront supprimés de Discord.`
        : `Le dossier vide « ${first.name} » sera supprimé.`;
    }
    return `« ${first.name} » sera supprimé de Discord.`;
  }
  const extra = contentCount > 0 ? `, ainsi que ${countLabel(contentCount, 'élément contenu', 'éléments contenus')} dans les dossiers,` : '';
  return `${countLabel(entries.length, 'élément', 'éléments')}${extra} seront supprimés de Discord.`;
}

export function DrivePage({ drive, drives, config, onSelectDrive, onDriveChanged, onAddDrive, onRemoveDrive, onLogout }: DrivePageProps) {
  const store = useTransfers();
  const transfers = useTransferList(store);
  const notify = useNotify();

  const [files, setFiles] = useState<readonly FileEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [folderId, setFolderId] = useState<number | null>(readFolderFromUrl);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection }>({ key: 'name', direction: 'ascending' });
  const [selection, setSelection] = useState<ReadonlySet<number>>(new Set());
  const [dialog, setDialog] = useState<DialogState>(null);
  const [dragging, setDragging] = useState(false);
  const [sortStatus, setSortStatus] = useState('');

  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusHeadingNext = useRef(false);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const resumeInput = useRef<HTMLInputElement>(null);
  const resumeTarget = useRef<FileEntry | null>(null);
  const clientRef = useRef<Promise<DiscordWebhookClient> | null>(null);
  // Une session de paliers et des créneaux d'envoi par disque (la page est remontée à chaque disque).
  const [tiers] = useState(
    () =>
      new TierSession({
        learned: { chunkSize: drive.chunkSize, probedAt: drive.chunkProbedAt },
        ceilingMib: config.chunkCeilingMib,
        reprobeDays: config.chunkReprobeDays,
      }),
  );
  useEffect(() => {
    tiers.setRemember(async (learned) => {
      onDriveChanged(await api.updateDrive(drive.id, { chunkSize: learned.chunkSize, chunkProbed: learned.probedAt !== null }));
    });
  }, [tiers, drive.id, onDriveChanged]);
  const [slots] = useState(() => new UploadSlots(readUploadConcurrency));

  useEffect(() => {
    clientRef.current = null;
  }, [drive.id]);

  /** Client Discord du disque, créé à la demande : l'URL du webhook ne reste qu'en mémoire. */
  const getClient = useCallback((): Promise<DiscordWebhookClient> => {
    if (!clientRef.current) {
      const pending = api.webhookUrl(drive.id).then((url) => {
        const webhook = parseWebhookUrl(url);
        if (!webhook) {
          throw new Error('Le webhook enregistré pour ce disque est invalide.');
        }
        return new DiscordWebhookClient(webhook, { onRetry: (event) => store.noteRunning(retryMessage(event)) });
      });
      pending.catch(() => {
        clientRef.current = null;
      });
      clientRef.current = pending;
    }
    return clientRef.current;
  }, [drive.id, store]);

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setFiles(await api.files(drive.id, signal));
        setLoadError(null);
      } catch (error) {
        if (!signal?.aborted) {
          setLoadError(errorMessage(error));
        }
      }
    },
    [drive.id],
  );

  // La page est remontée à chaque changement de disque (clé) : pas d'état à réinitialiser ici.
  useEffect(() => {
    const controller = new AbortController();
    api.files(drive.id, controller.signal).then(
      (list) => {
        setFiles(list);
        setLoadError(null);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(errorMessage(error));
        }
      },
    );
    return () => controller.abort();
  }, [drive.id]);

  useEffect(
    () =>
      store.onSettled((transfer) => {
        if (transfer.kind !== 'download') {
          void reload();
        }
      }),
    [store, reload],
  );

  useEffect(() => {
    const onPopState = (): void => {
      focusHeadingNext.current = true;
      setFolderId(readFolderFromUrl());
      setSelection(new Set());
      setQuery('');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const tree = useMemo(() => buildTree(files ?? []), [files]);
  // Un dossier inconnu (supprimé, lien périmé) ramène à la racine.
  const requested = folderId === null ? undefined : tree.byId.get(folderId);
  const currentFolderId = folderId !== null && files !== null && requested?.type !== 'directory' ? null : folderId;
  const folder = currentFolderId === null ? null : (tree.byId.get(currentFolderId) ?? null);

  useEffect(() => {
    if (folderId !== null && currentFolderId === null) {
      replaceFolder(null);
    }
  }, [folderId, currentFolderId]);

  useEffect(() => {
    if (focusHeadingNext.current) {
      focusHeadingNext.current = false;
      headingRef.current?.focus();
    }
  }, [folderId]);

  const navigate = useCallback((id: number | null) => {
    pushFolder(id);
    focusHeadingNext.current = true;
    setFolderId(id);
    setQuery('');
    setSelection(new Set());
  }, []);

  const searching = query.trim() !== '';
  const visible = useMemo(
    () => sortEntries(searching ? search(tree, query) : childrenOf(tree, currentFolderId), sort.key, sort.direction),
    [tree, currentFolderId, query, searching, sort],
  );
  const transferByFile = useMemo(
    () =>
      new Map(
        transfers
          .filter((transfer) => transfer.fileId !== null && (transfer.status === 'running' || transfer.status === 'queued'))
          .map((transfer) => [transfer.fileId ?? 0, transfer]),
      ),
    [transfers],
  );
  const selectedEntries = useMemo(
    () => [...selection].map((id) => tree.byId.get(id)).filter((entry): entry is FileEntry => entry !== undefined),
    [selection, tree],
  );

  const uploadDeps = useMemo<UploadDeps>(
    () => ({ api, driveId: drive.id, client: getClient, tiers, slots }),
    [drive.id, getClient, tiers, slots],
  );

  const startUploads = useCallback(
    async (picked: readonly PickedFile[]) => {
      if (picked.length === 0) {
        return;
      }
      try {
        const plans = await planUploads(api, drive.id, tree, currentFolderId, picked);
        await reload();
        for (const plan of plans) {
          // Un fichier qui tient en un morceau peut partir à côté d'autres petits fichiers.
          const parallel = plan.file.size <= chunkPayloadSize(tiers.safeTier);
          store.enqueue(
            'upload',
            `« ${plan.name} »`,
            async (context) => {
              await uploadFile(uploadDeps, plan.file, plan, context);
              return `« ${plan.name} » a été envoyé.`;
            },
            null,
            { parallel },
          );
        }
      } catch (error) {
        notify(errorMessage(error), 'error');
        await reload();
      }
    },
    [drive.id, tree, currentFolderId, reload, store, uploadDeps, notify, tiers],
  );

  const actions = useMemo<RowActions>(
    () => ({
      open: (entry) => navigate(entry.id),
      download: (entry) => {
        if (readDownloadMode() === 'auto' && canSaveWithPicker()) {
          // Le sélecteur doit s'ouvrir pendant le clic : aucune attente avant cet appel.
          pickSaveTarget(entry.name)
            .then((handle) => {
              if (!handle) {
                return;
              }
              store.enqueue(
                'download',
                `« ${entry.name} »`,
                async (context) => {
                  const route = await downloadToHandle({ api, driveId: drive.id, client: getClient }, entry, handle, context);
                  return route === 'direct'
                    ? `« ${entry.name} » téléchargé directement depuis Discord.`
                    : `« ${entry.name} » téléchargé via votre serveur.`;
                },
                entry.id,
              );
            })
            .catch((error: unknown) => notify(errorMessage(error), 'error'));
          return;
        }
        startBrowserDownload(api.downloadUrl(drive.id, entry.id));
        notify(`Téléchargement de « ${entry.name} » lancé dans le navigateur.`);
      },
      rename: (entry) => setDialog({ kind: 'rename', entry }),
      move: (entry) => setDialog({ kind: 'move', entries: [entry] }),
      remove: (entry) => setDialog({ kind: 'delete', entries: [entry] }),
      resume: (entry) => {
        resumeTarget.current = entry;
        resumeInput.current?.click();
      },
    }),
    [navigate, store, drive.id, getClient, notify],
  );

  const onSort = (key: SortKey): void => {
    const direction: SortDirection = sort.key === key && sort.direction === 'ascending' ? 'descending' : 'ascending';
    setSort({ key, direction });
    setSortStatus(
      `Trié par ${SORT_LABELS[key]}, ordre ${direction === 'ascending' ? 'croissant' : 'décroissant'}, ${countLabel(visible.length, 'élément', 'éléments')}.`,
    );
  };

  const confirmDelete = (entries: readonly FileEntry[]): void => {
    const first = entries[0];
    const label = entries.length === 1 && first ? `« ${first.name} »` : countLabel(entries.length, 'élément', 'éléments');
    store.enqueue('delete', label, async (context) => {
      const count = await removeEntries({ api, driveId: drive.id, client: getClient }, tree, entries, context);
      return entries.length === 1 && first && count === 1
        ? `« ${first.name} » a été supprimé.`
        : `${countLabel(count, 'élément supprimé', 'éléments supprimés')}.`;
    });
    setSelection(new Set());
  };

  const siblingNames = (parentId: number | null, except?: number): Set<string> =>
    new Set(childrenOf(tree, parentId).filter((entry) => entry.id !== except).map((entry) => entry.name));

  const title = searching ? `Résultats pour « ${query.trim()} »` : (folder?.name ?? 'Mes fichiers');
  const deleteTargets = dialog?.kind === 'delete' ? dialog.entries : [];
  const deleteContentCount = deleteTargets.reduce(
    (total, entry) => total + (entry.type === 'directory' ? descendantsOf(tree, entry.id).length : 0),
    0,
  );

  return (
    <>
      <title>{`${title} – Disbox`}</title>
      <header className="app-header">
        <a className="brand" href="/" onClick={(event) => {
          event.preventDefault();
          navigate(null);
        }}>
          <Logo />
          <span>Disbox</span>
        </a>
        {drives.length > 1 && (
          <label className="drive-picker">
            <span className="visually-hidden">Disque</span>
            <select value={drive.id} onChange={(event) => onSelectDrive(event.target.value)}>
              {drives.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="header-actions">
          <button type="button" className="button ghost" onClick={() => setDialog({ kind: 'settings' })}>
            <Icon name="settings" />
            <span>Paramètres</span>
          </button>
          <button
            type="button"
            className="button ghost"
            onClick={() => (store.hasActiveWork() ? setDialog({ kind: 'logout' }) : onLogout())}
          >
            <Icon name="logout" />
            <span>Se déconnecter</span>
          </button>
        </div>
      </header>

      <main
        id="contenu"
        className={dragging ? 'drive dragging' : 'drive'}
        tabIndex={-1}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            setDragging(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          fromDataTransfer(event.dataTransfer.items)
            .then(startUploads)
            .catch((error: unknown) => notify(errorMessage(error), 'error'));
        }}
      >
        <div className="drive-head">
          {!searching && (
            <Breadcrumbs
              trail={currentFolderId === null ? [] : ancestorsOf(tree, currentFolderId)}
              current={folder}
              onNavigate={navigate}
            />
          )}
          <h1 ref={headingRef} tabIndex={-1} className="folder-title">
            {title}
          </h1>
          <div className="drive-tools">
            <search className="search">
              <label htmlFor="recherche" className="visually-hidden">
                Rechercher dans le disque
              </label>
              <Icon name="search" className="search-icon" />
              <input
                id="recherche"
                type="search"
                name="q"
                placeholder="Rechercher (ex. : facture ext:pdf)"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </search>
            <div className="toolbar">
              <button type="button" className="button primary" onClick={() => filesInput.current?.click()}>
                <Icon name="upload" />
                <span>Envoyer des fichiers</span>
              </button>
              <button type="button" className="button" onClick={() => folderInput.current?.click()}>
                <Icon name="folder-upload" />
                <span>Envoyer un dossier</span>
              </button>
              <button type="button" className="button" onClick={() => setDialog({ kind: 'new-folder' })}>
                <Icon name="folder-plus" />
                <span>Nouveau dossier</span>
              </button>
            </div>
          </div>
          {selectedEntries.length > 0 && (
            <div className="selection-bar">
              <span>{countLabel(selectedEntries.length, 'élément sélectionné', 'éléments sélectionnés')}</span>
              <button type="button" className="button small" onClick={() => setDialog({ kind: 'move', entries: selectedEntries })}>
                <Icon name="move" />
                <span>Déplacer</span>
              </button>
              <button type="button" className="button small danger-outline" onClick={() => setDialog({ kind: 'delete', entries: selectedEntries })}>
                <Icon name="trash" />
                <span>Supprimer</span>
              </button>
              <button type="button" className="button small ghost" onClick={() => setSelection(new Set())}>
                Tout désélectionner
              </button>
            </div>
          )}
        </div>

        {files === null && loadError === null ? (
          <Spinner label="Chargement des fichiers…" />
        ) : loadError !== null ? (
          <div className="panel-error" role="alert">
            <p>{loadError}</p>
            <button type="button" className="button" onClick={() => void reload()}>
              Réessayer
            </button>
          </div>
        ) : visible.length === 0 ? (
          <div className="empty-state">
            <Icon name={searching ? 'search' : 'folder'} className="empty-icon" />
            <p>
              {searching
                ? `Aucun résultat pour « ${query.trim()} ».`
                : 'Ce dossier est vide. Déposez des fichiers ici ou utilisez « Envoyer des fichiers ».'}
            </p>
          </div>
        ) : (
          <FileTable
            caption={searching ? `Résultats de recherche pour « ${query.trim()} »` : `Contenu de « ${title} »`}
            entries={visible}
            {...(searching ? { locationOf: (entry: FileEntry) => pathOf(tree, entry.id).split('/').slice(0, -1).join('/') || '/' } : {})}
            sort={sort}
            onSort={onSort}
            selection={selection}
            onSelect={(id, selected) =>
              setSelection((current) => {
                const next = new Set(current);
                if (selected) {
                  next.add(id);
                } else {
                  next.delete(id);
                }
                return next;
              })
            }
            onSelectAll={(selected) => setSelection(selected ? new Set(visible.map((entry) => entry.id)) : new Set())}
            transfers={transferByFile}
            actions={actions}
          />
        )}
        <p role="status" className="visually-hidden">
          {sortStatus}
        </p>
        {dragging && (
          <div className="drop-overlay" aria-hidden="true">
            <Icon name="upload" />
            <p>Déposez vos fichiers pour les envoyer dans « {folder?.name ?? 'Mes fichiers'} »</p>
          </div>
        )}
      </main>

      <input
        ref={filesInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const picked = fromFileList(event.target.files ?? []);
          event.target.value = '';
          void startUploads(picked);
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        {...{ webkitdirectory: '' }}
        onChange={(event) => {
          const picked = fromFileList(event.target.files ?? []);
          event.target.value = '';
          void startUploads(picked);
        }}
      />
      <input
        ref={resumeInput}
        type="file"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          const entry = resumeTarget.current;
          event.target.value = '';
          resumeTarget.current = null;
          if (!file || !entry) {
            return;
          }
          api
            .file(drive.id, entry.id)
            .then((detail) => {
              store.enqueue(
                'upload',
                `« ${entry.name} »`,
                async (context) => {
                  await uploadFile(uploadDeps, file, { resume: detail }, context);
                  return `« ${entry.name} » a été envoyé.`;
                },
                entry.id,
              );
            })
            .catch((error: unknown) => notify(errorMessage(error), 'error'));
        }}
      />

      {dialog?.kind === 'new-folder' && (
        <NameDialog
          title="Nouveau dossier"
          label="Nom du dossier"
          submitLabel="Créer"
          initialName={nextAvailableName('Nouveau dossier', siblingNames(currentFolderId))}
          siblings={siblingNames(currentFolderId)}
          onSubmit={async (name) => {
            await api.createFile(drive.id, { parentId: currentFolderId, name, type: 'directory' });
            await reload();
            notify(`Dossier « ${name} » créé.`, 'success');
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <NameDialog
          title={`Renommer « ${dialog.entry.name} »`}
          label="Nouveau nom"
          submitLabel="Renommer"
          initialName={dialog.entry.name}
          siblings={siblingNames(dialog.entry.parentId, dialog.entry.id)}
          selectBaseName={dialog.entry.type === 'file'}
          onSubmit={async (name) => {
            await api.updateFile(drive.id, dialog.entry.id, { name });
            await reload();
            notify(`« ${dialog.entry.name} » renommé en « ${name} ».`, 'success');
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'move' && (
        <MoveDialog
          tree={tree}
          moving={dialog.entries}
          onSubmit={async (targetId) => {
            try {
              for (const entry of dialog.entries) {
                if (entry.parentId !== targetId) {
                  await api.updateFile(drive.id, entry.id, { parentId: targetId });
                }
              }
            } finally {
              await reload();
            }
            setSelection(new Set());
            notify(`${countLabel(dialog.entries.length, 'élément déplacé', 'éléments déplacés')}.`, 'success');
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={dialog.entries.length === 1 && dialog.entries[0] ? `Supprimer « ${dialog.entries[0].name} » ?` : 'Supprimer la sélection ?'}
          confirmLabel="Supprimer définitivement"
          danger
          onConfirm={() => confirmDelete(dialog.entries)}
          onClose={() => setDialog(null)}
        >
          <p>{deleteDescription(dialog.entries, deleteContentCount)}</p>
          <p>Cette action est irréversible.</p>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'settings' && (
        <SettingsDialog
          drive={drive}
          config={config}
          version={config.version}
          onRenameDrive={async (name) => onDriveChanged(await api.updateDrive(drive.id, { name }))}
          onRedetectChunkSize={async () => {
            onDriveChanged(await api.updateDrive(drive.id, { chunkSize: null }));
            tiers.reset({ chunkSize: null, probedAt: null });
          }}
          onEncryptContentChange={async (encryptContent) => onDriveChanged(await api.updateDrive(drive.id, { encryptContent }))}
          onAddDrive={onAddDrive}
          onRemoveDrive={() => setDialog({ kind: 'remove-drive' })}
          onClose={() => setDialog((current) => (current?.kind === 'settings' ? null : current))}
        />
      )}
      {dialog?.kind === 'remove-drive' && (
        <ConfirmDialog
          title={`Retirer « ${drive.name} » ?`}
          confirmLabel="Retirer le disque"
          danger
          onConfirm={() => {
            onRemoveDrive(drive.id).catch((error: unknown) => notify(errorMessage(error), 'error'));
          }}
          onClose={() => setDialog(null)}
        >
          <p>Le disque disparaît de Disbox, mais rien n’est supprimé sur Discord.</p>
          <p>Ses métadonnées sont conservées : ajoutez à nouveau le même webhook pour le retrouver.</p>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'logout' && (
        <ConfirmDialog
          title="Se déconnecter ?"
          confirmLabel="Se déconnecter"
          onConfirm={onLogout}
          onClose={() => setDialog(null)}
        >
          <p>Des transferts sont en cours : ils seront interrompus. Les envois pourront être repris plus tard.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
