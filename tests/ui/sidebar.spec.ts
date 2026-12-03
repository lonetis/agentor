import { test, expect, Page } from '@playwright/test';
import { goToDashboard, openSidebarTab, sidebarTab, newWorkerButton } from '../helpers/ui-helpers';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const STORAGE_KEY = 'agentor-ui-state';

/**
 * Seed the UI state with a specific sidebar width (and optionally the active
 * tab), then load the dashboard from a fresh navigation.
 *
 * Note: we first visit a NON-SPA endpoint (`/api/health`) before touching
 * localStorage. If we visited the dashboard first, its unload handler would
 * flush the in-memory default state back to localStorage on reload,
 * clobbering our seed.
 */
async function loadDashboardWithSidebarWidth(page: Page, width: number, activeTab = 'workers'): Promise<void> {
  await page.goto(`${BASE_URL}/api/health`, { waitUntil: 'networkidle' });
  await page.evaluate(
    ({ key, state }) => {
      localStorage.clear();
      localStorage.setItem(key, state);
    },
    {
      key: STORAGE_KEY,
      state: JSON.stringify({
        sidebar: { width, collapsed: false, activeTab, workerFilter: 'all', archivedCollapsed: true },
        panes: { rootNode: null, focusedNodeId: null },
        tmux: { activeWindows: {} },
      }),
    },
  );
  await goToDashboard(page);
  // Small settle delay for the container queries / ResizeObserver
  await page.waitForTimeout(400);
}

test.describe('Sidebar', () => {
  test.describe('Collapse/Expand', () => {
    test('sidebar is visible by default', async ({ page }) => {
      await goToDashboard(page);
      await expect(page.locator('aside')).toBeVisible();
    });

    test('can collapse the sidebar', async ({ page }) => {
      await goToDashboard(page);
      const collapse = page.getByRole('button', { name: 'Collapse sidebar' });
      await expect(collapse).toHaveAttribute('aria-expanded', 'true');
      await collapse.click();
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await expect(page.locator('button[title="Expand sidebar"]')).toHaveAttribute('aria-expanded', 'false');
    });

    test('can expand a collapsed sidebar', async ({ page }) => {
      await goToDashboard(page);
      await page.click('button[title="Collapse sidebar"]');
      await page.waitForTimeout(500);
      await page.click('button[title="Expand sidebar"]');
      await page.waitForTimeout(500);
      await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
    });

    test('a collapsed sidebar is inert and focus follows the toggle', async ({ page }) => {
      await goToDashboard(page);
      const aside = page.locator('aside');
      await expect(aside).not.toHaveAttribute('inert');

      await page.click('button[title="Collapse sidebar"]');
      // Its off-screen controls leave the tab order; the expand button takes focus.
      await expect(aside).toHaveAttribute('inert', '');
      await expect(page.locator('button[title="Expand sidebar"]')).toBeFocused();

      await page.click('button[title="Expand sidebar"]');
      await expect(aside).not.toHaveAttribute('inert');
      await expect(page.locator('button[title="Collapse sidebar"]')).toBeFocused();
    });
  });

  test.describe('Tab Bar', () => {
    test('Workers tab is selected by default', async ({ page }) => {
      await goToDashboard(page);
      await expect(sidebarTab(page, 'workers')).toHaveAttribute('aria-current', 'true');
      await expect(page.locator('aside [data-tab-id][aria-current]')).toHaveCount(1);
    });

    test('the active tab is marked with aria-current', async ({ page }) => {
      await goToDashboard(page);
      await openSidebarTab(page, 'usage');
      await expect(sidebarTab(page, 'usage')).toHaveAttribute('aria-current', 'true');
      await expect(sidebarTab(page, 'workers')).not.toHaveAttribute('aria-current');
      await expect(page.locator('aside [data-tab-id][aria-current]')).toHaveCount(1);
    });

    test('Mappings tab holds the port mappings section', async ({ page }) => {
      await goToDashboard(page);
      await openSidebarTab(page, 'mappings');
      const aside = page.locator('aside');
      await expect(aside.getByRole('heading', { name: 'Port mappings' })).toBeVisible({ timeout: 10_000 });
      await expect(aside.getByRole('button', { name: 'Add port mapping' })).toBeVisible();
    });

    test('System tab shows the Images and Tools cards', async ({ page }) => {
      await goToDashboard(page);
      await openSidebarTab(page, 'system');
      const aside = page.locator('aside');
      await expect(aside.getByRole('heading', { name: 'Images' })).toBeVisible({ timeout: 10_000 });
      await expect(aside.getByRole('heading', { name: 'Tools' })).toBeVisible();
      await expect(aside.getByText('Quick Links')).toHaveCount(0);
    });

    test('tabs carry no count badges and there is no overflow menu', async ({ page }) => {
      await goToDashboard(page);
      await expect(page.locator('aside nav [data-tab-id]')).toHaveCount(4);
      await expect(page.locator('aside .sidebar-tab-badge')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'More tabs' })).toHaveCount(0);
    });

    test('tab ids stored by earlier versions land on their new tab', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 320, 'ports');
      await expect(sidebarTab(page, 'mappings')).toHaveAttribute('aria-current', 'true');

      await loadDashboardWithSidebarWidth(page, 320, 'archived');
      await expect(sidebarTab(page, 'workers')).toHaveAttribute('aria-current', 'true');
    });

    test('all four tabs fit a minimum-width sidebar, switching to icons', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 200);
      const nav = page.locator('aside nav[aria-label="Sidebar sections"]');
      const { scrollWidth, clientWidth } = await nav.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      // Below ~296px the labels give way to icons; the tabs keep their names.
      await expect(sidebarTab(page, 'mappings').locator('.sidebar-tab-label')).toBeHidden();
      await expect(sidebarTab(page, 'mappings').locator('.sidebar-tab-icon')).toBeVisible();
      await expect(page.locator('aside').getByRole('button', { name: 'Mappings', exact: true })).toBeVisible();
    });

    test('a wide sidebar shows the tab labels', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 400);
      for (const id of ['workers', 'mappings', 'usage', 'system'] as const) {
        await expect(sidebarTab(page, id).locator('.sidebar-tab-label')).toBeVisible();
      }
      await expect(sidebarTab(page, 'workers').locator('.sidebar-tab-icon')).toBeHidden();
    });
  });

  test.describe('Theme Toggle', () => {
    test('theme toggle buttons are visible', async ({ page }) => {
      await goToDashboard(page);
      const collapseBtn = page.locator('button[title="Collapse sidebar"]');
      await expect(collapseBtn).toBeVisible();
      // The theme buttons share the collapse button's button group.
      const headerButtons = collapseBtn.locator('..').locator('button');
      // 3 theme buttons + the collapse button.
      expect(await headerButtons.count()).toBeGreaterThanOrEqual(4);
    });
  });

  test.describe('Header Content', () => {
    test('sidebar has "Agentor" heading and "Orchestrator" subtitle', async ({ page }) => {
      await goToDashboard(page);
      const sidebar = page.locator('aside');
      await expect(sidebar.locator('h1:has-text("Agentor")')).toBeVisible();
      await expect(sidebar.locator('p:has-text("Orchestrator")')).toBeVisible();
    });
  });

  test.describe('Action Buttons', () => {
    test('"New Worker" button is visible and opens the modal', async ({ page }) => {
      await goToDashboard(page);
      await expect(newWorkerButton(page)).toBeVisible();
      await newWorkerButton(page).click();
      await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
    });

    test('"Environments" button opens the Environments modal', async ({ page }) => {
      await goToDashboard(page);
      const btn = page.locator('aside').getByRole('button', { name: 'Environments', exact: true });
      await expect(btn).toBeVisible();
      await expect(btn).toContainText('Environments');
      await btn.click();
      await expect(page.getByRole('dialog', { name: 'Environments' })).toBeVisible({ timeout: 10_000 });
    });

    test('a narrow header keeps the Environments icon and its accessible name', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 220);
      const btn = page.locator('aside').getByRole('button', { name: 'Environments', exact: true });
      await expect(btn).toBeVisible();
      // The visible label hides under 240px of header width.
      await expect(btn.getByText('Environments', { exact: true })).toBeHidden();
      await expect(newWorkerButton(page)).toBeVisible();
    });
  });

  test.describe('Usage Tab', () => {
    test('Usage tab shows the agent usage panel', async ({ page }) => {
      await goToDashboard(page);
      await openSidebarTab(page, 'usage');
      const aside = page.locator('aside');
      await expect(aside.getByRole('heading', { name: 'Agent usage' })).toBeVisible({ timeout: 10_000 });
      await expect(aside.getByRole('button', { name: 'Refresh usage' })).toBeVisible();
    });
  });

  test.describe('System Tab', () => {
    test('System tab Tools: Logs, System Settings, Users and the API Docs link', async ({ page }) => {
      await goToDashboard(page);
      await openSidebarTab(page, 'system');
      const aside = page.locator('aside');
      for (const name of ['Logs', 'System Settings', 'Users']) {
        await expect(aside.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 10_000 });
      }
      const apiDocsLink = aside.getByRole('link', { name: /API Docs/ });
      await expect(apiDocsLink).toBeVisible();
      await expect(apiDocsLink).toHaveAttribute('href', '/api/docs');
      await expect(apiDocsLink).toHaveAttribute('target', '_blank');
    });
  });

  test.describe('Collapse State Persistence', () => {
    test('collapse state persists across reload', async ({ page }) => {
      await goToDashboard(page);
      await expect(page.locator('aside')).toBeVisible();
      await page.click('button[title="Collapse sidebar"]');
      await page.waitForTimeout(500);
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(300);
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
    });

    test('expand state persists across reload', async ({ page }) => {
      await goToDashboard(page);
      await page.click('button[title="Collapse sidebar"]');
      await page.waitForTimeout(500);
      await page.click('button[title="Expand sidebar"]');
      await page.waitForTimeout(500);
      await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(300);
      await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
      await expect(page.locator('button[title="Collapse sidebar"]')).toBeVisible();
    });
  });

  test.describe('Resize Handle', () => {
    test('sidebar has a visible resize handle at right edge', async ({ page }) => {
      await goToDashboard(page);
      const handle = page.locator('.sidebar-handle');
      await expect(handle).toBeVisible();
      const cursor = await handle.evaluate((el) => getComputedStyle(el).cursor);
      expect(cursor).toBe('col-resize');
    });

    test('the resize handle is a separator that arrow keys resize', async ({ page }) => {
      await goToDashboard(page);
      const handle = page.getByRole('separator', { name: 'Resize sidebar' });
      await expect(handle).toBeVisible();
      const before = Number(await handle.getAttribute('aria-valuenow'));
      const asideBefore = (await page.locator('aside').boundingBox())!.width;

      await handle.focus();
      await page.keyboard.press('ArrowRight');

      await expect(handle).toHaveAttribute('aria-valuenow', String(before + 16));
      await expect.poll(async () => (await page.locator('aside').boundingBox())!.width).toBeGreaterThan(asideBefore + 15);
      // Persisted like a drag (debounced write).
      await expect.poll(() => page.evaluate((key) => {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw).sidebar.width : null;
      }, STORAGE_KEY)).toBe(before + 16);
    });
  });

  test.describe('Viewport Resize', () => {
    async function expectSidebarWidth(page: Page, width: number) {
      await expect.poll(async () => {
        const box = await page.locator('aside').boundingBox();
        return box ? Math.round(box.width) : 0;
      }).toBe(width);
    }

    async function storedSidebar(page: Page) {
      return page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).sidebar, STORAGE_KEY);
    }

    test('restores the expanded sidebar and its width after a narrow viewport', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 1000);
      await expectSidebarWidth(page, 1000);

      // Docked DevTools can shrink the page below the mobile breakpoint.
      await page.setViewportSize({ width: 700, height: 1080 });
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.setViewportSize({ width: 1920, height: 1080 });

      await expect(page.locator('button[title="Expand sidebar"]')).toHaveCount(0);
      await expectSidebarWidth(page, 1000);
      expect(await storedSidebar(page)).toMatchObject({ width: 1000, collapsed: false });
    });

    test('restores width after clamping within desktop viewports', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 1500);
      await page.setViewportSize({ width: 1000, height: 1080 });
      await expectSidebarWidth(page, 900);
      await page.setViewportSize({ width: 1920, height: 1080 });

      await expectSidebarWidth(page, 1500);
      expect(await storedSidebar(page)).toMatchObject({ width: 1500, collapsed: false });
    });

    test('preserves a manually collapsed sidebar through viewport changes', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 1000);
      await page.click('button[title="Collapse sidebar"]');
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();

      await page.setViewportSize({ width: 700, height: 1080 });
      // Opening the mobile overlay must not replace the desktop preference.
      await page.click('button[title="Expand sidebar"]');
      await expect(page.locator('.sidebar-backdrop')).toBeVisible();
      await page.setViewportSize({ width: 1920, height: 1080 });

      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.click('button[title="Expand sidebar"]');
      await expectSidebarWidth(page, 1000);
    });

    test('preserves desktop preferences when reloading a narrow viewport', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 1000);
      await page.setViewportSize({ width: 700, height: 1080 });
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.click('button[title="Expand sidebar"]');
      await expectSidebarWidth(page, 320);
      await page.click('button[title="Collapse sidebar"]');

      await page.setViewportSize({ width: 1920, height: 1080 });
      await expectSidebarWidth(page, 1000);
      expect(await storedSidebar(page)).toMatchObject({ width: 1000, collapsed: false });
    });

    test('keeps an explicitly dragged width after resizing and reloading', async ({ page }) => {
      await loadDashboardWithSidebarWidth(page, 1000);
      const handle = await page.locator('.sidebar-handle').boundingBox();
      expect(handle).not.toBeNull();
      // The drag is delta-based: moving the pointer 500px left shrinks 1000 → 500.
      const grabX = handle!.x + handle!.width / 2;
      const grabY = handle!.y + handle!.height / 2;
      await page.mouse.move(grabX, grabY);
      await page.mouse.down();
      await page.mouse.move(grabX - 500, grabY, { steps: 5 });
      await page.mouse.up();
      await expectSidebarWidth(page, 500);

      await page.setViewportSize({ width: 700, height: 1080 });
      await expect(page.locator('button[title="Expand sidebar"]')).toBeVisible();
      await page.setViewportSize({ width: 1920, height: 1080 });
      await expectSidebarWidth(page, 500);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expectSidebarWidth(page, 500);
      expect(await storedSidebar(page)).toMatchObject({ width: 500, collapsed: false });
    });
  });
});
