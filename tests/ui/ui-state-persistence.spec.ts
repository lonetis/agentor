import { test, expect, Page } from '@playwright/test';
import {
  goToDashboard,
  collapseSidebar,
  expandSidebar,
  openSidebarTab,
  sidebarTab,
  workerCard,
  chooseWorkerMenuItem,
  confirmDialog,
  type SidebarTabId,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const STORAGE_KEY = 'agentor-ui-state';

// --- Helpers ---

/** Read the unified UI state from localStorage (returns null if missing or corrupt) */
async function getUiState(page: Page): Promise<Record<string, unknown> | null> {
  return page.evaluate((key) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }, STORAGE_KEY);
}

/** Navigate to a non-SPA endpoint (same origin) for localStorage access without SPA module init */
async function goToApiPage(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/api/health`, { waitUntil: 'networkidle' });
}

/** Clear all localStorage, optionally seed key/value pairs, then navigate to dashboard */
async function freshStart(page: Page, seeds?: Record<string, string>): Promise<void> {
  await goToApiPage(page);
  await page.evaluate(() => localStorage.clear());
  if (seeds) {
    for (const [k, v] of Object.entries(seeds)) {
      await page.evaluate(({ k, v }) => localStorage.setItem(k, v), { k, v });
    }
  }
  await goToDashboard(page);
}

/** Build a full seeded UiState JSON string with overrides */
function buildSeededState(overrides: Record<string, unknown> = {}): string {
  const base = {
    sidebar: { width: 320, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true },
    panes: { rootNode: null, focusedNodeId: null },
    tmux: { activeWindows: {} },
    ...overrides,
  };
  return JSON.stringify(base);
}

/** Build the sidebar part of a seeded state. */
function seededSidebar(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { width: 320, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true, ...overrides };
}

/** Click a worker card's Terminal button once the worker is running. */
async function openTerminalFromCard(page: Page, name: string): Promise<void> {
  const card = workerCard(page, name);
  await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
  await card.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 15_000 });
}

/** Switch the sidebar tab by id. */
async function selectTab(page: Page, id: SidebarTabId): Promise<void> {
  await openSidebarTab(page, id);
}

/** Wait for debounced write (500ms) + margin */
async function waitForWrite(page: Page): Promise<void> {
  await page.waitForTimeout(800);
}

// ===========================
// NO WORKERS NEEDED
// ===========================

test.describe('UI State Persistence', () => {
  test.describe('Defaults & Loading', () => {
    test('all defaults are correct on fresh start', async ({ page }) => {
      await freshStart(page);
      await waitForWrite(page);

      const state = await getUiState(page);
      expect(state).not.toBeNull();

      const sidebar = state!.sidebar as Record<string, unknown>;
      expect(sidebar.width).toBe(320);
      expect(sidebar.collapsed).toBe(false);
      expect(sidebar.activeTab).toBe('workers');
      expect(sidebar.workerFilter).toBe('all');
      expect(sidebar.archivedCollapsed).toBe(true);
      // The per-section panel flags of earlier versions are gone.
      expect(sidebar).not.toHaveProperty('panels');

      const panes = state!.panes as Record<string, unknown>;
      expect(panes.rootNode).toBeNull();
      expect(panes.focusedNodeId).toBeNull();

      const tmux = state!.tmux as Record<string, unknown>;
      expect(tmux.activeWindows).toEqual({});

      expect(state!.terminal).toEqual({ fontSize: null, toolbar: 'auto' });
    });

    test('an invalid worker filter falls back to all', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: seededSidebar({ workerFilter: 'bogus', archivedCollapsed: 'nope' }) }),
      });
      await waitForWrite(page);

      const sidebar = (await getUiState(page))!.sidebar as Record<string, unknown>;
      expect(sidebar.workerFilter).toBe('all');
      expect(sidebar.archivedCollapsed).toBe(true);
    });

    test('a state from an earlier version (panels, no filter) loads with the new defaults', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: JSON.stringify({
          version: 1,
          sidebar: { width: 380, collapsed: false, activeTab: 'domains', panels: { archived: false, portMappings: true } },
        }),
      });
      await waitForWrite(page);

      const sidebar = (await getUiState(page))!.sidebar as Record<string, unknown>;
      expect(sidebar.width).toBe(380);
      expect(sidebar.workerFilter).toBe('all');
      expect(sidebar.archivedCollapsed).toBe(true);
      // The stored legacy tab id shows its new home.
      await expect(sidebarTab(page, 'mappings')).toHaveAttribute('aria-current', 'true');
    });

    test('width is clamped to min 200 when loading', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: { width: 50, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true } }),
      });
      await waitForWrite(page);

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).width).toBe(200);
    });

    test('width is clamped to max 3000 when loading', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: { width: 5000, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true } }),
      });
      await waitForWrite(page);

      const state = await getUiState(page);
      const width = (state!.sidebar as Record<string, unknown>).width as number;
      // Persistence clamp brings 5000 → 3000, then the runtime viewport clamp
      // (90% of viewport) may reduce it further on smaller viewports.
      expect(width).toBeLessThanOrEqual(3000);
      expect(width).toBeGreaterThan(0);
    });

    test('rendered width is clamped to 90% of viewport while the stored width is kept', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: { width: 2500, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true } }),
      });
      await waitForWrite(page);

      // Default UI test viewport is 1920x1080 → max is 1728
      await expect.poll(async () => {
        const box = await page.locator('aside').boundingBox();
        return box ? Math.round(box.width) : 0;
      }).toBe(1728);

      // The clamp only affects rendering, so the width comes back on a wider viewport.
      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).width).toBe(2500);
    });

    test('partial state fills missing fields with defaults', async ({ page }) => {
      // State with version 1 but missing panels, panes, tmux
      await freshStart(page, {
        [STORAGE_KEY]: JSON.stringify({ version: 1, sidebar: { width: 400 } }),
      });
      await waitForWrite(page);

      const state = await getUiState(page);
      expect(state).not.toBeNull();

      const sidebar = state!.sidebar as Record<string, unknown>;
      expect(sidebar.width).toBe(400);
      // collapsed should default to false
      expect(sidebar.collapsed).toBe(false);
      // activeTab should default to 'workers'
      expect(sidebar.activeTab).toBe('workers');

      // panes should have defaults
      const panes = state!.panes as Record<string, unknown>;
      expect(panes.rootNode).toBeNull();

      // tmux should have defaults
      const tmux = state!.tmux as Record<string, unknown>;
      expect(tmux.activeWindows).toEqual({});
    });

    test('corrupt localStorage graceful degradation', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: '{invalid json!!!',
      });

      const state = await getUiState(page);
      expect(state).not.toBeNull();
      expect((state!.sidebar as Record<string, unknown>).width).toBe(320);
    });
  });

  test.describe('Sidebar Width Persistence', () => {
    test('seeded width persists across reload', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: { width: 450, collapsed: false, activeTab: 'workers', workerFilter: 'all', archivedCollapsed: true } }),
      });

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).width).toBe(450);

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      const stateAfter = await getUiState(page);
      expect((stateAfter!.sidebar as Record<string, unknown>).width).toBe(450);
    });

    test('sidebar drag persists new width', async ({ page }) => {
      await freshStart(page);

      // Find the sidebar resize handle (the separator between sidebar and main area)
      const sidebar = page.locator('aside');
      const box = await sidebar.boundingBox();
      expect(box).not.toBeNull();

      // The drag handle is at the right edge of the sidebar
      const handleX = box!.x + box!.width;
      const handleY = box!.y + box!.height / 2;

      // Drag the handle to the right to widen the sidebar
      await page.mouse.move(handleX, handleY);
      await page.mouse.down();
      await page.mouse.move(handleX + 100, handleY, { steps: 5 });
      await page.mouse.up();

      await waitForWrite(page);

      const state = await getUiState(page);
      const width = (state!.sidebar as Record<string, unknown>).width as number;
      // Width should be larger than default (320), approximately 420
      expect(width).toBeGreaterThan(350);
      // Viewport is 1920 so max is 1728 (90% of viewport)
      expect(width).toBeLessThanOrEqual(1728);
    });

    test('drag below collapse threshold collapses the sidebar', async ({ page }) => {
      await freshStart(page);

      const sidebar = page.locator('aside');
      const box = await sidebar.boundingBox();
      expect(box).not.toBeNull();

      const handleX = box!.x + box!.width;
      const handleY = box!.y + box!.height / 2;

      // Drag the handle hard to the left (below 120px threshold)
      await page.mouse.move(handleX, handleY);
      await page.mouse.down();
      await page.mouse.move(50, handleY, { steps: 8 });
      await page.mouse.up();

      await waitForWrite(page);

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).collapsed).toBe(true);
    });
  });

  test.describe('Sidebar Collapse Persistence', () => {
    test('collapse persists across reload', async ({ page }) => {
      await freshStart(page);

      await collapseSidebar(page);
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('button[title="Expand sidebar"]', { timeout: 10_000 });
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).collapsed).toBe(true);
    });

    test('expand after collapse persists across reload', async ({ page }) => {
      await freshStart(page);

      // Collapse
      await collapseSidebar(page);
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();

      // Expand
      await expandSidebar(page);
      await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      // Should be expanded
      await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).collapsed).toBe(false);
    });

    test('mobile auto-collapse is transient and does not persist', async ({ page }) => {
      await freshStart(page);

      // Verify sidebar is expanded initially
      const state1 = await getUiState(page);
      expect((state1!.sidebar as Record<string, unknown>).collapsed).toBe(false);

      // Resize viewport to mobile width to trigger auto-collapse
      await page.setViewportSize({ width: 600, height: 800 });
      await page.waitForTimeout(500);

      // The localStorage state should NOT change to collapsed (mobile is transient)
      const state2 = await getUiState(page);
      expect((state2!.sidebar as Record<string, unknown>).collapsed).toBe(false);

      // Resize back to desktop
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(500);
    });
  });

  test.describe('Tab Selection Persistence', () => {
    test('active tab persists across reload', async ({ page }) => {
      await freshStart(page);

      // Switch to Usage tab
      await selectTab(page, 'usage');
      await waitForWrite(page);

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('usage');

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      // Persisted state should still have usage as active tab
      const state2 = await getUiState(page);
      expect((state2!.sidebar as Record<string, unknown>).activeTab).toBe('usage');
    });

    test('System tab persists across reload', async ({ page }) => {
      await freshStart(page);

      await selectTab(page, 'system');
      await waitForWrite(page);

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('system');
    });

    test('Mappings tab persists across reload', async ({ page }) => {
      await freshStart(page);

      await selectTab(page, 'mappings');
      await waitForWrite(page);

      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      await expect(sidebarTab(page, 'mappings')).toHaveAttribute('aria-current', 'true');
      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('mappings');
    });

    test('switching tabs updates persisted state', async ({ page }) => {
      await freshStart(page);

      // Default should be workers
      let state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('workers');

      // Switch to System
      await selectTab(page, 'system');
      await waitForWrite(page);

      state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('system');

      // Switch to Usage
      await selectTab(page, 'usage');
      await waitForWrite(page);

      state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('usage');

      // Switch back to Workers
      await selectTab(page, 'workers');
      await waitForWrite(page);

      state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('workers');
    });

    test('seeded activeTab is restored on load', async ({ page }) => {
      await freshStart(page, {
        [STORAGE_KEY]: buildSeededState({ sidebar: { width: 320, collapsed: false, activeTab: 'system', workerFilter: 'all', archivedCollapsed: true } }),
      });

      // Verify persisted state was restored
      const state = await getUiState(page);
      expect((state!.sidebar as Record<string, unknown>).activeTab).toBe('system');
      await expect(sidebarTab(page, 'system')).toHaveAttribute('aria-current', 'true');
    });
  });

  // ===========================
  // WORKER TESTS (shared worker)
  // ===========================

  test.describe.serial('Split Pane Persistence', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `Pane-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
    });

    test.afterAll(async ({ request }) => {
      await cleanupWorker(request, containerId);
    });

    test('single terminal tab persists across reload', async ({ page }) => {
      await freshStart(page);

      await openTerminalFromCard(page, displayName);

      await waitForWrite(page);

      // Verify state
      const state = await getUiState(page);
      const panes = state!.panes as Record<string, unknown>;
      expect(panes.rootNode).not.toBeNull();
      expect(panes.focusedNodeId).not.toBeNull();

      // Reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      // Tab bar should show the display name (restored pane)
      await expect(page.locator(`main >> text=${displayName}`)).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });
    });

    test('focusedNodeId is restored after reload', async ({ page }) => {
      await freshStart(page);

      await openTerminalFromCard(page, displayName);

      await waitForWrite(page);

      // Get the focusedNodeId before reload
      const stateBefore = await getUiState(page);
      const focusedBefore = (stateBefore!.panes as Record<string, unknown>).focusedNodeId;
      expect(focusedBefore).not.toBeNull();

      // Reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });

      await waitForWrite(page);

      // focusedNodeId should match
      const stateAfter = await getUiState(page);
      expect((stateAfter!.panes as Record<string, unknown>).focusedNodeId).toBe(focusedBefore);
    });

    test('node IDs do not collide after restore (rehydration)', async ({ page }) => {
      await freshStart(page);

      await openTerminalFromCard(page, displayName);

      await waitForWrite(page);

      // Get the node ID from persisted state
      const state1 = await getUiState(page);
      const rootNode1 = state1!.panes as Record<string, unknown>;
      const nodeId1 = (rootNode1.rootNode as Record<string, unknown>).id as string;

      // Reload — state is restored
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('text=Agentor', { timeout: 10_000 });
      await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });

      // Now open a desktop tab (lands in the same, restored group)
      const card2 = workerCard(page, displayName);
      await expect(card2).toHaveAttribute('data-status', 'running', { timeout: 15_000 });
      await card2.getByRole('button', { name: 'Desktop', exact: true }).click();
      await page.waitForTimeout(1000);

      await waitForWrite(page);

      // The root should now have 2 tabs (terminal + desktop) in one leaf, not 2 nodes
      // But the key thing: no ID collision. Verify all node IDs in the tree are unique.
      const state2 = await getUiState(page);
      const rootNode2 = (state2!.panes as Record<string, unknown>).rootNode as Record<string, unknown>;
      expect(rootNode2).not.toBeNull();
      // The restored node is reused (no collision), and holds both tabs
      expect(rootNode2.id).toBe(nodeId1);
      const tabs = rootNode2.tabs as Array<Record<string, unknown>>;
      expect(tabs.map((t) => t.type)).toEqual(['terminal', 'desktop']);
    });

    test('container removal clears persisted pane tabs', async ({ page }) => {
      await freshStart(page);

      await openTerminalFromCard(page, displayName);
      await waitForWrite(page);

      let state = await getUiState(page);
      expect((state!.panes as Record<string, unknown>).rootNode).not.toBeNull();

      // Remove via the card menu + confirm dialog
      await chooseWorkerMenuItem(page, displayName, 'Remove');
      await confirmDialog(page, 'Remove');

      await expect(workerCard(page, displayName)).toHaveCount(0, { timeout: 30_000 });
      await expect.poll(async () => {
        state = await getUiState(page);
        return (state!.panes as Record<string, unknown>).rootNode;
      }, { timeout: 10_000 }).toBeNull();
    });
  });

  test.describe.serial('Tmux Window Persistence', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `Tmux-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
    });

    test.afterAll(async ({ request }) => {
      await cleanupWorker(request, containerId);
    });

    async function savedWindow(page: Page): Promise<number | undefined> {
      const state = await getUiState(page);
      return ((state!.tmux as Record<string, unknown>).activeWindows as Record<string, number>)[containerId];
    }

    test('default active window is persisted', async ({ page }) => {
      await freshStart(page);
      await openTerminalFromCard(page, displayName);
      await expect(page.locator('.tmux-tab.active')).toContainText('main', { timeout: 15_000 });
      await waitForWrite(page);

      // Window 0 ("main") is active on first open.
      await expect.poll(() => savedWindow(page)).toBe(0);
    });

    test('creating a new tmux window persists the new active window', async ({ page, request }) => {
      await freshStart(page);
      await openTerminalFromCard(page, displayName);
      await expect(page.locator('.tmux-tab.active')).toContainText('main', { timeout: 15_000 });

      await page.locator('.tmux-create-field').fill('persist-new');
      await page.locator('.tmux-create-btn').click();
      await expect(page.locator('.tmux-tab.active')).toContainText('persist-new', { timeout: 15_000 });
      await waitForWrite(page);

      const { body: windows } = await new ApiClient(request).listPanes(containerId);
      const created = (windows as { index: number; name: string }[]).find((w) => w.name === 'persist-new');
      expect(created).toBeTruthy();
      await expect.poll(() => savedWindow(page)).toBe(created!.index);
    });

    test('switching tmux window persists the new selection', async ({ page }) => {
      await freshStart(page);
      await openTerminalFromCard(page, displayName);
      // localStorage was cleared: the first window is active.
      await expect(page.locator('.tmux-tab.active')).toContainText('main', { timeout: 15_000 });

      await page.locator('.tmux-tab').filter({ hasText: 'persist-new' }).click();
      await expect(page.locator('.tmux-tab.active')).toContainText('persist-new');
      await waitForWrite(page);
      await expect.poll(() => savedWindow(page)).toBeGreaterThan(0);

      await page.locator('.tmux-tab').filter({ hasText: 'main' }).click();
      await expect(page.locator('.tmux-tab.active')).toContainText('main');
      await waitForWrite(page);
      await expect.poll(() => savedWindow(page)).toBe(0);
    });

    test('active tmux window is restored when reopening terminal tab', async ({ page }) => {
      await freshStart(page);
      await openTerminalFromCard(page, displayName);
      await page.locator('.tmux-tab').filter({ hasText: 'persist-new' }).click();
      await expect(page.locator('.tmux-tab.active')).toContainText('persist-new');
      await waitForWrite(page);
      const window1 = await savedWindow(page);
      expect(window1).toBeGreaterThan(0);

      // Close the terminal pane tab, then reopen the terminal from the card.
      await page.locator('main .pane-tab-bar .tab-item').first().getByRole('button').click();
      await expect(page.locator('main .pane-tab-bar .tab-item')).toHaveCount(0);
      await openTerminalFromCard(page, displayName);

      // The same tmux window is active again (restored from persisted state).
      await expect(page.locator('.tmux-tab.active')).toContainText('persist-new', { timeout: 15_000 });
      await waitForWrite(page);
      expect(await savedWindow(page)).toBe(window1);
    });
  });
});
