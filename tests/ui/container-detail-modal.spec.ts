import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker, uniquePort } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

// Worker Settings modal (ContainerDetailModal): one tab per part of the worker
// configuration (General, Scripts, Repos & mounts, SSH keys) plus a read-only
// Info tab. Behaviour of saving / tiers is covered in worker-settings-modal
// and worker-config.

function workerCard(page: Page, displayName: string): Locator {
  return page.getByRole('article', { name: displayName });
}

async function openSettings(page: Page, displayName: string, via: 'name' | 'button' = 'name'): Promise<Locator> {
  await goToDashboard(page);
  const card = workerCard(page, displayName);
  await expect(card).toBeVisible({ timeout: 30_000 });
  if (via === 'name') await card.getByRole('heading').getByRole('button').click();
  else await card.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

const TABS = ['General', 'Scripts', 'Repos & mounts', 'SSH keys', 'Info'];

test.describe.serial('Worker Settings modal', () => {
  let workerId: string;
  let dockerContainerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Detail-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    workerId = container.id;
    dockerContainerId = container.containerId;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
  });

  test('opens from the worker name and from the Settings button', async ({ page }) => {
    let dialog = await openSettings(page, displayName, 'name');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    dialog = await openSettings(page, displayName, 'button');
    await expect(dialog).toBeVisible();
  });

  test('the dialog is named by its heading and shows the status', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    const heading = dialog.getByRole('heading', { level: 2 });
    await expect(heading).toContainText(displayName);
    await expect(heading).toContainText('— Settings');
    const labelledBy = await dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    await expect(heading).toHaveAttribute('id', labelledBy!);
    await expect(dialog.getByText('running', { exact: true }).first()).toBeVisible();
    await expect(dialog.getByTestId('pending-rebuild-banner')).toHaveCount(0);
  });

  test('has General, Scripts, Repos & mounts, SSH keys and Info tabs, General first', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    const tabs = dialog.getByRole('tab');
    await expect(tabs).toHaveText(TABS);
    await expect(dialog.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');

    for (const name of TABS) {
      await dialog.getByRole('tab', { name, exact: true }).click();
      await expect(dialog.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
    }
    // Inactive panels stay mounted but hidden: only one panel is exposed.
    await expect(dialog.getByRole('tabpanel')).toHaveCount(1);
  });

  test('General shows the current name and environment; Save starts disabled', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await expect(dialog.getByRole('textbox', { name: 'Display name' })).toHaveValue(displayName);
    await expect(dialog.getByRole('combobox', { name: 'Environment' })).toHaveText(/default/);
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toHaveCount(0);
  });

  test('each tab holds its part of the configuration', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    const panel = dialog.getByRole('tabpanel');

    await dialog.getByRole('tab', { name: 'Scripts' }).click();
    await expect(panel.getByRole('textbox', { name: 'Setup script', exact: true })).toBeVisible();
    await expect(panel.getByRole('textbox', { name: 'Init script', exact: true })).toBeVisible();

    await dialog.getByRole('tab', { name: 'Repos & mounts' }).click();
    await expect(panel.getByRole('button', { name: 'Add repository' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Add mount' })).toBeVisible();

    await dialog.getByRole('tab', { name: 'SSH keys' }).click();
    await expect(panel.getByTestId('ssh-key-picker')).toBeVisible();
  });

  test('environment-specific settings are not part of the worker settings', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    for (const name of TABS) {
      await dialog.getByRole('tab', { name, exact: true }).click();
      const panel = dialog.getByRole('tabpanel');
      for (const text of ['CPU', 'Memory', 'Network Access', 'Platform Access', 'Expose APIs']) {
        await expect(panel.getByText(text, { exact: true })).toHaveCount(0);
      }
    }
  });

  test('Info lists the worker identity', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await dialog.getByRole('tab', { name: 'Info' }).click();
    const info = dialog.getByTestId('worker-info');
    await expect(info).toBeVisible();
    const terms = info.locator('section').first().locator('dt');
    await expect(terms).toHaveText(['Worker ID', 'Container ID', 'Image', 'Image ID', 'Environment', 'Created']);

    expect(workerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const idValue = info.locator('dd').filter({ hasText: workerId });
    await expect(idValue).toHaveAttribute('title', workerId);
    const containerValue = info.locator('dd').filter({ hasText: dockerContainerId.slice(0, 12) });
    await expect(containerValue).toHaveAttribute('title', dockerContainerId);
    await expect(info.locator('dd').nth(4)).toHaveText('default');
    const created = (await info.locator('section').first().locator('dd').last().textContent())!.trim();
    expect(created).not.toBe('—');
    expect(created).toMatch(/\d/);
  });

  test('Info labels a localhost port mapping "internal" like the Mappings tab', async ({ page, request }) => {
    const api = new ApiClient(request);
    const port = uniquePort();
    const { status } = await api.createPortMapping({ externalPort: port, type: 'localhost', workerId, internalPort: 3000 });
    expect(status).toBe(201);
    try {
      const dialog = await openSettings(page, displayName);
      await dialog.getByRole('tab', { name: 'Info' }).click();
      const info = dialog.getByTestId('worker-info');
      await expect(info.getByText(`:${port}`, { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(info.getByText('internal', { exact: true })).toBeVisible();
      await expect(info.getByText('No domain mappings.')).toBeVisible();
    } finally {
      await api.deletePortMapping(port);
    }
  });

  test('closes with Escape, the overlay and Close when nothing changed, and reopens on General', async ({ page }) => {
    let dialog = await openSettings(page, displayName);
    await dialog.getByRole('tab', { name: 'Info' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const card = workerCard(page, displayName);
    await card.getByRole('button', { name: 'Settings', exact: true }).click();
    dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
    await page.mouse.click(8, 8);
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    await card.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    // Nothing was dirty, so no discard question was asked.
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
  });
});

test.describe.serial('Worker Settings modal — custom environment', () => {
  let workerId: string;
  let displayName: string;
  let envId: string;
  const envName = `DetailEnv-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.createEnvironment({ name: envName, dockerEnabled: false });
    expect(status).toBe(201);
    envId = body.id;
    displayName = `EnvDetail-${Date.now()}`;
    const container = await createWorker(request, { displayName, environmentId: envId });
    workerId = container.id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    if (envId) await new ApiClient(request).deleteEnvironment(envId).catch(() => {});
  });

  test('the Environment select and Info show the assigned environment', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await expect(dialog.getByRole('combobox', { name: 'Environment' })).toHaveText(new RegExp(envName));
    await dialog.getByRole('tab', { name: 'Info' }).click();
    await expect(dialog.getByTestId('worker-info').locator('dd').nth(4)).toHaveText(envName);
  });
});
