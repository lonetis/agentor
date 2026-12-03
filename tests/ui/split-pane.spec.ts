import { test, expect } from '@playwright/test';
import { goToDashboard, workerCard, stubWorkerList, fakeWorker } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';

test.describe.serial('Split Pane Layout', () => {
  let containerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Split-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    containerId = container.id;
  });

  test.afterAll(async ({ request }) => {
    await cleanupWorker(request, containerId);
  });

  test('shows the placeholder when no panes are open', async ({ page }) => {
    await goToDashboard(page);
    // Workers exist (this suite created one): the placeholder offers their terminals.
    const main = page.locator('main');
    await expect(main.getByRole('heading', { name: 'Open a worker' })).toBeVisible({ timeout: 15_000 });
    await expect(main.getByRole('list', { name: 'Workers' })).toBeVisible();
    await expect(main.locator('.pane-tab-bar')).toHaveCount(0);
  });

  test('opens a terminal and hides placeholder', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });

    // Click Terminal button
    const buttons = card.getByRole('button', { name: 'Terminal', exact: true });
    await buttons.first().click();

    // Terminal should appear
    await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });
  });

  test('pane tab bar shows container name', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });

    const buttons = card.getByRole('button', { name: 'Terminal', exact: true });
    await buttons.first().click();
    await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });

    // The pane tab bar should show the container display name
    const mainContent = page.locator('main');
    await expect(mainContent.locator(`text=${displayName}`)).toBeVisible({ timeout: 10_000 });
  });

  test('pane tabs are exposed as ARIA tabs with a named close button', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await card.getByRole('button', { name: 'Terminal', exact: true }).click();
    await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });

    const label = `${displayName} - Terminal`;
    await expect(page.getByRole('tablist', { name: 'Open panes' })).toBeVisible();
    const tab = page.locator('main .pane-tab-bar .tab-item').first();
    await expect(tab).toHaveAttribute('role', 'tab');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tab).toHaveAttribute('tabindex', '0');
    await expect(tab.locator('button.pane-tab-close')).toHaveAccessibleName(`Close ${label}`);
  });

  test('arrow keys move between pane tabs', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    // Two Terminal tabs for the same worker; the second one is active.
    await card.getByRole('button', { name: 'Terminal', exact: true }).click();
    await card.getByRole('button', { name: 'Terminal', exact: true }).click();
    const tabs = page.locator('main .pane-tab-bar .tab-item');
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');

    await tabs.nth(1).focus();
    await page.keyboard.press('ArrowLeft');

    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'false');
    await expect(tabs.nth(0)).toBeFocused();
    // Activation focus only follows a click / Enter: roving stays on the tabs.
    await page.waitForTimeout(1_000);
    await expect(tabs.nth(0)).toBeFocused();
  });

  test('arrow keys onto a terminal that connects for the first time keep focus on the tab', async ({ page }) => {
    // Restore two terminal tabs; only the active (second) one is mounted.
    await page.addInitScript(({ containerId, displayName }) => {
      const tabs = [0, 1].map((index) => ({
        id: `roving-terminal-${index}`, type: 'terminal', containerId, containerName: displayName,
      }));
      localStorage.setItem('agentor-ui-state', JSON.stringify({
        panes: {
          rootNode: { id: 'roving-group', sizeFraction: 1, tabs, activeTabId: tabs[1]!.id },
          focusedNodeId: 'roving-group',
        },
      }));
    }, { containerId, displayName });
    await goToDashboard(page);
    const tabs = page.locator('main .pane-tab-bar .tab-item');
    await expect(tabs).toHaveCount(2);
    await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();

    await tabs.nth(1).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.xterm-rows:visible')).toBeVisible({ timeout: 15_000 });
    // Past the initial redraw (when a pending activation focus would apply).
    await page.waitForTimeout(1_000);
    await expect(tabs.nth(0)).toBeFocused();

    // Enter on the tab moves focus into the terminal.
    await page.keyboard.press('Enter');
    await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
  });
});

test.describe('Pane tab labels', () => {
  test('follow a worker renamed elsewhere — also tabs restored from the saved layout', async ({ page }) => {
    test.setTimeout(60_000);
    // A Desktop tab for a stubbed worker, saved under the name it had when it
    // was opened; the worker has renamed itself since (e.g. an agent via the
    // agentor CLI). The status endpoint is stubbed, so no container is needed.
    const id = `tab-label-${Date.now()}`;
    const worker = fakeWorker({ id, displayName: 'Renamed by the agent' });
    await stubWorkerList(page, [worker]);
    await page.route((url) => url.pathname === `/api/containers/${id}/desktop/status`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ running: false }) }),
    );
    await page.addInitScript((containerId) => {
      localStorage.setItem('agentor-ui-state', JSON.stringify({
        panes: {
          rootNode: {
            id: 'label-group',
            sizeFraction: 1,
            activeTabId: 'label-desktop',
            tabs: [{ id: 'label-desktop', type: 'desktop', containerId, containerName: 'Name when opened' }],
          },
          focusedNodeId: 'label-group',
        },
      }));
    }, id);

    await goToDashboard(page);
    const tab = page.locator('main .pane-tab-bar .tab-item');
    await expect(tab).toHaveText('Renamed by the agent - Desktop', { timeout: 15_000 });

    // A later rename arrives with the next poll of the worker list.
    worker.displayName = 'Renamed again';
    await expect(tab).toHaveText('Renamed again - Desktop', { timeout: 20_000 });
    // The saved layout carries the new name, so a reload shows it at once.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('agentor-ui-state') ?? '')).toContain('Renamed again');
  });
});
