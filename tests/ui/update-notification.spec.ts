import { test, expect, type Page } from '@playwright/test';
import { goToDashboard, openSidebarTab, sidebarTab } from '../helpers/ui-helpers';

const digest = (c: string) => `sha256:${c.repeat(64)}`;

interface StubImage { name: string; localDigest: string; remoteDigest: string; updateAvailable: boolean; lastChecked: string; error?: string }

function image(name: string, overrides: Partial<StubImage> = {}): StubImage {
  return { name, localDigest: digest('a'), remoteDigest: digest('a'), updateAvailable: false, lastChecked: new Date().toISOString(), ...overrides };
}

/** Production status: orchestrator current, worker with an update, traefik failing its check. */
function mixedStatus() {
  return {
    orchestrator: image('agentor-orchestrator:latest', { localDigest: digest('1'), remoteDigest: digest('1') }),
    worker: image('agentor-worker:latest', { localDigest: digest('2'), remoteDigest: digest('3'), updateAvailable: true }),
    traefik: image('traefik:v3', { error: 'registry unreachable' }),
    isProductionMode: true,
  };
}

async function stubUpdates(page: Page, status: unknown) {
  await page.route((url) => url.pathname === '/api/updates', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) })
      : route.continue());
}

async function stubPrune(page: Page, delayMs = 0) {
  // Never prune for real: the stack's worker image must survive.
  await page.route('**/api/updates/prune', async (route) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ imagesDeleted: 0, spaceReclaimed: 0 }) });
  });
}

async function openSystem(page: Page) {
  await goToDashboard(page);
  await openSidebarTab(page, 'system');
  await expect(page.locator('aside').getByRole('heading', { name: 'Images' })).toBeVisible({ timeout: 10_000 });
}

test.describe('Update Notification / Images Section', () => {
  test('System tab exists in sidebar', async ({ page }) => {
    await goToDashboard(page);
    await expect(sidebarTab(page, 'system')).toBeVisible();
  });

  test('every tracked image renders a row', async ({ page }) => {
    await openSystem(page);
    const aside = page.locator('aside');
    for (const name of ['orchestrator', 'worker', 'traefik']) {
      await expect(aside.getByText(name, { exact: true })).toBeVisible({ timeout: 10_000 });
    }
  });

  test('locally available images show a 12-character digest', async ({ page }) => {
    await openSystem(page);
    const traefikDigest = page.locator('aside dt:has-text("traefik") + dd span.font-mono');
    await expect(traefikDigest).toBeVisible({ timeout: 10_000 });
    // Either "abcdef012345" or "abcdef012345 → 0123456789ab" (update available).
    expect((await traefikDigest.textContent())!.trim()).toMatch(/^[0-9a-f]{12}(\s*→\s*[0-9a-f]{12})?$/);
  });

  test('"Prune dangling images" reports the result', async ({ page }) => {
    await stubPrune(page);
    await openSystem(page);
    const aside = page.locator('aside');
    await aside.getByRole('button', { name: 'Prune dangling images' }).click();
    await expect(aside.getByRole('status').filter({ hasText: '0 removed' })).toBeVisible({ timeout: 10_000 });
    await expect(aside.getByRole('button', { name: 'Prune dangling images' })).toBeEnabled();
  });

  test('"Prune dangling images" is disabled while pruning', async ({ page }) => {
    await stubPrune(page, 1500);
    await openSystem(page);
    const prune = page.locator('aside').getByRole('button', { name: 'Prune dangling images' });
    await prune.click();
    await expect(prune).toBeDisabled({ timeout: 3_000 });
    await expect(prune).toBeEnabled({ timeout: 15_000 });
  });

  test('the reconnecting overlay is not shown under normal operation', async ({ page }) => {
    await openSystem(page);
    await expect(page.locator('aside').getByText('traefik', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('aside').getByText('Reconnecting...')).toHaveCount(0);
  });

  test('the System tab stays active across reloads', async ({ page }) => {
    await openSystem(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(sidebarTab(page, 'system')).toHaveAttribute('aria-current', 'true', { timeout: 15_000 });
    await expect(page.locator('aside').getByText('traefik', { exact: true })).toBeVisible({ timeout: 10_000 });
  });

  test.describe('Stubbed update status', () => {
    test('an up-to-date image shows its digest and an up-to-date check', async ({ page }) => {
      await stubUpdates(page, mixedStatus());
      await openSystem(page);
      const row = page.locator('aside dt:has-text("orchestrator") + dd');
      await expect(row.locator('span.font-mono')).toHaveText('111111111111');
      await expect(row.locator('[aria-label="Up to date"]')).toBeVisible();
    });

    test('an image with an update shows old → new digests and its own Update button', async ({ page }) => {
      await stubUpdates(page, mixedStatus());
      await openSystem(page);
      const aside = page.locator('aside');
      const row = aside.locator('dt:has-text("worker") + dd');
      await expect(row.locator('span.font-mono')).toHaveText('222222222222 → 333333333333');
      await expect(row.getByRole('button', { name: 'Update worker' })).toBeVisible();
      // Only images with an update get one.
      await expect(aside.getByRole('button', { name: /^Update (orchestrator|traefik)$/ })).toHaveCount(0);
      await expect(aside.getByRole('button', { name: 'Update all', exact: true })).toBeVisible();
      await expect(aside.getByRole('button', { name: 'Update All', exact: true })).toHaveCount(0);
    });

    test('a failed image check shows an error badge with the reason', async ({ page }) => {
      await stubUpdates(page, mixedStatus());
      await openSystem(page);
      const badge = page.locator('aside dt:has-text("traefik") + dd').getByText('error', { exact: true });
      await expect(badge).toBeVisible();
      await expect(badge).toHaveAttribute('title', 'registry unreachable');
    });

    test('Update <image> pulls only that image and shows apply errors', async ({ page }) => {
      await stubUpdates(page, mixedStatus());
      let body: unknown = null;
      await page.route('**/api/updates/apply', async (route) => {
        body = route.request().postDataJSON();
        await new Promise((r) => setTimeout(r, 1000));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ orchestratorPulled: false, workerPulled: false, traefikPulled: false, orchestratorRestarting: false, errors: ['pull access denied'] }),
        });
      });

      await openSystem(page);
      const aside = page.locator('aside');
      const update = aside.getByRole('button', { name: 'Update worker' });
      await update.click();
      await expect(update).toBeDisabled({ timeout: 3_000 });
      await expect.poll(() => body).toEqual({ images: ['worker'] });
      await expect(aside.getByRole('alert').filter({ hasText: 'pull access denied' })).toBeVisible({ timeout: 10_000 });
    });

    test('"Check for updates" runs a check and is disabled meanwhile', async ({ page }) => {
      await stubUpdates(page, mixedStatus());
      let checks = 0;
      await page.route('**/api/updates/check', async (route) => {
        checks++;
        await new Promise((r) => setTimeout(r, 1000));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mixedStatus()) });
      });

      await openSystem(page);
      const aside = page.locator('aside');
      await expect(aside.getByRole('button', { name: 'Re-check' })).toHaveCount(0);
      const check = aside.getByRole('button', { name: 'Check for updates' });
      await check.click();
      await expect(check).toBeDisabled({ timeout: 3_000 });
      await expect.poll(() => checks).toBe(1);
      await expect(check).toBeEnabled({ timeout: 10_000 });
    });

    test('without updates there is no Update all and no per-image Update button', async ({ page }) => {
      await stubUpdates(page, {
        orchestrator: image('agentor-orchestrator:latest'),
        worker: image('agentor-worker:latest'),
        traefik: image('traefik:v3'),
        isProductionMode: true,
      });
      await openSystem(page);
      const aside = page.locator('aside');
      await expect(aside.locator('[aria-label="Up to date"]')).toHaveCount(3);
      await expect(aside.getByRole('button', { name: /^Update/ })).toHaveCount(0);
      await expect(aside.getByRole('button', { name: 'Check for updates' })).toBeVisible();
    });

    test('outside production mode only digests and Prune are shown', async ({ page }) => {
      await stubUpdates(page, {
        orchestrator: image('agentor-orchestrator:latest'),
        worker: image('agentor-worker:latest', { updateAvailable: true, remoteDigest: digest('b') }),
        traefik: null,
        isProductionMode: false,
      });
      await openSystem(page);
      const aside = page.locator('aside');
      await expect(aside.getByText('worker', { exact: true })).toBeVisible();
      // A null image (e.g. Traefik in external mode) has no row.
      await expect(aside.getByText('traefik', { exact: true })).toHaveCount(0);
      await expect(aside.getByRole('button', { name: 'Check for updates' })).toHaveCount(0);
      await expect(aside.getByRole('button', { name: /^Update/ })).toHaveCount(0);
      await expect(aside.locator('[aria-label="Up to date"]')).toHaveCount(0);
      await expect(aside.getByRole('button', { name: 'Prune dangling images' })).toBeVisible();
    });
  });
});
