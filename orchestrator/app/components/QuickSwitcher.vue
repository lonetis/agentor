<script setup lang="ts">
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui';
import type { ContainerInfo } from '~/types';
import { workerLabel } from '~/utils/worker';

/**
 * Quick switcher (⌘K / Ctrl+K): jump to a worker's terminal, editor, desktop
 * or apps, start a stopped one, or open the dashboard's main dialogs.
 */

const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();
const { containers } = useContainers();
const { isAdmin } = useAuth();
const actions = useWorkerActions();
const { openCreateWorker, openEnvironments, openAccount, systemSettingsOpen } = useDashboardModals();

// The chosen action runs once the switcher has left (`after:leave`, a timer as
// a fallback), not while it is still closing: Reka then hands focus back to
// whatever had it before ⌘K — typically a terminal — which would otherwise
// steal the focus a newly opened terminal asked for (typing would go to the
// old worker's shell), and a dialog opened at once would stack its backdrop
// on the closing one.
let pendingAction: (() => unknown) | null = null;
let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

function run(fn: () => unknown) {
  pendingAction = fn;
  open.value = false;
  clearTimeout(fallbackTimer);
  fallbackTimer = setTimeout(runPendingAction, 600);
}

function runPendingAction() {
  clearTimeout(fallbackTimer);
  const fn = pendingAction;
  pendingAction = null;
  fn?.();
}

// One more task: the focus restore runs as the content unmounts.
function onAfterLeave() {
  setTimeout(runPendingAction, 0);
}

onBeforeUnmount(() => clearTimeout(fallbackTimer));

function workerItems(c: ContainerInfo): CommandPaletteItem[] {
  if (c.status === 'running') {
    return [
      { label: 'Open terminal', icon: 'i-lucide-terminal', onSelect: () => run(() => actions.openPane(c.id, 'terminal')) },
      { label: 'Open editor', icon: 'i-lucide-code', onSelect: () => run(() => actions.openPane(c.id, 'editor')) },
      { label: 'Open desktop', icon: 'i-lucide-monitor', onSelect: () => run(() => actions.openPane(c.id, 'desktop')) },
      { label: 'Open apps', icon: 'i-lucide-layout-grid', onSelect: () => run(() => actions.openPane(c.id, 'apps')) },
    ];
  }
  if (c.status === 'stopped') {
    return [{ label: 'Start', icon: 'i-lucide-play', onSelect: () => run(() => actions.start(c.id)) }];
  }
  if (c.status === 'error') {
    return [{ label: 'Restart', icon: 'i-lucide-rotate-cw', onSelect: () => run(() => actions.restart(c.id)) }];
  }
  return [];
}

const groups = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => [
  {
    id: 'workers',
    label: 'Workers',
    items: containers.value.map((c) => {
      const children = workerItems(c);
      return {
        label: workerLabel(c),
        suffix: c.status,
        icon: c.status === 'running' ? 'i-lucide-server' : 'i-lucide-server-off',
        disabled: children.length === 0,
        children,
        placeholder: `${workerLabel(c)} — choose an action`,
      };
    }),
  },
  {
    id: 'actions',
    label: 'Actions',
    items: [
      { label: 'New worker', icon: 'i-lucide-plus', onSelect: () => run(openCreateWorker) },
      { label: 'Environments', icon: 'i-lucide-layers', onSelect: () => run(() => openEnvironments()) },
      { label: 'Account settings', icon: 'i-lucide-user', onSelect: () => run(() => openAccount()) },
      ...(isAdmin.value
        ? [
            { label: 'Logs', icon: 'i-lucide-scroll-text', onSelect: () => run(actions.openLogs) },
            { label: 'System settings', icon: 'i-lucide-sliders-horizontal', onSelect: () => run(() => { systemSettingsOpen.value = true; }) },
          ]
        : []),
    ],
  },
]);
</script>

<template>
  <UModal v-model:open="open" :content="dialogContent" :ui="{ content: 'max-w-lg modal-sheet' }" @after:leave="onAfterLeave">
    <template #content>
      <h2 :id="titleId" class="sr-only">Quick switcher</h2>
      <UCommandPalette
        :groups="groups"
        placeholder="Search workers and actions…"
        close
        class="h-full max-h-[min(28rem,80dvh)]"
        @update:open="(value: boolean) => { if (!value) open = false }"
      />
    </template>
  </UModal>
</template>
