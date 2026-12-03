import { test, expect } from '@playwright/test';
import {
  goToDashboard,
  workerCard,
  openWorkerMenu,
  menuItem,
  chooseWorkerMenuItem,
  confirmDialog,
  setWorkerFilter,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

const VIEW_BUTTONS = ['Terminal', 'Editor', 'Desktop', 'Apps'];
/** Actions that moved from the card into its "More actions" menu. */
const MENU_ONLY = ['Stop', 'Restart', 'Rebuild', 'Archive', 'Remove', 'Upload to Workspace', 'Download Workspace', 'Export worker'];

test.describe.serial('Container Card', () => {
  let containerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Card-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    containerId = container.id;
  });

  test.afterAll(async ({ request }) => {
    if (containerId) await cleanupWorker(request, containerId);
  });

  // ─── 1. Card Content ─────────────────────────────────────────

  test('card is an article named after the worker', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveClass(/worker-card/);
    await expect(card).toHaveAttribute('data-reorder-id', containerId);
    const name = card.locator('h3 > button.worker-card-name');
    await expect(name).toHaveText(displayName);
    await expect(name).toHaveAttribute('title', displayName);
  });

  test('card shows the "running" status badge and data-status', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await expect(card.getByText('running', { exact: true })).toBeVisible();
  });

  test('a long display name is truncated and keeps the status badge inside the card', async ({ page, request }) => {
    const api = new ApiClient(request);
    const longName = `${displayName}-${'x'.repeat(90 - displayName.length - 1)}`;
    expect((await api.renameContainer(containerId, longName)).status).toBe(200);
    try {
      await goToDashboard(page);
      const card = workerCard(page, longName);
      const badge = card.getByText('running', { exact: true });
      await expect(badge).toBeVisible({ timeout: 60_000 });
      const name = card.locator('.worker-card-name');
      await expect(name).toHaveText(longName);
      // The name is clipped instead of pushing the badge out of the card.
      expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      const cardBox = (await card.boundingBox())!;
      const badgeBox = (await badge.boundingBox())!;
      expect(badgeBox.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    } finally {
      expect((await api.renameContainer(containerId, displayName)).status).toBe(200);
    }
  });

  // ─── 2. Visible buttons (running state) ──────────────────────

  test('a running card shows the view buttons, Settings and More actions only', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    for (const name of [...VIEW_BUTTONS, 'Settings', 'More actions']) {
      await expect(card.getByRole('button', { name, exact: true })).toBeVisible();
    }
    for (const name of MENU_ONLY) {
      await expect(card.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    // The name button + 4 views + Settings + More actions.
    await expect(card.getByRole('button')).toHaveCount(7);
    // No image id line any more; live metrics keep their test id.
    await expect(card.locator('.card-actions')).toHaveCount(0);
  });

  test('the Terminal button shows its tooltip on hover', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    const box = (await card.getByRole('button', { name: 'Terminal', exact: true }).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('[role="tooltip"]').first()).toHaveText('Terminal', { timeout: 5_000 });
  });

  test('the More actions menu of a running worker', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    const menu = await openWorkerMenu(page, displayName);
    for (const label of ['Restart', 'Stop', 'Rebuild', 'Upload to workspace', 'Download workspace', 'Export worker', 'Move up', 'Move down', 'Archive', 'Remove']) {
      await expect(menuItem(menu, label)).toBeVisible();
    }
    await expect(menuItem(menu, 'Start')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  });

  // ─── 3. State transitions ────────────────────────────────────

  test('Stop (menu) stops the container', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await chooseWorkerMenuItem(page, displayName, 'Stop');
    // Stopping needs no confirmation; the card stays in the default (All) list.
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'stopped', { timeout: 30_000 });
    await expect(card.getByText('stopped', { exact: true })).toBeVisible();
  });

  test('a stopped card hides the view buttons and offers Start', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'stopped', { timeout: 15_000 });
    for (const name of VIEW_BUTTONS) {
      await expect(card.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(card.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    // The name button, Start, Settings and More actions.
    await expect(card.getByRole('button')).toHaveCount(4);
    await expect(card.locator('[data-testid="worker-metrics"]')).toHaveCount(0);
  });

  test('the More actions menu of a stopped worker', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'stopped', { timeout: 15_000 });
    const menu = await openWorkerMenu(page, displayName);
    for (const label of ['Start', 'Rebuild', 'Export worker', 'Archive', 'Remove']) {
      await expect(menuItem(menu, label)).toBeVisible();
    }
    for (const label of ['Stop', 'Restart', 'Upload to workspace', 'Download workspace']) {
      await expect(menuItem(menu, label)).toHaveCount(0);
    }
    await page.keyboard.press('Escape');
  });

  test('the Start button starts the worker again', async ({ page }) => {
    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toHaveAttribute('data-status', 'stopped', { timeout: 15_000 });
    await card.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    for (const name of VIEW_BUTTONS) {
      await expect(card.getByRole('button', { name, exact: true })).toBeVisible();
    }
    await expect(card.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  });

  // ─── 4. Settings modal ───────────────────────────────────────

  test('clicking the worker name opens its settings modal', async ({ page }) => {
    await goToDashboard(page);
    await workerCard(page, displayName).locator('.worker-card-name').click();
    await expect(page.getByRole('dialog', { name: `${displayName} — Settings` })).toBeVisible({ timeout: 10_000 });
  });

  test('the settings modal shows the worker info', async ({ page }) => {
    await goToDashboard(page);
    await workerCard(page, displayName).getByRole('button', { name: 'Settings', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('running', { exact: true })).toBeVisible();

    await dialog.getByRole('tab', { name: 'Info' }).click();
    const info = dialog.getByTestId('worker-info');
    await expect(info).toBeVisible();
    for (const label of ['Worker ID', 'Container ID', 'Image', 'Image ID']) {
      await expect(info.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(info.getByText(containerId, { exact: true })).toBeVisible();

    // Nothing was edited, so Escape closes it.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  // ─── 5. Filtered list ────────────────────────────────────────

  test('the card hides under the Stopped filter while running', async ({ page }) => {
    await goToDashboard(page);
    await expect(workerCard(page, displayName)).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await setWorkerFilter(page, 'Stopped');
    await expect(workerCard(page, displayName)).toHaveCount(0);
    await setWorkerFilter(page, 'Running');
    await expect(workerCard(page, displayName)).toBeVisible();
  });
});

// ─── 6. Archive via the menu (dedicated worker) ────────────────

test.describe('Container Card — archive', () => {
  test('Archive (menu + confirm) removes the card from the list', async ({ request, page }) => {
    const archiveDisplayName = `CardArchive-${Date.now()}`;
    const archiveContainer = await createWorker(request, { displayName: archiveDisplayName });
    const api = new ApiClient(request);
    let archived = false;
    try {
      await goToDashboard(page);
      await expect(workerCard(page, archiveDisplayName)).toBeVisible({ timeout: 15_000 });
      await chooseWorkerMenuItem(page, archiveDisplayName, 'Archive');
      await expect(page.getByRole('dialog', { name: `Archive ${archiveDisplayName}?` })).toBeVisible();
      await confirmDialog(page, 'Archive');
      await expect(workerCard(page, archiveDisplayName)).toHaveCount(0, { timeout: 30_000 });
      await expect.poll(async () => {
        const { body } = await api.listArchived();
        return (body as { id: string }[]).some((w) => w.id === archiveContainer.id);
      }, { timeout: 30_000 }).toBe(true);
      archived = true;
    } finally {
      if (archived) {
        try { await api.deleteArchivedWorker(archiveContainer.id); } catch { /* ignore */ }
      } else {
        await cleanupWorker(request, archiveContainer.id);
      }
    }
  });
});

// ─── 7. Rename (via the Settings modal) ────────────────────────

test.describe.serial('Container Card — Settings button opens the settings modal', () => {
  let containerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `CardRename-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    containerId = container.id;
  });

  test.afterAll(async ({ request }) => {
    if (containerId) await cleanupWorker(request, containerId);
  });

  test('Settings opens the modal and renames via the display-name field', async ({ page }) => {
    const newDisplayName = `CardRenamed-${Date.now()}`;

    await goToDashboard(page);
    const card = workerCard(page, displayName);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.getByRole('button', { name: 'Settings', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // A name change applies without a rebuild.
    const nameInput = dialog.getByLabel('Display name');
    await expect(nameInput).toHaveValue(displayName);
    await nameInput.fill(newDisplayName);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    // The card is renamed in place; the old label is gone.
    await expect(workerCard(page, newDisplayName)).toBeVisible({ timeout: 15_000 });
    await expect(workerCard(page, displayName)).toHaveCount(0);
    displayName = newDisplayName;
  });
});
