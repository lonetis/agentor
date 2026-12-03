import type { ContainerInfo, CreateContainerRequest, UpdateContainerSettingsRequest } from '~/types';
import { createSharedPoller } from '~/composables/usePolling';
import { assignIfChanged } from '~/utils/assign-if-changed';

// Module-level singleton: the dashboard, the import modal and every Apps tab
// read one list kept fresh by a single poll. The server returns it sorted by
// `sortOrder` (one global number space — a user sees their workers in that
// order, an admin everyone's), then creation time.
const containers = ref<ContainerInfo[]>([]);
/** True once the first list arrived — lets empty states wait instead of flashing. */
const loaded = ref(false);

let fetchSeq = 0;
let latestFetch: Promise<void> = Promise.resolve();

// While a drag-reorder is in progress (or an optimistic reorder is being
// saved), poll responses carry the old order and would make the list jump
// back. They are dropped until the hold is released, which refreshes once.
let holds = 0;

/** Reload the worker list. Resolves once the newest list has been applied. */
function refresh(): Promise<void> {
  const seq = ++fetchSeq;
  const request = $fetch<ContainerInfo[]>('/api/containers').then(
    (list) => {
      if (seq === fetchSeq && holds === 0) {
        assignIfChanged(containers, list);
        loaded.value = true;
      }
    },
    (err) => {
      if (seq === fetchSeq) console.warn('[containers] Failed to load workers:', err);
    },
  );
  latestFetch = request;
  return untilLatestSettled(request);
}

/** Stop applying poll results (e.g. while a worker card is being dragged). */
function holdUpdates(): void {
  holds++;
}

/** Undo one `holdUpdates()`; the last release reloads the list. */
function releaseUpdates(): void {
  holds = Math.max(0, holds - 1);
  if (holds === 0) void refresh();
}

/**
 * Show `orderedIds` in that order right away (before the server confirms).
 *
 * Mirrors what `PUT /api/containers/order` does with their sort positions: the
 * listed workers are rearranged among the places they already occupy, and
 * every other worker (hidden by a filter, or another user's) stays where it
 * is. Ids not in the list are ignored.
 */
function applyLocalOrder(orderedIds: string[]): void {
  const list = containers.value;
  const byId = new Map(list.map((c) => [c.id, c]));
  const listed = orderedIds.filter((id) => byId.has(id));
  const listedSet = new Set(listed);
  const slots: number[] = [];
  list.forEach((c, i) => { if (listedSet.has(c.id)) slots.push(i); });
  // The list is sorted by sortOrder, so the slots' values are already ascending.
  const sortValues = slots.map((slot) => list[slot]!.sortOrder);
  const next = [...list];
  slots.forEach((slot, k) => {
    const worker = byId.get(listed[k]!)!;
    const sortOrder = sortValues[k];
    next[slot] = worker.sortOrder === sortOrder ? worker : { ...worker, sortOrder };
  });
  containers.value = next;
}

function errorStatus(err: unknown): number | undefined {
  const e = err as { statusCode?: number; status?: number; response?: { status?: number } } | null;
  return e?.statusCode ?? e?.status ?? e?.response?.status;
}

/** The ids of `scope` in the order the list shows now — a later local move may
 * already have changed it, and that order is the one the user wants. Workers
 * that left the list meanwhile are skipped. */
function currentOrderOf(scope: ReadonlySet<string>): string[] {
  return containers.value.map((c) => c.id).filter((id) => scope.has(id));
}

/**
 * Saves the order of `scope`. Returns the server's list, or null when nothing
 * was left to order.
 *
 * The list can be one poll (10 s) old, and the server rejects the whole order
 * (400) when it names a worker that was removed or archived since — by another
 * tab, an MCP client or an agent. In that case the vanished workers are dropped
 * from the local list (so queued moves skip them too) and the order is sent
 * once more without them.
 */
async function saveOrder(scope: ReadonlySet<string>): Promise<ContainerInfo[] | null> {
  const put = (ids: string[]) => $fetch<ContainerInfo[]>('/api/containers/order', { method: 'PUT', body: { ids } });
  const ids = currentOrderOf(scope);
  if (ids.length < 2) return null;
  try {
    return await put(ids);
  } catch (err) {
    if (errorStatus(err) !== 400) throw err;
    const fresh = await $fetch<ContainerInfo[]>('/api/containers');
    const known = new Set(fresh.map((c) => c.id));
    if (ids.every((id) => known.has(id))) throw err; // rejected for another reason
    containers.value = containers.value.filter((c) => known.has(c.id));
    const retry = currentOrderOf(scope);
    return retry.length < 2 ? null : await put(retry);
  }
}

// Reorders are saved one after another, each with the order current at send
// time, so quick keyboard moves never race each other on the server.
let reorderChain: Promise<void> = Promise.resolve();
let pendingReorders = 0;

/**
 * Optimistically rearrange the workers `orderedIds` among themselves and
 * persist it (`PUT /api/containers/order`). Pass exactly the ids the user sees
 * (the visible list): only those are sent, so workers hidden by a filter keep
 * their place. On failure the server order is reloaded and the error is
 * rethrown for the caller to report.
 */
function reorderContainers(orderedIds: string[]): Promise<void> {
  applyLocalOrder(orderedIds);
  const scope = new Set(orderedIds);
  pendingReorders++;
  holdUpdates();
  const run = reorderChain.then(async () => {
    try {
      const list = await saveOrder(scope);
      if (list && pendingReorders === 1 && holds === 1) {
        // Nothing else queued or in a drag: the server list is authoritative.
        fetchSeq++;
        assignIfChanged(containers, list);
      }
    } finally {
      pendingReorders--;
      releaseUpdates();
    }
  });
  // Keep the chain alive after a failure; the caller gets the rejection.
  reorderChain = run.catch(() => {});
  return run;
}

// Overlapping refreshes (a poll racing a mutation) only apply the newest
// response; waiting for it means a caller never reads a list older than its
// own request.
async function untilLatestSettled(request: Promise<void>): Promise<void> {
  let current = request;
  await current;
  while (current !== latestFetch) {
    current = latestFetch;
    await current;
  }
}

const poller = createSharedPoller(refresh, 10_000);

/**
 * Reload the worker list from outside a component (no poll subscription) —
 * e.g. after a change on the server that also edited workers, such as deleting
 * an SSH key, which detaches it from every worker using it.
 */
export function refreshContainerList(): Promise<void> {
  return refresh();
}

async function createContainer(request: CreateContainerRequest): Promise<ContainerInfo> {
  const result = await $fetch<ContainerInfo>('/api/containers', {
    method: 'POST',
    body: request,
  });
  await refresh();
  return result;
}

async function stopContainer(id: string) {
  await $fetch(`/api/containers/${id}/stop`, { method: 'POST' });
  await refresh();
}

async function restartContainer(id: string) {
  await $fetch(`/api/containers/${id}/restart`, { method: 'POST' });
  await refresh();
}

async function rebuildContainer(id: string): Promise<ContainerInfo> {
  const result = await $fetch<ContainerInfo>(`/api/containers/${id}/rebuild`, { method: 'POST' });
  await refresh();
  return result;
}

async function removeContainer(id: string) {
  await $fetch(`/api/containers/${id}`, { method: 'DELETE' });
  await refresh();
}

async function updateContainerSettings(
  id: string,
  patch: UpdateContainerSettingsRequest,
): Promise<ContainerInfo> {
  const result = await $fetch<ContainerInfo>(`/api/containers/${id}`, {
    method: 'PATCH',
    body: patch,
  });
  await refresh();
  return result;
}

/** Restore a worker from an exported bundle. The bundle is streamed as the raw
 * request body (`application/x-tar`) so multi-GB imports never buffer. */
async function importContainer(file: File, displayName?: string): Promise<ContainerInfo> {
  const query = displayName ? `?displayName=${encodeURIComponent(displayName)}` : '';
  const result = await $fetch<ContainerInfo>(`/api/containers/import${query}`, {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': 'application/x-tar' },
  });
  await refresh();
  return result;
}

export function useContainers() {
  poller.use();

  return {
    containers,
    loaded: readonly(loaded),
    refresh,
    holdUpdates,
    releaseUpdates,
    reorderContainers,
    createContainer,
    stopContainer,
    restartContainer,
    rebuildContainer,
    removeContainer,
    updateContainerSettings,
    importContainer,
  };
}
