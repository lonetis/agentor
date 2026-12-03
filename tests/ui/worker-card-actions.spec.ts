import { test, expect } from '@playwright/test';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { goToDashboard, workerCard, openWorkerMenu, menuItem, stubWorkerList, fakeWorker } from '../helpers/ui-helpers';

/** Workspace and export actions from the card's "More actions" menu, and the live metrics row. */
test.describe('Worker card actions', () => {
  let workerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `CardAct-${Date.now()}`;
    const w = await createWorker(request, { displayName });
    workerId = w.id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
  });

  test('Export worker starts a browser download of the bundle and says so', async ({ page }) => {
    // A stubbed worker: the browser's download request is not routable, and a
    // real export (with the container filesystem) would take minutes. The
    // unknown id answers 404 at once — the UI part is what is under test.
    const fake = fakeWorker({ id: `export-probe-${Date.now()}`, displayName: `ExportProbe-${Date.now()}` });
    await stubWorkerList(page, [fake]);

    await goToDashboard(page);
    const menu = await openWorkerMenu(page, fake.displayName as string);
    const downloadPromise = page.waitForEvent('download');
    // Under automation there is no save dialog: the browser downloads it.
    await menuItem(menu, 'Export worker').click();
    const download = await downloadPromise;
    expect(new URL(download.url()).pathname).toBe(`/api/containers/${fake.id}/export`);
    await expect(page.getByText('Export started', { exact: true })).toBeVisible();
  });

  test('exporting the same worker again soon asks first instead of packing another copy', async ({ page }) => {
    const fake = fakeWorker({ id: `export-again-${Date.now()}`, displayName: `ExportAgain-${Date.now()}` });
    await stubWorkerList(page, [fake]);
    // Anchor downloads are not reported as page requests — count the downloads.
    const exports: string[] = [];
    page.on('download', (download) => {
      if (new URL(download.url()).pathname === `/api/containers/${fake.id}/export`) exports.push(download.url());
    });

    await goToDashboard(page);
    let menu = await openWorkerMenu(page, fake.displayName as string);
    const firstDownload = page.waitForEvent('download');
    await menuItem(menu, 'Export worker').click();
    await firstDownload;
    await expect.poll(() => exports.length).toBe(1);

    // The bundle may still be packing on the server: a second click asks.
    menu = await openWorkerMenu(page, fake.displayName as string);
    await menuItem(menu, 'Export worker').click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText(`Export ${fake.displayName} again?`);
    await expect(confirm).toContainText('may still be packing on the server');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toBeHidden();
    await page.waitForTimeout(500);
    expect(exports).toHaveLength(1);

    // …and exports again when confirmed.
    menu = await openWorkerMenu(page, fake.displayName as string);
    const secondDownload = page.waitForEvent('download');
    await menuItem(menu, 'Export worker').click();
    await confirm.getByRole('button', { name: 'Export again', exact: true }).click();
    await secondDownload;
    await expect.poll(() => exports.length).toBe(2);
  });

  test('Download workspace downloads /workspace as a tarball', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    const menu = await openWorkerMenu(page, displayName);
    const downloadPromise = page.waitForEvent('download');
    await menuItem(menu, 'Download workspace').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`${displayName}-workspace.tar.gz`);
  });

  test('Upload to workspace opens the upload modal', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    const menu = await openWorkerMenu(page, displayName);
    await menuItem(menu, 'Upload to workspace').click();
    const dialog = page.getByRole('dialog', { name: 'Upload to Workspace' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden();
  });

  test('the action row wraps instead of scrolling', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    const row = card.getByRole('button', { name: 'Terminal', exact: true }).locator('..');
    const style = await row.evaluate((el) => ({ wrap: getComputedStyle(el).flexWrap, overflowX: getComputedStyle(el).overflowX }));
    expect(style.wrap).toBe('wrap');
    expect(style.overflowX).toBe('visible');
  });

  test('per-worker live metrics render on the card', async ({ page }) => {
    await page.route('**/api/worker-metrics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          workers: [{
            workerId,
            containerName: `agentor-worker-${workerId}`,
            displayName,
            status: 'running',
            cpuUtilization: 42,
            memoryUsedBytes: 1024 ** 3,
            memoryLimitBytes: 4 * 1024 ** 3,
            memoryUtilization: 25,
            diskUsedBytes: 2 * 1024 ** 3,
            netRxBytesPerSec: 1024,
            netTxBytesPerSec: 2048,
            blkReadBytesPerSec: 0,
            blkWriteBytesPerSec: 0,
            lastChecked: new Date().toISOString(),
          }],
        }),
      });
    });

    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toBeVisible({ timeout: 15_000 });
    const metrics = card.getByTestId('worker-metrics');
    await expect(metrics).toBeVisible({ timeout: 10_000 });
    // CPU as a percentage; memory + disk as used byte sizes (no percentage).
    await expect(metrics).toContainText('42%');
    await expect(metrics).toContainText('1.0 GB'); // memory used
    await expect(metrics).toContainText('2.0 GB'); // disk used
  });
});
