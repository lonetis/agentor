import { test, expect, type Page } from '@playwright/test';
import { goToDashboard, stubWorkerList, fakeWorker } from '../helpers/ui-helpers';

/**
 * Quick switcher: ⌘K on Apple keyboards, Ctrl+K elsewhere. Jumps to a worker's
 * terminal / editor / desktop / apps, starts a stopped worker, or opens the
 * dashboard's main dialogs. The worker list is stubbed, so the palette shows
 * exactly these workers.
 */
const ts = Date.now();
const running = fakeWorker({ id: `qs-run-${ts}`, displayName: `QsRunning-${ts}`, status: 'running' });
const stopped = fakeWorker({ id: `qs-stop-${ts}`, displayName: `QsStopped-${ts}`, status: 'stopped' });
const failed = fakeWorker({ id: `qs-err-${ts}`, displayName: `QsFailed-${ts}`, status: 'error' });

/** The shortcut the app listens for on this platform (it checks navigator.platform). */
async function shortcut(page: Page): Promise<string> {
  const mac = await page.evaluate(() => /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent));
  return mac ? 'Meta+k' : 'Control+k';
}

async function openSwitcher(page: Page) {
  await page.keyboard.press(await shortcut(page));
  const dialog = page.getByRole('dialog', { name: 'Quick switcher' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

test.describe('Quick switcher', () => {
  test.beforeEach(async ({ page }) => {
    await stubWorkerList(page, [running, stopped, failed]);
    await goToDashboard(page);
    await expect(page.locator('aside').getByRole('article', { name: running.displayName as string, exact: true }))
      .toBeVisible({ timeout: 10_000 });
  });

  test('the shortcut opens it with the search field focused; Escape closes it', async ({ page }) => {
    const dialog = await openSwitcher(page);
    const search = dialog.getByPlaceholder('Search workers and actions…');
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('pressing the shortcut again closes it', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await page.keyboard.press(await shortcut(page));
    await expect(dialog).toBeHidden();
  });

  test('lists the workers with their status and the actions', async ({ page }) => {
    const dialog = await openSwitcher(page);
    for (const w of [running, stopped, failed]) {
      const option = dialog.getByRole('option', { name: new RegExp(w.displayName as string) });
      await expect(option).toBeVisible();
      await expect(option).toContainText(w.status as string);
    }
    for (const action of ['New worker', 'Environments', 'Account settings', 'Logs', 'System settings']) {
      await expect(dialog.getByRole('option', { name: action, exact: true })).toBeVisible();
    }
  });

  test('typing filters the list', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByPlaceholder('Search workers and actions…').fill(`QsStopped-${ts}`);
    await expect(dialog.getByRole('option', { name: new RegExp(stopped.displayName as string) })).toBeVisible();
    await expect(dialog.getByRole('option', { name: new RegExp(running.displayName as string) })).toHaveCount(0);
    await expect(dialog.getByRole('option', { name: 'New worker', exact: true })).toHaveCount(0);
  });

  test('a running worker offers its panes; Open terminal opens a terminal tab', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: new RegExp(running.displayName as string) }).click();
    // The worker's actions replace the list.
    await expect(dialog.getByPlaceholder(`${running.displayName} — choose an action`)).toBeVisible();
    for (const label of ['Open terminal', 'Open editor', 'Open desktop', 'Open apps']) {
      await expect(dialog.getByRole('option', { name: label, exact: true })).toBeVisible();
    }
    await dialog.getByRole('option', { name: 'Open terminal', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('main .pane-tab-bar .tab-item').filter({ hasText: `${running.displayName} - Terminal` }))
      .toBeVisible();
  });

  test('the back button returns from a worker\'s actions to the list', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: new RegExp(running.displayName as string) }).click();
    await expect(dialog.getByRole('option', { name: 'Open editor', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: /back/i }).click();
    await expect(dialog.getByRole('option', { name: new RegExp(stopped.displayName as string) })).toBeVisible();
  });

  test('a stopped worker offers Start, which starts it', async ({ page }) => {
    let started = false;
    await page.route(`**/api/containers/${stopped.id}/restart`, (route) => {
      started = true;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: new RegExp(stopped.displayName as string) }).click();
    await expect(dialog.getByRole('option', { name: 'Open terminal', exact: true })).toHaveCount(0);
    await dialog.getByRole('option', { name: 'Start', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => started).toBe(true);
  });

  test('a failed worker offers Restart', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: new RegExp(failed.displayName as string) }).click();
    await expect(dialog.getByRole('option', { name: 'Restart', exact: true })).toBeVisible();
  });

  test('New worker opens the New Worker modal', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: 'New worker', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
  });

  test('a chosen action waits until the switcher has closed (no stacked dialogs)', async ({ page }) => {
    // Count the dialogs in the page at every DOM change: the New Worker modal
    // must not mount while the switcher is still on screen (closing).
    await page.evaluate(() => {
      const w = window as unknown as { __maxDialogs: number };
      w.__maxDialogs = 0;
      new MutationObserver(() => {
        w.__maxDialogs = Math.max(w.__maxDialogs, document.querySelectorAll('[role="dialog"]').length);
      }).observe(document.body, { childList: true, subtree: true });
    });
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: 'New worker', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __maxDialogs: number }).__maxDialogs)).toBe(1);
  });

  test('Logs opens a Logs pane', async ({ page }) => {
    const dialog = await openSwitcher(page);
    await dialog.getByRole('option', { name: 'Logs', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.log-pane')).toBeVisible({ timeout: 10_000 });
  });

  test('the shortcut does nothing while another dialog is open', async ({ page }) => {
    await page.getByRole('button', { name: 'Account settings', exact: true }).click();
    const account = page.getByRole('dialog', { name: 'Account settings' });
    await expect(account).toBeVisible();
    await page.keyboard.press(await shortcut(page));
    await page.waitForTimeout(500);
    await expect(page.getByRole('dialog', { name: 'Quick switcher' })).toHaveCount(0);
    await expect(account).toBeVisible();
  });

  test('the worker placeholder mentions the shortcut', async ({ page }) => {
    await expect(page.locator('main').getByText('opens the quick switcher')).toBeVisible();
  });
});
