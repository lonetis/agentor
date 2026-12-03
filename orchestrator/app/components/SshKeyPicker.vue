<script setup lang="ts">
import { sshKeyTypeLabel } from '~/utils/ssh-key';

// Picks which of the signed-in user's SSH keys a worker gets (written to
// /run/agentor/ssh/<name> inside it) and which of those signs git commits.
// The key library itself is managed in Account → SSH (`manageSshKeys`).
const keyIds = defineModel<string[]>('keyIds', { required: true });
const signingKeyId = defineModel<string | null>('signingKeyId', { default: null });

const props = defineProps<{
  /** Shown instead of the picker when the keys cannot be changed here — e.g.
   * an admin looking at another user's worker (attached keys must belong to
   * the worker's owner). */
  disabledReason?: string;
}>();

const emit = defineEmits<{
  manageSshKeys: [];
}>();

const { keys, loading, loaded, error, refresh, ready } = useSshKeys();

onMounted(() => {
  if (!props.disabledReason) void ready();
});

const signingId = useId();

// Select items need a non-empty value, so "no signing key" is a sentinel.
const NONE = '__none__';

const attached = computed(() => new Set(keyIds.value));

/** Attached ids that are not in the user's library (another owner's keys, or
 * a key deleted since) — counted so the user knows they are there. */
const foreignCount = computed(() => keyIds.value.filter((id) => !keys.value.some((k) => k.id === id)).length);

function toggle(id: string, checked: boolean) {
  const rest = keyIds.value.filter((k) => k !== id);
  keyIds.value = checked ? [...rest, id] : rest;
  // A signing key must stay attached.
  if (!checked && signingKeyId.value === id) signingKeyId.value = null;
}

const signingItems = computed(() => [
  { label: 'None', value: NONE },
  ...keys.value.filter((k) => attached.value.has(k.id)).map((k) => ({ label: k.name, value: k.id })),
]);

const signingModel = computed<string>({
  get: () => (signingKeyId.value && attached.value.has(signingKeyId.value) ? signingKeyId.value : NONE),
  set: (value) => {
    signingKeyId.value = value === NONE ? null : value;
  },
});

const hasAttachedLibraryKey = computed(() => keys.value.some((k) => attached.value.has(k.id)));
</script>

<template>
  <div class="space-y-3" data-testid="ssh-key-picker">
    <p v-if="disabledReason" class="flex items-start gap-2 rounded-md bg-elevated px-3 py-2 text-xs text-muted">
      <UIcon name="i-lucide-info" class="size-4 shrink-0 text-dimmed" />
      <span>
        {{ disabledReason }}
        <template v-if="keyIds.length"> {{ keyIds.length }} key{{ keyIds.length === 1 ? ' is' : 's are' }} attached.</template>
      </span>
    </p>

    <template v-else>
      <div v-if="loading && !loaded" class="flex items-center gap-2 text-xs text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading your SSH keys…
      </div>

      <UAlert
        v-else-if="error && !loaded"
        color="error"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        title="Couldn't load your SSH keys"
        :description="error"
        :actions="[{ label: 'Retry', color: 'error', variant: 'outline', size: 'xs', onClick: () => { void refresh(); } }]"
        role="alert"
      />

      <div
        v-else-if="keys.length === 0"
        class="rounded-md border border-dashed border-default px-4 py-5 text-center"
      >
        <UIcon name="i-lucide-key-round" class="mx-auto mb-1.5 size-5 text-dimmed" />
        <p class="text-sm text-default">You have no SSH keys yet.</p>
        <p class="mt-0.5 text-xs text-muted">Generate or import one in your account, then attach it here.</p>
        <UButton class="mt-3" size="sm" variant="soft" icon="i-lucide-plus" @click="emit('manageSshKeys')">
          Add an SSH key
        </UButton>
      </div>

      <template v-else>
        <div class="space-y-2" role="group" aria-label="Attached SSH keys">
          <UCheckbox
            v-for="key in keys"
            :key="key.id"
            :model-value="attached.has(key.id)"
            variant="card"
            class="w-full"
            :ui="{ root: 'w-full', wrapper: 'min-w-0 flex-1' }"
            @update:model-value="toggle(key.id, $event === true)"
          >
            <template #label>
              <span class="flex min-w-0 flex-wrap items-center gap-2">
                <span class="truncate font-medium text-highlighted">{{ key.name }}</span>
                <UBadge color="neutral" variant="subtle">{{ sshKeyTypeLabel(key.keyType) }}</UBadge>
                <UBadge v-if="signingKeyId === key.id && attached.has(key.id)" color="primary" variant="subtle" icon="i-lucide-signature">
                  signs commits
                </UBadge>
              </span>
            </template>
            <template #description>
              <span class="block truncate font-mono text-xs text-muted" :title="key.fingerprint">{{ key.fingerprint }}</span>
            </template>
          </UCheckbox>
        </div>

        <p v-if="foreignCount" class="text-xs text-muted">
          {{ foreignCount }} attached key{{ foreignCount === 1 ? ' is' : 's are' }} not in your account (deleted, or owned by another user).
        </p>

        <div>
          <label :for="signingId" class="text-sm font-medium text-highlighted">Git signing key</label>
          <p class="mt-0.5 mb-1.5 text-xs text-muted">
            Signs every commit and tag made in the worker (<code class="font-mono">gpg.format ssh</code>). Add the key's public half to GitHub or GitLab as a signing key so commits show as verified.
          </p>
          <USelect
            :id="signingId"
            v-model="signingModel"
            :items="signingItems"
            :disabled="!hasAttachedLibraryKey"
            class="w-full sm:w-72"
          />
        </div>

        <UButton
          size="xs"
          color="neutral"
          variant="link"
          icon="i-lucide-key-round"
          class="px-0"
          @click="emit('manageSshKeys')"
        >
          Manage SSH keys
        </UButton>
      </template>
    </template>
  </div>
</template>
