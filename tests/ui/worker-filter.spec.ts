import { test, expect, type Page } from '@playwright/test';
import {
  goToDashboard,
  workerCard,
  workerFilterButton,
  setWorkerFilter,
  stubWorkerList,
  fakeWorker,
  getVisibleContainers,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

const STORAGE_KEY = 'agentor-ui-state';

/**
 * The Workers tab's filter (All / Running / Stopped). "Running" counts running,
 * creating and removing workers; "Stopped" counts stopped and failed (error)
 * ones. It replaced the separate Stopped tab.
 */
test.describe('Worker filter', () => {
  const ts = Date.now();
  const names = {
    running: `Flt-run-${ts}`,
    creating: `Flt-creating-${ts}`,
    removing: `Flt-removing-${ts}`,
    stopped: `Flt-stopped-${ts}`,
    error: `Flt-error-${ts}`,
  };
  const workers = (Object.keys(names) as (keyof typeof names)[]).map((status) =>
    fakeWorker({ id: `flt-${status}-${ts}`, displayName: names[status], status }));

  async function loadWithStubbedWorkers(page: Page, list = workers) {
    await stubWorkerList(page, list);
    await goToDashboard(page);
    await expect(page.getByTestId('worker-filter')).toBeVisible({ timeout: 10_000 });
  }

  test('the filter group shows counts and starts on All', async ({ page }) => {
    await loadWithStubbedWorkers(page);
    const group = page.getByRole('group', { name: 'Filter workers' });
    await expect(group).toBeVisible();
    await expect(workerFilterButton(page, 'All')).toHaveAccessibleName('All (5)');
    await expect(workerFilterButton(page, 'Running')).toHaveAccessibleName('Running (3)');
    await expect(workerFilterButton(page, 'Stopped')).toHaveAccessibleName('Stopped (2)');
    await expect(workerFilterButton(page, 'All')).toHaveAttribute('aria-pressed', 'true');
    await expect(workerFilterButton(page, 'Running')).toHaveAttribute('aria-pressed', 'false');
    // All lists every worker in server order.
    expect(await getVisibleContainers(page)).toEqual(Object.values(names));
  });

  test('Running lists running, creating and removing workers', async ({ page }) => {
    await loadWithStubbedWorkers(page);
    await setWorkerFilter(page, 'Running');
    expect(await getVisibleContainers(page)).toEqual([names.running, names.creating, names.removing]);
    await expect(workerFilterButton(page, 'All')).toHaveAttribute('aria-pressed', 'false');
  });

  test('Stopped lists stopped and failed workers', async ({ page }) => {
    await loadWithStubbedWorkers(page);
    await setWorkerFilter(page, 'Stopped');
    expect(await getVisibleContainers(page)).toEqual([names.stopped, names.error]);
    await expect(workerCard(page, names.error).getByText('error', { exact: true })).toBeVisible();
  });

  test('the chosen filter persists across reloads', async ({ page }) => {
    await loadWithStubbedWorkers(page);
    await setWorkerFilter(page, 'Stopped');
    await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '{}')?.sidebar?.workerFilter, STORAGE_KEY))
      .toBe('stopped');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(workerFilterButton(page, 'Stopped')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    expect(await getVisibleContainers(page)).toEqual([names.stopped, names.error]);
  });

  test('an empty filtered list says so', async ({ page }) => {
    await loadWithStubbedWorkers(page, [workers[0]!]);
    await setWorkerFilter(page, 'Stopped');
    await expect(page.locator('aside').getByText('No stopped workers.', { exact: true })).toBeVisible();

    await page.unrouteAll({ behavior: 'wait' });
    await loadWithStubbedWorkers(page, [workers[3]!]);
    await setWorkerFilter(page, 'Running');
    await expect(page.locator('aside').getByText('No running workers.', { exact: true })).toBeVisible();
  });

  test('drag handles show only in the unfiltered list with more than one worker', async ({ page }) => {
    await loadWithStubbedWorkers(page);
    await setWorkerFilter(page, 'All');
    await expect(page.locator('aside [data-reorder-handle]')).toHaveCount(workers.length);
    await setWorkerFilter(page, 'Running');
    await expect(page.locator('aside [data-reorder-handle]')).toHaveCount(0);

    await page.unrouteAll({ behavior: 'wait' });
    await loadWithStubbedWorkers(page, [workers[0]!]);
    await setWorkerFilter(page, 'All');
    await expect(workerCard(page, names.running)).toBeVisible();
    await expect(page.locator('aside [data-reorder-handle]')).toHaveCount(0);
  });

  test.describe.serial('With a real worker', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `Filter-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
      await new ApiClient(request).stopContainer(containerId);
    });

    test.afterAll(async ({ request }) => {
      if (containerId) await cleanupWorker(request, containerId);
    });

    test('a stopped worker shows under Stopped, not under Running', async ({ page }) => {
      await goToDashboard(page);
      await setWorkerFilter(page, 'Running');
      await expect(workerCard(page, displayName)).toHaveCount(0, { timeout: 15_000 });

      await setWorkerFilter(page, 'Stopped');
      const card = workerCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card).toHaveAttribute('data-status', 'stopped');
    });

    test('starting it moves it to Running', async ({ page }) => {
      await goToDashboard(page);
      await setWorkerFilter(page, 'Stopped');
      const card = workerCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole('button', { name: 'Start', exact: true }).click();

      // Running now: gone from Stopped, listed under Running.
      await expect(card).toHaveCount(0, { timeout: 60_000 });
      await setWorkerFilter(page, 'Running');
      await expect(workerCard(page, displayName)).toBeVisible({ timeout: 15_000 });
    });
  });
});
