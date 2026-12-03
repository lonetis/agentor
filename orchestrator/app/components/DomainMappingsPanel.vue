<script setup lang="ts">
import type { ContainerInfo, ArchivedWorker, ChallengeType, DomainMapping } from '~/types';
import type { BadgeColor } from '~/utils/worker';
import { workerLabel } from '~/utils/worker';

const props = defineProps<{
  containers: ContainerInfo[];
  archivedWorkers?: ArchivedWorker[];
}>();

type Protocol = 'http' | 'https' | 'tcp';

const toast = useToast();
const { mappings, status, createMappings, removeMapping } = useDomainMappings();

const showForm = ref(false);
const saving = ref(false);
const formSubdomain = ref('');
const formProtocols = ref<Set<Protocol>>(new Set(['http']));
const formWorkerId = ref<string | undefined>();
const formInternalPort = ref<number | undefined>();
const formBaseDomains = ref<Set<string>>(new Set());
const formPath = ref('');
const formAuthEnabled = ref(false);
const formAuthUsername = ref('');
const formAuthPassword = ref('');
const formWildcard = ref(false);
const formError = ref('');

const multiDomain = computed(() => status.value.baseDomains.length > 1);

watch(() => status.value.baseDomains, (domains) => {
  if (formBaseDomains.value.size === 0 && domains.length > 0) {
    formBaseDomains.value = new Set([domains[0]!]);
  }
}, { immediate: true });

const workerItems = computed(() =>
  props.containers
    .filter((c) => c.status === 'running')
    .map((c) => ({ label: workerLabel(c), value: c.id })),
);

// Mappings persist across archive, so labels also come from archived workers.
const workerLabelById = computed(() => {
  const map = new Map<string, string>();
  for (const c of props.containers) map.set(c.id, workerLabel(c));
  for (const w of props.archivedWorkers ?? []) map.set(w.id, workerLabel(w));
  return map;
});

// Grouped by owning worker; each group collapses on its own.
const groupedMappings = computed(() => {
  const groups = new Map<string, DomainMapping[]>();
  for (const m of mappings.value) {
    const arr = groups.get(m.workerId);
    if (arr) arr.push(m);
    else groups.set(m.workerId, [m]);
  }
  return [...groups.entries()]
    .map(([workerId, items]) => ({
      workerId,
      label: workerLabelById.value.get(workerId) || shortName(workerId),
      mappings: items,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
});

const collapsedGroups = ref<Set<string>>(new Set());
function toggleGroup(workerId: string) {
  const next = new Set(collapsedGroups.value);
  if (next.has(workerId)) next.delete(workerId);
  else next.add(workerId);
  collapsedGroups.value = next;
}

// O(1) lookup of a base domain's TLS challenge config (each row asks several times).
const baseDomainConfigByDomain = computed(() =>
  new Map(status.value.baseDomainConfigs.map((dc) => [dc.domain, dc])),
);

function getChallengeType(baseDomain: string): ChallengeType {
  return baseDomainConfigByDomain.value.get(baseDomain)?.challengeType ?? 'none';
}

function getDnsProvider(baseDomain: string): string | undefined {
  return baseDomainConfigByDomain.value.get(baseDomain)?.dnsProvider;
}

function challengeLabel(baseDomain: string): string {
  const type = getChallengeType(baseDomain);
  if (type === 'dns') return getDnsProvider(baseDomain) || 'dns';
  if (type === 'selfsigned') return 'self';
  return type;
}

function challengeTitle(baseDomain: string): string {
  const provider = getDnsProvider(baseDomain);
  return provider ? `TLS: dns:${provider}` : `TLS: ${getChallengeType(baseDomain)}`;
}

const selectedDomainsAllHaveTls = computed(() =>
  formBaseDomains.value.size > 0 && [...formBaseDomains.value].every((d) => getChallengeType(d) !== 'none'),
);

const availableProtocols = computed(() => {
  const hasTls = selectedDomainsAllHaveTls.value;
  return [
    { value: 'http' as const, disabled: false },
    { value: 'https' as const, disabled: !hasTls },
    { value: 'tcp' as const, disabled: !hasTls },
  ];
});

/**
 * Wildcard routing works on base domains with challenge `none` (plain HTTP),
 * `dns` (wildcard cert via DNS-01) or `selfsigned`; HTTP-01 ACME (`http`)
 * cannot issue wildcard certificates.
 */
const wildcardAllowed = computed(() =>
  formBaseDomains.value.size > 0 && [...formBaseDomains.value].every((d) => getChallengeType(d) !== 'http'),
);

function toggleBaseDomain(domain: string) {
  const next = new Set(formBaseDomains.value);
  if (next.has(domain)) {
    if (next.size > 1) next.delete(domain);
  } else {
    next.add(domain);
  }
  formBaseDomains.value = next;
}

function toggleProtocol(value: Protocol) {
  const next = new Set(formProtocols.value);
  if (value === 'tcp') {
    // TCP is exclusive — selecting it deselects http/https and vice versa.
    next.clear();
    next.add('tcp');
  } else {
    next.delete('tcp');
    if (next.has(value)) {
      if (next.size > 1) next.delete(value); // keep at least one protocol
    } else {
      next.add(value);
    }
  }
  formProtocols.value = next;
}

// Drop TLS-only protocols when the selected base domains have no TLS.
watch(selectedDomainsAllHaveTls, (hasTls) => {
  if (hasTls) return;
  const next = new Set(formProtocols.value);
  next.delete('https');
  next.delete('tcp');
  if (next.size === 0) next.add('http');
  formProtocols.value = next;
});

// A base domain that cannot issue wildcard certs clears the wildcard flag.
watch(wildcardAllowed, (allowed) => {
  if (!allowed) formWildcard.value = false;
});

function resetForm() {
  formSubdomain.value = '';
  formPath.value = '';
  formBaseDomains.value = new Set(status.value.baseDomains.length > 0 ? [status.value.baseDomains[0]!] : []);
  formProtocols.value = new Set(['http']);
  formWorkerId.value = undefined;
  formInternalPort.value = undefined;
  formAuthEnabled.value = false;
  formAuthUsername.value = '';
  formAuthPassword.value = '';
  formWildcard.value = false;
  formError.value = '';
  showForm.value = false;
}

async function handleCreate() {
  formError.value = '';
  if (!formWorkerId.value || !formInternalPort.value || formBaseDomains.value.size === 0 || formProtocols.value.size === 0) {
    formError.value = 'Select a worker, internal port, base domain, and protocol.';
    return;
  }
  const protocols = [...formProtocols.value];
  const domains = [...formBaseDomains.value];
  const useWildcard = formWildcard.value && wildcardAllowed.value;
  const workerId = formWorkerId.value;
  const internalPort = formInternalPort.value;
  // Every selected protocol × base domain becomes one mapping (single batch request).
  const items = domains.flatMap((baseDomain) =>
    protocols.map((protocol) => ({
      subdomain: formSubdomain.value,
      baseDomain,
      ...(protocol !== 'tcp' && formPath.value ? { path: formPath.value } : {}),
      protocol,
      ...(useWildcard ? { wildcard: true } : {}),
      workerId,
      internalPort,
      ...(protocol !== 'tcp' && formAuthEnabled.value && formAuthUsername.value && formAuthPassword.value
        ? { basicAuth: { username: formAuthUsername.value, password: formAuthPassword.value } }
        : {}),
    })),
  );
  saving.value = true;
  try {
    await createMappings(items);
    resetForm();
  } catch (err) {
    formError.value = fetchErrorMessage(err, 'Failed to create domain mapping');
  } finally {
    saving.value = false;
  }
}

async function handleRemove(m: DomainMapping) {
  try {
    await removeMapping(m.id);
  } catch (err) {
    toast.add({
      title: 'Could not remove the mapping',
      description: fetchErrorMessage(err, 'The domain mapping is still active.'),
      color: 'error',
      icon: 'i-lucide-circle-alert',
    });
  }
}

const PROTOCOL_COLORS: Record<Protocol, BadgeColor> = { http: 'info', https: 'success', tcp: 'secondary' };
const CHALLENGE_COLORS: Record<ChallengeType, BadgeColor> = { none: 'neutral', http: 'success', dns: 'info', selfsigned: 'warning' };

function mappingHost(m: DomainMapping): string {
  return `${m.wildcard ? '*.' : ''}${m.subdomain ? `${m.subdomain}.${m.baseDomain}` : m.baseDomain}${m.path || ''}`;
}

// An in-place download: window.open would spawn an in-app browser in an
// installed (standalone) PWA.
function downloadCaCert() {
  const a = document.createElement('a');
  a.href = '/api/domain-mapper/ca-cert';
  a.download = 'agentor-ca.crt';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
</script>

<template>
  <section class="space-y-2" aria-labelledby="domain-mappings-heading">
    <div class="flex items-center gap-2">
      <h2 id="domain-mappings-heading" class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
        <UIcon name="i-lucide-globe" class="size-3.5" />
        Domain mappings
      </h2>
      <UBadge v-if="mappings.length" color="neutral" variant="subtle" size="sm" class="tabular-nums">{{ mappings.length }}</UBadge>
      <div class="ms-auto flex items-center gap-1">
        <UButton
          v-if="status.hasSelfSignedCa"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-file-down"
          title="Download the CA certificate (trust it in your browser / OS for the self-signed domains)"
          @click="downloadCaCert"
        >
          CA cert
        </UButton>
        <UButton
          v-if="!showForm"
          size="xs"
          color="primary"
          variant="soft"
          icon="i-lucide-plus"
          aria-label="Add domain mapping"
          @click="showForm = true"
        >
          Add
        </UButton>
      </div>
    </div>

    <!-- Add mapping form -->
    <form
      v-if="showForm"
      class="space-y-2 rounded-lg border border-default bg-(--app-card-bg) p-2.5 text-xs"
      aria-label="New domain mapping"
      @submit.prevent="handleCreate"
    >
      <div class="flex gap-2">
        <div class="inline-flex shrink-0 overflow-hidden rounded-md border border-accented" role="group" aria-label="Protocol">
          <button
            v-for="p in availableProtocols"
            :key="p.value"
            type="button"
            :disabled="p.disabled"
            class="segmented-option"
            :title="p.disabled ? 'Needs a base domain with TLS' : `Route ${p.value}`"
            :aria-pressed="formProtocols.has(p.value)"
            @click="!p.disabled && toggleProtocol(p.value)"
          >
            {{ p.value }}
          </button>
        </div>
        <USelect
          v-model="formWorkerId"
          :items="workerItems"
          size="sm"
          :placeholder="workerItems.length ? 'Worker' : 'No running worker'"
          :disabled="workerItems.length === 0"
          aria-label="Worker"
          class="min-w-0 flex-1"
        />
      </div>
      <div class="flex items-center gap-2">
        <UInput
          v-model="formSubdomain"
          size="sm"
          placeholder="subdomain (optional)"
          aria-label="Subdomain (optional)"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="min-w-0 flex-1"
        />
        <span v-if="!multiDomain" class="shrink-0 font-mono text-muted">.{{ status.baseDomains[0] }}</span>
      </div>
      <!-- Several base domains: pick one or more (one mapping per domain). -->
      <div
        v-if="multiDomain"
        class="flex flex-wrap gap-1"
        role="group"
        aria-label="Base domains"
      >
        <button
          v-for="d in status.baseDomains"
          :key="d"
          type="button"
          class="segmented-option rounded-md border border-accented"
          :title="challengeTitle(d)"
          :aria-pressed="formBaseDomains.has(d)"
          @click="toggleBaseDomain(d)"
        >
          .{{ d }}
        </button>
      </div>
      <div class="flex items-center gap-2">
        <UInput
          v-if="!formProtocols.has('tcp')"
          v-model="formPath"
          size="sm"
          placeholder="path (optional, e.g. /api)"
          aria-label="Path (optional)"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="min-w-0 flex-1"
        />
        <UInput
          v-model.number="formInternalPort"
          type="number"
          min="1"
          max="65535"
          inputmode="numeric"
          enterkeyhint="done"
          size="sm"
          placeholder="Internal port"
          aria-label="Internal port"
          class="min-w-0 flex-1"
        />
      </div>

      <label
        class="option-row"
        :class="wildcardAllowed ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'"
        :title="wildcardAllowed
          ? 'Routes every single-label prefix of this host (e.g. foo.sub.domain.com) to the same worker. Works for http, https and tcp. TLS variants use a wildcard certificate issued once per host.'
          : 'Wildcard routing is unavailable when the selected base domain uses HTTP-01 ACME. Configure the base domain as :none (plain http), :dns:provider or :selfsigned to enable it.'"
      >
        <input
          v-model="formWildcard"
          type="checkbox"
          :disabled="!wildcardAllowed"
          class="mt-0.5 shrink-0 accent-(--ui-primary)"
          data-testid="wildcard-checkbox"
        >
        <span class="min-w-0 flex-1">
          <span class="font-medium text-highlighted">Wildcard subdomain</span>
          <span v-if="formWildcard && wildcardAllowed" class="mt-0.5 block truncate font-mono text-primary">
            matches *.{{ formSubdomain ? formSubdomain + '.' : '' }}{{ [...formBaseDomains][0] || status.baseDomains[0] }}
          </span>
          <span v-else class="mt-0.5 block text-muted">Also route any single-label prefix (e.g. *.sub.domain)</span>
        </span>
      </label>

      <div v-if="!formProtocols.has('tcp')" class="rounded-md border border-default">
        <label
          class="option-row option-row-flush"
          title="Protect this route with HTTP Basic authentication. Traefik returns 401 until the user provides a matching username and password."
        >
          <input
            v-model="formAuthEnabled"
            type="checkbox"
            class="mt-0.5 shrink-0 accent-(--ui-primary)"
            data-testid="basic-auth-checkbox"
          >
          <span class="min-w-0 flex-1">
            <span class="font-medium text-highlighted">Basic auth</span>
            <span v-if="!formAuthEnabled" class="mt-0.5 block text-muted">
              Prompt for a username and password before routing (HTTP 401 challenge)
            </span>
          </span>
        </label>
        <div v-if="formAuthEnabled" class="flex gap-2 px-2 pb-2">
          <UInput
            v-model="formAuthUsername"
            size="sm"
            placeholder="Username"
            aria-label="Username"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="min-w-0 flex-1"
          />
          <UInput
            v-model="formAuthPassword"
            type="password"
            size="sm"
            placeholder="Password"
            aria-label="Password"
            autocomplete="new-password"
            class="min-w-0 flex-1"
          />
        </div>
      </div>
      <div v-else class="option-row" data-testid="tcp-no-auth-hint">
        <UIcon name="i-lucide-info" class="mt-0.5 size-3.5 shrink-0 text-muted" />
        <span class="min-w-0 flex-1">
          <span class="font-medium text-highlighted">Basic auth</span>
          <span class="mt-0.5 block leading-snug text-muted">
            HTTP-level authentication does not apply to TCP routes — Traefik
            forwards raw bytes and cannot read HTTP headers. Use IP-level
            restrictions or a protocol-aware reverse proxy inside the worker.
          </span>
        </span>
      </div>

      <p v-if="formError" role="alert" class="flex items-start gap-1.5 text-error" data-testid="domain-mapping-error">
        <UIcon name="i-lucide-circle-alert" class="mt-px size-3.5 shrink-0" />
        <span class="min-w-0 flex-1">{{ formError }}</span>
      </p>
      <div class="flex justify-end gap-1.5">
        <UButton size="xs" color="neutral" variant="ghost" @click="resetForm">Cancel</UButton>
        <UButton size="xs" type="submit" :loading="saving">Add mapping</UButton>
      </div>
    </form>

    <p v-if="mappings.length === 0 && !showForm" class="rounded-lg border border-dashed border-default px-3 py-3 text-center text-xs text-muted">
      No domain mappings. Route a (sub)domain to a worker port with <span class="font-medium text-toned">Add</span>.
    </p>

    <!-- Mappings, grouped by worker -->
    <div v-for="g in groupedMappings" :key="g.workerId" class="space-y-1">
      <button
        type="button"
        class="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs font-medium text-toned hover:bg-elevated hover:text-highlighted transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        :aria-expanded="!collapsedGroups.has(g.workerId)"
        @click="toggleGroup(g.workerId)"
      >
        <UIcon
          :name="collapsedGroups.has(g.workerId) ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'"
          class="size-3.5 shrink-0 text-dimmed"
        />
        <span class="min-w-0 flex-1 truncate" :title="g.label">{{ g.label }}</span>
        <UBadge color="neutral" variant="subtle" size="sm" class="tabular-nums">{{ g.mappings.length }}</UBadge>
      </button>
      <ul v-if="!collapsedGroups.has(g.workerId)" class="space-y-1 ps-2">
        <li
          v-for="m in g.mappings"
          :key="m.id"
          class="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-default bg-(--app-card-bg) px-2 py-1 text-xs"
        >
          <UBadge :color="PROTOCOL_COLORS[m.protocol]" variant="subtle" size="sm" class="shrink-0">{{ m.protocol }}</UBadge>
          <UBadge :color="CHALLENGE_COLORS[getChallengeType(m.baseDomain)]" variant="outline" size="sm" class="shrink-0" :title="challengeTitle(m.baseDomain)">
            {{ challengeLabel(m.baseDomain) }}
          </UBadge>
          <UBadge v-if="m.wildcard" color="primary" variant="subtle" size="sm" class="shrink-0" title="Also matches any single-label subdomain of this host">
            wildcard
          </UBadge>
          <span class="flex min-w-0 flex-1 basis-32 items-center gap-1.5">
            <span class="min-w-0 truncate font-mono text-highlighted" :title="mappingHost(m)">{{ mappingHost(m) }}</span>
            <UIcon v-if="m.basicAuth" name="i-lucide-lock" class="size-3.5 shrink-0 text-warning" role="img" aria-label="Basic auth enabled" />
            <UIcon name="i-lucide-arrow-right" class="size-3 shrink-0 text-dimmed" aria-hidden="true" />
            <span class="shrink-0 font-mono text-muted">:{{ m.internalPort }}</span>
          </span>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            title="Remove mapping"
            aria-label="Remove mapping"
            class="-my-1 ms-auto shrink-0 text-dimmed hover:text-error pointer-coarse:p-2"
            @click="handleRemove(m)"
          />
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.segmented-option {
  padding: 0.25rem 0.5rem;
  font-size: 0.75rem;
  line-height: 1rem;
  font-weight: 500;
  color: var(--ui-text-muted);
  background: var(--ui-bg);
  transition: background-color 0.15s, color 0.15s;
}

.segmented-option + .segmented-option:not(.rounded-md) {
  border-inline-start: 1px solid var(--ui-border-accented);
}

.segmented-option:hover:not(:disabled) {
  color: var(--ui-text-highlighted);
}

.segmented-option[aria-pressed="true"] {
  background: var(--ui-primary);
  color: var(--ui-text-inverted);
}

.segmented-option:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.segmented-option:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

.option-row {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.375rem 0.5rem;
  border-radius: 0.375rem;
  border: 1px solid var(--ui-border);
}

.option-row-flush {
  border: 0;
}

label.option-row:not(.cursor-not-allowed):hover {
  background: var(--ui-bg-elevated);
}

@media (pointer: coarse) {
  .segmented-option {
    padding-block: 0.5rem;
  }
}
</style>
