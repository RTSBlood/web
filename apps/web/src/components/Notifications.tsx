import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { announce } from '../lib/announce.ts';
import { formatBytes, formatDuration, formatPercent } from '../lib/format.ts';
import type { Transfer, TransferKind, TransferStore } from '../transfers/store.ts';
import { Icon, type IconName } from './Icon.tsx';

export type Tone = 'success' | 'error' | 'info';

/** Raccourci vers une action déjà disponible ailleurs dans l'interface (par exemple « Annuler »). */
export interface ToastAction {
  readonly label: string;
  readonly run: () => void;
}

interface Toast {
  readonly id: number;
  readonly tone: Tone;
  readonly message: string;
  readonly action?: ToastAction | undefined;
}

export type Notify = (message: string, tone?: Tone, action?: ToastAction) => void;

const AUTO_DISMISS_MS = 7_000;

const NotifyContext = createContext<Notify>(() => undefined);
const TransfersContext = createContext<TransferStore | null>(null);

export function useNotify(): Notify {
  return useContext(NotifyContext);
}

export function useTransfers(): TransferStore {
  const store = useContext(TransfersContext);
  if (!store) {
    throw new Error('useTransfers doit être utilisé sous NotificationsProvider.');
  }
  return store;
}

export function useTransferList(store: TransferStore): readonly Transfer[] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

const KIND: Record<TransferKind, { verb: string; icon: IconName }> = {
  upload: { verb: 'Envoi', icon: 'upload' },
  download: { verb: 'Téléchargement', icon: 'download' },
  delete: { verb: 'Suppression', icon: 'trash' },
};

function progressText(transfer: Transfer): string {
  const { status, done, total, kind, startedAt, detail } = transfer;
  if (status === 'queued') {
    return 'En attente…';
  }
  if (status !== 'running') {
    return detail ?? (status === 'done' ? 'Terminé.' : 'Échec.');
  }
  if (total === 0) {
    return detail ?? 'Préparation…';
  }
  const parts = [formatPercent(done, total)];
  parts.push(kind === 'delete' ? `${done} sur ${total} opérations` : `${formatBytes(done)} sur ${formatBytes(total)}`);
  const elapsed = startedAt === null ? 0 : (Date.now() - startedAt) / 1000;
  if (elapsed > 3 && done > 0 && done < total) {
    parts.push(`reste environ ${formatDuration(((total - done) * elapsed) / done)}`);
  }
  return detail ? `${parts.join(' · ')} — ${detail}` : parts.join(' · ');
}

function focusInside(selector: string): boolean {
  return document.activeElement?.closest(selector) != null;
}

/** Reporte la fermeture automatique tant que le focus est dans l'élément. */
function dismissLater(selector: string, dismiss: () => void): void {
  const tick = (): void => {
    if (focusInside(selector)) {
      setTimeout(tick, 2_000);
    } else {
      dismiss();
    }
  };
  setTimeout(tick, AUTO_DISMISS_MS);
}

/** Après fermeture d'un élément focalisé, le focus va au suivant, sinon au contenu principal. */
function moveFocusAfterDismiss(item: HTMLElement | null): void {
  const next = item?.nextElementSibling ?? item?.previousElementSibling;
  const target = next?.querySelector<HTMLElement>('button') ?? document.getElementById('contenu');
  target?.focus();
}

function NotificationsPanel({ toasts, transfers, store, onDismissToast }: {
  toasts: readonly Toast[];
  transfers: readonly Transfer[];
  store: TransferStore;
  onDismissToast: (id: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = toasts.length > 0 || transfers.length > 0;
  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover');

  useEffect(() => {
    if (!supportsPopover) {
      return;
    }
    // Pas de notification par-dessus une boîte de dialogue modale : on attend sa fermeture.
    const sync = (): void => {
      const panel = ref.current;
      if (!panel) {
        return;
      }
      const open = panel.matches(':popover-open');
      if (visible && !open && document.querySelector('dialog:modal') === null) {
        panel.showPopover();
      } else if (!visible && open) {
        panel.hidePopover();
      }
    };
    sync();
    document.addEventListener('close', sync, true);
    return () => document.removeEventListener('close', sync, true);
  }, [visible, supportsPopover]);

  return (
    <div
      ref={ref}
      className={supportsPopover ? 'notifications' : 'notifications notifications-fallback'}
      {...(supportsPopover ? { popover: 'manual' as const } : { hidden: !visible })}
    >
      <section className="notifications-inner" aria-label="Transferts et notifications">
        {transfers.length > 0 && (
          <ul className="transfer-list" aria-label="Transferts">
            {transfers.map((transfer) => {
              const active = transfer.status === 'running' || transfer.status === 'queued';
              const { verb, icon } = KIND[transfer.kind];
              const title = `${verb} de ${transfer.label}`;
              return (
                <li key={transfer.id} className={`transfer transfer-${transfer.status}`} data-transfer={transfer.id}>
                  <div className="transfer-head">
                    <Icon name={transfer.status === 'error' ? 'alert' : transfer.status === 'done' ? 'check' : icon} />
                    <span className="transfer-title">{title}</span>
                    {active ? (
                      <button type="button" className="button small" onClick={() => store.cancel(transfer.id)}>
                        Annuler
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Fermer : ${title}`}
                        onClick={(event) => {
                          moveFocusAfterDismiss(event.currentTarget.closest('li'));
                          store.dismiss(transfer.id);
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    )}
                  </div>
                  {active && (
                    <progress
                      className="progress"
                      max={transfer.total || 1}
                      {...(transfer.total > 0 ? { value: transfer.done } : {})}
                      aria-label={`Progression : ${title}`}
                    />
                  )}
                  <p className="transfer-meta">{progressText(transfer)}</p>
                </li>
              );
            })}
          </ul>
        )}
        {toasts.length > 0 && (
          <ul className="toast-list" aria-label="Notifications">
            {toasts.map((toast) => (
              <li key={toast.id} className={`toast toast-${toast.tone}`} data-toast={toast.id}>
                <Icon name={toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'drive'} />
                <p>{toast.message}</p>
                {toast.action && (
                  <button
                    type="button"
                    className="button small"
                    onClick={(event) => {
                      toast.action?.run();
                      moveFocusAfterDismiss(event.currentTarget.closest('li'));
                      onDismissToast(toast.id);
                    }}
                  >
                    {toast.action.label}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Fermer la notification"
                  onClick={(event) => {
                    moveFocusAfterDismiss(event.currentTarget.closest('li'));
                    onDismissToast(toast.id);
                  }}
                >
                  <Icon name="close" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function NotificationsProvider({ store, children }: { store: TransferStore; children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const transfers = useTransferList(store);
  const nextId = useRef(1);

  const dismissToast = useCallback((id: number) => {
    setToasts((list) => list.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback<Notify>(
    (message, tone = 'info', action) => {
      const id = nextId.current++;
      setToasts((list) => [...list, { id, tone, message, action }]);
      // Seul le texte visible est annoncé ; une action disponible est signalée à la fin.
      announce(action ? `${message} Action disponible.` : message);
      if (tone !== 'error') {
        dismissLater(`[data-toast="${id}"]`, () => dismissToast(id));
      }
    },
    [dismissToast],
  );

  useEffect(
    () =>
      store.onSettled((transfer) => {
        if (transfer.detail) {
          announce(transfer.detail);
        }
        if (transfer.status === 'done' || transfer.status === 'cancelled') {
          dismissLater(`[data-transfer="${transfer.id}"]`, () => store.dismiss(transfer.id));
        }
      }),
    [store],
  );

  useEffect(() => {
    // Quitter la page interromprait les envois en cours : le navigateur demande confirmation.
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (store.hasActiveWork()) {
        event.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [store]);

  return (
    <TransfersContext value={store}>
      <NotifyContext value={notify}>
        {children}
        <NotificationsPanel toasts={toasts} transfers={transfers} store={store} onDismissToast={dismissToast} />
      </NotifyContext>
    </TransfersContext>
  );
}
