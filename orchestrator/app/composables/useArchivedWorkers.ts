import type { ArchivedWorker } from '~/types';
import { createSharedPoller } from '~/composables/usePolling';
import { assignIfChanged } from '~/utils/assign-if-changed';

// Module-level singleton: the sidebar's Archived section, the mapping panels
// (labels of archived workers) and the worker actions share one list and one
// poll instead of a fetch per component.
const archivedWorkers = ref<ArchivedWorker[]>([]);
const loaded = ref(false);

function byArchivedAtDesc(a: ArchivedWorker, b: ArchivedWorker): number {
  return (b.archivedAt || b.updatedAt || '').localeCompare(a.archivedAt || a.updatedAt || '');
}

async function refresh(): Promise<void> {
  try {
    const list = await $fetch<ArchivedWorker[]>('/api/archived');
    // The server already sorts by archivedAt (newest first); sort again so the
    // list stays stable even against an older server.
    assignIfChanged(archivedWorkers, [...list].sort(byArchivedAtDesc));
    loaded.value = true;
  } catch (err) {
    // Keep the last list on a transient failure.
    console.warn('[archived] Failed to load archived workers:', err);
  }
}

const poller = createSharedPoller(refresh, 10_000);

async function archiveWorker(id: string) {
  await $fetch(`/api/containers/${id}/archive`, { method: 'POST' });
  await poller.trigger();
}

async function unarchiveWorker(id: string) {
  await $fetch(`/api/archived/${id}/unarchive`, { method: 'POST' });
  await poller.trigger();
}

async function deleteArchivedWorker(id: string) {
  await $fetch(`/api/archived/${id}`, { method: 'DELETE' });
  await poller.trigger();
}

export function useArchivedWorkers() {
  poller.use();

  return {
    archivedWorkers,
    loaded: readonly(loaded),
    refresh: poller.trigger,
    archiveWorker,
    unarchiveWorker,
    deleteArchivedWorker,
  };
}
