import type { ContainerInfo, UpdateContainerSettingsRequest, TabType } from '~/types';
import { workerLabel } from '~/utils/worker';

/**
 * Worker lifecycle actions shared by the sidebar, the worker cards, the empty
 * pane placeholder and the modals — no prop drilling or relayed emits.
 *
 * Every action goes through `runAction`: repeated clicks are ignored while one
 * is in flight for the same worker (`busyIds`, the card shows a spinner),
 * destructive actions ask first (`useConfirm`, confirm button named after the
 * action), failures become an error toast, and panes of a worker are closed
 * only AFTER the action succeeded, so a failed action never loses the layout.
 */

export type WorkerPaneType = Exclude<TabType, 'logs'>;

// --- Module state (one SPA instance, ssr: false) ---

const busyIds = reactive(new Set<string>());
const exportingIds = reactive(new Set<string>());
/** When an export handed to the browser's download manager was started, per
 * worker. The server packs the whole bundle before the download begins (can
 * take minutes) and nothing tells the page when it did, so a repeated click in
 * that window asks before packing another full copy. */
const browserExportStartedAt = new Map<string, number>();
const EXPORT_REPEAT_WINDOW_MS = 10 * 60_000;
const BUSY_MESSAGE = 'Another action for this worker is still running — try again when it has finished.';

/** Result of saving Worker Settings: the modal stays open with `error`. */
export type SaveSettingsResult = { ok: true } | { ok: false; error: string };
/** Polite screen-reader announcement (reorders); rendered by the sidebar. */
const announcement = ref('');

// pages/index.vue closes the phone overlay sidebar once a pane opens.
const paneOpenedHandlers = new Set<() => void>();

// Pane tree access, created once outside any component so its computeds live
// for the whole app (useSplitPanes keeps module-level state).
let panes: ReturnType<typeof useSplitPanes> | null = null;
function splitPanes() {
  if (!panes) panes = effectScope(true).run(() => useSplitPanes())!;
  return panes;
}

let announceTimer: ReturnType<typeof setTimeout> | null = null;
function announce(text: string) {
  // Clear first so repeating the same text is announced again.
  announcement.value = '';
  if (announceTimer) clearTimeout(announceTimer);
  announceTimer = setTimeout(() => { announcement.value = text; }, 50);
}

/** Register a callback run after a worker pane opened; returns the unregister function. */
export function onWorkerPaneOpened(handler: () => void): () => void {
  paneOpenedHandlers.add(handler);
  return () => paneOpenedHandlers.delete(handler);
}

function exportFileName(label: string) {
  return `${label.replace(/[^\w.-]+/g, '-') || 'worker'}-worker-export.tar`;
}

type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;

/** The File System Access save dialog, when the browser has one. Skipped under
 * automation (`navigator.webdriver`): a native dialog would hang the test. */
function saveFilePicker(): SaveFilePicker | null {
  if (typeof window === 'undefined' || navigator.webdriver) return null;
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  return typeof picker === 'function' ? picker.bind(window) : null;
}

function anchorDownload(href: string, filename = '') {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function useWorkerActions() {
  const toast = useToast();
  const { confirm } = useConfirm();
  const {
    containers,
    refresh: refreshContainers,
    stopContainer,
    restartContainer,
    rebuildContainer,
    removeContainer,
    updateContainerSettings,
    reorderContainers,
  } = useContainers();
  const {
    archivedWorkers,
    refresh: refreshArchived,
    archiveWorker,
    unarchiveWorker,
    deleteArchivedWorker,
  } = useArchivedWorkers();

  function labelFor(id: string): string {
    const worker = containers.value.find((c) => c.id === id) ?? archivedWorkers.value.find((w) => w.id === id);
    return worker ? workerLabel(worker) : shortName(id);
  }

  /** True (and tells the user) when another action for this worker is still running. */
  function isBusy(id: string, label: string): boolean {
    if (!busyIds.has(id)) return false;
    toast.add({
      title: `${label} not started`,
      description: BUSY_MESSAGE,
      color: 'warning',
      icon: 'i-lucide-loader-circle',
    });
    return true;
  }

  /** Runs a worker action: ignores repeats while one is in flight for the same
   * worker and reports failures as a toast. `id` null = not tied to a worker.
   * Resolves to true when the action succeeded. */
  async function runAction(id: string | null, label: string, fn: () => Promise<unknown>): Promise<boolean> {
    if (id !== null) {
      if (isBusy(id, label)) return false;
      busyIds.add(id);
    }
    try {
      await fn();
      return true;
    } catch (err) {
      console.warn(`[agentor] ${label} failed`, err);
      toast.add({
        title: `${label} failed`,
        description: fetchErrorMessage(err, `${label} failed`),
        color: 'error',
        icon: 'i-lucide-circle-alert',
      });
      return false;
    } finally {
      if (id !== null) busyIds.delete(id);
    }
  }

  // --- Panes ---

  function openPane(id: string, type: WorkerPaneType) {
    splitPanes().openTab(id, labelFor(id), type);
    for (const handler of paneOpenedHandlers) handler();
  }

  function openLogs() {
    splitPanes().openTab('__logs__', 'Logs', 'logs');
    for (const handler of paneOpenedHandlers) handler();
  }

  /** After a rebuild the worker runs in a new container: start over with a terminal. */
  function reopenAfterRebuild(id: string) {
    splitPanes().closeTabsForContainer(id);
    openPane(id, 'terminal');
  }

  // --- Lifecycle ---

  function stop(id: string) {
    return runAction(id, 'Stop', () => stopContainer(id));
  }

  /** Starts a stopped worker (the restart route also starts stopped containers). */
  function start(id: string) {
    return runAction(id, 'Start', () => restartContainer(id));
  }

  function restart(id: string) {
    return runAction(id, 'Restart', () => restartContainer(id));
  }

  // The busy check runs before the confirmation so a second click while the
  // action is still running does not ask again for an action that is ignored.
  async function rebuild(id: string) {
    if (isBusy(id, 'Rebuild')) return false;
    const ok = await confirm({
      title: `Rebuild ${labelFor(id)}?`,
      description: 'The container is destroyed and recreated from the latest image with the saved settings. /workspace, agent data and port/domain mappings are kept; anything else in the container is lost.',
      confirmLabel: 'Rebuild',
      color: 'warning',
      icon: 'i-lucide-hammer',
    });
    if (!ok) return false;
    return runAction(id, 'Rebuild', async () => {
      await rebuildContainer(id);
      reopenAfterRebuild(id);
    });
  }

  async function remove(id: string) {
    if (isBusy(id, 'Remove')) return false;
    const ok = await confirm({
      title: `Remove ${labelFor(id)}?`,
      description: 'The worker, its /workspace, agent data and port/domain mappings are deleted permanently. This cannot be undone.',
      confirmLabel: 'Remove',
      icon: 'i-lucide-trash-2',
    });
    if (!ok) return false;
    return runAction(id, 'Remove', async () => {
      await removeContainer(id);
      splitPanes().closeTabsForContainer(id);
      await refreshArchived();
    });
  }

  async function archive(id: string) {
    if (isBusy(id, 'Archive')) return false;
    const ok = await confirm({
      title: `Archive ${labelFor(id)}?`,
      description: 'The container is removed, but /workspace, agent data and port/domain mappings are kept. Unarchive it later to continue where you left off.',
      confirmLabel: 'Archive',
      color: 'warning',
      icon: 'i-lucide-archive',
    });
    if (!ok) return false;
    return runAction(id, 'Archive', async () => {
      await archiveWorker(id);
      splitPanes().closeTabsForContainer(id);
      await refreshContainers();
    });
  }

  function unarchive(id: string) {
    return runAction(id, 'Unarchive', async () => {
      await unarchiveWorker(id);
      await refreshContainers();
    });
  }

  async function deleteArchived(id: string) {
    if (isBusy(id, 'Delete')) return false;
    const ok = await confirm({
      title: `Delete ${labelFor(id)} permanently?`,
      description: 'The archived worker\'s /workspace, agent data and port/domain mappings are deleted. This cannot be undone.',
      confirmLabel: 'Delete',
      icon: 'i-lucide-trash-2',
    });
    if (!ok) return false;
    return runAction(id, 'Delete', () => deleteArchivedWorker(id));
  }

  /**
   * Saves Worker Settings and resolves once the server accepted (or rejected)
   * them, so the settings modal can keep its draft and show the reason when a
   * save fails — the result carries the server's message instead of a toast.
   * With `rebuild` the rebuild-tier edits are then applied right away (no extra
   * confirmation — "Save & Rebuild" is explicit); the rebuild runs on its own
   * and reports a failure as a toast, since the settings are already saved.
   */
  async function updateSettings(id: string, patch: UpdateContainerSettingsRequest, rebuild: boolean): Promise<SaveSettingsResult> {
    if (busyIds.has(id)) return { ok: false, error: BUSY_MESSAGE };
    busyIds.add(id);
    try {
      const updated = await updateContainerSettings(id, patch);
      // Open tab labels are captured at open time — refresh them in place.
      if (patch.displayName !== undefined) {
        splitPanes().renameContainerTabs(id, workerLabel(updated ?? { id, displayName: patch.displayName }));
      }
    } catch (err) {
      console.warn('[agentor] Save settings failed', err);
      return { ok: false, error: fetchErrorMessage(err, 'The settings could not be saved') };
    } finally {
      busyIds.delete(id);
    }
    if (rebuild) {
      void runAction(id, 'Rebuild', async () => {
        await rebuildContainer(id);
        reopenAfterRebuild(id);
      });
    }
    return { ok: true };
  }

  /** Called when a worker was created or imported (New Worker modal): show it
   * and open its terminal — the container is already starting. */
  function workerAdded(container: ContainerInfo | null | undefined) {
    return runAction(null, 'Refresh workers', async () => {
      await refreshContainers();
      if (container) openPane(container.id, 'terminal');
    });
  }

  // --- Files ---

  function downloadWorkspace(id: string) {
    anchorDownload(`/api/containers/${id}/workspace`);
  }

  /**
   * Downloads a worker export bundle without holding it in memory (bundles can
   * be several GB). Where the browser has a save dialog, the response body is
   * streamed straight into the chosen file and the card shows a spinner until
   * it is written; elsewhere the browser's own download manager streams it.
   */
  async function exportWorker(id: string) {
    if (exportingIds.has(id)) return;
    const label = labelFor(id);
    const url = `/api/containers/${id}/export`;
    const picker = saveFilePicker();

    if (!picker) {
      const startedAt = browserExportStartedAt.get(id);
      if (startedAt !== undefined && Date.now() - startedAt < EXPORT_REPEAT_WINDOW_MS) {
        const minutes = Math.floor((Date.now() - startedAt) / 60_000);
        const again = await confirm({
          title: `Export ${label} again?`,
          description: `An export of this worker was started ${minutes < 1 ? 'less than a minute' : minutes === 1 ? '1 minute' : `${minutes} minutes`} ago and may still be packing on the server — its download begins once the bundle is ready. Exporting again packs another full copy.`,
          confirmLabel: 'Export again',
          color: 'warning',
          icon: 'i-lucide-package',
        });
        if (!again) return;
      }
      browserExportStartedAt.set(id, Date.now());
      anchorDownload(url);
      toast.add({
        title: 'Export started',
        description: `The download of ${label} starts once the server has packed the bundle — for large workers this can take a few minutes.`,
        color: 'info',
        icon: 'i-lucide-package',
      });
      return;
    }

    // The dialog needs the click's user activation, so open it before any await.
    let handle: Awaited<ReturnType<SaveFilePicker>>;
    try {
      handle = await picker({
        suggestedName: exportFileName(label),
        types: [{ description: 'Agentor worker export', accept: { 'application/x-tar': ['.tar'] } }],
      });
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') return; // dialog cancelled
      // The dialog is unavailable (e.g. blocked by policy): let the browser download it.
      anchorDownload(url);
      return;
    }

    exportingIds.add(id);
    let writable: WritableStream<Uint8Array> | null = null;
    try {
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => null) as { statusMessage?: string; message?: string } | null;
        throw new Error(body?.statusMessage || body?.message || `Export failed (HTTP ${res.status})`);
      }
      writable = await handle.createWritable();
      await res.body.pipeTo(writable);
      toast.add({ title: 'Export saved', description: `${label} was exported.`, color: 'success', icon: 'i-lucide-check' });
    } catch (err) {
      console.warn('[agentor] Export failed', err);
      await writable?.abort().catch(() => {});
      toast.add({
        title: 'Export failed',
        description: fetchErrorMessage(err, 'Could not export this worker.'),
        color: 'error',
        icon: 'i-lucide-circle-alert',
      });
    } finally {
      exportingIds.delete(id);
    }
  }

  // --- Order ---

  /**
   * Persist a new order of the workers in `orderedIds` — the list the user sees
   * (optimistic; reverts + toast on failure). Only these workers are
   * rearranged, among the places they already hold.
   */
  async function reorder(orderedIds: string[]) {
    try {
      await reorderContainers(orderedIds);
    } catch (err) {
      console.warn('[agentor] Reorder failed', err);
      // One toast however many queued moves failed with it (same id = merged).
      toast.add({
        id: 'worker-order-error',
        title: 'Could not save the worker order',
        description: `${fetchErrorMessage(err, 'The server rejected the new order')} — the previous order was restored.`,
        color: 'error',
        icon: 'i-lucide-circle-alert',
      });
    }
  }

  /**
   * Moves a worker one step up (`delta` -1) or down (+1). `scopeIds` are the ids
   * the user currently sees (a filtered list; default: the whole list): the
   * worker swaps places with its visible neighbour, and only the visible ids
   * are saved. Keeps keyboard focus on the moved card.
   */
  function move(id: string, delta: -1 | 1, scopeIds?: string[]) {
    const scope = scopeIds?.length ? [...scopeIds] : containers.value.map((c) => c.id);
    const from = scope.indexOf(id);
    const to = from + delta;
    if (from === -1 || to < 0 || to >= scope.length) return;
    [scope[from], scope[to]] = [scope[to]!, scope[from]!];

    const label = labelFor(id);
    // Vue moves the card's DOM node, which drops focus in some browsers.
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void reorder(scope);
    nextTick(() => {
      if (focused && focused.isConnected && document.activeElement !== focused) focused.focus();
      announce(`${label} moved to position ${to + 1} of ${scope.length}.`);
    });
  }

  /** Persists a drag-and-drop reorder of the visible list and announces it. */
  function dragReorder(orderedIds: string[], movedId: string, to: number) {
    // Label first: the optimistic reorder below already re-renders the list.
    const label = labelFor(movedId);
    void reorder(orderedIds);
    announce(`${label} moved to position ${to + 1} of ${orderedIds.length}.`);
  }

  return {
    busyIds: readonly(busyIds) as ReadonlySet<string>,
    exportingIds: readonly(exportingIds) as ReadonlySet<string>,
    announcement: readonly(announcement),
    runAction,
    openPane,
    openLogs,
    stop,
    start,
    restart,
    rebuild,
    remove,
    archive,
    unarchive,
    deleteArchived,
    updateSettings,
    workerAdded,
    downloadWorkspace,
    exportWorker,
    reorder,
    move,
    dragReorder,
    announce,
  };
}
