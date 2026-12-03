import { test, expect, type Page } from '@playwright/test';
import { goToDashboard, openSidebarTab, sidebarTab } from '../helpers/ui-helpers';
import { ApiClient } from '../helpers/api-client';

/** A canned usage status covering every rendering branch of the panel. */
function stubStatus() {
  const now = Date.now();
  return {
    agents: [
      {
        agentId: 'claude',
        displayName: 'Claude',
        authType: 'oauth',
        planType: 'max',
        usageAvailable: true,
        lastFetchTime: new Date(now - 5 * 60_000).toISOString(),
        windows: [
          { label: 'Session', utilization: 20, resetsAt: new Date(now + 90 * 60_000).toISOString() },
          { label: 'Weekly', utilization: 60, resetsAt: new Date(now + 3 * 86_400_000).toISOString() },
          { label: 'Sonnet', utilization: 90, resetsAt: null },
        ],
      },
      {
        agentId: 'codex',
        displayName: 'Codex',
        authType: 'api-key',
        usageAvailable: false,
        lastFetchTime: new Date(now).toISOString(),
        windows: [],
      },
      {
        agentId: 'antigravity',
        displayName: 'Antigravity',
        authType: 'none',
        usageAvailable: false,
        windows: [],
        error: 'token expired',
      },
    ],
  };
}

async function stubUsage(page: Page, status: unknown = stubStatus()) {
  await page.route((url) => url.pathname === '/api/usage', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) }));
}

async function openUsage(page: Page) {
  await goToDashboard(page);
  await openSidebarTab(page, 'usage');
  await expect(page.locator('aside').getByRole('heading', { name: 'Agent usage' })).toBeVisible({ timeout: 10_000 });
}

test.describe('Usage Panel', () => {
  test('Usage tab exists in sidebar', async ({ page }) => {
    await goToDashboard(page);
    await expect(sidebarTab(page, 'usage')).toBeVisible();
  });

  test.describe('Live data', () => {
    test.beforeEach(async ({ request }) => {
      // Poll the admin's agents once so the panel has rows (a fresh stack has none yet).
      const { status } = await new ApiClient(request).refreshUsage();
      expect(status).toBe(200);
    });

    test('shows one row per agent with an auth badge', async ({ page }) => {
      await openUsage(page);
      const aside = page.locator('aside');
      for (const name of ['Claude', 'Codex', 'Antigravity']) {
        await expect(aside.getByText(name, { exact: true })).toHaveCount(1);
        await expect(aside.getByText(name, { exact: true })).toBeVisible({ timeout: 10_000 });
      }
      await expect(aside.getByText(/^(OAuth|API key|not configured)$/)).toHaveCount(3);
    });

    test('switching away and back to Usage keeps the content', async ({ page }) => {
      await openUsage(page);
      const aside = page.locator('aside');
      await expect(aside.getByText('Claude', { exact: true })).toBeVisible({ timeout: 10_000 });
      await openSidebarTab(page, 'workers');
      await expect(aside.getByText('Claude', { exact: true })).toBeHidden();
      await openSidebarTab(page, 'usage');
      await expect(aside.getByText('Claude', { exact: true })).toBeVisible({ timeout: 10_000 });
    });

    test('the Refresh usage button refreshes and is disabled meanwhile', async ({ page }) => {
      await openUsage(page);
      const aside = page.locator('aside');
      const refresh = aside.getByRole('button', { name: 'Refresh usage' });
      await expect(refresh).toBeEnabled();

      await page.route('**/api/usage/refresh', async (route) => {
        await new Promise((r) => setTimeout(r, 1500));
        await route.continue();
      });
      const refreshed = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/usage/refresh');
      await refresh.click();
      await expect(refresh).toBeDisabled({ timeout: 3_000 });
      expect((await refreshed).status()).toBe(200);
      await expect(refresh).toBeEnabled({ timeout: 15_000 });
      await expect(aside.getByText('Claude', { exact: true })).toBeVisible();
    });
  });

  test('the Refresh usage button has a tooltip', async ({ page }) => {
    await stubUsage(page);
    await openUsage(page);
    const box = (await page.locator('aside').getByRole('button', { name: 'Refresh usage' }).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('[role="tooltip"]').first()).toHaveText('Refresh usage', { timeout: 5_000 });
  });

  test('usage windows render as labelled progress bars coloured by utilization', async ({ page }) => {
    await stubUsage(page);
    await openUsage(page);
    const aside = page.locator('aside');

    const session = aside.getByRole('progressbar', { name: 'Claude Session usage' });
    const weekly = aside.getByRole('progressbar', { name: 'Claude Weekly usage' });
    const sonnet = aside.getByRole('progressbar', { name: 'Claude Sonnet usage' });
    await expect(session).toHaveAttribute('aria-valuenow', '20');
    await expect(weekly).toHaveAttribute('aria-valuenow', '60');
    await expect(sonnet).toHaveAttribute('aria-valuenow', '90');
    await expect(session).toHaveAttribute('aria-valuemax', '100');
    // green < 50, amber 50–79, red ≥ 80
    await expect(session.locator('> div')).toHaveClass(/bg-success/);
    await expect(weekly.locator('> div')).toHaveClass(/bg-warning/);
    await expect(sonnet.locator('> div')).toHaveClass(/bg-error/);
    await expect(session.locator('> div')).toHaveAttribute('style', /width: 20%/);

    for (const pct of ['20%', '60%', '90%']) {
      await expect(aside.getByText(pct, { exact: true })).toBeVisible();
    }
    for (const label of ['Session', 'Weekly', 'Sonnet']) {
      await expect(aside.getByText(label, { exact: true })).toBeVisible();
    }
  });

  test('reset times are relative with the absolute time in the tooltip', async ({ page }) => {
    await stubUsage(page);
    await openUsage(page);
    const resets = page.locator('aside span[title^="Resets "]');
    await expect(resets).toHaveCount(2);
    await expect(resets.first()).toHaveText(/^1h \d+m$/);
    await expect(resets.nth(1)).toHaveText(/^\d+d \d+h$/);
  });

  test('agent headers show the plan, auth badge and fetch time', async ({ page }) => {
    await stubUsage(page);
    await openUsage(page);
    const aside = page.locator('aside');
    await expect(aside.getByText('max', { exact: true })).toBeVisible();
    await expect(aside.getByText('OAuth', { exact: true })).toBeVisible();
    await expect(aside.getByText('API key', { exact: true })).toBeVisible();
    await expect(aside.getByText('not configured', { exact: true })).toBeVisible();
    await expect(aside.getByText(/^5m ago$/)).toBeVisible();
    await expect(aside.getByText('just now', { exact: true })).toBeVisible();
  });

  test('agents without usage windows show a fallback and errors show in red', async ({ page }) => {
    await stubUsage(page);
    await openUsage(page);
    const aside = page.locator('aside');
    await expect(aside.getByText('No usage data for API key auth', { exact: true })).toBeVisible();
    await expect(aside.getByText('Not configured', { exact: true })).toBeVisible();
    const error = aside.getByText('token expired', { exact: true });
    await expect(error).toBeVisible();
    await expect(error).toHaveClass(/text-error/);
  });

  test('before the first poll an empty state offers Refresh now', async ({ page }) => {
    await stubUsage(page, { agents: [] });
    let refreshCalls = 0;
    await page.route('**/api/usage/refresh', (route) => {
      refreshCalls++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stubStatus()) });
    });

    await openUsage(page);
    const empty = page.getByTestId('usage-empty');
    await expect(empty).toBeVisible({ timeout: 10_000 });
    await expect(empty).toContainText('No usage data yet');
    await empty.getByRole('button', { name: 'Refresh now' }).click();

    await expect.poll(() => refreshCalls).toBe(1);
    await expect(empty).toHaveCount(0);
    await expect(page.locator('aside').getByText('Claude', { exact: true })).toBeVisible();
  });

  test('a loading skeleton shows until the usage arrives', async ({ page }) => {
    await page.route((url) => url.pathname === '/api/usage', async (route) => {
      await new Promise((r) => setTimeout(r, 2000));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stubStatus()) });
    });
    await openUsage(page);
    const aside = page.locator('aside');
    await expect(aside.locator('[aria-busy="true"]').filter({ hasText: 'Loading...' })).toHaveCount(1);
    await expect(aside.getByText('Claude', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(aside.locator('[aria-busy="true"]').filter({ hasText: 'Loading...' })).toHaveCount(0);
  });

  test('a failed usage load shows an error with Retry instead of loading forever', async ({ page }) => {
    let failing = true;
    await page.route((url) => url.pathname === '/api/usage', (route) =>
      failing
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ statusMessage: 'usage store unavailable' }) })
        : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stubStatus()) }),
    );

    await openUsage(page);
    const aside = page.locator('aside');
    const alert = aside.getByRole('alert').filter({ hasText: "Couldn't load usage" });
    await expect(alert).toBeVisible({ timeout: 10_000 });
    await expect(alert.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(aside.locator('[aria-busy="true"]')).toHaveCount(0);

    // Retry loads the usage once the API answers again.
    failing = false;
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect(aside.getByText('Claude', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(alert).toHaveCount(0);
  });

  test('usage API response matches expected schema', async ({ page }) => {
    await goToDashboard(page);
    const response = await page.evaluate(async () => {
      const res = await fetch('/api/usage');
      return res.json();
    });

    expect(response).toHaveProperty('agents');
    expect(Array.isArray(response.agents)).toBe(true);
    for (const agent of response.agents) {
      expect(agent).toHaveProperty('agentId');
      expect(agent).toHaveProperty('displayName');
      expect(['oauth', 'api-key', 'none']).toContain(agent.authType);
      expect(typeof agent.usageAvailable).toBe('boolean');
      expect(Array.isArray(agent.windows)).toBe(true);
      for (const w of agent.windows) {
        expect(typeof w.label).toBe('string');
        expect(typeof w.utilization).toBe('number');
        expect(w.utilization).toBeGreaterThanOrEqual(0);
        expect(w.utilization).toBeLessThanOrEqual(100);
        expect(w).toHaveProperty('resetsAt');
      }
    }
  });

  test('usage refresh API endpoint returns valid response', async ({ page }) => {
    await goToDashboard(page);
    const response = await page.evaluate(async () => {
      const res = await fetch('/api/usage/refresh', { method: 'POST' });
      return { status: res.status, body: await res.json() };
    });
    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.agents)).toBe(true);
  });
});
