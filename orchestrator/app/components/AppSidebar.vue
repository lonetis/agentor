<script setup lang="ts">
import type { ContainerInfo } from '~/types';
import type { WorkerFilter } from '~/composables/useUiState';

const emit = defineEmits<{
  toggleCollapse: [];
}>();

const { user: currentUser, isAdmin, signOut } = useAuth();
const { state: uiState, setActiveTab, setWorkerFilter, setArchivedCollapsed } = useUiState();
const { containers, loaded: containersLoaded, holdUpdates, releaseUpdates } = useContainers();
const { archivedWorkers } = useArchivedWorkers();
const { workers: workerMetrics } = useWorkerMetrics();
const { status: domainMapperStatus } = useDomainMappings();
const { tabs: paneTabs, activeTabId } = useSplitPanes();
const actions = useWorkerActions();
const { openCreateWorker, openEnvironments, openAccount, systemSettingsOpen, usersOpen } = useDashboardModals();
const { environments } = useEnvironments();

// --- Section tabs ---

type SidebarTabId = 'workers' | 'mappings' | 'usage' | 'system';

interface SidebarTabDef {
  id: SidebarTabId;
  label: string;
  icon: string;
}

// Counts live inside the tabs (filter, section headers), so the tab strip fits
// four plain labels even in the narrow phone overlay.
const visibleTabs = computed<SidebarTabDef[]>(() => {
  const items: SidebarTabDef[] = [
    { id: 'workers', label: 'Workers', icon: 'i-lucide-server' },
    { id: 'mappings', label: 'Mappings', icon: 'i-lucide-plug' },
    { id: 'usage', label: 'Usage', icon: 'i-lucide-activity' },
  ];
  // Every action in the System tab calls an admin-only endpoint.
  if (isAdmin.value) items.push({ id: 'system', label: 'System', icon: 'i-lucide-settings' });
  return items;
});

// Tabs of earlier versions, persisted in localStorage, land on their new home.
const LEGACY_TABS: Record<string, SidebarTabId> = {
  stopped: 'workers',
  archived: 'workers',
  ports: 'mappings',
  domains: 'mappings',
};

const activeTab = computed<SidebarTabId>(() => {
  const stored = uiState.value.sidebar.activeTab;
  const id = (LEGACY_TABS[stored] ?? stored) as SidebarTabId;
  return visibleTabs.value.some((t) => t.id === id) ? id : 'workers';
});

// --- Workers list ---

const filter = computed<WorkerFilter>(() => uiState.value.sidebar.workerFilter);

/** Stopped = not running and not about to be (stopped or failed). */
function isStoppedLike(c: ContainerInfo) {
  return c.status === 'stopped' || c.status === 'error';
}

const runningCount = computed(() => containers.value.filter((c) => !isStoppedLike(c)).length);
const stoppedCount = computed(() => containers.value.length - runningCount.value);

const filterOptions = computed<{ value: WorkerFilter; label: string; count: number }[]>(() => [
  { value: 'all', label: 'All', count: containers.value.length },
  { value: 'running', label: 'Running', count: runningCount.value },
  { value: 'stopped', label: 'Stopped', count: stoppedCount.value },
]);

// Server order (`sortOrder` — global, so an admin's merged list keeps the order
// they drop), filtered — never re-sorted here.
const visibleWorkers = computed(() => {
  if (filter.value === 'running') return containers.value.filter((c) => !isStoppedLike(c));
  if (filter.value === 'stopped') return containers.value.filter(isStoppedLike);
  return containers.value;
});
const visibleIds = computed(() => visibleWorkers.value.map((c) => c.id));

// O(1) lookup of a worker's metrics, rebuilt only when the metrics list changes.
const metricByWorkerId = computed(() => new Map(workerMetrics.value.map((m) => [m.workerId, m])));

const activeContainerId = computed(
  () => paneTabs.value.find((t) => t.id === activeTabId.value)?.containerId ?? null,
);

// Drag-to-reorder: only in the unfiltered list (a filtered list hides the
// neighbours a drop would land between). Poll results are held back while
// dragging so the list does not jump to the old order mid-drag. Only the
// visible ids are saved (Alt+↑/↓ in a filtered list swaps visible neighbours).
const listRef = ref<HTMLElement | null>(null);
const canReorder = computed(() => filter.value === 'all' && visibleWorkers.value.length > 1);
const { onPointerDown: onListPointerDown } = useListReorder({
  list: listRef,
  enabled: () => canReorder.value,
  onStart: holdUpdates,
  onEnd: releaseUpdates,
  onReorder: (ids, move) => actions.dragReorder(ids, move.id, move.to),
});

function moveWorker(id: string, delta: -1 | 1) {
  actions.move(id, delta, visibleIds.value);
}

const filterEmptyText = computed(() =>
  filter.value === 'running' ? 'No running workers.' : 'No stopped workers.',
);

// --- Archived ---

const archivedCollapsed = computed(() => uiState.value.sidebar.archivedCollapsed);
const environmentNameById = computed(() => new Map((environments.value ?? []).map((e) => [e.id, e.name])));
</script>

<template>
  <aside aria-label="Sidebar" class="app-sidebar relative flex flex-col flex-shrink-0 min-w-0 border-r border-default">
    <!-- Header: brand + theme + collapse, then the two primary actions -->
    <div class="sidebar-header @container flex-shrink-0 px-3 pt-3 pb-3 border-b border-default">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <AppLogo class="agentor-header-logo h-8 shrink-0" />
          <!-- A very narrow sidebar keeps only the mark (the name stays for assistive tech). -->
          <div class="min-w-0 leading-tight @max-[14rem]:sr-only">
            <h1 class="truncate text-base font-semibold text-highlighted">Agentor</h1>
            <p class="sidebar-subtitle truncate text-xs text-muted">Orchestrator</p>
          </div>
        </div>
        <div class="flex items-center gap-1">
          <ThemeToggle />
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-lucide-chevrons-left"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
            aria-expanded="true"
            class="pointer-coarse:p-2"
            @click="emit('toggleCollapse')"
          />
        </div>
      </div>
      <div class="mt-3 flex items-center gap-2">
        <UButton icon="i-lucide-plus" class="flex-1 justify-center" @click="openCreateWorker()">
          New Worker
        </UButton>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-layers"
          aria-label="Environments"
          title="Environments"
          @click="openEnvironments()"
        >
          <span class="@max-[15rem]:hidden">Environments</span>
        </UButton>
      </div>
    </div>

    <!-- Section tabs -->
    <nav class="sidebar-tab-bar flex-shrink-0" aria-label="Sidebar sections">
      <button
        v-for="tab in visibleTabs"
        :key="tab.id"
        type="button"
        :data-tab-id="tab.id"
        class="sidebar-tab"
        :class="{ 'sidebar-tab-active': activeTab === tab.id }"
        :title="tab.label"
        :aria-label="tab.label"
        :aria-current="activeTab === tab.id ? 'true' : undefined"
        @click="setActiveTab(tab.id)"
      >
        <UIcon :name="tab.icon" class="sidebar-tab-icon size-4 flex-shrink-0" />
        <span class="sidebar-tab-label">{{ tab.label }}</span>
      </button>
    </nav>

    <!-- Tab content -->
    <div class="sidebar-scroll flex-1 overflow-y-auto overscroll-contain min-h-0">
      <!-- Workers -->
      <div v-if="activeTab === 'workers'" class="p-3 space-y-3">
        <div
          v-if="containers.length > 0"
          class="worker-filter"
          role="group"
          aria-label="Filter workers"
          data-testid="worker-filter"
        >
          <button
            v-for="opt in filterOptions"
            :key="opt.value"
            type="button"
            class="worker-filter-option"
            :aria-label="`${opt.label} (${opt.count})`"
            :aria-pressed="filter === opt.value"
            @click="setWorkerFilter(opt.value)"
          >
            <span class="truncate">{{ opt.label }}</span>
            <span class="worker-filter-count tabular-nums text-dimmed">{{ opt.count }}</span>
          </button>
        </div>

        <!-- Loading / empty states -->
        <div v-if="!containersLoaded && containers.length === 0" class="space-y-2" aria-busy="true" aria-label="Loading workers">
          <USkeleton v-for="n in 2" :key="n" class="h-[88px] w-full rounded-lg" />
        </div>
        <div
          v-else-if="containers.length === 0"
          class="flex flex-col items-center gap-3 rounded-lg border border-dashed border-default px-4 py-8 text-center"
        >
          <UIcon name="i-lucide-server" class="size-8 text-dimmed" />
          <div class="space-y-1">
            <p class="text-sm font-medium text-highlighted">No workers yet</p>
            <p class="text-xs text-muted">A worker is an isolated container with Claude Code, Codex and Antigravity ready to go.</p>
          </div>
          <UButton size="sm" icon="i-lucide-plus" @click="openCreateWorker()">Create a worker</UButton>
        </div>
        <p v-else-if="visibleWorkers.length === 0" class="py-6 text-center text-sm text-muted">
          {{ filterEmptyText }}
        </p>

        <div
          v-if="visibleWorkers.length > 0"
          ref="listRef"
          class="space-y-2"
          data-testid="worker-list"
          @pointerdown="onListPointerDown"
        >
          <ContainerCard
            v-for="(c, i) in visibleWorkers"
            :key="c.id"
            :container="c"
            :is-active="c.id === activeContainerId"
            :metric="metricByWorkerId.get(c.id)"
            :reorderable="canReorder"
            :can-move-up="i > 0"
            :can-move-down="i < visibleWorkers.length - 1"
            @move="(delta) => moveWorker(c.id, delta)"
          />
        </div>

        <!-- Archived workers -->
        <section v-if="archivedWorkers.length > 0" class="pt-1" aria-labelledby="archived-heading">
          <h2 id="archived-heading">
            <button
              type="button"
              class="flex w-full items-center gap-1.5 rounded-md px-1 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted hover:text-highlighted hover:bg-elevated/60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              :aria-expanded="!archivedCollapsed"
              aria-controls="archived-list"
              @click="setArchivedCollapsed(!archivedCollapsed)"
            >
              <UIcon :name="archivedCollapsed ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" class="size-4" />
              <UIcon name="i-lucide-archive" class="size-3.5" />
              Archived
              <UBadge color="neutral" variant="subtle" size="sm" class="ms-auto tabular-nums normal-case">{{ archivedWorkers.length }}</UBadge>
            </button>
          </h2>
          <div v-if="!archivedCollapsed" id="archived-list" class="mt-1.5 space-y-1.5">
            <ArchivedWorkerCard
              v-for="w in archivedWorkers"
              :key="w.id"
              :worker="w"
              :environment-name="w.environmentId ? environmentNameById.get(w.environmentId) : undefined"
            />
          </div>
        </section>
      </div>

      <!-- Mappings -->
      <div v-else-if="activeTab === 'mappings'" class="p-3 space-y-4">
        <PortMappingsPanel :containers="containers" :archived-workers="archivedWorkers" />
        <DomainMappingsPanel v-if="domainMapperStatus.enabled" :containers="containers" :archived-workers="archivedWorkers" />
      </div>

      <!-- Usage -->
      <div v-else-if="activeTab === 'usage'" class="p-3">
        <UsagePanel />
      </div>

      <!-- System (admin) -->
      <div v-else-if="activeTab === 'system'" class="p-3 space-y-3">
        <section class="system-card" aria-labelledby="system-images-heading">
          <h2 id="system-images-heading" class="system-card-header">
            <UIcon name="i-lucide-box" class="size-4" />
            <span>Images</span>
          </h2>
          <div class="px-3 py-3">
            <UpdateNotification />
          </div>
        </section>

        <section class="system-card" aria-labelledby="system-links-heading">
          <h2 id="system-links-heading" class="system-card-header">
            <UIcon name="i-lucide-wrench" class="size-4" />
            <span>Tools</span>
          </h2>
          <div class="p-1.5">
            <button type="button" class="system-card-link" @click="actions.openLogs()">
              <UIcon name="i-lucide-scroll-text" class="size-4 flex-shrink-0" />
              Logs
            </button>
            <button type="button" class="system-card-link" @click="systemSettingsOpen = true">
              <UIcon name="i-lucide-sliders-horizontal" class="size-4 flex-shrink-0" />
              System Settings
            </button>
            <button type="button" class="system-card-link" @click="usersOpen = true">
              <UIcon name="i-lucide-users" class="size-4 flex-shrink-0" />
              Users
            </button>
            <a href="/api/docs" target="_blank" rel="noopener" class="system-card-link">
              <UIcon name="i-lucide-book-open" class="size-4 flex-shrink-0" />
              API Docs
              <UIcon name="i-lucide-external-link" class="size-3.5 flex-shrink-0 ms-auto text-dimmed" />
              <span class="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </section>
      </div>
    </div>

    <!-- Reorder announcements for screen readers -->
    <div class="sr-only" aria-live="polite" aria-atomic="true">{{ actions.announcement.value }}</div>

    <!-- Signed-in user — pinned to the bottom -->
    <div class="flex-shrink-0 border-t border-default p-3">
      <div class="flex items-center gap-2 min-w-0">
        <button
          type="button"
          class="flex items-center gap-2 min-w-0 flex-1 text-left rounded-md px-1 py-1 -mx-1 -my-1 hover:bg-elevated transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label="Account settings"
          title="Account settings"
          @click="openAccount()"
        >
          <span class="flex items-center justify-center size-8 rounded-full bg-elevated text-muted flex-shrink-0">
            <UIcon name="i-lucide-user" class="size-4" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="flex items-center gap-1.5">
              <span class="text-sm font-medium text-highlighted truncate">
                {{ currentUser?.name || 'User' }}
              </span>
              <UBadge v-if="isAdmin" size="sm" color="primary" variant="subtle">admin</UBadge>
            </span>
            <span class="block text-xs text-muted truncate">
              {{ currentUser?.email }}
            </span>
          </span>
        </button>
        <PwaInstallButton />
        <UButton
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-lucide-log-out"
          aria-label="Sign out"
          title="Sign out"
          class="flex-shrink-0 pointer-coarse:p-2"
          @click="signOut"
        />
      </div>
    </div>
  </aside>
</template>

<style scoped>
.app-sidebar {
  background: var(--app-sidebar-bg);
}

/* Segmented filter (All / Running / Stopped). */
.worker-filter {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 0.5rem;
  background: var(--ui-bg-elevated);
}

.worker-filter-option {
  flex: 1 1 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  min-width: 0;
  padding: 0.25rem 0.5rem;
  border-radius: 0.375rem;
  font-size: 0.75rem;
  line-height: 1rem;
  font-weight: 500;
  color: var(--ui-text-muted);
  transition: background-color 0.15s, color 0.15s;
}

.worker-filter-option:hover {
  color: var(--ui-text-highlighted);
}

.worker-filter-option[aria-pressed="true"] {
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.08), 0 0 0 1px var(--ui-border);
}

.worker-filter-option:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

@media (pointer: coarse) {
  .worker-filter-option {
    padding-block: 0.5rem;
  }
}

@container sidebar (max-width: 15rem) {
  .worker-filter-option {
    padding-inline: 0.25rem;
  }

  .worker-filter-count {
    display: none;
  }
}
</style>
