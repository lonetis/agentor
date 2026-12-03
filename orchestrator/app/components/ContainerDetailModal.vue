<script setup lang="ts">
import type {
  AppInstanceInfo,
  ContainerInfo,
  DomainMapping,
  MountConfig,
  PortMapping,
  RepoConfig,
  UpdateContainerSettingsRequest,
  WorkerConfigDraft,
  WorkerConfigSection,
} from '~/types';
import type { BadgeColor } from '~/utils/worker';

// Worker Settings: the editable configuration (WorkerConfigForm, one tab per
// section) plus read-only details. Settings take effect in three tiers — live
// (name, SSH keys), next start (scripts), rebuild (environment, repos,
// mounts) — and the footer only offers "Save & Rebuild" when a rebuild-tier
// field changed.
//
// The draft is compared with a `baseline`: the server's values, kept in step
// with the polled worker. A field the user has not touched follows the server
// (workers change their own scripts, name and repos through the agentor CLI,
// worker-self settings or MCP), so Save only ever sends the user's own edits.
// Saving waits for the server and keeps the dialog — and every edit — open
// when the save is rejected.
const props = defineProps<{
  container: ContainerInfo;
  /** @deprecated derived from the status; kept so older callers still type-check. */
  statusColor?: BadgeColor;
}>();

const emit = defineEmits<{
  /** The caller closes this modal and opens the Environments / Account modal;
   * the draft is kept for the way back. */
  manageEnvironments: [];
  manageSshKeys: [];
}>();

const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();
const { confirm } = useConfirm();
const toast = useToast();
const actions = useWorkerActions();
const { user } = useAuth();
const { defaultEnvironmentId, findEnvironment } = useEnvironments();
const { keys: sshKeys, loaded: sshKeysLoaded } = useSshKeys();

const label = computed(() => workerLabel(props.container));
const badgeColor = computed(() => props.statusColor ?? workerStatusColor(props.container.status));
const assignedEnvironmentId = computed(() => props.container.environmentId || defaultEnvironmentId.value);

// ─── Form ────────────────────────────────────────────────────────────────
type FieldKey = keyof WorkerConfigDraft;

const FIELDS: FieldKey[] = ['displayName', 'environmentId', 'setupScript', 'initScript', 'repos', 'mounts', 'sshKeyIds', 'gitSigningKeyId'];
const FIELD_LABELS: Record<FieldKey, string> = {
  displayName: 'Display name',
  environmentId: 'Environment',
  setupScript: 'Setup script',
  initScript: 'Init script',
  repos: 'Repositories',
  mounts: 'Volume mounts',
  sshKeyIds: 'SSH keys',
  gitSigningKeyId: 'Git signing key',
};

function cleanRepos(repos: RepoConfig[] | undefined): RepoConfig[] {
  return (repos ?? [])
    .filter((r) => r.url?.trim())
    .map((r) => ({ provider: r.provider, url: r.url.trim(), ...(r.branch?.trim() ? { branch: r.branch.trim() } : {}) }));
}
function cleanMounts(mounts: MountConfig[] | undefined): MountConfig[] {
  return (mounts ?? [])
    .filter((m) => m.source?.trim() && m.target?.trim())
    .map((m) => ({ source: m.source.trim(), target: m.target.trim(), ...(m.readOnly ? { readOnly: true } : {}) }));
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Do two configurations agree on one field (as the server would store it)? */
function sameField(key: FieldKey, a: WorkerConfigDraft, b: WorkerConfigDraft): boolean {
  switch (key) {
    case 'displayName': return a.displayName.trim() === b.displayName.trim();
    case 'environmentId': return (a.environmentId || '') === (b.environmentId || '');
    case 'setupScript': return a.setupScript.trim() === b.setupScript.trim();
    case 'initScript': return a.initScript.trim() === b.initScript.trim();
    case 'repos': return sameJson(cleanRepos(a.repos), cleanRepos(b.repos));
    case 'mounts': return sameJson(cleanMounts(a.mounts), cleanMounts(b.mounts));
    case 'sshKeyIds': return sameSet(a.sshKeyIds, b.sshKeyIds);
    case 'gitSigningKeyId': return (a.gitSigningKeyId ?? null) === (b.gitSigningKeyId ?? null);
  }
}

/** Copy one field (deeply — the form edits rows in place). */
function copyField(key: FieldKey, from: WorkerConfigDraft, to: WorkerConfigDraft) {
  switch (key) {
    case 'repos': to.repos = from.repos.map((r) => ({ ...r })); break;
    case 'mounts': to.mounts = from.mounts.map((m) => ({ ...m })); break;
    case 'sshKeyIds': to.sshKeyIds = [...from.sshKeyIds]; break;
    case 'displayName': to.displayName = from.displayName; break;
    case 'environmentId': to.environmentId = from.environmentId; break;
    case 'setupScript': to.setupScript = from.setupScript; break;
    case 'initScript': to.initScript = from.initScript; break;
    case 'gitSigningKeyId': to.gitSigningKeyId = from.gitSigningKeyId; break;
  }
}

/** The worker's saved settings as a form draft. Recomputed on every poll. */
const liveConfig = computed<WorkerConfigDraft>(() => {
  const c = props.container;
  return {
    displayName: c.displayName || '',
    environmentId: assignedEnvironmentId.value,
    repos: (c.repos ?? []).map((r) => ({ ...r, branch: r.branch ?? '' })),
    mounts: (c.mounts ?? []).map((m) => ({ ...m })),
    setupScript: c.setupScript ?? '',
    initScript: c.initScript ?? '',
    sshKeyIds: [...(c.sshKeyIds ?? [])],
    gitSigningKeyId: c.gitSigningKeyId ?? null,
  };
});

/** What the user edits. */
const draft = reactive<WorkerConfigDraft>(structuredClone(toRaw(liveConfig.value)));
/** The server's values the draft is compared with (dirty = differs). */
const baseline = reactive<WorkerConfigDraft>(structuredClone(toRaw(liveConfig.value)));
/** Fields the server changed while the user had their own edit of them. */
const changedElsewhere = reactive(new Set<FieldKey>());

function resetForm() {
  for (const key of FIELDS) {
    copyField(key, liveConfig.value, draft);
    copyField(key, liveConfig.value, baseline);
  }
  changedElsewhere.clear();
}

// Keep the baseline on the server's values. An untouched field adopts the new
// value (so it never turns dirty, and Save never writes the old value back);
// an edited one keeps the user's version and is flagged as changed elsewhere.
// Also completes the default environment once the environment list arrived.
watch(liveConfig, (next) => {
  for (const key of FIELDS) {
    if (sameField(key, next, baseline)) continue;
    if (sameField(key, draft, baseline)) copyField(key, next, draft);
    else if (!sameField(key, draft, next)) changedElsewhere.add(key);
    copyField(key, next, baseline);
  }
});

// ─── Dirty tracking (per tier) ───────────────────────────────────────────
const isDirty = (key: FieldKey) => !sameField(key, draft, baseline);

const nameDirty = computed(() => !!draft.displayName.trim() && isDirty('displayName'));
const sshDirty = computed(() => isDirty('sshKeyIds'));
const signingDirty = computed(() => isDirty('gitSigningKeyId'));
const setupDirty = computed(() => isDirty('setupScript'));
const initDirty = computed(() => isDirty('initScript'));
const envDirty = computed(() => !!draft.environmentId && isDirty('environmentId'));
const reposDirty = computed(() => isDirty('repos'));
const mountsDirty = computed(() => isDirty('mounts'));

const liveDirty = computed(() => nameDirty.value || sshDirty.value || signingDirty.value);
const startDirty = computed(() => setupDirty.value || initDirty.value);
const rebuildDirty = computed(() => envDirty.value || reposDirty.value || mountsDirty.value);
const anyDirty = computed(() => liveDirty.value || startDirty.value || rebuildDirty.value);

/** Edited fields that someone else changed meanwhile — saving overwrites those. */
const conflicts = computed(() => FIELDS.filter((key) => changedElsewhere.has(key) && isDirty(key)).map((key) => FIELD_LABELS[key]));

const nameValid = computed(() => {
  const name = draft.displayName.trim();
  return name.length > 0 && name.length <= 100;
});
const saving = ref(false);
const saveError = ref('');
const canSave = computed(() => anyDirty.value && nameValid.value && !saving.value);

const ownerIsMe = computed(() => props.container.userId === (user.value as { id?: string } | undefined)?.id);

/** Attached SSH key ids to save: keys deleted since the worker was loaded
 * would make the server reject the whole save, so only ids still in the
 * user's library are sent (another owner's keys cannot be edited here). */
function sshKeyIdsToSave(): string[] {
  if (!ownerIsMe.value || !sshKeysLoaded.value) return [...draft.sshKeyIds];
  return draft.sshKeyIds.filter((id) => sshKeys.value.some((k) => k.id === id));
}

/** Only the changed fields — the server leaves the rest untouched. */
function buildPatch(): UpdateContainerSettingsRequest {
  const patch: UpdateContainerSettingsRequest = {};
  if (nameDirty.value) patch.displayName = draft.displayName.trim();
  if (envDirty.value) patch.environmentId = draft.environmentId;
  if (setupDirty.value) patch.setupScript = draft.setupScript.trim();
  if (initDirty.value) patch.initScript = draft.initScript.trim();
  if (reposDirty.value) patch.repos = cleanRepos(draft.repos);
  if (mountsDirty.value) patch.mounts = cleanMounts(draft.mounts);
  if (sshDirty.value || signingDirty.value) {
    const keyIds = sshKeyIdsToSave();
    patch.sshKeyIds = keyIds;
    patch.gitSigningKeyId = draft.gitSigningKeyId && keyIds.includes(draft.gitSigningKeyId) ? draft.gitSigningKeyId : null;
  }
  return patch;
}

// A Manage link (environments, SSH keys) closes the dialog for a round-trip
// to another modal; the next open picks the draft up again instead of
// resetting it (like New Worker). Also set when a save fails after the dialog
// was closed, so the edits are not lost.
let keepDraftOnReopen = false;
/** The dialog reopened with unsaved edits from before. */
const restoredDraft = ref(false);

async function save(rebuild: boolean) {
  if (!canSave.value) return;
  saving.value = true;
  saveError.value = '';
  const result = await actions.updateSettings(props.container.id, buildPatch(), rebuild);
  saving.value = false;
  if (!result.ok) {
    if (open.value) {
      saveError.value = result.error;
    } else {
      keepDraftOnReopen = true;
      toast.add({ title: 'Save settings failed', description: result.error, color: 'error', icon: 'i-lucide-circle-alert' });
    }
    return;
  }
  restoredDraft.value = false;
  open.value = false;
}

// ─── Confirmations from inside the dialog ────────────────────────────────
// A confirm dialog takes focus, which this (non-dismissible) modal reports as
// another close attempt — ignore those while a question is open.
let confirming = false;

async function ask(options: Parameters<typeof confirm>[0]): Promise<boolean> {
  confirming = true;
  try {
    return await confirm(options);
  } finally {
    confirming = false;
  }
}

/** "Rebuild now" in the pending banner: with unsaved edits it offers to save
 * them first, so the rebuild does not silently drop them. */
async function rebuildNow() {
  if (saving.value || confirming) return;
  if (anyDirty.value) {
    if (!nameValid.value) {
      saveError.value = 'The display name must be 1–100 characters before the changes can be saved.';
      return;
    }
    const saveFirst = await ask({
      title: 'Save your changes and rebuild?',
      description: `“${label.value}” has unsaved changes. The rebuild applies the saved settings, so your changes are saved first.`,
      confirmLabel: 'Save & Rebuild',
      cancelLabel: 'Keep editing',
      color: 'warning',
      icon: 'i-lucide-hammer',
    });
    if (saveFirst) await save(true);
    return;
  }
  open.value = false;
  void actions.rebuild(props.container.id);
}

function manage(target: 'environments' | 'ssh') {
  keepDraftOnReopen = true;
  if (target === 'environments') emit('manageEnvironments');
  else emit('manageSshKeys');
}

// ─── Closing with unsaved changes ────────────────────────────────────────
async function requestClose() {
  if (saving.value || confirming) return;
  if (!anyDirty.value) {
    open.value = false;
    return;
  }
  const discard = await ask({
    title: 'Discard unsaved changes?',
    description: `Your changes to “${label.value}” have not been saved.`,
    confirmLabel: 'Discard',
    cancelLabel: 'Keep editing',
    color: 'warning',
  });
  if (discard) {
    resetForm();
    open.value = false;
  }
}

// ─── Tabs ────────────────────────────────────────────────────────────────
type TabValue = 'general' | 'scripts' | 'repos' | 'ssh' | 'info';
const activeTab = ref<TabValue>('general');

const tabSections: Record<Exclude<TabValue, 'info'>, WorkerConfigSection[]> = {
  general: ['general'],
  scripts: ['scripts'],
  repos: ['repos', 'mounts'],
  ssh: ['ssh'],
};

const tabItems = computed(() => [
  { label: 'General', value: 'general', icon: 'i-lucide-sliders-horizontal', slot: 'general' as const, dirty: nameDirty.value || envDirty.value },
  { label: 'Scripts', value: 'scripts', icon: 'i-lucide-file-code', slot: 'scripts' as const, dirty: startDirty.value },
  { label: 'Repos & mounts', value: 'repos', icon: 'i-lucide-git-branch', slot: 'repos' as const, dirty: reposDirty.value || mountsDirty.value },
  { label: 'SSH keys', value: 'ssh', icon: 'i-lucide-key-round', slot: 'ssh' as const, dirty: sshDirty.value || signingDirty.value },
  { label: 'Info', value: 'info', icon: 'i-lucide-info', slot: 'info' as const, dirty: false },
]);

// ─── Read-only details ───────────────────────────────────────────────────
const portMappings = ref<PortMapping[]>([]);
const domainMappings = ref<DomainMapping[]>([]);
const appInstances = ref<AppInstanceInfo[]>([]);
const detailsLoading = ref(false);
const detailsError = ref('');

// Reloaded on every open so the info reflects mappings / apps changed since;
// responses superseded by a newer load are dropped.
let detailsLoad = 0;

async function loadDetails() {
  const load = ++detailsLoad;
  const { id, containerName, status } = props.container;
  const isCurrent = () => load === detailsLoad;
  detailsLoading.value = true;
  detailsError.value = '';
  const failures: string[] = [];

  const fetches: Promise<void>[] = [
    $fetch<PortMapping[]>('/api/port-mappings')
      .then((all) => { if (isCurrent()) portMappings.value = all.filter((m) => m.containerName === containerName); })
      .catch((err) => { failures.push('port mappings'); console.warn('[worker-settings] could not load port mappings', err); }),
    $fetch<DomainMapping[]>('/api/domain-mappings')
      .then((all) => { if (isCurrent()) domainMappings.value = all.filter((m) => m.containerName === containerName); })
      .catch((err) => { failures.push('domain mappings'); console.warn('[worker-settings] could not load domain mappings', err); }),
  ];

  if (status === 'running') {
    fetches.push(
      $fetch<AppInstanceInfo[]>(`/api/containers/${id}/apps`)
        .then((apps) => { if (isCurrent()) appInstances.value = apps; })
        .catch((err) => { failures.push('apps'); console.warn('[worker-settings] could not load app instances', err); }),
    );
  } else {
    appInstances.value = [];
  }

  await Promise.all(fetches);
  if (!isCurrent()) return;
  detailsLoading.value = false;
  if (failures.length) detailsError.value = `Could not load ${failures.join(', ')}.`;
}

// Immediate: the card mounts this modal already open on first use.
watch(open, (isOpen) => {
  if (!isOpen) return;
  saveError.value = '';
  if (keepDraftOnReopen) {
    // Back from a Manage round-trip: same draft, same tab.
    keepDraftOnReopen = false;
    restoredDraft.value = anyDirty.value;
  } else {
    activeTab.value = 'general';
    restoredDraft.value = false;
    resetForm();
  }
  loadDetails();
}, { immediate: true });

watch(() => props.container.id, () => {
  portMappings.value = [];
  domainMappings.value = [];
  appInstances.value = [];
  keepDraftOnReopen = false;
  resetForm();
  if (open.value) loadDetails();
});

function portTypeLabel(pm: PortMapping): string {
  return pm.type === 'localhost' ? 'internal' : 'external';
}

function domainHost(dm: DomainMapping): string {
  const host = dm.subdomain ? `${dm.subdomain}.${dm.baseDomain}` : dm.baseDomain;
  return `${dm.wildcard ? '*.' : ''}${host}${dm.path || ''}`;
}

const shortImageId = computed(() => (props.container.imageId || '').replace('sha256:', '').slice(0, 12));
const shortContainerId = computed(() => (props.container.containerId || '').slice(0, 12));
const formattedCreatedAt = computed(() => (props.container.createdAt ? new Date(props.container.createdAt).toLocaleString() : '—'));
const environmentName = computed(() => findEnvironment(assignedEnvironmentId.value)?.name ?? '—');
</script>

<template>
  <UModal
    v-model:open="open"
    :dismissible="!anyDirty"
    :ui="{ content: 'sm:max-w-3xl modal-sheet' }"
    :content="dialogContent"
    @close:prevent="requestClose"
  >
    <template #content>
      <div class="modal-sheet-body max-h-[90vh] overflow-y-auto px-6 pt-5">
        <!-- Header -->
        <div class="mb-4 flex items-start justify-between gap-3">
          <h2 :id="titleId" class="min-w-0 truncate text-lg font-semibold text-highlighted" :title="label">
            {{ label }}
            <span class="font-normal text-muted">— Settings</span>
          </h2>
          <div class="flex shrink-0 items-center gap-1.5 pt-0.5">
            <UBadge v-if="container.pendingRebuild" color="warning" variant="subtle" icon="i-lucide-hammer">
              Rebuild pending
            </UBadge>
            <UBadge :color="badgeColor" variant="subtle">{{ container.status }}</UBadge>
          </div>
        </div>

        <!-- Pending rebuild banner -->
        <UAlert
          v-if="container.pendingRebuild"
          color="warning"
          variant="subtle"
          icon="i-lucide-hammer"
          description="Settings changes are saved but not yet applied. Rebuild the worker to apply them."
          :actions="[{ label: 'Rebuild now', color: 'warning', variant: 'solid', size: 'xs', icon: 'i-lucide-hammer', onClick: rebuildNow }]"
          orientation="horizontal"
          class="mb-4"
          data-testid="pending-rebuild-banner"
        />

        <UTabs
          v-model="activeTab"
          :items="tabItems"
          variant="link"
          size="sm"
          :unmount-on-hide="false"
          :ui="{ list: 'overflow-x-auto overflow-y-hidden', trigger: 'shrink-0', content: 'pt-5 sm:min-h-[min(34rem,calc(90vh_-_15rem))]' }"
        >
          <template #trailing="{ item }">
            <template v-if="item.dirty">
              <span class="size-1.5 rounded-full bg-primary" aria-hidden="true" />
              <span class="sr-only">(unsaved changes)</span>
            </template>
          </template>

          <template #general>
            <WorkerConfigForm
              v-model="draft"
              :sections="tabSections.general"
              :owner-id="container.userId"
              show-tiers
              name-required
              @manage-environments="manage('environments')"
              @manage-ssh-keys="manage('ssh')"
            />
          </template>
          <template #scripts>
            <WorkerConfigForm
              v-model="draft"
              :sections="tabSections.scripts"
              :owner-id="container.userId"
              show-tiers
              name-required
              @manage-environments="manage('environments')"
              @manage-ssh-keys="manage('ssh')"
            />
          </template>
          <template #repos>
            <WorkerConfigForm
              v-model="draft"
              :sections="tabSections.repos"
              :owner-id="container.userId"
              show-tiers
              name-required
              @manage-environments="manage('environments')"
              @manage-ssh-keys="manage('ssh')"
            />
          </template>
          <template #ssh>
            <WorkerConfigForm
              v-model="draft"
              :sections="tabSections.ssh"
              :owner-id="container.userId"
              show-tiers
              name-required
              @manage-environments="manage('environments')"
              @manage-ssh-keys="manage('ssh')"
            />
          </template>

          <template #info>
            <div class="space-y-6" data-testid="worker-info">
              <section>
                <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Worker</h3>
                <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-sm">
                  <dt class="text-muted">Worker ID</dt>
                  <dd class="truncate font-mono text-xs text-highlighted" :title="container.id">{{ container.id }}</dd>

                  <dt class="text-muted">Container ID</dt>
                  <dd class="truncate font-mono text-xs text-highlighted" :title="container.containerId">{{ shortContainerId || '—' }}</dd>

                  <dt class="text-muted">Image</dt>
                  <dd class="truncate font-mono text-xs text-highlighted" :title="container.imageName">{{ container.imageName || '—' }}</dd>

                  <dt class="text-muted">Image ID</dt>
                  <dd class="truncate font-mono text-xs text-highlighted" :title="container.imageId">{{ shortImageId || '—' }}</dd>

                  <template v-if="container.importedImage">
                    <dt class="text-muted">Imported image</dt>
                    <dd class="truncate font-mono text-xs text-highlighted" :title="container.importedImage">{{ container.importedImage }}</dd>
                  </template>

                  <dt class="text-muted">Environment</dt>
                  <dd class="truncate text-highlighted">{{ environmentName }}</dd>

                  <dt class="text-muted">Created</dt>
                  <dd class="text-highlighted">{{ formattedCreatedAt }}</dd>
                </dl>
              </section>

              <p v-if="detailsError" role="alert" class="text-xs text-error">{{ detailsError }}</p>

              <section>
                <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Port Mappings</h3>
                <p v-if="detailsLoading && !portMappings.length" class="text-xs text-muted">Loading…</p>
                <p v-else-if="!portMappings.length" class="text-xs text-muted">No port mappings.</p>
                <ul v-else class="space-y-1.5">
                  <li v-for="pm in portMappings" :key="pm.id" class="flex flex-wrap items-center gap-2 text-sm">
                    <span class="font-mono text-xs text-highlighted">:{{ pm.externalPort }}</span>
                    <UIcon name="i-lucide-arrow-right" class="size-3.5 text-dimmed" aria-hidden="true" />
                    <span class="font-mono text-xs text-highlighted">:{{ pm.internalPort }}</span>
                    <UBadge :color="pm.type === 'localhost' ? 'info' : 'warning'" variant="subtle">{{ portTypeLabel(pm) }}</UBadge>
                    <UBadge v-if="pm.appType" color="neutral" variant="subtle">{{ pm.appType }}</UBadge>
                  </li>
                </ul>
              </section>

              <section>
                <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Domain Mappings</h3>
                <p v-if="detailsLoading && !domainMappings.length" class="text-xs text-muted">Loading…</p>
                <p v-else-if="!domainMappings.length" class="text-xs text-muted">No domain mappings.</p>
                <ul v-else class="space-y-1.5">
                  <li v-for="dm in domainMappings" :key="dm.id" class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                    <span class="min-w-0 truncate font-mono text-xs text-highlighted" :title="domainHost(dm)">{{ domainHost(dm) }}</span>
                    <UIcon name="i-lucide-arrow-right" class="size-3.5 text-dimmed" aria-hidden="true" />
                    <span class="font-mono text-xs text-highlighted">:{{ dm.internalPort }}</span>
                    <UBadge color="neutral" variant="subtle">{{ dm.protocol }}</UBadge>
                    <UBadge v-if="dm.wildcard" color="neutral" variant="subtle">wildcard</UBadge>
                    <UBadge v-if="dm.basicAuth" color="warning" variant="subtle">auth</UBadge>
                  </li>
                </ul>
              </section>

              <section>
                <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">App Instances</h3>
                <p v-if="container.status !== 'running'" class="text-xs text-muted">Start the worker to see its apps.</p>
                <p v-else-if="detailsLoading && !appInstances.length" class="text-xs text-muted">Loading…</p>
                <p v-else-if="!appInstances.length" class="text-xs text-muted">No apps running.</p>
                <ul v-else class="space-y-1.5">
                  <li v-for="app in appInstances" :key="`${app.appType}:${app.id}`" class="flex items-center gap-2 text-sm">
                    <span class="text-xs text-highlighted">{{ app.appType }}</span>
                    <span v-if="app.port" class="font-mono text-xs text-muted">:{{ app.port }}</span>
                    <UBadge :color="app.status === 'running' ? 'success' : app.status === 'auth_required' ? 'warning' : 'neutral'" variant="subtle">
                      {{ app.status }}
                    </UBadge>
                  </li>
                </ul>
              </section>
            </div>
          </template>
        </UTabs>

        <!-- Footer: always reachable, never between the form and the details -->
        <div class="modal-sheet-footer sticky bottom-0 z-10 -mx-6 mt-6 border-t border-default bg-default px-6 py-4">
          <UAlert
            v-if="saveError"
            color="error"
            variant="subtle"
            icon="i-lucide-circle-alert"
            title="The settings were not saved"
            :description="saveError"
            role="alert"
            class="mb-3"
            data-testid="worker-settings-error"
          />
          <UAlert
            v-else-if="conflicts.length"
            color="warning"
            variant="subtle"
            icon="i-lucide-git-compare"
            :description="`Changed elsewhere while you were editing: ${conflicts.join(', ')}. Saving replaces those changes with yours.`"
            class="mb-3"
            data-testid="worker-settings-conflict"
          />
          <div class="flex flex-wrap items-center gap-2">
            <UButton :disabled="!canSave" :loading="saving" icon="i-lucide-check" @click="save(false)">Save</UButton>
            <UButton
              v-if="rebuildDirty"
              color="warning"
              icon="i-lucide-hammer"
              :disabled="!canSave"
              :loading="saving"
              @click="save(true)"
            >
              Save &amp; Rebuild
            </UButton>
            <div class="order-last basis-full space-y-0.5 text-xs sm:order-none sm:basis-auto sm:flex-1" aria-live="polite">
              <p v-if="restoredDraft && anyDirty" class="text-muted">Your unsaved changes from before were kept.</p>
              <p v-if="rebuildDirty" class="text-warning">Changes require a rebuild to take effect.</p>
              <p v-if="startDirty" class="text-info">Script changes apply on the next start (restart or rebuild).</p>
              <p v-if="!nameValid" class="text-error">The display name must be 1–100 characters.</p>
            </div>
            <UButton color="neutral" variant="outline" :disabled="saving" @click="requestClose">Close</UButton>
          </div>
        </div>
      </div>
    </template>
  </UModal>
</template>
