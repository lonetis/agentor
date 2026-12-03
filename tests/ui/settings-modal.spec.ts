import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';

// System Settings (admin): a read-only view of GET /api/settings with
// collapsible sections, Expand all / Collapse all and a filter.

async function openSystemTab(page: Page): Promise<void> {
  await goToDashboard(page);
  await page.locator('aside [data-tab-id="system"]').click();
  await expect(page.locator('aside [data-tab-id="system"]')).toHaveAttribute('aria-current', 'true');
}

async function openSettingsModal(page: Page): Promise<Locator> {
  await openSystemTab(page);
  await page.getByRole('button', { name: 'System Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'System Settings' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText('Docker Network', { exact: true })).toBeVisible({ timeout: 10_000 });
  return dialog;
}

function sectionHeader(dialog: Locator, label: string): Locator {
  return dialog.getByRole('button', { name: new RegExp(`^${label.replace(/[()]/g, '\\$&')} \\d+ items?$`) });
}

test.describe('System Settings modal', () => {
  test('the System tab offers System Settings, which opens the modal', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    await expect(dialog.getByRole('heading', { name: 'System Settings' })).toBeVisible();
    await expect(dialog.getByText('Read-only view of all system configuration', { exact: false })).toBeVisible();
  });

  test('lists every configuration section, and no Init Scripts section', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    for (const id of ['docker', 'worker-defaults', 'git-providers', 'network', 'logging', 'authentication', 'rex-gateway', 'app-types']) {
      await expect(dialog.locator(`[data-settings-section="${id}"]`)).toBeVisible();
    }
    for (const label of ['Docker & Infrastructure', 'Worker Defaults', 'Git Providers', 'Network', 'Logging', 'Authentication', 'Rex Gateway', 'App Types']) {
      await expect(sectionHeader(dialog, label)).toBeVisible();
    }
    await expect(dialog.locator('[data-settings-section="init-scripts"]')).toHaveCount(0);
    await expect(dialog.getByText('Init Scripts', { exact: true })).toHaveCount(0);
  });

  test('items show their label, env var key and value', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    const docker = dialog.locator('[data-settings-section="docker"]');
    await expect(docker.getByText('Docker Network', { exact: true })).toBeVisible();
    await expect(docker.getByText('DOCKER_NETWORK', { exact: true })).toBeVisible();
    // The value is shown next to its key (the configured Docker network).
    await expect(docker.locator('dl > div').filter({ hasText: 'DOCKER_NETWORK' }).locator('dd')).toHaveText(/^\S+$/);
    const rex = dialog.locator('[data-settings-section="rex-gateway"]');
    await expect(rex.getByText('REX_GATEWAY', { exact: true })).toBeVisible();
  });

  test('a section header toggles its items', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    const header = sectionHeader(dialog, 'Docker & Infrastructure');
    await expect(header).toHaveAttribute('aria-expanded', 'true');

    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeHidden();

    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeVisible();
  });

  test('Collapse all and Expand all toggle every section', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    await dialog.getByRole('button', { name: 'Collapse all' }).click();
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeHidden();
    await expect(dialog.getByText('LOG_LEVEL', { exact: true })).toBeHidden();
    await expect(dialog.locator('[aria-expanded="true"]')).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Expand all' }).click();
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeVisible();
    await expect(dialog.getByText('LOG_LEVEL', { exact: true })).toBeVisible();
    await expect(dialog.locator('[aria-expanded="false"]')).toHaveCount(0);
  });

  test('the filter narrows the settings and says when nothing matches', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    const filter = dialog.getByRole('textbox', { name: 'Filter settings' });
    await filter.fill('LOG_MAX_FILES');
    await expect(dialog.getByText('LOG_MAX_FILES', { exact: true })).toBeVisible();
    await expect(dialog.locator('[data-settings-section]')).toHaveCount(1);
    await expect(dialog.locator('[data-settings-section="logging"]')).toBeVisible();
    await expect(dialog.getByText('Docker Network', { exact: true })).toHaveCount(0);

    await filter.fill('no-such-setting-xyz');
    await expect(dialog.getByText('No settings match "no-such-setting-xyz".')).toBeVisible();

    await filter.fill('');
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeVisible();
  });

  test('Close closes the modal', async ({ page }) => {
    const dialog = await openSettingsModal(page);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  test('settings are fetched when the modal opens, not at page load', async ({ page }) => {
    const settingsRequests: string[] = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/settings') settingsRequests.push(req.method());
    });

    await openSystemTab(page);
    await expect(page.getByRole('button', { name: 'System Settings', exact: true })).toBeVisible();
    // The modal is mounted with the dashboard — it must not fetch until opened.
    expect(settingsRequests).toEqual([]);

    await page.getByRole('button', { name: 'System Settings', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'System Settings' });
    await expect(dialog.getByText('Docker Network', { exact: true })).toBeVisible({ timeout: 10_000 });
    expect(settingsRequests).toEqual(['GET']);
  });
});
