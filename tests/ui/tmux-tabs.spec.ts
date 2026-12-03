import { test, expect } from '@playwright/test';
import { goToDashboard, openWorkerPane, confirmDialog } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

test.describe.serial('Tmux Tabs', () => {
  let containerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Tmux-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    containerId = container.id;
    // Wait for tmux to be fully ready — verify we can actually CREATE a window
    const api = new ApiClient(request);
    const start = Date.now();
    while (Date.now() - start < 60_000) {
      const { status } = await api.listPanes(containerId);
      if (status !== 200) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      const { status: createStatus, body } = await api.createPane(containerId, 'readiness-probe');
      if (createStatus === 201) {
        await api.deletePane(containerId, body.index);
        break;
      }
      await new Promise(r => setTimeout(r, 2000));
    }
  });

  test.afterAll(async ({ request }) => {
    if (containerId) {
      await cleanupWorker(request, containerId);
    }
  });

  test('API: list tmux windows returns at least the main window', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.listPanes(containerId);
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    const mainWindow = body.find((w: { name: string }) => w.name === 'main');
    expect(mainWindow).toBeTruthy();
  });

  test('API: create a new tmux window with custom name', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.createPane(containerId, 'test-tab');
    expect(status).toBe(201);
    expect(body.name).toBe('test-tab');
    expect(typeof body.index).toBe('number');

    // Verify it appears in the list
    const { body: windows } = await api.listPanes(containerId);
    const found = windows.find((w: { name: string }) => w.name === 'test-tab');
    expect(found).toBeTruthy();
  });

  test('API: create a new tmux window with auto-generated name', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.createPane(containerId);
    expect(status).toBe(201);
    expect(body.name).toBeTruthy();
    expect(body.name.startsWith('shell-')).toBe(true);

    // Cleanup
    await api.deletePane(containerId, body.index);
  });

  test('API: rename a tmux window', async ({ request }) => {
    const api = new ApiClient(request);
    // Find the test-tab we created earlier
    const { body: windows } = await api.listPanes(containerId);
    const testTab = windows.find((w: { name: string }) => w.name === 'test-tab');
    expect(testTab).toBeTruthy();

    const { status } = await api.renamePane(containerId, testTab.index, 'renamed-tab');
    expect(status).toBe(200);

    const { body: updatedWindows } = await api.listPanes(containerId);
    const found = updatedWindows.find((w: { name: string }) => w.name === 'renamed-tab');
    expect(found).toBeTruthy();
    const old = updatedWindows.find((w: { name: string }) => w.name === 'test-tab');
    expect(old).toBeFalsy();
  });

  test('API: close a tmux window', async ({ request }) => {
    const api = new ApiClient(request);
    // Find the renamed-tab
    const { body: windows } = await api.listPanes(containerId);
    const renamedTab = windows.find((w: { name: string }) => w.name === 'renamed-tab');
    expect(renamedTab).toBeTruthy();

    const { status } = await api.deletePane(containerId, renamedTab.index);
    expect(status).toBe(200);

    const { body: updatedWindows } = await api.listPanes(containerId);
    const found = updatedWindows.find((w: { name: string }) => w.name === 'renamed-tab');
    expect(found).toBeFalsy();
  });

  test('API: cannot close the main tmux window', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.deletePane(containerId, 0);
    expect(status).toBe(403);
  });

  test('API: cannot rename the main tmux window', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.renamePane(containerId, 0, 'not-main');
    expect(status).toBe(403);
    const { body: windows } = await api.listPanes(containerId);
    expect((windows as { index: number; name: string }[]).find((w) => w.index === 0)?.name).toBe('main');
  });

  test('API: rename with invalid characters returns error', async ({ request }) => {
    const api = new ApiClient(request);
    // Create a window first
    const { body: created } = await api.createPane(containerId, 'temp-win');
    const { status } = await api.renamePane(containerId, created.index, 'invalid name!');
    expect(status).toBeGreaterThanOrEqual(400);
    // Cleanup
    await api.deletePane(containerId, created.index);
  });

  test('UI: the Terminal button opens the terminal', async ({ page }) => {
    await goToDashboard(page);
    await openWorkerPane(page, displayName, 'Terminal');
    await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });
  });

  test('UI: tmux tab bar is visible with the main tab', async ({ page }) => {
    await goToDashboard(page);
    await openWorkerPane(page, displayName, 'Terminal');
    await expect(page.locator('.xterm')).toBeVisible({ timeout: 15_000 });
    const mainTab = page.locator('.tmux-tab').filter({ hasText: 'main' });
    await expect(mainTab).toBeVisible({ timeout: 15_000 });
    // The main window has no close button.
    await expect(mainTab.locator('.tmux-tab-close')).toHaveCount(0);
  });

  test('UI: closing a tmux tab asks first; Cancel keeps it, Close tab closes it', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { status } = await api.createPane(containerId, 'close-me');
    expect(status).toBe(201);

    await goToDashboard(page);
    await openWorkerPane(page, displayName, 'Terminal');
    const tab = page.locator('.tmux-tab').filter({ hasText: 'close-me' });
    await expect(tab).toBeVisible({ timeout: 15_000 });

    // A role=button span inside the tab button, named after the window.
    const close = tab.locator('.tmux-tab-close');
    await expect(close).toHaveAttribute('aria-label', 'Close terminal close-me');
    await close.click();
    await expect(page.getByRole('dialog', { name: "Close terminal 'close-me'?" })).toBeVisible();
    await confirmDialog(page, 'Cancel');
    await expect(tab).toBeVisible();
    expect((await api.listPanes(containerId)).body.some((w: { name: string }) => w.name === 'close-me')).toBe(true);

    await close.click();
    await confirmDialog(page, 'Close tab');
    await expect(tab).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await api.listPanes(containerId)).body.some((w: { name: string }) => w.name === 'close-me'))
      .toBe(false);
  });
});
