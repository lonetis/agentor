<script setup lang="ts">
import type { EnvironmentInfo, NetworkMode, PlatformAccess, WorkerSystemEnvVar, ExposeApis, CredentialInfo } from '~/types';

const props = defineProps<{
  environment?: EnvironmentInfo;
  readOnly?: boolean;
  /** A save request is in flight. */
  saving?: boolean;
  /** The last save / reset error, shown above the actions. */
  error?: string;
  /** Offer "Reset to defaults" (admins editing the built-in default). */
  canReset?: boolean;
  /** Owner shown for another user's environment (admins). */
  ownerLabel?: string;
}>();

const emit = defineEmits<{
  save: [data: Partial<EnvironmentInfo>];
  cancel: [];
  reset: [];
}>();

/** True while the form differs from the environment it was opened with (or,
 * for a new one, from the empty form) — the modal asks before discarding. */
const dirty = defineModel<boolean>('dirty', { default: false });

const { isAdmin } = useAuth();

const DEFAULT_EXPOSE: ExposeApis = { portMappings: true, domainMappings: true, usage: true };

const form = reactive({
  name: '',
  cpuLimit: 0,
  memoryLimit: '',
  networkMode: 'full' as NetworkMode,
  allowedDomains: '',
  includePackageManagerDomains: false,
  // Docker-in-Docker runs the worker privileged (root on the host): regular
  // users need an admin to allow it (ALLOW_USER_DOCKER), so their new
  // environments start without it.
  dockerEnabled: isAdmin.value,
  envVars: '',
  setupScript: '',
  initScript: '',
  exposeApis: { ...DEFAULT_EXPOSE } as ExposeApis,
  platformAccess: 'owner' as PlatformAccess,
  enabledGitProviderIds: null as string[] | null,
});

const ids = {
  name: useId(),
  cpu: useId(),
  memory: useId(),
  domains: useId(),
  envVars: useId(),
  setup: useId(),
  setupHelp: useId(),
  init: useId(),
  initHelp: useId(),
};

const systemEnvVars = ref<WorkerSystemEnvVar[]>([]);
const { data: credentials } = useFetch<CredentialInfo[]>('/api/account/agent-credentials', { default: () => [] });
const { data: packageManagerDomains } = useFetch<string[]>('/api/package-manager-domains', { default: () => [] });
const { data: agentApiDomains } = useFetch<string[]>('/api/agent-api-domains', { default: () => [] });
const { gitProviders } = useGitProviders();

const showPmDomains = ref(false);
const showAgentDomains = ref(false);

// ─── Git providers ───────────────────────────────────────────────────────
// null = every provider (also ones configured later); [] = none.
const allGitProvidersSelected = computed({
  get: () => form.enabledGitProviderIds === null,
  set: (v: boolean) => {
    form.enabledGitProviderIds = v ? null : [];
  },
});

function isGitProviderEnabled(id: string): boolean {
  return form.enabledGitProviderIds === null || form.enabledGitProviderIds.includes(id);
}
function toggleGitProvider(id: string) {
  const all = gitProviders.value.map((p) => p.id);
  const current = form.enabledGitProviderIds ?? all;
  const next = current.includes(id) ? current.filter((pid) => pid !== id) : [...current, id];
  form.enabledGitProviderIds = all.every((pid) => next.includes(pid)) ? null : next;
}

// The API rejects unknown provider ids, so drop those of providers removed
// from the configuration since the environment was saved.
function currentGitProviderIds(ids: string[] | null): string[] | null {
  if (ids === null || gitProviders.value.length === 0) return ids;
  return ids.filter((id) => gitProviders.value.some((p) => p.id === id));
}

// ─── Options ─────────────────────────────────────────────────────────────
const networkModeOptions: { label: string; value: NetworkMode; description: string }[] = [
  { label: 'Full', value: 'full', description: 'No restrictions.' },
  { label: 'Package managers', value: 'package-managers', description: 'Package registries, git hosts and agent APIs.' },
  { label: 'Custom', value: 'custom', description: 'Your allow-list, git hosts and agent APIs.' },
  { label: 'Block', value: 'block', description: 'Git hosts and agent APIs only.' },
  { label: 'Block all', value: 'block-all', description: 'No outbound network at all.' },
];

const platformAccessOptions: { label: string; value: PlatformAccess; description: string; badge?: string }[] = [
  {
    label: 'None',
    value: 'none',
    description: 'Only the worker APIs enabled under Expose APIs (port mappings, domain mappings, usage). The worker cannot change its own settings.',
  },
  {
    label: 'Self',
    value: 'self',
    description: 'The worker may change its own scripts, display name and repositories, and rebuild or restart itself — nothing beyond that.',
  },
  {
    label: 'Owner',
    value: 'owner',
    description: 'Full control as you: manage your workers, environments and mappings through the platform API, the worker MCP server and the agentor CLI. Turn off for untrusted code.',
    badge: 'Full control',
  },
];

const exposeApiOptions: { key: keyof ExposeApis; label: string; description: string }[] = [
  { key: 'portMappings', label: 'Port Mappings', description: 'Map worker ports to ports on the host.' },
  { key: 'domainMappings', label: 'Domain Mappings', description: 'Publish worker ports on your domains.' },
  { key: 'usage', label: 'Usage Monitoring', description: 'Read your agent usage limits.' },
];

async function fetchSystemEnvVars() {
  try {
    systemEnvVars.value = await $fetch<WorkerSystemEnvVar[]>('/api/worker-env-vars');
  } catch (err) {
    console.warn('[environment-editor] Could not load the worker system env vars:', err);
    systemEnvVars.value = [];
  }
}

// ─── Form state ──────────────────────────────────────────────────────────
// The form as it was opened; `dirty` compares the live form with it.
const pristine = ref(JSON.stringify(form));

function initForm() {
  const env = props.environment;
  if (!env) {
    pristine.value = JSON.stringify(form);
    return;
  }
  form.name = env.name;
  form.cpuLimit = env.cpuLimit;
  form.memoryLimit = env.memoryLimit;
  form.networkMode = env.networkMode;
  form.allowedDomains = env.allowedDomains.join('\n');
  form.includePackageManagerDomains = env.includePackageManagerDomains;
  form.dockerEnabled = env.dockerEnabled ?? true;
  form.envVars = env.envVars;
  form.setupScript = env.setupScript;
  form.initScript = env.initScript ?? '';
  // Copy: the checkboxes must not edit the environment in the shared list.
  form.exposeApis = { ...DEFAULT_EXPOSE, ...env.exposeApis };
  form.platformAccess = env.platformAccess ?? 'owner';
  form.enabledGitProviderIds = env.enabledGitProviderIds ? [...env.enabledGitProviderIds] : null;
  pristine.value = JSON.stringify(form);
}

watch(() => props.environment, () => initForm(), { immediate: true });

watch(
  () => !props.readOnly && JSON.stringify(form) !== pristine.value,
  (value) => { dirty.value = value; },
  { immediate: true },
);

// The read-only worker system env var list is the same regardless of which
// environment is being edited, so fetch it once when the editor mounts.
onMounted(fetchSystemEnvVars);

const nameValid = computed(() => form.name.trim().length > 0);

function handleSave() {
  if (!nameValid.value || props.readOnly || props.saving) return;

  const domains = form.allowedDomains
    .split('\n')
    .map((d) => d.trim())
    .filter(Boolean);

  emit('save', {
    name: form.name.trim(),
    cpuLimit: Number(form.cpuLimit) || 0,
    memoryLimit: form.memoryLimit.trim(),
    networkMode: form.networkMode,
    allowedDomains: domains,
    includePackageManagerDomains: form.includePackageManagerDomains,
    dockerEnabled: form.dockerEnabled,
    envVars: form.envVars,
    setupScript: form.setupScript,
    initScript: form.initScript,
    exposeApis: { ...form.exposeApis },
    platformAccess: form.platformAccess,
    enabledGitProviderIds: currentGitProviderIds(form.enabledGitProviderIds),
  });
}

const cardClass = (selected: boolean) => [
  'flex flex-col gap-0.5 rounded-md border px-3 py-2 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-(--ui-bg)',
  selected
    ? 'border-primary bg-primary/10'
    : 'border-default hover:border-accented',
  props.readOnly ? 'cursor-default' : 'cursor-pointer',
];
</script>

<template>
  <div class="space-y-6">
    <p v-if="environment?.builtIn" class="flex items-start gap-2 rounded-md bg-elevated px-3 py-2 text-xs text-muted">
      <UIcon name="i-lucide-info" class="mt-px size-3.5 shrink-0 text-dimmed" />
      <span v-if="readOnly">
        The default environment is used by every worker that has no environment of its own. Only admins can change it.
      </span>
      <span v-else>
        The default environment is used by every user's workers that have no environment of their own. Platform access
        and exposed APIs apply at once, scripts on the workers' next start, everything else on their next rebuild.
      </span>
    </p>
    <p v-else-if="ownerLabel" class="flex items-center gap-2 text-xs text-muted">
      <UIcon name="i-lucide-user" class="size-3.5 text-dimmed" />
      Owned by {{ ownerLabel }}
    </p>

    <!-- Name -->
    <div>
      <label :for="ids.name" class="mb-1.5 block text-sm font-medium text-highlighted">Name</label>
      <UInput :id="ids.name" v-model="form.name" placeholder="My environment" class="w-full" :disabled="readOnly" />
    </div>

    <!-- Resource limits -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-3 text-sm font-semibold text-highlighted">Resource Limits</legend>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label :for="ids.cpu" class="block text-sm font-medium text-default">CPU</label>
            <p class="mb-1.5 text-xs text-muted">Cores; 0 = unrestricted</p>
            <UInput
              :id="ids.cpu"
              v-model.number="form.cpuLimit"
              type="number"
              inputmode="decimal"
              :min="0"
              :step="0.5"
              placeholder="0"
              class="w-full"
              :disabled="readOnly"
            />
          </div>
          <div>
            <label :for="ids.memory" class="block text-sm font-medium text-default">Memory</label>
            <p class="mb-1.5 text-xs text-muted">e.g. 4g or 512m; empty = unrestricted</p>
            <UInput
              :id="ids.memory"
              v-model="form.memoryLimit"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              class="w-full"
              :disabled="readOnly"
            />
          </div>
        </div>
      </fieldset>
    </div>

    <!-- Docker-in-Docker -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-3 text-sm font-semibold text-highlighted">Docker</legend>
        <UCheckbox
          v-model="form.dockerEnabled"
          :disabled="readOnly"
          label="Enable Docker-in-Docker"
          :description="isAdmin
            ? 'Runs a Docker daemon inside the worker (the container runs privileged).'
            : 'Runs a Docker daemon inside the worker (the container runs privileged). Needs an admin to allow Docker for users (ALLOW_USER_DOCKER).'"
          :ui="{ description: 'text-xs' }"
        />
      </fieldset>
    </div>

    <!-- Network access -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-1 text-sm font-semibold text-highlighted">Network Access</legend>
        <p class="mb-3 text-xs text-muted">Enforced by a firewall inside the worker; agents can reach their model APIs in every mode except Block all.</p>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <label v-for="opt in networkModeOptions" :key="opt.value" :class="cardClass(form.networkMode === opt.value)">
            <input
              v-model="form.networkMode"
              type="radio"
              name="network-mode"
              :value="opt.value"
              :disabled="readOnly"
              class="sr-only"
            />
            <span class="text-sm font-medium" :class="form.networkMode === opt.value ? 'text-primary' : 'text-highlighted'">{{ opt.label }}</span>
            <span class="text-xs text-muted">{{ opt.description }}</span>
          </label>
        </div>

        <div v-if="form.networkMode === 'custom'" class="mt-4 space-y-2">
          <label :for="ids.domains" class="block text-sm font-medium text-default">Allowed domains</label>
          <p class="text-xs text-muted">One per line; <code class="font-mono">*</code> wildcards are supported.</p>
          <UTextarea
            :id="ids.domains"
            v-model="form.allowedDomains"
            :rows="4"
            autoresize
            :maxrows="12"
            placeholder="*.example.com&#10;api.myservice.com"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="w-full"
            :ui="{ base: 'font-mono text-xs' }"
            :disabled="readOnly"
          />
          <UCheckbox
            v-model="form.includePackageManagerDomains"
            :disabled="readOnly"
            label="Also include package manager domains"
          />
        </div>

        <!-- Package manager domains -->
        <div
          v-if="form.networkMode === 'package-managers' || (form.networkMode === 'custom' && form.includePackageManagerDomains)"
          class="mt-3"
        >
          <button
            type="button"
            class="flex items-center gap-1 rounded text-left text-xs text-muted transition-colors hover:text-default focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            :aria-expanded="showPmDomains"
            @click="showPmDomains = !showPmDomains"
          >
            <UIcon :name="showPmDomains ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="size-3.5" />
            {{ packageManagerDomains?.length || 0 }} package manager domains
            <span class="text-dimmed">(configurable via PACKAGE_MANAGER_DOMAINS)</span>
          </button>
          <div v-if="showPmDomains" class="mt-1.5 max-h-48 overflow-y-auto rounded-md border border-default bg-elevated/50 p-2">
            <div v-for="domain in packageManagerDomains" :key="domain" class="font-mono text-xs leading-5 text-muted">{{ domain }}</div>
          </div>
        </div>

        <!-- Agent API domains (always allowed in restricted modes) -->
        <div v-if="form.networkMode !== 'full' && form.networkMode !== 'block-all' && agentApiDomains.length > 0" class="mt-2">
          <button
            type="button"
            class="flex items-center gap-1 rounded text-left text-xs text-muted transition-colors hover:text-default focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            :aria-expanded="showAgentDomains"
            @click="showAgentDomains = !showAgentDomains"
          >
            <UIcon :name="showAgentDomains ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="size-3.5" />
            {{ agentApiDomains.length }} agent API domains
            <span class="text-dimmed">(always allowed so the agent can reach its model)</span>
          </button>
          <div v-if="showAgentDomains" class="mt-1.5 max-h-48 overflow-y-auto rounded-md border border-default bg-elevated/50 p-2">
            <div v-for="domain in agentApiDomains" :key="domain" class="font-mono text-xs leading-5 text-muted">{{ domain }}</div>
          </div>
        </div>
      </fieldset>
    </div>

    <!-- Git providers -->
    <div v-if="gitProviders.length > 0" class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-1 text-sm font-semibold text-highlighted">Git Providers</legend>
        <p class="mb-3 text-xs text-muted">
          Workers get your tokens for the checked providers, and git, gh and glab are signed in to them. Uncheck a provider to
          keep its credentials out of workers running untrusted code (a token set in this environment's env vars is dropped
          too) — its public repositories still clone.
        </p>
        <UCheckbox
          :model-value="allGitProvidersSelected"
          :disabled="readOnly"
          label="Select All"
          class="mb-2"
          :ui="{ label: 'font-medium' }"
          @update:model-value="allGitProvidersSelected = $event === true"
        />
        <div class="space-y-1.5 pl-6">
          <UCheckbox
            v-for="provider in gitProviders"
            :key="provider.id"
            :model-value="isGitProviderEnabled(provider.id)"
            :disabled="readOnly"
            @update:model-value="toggleGitProvider(provider.id)"
          >
            <template #label>
              {{ provider.displayName }}
              <span class="ml-1 font-mono text-xs text-muted">{{ provider.url.replace(/^https?:\/\//, '') }}</span>
            </template>
          </UCheckbox>
        </div>
      </fieldset>
    </div>

    <!-- Platform access -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-1 text-sm font-semibold text-highlighted">Platform Access</legend>
        <p class="mb-3 text-xs text-muted">
          How much of Agentor the agents in a worker may control on your behalf (through the <code class="font-mono">agentor</code> CLI and the worker API).
        </p>
        <div class="grid grid-cols-1 gap-2 md:grid-cols-3">
          <label v-for="opt in platformAccessOptions" :key="opt.value" :class="cardClass(form.platformAccess === opt.value)">
            <input
              v-model="form.platformAccess"
              type="radio"
              name="platform-access"
              :value="opt.value"
              :disabled="readOnly"
              class="sr-only"
            />
            <span class="flex items-center gap-2">
              <span class="text-sm font-medium" :class="form.platformAccess === opt.value ? 'text-primary' : 'text-highlighted'">{{ opt.label }}</span>
              <UBadge v-if="opt.badge" color="warning" variant="subtle">{{ opt.badge }}</UBadge>
            </span>
            <span class="text-xs text-muted">{{ opt.description }}</span>
          </label>
        </div>
      </fieldset>
    </div>

    <!-- Expose APIs -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-1 text-sm font-semibold text-highlighted">Expose APIs</legend>
        <p class="mb-3 text-xs text-muted">Worker APIs available at every platform access level. They gate only these worker APIs — with platform access Owner the worker reaches the same data through the full API anyway.</p>
        <div class="space-y-2">
          <UCheckbox
            v-for="api in exposeApiOptions"
            :key="api.key"
            v-model="form.exposeApis[api.key]"
            :disabled="readOnly"
            :label="api.label"
            :description="api.description"
            :ui="{ description: 'text-xs' }"
          />
        </div>
      </fieldset>
    </div>

    <!-- Environment variables -->
    <div class="border-t border-default pt-6">
      <fieldset>
        <legend class="mb-1 text-sm font-semibold text-highlighted">Environment Variables</legend>
        <p class="mb-3 text-xs text-muted">
          Added to every worker using this environment, after your account's env vars (so they win on conflicts).
        </p>

        <label :for="ids.envVars" class="mb-1.5 block text-sm font-medium text-default">Custom</label>
        <UTextarea
          :id="ids.envVars"
          v-model="form.envVars"
          :rows="3"
          autoresize
          :maxrows="12"
          placeholder="MY_VAR=value&#10;ANOTHER=123"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full"
          :ui="{ base: 'font-mono text-xs' }"
          :disabled="readOnly"
        />

        <!-- Worker system env vars (read-only) — what the orchestrator injects into
             every worker. Orchestrator-wide settings are NOT passed to workers. -->
        <details v-if="systemEnvVars.length > 0" class="mt-3 rounded-md border border-default bg-elevated/50">
          <summary class="cursor-pointer select-none px-3 py-2 text-xs font-medium text-muted">
            Provided to the worker by the orchestrator ({{ systemEnvVars.length }}, read-only)
          </summary>
          <ul class="space-y-1 px-3 pb-3">
            <li v-for="v in systemEnvVars" :key="v.name" class="flex items-start gap-2 text-xs">
              <UIcon name="i-lucide-lock" class="mt-0.5 size-3 shrink-0 text-dimmed" />
              <span class="shrink-0 font-mono text-default">{{ v.name }}</span>
              <span class="text-muted">{{ v.description }}</span>
            </li>
          </ul>
        </details>
      </fieldset>
    </div>

    <!-- Setup script -->
    <div class="border-t border-default pt-6">
      <label :for="ids.setup" class="block text-sm font-semibold text-highlighted">Setup Script</label>
      <p :id="ids.setupHelp" class="mt-1 mb-2 text-xs text-muted">
        Runs as the <code class="font-mono">agent</code> user at every container start, under the network policy and before each
        worker's own setup script. Must be idempotent and non-interactive.
      </p>
      <UTextarea
        :id="ids.setup"
        v-model="form.setupScript"
        :rows="5"
        autoresize
        :maxrows="24"
        :aria-describedby="ids.setupHelp"
        placeholder="# e.g. install tools every worker of this environment needs&#10;sudo apt-get install -y jq"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        class="w-full"
        :ui="{ base: 'font-mono text-xs leading-5' }"
        :disabled="readOnly"
      />
    </div>

    <!-- Init script -->
    <div class="border-t border-default pt-6">
      <label :for="ids.init" class="block text-sm font-semibold text-highlighted">Init Script</label>
      <p :id="ids.initHelp" class="mt-1 mb-2 text-xs text-muted">
        Started in tmux window 0 (<code class="font-mono">main</code>) at every container start of every worker using this
        environment. A worker's own init script then runs in window 1 (<code class="font-mono">init</code>). Leave empty to let
        each worker decide.
      </p>
      <UTextarea
        :id="ids.init"
        v-model="form.initScript"
        :rows="3"
        autoresize
        :maxrows="16"
        :aria-describedby="ids.initHelp"
        placeholder="# e.g. claude --dangerously-skip-permissions"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        class="w-full"
        :ui="{ base: 'font-mono text-xs leading-5' }"
        :disabled="readOnly"
      />
    </div>

    <!-- The signed-in user's agent logins — shared by all of their workers,
         whatever the environment. -->
    <section v-if="credentials.length > 0" class="border-t border-default pt-6">
      <h3 class="mb-1 text-sm font-semibold text-highlighted">Your Agent Logins</h3>
      <p class="mb-2 text-xs text-muted">
        Log in once inside any of your workers — logins are stored per user and shared by all of your workers. Manage them in
        Account settings.
      </p>
      <ul class="flex flex-wrap gap-2">
        <li v-for="cred in credentials" :key="cred.agentId">
          <UBadge :color="cred.configured ? 'success' : 'neutral'" variant="subtle" :icon="cred.configured ? 'i-lucide-check' : 'i-lucide-minus'">
            {{ cred.agentId }} — {{ cred.configured ? 'logged in' : 'not logged in' }}
          </UBadge>
        </li>
      </ul>
    </section>

    <p v-if="error" role="alert" class="rounded-md bg-error/10 px-3 py-2 text-sm text-error" data-testid="environment-error">{{ error }}</p>

    <!-- Actions -->
    <div class="modal-sheet-footer sticky bottom-0 z-10 -mx-6 flex flex-wrap items-center gap-3 border-t border-default bg-default px-6 py-4">
      <UButton v-if="!readOnly" icon="i-lucide-check" :loading="saving" :disabled="!nameValid" @click="handleSave">
        {{ environment ? 'Update' : 'Create' }}
      </UButton>
      <UButton color="neutral" variant="outline" :disabled="saving" @click="emit('cancel')">
        {{ readOnly ? 'Close' : 'Cancel' }}
      </UButton>
      <UButton
        v-if="canReset && environment?.builtIn"
        color="neutral"
        variant="ghost"
        icon="i-lucide-rotate-ccw"
        class="ms-auto"
        :disabled="saving"
        @click="emit('reset')"
      >
        Reset to defaults
      </UButton>
    </div>
  </div>
</template>
