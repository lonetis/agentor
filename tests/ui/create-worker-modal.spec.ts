import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

// The New Worker modal: a "Create" tab (the shared worker configuration form —
// display name, environment, repositories, setup / init script, SSH keys,
// volume mounts) and an "Import from bundle" tab (import-worker-modal.spec).
// The modal creates the worker itself and keeps the form open on errors.

async function openNewWorker(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New Worker', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New Worker' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test.describe('New Worker modal', () => {
  test.beforeEach(async ({ page }) => {
    await goToDashboard(page);
  });

  test('opens from the sidebar on the Create tab', async ({ page }) => {
    const dialog = await openNewWorker(page);
    await expect(dialog.getByRole('heading', { name: 'New Worker' })).toBeVisible();
    await expect(dialog.getByRole('tab', { name: 'Create' })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByRole('tab', { name: 'Import from bundle' })).toHaveAttribute('aria-selected', 'false');
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  });

  test('shows every section of the worker configuration', async ({ page }) => {
    const dialog = await openNewWorker(page);
    await expect(dialog.getByRole('textbox', { name: 'Display name', exact: true })).toBeVisible();
    await expect(dialog.getByRole('combobox', { name: 'Environment' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Manage', exact: true })).toBeVisible();
    for (const heading of ['Repositories', 'SSH keys', 'Volume mounts']) {
      await expect(dialog.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }
    await expect(dialog.getByRole('textbox', { name: 'Setup script', exact: true })).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Init script', exact: true })).toBeVisible();
    await expect(dialog.getByTestId('ssh-key-picker')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Add repository' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Add mount' })).toBeVisible();
    // The old init-script preset selector is gone.
    await expect(dialog.getByRole('combobox', { name: 'Init Script' })).toHaveCount(0);
  });

  test('the display name is free-form and suggests a generated name as placeholder', async ({ page }) => {
    const dialog = await openNewWorker(page);
    const name = dialog.getByRole('textbox', { name: 'Display name', exact: true });
    // The suggestion replaces the static placeholder once /generate-name answered.
    await expect(name).not.toHaveAttribute('placeholder', 'Worker name', { timeout: 10_000 });
    await expect(name).toHaveAttribute('placeholder', /^([a-z]+-[a-z]+|worker-[a-z0-9]{6})$/);
    await name.fill('My Worker Name');
    await expect(name).toHaveValue('My Worker Name');
  });

  test('a display name over 100 characters disables Create', async ({ page }) => {
    const dialog = await openNewWorker(page);
    await dialog.getByRole('textbox', { name: 'Display name', exact: true }).fill('x'.repeat(101));
    await expect(dialog.getByText('Use at most 100 characters.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  });

  test('the environment select offers the default and newly created environments', async ({ page, request }) => {
    const api = new ApiClient(request);
    const envName = `NWEnv-${Date.now()}`;
    const { status, body: env } = await api.createEnvironment({ name: envName, dockerEnabled: false });
    expect(status).toBe(201);
    try {
      const dialog = await openNewWorker(page);
      const select = dialog.getByRole('combobox', { name: 'Environment' });
      // The built-in environment is preselected and labelled just "default".
      await expect(select).toHaveText(/default/);
      await select.click();
      await expect(page.getByRole('option', { name: 'default', exact: true })).toBeVisible();
      await page.getByRole('option', { name: envName, exact: true }).click();
      await expect(select).toHaveText(new RegExp(escapeRegex(envName)));
      // A one-line summary of the chosen environment (network policy, Docker, platform access).
      await expect(dialog.getByText('Full network · Full platform access', { exact: true })).toBeVisible();
    } finally {
      await api.deleteEnvironment(env.id).catch(() => {});
    }
  });

  test('Add repository adds rows with provider, repository and branch fields that can be removed', async ({ page }) => {
    const dialog = await openNewWorker(page);
    const repos = dialog.getByRole('group', { name: 'Repositories' });
    await dialog.getByRole('button', { name: 'Add repository' }).click();
    await dialog.getByRole('button', { name: 'Add repository' }).click();

    await expect(repos.getByRole('combobox', { name: 'Git provider' })).toHaveCount(2);
    // A plain URL field without a token, the searchable picker with one.
    await expect(repos.getByRole('textbox', { name: /^Repository( URL)?$/ })).toHaveCount(2);
    await expect(repos.getByRole('textbox', { name: 'Branch' }).or(repos.getByRole('combobox', { name: 'Branch' }))).toHaveCount(2);

    await repos.getByRole('button', { name: 'Remove repository' }).first().click();
    await expect(repos.getByRole('combobox', { name: 'Git provider' })).toHaveCount(1);
    await repos.getByRole('button', { name: 'Remove repository' }).click();
    await expect(repos.getByRole('combobox', { name: 'Git provider' })).toHaveCount(0);
  });

  test('Add mount adds rows with host path, container path and a Read-only checkbox', async ({ page }) => {
    const dialog = await openNewWorker(page);
    const mounts = dialog.getByRole('group', { name: 'Volume mounts' });
    await dialog.getByRole('button', { name: 'Add mount' }).click();
    await dialog.getByRole('button', { name: 'Add mount' }).click();
    await expect(mounts.getByRole('textbox', { name: 'Host path' })).toHaveCount(2);
    await expect(mounts.getByRole('textbox', { name: 'Container path' })).toHaveCount(2);

    const host = mounts.getByRole('textbox', { name: 'Host path' }).first();
    const target = mounts.getByRole('textbox', { name: 'Container path' }).first();
    await host.fill('/home/user/data');
    await target.fill('/mnt/data');
    await expect(host).toHaveValue('/home/user/data');
    await expect(target).toHaveValue('/mnt/data');

    // The "Read-only" label toggles its own row's checkbox.
    const readOnly = mounts.getByRole('checkbox', { name: 'Read-only' });
    await expect(readOnly).toHaveCount(2);
    await mounts.getByText('Read-only', { exact: true }).first().click();
    await expect(readOnly.first()).toHaveAttribute('aria-checked', 'true');
    await expect(readOnly.nth(1)).toHaveAttribute('aria-checked', 'false');
    await expect(host).not.toBeFocused();

    await mounts.getByRole('button', { name: 'Remove mount' }).first().click();
    await expect(mounts.getByRole('textbox', { name: 'Host path' })).toHaveCount(1);
  });

  test('setup and init scripts are separate, named fields', async ({ page }) => {
    const dialog = await openNewWorker(page);
    const setup = dialog.getByRole('textbox', { name: 'Setup script', exact: true });
    const init = dialog.getByRole('textbox', { name: 'Init script', exact: true });
    await setup.fill('sudo apt-get install -y jq');
    await init.fill('claude --dangerously-skip-permissions');
    await expect(setup).toHaveValue('sudo apt-get install -y jq');
    await expect(init).toHaveValue('claude --dangerously-skip-permissions');
    // Each explains when it runs.
    await expect(dialog.getByText(/Runs as the agent user at every container start/)).toBeVisible();
    await expect(dialog.getByText(/Started in tmux once setup has finished/)).toBeVisible();
  });

  test('Cancel closes the modal and resets the form', async ({ page }) => {
    let dialog = await openNewWorker(page);
    await dialog.getByRole('textbox', { name: 'Display name', exact: true }).fill('discard me');
    await dialog.getByRole('button', { name: 'Add repository' }).click();
    await dialog.getByRole('button', { name: 'Add mount' }).click();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    dialog = await openNewWorker(page);
    await expect(dialog.getByRole('textbox', { name: 'Display name', exact: true })).toHaveValue('');
    await expect(dialog.getByRole('combobox', { name: 'Git provider' })).toHaveCount(0);
    await expect(dialog.getByRole('textbox', { name: 'Host path' })).toHaveCount(0);
  });

  test('Escape closes the modal', async ({ page }) => {
    const dialog = await openNewWorker(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  test('a rejected request keeps the form open with an inline error', async ({ page, request }) => {
    const api = new ApiClient(request);
    const displayName = `NWBadMount-${Date.now()}`;
    const dialog = await openNewWorker(page);
    await dialog.getByRole('textbox', { name: 'Display name', exact: true }).fill(displayName);
    await dialog.getByRole('button', { name: 'Add mount' }).click();
    // A ':' would inject Docker mount options — the server refuses it.
    await dialog.getByRole('textbox', { name: 'Host path' }).fill('/tmp/agentor:rw');
    await dialog.getByRole('textbox', { name: 'Container path' }).fill('/mnt/x');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(dialog.getByTestId('create-error')).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Host path' })).toHaveValue('/tmp/agentor:rw');
    const { body } = await api.listContainers();
    expect(body.some((c: { displayName?: string }) => c.displayName === displayName)).toBe(false);
  });

  test('Create creates the worker with its scripts and opens its terminal', async ({ page, request }) => {
    const api = new ApiClient(request);
    const displayName = `NWCreate-${Date.now()}`;
    const dialog = await openNewWorker(page);
    await dialog.getByRole('textbox', { name: 'Display name', exact: true }).fill(displayName);
    await dialog.getByRole('textbox', { name: 'Setup script', exact: true }).fill('echo nw-setup');
    await dialog.getByRole('textbox', { name: 'Init script', exact: true }).fill('echo nw-init');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    let workerId: string | undefined;
    try {
      await expect.poll(async () => {
        const { body } = await api.listContainers();
        const worker = body.find((c: { displayName?: string }) => c.displayName === displayName);
        workerId = worker?.id;
        return worker ? { setupScript: worker.setupScript, initScript: worker.initScript } : null;
      }, { timeout: 30_000 }).toEqual({ setupScript: 'echo nw-setup', initScript: 'echo nw-init' });

      // The dashboard opens the new worker's terminal and lists its card.
      await expect(page.getByRole('tablist', { name: 'Open panes' })
        .getByRole('tab', { name: new RegExp(escapeRegex(displayName)) })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('article', { name: displayName })).toBeVisible();
    } finally {
      if (workerId) await cleanupWorker(request, workerId);
    }
  });
});
