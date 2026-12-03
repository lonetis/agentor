import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

// Saving Worker Settings: the display name applies immediately; an environment
// change (rebuild tier) is stored and flags the worker "rebuild pending" until
// a rebuild — either "Rebuild now" from the pending banner, or "Save & Rebuild".
// Script edits (next-start tier) are covered in worker-config.spec.

function workerCard(page: Page, displayName: string): Locator {
  return page.getByRole('article', { name: displayName });
}

async function openSettings(page: Page, displayName: string): Promise<Locator> {
  await goToDashboard(page);
  const card = workerCard(page, displayName);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

async function selectEnvironment(page: Page, dialog: Locator, name: string): Promise<void> {
  await dialog.getByRole('combobox', { name: 'Environment' }).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: 'Environment' })).toHaveText(new RegExp(name));
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

async function getWorker(api: ApiClient, id: string) {
  const { body } = await api.listContainers();
  return body.find((c: { id: string }) => c.id === id);
}

test.describe.serial('Worker Settings — the display name applies without a rebuild', () => {
  let workerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `WSLive-${Date.now()}`;
    workerId = (await createWorker(request, { displayName })).id;
  });
  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
  });

  test('renaming saves immediately, without a rebuild', async ({ page, request }) => {
    const api = new ApiClient(request);
    const dialog = await openSettings(page, displayName);
    const newName = `WSLiveRenamed-${Date.now()}`;
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(newName);

    // A display-name change never offers "Save & Rebuild" nor a rebuild hint.
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toHaveCount(0);
    await expect(dialog.getByText('Changes require a rebuild to take effect.')).toHaveCount(0);
    await expect(dialog.getByRole('tab', { name: /^General/ })).toHaveAccessibleName(/unsaved changes/);

    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const card = workerCard(page, newName);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('rebuild pending')).toHaveCount(0);
    const worker = await getWorker(api, workerId);
    expect(worker.displayName).toBe(newName);
    expect(worker.pendingRebuild).toBeFalsy();

    // Persists across a reload.
    await goToDashboard(page);
    await expect(workerCard(page, newName)).toBeVisible({ timeout: 15_000 });
    displayName = newName;
  });

  test('an empty display name cannot be saved', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await dialog.getByRole('textbox', { name: 'Display name' }).fill('');
    await expect(dialog.getByText('A display name is required.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  });
});

test.describe.serial('Worker Settings — an environment change requires a rebuild', () => {
  let workerId: string;
  let displayName: string;
  let envId: string;
  const envName = `WSEnv-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.createEnvironment({ name: envName, dockerEnabled: false });
    expect(status).toBe(201);
    envId = body.id;
    displayName = `WSPending-${Date.now()}`;
    workerId = (await createWorker(request, { displayName })).id;
  });
  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    if (envId) await new ApiClient(request).deleteEnvironment(envId).catch(() => {});
  });

  test('Save stores the change and flags the worker rebuild pending', async ({ page, request }) => {
    const api = new ApiClient(request);
    const dialog = await openSettings(page, displayName);
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toHaveCount(0);

    await selectEnvironment(page, dialog, envName);
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toBeVisible();
    await expect(dialog.getByText('Changes require a rebuild to take effect.')).toBeVisible();

    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const card = workerCard(page, displayName);
    await expect(card.getByText('rebuild pending')).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => {
      const w = await getWorker(api, workerId);
      return { environmentId: w?.environmentId, pendingRebuild: w?.pendingRebuild };
    }).toEqual({ environmentId: envId, pendingRebuild: true });
  });

  test('the pending banner rebuilds the worker and clears the flag', async ({ page, request }) => {
    test.setTimeout(240_000);
    const api = new ApiClient(request);
    const dialog = await openSettings(page, displayName);
    await expect(dialog.getByText('Rebuild pending', { exact: true })).toBeVisible();
    const banner = dialog.getByTestId('pending-rebuild-banner');
    await expect(banner).toContainText('Settings changes are saved but not yet applied.');

    await banner.getByRole('button', { name: 'Rebuild now' }).click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText(`Rebuild ${displayName}?`);
    await confirm.getByRole('button', { name: 'Rebuild', exact: true }).click();

    await expect.poll(async () => (await getWorker(api, workerId))?.pendingRebuild, { timeout: 150_000 }).toBeFalsy();
    await waitForWorkerRunning(request, workerId, 120_000);
    await expect(workerCard(page, displayName).getByText('rebuild pending')).toHaveCount(0, { timeout: 15_000 });
    expect((await getWorker(api, workerId)).environmentId).toBe(envId);
  });

  test('Save & Rebuild applies an environment change right away', async ({ page, request }) => {
    test.setTimeout(240_000);
    const api = new ApiClient(request);
    const dialog = await openSettings(page, displayName);
    await selectEnvironment(page, dialog, 'default');
    await dialog.getByRole('button', { name: 'Save & Rebuild' }).click();
    // "Save & Rebuild" is explicit — no extra confirmation.
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);

    const { body: envs } = await api.listEnvironments();
    const defaultId = envs.find((e: { builtIn?: boolean }) => e.builtIn).id;
    await expect.poll(async () => {
      const w = await getWorker(api, workerId);
      return { environmentId: w?.environmentId, pendingRebuild: !!w?.pendingRebuild };
    }, { timeout: 150_000 }).toEqual({ environmentId: defaultId, pendingRebuild: false });
    await waitForWorkerRunning(request, workerId, 120_000);
    await expect(workerCard(page, displayName).getByText('running', { exact: true })).toBeVisible({ timeout: 30_000 });
  });
});
