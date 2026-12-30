import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  DiscordWebhookClient,
  chunkPayloadSize,
  localFileName,
  previewTypeOf,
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
import { FolderExistsDialog } from '../components/FolderExistsDialog.tsx';
import { PickDestinationDialog } from '../components/PickDestinationDialog.tsx';
import { PreviewDialog } from '../components/PreviewDialog.tsx';
import { Icon, Logo } from '../components/Icon.tsx';
import { MoveDialog } from '../components/MoveDialog.tsx';
import { NameDialog } from '../components/NameDialog.tsx';
import { useNotify, useTransferList, useTransfers } from '../components/Notifications.tsx';
import { SettingsDialog } from '../components/SettingsDialog.tsx';
import { TrashView } from '../components/TrashView.tsx';
import { Spinner } from '../components/Spinner.tsx';
import { holdFocus, recoverFocus } from '../lib/focus.ts';
import { countLabel, displayName, formatDuration, listNames, quoteName } from '../lib/format.ts';
import { pushFolder, pushTrash, readFolderFromUrl, readTrashFromUrl, replaceFolder } from '../lib/navigation.ts';
import { readDownloadMode, readFolderDownloadMode, readFolderPicked, readUploadConcurrency, writeFolderPicked } from '../lib/storage.ts';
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
import {
  canRecreateFolders,
  downloadFolder,
  ensureWritable,
  existingDirectory,
  folderSummary,
  localNames,
  pickDirectory,
  planFolderDownload,
} from '../transfers/folder-download.ts';
import { fromDataTransfer, fromFileList, planUploads, type PickedFile } from '../transfers/plan.ts';
import { trashEntries } from '../transfers/remove.ts';
import { UploadSlots } from '../transfers/slots.ts';
import { TierSession } from '../transfers/tiers.ts';
import { uploadFile, type UploadDeps } from '../transfers/upload.ts';

type DialogState =
  | { readonly kind: 'new-folder' }
  | { readonly kind: 'rename'; readonly entry: FileEntry }
  | { readonly kind: 'move'; readonly entries: readonly FileEntry[]; readonly unreadable: number }
  | { readonly kind: 'delete'; readonly entries: readonly FileEntry[] }
  | { readonly kind: 'settings' }
  | { readonly kind: 'remove-drive' }
  | { readonly kind: 'logout' }
  | { readonly kind: 'preview'; readonly id: number }
  | { readonly kind: 'pick-destination'; readonly name: string; readonly entries: readonly FileEntry[] }
  | {
      readonly kind: 'folder-exists';
      readonly parent: FileSystemDirectoryHandle;
      readonly name: string;
      readonly alternative: string;
      readonly entries: readonly FileEntry[];
    }
  | null;

interface DrivePageProps {
  readonly drive: DriveSummary;
  readonly drives: readonly DriveSummary[];
  readonly config: ServerConfig;
  readonly onSelectDrive: (driveId: string) => void;
  readonly onDriveChanged: (drive: DriveSummary) => void;
  readonly onRefreshConfig: () => void;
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
        ? `Le dossier ${quoteName(first.name)} et ${countLabel(contentCount, 'élément qu’il contient', 'éléments qu’il contient')} seront supprimés de Discord.`
        : `Le dossier vide ${quoteName(first.name)} sera supprimé.`;
    }
    return `${quoteName(first.name)} sera supprimé de Discord.`;
  }
  const extra = contentCount > 0 ? `, ainsi que ${countLabel(contentCount, 'élément contenu', 'éléments contenus')} dans les dossiers,` : '';
  return `${countLabel(entries.length, 'élément', 'éléments')}${extra} seront supprimés de Discord.`;
}

export function DrivePage({
  drive,
  drives,
  config,
  onSelectDrive,
  onDriveChanged,
  onRefreshConfig,
  onAddDrive,
  onRemoveDrive,
  onLogout,
}: DrivePageProps) {
  const store = useTransfers();
  const transfers = useTransferList(store);
  const notify = useNotify();

  const [files, setFiles] = useState<readonly FileEntry[] | null>(null);
  const [trashCount, setTrashCount] = useState(0);
  const [damaged, setDamaged] = useState<ReadonlySet<number>>(new Set());
  const [purgeSuspended, setPurgeSuspended] = useState(false);
  const [inTrash, setInTrash] = useState(readTrashFromUrl);
  /** Change quand la corbeille affichée doit être relue en entier. */
  const [trashEpoch, setTrashEpoch] = useState(0);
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

  /** Lit la liste des fichiers ; renvoie de quoi l'afficher. */
  const read = useCallback(
    async (signal?: AbortSignal): Promise<() => void> => {
      try {
        const listing = await api.files(drive.id, signal);
        return () => {
          setFiles(listing.files);
          setTrashCount(listing.trashCount);
          setDamaged(new Set(listing.damaged));
          setPurgeSuspended(listing.purgeSuspended);
          setLoadError(null);
        };
      } catch (error) {
        return () => setLoadError(errorMessage(error));
      }
    },
    [drive.id],
  );
  const reload = useCallback(async () => {
    const show = await read();
    // La ligne qui a le focus peut disparaître (suppression, déplacement) : il passe alors à sa voisine.
    holdFocus(() => headingRef.current)(show);
  }, [read]);
  const refresh = useCallback(() => void reload(), [reload]);

  // La page est remontée à chaque changement de disque (clé) : pas d'état à réinitialiser ici.
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then((show) => {
      if (!controller.signal.aborted) {
        show();
      }
    });
    return () => controller.abort();
  }, [read]);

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
      setInTrash(readTrashFromUrl());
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
  }, [folderId, inTrash]);

  const navigate = useCallback((id: number | null) => {
    pushFolder(id);
    focusHeadingNext.current = true;
    setInTrash(false);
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
            quoteName(plan.name),
            async (context) => {
              await uploadFile(uploadDeps, plan.file, plan, context);
              return `${quoteName(plan.name)} a été envoyé.`;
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

  /** Télécharge un dossier recréé sur le disque local (Chrome, Edge) dans `parent`/`name`. */
  const startFolderDownload = useCallback(
    (parent: FileSystemDirectoryHandle, name: string, entries: readonly FileEntry[], verify: boolean) => {
      store.enqueue('download', quoteName(name), async (context) => {
        const target = await parent.getDirectoryHandle(name, { create: true });
        const plan = planFolderDownload(tree, entries);
        const result = await downloadFolder({ api, driveId: drive.id, client: getClient }, target, plan, { verify }, context);
        const summary = folderSummary(result);
        if (result.failed.length > 0) {
          throw new Error(summary);
        }
        return summary;
      });
    },
    [store, tree, drive.id, getClient],
  );

  /** Archive ZIP écrite en flux par le serveur, enregistrée par le navigateur. */
  const downloadZip = useCallback(
    (entries: readonly FileEntry[]) => {
      api
        .createArchive(
          drive.id,
          entries.map((entry) => entry.id),
        )
        .then(({ url, name: archive, omitted }) => {
          startBrowserDownload(url);
          notify(`Archive ${quoteName(archive)} : le navigateur l’enregistre au fur et à mesure.`);
          if (omitted.length > 0) {
            notify(
              `${countLabel(omitted.length, 'fichier illisible n’est pas', 'fichiers illisibles ne sont pas')} dans l’archive : ${listNames(omitted)}.`,
              'error',
            );
          }
        })
        .catch((error: unknown) => notify(errorMessage(error), 'error'));
    },
    [drive.id, notify],
  );

  /** Ouvre le sélecteur de dossier puis recrée l'arborescence. À appeler pendant un clic. */
  const pickAndDownload = useCallback(
    (name: string, entries: readonly FileEntry[]) => {
      pickDirectory()
        .then(async (parent) => {
          if (!parent) {
            return;
          }
          if (!(await ensureWritable(parent))) {
            notify('Disbox n’a pas le droit d’écrire dans ce dossier.', 'error');
            return;
          }
          writeFolderPicked();
          if (await existingDirectory(parent, name)) {
            const taken = await localNames(parent);
            let index = 2;
            while (taken.has(`${name} (${index})`.toLowerCase())) {
              index += 1;
            }
            setDialog({ kind: 'folder-exists', parent, name, alternative: `${name} (${index})`, entries });
            return;
          }
          startFolderDownload(parent, name, entries, false);
        })
        .catch((error: unknown) => notify(errorMessage(error), 'error'));
    },
    [notify, startFolderDownload],
  );

  /**
   * Dossiers et sélections : arborescence recréée si le navigateur le permet (et si le réglage
   * le demande), sinon archive ZIP écrite en flux par le serveur. Avant le tout premier choix de
   * dossier, une explication : Chrome refuse « Téléchargements » ou le Bureau eux-mêmes.
   */
  const downloadMany = useCallback(
    (entries: readonly FileEntry[], baseName?: string) => {
      const [first] = entries;
      if (!first) {
        return;
      }
      const name = baseName ?? (entries.length === 1 ? localFileName(first.name) : `Disbox-${new Date().toISOString().slice(0, 10)}`);
      if (readFolderDownloadMode() !== 'zip' && canRecreateFolders()) {
        if (!readFolderPicked()) {
          setDialog({ kind: 'pick-destination', name, entries });
          return;
        }
        // Le sélecteur doit s'ouvrir pendant le clic : aucune attente avant cet appel.
        pickAndDownload(name, entries);
        return;
      }
      downloadZip(entries);
    },
    [downloadZip, pickAndDownload],
  );

  /** Sans durée de conservation, supprimer est définitif, sauf tant qu'une restauration suspend les suppressions. */
  const deletesForGood = config.trashDays === 0 && !purgeSuspended;

  const actions = useMemo<RowActions>(
    () => ({
      open: (entry) => navigate(entry.id),
      download: (entry) => {
        if (entry.type === 'directory') {
          downloadMany([entry]);
          return;
        }
        if (readDownloadMode() === 'auto' && canSaveWithPicker()) {
          // Le sélecteur doit s'ouvrir pendant le clic : aucune attente avant cet appel.
          pickSaveTarget(entry.name)
            .then((handle) => {
              if (!handle) {
                return;
              }
              store.enqueue(
                'download',
                quoteName(entry.name),
                async (context) => {
                  const route = await downloadToHandle({ api, driveId: drive.id, client: getClient }, entry, handle, context);
                  return route === 'direct'
                    ? `${quoteName(entry.name)} téléchargé directement depuis Discord.`
                    : `${quoteName(entry.name)} téléchargé via votre serveur.`;
                },
                entry.id,
              );
            })
            .catch((error: unknown) => notify(errorMessage(error), 'error'));
          return;
        }
        startBrowserDownload(api.downloadUrl(drive.id, entry.id));
        notify(`Téléchargement de ${quoteName(entry.name)} lancé dans le navigateur.`);
      },
      rename: (entry) => setDialog({ kind: 'rename', entry }),
      move: (entry) => setDialog({ kind: 'move', entries: [entry], unreadable: 0 }),
      remove: (entry) => (deletesForGood ? setDialog({ kind: 'delete', entries: [entry] }) : removeEntries([entry])),
      resume: (entry) => {
        resumeTarget.current = entry;
        resumeInput.current?.click();
      },
      preview: (entry) => setDialog({ kind: 'preview', id: entry.id }),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- removeEntries lit l'arbre courant à chaque appel
    [navigate, store, drive.id, getClient, notify, downloadMany, deletesForGood, tree],
  );

  const onSort = (key: SortKey): void => {
    const direction: SortDirection = sort.key === key && sort.direction === 'ascending' ? 'descending' : 'ascending';
    setSort({ key, direction });
    setSortStatus(
      `Trié par ${SORT_LABELS[key]}, ordre ${direction === 'ascending' ? 'croissant' : 'décroissant'}, ${countLabel(visible.length, 'élément', 'éléments')}.`,
    );
  };

  /** La barre de sélection disparaît, et avec elle le bouton qui a peut-être le focus. */
  const clearSelection = (): void => holdFocus(() => headingRef.current)(() => setSelection(new Set()));

  /** Ferme un dialogue, s'il n'a pas laissé place à un autre ; le bouton qui l'avait ouvert a pu disparaître. */
  const closeDialog = (kind: NonNullable<DialogState>['kind']): void => {
    flushSync(() => setDialog((current) => (current?.kind === kind ? null : current)));
    recoverFocus(headingRef.current);
  };

  /** Les éléments illisibles ne se déplacent pas : le dialogue le dit et s'occupe des autres. */
  const moveSelection = (): void => {
    const movable = selectedEntries.filter((entry) => !entry.unreadable);
    if (movable.length === 0) {
      notify('Un élément illisible ne peut pas être déplacé.', 'error');
      return;
    }
    setDialog({ kind: 'move', entries: movable, unreadable: selectedEntries.length - movable.length });
  };

  const openTrash = (): void => {
    pushTrash();
    focusHeadingNext.current = true;
    setInTrash(true);
    setSelection(new Set());
  };

  /**
   * Suppression : les éléments vont à la corbeille (réversible, « Annuler » dans la notification).
   * Sans durée de conservation, la suppression est définitive : une confirmation est demandée avant.
   */
  const removeEntries = (entries: readonly FileEntry[]): void => {
    const first = entries[0];
    const label = entries.length === 1 && first ? quoteName(first.name) : countLabel(entries.length, 'élément', 'éléments');
    clearSelection();
    trashEntries({ api, driveId: drive.id }, tree, entries)
      .then(async ({ items, purging }) => {
        await reload();
        if (purging) {
          notify(`${label} : suppression définitive en cours sur Discord.`);
          return;
        }
        notify(`${label} déplacé${entries.length > 1 ? 's' : ''} dans la corbeille.`, 'success', {
          label: 'Annuler',
          run: () => {
            Promise.all(items.map((item) => api.restoreTrash(drive.id, item.id)))
              .then(() => notify(`${label} restauré${entries.length > 1 ? 's' : ''}.`, 'success'))
              .catch((error: unknown) => notify(errorMessage(error), 'error'))
              .finally(() => void reload());
          },
        });
      })
      .catch(async (error: unknown) => {
        notify(errorMessage(error), 'error');
        await reload();
      });
  };

  const siblingNames = (parentId: number | null, except?: number): Set<string> =>
    new Set(childrenOf(tree, parentId).filter((entry) => entry.id !== except).map((entry) => entry.name));

  const title = inTrash ? 'Corbeille' : searching ? `Résultats pour « ${query.trim()} »` : (folder ? displayName(folder.name) : 'Mes fichiers');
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
          <button
            type="button"
            className="button ghost"
            aria-current={inTrash ? 'page' : undefined}
            aria-label={trashCount > 0 ? `Corbeille, ${countLabel(trashCount, 'élément', 'éléments')}` : 'Corbeille'}
            onClick={openTrash}
          >
            <Icon name="trash" />
            <span>Corbeille</span>
            {trashCount > 0 && (
              <span className="badge counter" aria-hidden="true">
                {trashCount}
              </span>
            )}
          </button>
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
          if (!inTrash && event.dataTransfer.types.includes('Files')) {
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
        {inTrash ? (
          <>
            <div className="drive-head">
              <h1 ref={headingRef} tabIndex={-1} className="folder-title">
                Corbeille
              </h1>
            </div>
            <TrashView
              key={trashEpoch}
              driveId={drive.id}
              retentionDays={config.trashDays}
              headingRef={headingRef}
              onChanged={refresh}
              onCount={setTrashCount}
              onBack={() => navigate(currentFolderId)}
            />
          </>
        ) : (
          <>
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
                  {folder && (
                    <button type="button" className="button" onClick={() => downloadMany([folder])}>
                      <Icon name="download" />
                      <span>Télécharger ce dossier</span>
                    </button>
                  )}
                </div>
              </div>
              {selectedEntries.length > 0 && (
                <div className="selection-bar">
                  <span>{countLabel(selectedEntries.length, 'élément sélectionné', 'éléments sélectionnés')}</span>
                  <button type="button" className="button small" onClick={() => downloadMany(selectedEntries)}>
                    <Icon name="download" />
                    <span>Télécharger</span>
                  </button>
                  <button type="button" className="button small" onClick={moveSelection}>
                    <Icon name="move" />
                    <span>Déplacer</span>
                  </button>
                  <button
                    type="button"
                    className="button small danger-outline"
                    onClick={() => (deletesForGood ? setDialog({ kind: 'delete', entries: selectedEntries }) : removeEntries(selectedEntries))}
                  >
                    <Icon name="trash" />
                    <span>Supprimer</span>
                  </button>
                  <button type="button" className="button small ghost" onClick={clearSelection}>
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
                {drive.unreadable && (
                  <>
                    <p>Retirez ce disque, puis ajoutez à nouveau le même webhook : ses dossiers et ses fichiers reviendront.</p>
                    <button type="button" className="button danger-outline" onClick={() => setDialog({ kind: 'remove-drive' })}>
                      Retirer ce disque…
                    </button>
                  </>
                )}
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
                caption={searching ? `Résultats de recherche pour « ${query.trim()} »` : `Contenu de ${quoteName(title)}`}
                entries={visible}
                {...(searching ? { locationOf: (entry: FileEntry) => displayName(pathOf(tree, entry.id).split('/').slice(0, -1).join('/')) || '/' } : {})}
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
                damaged={damaged}
                actions={actions}
              />
            )}
            <p role="status" className="visually-hidden">
              {sortStatus}
            </p>
            {dragging && (
              <div className="drop-overlay" aria-hidden="true">
                <Icon name="upload" />
                <p>Déposez vos fichiers pour les envoyer dans {quoteName(folder?.name ?? 'Mes fichiers')}</p>
              </div>
            )}
          </>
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
                quoteName(entry.name),
                async (context) => {
                  await uploadFile(uploadDeps, file, { resume: detail }, context);
                  return `${quoteName(entry.name)} a été envoyé.`;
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
            notify(`Dossier ${quoteName(name)} créé.`, 'success');
          }}
          onClose={() => closeDialog('new-folder')}
        />
      )}
      {dialog?.kind === 'rename' && (
        <NameDialog
          title={`Renommer ${quoteName(dialog.entry.name)}`}
          label="Nouveau nom"
          submitLabel="Renommer"
          initialName={dialog.entry.name}
          siblings={siblingNames(dialog.entry.parentId, dialog.entry.id)}
          selectBaseName={dialog.entry.type === 'file'}
          onSubmit={async (name) => {
            await api.updateFile(drive.id, dialog.entry.id, { name });
            await reload();
            notify(`${quoteName(dialog.entry.name)} renommé en ${quoteName(name)}.`, 'success');
          }}
          onClose={() => closeDialog('rename')}
        />
      )}
      {dialog?.kind === 'move' && (
        <MoveDialog
          tree={tree}
          moving={dialog.entries}
          unreadable={dialog.unreadable}
          onSubmit={async (targetId) => {
            let current: FileEntry | undefined;
            try {
              for (current of dialog.entries) {
                if (current.parentId !== targetId) {
                  await api.updateFile(drive.id, current.id, { parentId: targetId });
                }
              }
            } catch (error) {
              throw dialog.entries.length > 1 && current ? new Error(`${quoteName(current.name)} : ${errorMessage(error)}`, { cause: error }) : error;
            } finally {
              await reload();
            }
            setSelection(new Set());
            notify(`${countLabel(dialog.entries.length, 'élément déplacé', 'éléments déplacés')}.`, 'success');
          }}
          onClose={() => closeDialog('move')}
        />
      )}
      {dialog?.kind === 'pick-destination' && (
        <PickDestinationDialog
          name={dialog.name}
          onPick={() => pickAndDownload(dialog.name, dialog.entries)}
          onZip={() => downloadZip(dialog.entries)}
          onClose={() => closeDialog('pick-destination')}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={dialog.entries.length === 1 && dialog.entries[0] ? `Supprimer ${quoteName(dialog.entries[0].name)} ?` : 'Supprimer la sélection ?'}
          confirmLabel="Supprimer définitivement"
          danger
          onConfirm={() => removeEntries(dialog.entries)}
          onClose={() => closeDialog('delete')}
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
          onBackupEnabledChange={async (backupEnabled) => onDriveChanged(await api.updateDrive(drive.id, { backupEnabled }))}
          driveBytes={(files ?? []).reduce((total, entry) => total + (entry.type === 'file' && entry.status === 'complete' ? entry.size : 0), 0)}
          onOpenFolder={navigate}
          onIntegrityFinished={refresh}
          onPurgesResumed={() => {
            setTrashEpoch((epoch) => epoch + 1);
            refresh();
          }}
          onRefreshConfig={onRefreshConfig}
          onAddDrive={onAddDrive}
          onRemoveDrive={() => setDialog({ kind: 'remove-drive' })}
          onSignedOut={onLogout}
          onClose={() => closeDialog('settings')}
        />
      )}
      {dialog?.kind === 'remove-drive' && (
        <ConfirmDialog
          title={`Retirer ${quoteName(drive.name)} ?`}
          confirmLabel="Retirer le disque"
          danger
          onConfirm={() => {
            onRemoveDrive(drive.id).catch((error: unknown) => notify(errorMessage(error), 'error'));
          }}
          onClose={() => closeDialog('remove-drive')}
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
          onClose={() => closeDialog('logout')}
        >
          <p>Des transferts sont en cours : ils seront interrompus. Les envois pourront être repris plus tard.</p>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'preview' && (
        <PreviewDialog
          driveId={drive.id}
          entries={visible.filter((entry) => entry.type === 'file' && entry.status === 'complete' && previewTypeOf(entry.name) !== null)}
          startId={dialog.id}
          onDownload={(entry) => actions.download(entry)}
          onClose={() => closeDialog('preview')}
        />
      )}
      {dialog?.kind === 'folder-exists' && (
        <FolderExistsDialog
          name={dialog.name}
          alternative={dialog.alternative}
          onChoose={(choice) =>
            choice.kind === 'resume'
              ? startFolderDownload(dialog.parent, dialog.name, dialog.entries, choice.verify)
              : startFolderDownload(dialog.parent, dialog.alternative, dialog.entries, false)
          }
          onClose={() => closeDialog('folder-exists')}
        />
      )}
    </>
  );
}
