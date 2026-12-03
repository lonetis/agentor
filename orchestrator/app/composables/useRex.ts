import type { RexAccountStatus, UpdateRexAccountRequest } from '~~/shared/types';

/**
 * The signed-in user's Rex terminal gateway access (`/api/account/rex`).
 *
 * A server without a gateway answers 404 (the routes are not mounted) or
 * `available: false` (`REX_GATEWAY=off`); both become `available: false` here,
 * so the UI shows one "not available" state instead of an error.
 */
const UNAVAILABLE: RexAccountStatus = {
  available: false,
  enabled: false,
  username: '',
  ssh: { available: false, enabled: false, host: '', port: 0, url: '', hasKey: false },
  tailscale: { available: false, enabled: false, hostname: '', state: 'disabled' },
  gatewayStatus: 'off',
  terminalMode: 'native',
  createWorkers: true,
  workerEnvironmentId: null,
  host: '',
  port: 0,
  sshUrl: '',
  hasSshKey: false,
};

const status = ref<RexAccountStatus | null>(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');

function isNotFound(err: unknown): boolean {
  const e = err as { status?: number; statusCode?: number; response?: { status?: number } } | null;
  return (e?.status ?? e?.statusCode ?? e?.response?.status) === 404;
}

// Every request takes a ticket; only the newest one's answer is applied, so a
// slow poll can't overwrite what a later toggle (PUT) returned.
let seq = 0;

function toStatus(res: unknown): RexAccountStatus {
  // Anything but the documented JSON (e.g. an SPA fallback page for an
  // unmounted route) means there is no gateway API on this server.
  return res && typeof res === 'object' && 'available' in res
    ? (res as RexAccountStatus)
    : { ...UNAVAILABLE };
}

async function refresh(): Promise<void> {
  const ticket = ++seq;
  loading.value = true;
  error.value = '';
  try {
    const res = await $fetch<unknown>('/api/account/rex');
    if (ticket === seq) status.value = toStatus(res);
  } catch (err) {
    if (ticket !== seq) return;
    if (isNotFound(err)) {
      status.value = { ...UNAVAILABLE };
    } else {
      error.value = fetchErrorMessage(err, 'Failed to load Rex access');
    }
  } finally {
    loading.value = false;
  }
}

/**
 * Background refresh while something is in progress (the gateway starting, a
 * Tailscale sign-in): no loading state, and a failed request keeps the last
 * status (the next poll tries again).
 */
async function poll(): Promise<void> {
  const ticket = ++seq;
  try {
    const res = await $fetch<unknown>('/api/account/rex');
    if (ticket === seq) status.value = toStatus(res);
  } catch (err) {
    if (ticket === seq && isNotFound(err)) status.value = { ...UNAVAILABLE };
  }
}

/** Changes the user's Rex settings (only the fields given). Throws on failure. */
async function update(body: UpdateRexAccountRequest): Promise<RexAccountStatus> {
  const ticket = ++seq;
  saving.value = true;
  try {
    const updated = await $fetch<RexAccountStatus>('/api/account/rex', { method: 'PUT', body });
    if (ticket === seq) status.value = updated;
    return updated;
  } finally {
    saving.value = false;
  }
}

/** Turns SSH access on or off. */
function setSsh(enabled: boolean): Promise<RexAccountStatus> {
  return update({ ssh: enabled });
}

/** Signs the Rex server out of Tailscale (a new sign-in link follows). */
async function tailscaleLogout(): Promise<RexAccountStatus> {
  const ticket = ++seq;
  saving.value = true;
  try {
    const updated = await $fetch<RexAccountStatus>('/api/account/rex/tailscale/logout', { method: 'POST' });
    if (ticket === seq) status.value = updated;
    return updated;
  } finally {
    saving.value = false;
  }
}

export function useRex() {
  return {
    status: readonly(status) as Readonly<Ref<RexAccountStatus | null>>,
    loading: readonly(loading),
    saving: readonly(saving),
    error: readonly(error),
    refresh,
    poll,
    update,
    setSsh,
    tailscaleLogout,
  };
}
