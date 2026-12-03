<script setup lang="ts">
import type { ArchivedWorker } from '~/types';
import { workerLabel } from '~/utils/worker';

const props = defineProps<{
  worker: ArchivedWorker;
  /** Name of the worker's environment, when it still exists. */
  environmentName?: string;
}>();

const actions = useWorkerActions();

const label = computed(() => workerLabel(props.worker));
const busy = computed(() => actions.busyIds.has(props.worker.id));

const archivedAt = computed(() => new Date(props.worker.archivedAt || props.worker.updatedAt || props.worker.createdAt));
const formattedDate = computed(() =>
  archivedAt.value.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }),
);
</script>

<template>
  <div
    class="archived-card flex items-center gap-2 rounded-lg border border-default px-2.5 py-2"
    :aria-label="`Archived worker ${label}`"
    role="group"
  >
    <div class="min-w-0 flex-1">
      <h3 class="truncate text-sm font-medium text-toned" :title="label">{{ label }}</h3>
      <p class="flex min-w-0 items-center gap-1 text-xs text-muted">
        <time :datetime="archivedAt.toISOString()" :title="archivedAt.toLocaleString()" class="shrink-0">Archived {{ formattedDate }}</time>
        <template v-if="environmentName">
          <span aria-hidden="true">·</span>
          <span class="inline-flex min-w-0 items-center gap-1" :title="`Environment: ${environmentName}`">
            <UIcon name="i-lucide-layers" class="size-3 shrink-0" />
            <span class="truncate">{{ environmentName }}</span>
          </span>
        </template>
      </p>
    </div>
    <div class="flex shrink-0 items-center gap-1">
      <UIcon v-if="busy" name="i-lucide-loader-circle" class="size-3.5 animate-spin text-muted" role="img" aria-label="Working" />
      <UTooltip text="Unarchive">
        <UButton
          size="sm"
          color="primary"
          variant="soft"
          icon="i-lucide-archive-restore"
          aria-label="Unarchive"
          class="pointer-coarse:p-2"
          @click="actions.unarchive(worker.id)"
        />
      </UTooltip>
      <UTooltip text="Delete">
        <UButton
          size="sm"
          color="error"
          variant="ghost"
          icon="i-lucide-trash-2"
          aria-label="Delete"
          class="pointer-coarse:p-2"
          @click="actions.deleteArchived(worker.id)"
        />
      </UTooltip>
    </div>
  </div>
</template>

<style scoped>
.archived-card {
  background: var(--app-card-bg-muted);
}
</style>
