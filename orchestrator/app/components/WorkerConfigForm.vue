<script setup lang="ts">
import type { WorkerConfigDraft, WorkerConfigSection, WorkerSettingTier } from '~/types';

// The editable worker configuration, shared by the New Worker modal (all
// sections in one column) and Worker Settings (one tab per section). The
// draft is a reactive object owned by the modal; this form edits it in place.
const draft = defineModel<WorkerConfigDraft>({ required: true });

const props = withDefaults(defineProps<{
  sections?: WorkerConfigSection[];
  /** Show how each field takes effect (Worker Settings). */
  showTiers?: boolean;
  /** The worker's owner — decides which environments and SSH keys can be
   * used. Defaults to the signed-in user (New Worker). */
  ownerId?: string;
  /** Placeholder of the display name (the suggested name on create). */
  namePlaceholder?: string;
  /** Worker Settings requires a name; New Worker falls back to the suggestion. */
  nameRequired?: boolean;
  /** Smaller script editors (New Worker, where every section is stacked). */
  compact?: boolean;
}>(), {
  sections: () => ['general', 'repos', 'mounts', 'scripts', 'ssh'],
  showTiers: false,
  ownerId: undefined,
  namePlaceholder: 'Worker name',
  nameRequired: false,
  compact: false,
});

const emit = defineEmits<{
  manageEnvironments: [];
  manageSshKeys: [];
}>();

const { user } = useAuth();
const { gitProviders } = useGitProviders();
const { environmentsForOwner, findEnvironment, loaded: environmentsLoaded } = useEnvironments();

const show = (section: WorkerConfigSection) => props.sections.includes(section);

const ids = {
  name: useId(),
  env: useId(),
  repos: useId(),
  mounts: useId(),
  setup: useId(),
  setupHelp: useId(),
  init: useId(),
  initHelp: useId(),
  ssh: useId(),
};

const effectiveOwnerId = computed(() => props.ownerId ?? (user.value as { id?: string } | undefined)?.id);

// ─── Tier badges ─────────────────────────────────────────────────────────
const TIERS: Record<WorkerSettingTier, { label: string; color: 'success' | 'info' | 'warning'; title: string }> = {
  live: { label: 'no rebuild needed', color: 'success', title: 'Applied to the worker as soon as you save.' },
  start: { label: 'applies on next start', color: 'info', title: 'Read by the worker every time its container starts — restart or rebuild it to apply.' },
  rebuild: { label: 'requires rebuild', color: 'warning', title: 'Baked into the container — rebuild the worker to apply.' },
};

// ─── General ─────────────────────────────────────────────────────────────
const nameError = computed(() => {
  const name = draft.value.displayName.trim();
  if (name.length > 100) return 'Use at most 100 characters.';
  if (props.nameRequired && !name) return 'A display name is required.';
  return '';
});

const selectedEnvironment = computed(() => findEnvironment(draft.value.environmentId));

/** The assigned environment no longer exists (deleted before deletion
 * reassigned workers): platform access 'none' until another environment is
 * picked or the worker is rebuilt (with the default environment). */
const environmentMissing = computed(() => environmentsLoaded.value && !!draft.value.environmentId && !selectedEnvironment.value);

const environmentItems = computed(() => {
  const usable = environmentsForOwner(effectiveOwnerId.value);
  // Keep the current assignment selectable even when it is not one the owner
  // could pick (e.g. an admin moved the worker): the select must show it.
  const current = selectedEnvironment.value;
  const list = current && !usable.some((e) => e.id === current.id) ? [...usable, current] : usable;
  // The built-in env is marked "(default)" unless its (renameable) name already says so.
  return list.map((e) => ({
    label: e.builtIn && !/\bdefault\b/i.test(e.name) ? `${e.name} (default)` : e.name,
    value: e.id,
  }));
});

// ─── Repositories & mounts ───────────────────────────────────────────────
// Stable per-row keys: each RepoInput keeps its own branch / create state, so
// a row must stay bound to the same component when an earlier row is removed.
// The keys follow the array: a new array (form reset) gets fresh keys.
const repoKeys = ref<number[]>([]);
const mountKeys = ref<number[]>([]);
let nextKey = 0;
watch(() => draft.value.repos, (repos) => { repoKeys.value = repos.map(() => nextKey++); }, { immediate: true });
watch(() => draft.value.mounts, (mounts) => { mountKeys.value = mounts.map(() => nextKey++); }, { immediate: true });

function addRepo() {
  draft.value.repos.push({ provider: gitProviders.value[0]?.id || 'github', url: '', branch: '' });
  repoKeys.value.push(nextKey++);
}
function removeRepo(idx: number) {
  draft.value.repos.splice(idx, 1);
  repoKeys.value.splice(idx, 1);
}
function addMount() {
  draft.value.mounts.push({ source: '', target: '', readOnly: false });
  mountKeys.value.push(nextKey++);
}
function removeMount(idx: number) {
  draft.value.mounts.splice(idx, 1);
  mountKeys.value.splice(idx, 1);
}

// ─── Scripts ─────────────────────────────────────────────────────────────
const envSetupScript = computed(() => selectedEnvironment.value?.setupScript?.trim() || '');
const envInitScript = computed(() => selectedEnvironment.value?.initScript?.trim() || '');

const SETUP_PLACEHOLDER = '# Runs at every container start, e.g.\nsudo apt-get install -y postgresql-client\ncd /workspace/app && npm ci';
const INIT_PLACEHOLDER = '# Started in tmux at every container start, e.g.\nclaude --dangerously-skip-permissions\n# codex --dangerously-bypass-approvals-and-sandbox\n# agy --dangerously-skip-permissions';

// ─── SSH keys ────────────────────────────────────────────────────────────
const sshDisabledReason = computed(() => {
  const owner = props.ownerId;
  const me = (user.value as { id?: string } | undefined)?.id;
  return owner && me && owner !== me
    ? "SSH keys come from the worker owner's account, so only the owner can attach them."
    : undefined;
});
</script>

<template>
  <!-- Sections are separated by a rule (only between rendered ones). -->
  <div class="space-y-6 [&>section+section]:border-t [&>section+section]:border-default [&>section+section]:pt-6">
    <!-- General: display name + environment -->
    <section v-if="show('general')" class="space-y-5" aria-label="General">
      <div>
        <div class="mb-1.5 flex items-center justify-between gap-2">
          <label :for="ids.name" class="text-sm font-medium text-highlighted">Display name</label>
          <UBadge v-if="showTiers" :color="TIERS.live.color" variant="subtle" :title="TIERS.live.title">{{ TIERS.live.label }}</UBadge>
        </div>
        <UInput
          :id="ids.name"
          v-model="draft.displayName"
          :placeholder="namePlaceholder"
          :color="nameError ? 'error' : undefined"
          :aria-invalid="nameError ? true : undefined"
          class="w-full"
        />
        <p v-if="nameError" class="mt-1 text-xs text-error" role="alert">{{ nameError }}</p>
      </div>

      <div>
        <div class="mb-1.5 flex items-center justify-between gap-2">
          <label :for="ids.env" class="text-sm font-medium text-highlighted">Environment</label>
          <UBadge v-if="showTiers" :color="TIERS.rebuild.color" variant="subtle" :title="TIERS.rebuild.title">{{ TIERS.rebuild.label }}</UBadge>
        </div>
        <div class="flex gap-2">
          <USelect
            :id="ids.env"
            v-model="draft.environmentId"
            :items="environmentItems"
            :placeholder="environmentsLoaded ? 'Select an environment' : 'Loading environments…'"
            class="min-w-0 flex-1"
          />
          <UButton
            color="neutral"
            variant="outline"
            icon="i-lucide-settings-2"
            title="Manage environments"
            @click="emit('manageEnvironments')"
          >
            Manage
          </UButton>
        </div>
        <p v-if="selectedEnvironment" class="mt-1.5 text-xs text-muted">
          {{ environmentSummary(selectedEnvironment) }}
        </p>
        <p v-else-if="environmentMissing" class="mt-1.5 text-xs text-warning" role="alert">
          The assigned environment no longer exists — until you pick another one or rebuild, the worker has platform access none; a rebuild builds it with the default environment.
        </p>
        <p class="mt-1 text-xs text-muted">
          Resources, network policy, Docker, env vars and platform access come from the environment.
        </p>
      </div>
    </section>

    <!-- Repositories -->
    <section v-if="show('repos')">
      <div class="mb-1.5 flex items-center justify-between gap-2">
        <h3 :id="ids.repos" class="text-sm font-medium text-highlighted">Repositories</h3>
        <UBadge v-if="showTiers" :color="TIERS.rebuild.color" variant="subtle" :title="TIERS.rebuild.title">{{ TIERS.rebuild.label }}</UBadge>
      </div>
      <p class="mb-2 text-xs text-muted">Cloned into <code class="font-mono">/workspace/&lt;name&gt;</code> at every start when missing; changes to the list apply on rebuild.</p>
      <div role="group" :aria-labelledby="ids.repos" class="space-y-2">
        <RepoInput
          v-for="(repo, idx) in draft.repos"
          :key="repoKeys[idx]"
          :model-value="repo"
          :providers="gitProviders"
          @update:model-value="draft.repos[idx] = $event"
          @remove="removeRepo(idx)"
        />
      </div>
      <UButton size="sm" color="primary" variant="ghost" icon="i-lucide-plus" class="mt-2" @click="addRepo">
        Add repository
      </UButton>
    </section>

    <!-- Scripts -->
    <section v-if="show('scripts')" class="space-y-6" aria-label="Scripts">
      <div>
        <div class="mb-1.5 flex items-center justify-between gap-2">
          <label :for="ids.setup" class="text-sm font-medium text-highlighted">Setup script</label>
          <UBadge v-if="showTiers" :color="TIERS.start.color" variant="subtle" :title="TIERS.start.title">{{ TIERS.start.label }}</UBadge>
        </div>
        <p :id="ids.setupHelp" class="mb-2 text-xs text-muted">
          Runs as the <code class="font-mono">agent</code> user at every container start, after the environment's setup script.
          It must be idempotent and non-interactive (use <code class="font-mono">-y</code>, no prompts). Only
          <code class="font-mono">/workspace</code> and agent data survive a rebuild — install everything else your project needs here.
        </p>
        <details v-if="envSetupScript" class="mb-2 rounded-md border border-default bg-elevated/50">
          <summary class="cursor-pointer select-none px-3 py-2 text-xs font-medium text-muted">
            Runs first: setup script of environment “{{ selectedEnvironment?.name }}”
          </summary>
          <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 pb-3 font-mono text-xs text-muted">{{ envSetupScript }}</pre>
        </details>
        <UTextarea
          :id="ids.setup"
          v-model="draft.setupScript"
          :rows="compact ? 4 : 10"
          autoresize
          :maxrows="compact ? 12 : 24"
          :placeholder="SETUP_PLACEHOLDER"
          :aria-describedby="ids.setupHelp"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full"
          :ui="{ base: 'font-mono text-xs leading-5' }"
        />
      </div>

      <div>
        <div class="mb-1.5 flex items-center justify-between gap-2">
          <label :for="ids.init" class="text-sm font-medium text-highlighted">Init script</label>
          <UBadge v-if="showTiers" :color="TIERS.start.color" variant="subtle" :title="TIERS.start.title">{{ TIERS.start.label }}</UBadge>
        </div>
        <p :id="ids.initHelp" class="mb-2 text-xs text-muted">
          Started in tmux once setup has finished, at every container start — e.g. launch an agent CLI or a dev server.
          It runs in window 0 (<code class="font-mono">main</code>); when the environment has its own init script, that one takes window 0 and this one gets window 1 (<code class="font-mono">init</code>).
          When it exits a plain shell takes over; it is not re-run until the next start.
        </p>
        <div v-if="envInitScript" class="mb-2 rounded-md border border-default bg-elevated/50">
          <p class="flex items-start gap-2 px-3 pt-2 text-xs text-muted">
            <UIcon name="i-lucide-info" class="mt-px size-3.5 shrink-0 text-dimmed" />
            <span>
              Environment “{{ selectedEnvironment?.name }}” runs this in window 0, so the worker's init script{{ draft.initScript.trim() ? ' runs in window 1 (init)' : ' is optional' }}:
            </span>
          </p>
          <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs text-muted">{{ envInitScript }}</pre>
        </div>
        <UTextarea
          :id="ids.init"
          v-model="draft.initScript"
          :rows="compact ? 3 : 6"
          autoresize
          :maxrows="compact ? 10 : 20"
          :placeholder="INIT_PLACEHOLDER"
          :aria-describedby="ids.initHelp"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full"
          :ui="{ base: 'font-mono text-xs leading-5' }"
        />
      </div>
    </section>

    <!-- SSH keys -->
    <section v-if="show('ssh')">
      <div class="mb-1.5 flex items-center justify-between gap-2">
        <h3 :id="ids.ssh" class="text-sm font-medium text-highlighted">SSH keys</h3>
        <UBadge v-if="showTiers" :color="TIERS.live.color" variant="subtle" :title="TIERS.live.title">{{ TIERS.live.label }}</UBadge>
      </div>
      <p class="mb-2 text-xs text-muted">
        Attached keys are written to <code class="font-mono">/run/agentor/ssh/</code> inside the worker and used for
        <code class="font-mono">ssh</code> and git over SSH (e.g. to other servers or providers without a token).
      </p>
      <SshKeyPicker
        v-model:key-ids="draft.sshKeyIds"
        v-model:signing-key-id="draft.gitSigningKeyId"
        :disabled-reason="sshDisabledReason"
        @manage-ssh-keys="emit('manageSshKeys')"
      />
    </section>

    <!-- Volume mounts -->
    <section v-if="show('mounts')">
      <div class="mb-1.5 flex items-center justify-between gap-2">
        <h3 :id="ids.mounts" class="text-sm font-medium text-highlighted">Volume mounts</h3>
        <UBadge v-if="showTiers" :color="TIERS.rebuild.color" variant="subtle" :title="TIERS.rebuild.title">{{ TIERS.rebuild.label }}</UBadge>
      </div>
      <p class="mb-2 text-xs text-muted">Bind-mount directories of the Docker host into the worker.</p>
      <div role="group" :aria-labelledby="ids.mounts" class="space-y-2">
        <MountInput
          v-for="(mount, idx) in draft.mounts"
          :key="mountKeys[idx]"
          :model-value="mount"
          @update:model-value="draft.mounts[idx] = $event"
          @remove="removeMount(idx)"
        />
      </div>
      <UButton size="sm" color="primary" variant="ghost" icon="i-lucide-plus" class="mt-2" @click="addMount">
        Add mount
      </UButton>
    </section>
  </div>
</template>
