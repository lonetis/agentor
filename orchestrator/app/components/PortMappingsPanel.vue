<script setup lang="ts">
import type { ContainerInfo, ArchivedWorker, PortMapping } from '~/types';
import { workerLabel } from '~/utils/worker';

const props = defineProps<{
  containers: ContainerInfo[];
  archivedWorkers?: ArchivedWorker[];
}>();

const toast = useToast();
const { mappings, createMapping, removeMapping } = usePortMappings();

const TYPE_ITEMS = [
  { label: 'internal', value: 'localhost', description: 'Host only (127.0.0.1)' },
  { label: 'external', value: 'external', description: 'Reachable from the network' },
];

const showForm = ref(false);
const saving = ref(false);
const formType = ref<string>('localhost');
const formExternalPort = ref<number | undefined>();
const formWorkerId = ref<string | undefined>();
const formInternalPort = ref<number | undefined>();
const formError = ref('');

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
  const groups = new Map<string, PortMapping[]>();
  for (const m of mappings.value) {
    const arr = groups.get(m.workerId);
    if (arr) arr.push(m);
    else groups.set(m.workerId, [m]);
  }
  return [...groups.entries()]
    .map(([workerId, items]) => ({
      workerId,
      label: workerLabelById.value.get(workerId) || shortName(workerId),
      mappings: [...items].sort((a, b) => a.externalPort - b.externalPort),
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

function resetForm() {
  formType.value = 'localhost';
  formExternalPort.value = undefined;
  formWorkerId.value = undefined;
  formInternalPort.value = undefined;
  formError.value = '';
  showForm.value = false;
}

async function handleCreate() {
  formError.value = '';
  if (!formWorkerId.value || !formExternalPort.value || !formInternalPort.value) {
    formError.value = 'Choose a running worker and enter both ports.';
    return;
  }
  saving.value = true;
  try {
    await createMapping({
      externalPort: formExternalPort.value,
      type: formType.value === 'external' ? 'external' : 'localhost',
      workerId: formWorkerId.value,
      internalPort: formInternalPort.value,
    });
    resetForm();
  } catch (err) {
    // Keep the form and the entered values so a rejected mapping (port in
    // use 409, stopped worker, validation 400) can be corrected.
    formError.value = fetchErrorMessage(err, 'Failed to create port mapping');
  } finally {
    saving.value = false;
  }
}

async function handleRemove(m: PortMapping) {
  try {
    await removeMapping(m.externalPort);
  } catch (err) {
    toast.add({
      title: 'Could not remove the mapping',
      description: fetchErrorMessage(err, `Port ${m.externalPort} is still mapped.`),
      color: 'error',
      icon: 'i-lucide-circle-alert',
    });
  }
}
</script>

<template>
  <section class="space-y-2" aria-labelledby="port-mappings-heading">
    <div class="flex items-center gap-2">
      <h2 id="port-mappings-heading" class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
        <UIcon name="i-lucide-plug" class="size-3.5" />
        Port mappings
      </h2>
      <UBadge v-if="mappings.length" color="neutral" variant="subtle" size="sm" class="tabular-nums">{{ mappings.length }}</UBadge>
      <UButton
        v-if="!showForm"
        size="xs"
        color="primary"
        variant="soft"
        icon="i-lucide-plus"
        class="ms-auto"
        aria-label="Add port mapping"
        @click="showForm = true"
      >
        Add
      </UButton>
    </div>

    <!-- Add mapping form -->
    <form
      v-if="showForm"
      class="space-y-2 rounded-lg border border-default bg-(--app-card-bg) p-2.5"
      aria-label="New port mapping"
      @submit.prevent="handleCreate"
    >
      <div class="flex gap-2">
        <USelect
          v-model="formType"
          :items="TYPE_ITEMS"
          size="sm"
          aria-label="Mapping type"
          class="w-28 shrink-0"
          :content="{ align: 'start' }"
        />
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
          v-model.number="formExternalPort"
          type="number"
          min="1"
          max="65535"
          inputmode="numeric"
          enterkeyhint="done"
          size="sm"
          placeholder="Ext port"
          aria-label="External port"
          class="min-w-0 flex-1"
        />
        <UIcon name="i-lucide-arrow-right" class="size-3.5 shrink-0 text-dimmed" aria-hidden="true" />
        <UInput
          v-model.number="formInternalPort"
          type="number"
          min="1"
          max="65535"
          inputmode="numeric"
          enterkeyhint="done"
          size="sm"
          placeholder="Int port"
          aria-label="Internal port"
          class="min-w-0 flex-1"
        />
      </div>
      <p v-if="formError" role="alert" class="flex items-start gap-1.5 text-xs text-error">
        <UIcon name="i-lucide-circle-alert" class="mt-px size-3.5 shrink-0" />
        <span>{{ formError }}</span>
      </p>
      <div class="flex justify-end gap-1.5">
        <UButton size="xs" color="neutral" variant="ghost" @click="resetForm">Cancel</UButton>
        <UButton size="xs" type="submit" :loading="saving">Add mapping</UButton>
      </div>
    </form>

    <p v-if="mappings.length === 0 && !showForm" class="rounded-lg border border-dashed border-default px-3 py-3 text-center text-xs text-muted">
      No port mappings. Expose a worker port on the host with <span class="font-medium text-toned">Add</span>.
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
          :key="m.externalPort"
          class="flex min-w-0 items-center gap-1.5 rounded-md border border-default bg-(--app-card-bg) px-2 py-1 text-xs"
        >
          <UBadge :color="m.type === 'localhost' ? 'info' : 'warning'" variant="subtle" size="sm" class="shrink-0">
            {{ m.type === 'localhost' ? 'internal' : 'external' }}
          </UBadge>
          <span class="shrink-0 font-mono text-highlighted">:{{ m.externalPort }}</span>
          <UIcon name="i-lucide-arrow-right" class="size-3 shrink-0 text-dimmed" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate font-mono text-muted">:{{ m.internalPort }}</span>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            title="Remove mapping"
            aria-label="Remove mapping"
            class="-my-1 shrink-0 text-dimmed hover:text-error pointer-coarse:p-2"
            @click="handleRemove(m)"
          />
        </li>
      </ul>
    </div>
  </section>
</template>
