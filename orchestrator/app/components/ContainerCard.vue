<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { ContainerInfo, WorkerMetrics } from '~/types';
import { workerLabel, workerStatusColor, workerErrorHint, isTransitionalStatus } from '~/utils/worker';

const props = defineProps<{
  container: ContainerInfo;
  /** The worker of the focused pane tab — highlighted. */
  isActive?: boolean;
  /** Live resource metrics for this worker (polled once in the sidebar). */
  metric?: WorkerMetrics | null;
  /** Show the drag handle (only in the unfiltered list). */
  reorderable?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}>();

const emit = defineEmits<{
  /** Move the card one step up (-1) or down (+1) — Alt+↑/↓ or the menu. */
  move: [delta: -1 | 1];
}>();

const actions = useWorkerActions();
const { openEnvironments, openAccount } = useDashboardModals();

const id = computed(() => props.container.id);
const label = computed(() => workerLabel(props.container));
const nameId = computed(() => `worker-name-${props.container.id}`);
const status = computed(() => props.container.status);
const statusColor = computed(() => workerStatusColor(status.value));
const errorHint = computed(() => workerErrorHint(props.container));
const isRunning = computed(() => status.value === 'running');
const isStopped = computed(() => status.value === 'stopped');
const busy = computed(() => actions.busyIds.has(id.value));
const exporting = computed(() => actions.exportingIds.has(id.value));

// The modals mount on first open only and stay mounted afterwards (so their
// close transition can play) — not one modal pair per card on every refresh.
const showSettings = ref(false);
const showUpload = ref(false);
const settingsMounted = ref(false);
const uploadMounted = ref(false);

function openSettings() {
  settingsMounted.value = true;
  showSettings.value = true;
}

function openUpload() {
  uploadMounted.value = true;
  showUpload.value = true;
}

// The settings modal closes first (it keeps its draft for the way back); the
// next modal opens after its exit transition.
function manageEnvironments() {
  showSettings.value = false;
  openEnvironments(props.container.environmentId, true);
}

function manageSshKeys() {
  showSettings.value = false;
  openAccount('ssh', true);
}

const menuItems = computed<DropdownMenuItem[][]>(() => {
  const lifecycle: DropdownMenuItem[] = [];
  if (isStopped.value) {
    lifecycle.push({ label: 'Start', icon: 'i-lucide-play', onSelect: () => actions.start(id.value) });
  }
  if (isRunning.value || status.value === 'error') {
    lifecycle.push({ label: 'Restart', icon: 'i-lucide-rotate-cw', onSelect: () => actions.restart(id.value) });
  }
  if (isRunning.value) {
    lifecycle.push({ label: 'Stop', icon: 'i-lucide-square', onSelect: () => actions.stop(id.value) });
  }
  lifecycle.push({ label: 'Rebuild', icon: 'i-lucide-hammer', onSelect: () => actions.rebuild(id.value) });

  const files: DropdownMenuItem[] = [];
  if (isRunning.value) {
    files.push(
      { label: 'Upload to workspace', icon: 'i-lucide-upload', onSelect: openUpload },
      { label: 'Download workspace', icon: 'i-lucide-download', onSelect: () => actions.downloadWorkspace(id.value) },
    );
  }
  if (isRunning.value || isStopped.value) {
    files.push({
      label: exporting.value ? 'Exporting…' : 'Export worker',
      icon: 'i-lucide-package',
      loading: exporting.value,
      disabled: exporting.value,
      onSelect: () => actions.exportWorker(id.value),
    });
  }

  const order: DropdownMenuItem[] = [
    { label: 'Move up', icon: 'i-lucide-arrow-up', kbds: ['alt', 'arrowup'], disabled: !props.canMoveUp, onSelect: () => emit('move', -1) },
    { label: 'Move down', icon: 'i-lucide-arrow-down', kbds: ['alt', 'arrowdown'], disabled: !props.canMoveDown, onSelect: () => emit('move', 1) },
  ];

  const danger: DropdownMenuItem[] = [
    { label: 'Archive', icon: 'i-lucide-archive', color: 'warning', onSelect: () => actions.archive(id.value) },
    { label: 'Remove', icon: 'i-lucide-trash-2', color: 'error', onSelect: () => actions.remove(id.value) },
  ];

  return [lifecycle, files, order, danger].filter((group) => group.length > 0);
});

/**
 * Alt+↑ / Alt+↓ anywhere inside the card moves it. Handled in the capture
 * phase and not passed on, so the focused control never also acts on the key
 * — the "More actions" trigger, for one, opens its menu on ArrowDown whatever
 * the modifiers, which would anchor the menu to a card that just moved.
 */
function onKeydownCapture(event: KeyboardEvent) {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'ArrowUp' && props.canMoveUp) emit('move', -1);
  else if (event.key === 'ArrowDown' && props.canMoveDown) emit('move', 1);
}

function metricColor(p: number) {
  return p >= 80 ? 'text-error' : p >= 50 ? 'text-warning' : 'text-muted';
}
</script>

<template>
  <article
    class="worker-card group/card relative rounded-lg border p-3 transition-[background-color,border-color,box-shadow]"
    :class="[
      isActive ? 'worker-card-active' : '',
      isStopped ? 'worker-card-stopped' : '',
      status === 'error' ? 'worker-card-error' : '',
    ]"
    :data-reorder-id="container.id"
    :data-status="status"
    :aria-labelledby="nameId"
    @keydown.capture="onKeydownCapture"
  >
    <!-- Header: drag handle, name (opens settings), badges. The name truncates
         so the status badge always stays in view. -->
    <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0">
      <span
        v-if="reorderable"
        data-reorder-handle
        class="reorder-handle"
        title="Drag to reorder (or Alt+↑ / Alt+↓)"
        aria-hidden="true"
      >
        <UIcon name="i-lucide-grip-vertical" class="size-4" />
      </span>
      <h3 class="min-w-[8rem] flex-1 basis-0 text-sm font-semibold leading-5">
        <button
          :id="nameId"
          type="button"
          class="worker-card-name block max-w-full truncate rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          :title="label"
          @click="openSettings"
        >
          {{ label }}
        </button>
      </h3>
      <div class="ms-auto flex items-center gap-1 shrink-0">
        <UIcon
          v-if="busy"
          name="i-lucide-loader-circle"
          class="size-3.5 animate-spin text-muted"
          role="img"
          aria-label="Working"
        />
        <UTooltip v-if="container.pendingRebuild" text="Settings changed — rebuild to apply">
          <UBadge color="warning" variant="subtle" size="sm" tabindex="0">rebuild pending</UBadge>
        </UTooltip>
        <UTooltip v-if="errorHint" :text="errorHint" :content="{ side: 'bottom' }">
          <UBadge color="error" variant="subtle" size="sm" icon="i-lucide-circle-alert" tabindex="0">
            error
          </UBadge>
        </UTooltip>
        <UBadge
          v-else
          :color="statusColor"
          variant="subtle"
          size="sm"
          :icon="isTransitionalStatus(status) ? 'i-lucide-loader-circle' : undefined"
          :ui="{ leadingIcon: 'animate-spin motion-reduce:animate-none' }"
        >
          {{ status }}
        </UBadge>
      </div>
    </div>

    <!-- Live metrics (running only); wraps instead of scrolling when narrow. -->
    <div
      v-if="isRunning && metric"
      class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono tabular-nums"
      data-testid="worker-metrics"
    >
      <span
        class="inline-flex items-center gap-1 whitespace-nowrap"
        :class="metricColor(metric.cpuUtilization)"
        :title="`CPU ${metric.cpuUtilization.toFixed(1)}% of host`"
      >
        <UIcon name="i-lucide-cpu" class="size-3.5" />{{ Math.round(metric.cpuUtilization) }}%
      </span>
      <span
        class="inline-flex items-center gap-1 whitespace-nowrap"
        :class="metricColor(metric.memoryUtilization)"
        :title="`Memory used${metric.memoryLimitBytes ? ` of ${formatBytes(metric.memoryLimitBytes)}` : ''}`"
      >
        <UIcon name="i-lucide-memory-stick" class="size-3.5" />{{ formatBytes(metric.memoryUsedBytes) }}
      </span>
      <span class="inline-flex items-center gap-1 whitespace-nowrap text-muted" title="Disk used (container filesystem + /workspace + agent data)">
        <UIcon name="i-lucide-hard-drive" class="size-3.5" />{{ formatBytes(metric.diskUsedBytes) }}
      </span>
      <span class="inline-flex items-center gap-1 whitespace-nowrap text-dimmed" title="Network throughput (down / up)">
        <UIcon name="i-lucide-arrow-down" class="size-3.5" />{{ formatRate(metric.netRxBytesPerSec) }}
        <UIcon name="i-lucide-arrow-up" class="size-3.5" />{{ formatRate(metric.netTxBytesPerSec) }}
      </span>
    </div>

    <!-- Actions: views (running only) left; settings + overflow menu right. -->
    <div class="mt-2.5 flex flex-wrap items-center gap-1">
      <template v-if="isRunning">
        <UTooltip text="Terminal">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-terminal" aria-label="Terminal" class="card-action" @click="actions.openPane(container.id, 'terminal')" />
        </UTooltip>
        <UTooltip text="Editor">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-code" aria-label="Editor" class="card-action" @click="actions.openPane(container.id, 'editor')" />
        </UTooltip>
        <UTooltip text="Desktop">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-monitor" aria-label="Desktop" class="card-action" @click="actions.openPane(container.id, 'desktop')" />
        </UTooltip>
        <UTooltip text="Apps">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-layout-grid" aria-label="Apps" class="card-action" @click="actions.openPane(container.id, 'apps')" />
        </UTooltip>
      </template>
      <UButton
        v-else-if="isStopped"
        size="sm"
        color="neutral"
        variant="soft"
        icon="i-lucide-play"
        class="card-action"
        :loading="busy"
        @click="actions.start(container.id)"
      >
        Start
      </UButton>
      <!-- A failed worker: restart its container, or rebuild when none could be created. -->
      <UButton
        v-else-if="status === 'error'"
        size="sm"
        color="neutral"
        variant="soft"
        :icon="container.containerId ? 'i-lucide-rotate-cw' : 'i-lucide-hammer'"
        class="card-action"
        :loading="busy"
        @click="container.containerId ? actions.restart(container.id) : actions.rebuild(container.id)"
      >
        {{ container.containerId ? 'Restart' : 'Rebuild' }}
      </UButton>

      <div class="ms-auto flex items-center gap-1">
        <UTooltip text="Settings">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-settings-2" aria-label="Settings" class="card-action" @click="openSettings" />
        </UTooltip>
        <UDropdownMenu :items="menuItems" :content="{ align: 'end' }" :ui="{ content: 'min-w-52' }">
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-ellipsis" aria-label="More actions" title="More actions" class="card-action" />
        </UDropdownMenu>
      </div>
    </div>

    <UploadModal
      v-if="uploadMounted"
      v-model:open="showUpload"
      :container-id="container.id"
      :container-name="label"
    />

    <ContainerDetailModal
      v-if="settingsMounted"
      v-model:open="showSettings"
      :container="container"
      @manage-environments="manageEnvironments"
      @manage-ssh-keys="manageSshKeys"
    />
  </article>
</template>

<style scoped>
.worker-card {
  background: var(--app-card-bg);
  border-color: var(--app-card-border);
}

.worker-card:hover {
  border-color: var(--ui-border-accented);
}

.worker-card-active,
.worker-card-active:hover {
  border-color: color-mix(in oklab, var(--ui-primary) 55%, transparent);
  background: color-mix(in oklab, var(--ui-primary) 6%, var(--app-card-bg));
  box-shadow: 0 0 0 1px color-mix(in oklab, var(--ui-primary) 25%, transparent);
}

.worker-card-error {
  border-color: color-mix(in oklab, var(--ui-error) 45%, transparent);
}

.worker-card-name {
  color: var(--ui-text-highlighted);
}

.worker-card-name:hover {
  color: var(--ui-primary);
}

/* Stopped workers recede: muted surface and name, the controls stay legible. */
.worker-card-stopped {
  background: var(--app-card-bg-muted);
  border-style: dashed;
}

.worker-card-stopped .worker-card-name {
  color: var(--ui-text-muted);
}

.worker-card-stopped [data-testid="worker-metrics"] {
  opacity: 0.7;
}

[data-reorder-dragging="true"].worker-card {
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.18), 0 0 0 1px var(--ui-border-accented);
  cursor: grabbing;
}

/* Drag handle: subtle until the card is hovered; always visible on touch. */
.reorder-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-inline-start: -0.375rem;
  padding: 0.125rem 0;
  border-radius: 0.25rem;
  color: var(--ui-text-dimmed);
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  opacity: 0.55;
  transition: opacity 0.15s, color 0.15s;
}

.worker-card:hover .reorder-handle,
.worker-card:focus-within .reorder-handle {
  opacity: 1;
}

.reorder-handle:hover {
  color: var(--ui-text-highlighted);
}

@media (pointer: coarse) {
  .reorder-handle {
    opacity: 1;
    padding: 0.5rem 0.25rem;
    margin-block: -0.5rem;
  }

  .card-action {
    padding: 0.5rem;
  }
}
</style>
