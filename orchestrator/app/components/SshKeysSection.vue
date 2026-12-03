<script setup lang="ts">
import type { SshKeyInfo } from '~~/shared/types';
import { copyText } from '~/utils/clipboard';
import { sshKeyTypeLabel } from '~/utils/ssh-key';

/**
 * Account → SSH: the user's private key library. Keys are generated or
 * imported here and attached per worker (Worker Settings → SSH keys), where
 * they sign git commits and authenticate outbound ssh. The browser only ever
 * sees the public half.
 */
const props = defineProps<{ active?: boolean }>();

const { keys, loading, loaded, error, refresh, create, rename, remove } = useSshKeys();
const { confirm } = useConfirm();
const toast = useToast();

watch(() => props.active, (active) => {
  if (active) refresh();
}, { immediate: true });

// Mirrors the server rule (ssh-key-store.ts): the name becomes the key's file
// name inside workers, so it must be a safe, unique file name.
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
function nameProblem(raw: string, exceptId?: string): string {
  const name = raw.trim();
  if (!name) return 'Enter a name for the key';
  if (!NAME_RE.test(name)) return 'Use 1-64 letters, digits, ".", "_" or "-"';
  if (name.startsWith('.')) return 'The name must not start with "."';
  if (name.toLowerCase().endsWith('.pub')) return 'The name must not end with ".pub"';
  if (keys.value.some((k) => k.id !== exceptId && k.name.toLowerCase() === name.toLowerCase())) return `A key named "${name}" already exists`;
  return '';
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

// --- Generate / import form -------------------------------------------------

type FormMode = 'generate' | 'import';
const mode = ref<FormMode | null>(null);
const form = reactive({ name: '', privateKey: '', publicKey: '' });
const formError = ref('');
const submitting = ref(false);
/** The key just generated — its public half is shown so it can be added to GitHub/GitLab. */
const generated = ref<SshKeyInfo | null>(null);
const notice = ref('');
const actionError = ref('');

function openForm(next: FormMode) {
  mode.value = next;
  form.name = '';
  form.privateKey = '';
  form.publicKey = '';
  formError.value = '';
  notice.value = '';
  actionError.value = '';
  generated.value = null;
}

function closeForm() {
  mode.value = null;
  formError.value = '';
  // Never keep pasted private key material around longer than needed.
  form.privateKey = '';
}

async function submit() {
  formError.value = nameProblem(form.name);
  if (formError.value) return;
  const importing = mode.value === 'import';
  if (importing && !form.privateKey.trim()) {
    formError.value = 'Paste the private key to import';
    return;
  }
  submitting.value = true;
  try {
    const key = await create({
      name: form.name,
      privateKey: importing ? form.privateKey : undefined,
      publicKey: importing ? form.publicKey : undefined,
    });
    closeForm();
    if (importing) notice.value = `Imported "${key.name}"`;
    else generated.value = key;
  } catch (err) {
    formError.value = fetchErrorMessage(err, importing ? 'Failed to import the key' : 'Failed to generate a key');
  } finally {
    submitting.value = false;
  }
}

// --- Row actions ------------------------------------------------------------

const copiedId = ref<string | null>(null);
/** Row whose full public key is shown (toggled, or after a failed copy). */
const revealedId = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

async function copyPublicKey(key: SshKeyInfo) {
  if (await copyText(key.publicKey)) {
    copiedId.value = key.id;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copiedId.value = null), 1500);
    return;
  }
  revealedId.value = key.id;
  toast.add({ title: 'Copy failed — select the key and copy it manually', color: 'error', icon: 'i-lucide-circle-alert' });
}

function toggleReveal(key: SshKeyInfo) {
  revealedId.value = revealedId.value === key.id ? null : key.id;
}

const renamingId = ref<string | null>(null);
const renameValue = ref('');
const renameError = ref('');
const renameSaving = ref(false);

function startRename(key: SshKeyInfo) {
  renamingId.value = key.id;
  renameValue.value = key.name;
  renameError.value = '';
  nextTick(() => {
    document.querySelector<HTMLInputElement>(`[data-ssh-key-rename="${key.id}"] input`)?.select();
  });
}

function cancelRename() {
  renamingId.value = null;
  renameError.value = '';
}

async function commitRename(key: SshKeyInfo) {
  const name = renameValue.value.trim();
  if (name === key.name) {
    cancelRename();
    return;
  }
  const problem = nameProblem(name, key.id);
  if (problem) {
    renameError.value = problem;
    return;
  }
  renameSaving.value = true;
  try {
    await rename(key.id, name);
    if (generated.value?.id === key.id) generated.value = null;
    cancelRename();
  } catch (err) {
    renameError.value = fetchErrorMessage(err, 'Failed to rename the key');
  } finally {
    renameSaving.value = false;
  }
}

async function handleDelete(key: SshKeyInfo) {
  actionError.value = '';
  notice.value = '';
  const ok = await confirm({
    title: `Delete SSH key "${key.name}"?`,
    description:
      'It is detached from every worker that uses it and removed from running workers right away. '
      + 'Also remove its public key wherever you added it (GitHub, GitLab, servers).',
    confirmLabel: 'Delete',
    icon: 'i-lucide-trash-2',
  });
  if (!ok) return;
  try {
    await remove(key.id);
    if (generated.value?.id === key.id) generated.value = null;
    notice.value = `Deleted "${key.name}"`;
  } catch (err) {
    actionError.value = fetchErrorMessage(err, 'Failed to delete the key');
  }
}
</script>

<template>
  <section class="space-y-4" data-testid="ssh-keys-section" aria-labelledby="ssh-keys-heading">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 flex-1 basis-64 space-y-1">
        <h3 id="ssh-keys-heading" class="text-sm font-semibold text-highlighted">SSH keys</h3>
        <p class="text-xs text-muted">
          Key pairs your workers use to sign git commits and to connect to other servers over SSH. Attach a key to a
          worker in its settings. Private keys stay on the server and only reach the workers they are attached to.
        </p>
      </div>
      <div class="flex shrink-0 gap-2">
        <UButton size="sm" icon="i-lucide-sparkles" data-testid="ssh-key-generate" @click="openForm('generate')">
          Generate key
        </UButton>
        <UButton
          size="sm"
          color="neutral"
          variant="outline"
          icon="i-lucide-file-key"
          data-testid="ssh-key-import"
          @click="openForm('import')"
        >
          Import key
        </UButton>
      </div>
    </div>

    <!-- Generate / import form -->
    <form
      v-if="mode"
      class="space-y-3 rounded-lg border border-default bg-elevated/40 p-4"
      data-testid="ssh-key-form"
      @submit.prevent="submit"
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ mode === 'generate' ? 'Generate an Ed25519 key' : 'Import an existing key' }}
      </h4>
      <UFormField
        label="Name"
        required
        help="Letters, digits, '.', '_' and '-'. Workers see the key as /run/agentor/ssh/<name>."
      >
        <UInput
          v-model="form.name"
          placeholder="e.g. github"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full"
          data-testid="ssh-key-name-input"
        />
      </UFormField>
      <template v-if="mode === 'import'">
        <UFormField
          label="Private key"
          required
          help="Unencrypted OpenSSH or PEM key (Ed25519, ECDSA or RSA). Passphrase-protected keys are not supported."
        >
          <UTextarea
            v-model="form.privateKey"
            :rows="7"
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="w-full"
            :ui="{ base: 'w-full font-mono text-xs' }"
            data-testid="ssh-key-private-input"
          />
        </UFormField>
        <UFormField label="Public key" help="Optional. When given, it must belong to the private key.">
          <UInput
            v-model="form.publicKey"
            placeholder="ssh-ed25519 AAAA…"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="w-full"
            :ui="{ base: 'font-mono text-xs' }"
            data-testid="ssh-key-public-input"
          />
        </UFormField>
      </template>
      <p v-if="formError" role="alert" class="text-sm text-error" data-testid="ssh-key-error">{{ formError }}</p>
      <div class="flex justify-end gap-2">
        <UButton size="sm" color="neutral" variant="ghost" @click="closeForm">Cancel</UButton>
        <UButton type="submit" size="sm" :loading="submitting" data-testid="ssh-key-submit">
          {{ mode === 'generate' ? 'Generate' : 'Import' }}
        </UButton>
      </div>
    </form>

    <!-- Public half of a freshly generated key -->
    <div
      v-if="generated"
      class="space-y-2 rounded-lg border border-success/40 bg-success/5 p-4"
      role="status"
      data-testid="ssh-key-generated"
    >
      <div class="flex items-start gap-2">
        <UIcon name="i-lucide-circle-check" class="mt-0.5 size-4 shrink-0 text-success" />
        <div class="min-w-0 flex-1 space-y-1">
          <p class="text-sm font-medium text-highlighted">Key "{{ generated.name }}" generated</p>
          <p class="text-xs text-muted">
            Add this public key to GitHub or GitLab as an authentication and/or signing key (or to a server's
            <code class="font-mono">~/.ssh/authorized_keys</code>), then attach the key to workers in their settings.
          </p>
        </div>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          aria-label="Dismiss"
          @click="generated = null"
        />
      </div>
      <div class="flex items-start gap-2">
        <code
          class="min-w-0 flex-1 select-all break-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
          data-testid="ssh-key-new-public"
        >{{ generated.publicKey }}</code>
        <UButton
          size="sm"
          color="neutral"
          variant="outline"
          :icon="copiedId === generated.id ? 'i-lucide-check' : 'i-lucide-copy'"
          @click="copyPublicKey(generated)"
        >
          Copy
        </UButton>
      </div>
    </div>

    <p v-if="notice" role="status" class="text-sm text-success">{{ notice }}</p>
    <p v-if="actionError" role="alert" class="text-sm text-error">{{ actionError }}</p>

    <!-- Key list -->
    <div v-if="loading && !loaded" class="flex items-center gap-2 text-sm text-muted">
      <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
      Loading SSH keys…
    </div>
    <div
      v-else-if="error && !loaded"
      role="alert"
      class="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 bg-error/5 p-3 text-sm text-error"
    >
      <UIcon name="i-lucide-circle-alert" class="size-4 shrink-0" />
      <span class="min-w-0 flex-1">{{ error }}</span>
      <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="refresh()">Retry</UButton>
    </div>
    <div
      v-else-if="keys.length === 0"
      class="rounded-lg border border-dashed border-default p-6 text-center"
      data-testid="ssh-keys-empty"
    >
      <UIcon name="i-lucide-key-round" class="mx-auto size-6 text-dimmed" />
      <p class="mt-2 text-sm text-default">No SSH keys yet</p>
      <p class="mt-1 text-xs text-muted">Generate a new key, or import one you already use.</p>
    </div>
    <ul v-else class="divide-y divide-default overflow-hidden rounded-lg border border-default">
      <li
        v-for="key in keys"
        :key="key.id"
        class="space-y-2 px-3 py-2.5"
        data-testid="ssh-key-row"
        :data-ssh-key-name="key.name"
      >
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <UIcon name="i-lucide-key-round" class="size-4 shrink-0 text-muted" />
          <div class="min-w-0 flex-1 basis-48">
            <form
              v-if="renamingId === key.id"
              class="flex items-center gap-2"
              :data-ssh-key-rename="key.id"
              @submit.prevent="commitRename(key)"
            >
              <UInput
                v-model="renameValue"
                size="sm"
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                class="min-w-0 flex-1"
                :aria-label="`New name for ${key.name}`"
                data-testid="ssh-key-rename-input"
                @keydown.escape.stop.prevent="cancelRename"
              />
              <UButton type="submit" size="xs" :loading="renameSaving">Save</UButton>
              <UButton size="xs" color="neutral" variant="ghost" @click="cancelRename">Cancel</UButton>
            </form>
            <div v-else class="flex min-w-0 items-center gap-2">
              <span class="truncate text-sm font-medium text-highlighted" :title="key.name">{{ key.name }}</span>
              <UBadge color="neutral" variant="subtle" class="shrink-0">{{ sshKeyTypeLabel(key.keyType) }}</UBadge>
            </div>
            <div class="mt-0.5 flex min-w-0 flex-wrap gap-x-3 text-xs text-muted">
              <span class="truncate font-mono" :title="key.fingerprint" data-testid="ssh-key-fingerprint">{{ key.fingerprint }}</span>
              <span class="shrink-0">Added {{ formatDate(key.createdAt) }}</span>
            </div>
            <p v-if="renamingId === key.id && renameError" role="alert" class="mt-1 text-xs text-error">{{ renameError }}</p>
          </div>
          <div v-if="renamingId !== key.id" class="ms-auto flex shrink-0 items-center gap-0.5">
            <UTooltip :text="copiedId === key.id ? 'Copied' : 'Copy public key'">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                :icon="copiedId === key.id ? 'i-lucide-check' : 'i-lucide-copy'"
                :aria-label="`Copy public key of ${key.name}`"
                @click="copyPublicKey(key)"
              />
            </UTooltip>
            <UTooltip :text="revealedId === key.id ? 'Hide public key' : 'Show public key'">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                :icon="revealedId === key.id ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                :aria-label="`${revealedId === key.id ? 'Hide' : 'Show'} public key of ${key.name}`"
                :aria-expanded="revealedId === key.id"
                @click="toggleReveal(key)"
              />
            </UTooltip>
            <UTooltip text="Rename">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-pencil"
                :aria-label="`Rename ${key.name}`"
                @click="startRename(key)"
              />
            </UTooltip>
            <UTooltip text="Delete">
              <UButton
                size="sm"
                color="error"
                variant="ghost"
                icon="i-lucide-trash-2"
                :aria-label="`Delete ${key.name}`"
                @click="handleDelete(key)"
              />
            </UTooltip>
          </div>
        </div>
        <code
          v-if="revealedId === key.id"
          class="block select-all break-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
          data-testid="ssh-key-public"
        >{{ key.publicKey }}</code>
      </li>
    </ul>
  </section>
</template>
