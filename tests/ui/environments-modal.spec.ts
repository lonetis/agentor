import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { ApiClient } from '../helpers/api-client';
import { createTestUser, deleteTestUser, signInBrowserAsUser, type CreatedUser } from '../helpers/test-users';

// The Environments modal: a list of environment rows (the built-in default
// first) and an inline editor (resources, Docker, network, git providers,
// platform access, exposed APIs, env vars, setup script, init script). Admins
// can edit and reset the default environment; everyone else may only view it.

async function openEnvironments(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Environments', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Environments' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

async function openNewEditor(page: Page): Promise<Locator> {
  const dialog = await openEnvironments(page);
  await dialog.getByRole('button', { name: 'New', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toBeVisible({ timeout: 10_000 });
  return dialog;
}

function envRow(dialog: Locator, name: string): Locator {
  return dialog.getByTestId('environment-row').filter({ hasText: name });
}

function defaultRow(dialog: Locator): Locator {
  return dialog.getByTestId('environment-row').filter({ hasText: 'Built-in' });
}

/** Radio cards (Network Access / Platform Access): click the card's title. */
async function pickCard(dialog: Locator, legend: string, label: string): Promise<void> {
  await dialog.locator('fieldset').filter({ has: dialog.page().getByText(legend, { exact: true }) })
    .locator('label span.font-medium').filter({ hasText: new RegExp(`^${label}$`) }).click();
}

async function findEnv(request: APIRequestContext, name: string) {
  const { body } = await new ApiClient(request).listEnvironments();
  return body.find((e: { name: string }) => e.name === name);
}

async function deleteEnvByName(request: APIRequestContext, name: string) {
  const env = await findEnv(request, name);
  if (env) await new ApiClient(request).deleteEnvironment(env.id).catch(() => {});
}

test.describe('Environments modal', () => {
  test.beforeEach(async ({ page }) => {
    await goToDashboard(page);
  });

  test('opens from the sidebar and closes with Escape or Close', async ({ page }) => {
    let dialog = await openEnvironments(page);
    await expect(dialog.getByRole('list', { name: 'Environments' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    dialog = await openEnvironments(page);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  test('lists environments with a summary; the default is built-in, editable by admins and never deletable', async ({ page, request }) => {
    const api = new ApiClient(request);
    const envName = `UIEnv-${Date.now()}`;
    const { body } = await api.createEnvironment({ name: envName, dockerEnabled: false, memoryLimit: '2g' });
    try {
      const dialog = await openEnvironments(page);
      const row = envRow(dialog, envName);
      await expect(row).toBeVisible({ timeout: 10_000 });
      await expect(row).toContainText('Full network · 2g RAM · Full platform access');
      await expect(row.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();

      // The built-in default is listed first.
      await expect(dialog.getByTestId('environment-row').first()).toContainText('Built-in');
      await expect(defaultRow(dialog)).toHaveCount(1);
      await expect(defaultRow(dialog).getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
      await expect(defaultRow(dialog).getByRole('button', { name: 'View', exact: true })).toHaveCount(0);
      await expect(defaultRow(dialog).getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
    } finally {
      await api.deleteEnvironment(body.id).catch(() => {});
    }
  });

  test('New opens an empty editor with every section', async ({ page }) => {
    const dialog = await openNewEditor(page);
    await expect(dialog.getByText('New environment', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('');
    for (const legend of ['Resource Limits', 'Docker', 'Network Access', 'Git Providers', 'Platform Access', 'Expose APIs', 'Environment Variables']) {
      await expect(dialog.locator('legend').filter({ hasText: new RegExp(`^${legend}$`) })).toBeVisible();
    }
    for (const label of ['Setup Script', 'Init Script', 'Custom']) {
      await expect(dialog.getByRole('textbox', { name: label, exact: true })).toBeVisible();
    }
    await expect(dialog.getByLabel('CPU', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('Memory', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Enable Docker-in-Docker' })).toBeVisible();
    for (const api of ['Port Mappings', 'Domain Mappings', 'Usage Monitoring']) {
      await expect(dialog.getByRole('checkbox', { name: api })).toHaveAttribute('aria-checked', 'true');
    }
    // Capabilities and instructions no longer exist.
    await expect(dialog.getByText('Capabilities', { exact: true })).toHaveCount(0);
    await expect(dialog.getByText('Instructions', { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Reset to defaults' })).toHaveCount(0);
  });

  test('Platform Access offers None, Self and Owner, defaulting to Owner', async ({ page }) => {
    const dialog = await openNewEditor(page);
    const platform = dialog.locator('fieldset').filter({ has: page.getByText('Platform Access', { exact: true }) });
    await expect(platform.getByRole('radio')).toHaveCount(3);
    await expect(platform.getByRole('radio', { name: /^Owner/ })).toBeChecked();
    await expect(platform.getByText('Full control', { exact: true })).toBeVisible();
    await pickCard(dialog, 'Platform Access', 'None');
    await expect(platform.getByRole('radio', { name: /^None/ })).toBeChecked();
    await expect(platform.getByRole('radio', { name: /^Owner/ })).not.toBeChecked();
  });

  test('Cancel and the All environments link return to the list', async ({ page }) => {
    const dialog = await openNewEditor(page);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'New', exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('Expose APIs', { exact: true })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'New', exact: true }).click();
    await dialog.getByRole('button', { name: 'All environments' }).click();
    await expect(dialog.getByTestId('environment-row').first()).toBeVisible({ timeout: 10_000 });
  });

  test('unsaved edits are not discarded without asking (Escape, outside click, Cancel, All environments)', async ({ page }) => {
    const dialog = await openNewEditor(page);
    const confirm = page.getByTestId('confirm-dialog');
    const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
    await name.fill('Unsaved environment');
    await dialog.getByRole('textbox', { name: 'Setup Script', exact: true }).fill('echo forty lines of setup');

    // Escape asks; Keep editing keeps everything.
    await page.keyboard.press('Escape');
    await expect(confirm).toContainText('Discard unsaved changes?');
    await expect(confirm).toContainText('The new environment has not been created.');
    await confirm.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(name).toHaveValue('Unsaved environment');

    // A click outside the dialog asks too.
    await page.mouse.click(5, 5);
    await expect(confirm).toContainText('Discard unsaved changes?');
    await confirm.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(dialog).toBeVisible();

    // Cancel and "All environments" ask before going back to the list.
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toContainText('Discard unsaved changes?');
    await confirm.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(name).toHaveValue('Unsaved environment');
    await dialog.getByRole('button', { name: 'All environments' }).click();
    await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'New', exact: true })).toBeVisible({ timeout: 10_000 });

    // The list has nothing to lose: Escape closes at once.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect(confirm).toHaveCount(0);
  });

  test('an edited and then restored form closes without asking', async ({ page }) => {
    const dialog = await openNewEditor(page);
    const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
    await name.fill('Back and forth');
    await name.fill('');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
  });

  test('creates an environment with platform access, scripts and env vars', async ({ page, request }) => {
    const envName = `UIEnvCreate-${Date.now()}`;
    const dialog = await openNewEditor(page);
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(envName);
    await pickCard(dialog, 'Platform Access', 'Self');
    await dialog.getByRole('checkbox', { name: 'Enable Docker-in-Docker' }).click();
    await dialog.getByRole('textbox', { name: 'Setup Script', exact: true }).fill('echo env-ui-setup');
    await dialog.getByRole('textbox', { name: 'Init Script', exact: true }).fill('echo env-ui-init');
    await dialog.getByRole('textbox', { name: 'Custom', exact: true }).fill('UI_ENV_VAR=42');
    try {
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(envRow(dialog, envName)).toBeVisible({ timeout: 10_000 });
      const env = await findEnv(request, envName);
      expect(env).toMatchObject({
        platformAccess: 'self',
        dockerEnabled: false,
        setupScript: 'echo env-ui-setup',
        initScript: 'echo env-ui-init',
        envVars: 'UI_ENV_VAR=42',
      });

      // Reopening shows the saved values.
      await envRow(dialog, envName).getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(dialog.getByText(`Edit ${envName}`, { exact: true })).toBeVisible();
      const platform = dialog.locator('fieldset').filter({ has: page.getByText('Platform Access', { exact: true }) });
      await expect(platform.getByRole('radio', { name: /^Self/ })).toBeChecked();
      await expect(dialog.getByRole('textbox', { name: 'Init Script', exact: true })).toHaveValue('echo env-ui-init');
      await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toBeVisible();
    } finally {
      await deleteEnvByName(request, envName);
    }
  });

  test('editing an environment updates it; an invalid value shows an error', async ({ page, request }) => {
    const api = new ApiClient(request);
    const envName = `UIEnvEdit-${Date.now()}`;
    const { body: created } = await api.createEnvironment({ name: envName, dockerEnabled: false, memoryLimit: '1g' });
    try {
      const dialog = await openEnvironments(page);
      await envRow(dialog, envName).getByRole('button', { name: 'Edit', exact: true }).click();
      const memory = dialog.getByLabel('Memory', { exact: true });
      await expect(memory).toHaveValue('1g');

      await memory.fill('lots');
      await dialog.getByRole('button', { name: 'Update', exact: true }).click();
      await expect(dialog.getByTestId('environment-error')).toContainText('memoryLimit');
      await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toBeVisible();

      await memory.fill('3g');
      await dialog.getByRole('button', { name: 'Update', exact: true }).click();
      await expect(envRow(dialog, envName)).toContainText('3g RAM', { timeout: 10_000 });
      expect((await api.getEnvironment(created.id)).body.memoryLimit).toBe('3g');
    } finally {
      await api.deleteEnvironment(created.id).catch(() => {});
    }
  });

  test('deleting an environment asks for confirmation', async ({ page, request }) => {
    const api = new ApiClient(request);
    const envName = `UIEnvDelete-${Date.now()}`;
    const { body: created } = await api.createEnvironment({ name: envName, dockerEnabled: false });
    try {
      const dialog = await openEnvironments(page);
      const row = envRow(dialog, envName);
      const confirm = page.getByTestId('confirm-dialog');

      await row.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(confirm).toContainText(`Delete environment “${envName}”?`);
      await expect(confirm).toContainText('No worker uses it.');
      await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(row).toBeVisible();

      await row.getByRole('button', { name: 'Delete', exact: true }).click();
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(row).toHaveCount(0, { timeout: 10_000 });
      expect((await api.getEnvironment(created.id)).status).toBe(404);
    } finally {
      await api.deleteEnvironment(created.id).catch(() => {});
    }
  });

  test('git providers are all enabled by default and can be deselected individually', async ({ page, request }) => {
    const envName = `UIEnvGit-${Date.now()}`;
    const dialog = await openNewEditor(page);
    const section = dialog.locator('fieldset').filter({ has: page.getByText('Git Providers', { exact: true }) });
    await expect(section).toBeVisible();
    const providerBox = (host: string) => section.getByRole('checkbox', { name: new RegExp(host.replace(/\./g, '\\.')) });
    const selectAll = section.getByRole('checkbox', { name: 'Select All' });
    await expect(selectAll).toHaveAttribute('aria-checked', 'true');
    await expect(providerBox('github.com')).toHaveAttribute('aria-checked', 'true');
    await expect(providerBox('gitlab.com')).toHaveAttribute('aria-checked', 'true');

    await providerBox('github.com').click();
    await expect(providerBox('github.com')).toHaveAttribute('aria-checked', 'false');
    await expect(providerBox('gitlab.com')).toHaveAttribute('aria-checked', 'true');
    await expect(selectAll).toHaveAttribute('aria-checked', 'false');

    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(envName);
    try {
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect.poll(async () => (await findEnv(request, envName))?.enabledGitProviderIds)
        .toEqual(expect.arrayContaining(['gitlab']));
      expect((await findEnv(request, envName)).enabledGitProviderIds).not.toContain('github');

      // Re-opening shows the saved selection; unchecking Select All deselects every provider.
      await envRow(dialog, envName).getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(providerBox('github.com')).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
      await expect(providerBox('gitlab.com')).toHaveAttribute('aria-checked', 'true');
      await selectAll.click();
      await expect(providerBox('github.com')).toHaveAttribute('aria-checked', 'true');
      await selectAll.click();
      await expect(providerBox('github.com')).toHaveAttribute('aria-checked', 'false');
      await expect(providerBox('gitlab.com')).toHaveAttribute('aria-checked', 'false');
      await dialog.getByRole('button', { name: 'Update', exact: true }).click();
      await expect.poll(async () => (await findEnv(request, envName))?.enabledGitProviderIds).toEqual([]);
    } finally {
      await deleteEnvByName(request, envName);
    }
  });
});

// Editing the default environment affects every worker created meanwhile, so
// these tests only touch an inert env var and restore the original value.
test.describe.serial('Environments modal — default environment (admin)', () => {
  const MARKER = `AGENTOR_UI_DEFAULT_ENV_TEST=${Date.now()}`;
  let defaultId: string;
  let originalEnvVars: string;

  test.beforeAll(async ({ request }) => {
    const { body } = await new ApiClient(request).listEnvironments();
    const env = body.find((e: { builtIn?: boolean }) => e.builtIn);
    defaultId = env.id;
    originalEnvVars = env.envVars ?? '';
  });

  test.afterAll(async ({ request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getEnvironment(defaultId);
    if (typeof body.envVars === 'string' && body.envVars.includes(MARKER)) {
      await api.updateEnvironment(defaultId, { envVars: originalEnvVars });
    }
  });

  test('an admin edits the default environment and resets it to defaults', async ({ page, request }) => {
    const api = new ApiClient(request);
    await goToDashboard(page);
    const dialog = await openEnvironments(page);
    await defaultRow(dialog).getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(dialog.getByText(/exposed APIs apply at once, scripts on the workers' next start/)).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toBeEnabled();

    const custom = dialog.getByRole('textbox', { name: 'Custom', exact: true });
    await custom.fill(originalEnvVars ? `${originalEnvVars}\n${MARKER}` : MARKER);
    await dialog.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(dialog.getByTestId('environment-row').first()).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await api.getEnvironment(defaultId)).body.envVars).toContain(MARKER);

    // Reset to defaults asks first, then restores the shipped values.
    await defaultRow(dialog).getByRole('button', { name: 'Edit', exact: true }).click();
    await dialog.getByRole('button', { name: 'Reset to defaults' }).click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText('Reset the default environment?');
    await confirm.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect.poll(async () => (await api.getEnvironment(defaultId)).body.envVars).not.toContain(MARKER);
    await expect(custom).not.toHaveValue(new RegExp(MARKER), { timeout: 10_000 });
    const { body: env } = await api.getEnvironment(defaultId);
    expect(env.id).toBe(defaultId);
    expect(env.builtIn).toBe(true);
  });
});

test.describe('Environments modal — regular user', () => {
  let user: CreatedUser;
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async () => {
    user = await createTestUser('Env Viewer');
  });
  test.afterEach(async () => {
    if (user) await deleteTestUser(user.id);
  });

  test('the default environment is view-only', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    const dialog = await openEnvironments(page);
    const row = defaultRow(dialog);
    await expect(row.getByRole('button', { name: 'View', exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(row.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

    await row.getByRole('button', { name: 'View', exact: true }).click();
    await expect(dialog.getByText(/Only admins can change it/)).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Reset to defaults' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog.getByTestId('environment-row').first()).toBeVisible({ timeout: 10_000 });
  });
});
