<script setup lang="ts">
import type { ComponentPublicInstance } from 'vue';
import type { ContainerInfo } from '~/types';

useHead({ title: 'Agentor' });

// Keep the worker and archived lists polling for the whole dashboard (cards,
// mapping panels and the placeholder read the same module-level lists).
const { containers } = useContainers();
useArchivedWorkers();

const {
  rootNode,
  focusedNodeId,
  closeTab,
  focusGroup,
  moveTab,
  splitWithTab,
  resizeNodes,
  activateTab,
  renameContainerTabs,
} = useSplitPanes();

// Pane tab labels are stored with the (persisted) layout. Keep them in step
// with the polled list, so a worker renamed elsewhere — by an agent through
// the agentor CLI or MCP, or in another tab — does not keep its old name in
// the tab strip. Tabs of workers no longer listed keep their last name.
watch(containers, (list) => {
  for (const c of list) renameContainerTabs(c.id, workerLabel(c));
}, { immediate: true });
const actions = useWorkerActions();
const {
  createWorkerOpen,
  environmentsOpen,
  environmentsFocusId,
  accountOpen,
  accountSection,
  systemSettingsOpen,
  usersOpen,
  openEnvironments,
  openAccount,
} = useDashboardModals();

const {
  sidebarWidth,
  isDragging,
  isCollapsed,
  isMobile,
  minWidth: sidebarMinWidth,
  maxWidth: sidebarMaxWidth,
  keyboardStep: sidebarKeyboardStep,
  startDrag,
  nudgeWidth,
  toggleCollapse,
} = useSidebarResize();

const sidebarRef = ref<ComponentPublicInstance | null>(null);
const expandButtonRef = ref<HTMLButtonElement | null>(null);

function sidebarElement(): HTMLElement | null {
  return (sidebarRef.value?.$el as HTMLElement | undefined) ?? null;
}

// The control that had focus becomes inert (collapsed sidebar) or unmounts
// (expand button), so hand focus to the toggle that replaced it. Not the first
// button in the sidebar: the theme buttons sit in tooltips, which open on focus.
function focusSidebarToggle() {
  nextTick(() => {
    if (isCollapsed.value) {
      expandButtonRef.value?.focus();
    } else {
      sidebarElement()?.querySelector<HTMLElement>('button[title="Collapse sidebar"]')?.focus();
    }
  });
}

function toggleSidebar() {
  toggleCollapse();
  focusSidebarToggle();
}

/** The phone overlay covers the panes, so get it out of the way once a pane opens. */
function closeSidebarOnMobile() {
  if (!isMobile.value || isCollapsed.value) return;
  toggleCollapse();
  nextTick(() => {
    // Leave focus alone when the new pane already took it.
    const active = document.activeElement;
    if (!active || active === document.body || sidebarElement()?.contains(active)) {
      expandButtonRef.value?.focus();
    }
  });
}

const quickSwitcherOpen = ref(false);
const { isMac } = useDevice();

/** ⌘K (Ctrl+K elsewhere) toggles the quick switcher. Capture phase, so the
 * terminal does not see it first. Off Apple keyboards a focused terminal keeps
 * Ctrl+K — it is the shell's kill-line there. */
function onShortcutKeydown(event: KeyboardEvent) {
  if (event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return;
  if (isMac.value ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
  if (!isMac.value && event.target instanceof Element && event.target.closest('.xterm')) return;
  // Never on top of another open dialog (e.g. while editing settings).
  if (!quickSwitcherOpen.value && document.querySelector('[role="dialog"][data-state="open"]')) return;
  event.preventDefault();
  event.stopPropagation();
  quickSwitcherOpen.value = !quickSwitcherOpen.value;
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (!isMobile.value || isCollapsed.value) return;
  // A modal or menu opened from the overlay closes first; the overlay stays.
  // Only an open dialog / menu (or one holding focus) counts — a terminal text
  // view in a hidden pane tab must not swallow Escape.
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('[role="dialog"], [role="menu"]')) return;
  if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
  toggleSidebar();
}

function onSidebarHandleKeydown(event: KeyboardEvent) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  nudgeWidth(event.key === 'ArrowRight' ? sidebarKeyboardStep : -sidebarKeyboardStep);
}

let stopPaneOpened: (() => void) | null = null;

onMounted(() => {
  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('keydown', onShortcutKeydown, true);
  stopPaneOpened = onWorkerPaneOpened(closeSidebarOnMobile);
});
onUnmounted(() => {
  document.removeEventListener('keydown', onDocumentKeydown);
  document.removeEventListener('keydown', onShortcutKeydown, true);
  stopPaneOpened?.();
});

/** A worker was created or imported in the New Worker modal: show it and open its terminal. */
function onWorkerAdded(container: ContainerInfo) {
  void actions.workerAdded(container);
}

// The New Worker modal's "Manage" links (environments, SSH keys) close it and
// open the next modal once its exit transition finished (`after:leave`) —
// opening the next dialog earlier would stack their backdrops. A timer covers
// a modal that does not forward `after:leave`.
let pendingAfterCreate: { next: () => void; timer: ReturnType<typeof setTimeout> } | null = null;

function openAfterCreateCloses(next: () => void) {
  createWorkerOpen.value = false;
  if (pendingAfterCreate) clearTimeout(pendingAfterCreate.timer);
  pendingAfterCreate = { next, timer: setTimeout(onCreateModalClosed, 400) };
}

function onCreateModalClosed() {
  if (!pendingAfterCreate) return;
  const { next, timer } = pendingAfterCreate;
  clearTimeout(timer);
  pendingAfterCreate = null;
  next();
}
</script>

<template>
  <!-- `isolate` keeps the shell's z-indexes (overlay, backdrop, expand button)
       below the body-level portals of modals, menus and tooltips. -->
  <div class="app-shell isolate flex bg-default text-default">
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60] focus:px-3 focus:py-2 focus:rounded-md focus:bg-default focus:ring-2 focus:ring-primary"
    >Skip to panes</a>

    <!-- Mobile backdrop -->
    <div
      v-if="isMobile && !isCollapsed"
      class="sidebar-backdrop"
      @click="toggleSidebar"
    />

    <!-- Sidebar -->
    <AppSidebar
      ref="sidebarRef"
      :inert="isCollapsed"
      :style="{ width: isCollapsed ? '0px' : sidebarWidth + 'px' }"
      :class="[
        'sidebar-panel',
        {
          'sidebar-collapsed': isCollapsed,
          'sidebar-mobile': isMobile,
          'sidebar-dragging': isDragging,
        },
      ]"
      @toggle-collapse="toggleSidebar"
    />

    <!-- Sidebar resize handle -->
    <div
      v-if="!isCollapsed && !isMobile"
      class="sidebar-handle"
      :class="{ dragging: isDragging }"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      tabindex="0"
      :aria-valuenow="sidebarWidth"
      :aria-valuemin="sidebarMinWidth"
      :aria-valuemax="sidebarMaxWidth"
      :aria-valuetext="`${sidebarWidth} pixels`"
      @pointerdown="startDrag"
      @keydown="onSidebarHandleKeydown"
    />

    <!-- Collapsed sidebar expand button -->
    <button
      v-if="isCollapsed"
      ref="expandButtonRef"
      type="button"
      class="sidebar-expand-fab"
      title="Expand sidebar"
      aria-expanded="false"
      @click="toggleSidebar"
    >
      <UIcon name="i-lucide-menu" class="size-4" />
    </button>

    <!-- Main content (the leading inset keeps the first pane tab clear of the expand button) -->
    <main
      id="main-content"
      tabindex="-1"
      class="flex-1 flex min-w-0 min-h-0 focus:outline-none"
      :inert="isMobile && !isCollapsed"
      :style="isCollapsed ? { '--pane-leading-inset': '40px' } : undefined"
    >
      <SplitPaneLayout
        :root-node="rootNode"
        :focused-node-id="focusedNodeId"
        @activate-tab="activateTab"
        @close-tab="closeTab"
        @focus-node="focusGroup"
        @resize="resizeNodes"
        @move-tab="moveTab"
        @split-with-tab="splitWithTab"
      />
    </main>

    <CreateContainerModal
      v-model:open="createWorkerOpen"
      @created="onWorkerAdded"
      @imported="onWorkerAdded"
      @manage-environments="openAfterCreateCloses(() => openEnvironments())"
      @manage-ssh-keys="openAfterCreateCloses(() => openAccount('ssh'))"
      @after:leave="onCreateModalClosed"
    />

    <EnvironmentsModal
      v-model:open="environmentsOpen"
      :focus-environment-id="environmentsFocusId"
    />

    <QuickSwitcher v-model:open="quickSwitcherOpen" />
    <SettingsModal v-model:open="systemSettingsOpen" />
    <UsersModal v-model:open="usersOpen" />
    <AccountModal v-model:open="accountOpen" :initial-section="accountSection" />
  </div>
</template>
