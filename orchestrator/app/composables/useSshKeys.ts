import type { CreateSshKeyRequest, SshKeyInfo } from '~~/shared/types';
import { refreshContainerList } from '~/composables/useContainers';

/**
 * The signed-in user's SSH key library (`/api/account/ssh-keys`): key pairs
 * that can be attached to workers for outbound ssh and git commit signing.
 * The private key never reaches the browser — only `SshKeyInfo`.
 *
 * Module-level shared list: the Account modal manages it and the worker
 * settings forms read it for their key picker, so a key generated in one place
 * shows up in the other without a reload. The dashboard is a client-only SPA,
 * so module state is per tab and never shared between users.
 *
 * `refresh()` surfaces load failures through `error` (the list keeps its last
 * value); `create` / `rename` / `remove` throw so callers can show the
 * server's message next to the form that caused it.
 */
const keys = ref<SshKeyInfo[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref('');
let inflight: Promise<void> | null = null;

// Same order as the server (oldest first), so a new key lands at the bottom.
function sortKeys(list: SshKeyInfo[]): SshKeyInfo[] {
  return [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
}

async function refresh(): Promise<void> {
  // Concurrent callers (modal open + form mount) share one request.
  if (inflight) return inflight;
  loading.value = true;
  error.value = '';
  inflight = (async () => {
    try {
      keys.value = sortKeys(await $fetch<SshKeyInfo[]>('/api/account/ssh-keys'));
      loaded.value = true;
    } catch (err) {
      error.value = fetchErrorMessage(err, 'Failed to load SSH keys');
    } finally {
      loading.value = false;
      inflight = null;
    }
  })();
  return inflight;
}

/** Loads the list once; later calls are no-ops (use `refresh()` to reload). */
async function ready(): Promise<void> {
  if (!loaded.value) await refresh();
}

/** Generates (no `privateKey`) or imports a key. Throws on validation errors. */
async function create(input: CreateSshKeyRequest): Promise<SshKeyInfo> {
  const body: CreateSshKeyRequest = { name: input.name.trim() };
  if (input.privateKey?.trim()) body.privateKey = input.privateKey;
  if (input.publicKey?.trim()) body.publicKey = input.publicKey.trim();
  const key = await $fetch<SshKeyInfo>('/api/account/ssh-keys', { method: 'POST', body });
  keys.value = sortKeys([...keys.value.filter((k) => k.id !== key.id), key]);
  return key;
}

async function rename(id: string, name: string): Promise<SshKeyInfo> {
  const key = await $fetch<SshKeyInfo>(`/api/account/ssh-keys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { name: name.trim() },
  });
  keys.value = sortKeys(keys.value.map((k) => (k.id === id ? key : k)));
  return key;
}

/** Deletes a key. The server also detaches it from every worker using it, so
 * the worker list is reloaded too — otherwise Worker Settings would keep the
 * deleted id until the next poll. */
async function remove(id: string): Promise<void> {
  await $fetch(`/api/account/ssh-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
  keys.value = keys.value.filter((k) => k.id !== id);
  void refreshContainerList();
}

export function useSshKeys() {
  return {
    keys: readonly(keys) as Readonly<Ref<SshKeyInfo[]>>,
    loading: readonly(loading),
    loaded: readonly(loaded),
    error: readonly(error),
    refresh,
    ready,
    create,
    rename,
    remove,
  };
}
