<script setup lang="ts">
import { copyText } from '~/utils/clipboard';
import type { RexTerminalMode, UpdateRexAccountRequest } from '~~/shared/types';

/**
 * Account → Rex: the user's own Rex server on the Agentor Rex gateway — every
 * worker a Rex session, every tmux window a tab. Two ways in, each switched on
 * its own: SSH (one endpoint for everyone, logins with the inbound SSH public
 * key from Account → SSH) and Tailscale (the Rex server joins the user's own
 * tailnet with Rex's built-in Tailscale; a sign-in link until the device is
 * signed in). Below: how worker tabs behave (native vs tmux terminal mode) and
 * whether sessions created in Rex become workers.
 *
 * While the gateway starts or the Tailscale device is not running yet, the
 * status is polled every 2 s as long as the section is shown.
 */
const props = defineProps<{ active?: boolean }>();
const emit = defineEmits<{ navigate: [section: 'ssh' | 'profile'] }>();

const { status, loading, saving, error, refresh, poll, update, tailscaleLogout } = useRex();
const { environmentsForOwner, refresh: refreshEnvironments } = useEnvironments();
const { user } = useAuth();
const { confirm } = useConfirm();
const toast = useToast();

const actionError = ref('');
const copied = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
const hostnameDraft = ref('');
const authKey = ref('');

watch(() => props.active, (active) => {
  if (active) {
    actionError.value = '';
    authKey.value = '';
    refresh();
    refreshEnvironments();
  }
}, { immediate: true });

watch(() => status.value?.tailscale.hostname, (hostname) => {
  hostnameDraft.value = hostname ?? '';
}, { immediate: true });

const tailscaleWaiting = computed(() => {
  const ts = status.value?.tailscale;
  return !!ts?.enabled && ts.state !== 'running';
});

usePolling(poll, 2000, {
  enabled: () => !!props.active && (status.value?.gatewayStatus === 'starting' || tailscaleWaiting.value),
});

const sshCommand = computed(() => (status.value?.ssh.url ? `rex hosts add agentor ${status.value.ssh.url}` : ''));
const tailscaleCommand = computed(() => (status.value?.tailscale.url ? `rex hosts add agentor-tailnet ${status.value.tailscale.url}` : ''));

/** The badge renders `label` through its own prop, so its text is exactly the
 * label (no stray whitespace next to the spinner). */
const gatewayBadge = computed<{ label: string; color: 'success' | 'warning' | 'error' | 'neutral'; busy?: boolean }>(() => {
  const s = (status.value?.gatewayStatus || 'unknown').toLowerCase();
  if (s === 'running') return { label: 'Gateway running', color: 'success' };
  if (s === 'starting' || s === 'provisioning') return { label: 'Gateway starting', color: 'warning', busy: true };
  if (s === 'error' || s === 'failed') return { label: 'Gateway error', color: 'error' };
  return { label: `Gateway ${s}`, color: 'neutral' };
});

const tailscaleBadge = computed<{ label: string; color: 'success' | 'warning' | 'error' | 'neutral'; busy?: boolean }>(() => {
  const state = (status.value?.tailscale.state || 'unknown').toLowerCase();
  if (state === 'running') return { label: 'Connected', color: 'success' };
  if (state === 'needs_login' || state === 'needslogin') return { label: 'Needs sign-in', color: 'warning' };
  if (state === 'starting' || state === 'unknown') return { label: 'Starting', color: 'warning', busy: true };
  if (state === 'disabled') return { label: 'Off', color: 'neutral' };
  return { label: state.replace(/_/g, ' '), color: 'neutral' };
});

const KEY_HINT = 'The gateway signs you in with your SSH public key, and you have not saved one yet.';

/** What the server says is wrong (`message`), plus a missing public key while
 * SSH access is on or about to be. */
const notice = computed<{ text: string; tone: 'error' | 'warning'; needsKey: boolean } | null>(() => {
  const s = status.value;
  if (!s?.available) return null;
  const keyMissing = !s.ssh.hasKey && s.ssh.available;
  const text = s.message || (keyMissing && s.ssh.enabled ? KEY_HINT : '');
  if (!text) return null;
  return {
    text,
    tone: s.enabled && s.gatewayStatus === 'error' ? 'error' : 'warning',
    needsKey: keyMissing && s.ssh.enabled,
  };
});

const DEFAULT_ENV = 'default';
const environmentItems = computed(() => {
  const items = environmentsForOwner(user.value?.id).map((e) => ({
    label: e.builtIn && !/default/i.test(e.name) ? `${e.name} (default)` : e.name,
    // Select items need a non-empty value: the default environment is stored as null.
    value: e.builtIn ? DEFAULT_ENV : e.id,
  }));
  return items.length ? items : [{ label: 'Default environment', value: DEFAULT_ENV }];
});

const TERMINAL_MODES: { value: RexTerminalMode; label: string; description: string }[] = [
  {
    value: 'native',
    label: 'Native',
    description: "Rex's own selection, copy, find and scrollback. A new tab starts with the window's earlier output; output that floods by faster than a screen at a time can be missing from Rex's scrollback (the dashboard's text view has all of it).",
  },
  {
    value: 'tmux',
    label: 'tmux',
    description: "tmux handles the mouse: the wheel scrolls tmux's history, a drag selects in tmux and copies through the terminal clipboard.",
  },
];

async function save(body: UpdateRexAccountRequest, failure: string): Promise<boolean> {
  actionError.value = '';
  try {
    await update(body);
    return true;
  } catch (err) {
    actionError.value = fetchErrorMessage(err, failure);
    return false;
  }
}

function onSsh(value: boolean) {
  save({ ssh: value }, value ? 'Failed to turn SSH access on' : 'Failed to turn SSH access off');
}

function onTailscale(value: boolean) {
  const body: UpdateRexAccountRequest = { tailscale: value };
  if (value && hostnameDraft.value && hostnameDraft.value !== status.value?.tailscale.hostname) body.tailscaleHostname = hostnameDraft.value.trim();
  if (value && authKey.value.trim()) body.tailscaleAuthKey = authKey.value.trim();
  save(body, value ? 'Failed to turn Tailscale access on' : 'Failed to turn Tailscale access off').then((ok) => {
    if (ok) authKey.value = '';
  });
}

function saveHostname() {
  const hostname = hostnameDraft.value.trim();
  if (!hostname || hostname === status.value?.tailscale.hostname) return;
  save({ tailscaleHostname: hostname }, 'Failed to rename the Tailscale device');
}

async function useAuthKey() {
  const key = authKey.value.trim();
  if (!key) return;
  if (await save({ tailscaleAuthKey: key }, 'Failed to enroll the device with the auth key')) authKey.value = '';
}

async function onTailscaleLogout() {
  const ok = await confirm({
    title: 'Sign out of Tailscale?',
    description: 'Your Rex server leaves its tailnet; Rex clients connected over Tailscale lose it. A new sign-in link appears right away.',
    confirmLabel: 'Sign out',
    color: 'warning',
  });
  if (!ok) return;
  actionError.value = '';
  try {
    await tailscaleLogout();
  } catch (err) {
    actionError.value = fetchErrorMessage(err, 'Failed to sign out of Tailscale');
  }
}

function onTerminalMode(mode: RexTerminalMode) {
  if (mode === status.value?.terminalMode) return;
  save({ terminalMode: mode }, 'Failed to change the terminal mode');
}

function onCreateWorkers(value: boolean) {
  save({ createWorkers: value }, 'Failed to change the setting');
}

function onWorkerEnvironment(value: string) {
  save({ workerEnvironmentId: value && value !== DEFAULT_ENV ? value : null }, 'Failed to change the environment');
}

async function copy(kind: string, text: string) {
  if (await copyText(text)) {
    copied.value = kind;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied.value = null), 1500);
    return;
  }
  toast.add({ title: 'Copy failed — select the text and copy it manually', color: 'error', icon: 'i-lucide-circle-alert' });
}

const CARD = 'space-y-3 rounded-lg border border-default p-4';
const CODE = 'min-w-0 flex-1 truncate select-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default';
</script>

<template>
  <section class="space-y-4" data-testid="account-rex" aria-labelledby="rex-heading">
    <div class="space-y-1">
      <h3 id="rex-heading" class="text-sm font-semibold text-highlighted">Rex terminal gateway</h3>
      <p class="text-xs text-muted">
        Open all of your workers' terminals in the Rex app: one session per worker, one tab per tmux window.
      </p>
    </div>

    <!-- First load -->
    <div v-if="loading && !status" class="flex items-center gap-2 text-sm text-muted">
      <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
      Loading Rex access…
    </div>

    <div
      v-else-if="error && !status"
      role="alert"
      class="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 bg-error/5 p-3 text-sm text-error"
      data-testid="rex-error"
    >
      <UIcon name="i-lucide-circle-alert" class="size-4 shrink-0" />
      <span class="min-w-0 flex-1">{{ error }}</span>
      <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="refresh()">Retry</UButton>
    </div>

    <!-- Server without a gateway -->
    <div
      v-else-if="status && !status.available"
      class="rounded-lg border border-dashed border-default p-6 text-center"
      data-testid="rex-unavailable"
    >
      <UIcon name="i-lucide-server-off" class="mx-auto size-6 text-dimmed" />
      <p class="mt-2 text-sm text-default">Rex gateway is not available on this server</p>
      <p v-if="status.message" class="mt-1 text-xs text-muted" data-testid="rex-message">{{ status.message }}</p>
      <p v-else class="mt-1 text-xs text-muted">An administrator can turn it on with the <code class="font-mono">REX_GATEWAY</code> setting.</p>
    </div>

    <template v-else-if="status">
      <!-- Account -->
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-default px-4 py-3">
        <div class="min-w-0 text-sm text-default">
          Gateway account <code class="font-mono text-highlighted" data-testid="rex-username">{{ status.username }}</code>
          <span class="text-xs text-muted"> — your username, change it in
            <ULink as="button" class="text-xs text-primary underline-offset-2 hover:underline" @click="emit('navigate', 'profile')">Profile</ULink></span>
        </div>
        <UBadge
          v-if="status.enabled"
          :color="gatewayBadge.color"
          :label="gatewayBadge.label"
          :icon="gatewayBadge.busy ? 'i-lucide-loader-circle' : undefined"
          :ui="{ leadingIcon: 'size-3 animate-spin motion-reduce:animate-none' }"
          variant="subtle"
          class="shrink-0"
          data-testid="rex-status"
        />
      </div>

      <p v-if="actionError" role="alert" class="text-sm text-error" data-testid="rex-action-error">{{ actionError }}</p>

      <div
        v-if="notice"
        class="flex flex-wrap items-start gap-3 rounded-lg border p-3"
        :class="notice.tone === 'error' ? 'border-error/40 bg-error/5' : 'border-warning/40 bg-warning/5'"
        :role="notice.tone === 'error' ? 'alert' : 'note'"
        :data-testid="notice.needsKey ? 'rex-no-ssh-key' : 'rex-message'"
      >
        <UIcon
          :name="notice.tone === 'error' ? 'i-lucide-circle-alert' : 'i-lucide-triangle-alert'"
          class="mt-0.5 size-4 shrink-0"
          :class="notice.tone === 'error' ? 'text-error' : 'text-warning'"
        />
        <p class="min-w-0 flex-1 text-sm text-default">{{ notice.text }}</p>
        <UButton
          v-if="notice.needsKey"
          size="xs"
          color="neutral"
          variant="outline"
          trailing-icon="i-lucide-arrow-right"
          @click="emit('navigate', 'ssh')"
        >
          Add a public key
        </UButton>
      </div>

      <!-- SSH -->
      <div :class="CARD" data-testid="rex-ssh">
        <USwitch
          :model-value="status.ssh.enabled"
          :disabled="!status.ssh.available || saving"
          label="SSH access"
          description="Connect from Rex over SSH with your SSH public key (Account → SSH)."
          data-testid="rex-ssh-enable"
          @update:model-value="onSsh"
        />
        <p v-if="!status.ssh.available" class="text-xs text-muted">
          SSH access is turned off on this server (<code class="font-mono">REX_GATEWAY_SSH</code>).
        </p>
        <p
          v-else-if="!status.ssh.enabled && !status.ssh.hasKey"
          class="text-xs text-muted"
          data-testid="rex-no-ssh-key"
        >
          {{ KEY_HINT }}
          <ULink as="button" class="text-xs text-primary underline-offset-2 hover:underline" @click="emit('navigate', 'ssh')">Add a public key</ULink>
        </p>
        <div v-if="status.ssh.enabled" class="space-y-3">
          <div class="space-y-1.5">
            <div class="text-xs font-medium text-default">SSH address</div>
            <div class="flex items-center gap-2">
              <code :class="CODE" :title="status.ssh.url" data-testid="rex-ssh-url">{{ status.ssh.url }}</code>
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                :icon="copied === 'ssh-url' ? 'i-lucide-check' : 'i-lucide-copy'"
                aria-label="Copy SSH address"
                @click="copy('ssh-url', status.ssh.url)"
              />
            </div>
          </div>
          <div class="space-y-1.5">
            <div class="text-xs font-medium text-default">Add it to Rex on your computer</div>
            <div class="flex items-center gap-2">
              <code :class="CODE" :title="sshCommand" data-testid="rex-hosts-command">{{ sshCommand }}</code>
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                :icon="copied === 'ssh-command' ? 'i-lucide-check' : 'i-lucide-copy'"
                aria-label="Copy Rex command"
                @click="copy('ssh-command', sshCommand)"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Tailscale -->
      <div :class="CARD" data-testid="rex-tailscale">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <USwitch
            :model-value="status.tailscale.enabled"
            :disabled="!status.tailscale.available || saving"
            label="Tailscale access"
            description="Your Rex server joins your own tailnet as a device, with Rex's built-in Tailscale — no SSH port needed. Only the Tailscale login that signs it in can connect."
            data-testid="rex-tailscale-enable"
            @update:model-value="onTailscale"
          />
          <UBadge
            v-if="status.tailscale.enabled"
            :color="tailscaleBadge.color"
            :label="tailscaleBadge.label"
            :icon="tailscaleBadge.busy ? 'i-lucide-loader-circle' : undefined"
            :ui="{ leadingIcon: 'size-3 animate-spin motion-reduce:animate-none' }"
            variant="subtle"
            class="shrink-0"
            data-testid="rex-tailscale-state"
          />
        </div>
        <p v-if="!status.tailscale.available" class="text-xs text-muted">
          Tailscale access is turned off on this server (<code class="font-mono">REX_GATEWAY_TAILSCALE</code>).
        </p>
        <template v-else>
          <form class="flex flex-wrap items-end gap-2" @submit.prevent="saveHostname">
            <UFormField label="Device name" class="min-w-0 flex-1" hint="Letters, digits and hyphens">
              <UInput
                v-model="hostnameDraft"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                data-testid="rex-tailscale-hostname"
                class="w-full font-mono"
              />
            </UFormField>
            <UButton
              v-if="status.tailscale.enabled && hostnameDraft.trim() && hostnameDraft.trim() !== status.tailscale.hostname"
              type="submit"
              size="sm"
              color="neutral"
              variant="outline"
              :loading="saving"
            >
              Rename
            </UButton>
          </form>

          <p v-if="status.tailscale.error" role="alert" class="text-xs text-error" data-testid="rex-tailscale-error">{{ status.tailscale.error }}</p>

          <!-- Signing in -->
          <div v-if="status.tailscale.enabled && status.tailscale.state !== 'running'" class="space-y-3">
            <div v-if="status.tailscale.authUrl" class="flex flex-wrap items-center gap-2">
              <UButton
                :to="status.tailscale.authUrl"
                target="_blank"
                rel="noopener noreferrer"
                size="sm"
                icon="i-lucide-log-in"
                data-testid="rex-tailscale-signin"
              >
                Sign in to Tailscale
              </UButton>
              <span class="text-xs text-muted">Opens Tailscale to add the device to your tailnet.</span>
            </div>
            <p v-else class="text-xs text-muted">Waiting for Tailscale…</p>
          </div>

          <!-- Auth key: before turning it on, or instead of the browser sign-in -->
          <form
            v-if="!status.tailscale.enabled || status.tailscale.state !== 'running'"
            class="flex flex-wrap items-end gap-2"
            @submit.prevent="useAuthKey"
          >
            <UFormField
              label="Auth key (optional)"
              class="min-w-0 flex-1"
              :hint="status.tailscale.enabled ? 'Enrolls the device without the sign-in' : 'Used when you turn Tailscale on'"
            >
              <UInput
                v-model="authKey"
                type="password"
                autocomplete="off"
                placeholder="tskey-auth-…"
                data-testid="rex-tailscale-authkey"
                class="w-full font-mono"
              />
            </UFormField>
            <UButton
              v-if="status.tailscale.enabled"
              type="submit"
              size="sm"
              color="neutral"
              variant="outline"
              :disabled="!authKey.trim()"
              :loading="saving"
            >
              Use key
            </UButton>
          </form>

          <!-- Connected -->
          <div v-if="status.tailscale.enabled && status.tailscale.state === 'running'" class="space-y-3">
            <p v-if="status.tailscale.owner" class="text-xs text-muted">
              Signed in as <span class="font-medium text-default" data-testid="rex-tailscale-owner">{{ status.tailscale.owner }}</span>
            </p>
            <template v-if="status.tailscale.url">
              <div class="space-y-1.5">
                <div class="text-xs font-medium text-default">Tailnet address</div>
                <div class="flex items-center gap-2">
                  <code :class="CODE" :title="status.tailscale.url" data-testid="rex-tailscale-url">{{ status.tailscale.url }}</code>
                  <UButton
                    size="sm"
                    color="neutral"
                    variant="ghost"
                    :icon="copied === 'ts-url' ? 'i-lucide-check' : 'i-lucide-copy'"
                    aria-label="Copy tailnet address"
                    @click="copy('ts-url', status.tailscale.url)"
                  />
                </div>
              </div>
              <div class="space-y-1.5">
                <div class="text-xs font-medium text-default">Add it to Rex on a device in your tailnet</div>
                <div class="flex items-center gap-2">
                  <code :class="CODE" :title="tailscaleCommand" data-testid="rex-tailscale-command">{{ tailscaleCommand }}</code>
                  <UButton
                    size="sm"
                    color="neutral"
                    variant="ghost"
                    :icon="copied === 'ts-command' ? 'i-lucide-check' : 'i-lucide-copy'"
                    aria-label="Copy Rex tailnet command"
                    @click="copy('ts-command', tailscaleCommand)"
                  />
                </div>
              </div>
            </template>
            <p v-else class="text-xs text-muted">Waiting for the device's HTTPS address…</p>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-xs text-muted">Your tailnet needs MagicDNS and HTTPS certificates turned on.</p>
            <UButton
              v-if="status.tailscale.enabled"
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-log-out"
              :disabled="saving"
              data-testid="rex-tailscale-logout"
              @click="onTailscaleLogout"
            >
              Sign out of Tailscale
            </UButton>
          </div>
        </template>
      </div>

      <!-- Terminal behaviour -->
      <fieldset :class="CARD" data-testid="rex-terminal-mode">
        <legend class="sr-only">Worker tabs</legend>
        <div class="space-y-1">
          <div class="text-sm font-medium text-default">Worker tabs</div>
          <p class="text-xs text-muted">How selecting, copying and scrolling work in a worker's tabs. Open tabs reconnect when you change it.</p>
        </div>
        <div class="grid gap-2 sm:grid-cols-2">
          <label
            v-for="m in TERMINAL_MODES"
            :key="m.value"
            class="flex cursor-pointer gap-3 rounded-md border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary"
            :class="status.terminalMode === m.value ? 'border-primary bg-primary/5' : 'border-default hover:bg-elevated/50'"
            :data-mode="m.value"
          >
            <input
              type="radio"
              name="rex-terminal-mode"
              class="mt-0.5 accent-[var(--ui-primary)]"
              :value="m.value"
              :checked="status.terminalMode === m.value"
              :disabled="saving"
              @change="onTerminalMode(m.value)"
            >
            <span class="min-w-0 space-y-0.5">
              <span class="block text-sm font-medium text-default">
                {{ m.label }}<UBadge v-if="m.value === 'native'" color="primary" variant="subtle" class="ms-2">recommended</UBadge>
              </span>
              <span class="block text-xs text-muted">{{ m.description }}</span>
            </span>
          </label>
        </div>
      </fieldset>

      <!-- New sessions -->
      <div :class="CARD" data-testid="rex-new-sessions">
        <USwitch
          :model-value="status.createWorkers"
          :disabled="saving"
          label="New sessions create workers"
          description="A session you create in Rex becomes a worker named after the session; its first tab opens the worker's main window."
          data-testid="rex-create-workers"
          @update:model-value="onCreateWorkers"
        />
        <UFormField v-if="status.createWorkers" label="Environment of these workers">
          <USelect
            :model-value="status.workerEnvironmentId ?? DEFAULT_ENV"
            :items="environmentItems"
            :disabled="saving"
            data-testid="rex-worker-environment"
            class="w-full sm:w-72"
            @update:model-value="onWorkerEnvironment"
          />
        </UFormField>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium text-default">How it works</div>
        <ul class="space-y-1.5 text-xs text-muted">
          <li class="flex gap-2">
            <UIcon name="i-lucide-server" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Every worker is one Rex session, in your worker order. Stopped workers show a status tab. Renaming a session renames its worker.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-terminal" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Every tmux window of a worker is one tab, kept in sync with the dashboard.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-plus" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Opening a new tab in a worker's session creates a new tmux window; a new session creates a new worker.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-x" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Closing a tab ends that tmux window (the main window stays). Closing a session keeps the worker.</span>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>
