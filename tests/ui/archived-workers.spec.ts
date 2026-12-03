import { test, expect } from '@playwright/test';
import {
  goToDashboard,
  workerCard,
  archivedToggle,
  archivedCard,
  expandArchived,
  chooseWorkerMenuItem,
  confirmDialog,
} from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

/**
 * Archived workers live in a collapsible "Archived" section at the bottom of
 * the Workers tab (collapsed by default, rendered while archived workers exist).
 */
test.describe('Archived Workers UI', () => {
  test.describe.serial('Archived section', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `ArcName-${Date.now()}`;
      const api = new ApiClient(request);
      // Assign the built-in environment explicitly so the card can show its name.
      const { body: environments } = await api.listEnvironments();
      const builtIn = (environments as { id: string; builtIn?: boolean }[]).find((e) => e.builtIn);
      const container = await createWorker(request, { displayName, environmentId: builtIn?.id });
      containerId = container.id;
      await api.archiveContainer(containerId);
    });

    test.afterAll(async ({ request }) => {
      const api = new ApiClient(request);
      try { await api.deleteArchivedWorker(containerId); } catch { /* ignore */ }
    });

    test('the Archived section is collapsed by default and shows a count', async ({ page }) => {
      await goToDashboard(page);
      const toggle = archivedToggle(page);
      await expect(toggle).toBeVisible({ timeout: 15_000 });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toContainText('Archived');
      // A count badge (other tests archive workers in parallel — just a number ≥ 1).
      expect(Number((await toggle.locator('.tabular-nums').textContent())?.trim())).toBeGreaterThanOrEqual(1);
      await expect(page.locator('#archived-list')).toHaveCount(0);
    });

    test('expanding the section lists the archived worker', async ({ page }) => {
      await goToDashboard(page);
      await expandArchived(page);
      await expect(page.locator('#archived-list')).toBeVisible();
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      // It is not listed as an active worker.
      await expect(workerCard(page, displayName)).toHaveCount(0);
    });

    test('the collapse state persists across reloads', async ({ page }) => {
      await goToDashboard(page);
      await expandArchived(page);
      await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('agentor-ui-state') ?? '{}')?.sidebar?.archivedCollapsed))
        .toBe(false);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(archivedToggle(page)).toHaveAttribute('aria-expanded', 'true', { timeout: 15_000 });
      await expect(archivedCard(page, displayName)).toBeVisible();

      // Collapse again — the list goes away.
      await archivedToggle(page).click();
      await expect(archivedToggle(page)).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#archived-list')).toHaveCount(0);
    });

    test('an archived card shows its name, archive date and environment', async ({ page }) => {
      await goToDashboard(page);
      await expandArchived(page);
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card.getByRole('heading', { name: displayName })).toBeVisible();
      const time = card.locator('time');
      await expect(time).toHaveText(/^Archived \S/);
      expect(new Date((await time.getAttribute('datetime'))!).getTime()).not.toBeNaN();
      // The environment the worker was assigned (the built-in default).
      await expect(card.locator('[title^="Environment:"]')).toContainText('default');
    });

    test('an archived card has Unarchive and Delete buttons', async ({ page }) => {
      await goToDashboard(page);
      await expandArchived(page);
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible();
      await expect(card.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
    });
  });

  test.describe('Archive via UI', () => {
    let containerId: string;
    let displayName: string;

    test.beforeEach(async ({ request }) => {
      displayName = `ArcViaUI-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
    });

    test.afterEach(async ({ request }) => {
      await cleanupWorker(request, containerId);
      const api = new ApiClient(request);
      try { await api.deleteArchivedWorker(containerId); } catch { /* ignore */ }
    });

    test('archiving moves the worker from the list to the Archived section', async ({ page }) => {
      await goToDashboard(page);
      await expect(workerCard(page, displayName)).toBeVisible({ timeout: 15_000 });

      await chooseWorkerMenuItem(page, displayName, 'Archive');
      await confirmDialog(page, 'Archive');

      await expect(workerCard(page, displayName)).toHaveCount(0, { timeout: 30_000 });
      await expandArchived(page);
      await expect(archivedCard(page, displayName)).toBeVisible({ timeout: 15_000 });
    });
  });

  test.describe.serial('Unarchive flow', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `UnarcAction-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
      await new ApiClient(request).archiveContainer(containerId);
    });

    test.afterAll(async ({ request }) => {
      const api = new ApiClient(request);
      try { await api.removeContainer(containerId); } catch { /* ignore */ }
      try { await api.deleteArchivedWorker(containerId); } catch { /* ignore */ }
    });

    test('Unarchive moves the worker back to the list', async ({ page }) => {
      await goToDashboard(page);
      await expandArchived(page);
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole('button', { name: 'Unarchive', exact: true }).click();

      await expect(workerCard(page, displayName)).toBeVisible({ timeout: 30_000 });
      await expect(card).toHaveCount(0, { timeout: 30_000 });
    });
  });

  test.describe.serial('Delete flow', () => {
    let containerId: string;
    let displayName: string;

    test.beforeAll(async ({ request }) => {
      displayName = `DelAction-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
      await new ApiClient(request).archiveContainer(containerId);
    });

    test.afterAll(async ({ request }) => {
      const api = new ApiClient(request);
      try { await api.removeContainer(containerId); } catch { /* ignore */ }
      try { await api.deleteArchivedWorker(containerId); } catch { /* ignore */ }
    });

    test('cancelling the delete confirmation keeps the archived worker', async ({ page, request }) => {
      await goToDashboard(page);
      await expandArchived(page);
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByRole('dialog', { name: `Delete ${displayName} permanently?` })).toBeVisible();
      await confirmDialog(page, 'Cancel');

      await expect(card).toBeVisible();
      const { body } = await new ApiClient(request).listArchived();
      expect((body as { id: string }[]).some((w) => w.id === containerId)).toBe(true);
    });

    test('confirming Delete removes the archived worker', async ({ page, request }) => {
      await goToDashboard(page);
      await expandArchived(page);
      const card = archivedCard(page, displayName);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole('button', { name: 'Delete', exact: true }).click();
      await confirmDialog(page, 'Delete');

      await expect(card).toHaveCount(0, { timeout: 15_000 });
      const api = new ApiClient(request);
      await expect.poll(async () => {
        const { body } = await api.listArchived();
        return (body as { id: string }[]).some((w) => w.id === containerId);
      }).toBe(false);
    });
  });

  test.describe('Several archived workers', () => {
    test('every archived worker gets its own card', async ({ page, request }) => {
      const ts = Date.now();
      const api = new ApiClient(request);
      const [w1, w2] = await Promise.all([
        createWorker(request, { displayName: `CntAction1-${ts}` }),
        createWorker(request, { displayName: `CntAction2-${ts}` }),
      ]);
      await api.archiveContainer(w1.id);
      await api.archiveContainer(w2.id);
      try {
        await goToDashboard(page);
        await expandArchived(page);
        await expect(archivedCard(page, `CntAction1-${ts}`)).toBeVisible({ timeout: 15_000 });
        await expect(archivedCard(page, `CntAction2-${ts}`)).toBeVisible();
        expect(Number((await archivedToggle(page).locator('.tabular-nums').textContent())?.trim())).toBeGreaterThanOrEqual(2);
      } finally {
        try { await api.deleteArchivedWorker(w1.id); } catch { /* ignore */ }
        try { await api.deleteArchivedWorker(w2.id); } catch { /* ignore */ }
      }
    });
  });
});
