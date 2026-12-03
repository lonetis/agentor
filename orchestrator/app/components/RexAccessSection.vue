<script setup lang="ts">
import { copyText } from '~/utils/clipboard';

/**
 * Account → Rex: access to the Rex terminal gateway — one ssh endpoint that
 * shows each of the user's workers as a Rex session and each tmux window as a
 * tab. Login uses the user's inbound SSH public key (Account → SSH), so the
 * section links there when none is saved.
 *
 * `enabled` (the user's own switch) decides what is shown; `gatewayStatus`
 * only describes the shared gateway container. While it is `starting`, the
 * status is polled every 2 s as long as the section is shown.
 */
const props = defineProps<{ active?: boolean }>();
const emit = defineEmits<{ navigate: [section: 'ssh'] }>();

const { status, loading, saving, error, refresh, poll, setEnabled } = useRex();
const toast = useToast();

const toggleError = ref('');
const copied = ref<'url' | 'command' | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

watch(() => props.active, (active) => {
  if (active) {
    toggleError.value = '';
    refresh();
  }
}, { immediate: true });

usePolling(poll, 2000, {
  enabled: () => !!props.active && status.value?.gatewayStatus === 'starting',
});

const hostsCommand = computed(() => (status.value?.sshUrl ? `rex hosts add agentor ${status.value.sshUrl}` : ''));

/** The badge renders `label` through its own prop, so its text is exactly the
 * label (no stray whitespace next to the spinner). */
const gatewayBadge = computed<{ label: string; color: 'success' | 'warning' | 'error' | 'neutral'; busy?: boolean }>(() => {
  const s = (status.value?.gatewayStatus || 'unknown').toLowerCase();
  if (s === 'running') return { label: 'Gateway running', color: 'success' };
  if (s === 'starting' || s === 'provisioning') return { label: 'Gateway starting', color: 'warning', busy: true };
  if (s === 'error' || s === 'failed') return { label: 'Gateway error', color: 'error' };
  return { label: `Gateway ${s}`, color: 'neutral' };
});

const KEY_HINT = 'The gateway signs you in with your SSH public key, and you have not saved one yet.';

/** What the server says is wrong or missing (`message`). Without one, a missing
 * public key is still pointed out before Rex is turned on. */
const notice = computed<{ text: string; tone: 'error' | 'warning'; needsKey: boolean } | null>(() => {
  const s = status.value;
  if (!s?.available) return null;
  const text = s.message || (s.hasSshKey ? '' : KEY_HINT);
  if (!text) return null;
  return {
    text,
    tone: s.enabled && s.gatewayStatus === 'error' ? 'error' : 'warning',
    needsKey: !s.hasSshKey,
  };
});

async function onToggle(value: boolean) {
  toggleError.value = '';
  try {
    await setEnabled(value);
  } catch (err) {
    toggleError.value = fetchErrorMessage(err, value ? 'Failed to enable Rex access' : 'Failed to disable Rex access');
  }
}

async function copy(kind: 'url' | 'command', text: string) {
  if (await copyText(text)) {
    copied.value = kind;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied.value = null), 1500);
    return;
  }
  toast.add({ title: 'Copy failed — select the text and copy it manually', color: 'error', icon: 'i-lucide-circle-alert' });
}
</script>

<template>
  <section class="space-y-4" data-testid="account-rex" aria-labelledby="rex-heading">
    <div class="space-y-1">
      <h3 id="rex-heading" class="text-sm font-semibold text-highlighted">Rex terminal gateway</h3>
      <p class="text-xs text-muted">
        Open all of your workers' terminals in the Rex app through one SSH endpoint.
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
      <div class="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-default p-4">
        <USwitch
          :model-value="status.enabled"
          :loading="saving"
          label="Enable Rex access"
          description="Creates your account on the gateway and keeps a Rex session per worker."
          data-testid="rex-enable"
          @update:model-value="onToggle"
        />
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
      <p v-if="toggleError" role="alert" class="text-sm text-error">{{ toggleError }}</p>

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

      <div v-if="status.enabled" class="space-y-3">
        <div class="space-y-1.5">
          <div class="text-xs font-medium text-default">SSH address</div>
          <div class="flex items-center gap-2">
            <code
              class="min-w-0 flex-1 truncate select-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
              :title="status.sshUrl"
              data-testid="rex-ssh-url"
            >{{ status.sshUrl }}</code>
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              :icon="copied === 'url' ? 'i-lucide-check' : 'i-lucide-copy'"
              aria-label="Copy SSH address"
              @click="copy('url', status.sshUrl)"
            />
          </div>
        </div>
        <div class="space-y-1.5">
          <div class="text-xs font-medium text-default">Add it to Rex on your computer</div>
          <div class="flex items-center gap-2">
            <code
              class="min-w-0 flex-1 truncate select-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
              :title="hostsCommand"
              data-testid="rex-hosts-command"
            >{{ hostsCommand }}</code>
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              :icon="copied === 'command' ? 'i-lucide-check' : 'i-lucide-copy'"
              aria-label="Copy Rex command"
              @click="copy('command', hostsCommand)"
            />
          </div>
        </div>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium text-default">How it works</div>
        <ul class="space-y-1.5 text-xs text-muted">
          <li class="flex gap-2">
            <UIcon name="i-lucide-server" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Every worker is one Rex session, in your worker order. Stopped workers show a status tab.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-terminal" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Every tmux window of a worker is one tab, kept in sync with the dashboard.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-plus" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Opening a new tab in a worker's session creates a new tmux window.</span>
          </li>
          <li class="flex gap-2">
            <UIcon name="i-lucide-x" class="mt-0.5 size-3.5 shrink-0 text-dimmed" />
            <span>Closing a tab ends that tmux window (the main window stays).</span>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>
