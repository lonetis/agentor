import { test, expect, type Page } from '@playwright/test';

// The launch screen (app/spa-loading-template.html) reloads the page when one of
// the app's own build assets fails to load before the app has mounted — e.g. a
// load interrupted by a network change (net::ERR_NETWORK_CHANGED) — instead of
// staying up forever. At most 3 reloads a minute.

const BUILD_SCRIPT = /\/_nuxt\/[^?#]+\.js(\?.*)?$/;

/** Counts top-level document loads of the dashboard. */
function countDocumentLoads(page: Page): () => number {
  let loads = 0;
  page.on('request', (req) => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) loads++;
  });
  return () => loads;
}

test.describe('Launch screen', () => {
  test('a failed app script reloads the page, which then loads the dashboard', async ({ page }) => {
    let aborted = 0;
    await page.route(BUILD_SCRIPT, (route) => {
      if (aborted === 0) {
        aborted++;
        return route.abort('internetdisconnected');
      }
      return route.continue();
    });
    const loads = countDocumentLoads(page);

    await page.goto('/');
    await expect(page.locator('h1:has-text("Agentor")')).toBeVisible({ timeout: 20_000 });
    expect(aborted).toBe(1);
    expect(loads()).toBe(2);
    const reloads = await page.evaluate(() => JSON.parse(sessionStorage.getItem('agentor-boot-reloads') || '[]'));
    expect(reloads).toHaveLength(1);
  });

  test('a persistent failure stops after 3 reloads and leaves the launch screen up', async ({ page }) => {
    await page.route(BUILD_SCRIPT, (route) => route.abort('internetdisconnected'));
    const loads = countDocumentLoads(page);

    await page.goto('/');
    // Initial load + 3 reloads (each ~0.5s after the failure).
    await expect.poll(loads, { timeout: 15_000 }).toBe(4);
    // No fourth reload follows.
    await page.waitForTimeout(2_000);
    expect(loads()).toBe(4);
    await expect(page.locator('#__nuxt-loader')).toBeAttached();
    await expect(page.locator('h1:has-text("Agentor")')).toHaveCount(0);
  });
});
