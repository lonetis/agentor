import { test, expect } from '@playwright/test';
import {
  goToDashboard,
  openSidebarTab,
  sidebarTab,
  newWorkerButton,
  stubWorkerList,
  fakeWorker,
} from '../helpers/ui-helpers';

test.describe('Dashboard Page', () => {
  test('loads the dashboard', async ({ page }) => {
    await goToDashboard(page);
    await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
  });

  test('shows the Orchestrator subtitle', async ({ page }) => {
    await goToDashboard(page);
    await expect(page.locator('aside p:has-text("Orchestrator")')).toBeVisible();
  });

  test('has the page title set', async ({ page }) => {
    await goToDashboard(page);
    await expect(page).toHaveTitle(/Agentor/);
  });

  test('the header has the New Worker and Environments buttons and nothing else', async ({ page }) => {
    await goToDashboard(page);
    await expect(newWorkerButton(page)).toBeVisible();
    // Plain label — the leading "+" is an icon now.
    await expect(newWorkerButton(page)).toHaveText('New Worker');
    await expect(page.locator('aside').getByRole('button', { name: 'Environments', exact: true })).toBeVisible();
    // Import moved into the New Worker modal; the list editors are gone.
    for (const name of ['Import worker', 'Capabilities', 'Instructions', 'Init Scripts']) {
      await expect(page.locator('aside').getByRole('button', { name, exact: true })).toHaveCount(0);
    }
  });

  test('the sidebar has the Workers, Mappings, Usage and System tabs in that order', async ({ page }) => {
    await goToDashboard(page);
    const ids = await page
      .locator('aside nav[aria-label="Sidebar sections"] [data-tab-id]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-tab-id')));
    // System is admin-only; the suite runs as the admin.
    expect(ids).toEqual(['workers', 'mappings', 'usage', 'system']);
    for (const [id, name] of [['workers', 'Workers'], ['mappings', 'Mappings'], ['usage', 'Usage'], ['system', 'System']] as const) {
      await expect(sidebarTab(page, id)).toHaveAccessibleName(name);
    }
  });

  test('without workers the sidebar shows an empty state that opens the New Worker modal', async ({ page }) => {
    await stubWorkerList(page, []);
    await goToDashboard(page);
    const aside = page.locator('aside');
    await expect(aside.getByText('No workers yet', { exact: true })).toBeVisible({ timeout: 10_000 });
    // No filter without workers.
    await expect(page.getByTestId('worker-filter')).toHaveCount(0);
    await aside.getByRole('button', { name: 'Create a worker', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
  });

  test('without workers the placeholder invites to create one', async ({ page }) => {
    await stubWorkerList(page, []);
    await goToDashboard(page);
    const main = page.locator('main');
    await expect(main.getByText('Create a worker from the sidebar to get started')).toBeVisible({ timeout: 10_000 });
    await main.getByRole('button', { name: 'Create worker' }).click();
    await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
  });

  test('with workers the placeholder lists them with Open terminal / Start actions', async ({ page }) => {
    const ts = Date.now();
    const running = fakeWorker({ id: `ph-run-${ts}`, displayName: `PlaceRun-${ts}`, status: 'running' });
    const stopped = fakeWorker({ id: `ph-stop-${ts}`, displayName: `PlaceStop-${ts}`, status: 'stopped' });
    await stubWorkerList(page, [running, stopped]);
    let startRequested = false;
    await page.route(`**/api/containers/${stopped.id}/restart`, (route) => {
      startRequested = true;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await goToDashboard(page);
    const main = page.locator('main');
    const list = main.getByRole('list', { name: 'Workers' });
    await expect(list).toBeVisible({ timeout: 10_000 });
    await expect(list.getByText(`PlaceRun-${ts}`, { exact: true })).toBeVisible();
    await expect(list.getByText(`PlaceStop-${ts}`, { exact: true })).toBeVisible();
    await expect(main.getByText('Create a worker from the sidebar to get started')).toHaveCount(0);

    // A stopped worker offers Start (no terminal), a running one its terminal.
    await expect(main.getByRole('button', { name: `Open terminal of PlaceStop-${ts}` })).toHaveCount(0);
    await main.getByRole('button', { name: `Start PlaceStop-${ts}` }).click();
    await expect.poll(() => startRequested).toBe(true);

    await main.getByRole('button', { name: `Open terminal of PlaceRun-${ts}` }).click();
    await expect(page.locator('main .pane-tab-bar .tab-item').filter({ hasText: `PlaceRun-${ts} - Terminal` })).toBeVisible();
  });

  test('the placeholder lists at most six workers and a New worker button', async ({ page }) => {
    const ts = Date.now();
    const workers = Array.from({ length: 8 }, (_, i) =>
      fakeWorker({ id: `ph-many-${ts}-${i}`, displayName: `PlaceMany-${ts}-${i}`, status: 'running' }));
    await stubWorkerList(page, workers);

    await goToDashboard(page);
    const main = page.locator('main');
    const list = main.getByRole('list', { name: 'Workers' });
    await expect(list.getByRole('listitem')).toHaveCount(6, { timeout: 10_000 });
    // Sidebar order: the first six are listed.
    await expect(list.getByRole('listitem').first()).toContainText(`PlaceMany-${ts}-0`);
    await expect(main.getByText('and 2 more in the sidebar')).toBeVisible();

    await main.getByRole('button', { name: 'New worker', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
  });

  test('shows image names in System tab', async ({ page }) => {
    await goToDashboard(page);
    await openSidebarTab(page, 'system');
    const aside = page.locator('aside');
    // traefik is pulled from Docker Hub and always present in managed mode.
    await expect(aside.getByText('traefik', { exact: true })).toBeVisible({ timeout: 10_000 });
  });
});
