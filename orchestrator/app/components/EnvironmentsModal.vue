<script setup lang="ts">
import type { EnvironmentInfo } from '~/types';
import { useDialogLabel } from '~/composables/useDialogLabel';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  /** Open straight into this environment's editor (e.g. "Manage" next to a
   * worker's environment select). */
  focusEnvironmentId?: string | null;
}>();

const { titleId, content: dialogContent } = useDialogLabel();
const toast = useToast();
const { confirm } = useConfirm();
const { user, isAdmin } = useAuth();
const { containers } = useContainers();
const { archivedWorkers } = useArchivedWorkers();
const { environments, loaded, refresh, createEnvironment, updateEnvironment, deleteEnvironment, resetEnvironment } = useEnvironments();

const currentUserId = computed(() => (user.value as { id?: string } | undefined)?.id);

const editingId = ref<string | null>(null);
const creating = ref(false);
const saving = ref(false);
const editorError = ref('');
const busyId = ref<string | null>(null);
/** The open editor has unsaved changes (reported by EnvironmentEditor). */
const editorDirty = ref(false);

const editingEnvironment = computed(() =>
  editingId.value ? environments.value.find((e) => e.id === editingId.value) : undefined,
);
const showEditor = computed(() => creating.value || editingId.value !== null);

// ─── Permissions ─────────────────────────────────────────────────────────
// The default environment is editable by admins only and never deletable;
// custom environments by their owner (and admins, who see everyone's).
function canEdit(env: EnvironmentInfo): boolean {
  if (env.builtIn) return isAdmin.value;
  return isAdmin.value || env.userId === currentUserId.value;
}
function canDelete(env: EnvironmentInfo): boolean {
  return !env.builtIn && canEdit(env);
}
const editorReadOnly = computed(() => !!editingEnvironment.value && !canEdit(editingEnvironment.value));

// ─── Owner labels (admins see every user's environments) ─────────────────
const userNames = ref<Record<string, string>>({});

async function loadUserNames() {
  if (!isAdmin.value) return;
  try {
    const users = await $fetch<{ id: string; name: string; email: string }[]>('/api/users');
    userNames.value = Object.fromEntries(users.map((u) => [u.id, u.name || u.email]));
  } catch (err) {
    console.warn('[environments] Could not load user names:', err);
  }
}

function ownerLabel(env: EnvironmentInfo): string | undefined {
  if (env.builtIn || !env.userId || env.userId === currentUserId.value) return undefined;
  return userNames.value[env.userId] ?? 'another user';
}

// Default first, then your own, then other users' (admins) — each by name.
const sortedEnvironments = computed(() => {
  const rank = (e: EnvironmentInfo) => (e.builtIn ? 0 : e.userId === currentUserId.value ? 1 : 2);
  return [...environments.value].sort((a, b) =>
    rank(a) - rank(b)
    || (ownerLabel(a) ?? '').localeCompare(ownerLabel(b) ?? '')
    || a.name.localeCompare(b.name));
});

/** Workers (active and archived) assigned to this environment. */
function workersUsing(env: EnvironmentInfo): number {
  const uses = (w: { environmentId?: string | null }) => (w.environmentId ? w.environmentId === env.id : env.builtIn);
  return containers.value.filter(uses).length + archivedWorkers.value.filter(uses).length;
}

// ─── Navigation ──────────────────────────────────────────────────────────
function close() {
  open.value = false;
}

// A confirm dialog takes focus, which the (then non-dismissible) modal reports
// as another close attempt — ignore those while a question is open.
let confirming = false;

async function ask(options: Parameters<typeof confirm>[0]): Promise<boolean> {
  confirming = true;
  try {
    return await confirm(options);
  } finally {
    confirming = false;
  }
}

/** True when there is nothing to lose, or the user agreed to discard the edits. */
async function mayDiscardEdits(): Promise<boolean> {
  if (!showEditor.value || !editorDirty.value) return true;
  return ask({
    title: 'Discard unsaved changes?',
    description: creating.value
      ? 'The new environment has not been created.'
      : `Your changes to “${editingEnvironment.value?.name ?? 'this environment'}” have not been saved.`,
    confirmLabel: 'Discard',
    cancelLabel: 'Keep editing',
    color: 'warning',
  });
}

/** Escape, a click outside and Close: ask first when the editor has unsaved changes. */
async function requestClose() {
  if (saving.value || confirming) return;
  if (!(await mayDiscardEdits())) return;
  editorDirty.value = false;
  open.value = false;
}

/** "All environments" and Cancel: back to the list, asking first when needed. */
async function requestBackToList() {
  if (saving.value || confirming) return;
  if (await mayDiscardEdits()) backToList();
}

function startCreate() {
  editingId.value = null;
  editorError.value = '';
  creating.value = true;
}

function startEdit(id: string) {
  creating.value = false;
  editorError.value = '';
  editingId.value = id;
}

function backToList() {
  creating.value = false;
  editingId.value = null;
  editorError.value = '';
  editorDirty.value = false;
}

watch(open, async (isOpen) => {
  if (!isOpen) return;
  void loadUserNames();
  // Pick up environments changed elsewhere (another tab, an agent via MCP).
  await refresh();
  if (open.value && !showEditor.value && props.focusEnvironmentId
    && environments.value.some((e) => e.id === props.focusEnvironmentId)) {
    startEdit(props.focusEnvironmentId);
  }
});

function onAfterLeave() {
  backToList();
}

// ─── Actions ─────────────────────────────────────────────────────────────
async function handleSave(data: Partial<EnvironmentInfo>) {
  saving.value = true;
  editorError.value = '';
  try {
    if (editingId.value) {
      await updateEnvironment(editingId.value, data);
    } else {
      await createEnvironment(data);
    }
    backToList();
  } catch (err) {
    // Keep the editor open with the server's reason (e.g. an invalid memory limit).
    editorError.value = fetchErrorMessage(err, 'The environment could not be saved');
  } finally {
    saving.value = false;
  }
}

async function handleReset() {
  const env = editingEnvironment.value;
  if (!env?.builtIn) return;
  const ok = await ask({
    title: 'Reset the default environment?',
    description: 'All changes to the default environment are discarded and the values shipped with Agentor are restored. Workers pick this up on their next rebuild (scripts on their next start).',
    confirmLabel: 'Reset',
    color: 'warning',
    icon: 'i-lucide-rotate-ccw',
  });
  if (!ok) return;
  saving.value = true;
  editorError.value = '';
  try {
    await resetEnvironment(env.id);
    toast.add({ title: 'Default environment reset', color: 'success', icon: 'i-lucide-check' });
  } catch (err) {
    editorError.value = fetchErrorMessage(err, 'The default environment could not be reset');
  } finally {
    saving.value = false;
  }
}

async function handleDelete(env: EnvironmentInfo) {
  const used = workersUsing(env);
  const ok = await ask({
    title: `Delete environment “${env.name}”?`,
    description: used > 0
      ? `${used} worker${used === 1 ? ' uses' : 's use'} it. They are moved to the default environment: its platform access and exposed APIs apply at once, the rest on their next rebuild.`
      : 'No worker uses it. This cannot be undone.',
    confirmLabel: 'Delete',
  });
  if (!ok) return;
  busyId.value = env.id;
  try {
    // The server refuses (409) to delete an environment in use unless asked to
    // move its workers to the default — which the user just agreed to.
    await deleteEnvironment(env.id, used > 0);
    if (editingId.value === env.id) backToList();
  } catch (err) {
    console.warn('[environments] Delete failed:', err);
    toast.add({
      title: 'Delete failed',
      description: fetchErrorMessage(err, 'The environment could not be deleted'),
      color: 'error',
      icon: 'i-lucide-circle-alert',
    });
  } finally {
    busyId.value = null;
  }
}

const editorTitle = computed(() => {
  if (creating.value) return 'New environment';
  const env = editingEnvironment.value;
  if (!env) return '';
  return editorReadOnly.value ? env.name : `Edit ${env.name}`;
});
</script>

<template>
  <UModal
    v-model:open="open"
    :dismissible="!editorDirty"
    :ui="{ content: 'sm:max-w-4xl modal-sheet' }"
    :content="dialogContent"
    @close:prevent="requestClose"
    @after:leave="onAfterLeave"
  >
    <template #content>
      <div
        class="modal-sheet-body max-h-[90vh] overflow-y-auto px-6 pt-6"
        :class="showEditor ? '' : 'pb-6'"
      >
        <!-- Header -->
        <div class="mb-5 flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 :id="titleId" class="text-lg font-semibold text-highlighted">Environments</h2>
            <p v-if="!showEditor" class="mt-0.5 text-sm text-muted">
              Reusable worker configurations: resources, network, Docker, platform access, env vars and scripts.
            </p>
            <div v-else class="mt-1 flex min-w-0 items-center gap-2">
              <UButton
                size="xs"
                color="neutral"
                variant="link"
                icon="i-lucide-arrow-left"
                class="px-0"
                :disabled="saving"
                @click="requestBackToList"
              >
                All environments
              </UButton>
              <span class="text-dimmed" aria-hidden="true">/</span>
              <span class="truncate text-sm font-medium text-default">{{ editorTitle }}</span>
            </div>
          </div>
          <div v-if="!showEditor" class="flex shrink-0 gap-2">
            <UButton size="sm" icon="i-lucide-plus" @click="startCreate">New</UButton>
            <UButton size="sm" color="neutral" variant="ghost" @click="close">Close</UButton>
          </div>
        </div>

        <!-- Environment list -->
        <ul v-if="!showEditor" class="divide-y divide-default overflow-hidden rounded-lg border border-default" aria-label="Environments">
          <li
            v-for="env in sortedEnvironments"
            :key="env.id"
            class="flex items-center justify-between gap-3 px-4 py-3"
            data-testid="environment-row"
          >
            <div class="min-w-0">
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <span class="truncate text-sm font-medium text-highlighted">{{ env.name }}</span>
                <UBadge v-if="env.builtIn" color="primary" variant="subtle">Built-in</UBadge>
                <UBadge v-if="ownerLabel(env)" color="neutral" variant="subtle" icon="i-lucide-user">{{ ownerLabel(env) }}</UBadge>
              </div>
              <p class="mt-0.5 truncate text-xs text-muted">{{ environmentSummary(env) }}</p>
            </div>
            <div class="flex shrink-0 gap-1">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                :icon="canEdit(env) ? 'i-lucide-pencil' : 'i-lucide-eye'"
                @click="startEdit(env.id)"
              >
                {{ canEdit(env) ? 'Edit' : 'View' }}
              </UButton>
              <UButton
                v-if="canDelete(env)"
                size="sm"
                color="error"
                variant="ghost"
                icon="i-lucide-trash-2"
                :loading="busyId === env.id"
                @click="handleDelete(env)"
              >
                Delete
              </UButton>
            </div>
          </li>
          <li v-if="environments.length === 0" class="px-4 py-6 text-center text-sm text-muted">
            {{ loaded ? 'No environments.' : 'Loading environments…' }}
          </li>
        </ul>

        <!-- Inline editor (its action row is the sticky modal footer) -->
        <EnvironmentEditor
          v-else
          :key="editingId ?? 'new'"
          v-model:dirty="editorDirty"
          :environment="editingEnvironment"
          :read-only="editorReadOnly"
          :saving="saving"
          :error="editorError"
          :can-reset="isAdmin"
          :owner-label="editingEnvironment ? ownerLabel(editingEnvironment) : undefined"
          @save="handleSave"
          @cancel="requestBackToList"
          @reset="handleReset"
        />
      </div>
    </template>
  </UModal>
</template>
