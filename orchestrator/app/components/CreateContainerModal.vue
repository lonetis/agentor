<script setup lang="ts">
import type { ContainerInfo, CreateContainerRequest, WorkerConfigDraft } from '~/types';
import { useDialogLabel } from '~/composables/useDialogLabel';
import { uploadWithProgress, UploadError } from '~/utils/xhr-upload';

// "New Worker": configure and create a worker, or restore one from an export
// bundle ("Import from bundle"). The modal performs the request itself and
// reports the new worker; the dashboard then opens its terminal.
const open = defineModel<boolean>('open', { default: false });

const emit = defineEmits<{
  created: [container: ContainerInfo];
  imported: [container: ContainerInfo];
  manageEnvironments: [];
  manageSshKeys: [];
  'after:leave': [];
}>();

const { titleId, content: dialogContent } = useDialogLabel();
const { defaultEnvironmentId, refresh: refreshEnvironments } = useEnvironments();
const { createContainer, refresh: refreshContainers } = useContainers();

type Mode = 'create' | 'import';
const mode = ref<Mode>('create');

// ─── Create ──────────────────────────────────────────────────────────────
function emptyDraft(): WorkerConfigDraft {
  return {
    displayName: '',
    environmentId: defaultEnvironmentId.value,
    repos: [],
    mounts: [],
    setupScript: '',
    initScript: '',
    sshKeyIds: [],
    gitSigningKeyId: null,
  };
}

const draft = reactive<WorkerConfigDraft>(emptyDraft());
const generatedName = ref('');
const creating = ref(false);
const createError = ref('');

// The default environment's id is only known once the list has loaded.
watch(defaultEnvironmentId, (id) => {
  if (id && !draft.environmentId) draft.environmentId = id;
}, { immediate: true });

watch(open, async (isOpen) => {
  if (!isOpen) return;
  createError.value = '';
  // Repo rows refetch their provider's list on first use after opening.
  useGitRepos().invalidate();
  void refreshEnvironments();
  try {
    const { displayName } = await $fetch<{ displayName: string }>('/api/containers/generate-name');
    generatedName.value = displayName;
  } catch (err) {
    // Not fatal: without a suggestion the server generates the name itself.
    console.warn('[new-worker] Could not fetch a name suggestion:', err);
    generatedName.value = '';
  }
});

const nameValid = computed(() => draft.displayName.trim().length <= 100);

function buildRequest(): CreateContainerRequest {
  // The worker's identity is a UUID minted by the server; the form only sets
  // the free-form label. Send the suggestion when the field is blank so the
  // worker keeps the name the user saw in the placeholder.
  const request: CreateContainerRequest = {};
  const displayName = draft.displayName.trim() || generatedName.value;
  if (displayName) request.displayName = displayName;
  if (draft.environmentId) request.environmentId = draft.environmentId;
  const repos = draft.repos
    .filter((r) => r.url.trim())
    .map((r) => ({ provider: r.provider, url: r.url.trim(), ...(r.branch?.trim() ? { branch: r.branch.trim() } : {}) }));
  if (repos.length) request.repos = repos;
  const mounts = draft.mounts
    .filter((m) => m.source.trim() && m.target.trim())
    .map((m) => ({ source: m.source.trim(), target: m.target.trim(), ...(m.readOnly ? { readOnly: true } : {}) }));
  if (mounts.length) request.mounts = mounts;
  if (draft.setupScript.trim()) request.setupScript = draft.setupScript.trim();
  if (draft.initScript.trim()) request.initScript = draft.initScript.trim();
  if (draft.sshKeyIds.length) {
    request.sshKeyIds = [...draft.sshKeyIds];
    if (draft.gitSigningKeyId && draft.sshKeyIds.includes(draft.gitSigningKeyId)) {
      request.gitSigningKeyId = draft.gitSigningKeyId;
    }
  }
  return request;
}

async function create() {
  if (creating.value || !nameValid.value) return;
  creating.value = true;
  createError.value = '';
  try {
    const container = await createContainer(buildRequest());
    emit('created', container);
    resetCreate();
    open.value = false;
  } catch (err) {
    // Keep the form so the user can fix the problem (e.g. an invalid mount).
    createError.value = fetchErrorMessage(err, 'The worker could not be created');
  } finally {
    creating.value = false;
  }
}

function resetCreate() {
  Object.assign(draft, emptyDraft());
  generatedName.value = '';
  createError.value = '';
}

// ─── Import from bundle ──────────────────────────────────────────────────
const importFiles = ref<File[]>([]);
const importName = ref('');
const importNameId = useId();
const importPhase = ref<'idle' | 'uploading' | 'restoring'>('idle');
const uploaded = ref(0);
const uploadTotal = ref(0);
const importError = ref('');
let importAbort: AbortController | null = null;

const importFile = computed(() => importFiles.value[0] ?? null);
const importing = computed(() => importPhase.value !== 'idle');
const uploadPercent = computed(() => (uploadTotal.value > 0 ? Math.min(100, Math.round((uploaded.value / uploadTotal.value) * 100)) : 0));

async function startImport() {
  const file = importFile.value;
  if (!file || importing.value) return;
  importError.value = '';
  uploaded.value = 0;
  uploadTotal.value = file.size;
  importPhase.value = 'uploading';
  importAbort = new AbortController();

  const name = importName.value.trim();
  const query = name ? `?displayName=${encodeURIComponent(name)}` : '';
  try {
    // The bundle is the raw request body (application/x-tar): the browser
    // streams the file, so a multi-GB export never sits in memory.
    const container = await uploadWithProgress<ContainerInfo>(`/api/containers/import${query}`, {
      body: file,
      headers: { 'Content-Type': 'application/x-tar' },
      signal: importAbort.signal,
      onProgress: ({ loaded, total }) => {
        uploaded.value = loaded;
        if (total) uploadTotal.value = total;
      },
      // The server restores volumes and the filesystem after the upload.
      onUploaded: () => { importPhase.value = 'restoring'; },
    });
    await refreshContainers();
    emit('imported', container);
    resetImport();
    open.value = false;
  } catch (err) {
    importError.value = err instanceof UploadError && err.aborted
      ? 'Import cancelled.'
      : fetchErrorMessage(err, 'The bundle could not be imported');
  } finally {
    importPhase.value = 'idle';
    importAbort = null;
  }
}

function cancelImportUpload() {
  importAbort?.abort();
}

function resetImport() {
  importFiles.value = [];
  importName.value = '';
  importError.value = '';
  uploaded.value = 0;
  uploadTotal.value = 0;
}

// ─── Modal ───────────────────────────────────────────────────────────────
const busy = computed(() => creating.value || importing.value);

const modeItems = computed(() => [
  { label: 'Create', value: 'create', icon: 'i-lucide-plus', slot: 'create' as const, disabled: busy.value && mode.value !== 'create' },
  { label: 'Import from bundle', value: 'import', icon: 'i-lucide-import', slot: 'import' as const, disabled: busy.value && mode.value !== 'import' },
]);

function cancel() {
  if (importPhase.value === 'uploading') {
    cancelImportUpload();
    return;
  }
  if (mode.value === 'create') resetCreate();
  else resetImport();
  open.value = false;
}

function onLeave() {
  // Next time the modal opens on the create form; an unsent create draft is
  // kept (closing to manage environments must not lose it).
  mode.value = 'create';
  importError.value = '';
  emit('after:leave');
}
</script>

<template>
  <UModal
    v-model:open="open"
    :dismissible="!busy"
    :ui="{ content: 'sm:max-w-3xl modal-sheet' }"
    :content="dialogContent"
    @after:leave="onLeave"
  >
    <template #content>
      <div class="modal-sheet-body max-h-[90vh] overflow-y-auto px-6 pt-6">
        <div class="mb-4">
          <h2 :id="titleId" class="text-lg font-semibold text-highlighted">New Worker</h2>
          <p class="mt-0.5 text-sm text-muted">Configure a new worker, or restore one from an export bundle.</p>
        </div>

        <UTabs
          v-model="mode"
          :items="modeItems"
          variant="link"
          size="sm"
          :unmount-on-hide="false"
          :ui="{ list: 'overflow-x-auto overflow-y-hidden', trigger: 'shrink-0', content: 'pt-5' }"
        >
          <template #create>
            <WorkerConfigForm
              v-model="draft"
              :name-placeholder="generatedName || 'Worker name'"
              compact
              @manage-environments="emit('manageEnvironments')"
              @manage-ssh-keys="emit('manageSshKeys')"
            />
            <p v-if="createError" role="alert" class="mt-4 rounded-md bg-error/10 px-3 py-2 text-sm text-error" data-testid="create-error">
              {{ createError }}
            </p>
          </template>

          <template #import>
            <div class="space-y-4">
              <p class="text-sm text-muted">
                Restore a worker from an export bundle (<code class="font-mono">.tar</code>). A new worker is created with the
                bundle's workspace, agent data, settings and port / domain mappings; its environment is reused or recreated.
              </p>

              <div>
                <span class="mb-1.5 block text-sm font-medium text-highlighted">Export bundle</span>
                <FileDropZone
                  v-model="importFiles"
                  :multiple="false"
                  :folders="false"
                  accept=".tar,application/x-tar,application/octet-stream"
                  label="Choose an export bundle"
                  title="Drop an export bundle (.tar) here"
                  input-test-id="import-file"
                  :disabled="importing"
                />
              </div>

              <div>
                <label :for="importNameId" class="mb-1.5 block text-sm font-medium text-highlighted">
                  Display name <span class="font-normal text-muted">(optional)</span>
                </label>
                <UInput
                  :id="importNameId"
                  v-model="importName"
                  class="w-full"
                  placeholder="Defaults to the exported worker's name"
                  :disabled="importing"
                  data-testid="import-name"
                />
              </div>

              <div v-if="importing" class="space-y-1.5" data-testid="import-progress">
                <UProgress
                  :model-value="importPhase === 'uploading' ? uploadPercent : null"
                  size="sm"
                  :aria-label="importPhase === 'uploading' ? 'Upload progress' : 'Restoring worker'"
                />
                <p class="text-xs text-muted" role="status">
                  <template v-if="importPhase === 'uploading'">
                    Uploading… {{ uploadPercent }}% ({{ formatBytes(uploaded) }} of {{ formatBytes(uploadTotal) }})
                  </template>
                  <template v-else>Upload complete — restoring the worker. This can take a few minutes for large bundles.</template>
                </p>
              </div>

              <p v-if="importError" role="alert" class="rounded-md bg-error/10 px-3 py-2 text-sm text-error" data-testid="import-error">
                {{ importError }}
              </p>
            </div>
          </template>
        </UTabs>

        <div class="modal-sheet-footer sticky bottom-0 z-10 -mx-6 mt-6 flex flex-wrap items-center gap-3 border-t border-default bg-default px-6 py-4">
          <UButton
            v-if="mode === 'create'"
            class="flex-1 justify-center sm:flex-none"
            icon="i-lucide-plus"
            :loading="creating"
            :disabled="!nameValid"
            @click="create"
          >
            Create
          </UButton>
          <UButton
            v-else
            class="flex-1 justify-center sm:flex-none"
            icon="i-lucide-import"
            :loading="importing"
            :disabled="!importFile"
            data-testid="import-submit"
            @click="startImport"
          >
            Import
          </UButton>
          <UButton
            color="neutral"
            variant="outline"
            :disabled="creating || importPhase === 'restoring'"
            @click="cancel"
          >
            {{ importPhase === 'uploading' ? 'Cancel upload' : 'Cancel' }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
