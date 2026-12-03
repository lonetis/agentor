<script setup lang="ts">
import { workerLabel, workerStatusColor } from '~/utils/worker';

// Empty pane area: with workers, offer their terminals (in the sidebar order);
// without, the call to create the first one.
const { containers } = useContainers();
const { openCreateWorker } = useDashboardModals();
const actions = useWorkerActions();

const MAX_LISTED = 6;
const listed = computed(() => containers.value.slice(0, MAX_LISTED));
const hiddenCount = computed(() => Math.max(0, containers.value.length - MAX_LISTED));
</script>

<template>
  <!-- inline-size containment: long worker names must not widen the pane area
       (its flex parents size to the content's min-content). -->
  <div class="flex h-full w-full overflow-y-auto p-4 text-muted bg-(--terminal-bg) [contain:inline-size]">
    <!-- m-auto (not align-items) centres it and keeps the top reachable when it overflows. -->
    <div v-if="containers.length > 0" class="m-auto w-full max-w-sm">
      <div class="mb-4 text-center">
        <UIcon name="i-lucide-terminal" class="mx-auto mb-3 size-10 text-dimmed" />
        <h2 class="text-sm font-semibold text-highlighted">Open a worker</h2>
        <p class="mt-1 text-xs text-muted">Pick a worker to open its terminal, or create a new one.</p>
      </div>
      <ul class="divide-y divide-default overflow-hidden rounded-lg border border-default bg-default" aria-label="Workers">
        <li v-for="c in listed" :key="c.id" class="flex items-center gap-2 px-3 py-2">
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-medium text-highlighted" :title="workerLabel(c)">{{ workerLabel(c) }}</span>
          </span>
          <UButton
            v-if="c.status === 'running'"
            size="sm"
            color="neutral"
            variant="soft"
            icon="i-lucide-terminal"
            :aria-label="`Open terminal of ${workerLabel(c)}`"
            @click="actions.openPane(c.id, 'terminal')"
          >
            Open terminal
          </UButton>
          <UButton
            v-else-if="c.status === 'stopped'"
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-lucide-play"
            :aria-label="`Start ${workerLabel(c)}`"
            :loading="actions.busyIds.has(c.id)"
            @click="actions.start(c.id)"
          >
            Start
          </UButton>
          <UBadge v-else :color="workerStatusColor(c.status)" variant="subtle" size="sm">{{ c.status }}</UBadge>
        </li>
      </ul>
      <p v-if="hiddenCount > 0" class="mt-2 text-center text-xs text-muted">
        and {{ hiddenCount }} more in the sidebar
      </p>
      <div class="mt-4 text-center">
        <UButton color="neutral" variant="outline" icon="i-lucide-plus" @click="openCreateWorker()">New worker</UButton>
      </div>
      <p class="mt-4 hidden items-center justify-center gap-1 text-xs text-dimmed pointer-fine:flex">
        <UKbd value="meta" /> <UKbd value="k" /> <span class="ms-1">opens the quick switcher</span>
      </p>
    </div>

    <div v-else class="m-auto text-center">
      <UIcon name="i-lucide-terminal" class="mx-auto mb-4 size-14 text-dimmed" />
      <p class="text-sm">Create a worker from the sidebar to get started</p>
      <UButton class="mt-4" icon="i-lucide-plus" @click="openCreateWorker()">Create worker</UButton>
    </div>
  </div>
</template>
