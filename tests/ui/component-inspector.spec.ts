import { test, expect } from '@playwright/test';

/**
 * Nuxt DevTools 4 Component Inspector over an open modal: selecting a
 * component and closing the inspector panel must not dismiss the modal (see
 * `app/plugins/devtools-overlays.client.ts`).
 *
 * DevTools only exist on the dev server, so this test skips against production
 * builds — including the dockerized test stack. The inspector is switched on
 * through the DevTools host client (`window.__NUXT_DEVTOOLS_HOST__.inspector`)
 * instead of the DevTools 4 dock button, whose markup lives in the devframes
 * shadow DOM and is not a stable target.
 */
test('component inspection keeps the account modal and its draft open', async ({ page }) => {
  await page.goto('/');
  const accountButton = page.getByRole('button', { name: 'Account settings', exact: true });
  await expect(accountButton).toBeVisible();
  test.skip(
    await page.locator('script[src*="/@vite/client"]').count() === 0,
    'Nuxt DevTools only run on the dev server (production build)',
  );

  const hasInspector = await page
    .waitForFunction(() => !!(window as any).__NUXT_DEVTOOLS_HOST__?.inspector, null, { timeout: 15_000 })
    .then(() => true, () => false);
  test.skip(!hasInspector, 'Nuxt DevTools host client did not load (DevTools disabled?)');

  await accountButton.click();
  const dialog = page.getByRole('dialog', { name: 'Account settings' });
  await expect(dialog).toBeVisible();
  const name = dialog.getByLabel('Name', { exact: true });
  await name.fill('Unsaved inspector draft');

  await page.evaluate(() => (window as any).__NUXT_DEVTOOLS_HOST__.inspector.enable());
  await expect.poll(() => page.evaluate(() => (window as any).__NUXT_DEVTOOLS_HOST__.inspector.isEnabled.value === true))
    .toBe(true);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue('Unsaved inspector draft');

  // Selecting a component opens the inspector panel (a host element outside the app).
  await name.hover();
  await name.click();
  const inspectorPanel = page.locator('nuxt-devtools-inspect-panel');
  const close = inspectorPanel.getByTitle('Close', { exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue('Unsaved inspector draft');

  // Ordinary dismissal still works after using the inspector.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await accountButton.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await accountButton.click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(dialog).toBeHidden();
});
