import type { EnvironmentInfo } from '~/types';

// Module-level shared list: the sidebar, both worker forms (one per Worker
// Settings tab) and the Environments modal read the same environments, so the
// list is fetched once per page load and refreshed after every change — not
// once per component that happens to need it.
const environments = ref<EnvironmentInfo[]>([]);
const loaded = ref(false);
const loadError = ref('');
let inflight: Promise<void> | null = null;

/** Reload the environment list (concurrent callers share one request). */
function refresh(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      environments.value = await $fetch<EnvironmentInfo[]>('/api/environments');
      loaded.value = true;
      loadError.value = '';
    } catch (err) {
      // Keep the last list; worker forms still show the current assignment.
      loadError.value = fetchErrorMessage(err, 'Failed to load environments');
      console.warn('[environments] Failed to load environments:', err);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

async function createEnvironment(body: Partial<EnvironmentInfo>): Promise<EnvironmentInfo> {
  const result = await $fetch<EnvironmentInfo>('/api/environments', { method: 'POST', body });
  await refresh();
  return result;
}

async function updateEnvironment(id: string, body: Partial<EnvironmentInfo>): Promise<EnvironmentInfo> {
  const result = await $fetch<EnvironmentInfo>(`/api/environments/${encodeURIComponent(id)}`, { method: 'PUT', body });
  await refresh();
  return result;
}

/** Deletes an environment. The server refuses (409) one that workers still
 * use unless `force` moves them to the default environment (pending rebuild). */
async function deleteEnvironment(id: string, force = false): Promise<void> {
  await $fetch(`/api/environments/${encodeURIComponent(id)}`, { method: 'DELETE', query: force ? { force: 'true' } : undefined });
  await refresh();
}

/** Admin only: restore the built-in default environment to the shipped values. */
async function resetEnvironment(id: string): Promise<EnvironmentInfo> {
  const result = await $fetch<EnvironmentInfo>(`/api/environments/${encodeURIComponent(id)}/reset`, { method: 'POST' });
  await refresh();
  return result;
}

// Exactly one environment is `builtIn`: the global default (editable by
// admins, so it may be renamed — never look it up by name).
const defaultEnvironment = computed(() => environments.value.find((e) => e.builtIn));

/** Id of the default environment, used to pre-select it in worker forms. */
const defaultEnvironmentId = computed(() => defaultEnvironment.value?.id ?? environments.value[0]?.id ?? '');

/** The environments a worker owned by `ownerId` may use: the default plus the
 * owner's own. Admins see every user's environments in the list, but giving a
 * worker someone else's environment would hand it that user's env vars and
 * scripts, so worker forms only offer these. */
function environmentsForOwner(ownerId: string | undefined): EnvironmentInfo[] {
  return environments.value.filter((e) => e.builtIn || (!!ownerId && e.userId === ownerId));
}

function findEnvironment(id: string | undefined | null): EnvironmentInfo | undefined {
  if (!id) return undefined;
  return environments.value.find((e) => e.id === id);
}

export function useEnvironments() {
  if (!loaded.value && !inflight) void refresh();
  return {
    environments,
    loaded: readonly(loaded),
    loadError: readonly(loadError),
    defaultEnvironment,
    defaultEnvironmentId,
    environmentsForOwner,
    findEnvironment,
    refresh,
    createEnvironment,
    updateEnvironment,
    deleteEnvironment,
    resetEnvironment,
  };
}

const NETWORK_LABELS: Record<EnvironmentInfo['networkMode'], string> = {
  'full': 'Full network',
  'package-managers': 'Package managers only',
  'custom': 'Custom allow-list',
  'block': 'Agent APIs only',
  'block-all': 'No network',
};

const PLATFORM_ACCESS_LABELS: Record<EnvironmentInfo['platformAccess'], string> = {
  none: 'No platform access',
  self: 'Self-management',
  owner: 'Full platform access',
};

/** One-line description of an environment for lists and pickers, e.g.
 * "Full network · Docker · Full platform access". */
export function environmentSummary(env: EnvironmentInfo): string {
  const parts = [NETWORK_LABELS[env.networkMode] ?? env.networkMode];
  if (env.dockerEnabled) parts.push('Docker');
  if (env.cpuLimit > 0) parts.push(`${env.cpuLimit} CPU`);
  if (env.memoryLimit) parts.push(`${env.memoryLimit} RAM`);
  parts.push(PLATFORM_ACCESS_LABELS[env.platformAccess] ?? env.platformAccess);
  return parts.join(' · ');
}
