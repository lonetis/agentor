import { test, expect } from '@playwright/test';
import {
  goToDashboard,
  workerCard,
  openWorkerMenu,
  menuItem,
  chooseWorkerMenuItem,
  confirmDialog,
  confirmDialogLocator,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

test.describe.serial('Rebuild Worker UI', () => {
  let containerId: string;
  let dockerContainerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Rebuild-UI-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    containerId = container.id;
    dockerContainerId = container.containerId;
  });

  test.afterAll(async ({ request }) => {
    if (containerId) await cleanupWorker(request, containerId);
  });

  test('Rebuild is in the More actions menu of a running worker', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    // No separate card button any more.
    await expect(card.getByRole('button', { name: 'Rebuild', exact: true })).toHaveCount(0);
    const menu = await openWorkerMenu(page, displayName);
    await expect(menuItem(menu, 'Rebuild')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('Rebuild is in the menu of a stopped worker too', async ({ request, page }) => {
    const api = new ApiClient(request);
    await api.stopContainer(containerId);
    try {
      await goToDashboard(page);
      await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'stopped', { timeout: 30_000 });
      const menu = await openWorkerMenu(page, displayName);
      await expect(menuItem(menu, 'Rebuild')).toBeVisible();
      await page.keyboard.press('Escape');
    } finally {
      await api.restartContainer(containerId);
    }
  });

  test('cancelling the confirm dialog keeps the container', async ({ page, request }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });

    await chooseWorkerMenuItem(page, displayName, 'Rebuild');
    const dialog = page.getByRole('dialog', { name: `Rebuild ${displayName}?` });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('/workspace');
    await confirmDialog(page, 'Cancel');

    await expect(card).toHaveAttribute('data-status', 'running');
    const { body: containers } = await new ApiClient(request).listContainers();
    expect(containers.find((c: { id: string }) => c.id === containerId)?.containerId).toBe(dockerContainerId);
  });

  test('confirming Rebuild recreates the container under the same worker', async ({ page, request }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });

    await chooseWorkerMenuItem(page, displayName, 'Rebuild');
    await confirmDialog(page, 'Rebuild');
    await expect(confirmDialogLocator(page)).toBeHidden();

    // A rebuild reopens the worker's terminal (a fresh container).
    await expect(page.locator('main .pane-tab-bar .tab-item').filter({ hasText: `${displayName} - Terminal` }))
      .toBeVisible({ timeout: 90_000 });
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 90_000 });

    // Same worker id and display name, new Docker container.
    const api = new ApiClient(request);
    await expect.poll(async () => {
      const { body } = await api.listContainers();
      return body.find((c: { id: string }) => c.id === containerId)?.containerId;
    }, { timeout: 30_000 }).not.toBe(dockerContainerId);
    await expect(workerCard(page, displayName)).toBeVisible();
  });
});
