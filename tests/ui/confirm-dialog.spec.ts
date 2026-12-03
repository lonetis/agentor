import { test, expect } from '@playwright/test';
import {
  goToDashboard,
  workerCard,
  chooseWorkerMenuItem,
  confirmDialog,
  confirmDialogLocator,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

/**
 * Destructive actions ask in the app's confirm dialog (no native confirm()):
 * a dialog named after the question, with Cancel and a confirm button named
 * after the action. Cancel, Escape and a click outside all keep the worker.
 */
test.describe.serial('Confirm dialog', () => {
  const ts = Date.now();
  const removeName = `Confirm-Remove-${ts}`;
  const archiveName = `Confirm-Archive-${ts}`;
  let environmentId: string | undefined;
  let removeId: string;
  let archiveId: string;
  let archived = false;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    // No Docker-in-Docker: lighter workers.
    environmentId = (await createTestEnvironment(request)).id;
    const [w1, w2] = await Promise.all([
      createWorker(request, { displayName: removeName, environmentId }),
      createWorker(request, { displayName: archiveName, environmentId }),
    ]);
    removeId = w1.id;
    archiveId = w2.id;
  });

  test.afterAll(async ({ request }) => {
    const api = new ApiClient(request);
    if (removeId) await cleanupWorker(request, removeId);
    if (archiveId) {
      if (archived) {
        try { await api.deleteArchivedWorker(archiveId); } catch { /* ignore */ }
      } else {
        await cleanupWorker(request, archiveId);
      }
    }
    await cleanupEnvironment(request, environmentId);
  });

  async function workerExists(request: import('@playwright/test').APIRequestContext, id: string): Promise<boolean> {
    const { body } = await new ApiClient(request).listContainers();
    return (body as { id: string }[]).some((c) => c.id === id);
  }

  test('Remove asks first; Cancel keeps the worker', async ({ page, request }) => {
    let removed = false;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && new URL(req.url()).pathname === `/api/containers/${removeId}`) removed = true;
    });
    // A native dialog would hang the test — there must be none.
    let nativeDialog = false;
    page.on('dialog', (d) => { nativeDialog = true; void d.dismiss(); });

    await goToDashboard(page);
    await chooseWorkerMenuItem(page, removeName, 'Remove');

    const dialog = page.getByRole('dialog', { name: `Remove ${removeName}?` });
    await expect(dialog).toBeVisible();
    await expect(confirmDialogLocator(page)).toContainText('deleted permanently');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();

    await confirmDialog(page, 'Cancel');
    await expect(workerCard(page, removeName)).toBeVisible();
    expect(removed).toBe(false);
    expect(nativeDialog).toBe(false);
    expect(await workerExists(request, removeId)).toBe(true);
  });

  test('Escape cancels', async ({ page, request }) => {
    await goToDashboard(page);
    await chooseWorkerMenuItem(page, removeName, 'Remove');
    const dialog = page.getByRole('dialog', { name: `Remove ${removeName}?` });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(workerCard(page, removeName)).toBeVisible();
    expect(await workerExists(request, removeId)).toBe(true);
  });

  test('a click outside the dialog cancels', async ({ page, request }) => {
    await goToDashboard(page);
    await chooseWorkerMenuItem(page, removeName, 'Remove');
    const dialog = page.getByRole('dialog', { name: `Remove ${removeName}?` });
    await expect(dialog).toBeVisible();
    // Past the open transition, then click the overlay in the top-left corner.
    await page.waitForTimeout(300);
    await page.mouse.click(5, 5);
    await expect(dialog).toBeHidden();
    await expect(workerCard(page, removeName)).toBeVisible();
    expect(await workerExists(request, removeId)).toBe(true);
  });

  test('Archive names its confirm button after the action; Cancel keeps the worker', async ({ page, request }) => {
    await goToDashboard(page);
    await chooseWorkerMenuItem(page, archiveName, 'Archive');
    const dialog = page.getByRole('dialog', { name: `Archive ${archiveName}?` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
    await confirmDialog(page, 'Cancel');
    await expect(workerCard(page, archiveName)).toBeVisible();
    expect(await workerExists(request, archiveId)).toBe(true);
  });

  test('confirming Archive archives the worker', async ({ page, request }) => {
    await goToDashboard(page);
    await chooseWorkerMenuItem(page, archiveName, 'Archive');
    await confirmDialog(page, 'Archive');
    await expect(workerCard(page, archiveName)).toHaveCount(0, { timeout: 30_000 });
    const api = new ApiClient(request);
    await expect.poll(async () => {
      const { body } = await api.listArchived();
      return (body as { id: string }[]).some((w) => w.id === archiveId);
    }, { timeout: 30_000 }).toBe(true);
    archived = true;
  });

  test('confirming Remove removes the worker', async ({ page, request }) => {
    await goToDashboard(page);
    await chooseWorkerMenuItem(page, removeName, 'Remove');
    await confirmDialog(page, 'Remove');
    await expect(workerCard(page, removeName)).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => workerExists(request, removeId), { timeout: 30_000 }).toBe(false);
    removeId = '';
  });
});
