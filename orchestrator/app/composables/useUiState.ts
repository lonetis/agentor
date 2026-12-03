import type { PaneNode, PaneLeafNode, Tab, TabType } from '~/types';

const STORAGE_KEY = 'agentor-ui-state';
const WRITE_DEBOUNCE_MS = 500;

const VALID_TAB_TYPES: ReadonlySet<TabType> = new Set<TabType>([
  'terminal',
  'desktop',
  'apps',
  'editor',
  'logs',
]);

function isLeafShape(node: unknown): node is PaneLeafNode {
  return !!node && typeof node === 'object' && Array.isArray((node as PaneLeafNode).tabs);
}

function sanitizeTab(raw: unknown): Tab | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Partial<Tab>;
  if (typeof t.id !== 'string' || typeof t.containerId !== 'string') return null;
  if (typeof t.containerName !== 'string') return null;
  if (typeof t.type !== 'string' || !VALID_TAB_TYPES.has(t.type as TabType)) return null;
  return { id: t.id, containerId: t.containerId, containerName: t.containerName, type: t.type as TabType };
}

function sanitizeNode(raw: unknown): PaneNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const n = raw as Partial<PaneLeafNode & { children: unknown[]; direction: string }>;
  if (typeof n.id !== 'string' || typeof n.sizeFraction !== 'number') return null;

  if (isLeafShape(raw)) {
    const tabs = (n.tabs as unknown[]).map(sanitizeTab).filter((t): t is Tab => t !== null);
    if (tabs.length === 0) return null;
    const activeTabId = typeof n.activeTabId === 'string' && tabs.some((t) => t.id === n.activeTabId)
      ? n.activeTabId
      : tabs[0]!.id;
    return { id: n.id, sizeFraction: n.sizeFraction, tabs, activeTabId };
  }

  if (Array.isArray(n.children) && (n.direction === 'horizontal' || n.direction === 'vertical')) {
    const children = n.children.map(sanitizeNode).filter((c): c is PaneNode => c !== null);
    if (children.length === 0) return null;
    if (children.length === 1) {
      // Collapse single-child container into its child, inheriting this node's sizeFraction
      children[0]!.sizeFraction = n.sizeFraction;
      return children[0]!;
    }
    return { id: n.id, sizeFraction: n.sizeFraction, direction: n.direction, children };
  }

  return null;
}

/** Which workers the sidebar's Workers tab lists. */
export type WorkerFilter = 'all' | 'running' | 'stopped';
const WORKER_FILTERS: readonly WorkerFilter[] = ['all', 'running', 'stopped'];

interface SidebarState {
  width: number;
  collapsed: boolean;
  activeTab: string;
  workerFilter: WorkerFilter;
  /** The Archived section at the bottom of the Workers tab. */
  archivedCollapsed: boolean;
}

interface PaneState {
  rootNode: PaneNode | null;
  focusedNodeId: string | null;
}

interface TmuxState {
  activeWindows: Record<string, number>;
}

/** `auto` shows the touch key toolbar only on touch (coarse-pointer) devices. */
export type TerminalToolbarMode = 'auto' | 'show' | 'hide';

interface TerminalState {
  /** Terminal font size in px; null = device default (smaller on phones). */
  fontSize: number | null;
  toolbar: TerminalToolbarMode;
}

export const TERMINAL_FONT_SIZE_MIN = 8;
export const TERMINAL_FONT_SIZE_MAX = 28;
const TERMINAL_TOOLBAR_MODES: readonly TerminalToolbarMode[] = ['auto', 'show', 'hide'];

export interface UiState {
  sidebar: SidebarState;
  panes: PaneState;
  tmux: TmuxState;
  terminal: TerminalState;
}

function defaultState(): UiState {
  return {
    sidebar: {
      width: 320,
      collapsed: false,
      activeTab: 'workers',
      workerFilter: 'all',
      archivedCollapsed: true,
    },
    panes: {
      rootNode: null,
      focusedNodeId: null,
    },
    tmux: {
      activeWindows: {},
    },
    terminal: {
      fontSize: null,
      toolbar: 'auto',
    },
  };
}

function clampFontSize(size: number): number {
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(size)));
}

function clampWidth(w: number): number {
  // Persistence bounds only; runtime viewport clamp lives in useSidebarResize
  return Math.min(3000, Math.max(200, w));
}

function loadState(): UiState {
  const base = defaultState();

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // Merge sidebar
        if (parsed.sidebar && typeof parsed.sidebar === 'object') {
          if (typeof parsed.sidebar.width === 'number') {
            base.sidebar.width = clampWidth(parsed.sidebar.width);
          }
          if (typeof parsed.sidebar.collapsed === 'boolean') {
            base.sidebar.collapsed = parsed.sidebar.collapsed;
          }
          if (typeof parsed.sidebar.activeTab === 'string') {
            base.sidebar.activeTab = parsed.sidebar.activeTab;
          }
          if (WORKER_FILTERS.includes(parsed.sidebar.workerFilter)) {
            base.sidebar.workerFilter = parsed.sidebar.workerFilter;
          }
          if (typeof parsed.sidebar.archivedCollapsed === 'boolean') {
            base.sidebar.archivedCollapsed = parsed.sidebar.archivedCollapsed;
          }
        }
        // Merge panes — sanitize restored tree, dropping unknown tab types and empty leaves
        if (parsed.panes && typeof parsed.panes === 'object') {
          const sanitizedRoot = parsed.panes.rootNode != null ? sanitizeNode(parsed.panes.rootNode) : null;
          base.panes.rootNode = sanitizedRoot;
          if (sanitizedRoot && typeof parsed.panes.focusedNodeId === 'string') {
            base.panes.focusedNodeId = parsed.panes.focusedNodeId;
          }
        }
        // Merge tmux
        if (parsed.tmux && typeof parsed.tmux === 'object') {
          if (parsed.tmux.activeWindows && typeof parsed.tmux.activeWindows === 'object') {
            base.tmux.activeWindows = parsed.tmux.activeWindows;
          }
        }
        // Merge terminal preferences
        if (parsed.terminal && typeof parsed.terminal === 'object') {
          if (typeof parsed.terminal.fontSize === 'number' && Number.isFinite(parsed.terminal.fontSize)) {
            base.terminal.fontSize = clampFontSize(parsed.terminal.fontSize);
          }
          if (TERMINAL_TOOLBAR_MODES.includes(parsed.terminal.toolbar)) {
            base.terminal.toolbar = parsed.terminal.toolbar;
          }
        }
      }
    }
  } catch {
    // Corrupt — fall through to defaults
  }

  return base;
}

// --- Module-level singleton ---

let state: Ref<UiState> | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

function writeToStorage(s: UiState) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {}
}

function scheduleWrite() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    if (state) writeToStorage(state.value);
  }, WRITE_DEBOUNCE_MS);
}

function flushWrite() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  if (state) writeToStorage(state.value);
}

function flushIfHidden() {
  if (document.visibilityState === 'hidden') flushWrite();
}

function ensureState(): Ref<UiState> {
  if (!state) {
    state = ref(loadState()) as Ref<UiState>;

    // Write immediately so the key exists on fresh start
    writeToStorage(state.value);

    // Flush when the page goes away. iOS Safari and backgrounded / killed PWAs
    // never fire beforeunload, so also flush on pagehide and when hidden.
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', flushWrite);
      document.addEventListener('visibilitychange', flushIfHidden);
    }
  }
  return state;
}

export function useUiState() {
  const s = ensureState();

  // --- Sidebar ---

  function setSidebarWidth(width: number) {
    s.value.sidebar.width = clampWidth(width);
    scheduleWrite();
  }

  function setSidebarCollapsed(collapsed: boolean) {
    s.value.sidebar.collapsed = collapsed;
    scheduleWrite();
  }

  function setWorkerFilter(filter: WorkerFilter) {
    s.value.sidebar.workerFilter = filter;
    scheduleWrite();
  }

  function setArchivedCollapsed(collapsed: boolean) {
    s.value.sidebar.archivedCollapsed = collapsed;
    scheduleWrite();
  }

  function setActiveTab(tab: string) {
    s.value.sidebar.activeTab = tab;
    scheduleWrite();
  }

  // --- Panes ---

  function setPaneLayout(rootNode: PaneNode | null, focusedNodeId: string | null) {
    s.value.panes.rootNode = rootNode;
    s.value.panes.focusedNodeId = focusedNodeId;
    scheduleWrite();
  }

  // --- Tmux ---

  function setTmuxActiveWindow(containerId: string, windowIndex: number) {
    s.value.tmux.activeWindows[containerId] = windowIndex;
    scheduleWrite();
  }

  function getTmuxActiveWindow(containerId: string): number | undefined {
    return s.value.tmux.activeWindows[containerId];
  }

  function removeTmuxActiveWindow(containerId: string) {
    delete s.value.tmux.activeWindows[containerId];
    scheduleWrite();
  }

  // --- Terminal ---

  function setTerminalFontSize(size: number | null) {
    s.value.terminal.fontSize = size === null ? null : clampFontSize(size);
    scheduleWrite();
  }

  function setTerminalToolbar(mode: TerminalToolbarMode) {
    s.value.terminal.toolbar = mode;
    scheduleWrite();
  }

  return {
    state: s,
    setSidebarWidth,
    setSidebarCollapsed,
    setWorkerFilter,
    setArchivedCollapsed,
    setActiveTab,
    setPaneLayout,
    setTmuxActiveWindow,
    getTmuxActiveWindow,
    removeTmuxActiveWindow,
    setTerminalFontSize,
    setTerminalToolbar,
  };
}

// For testing: reset module state
export function _resetUiState() {
  if (typeof window !== 'undefined') {
    window.removeEventListener('pagehide', flushWrite);
    document.removeEventListener('visibilitychange', flushIfHidden);
  }
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  state = null;
}
