import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

// The worker configuration form shared by New Worker and Worker Settings:
// setup / init scripts (with the environment's own scripts shown as context),
// the SSH key picker, and the three settings tiers of Worker Settings — live
// (name, SSH keys), next start (scripts) and rebuild (environment, repos,
// mounts) — plus the discard question for unsaved changes.

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function openNewWorker(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New Worker', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New Worker' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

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
  const select = dialog.getByRole('combobox', { name: 'Environment' });
  await select.click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(select).toHaveText(new RegExp(escapeRegex(name)));
  // The listbox keeps focus during its close animation and would swallow the next Escape.
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

interface SshKey { id: string; name: string; keyType: string }

async function createSshKey(request: APIRequestContext, name: string): Promise<SshKey> {
  const res = await request.post('/api/account/ssh-keys', { data: { name } });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function getWorker(request: APIRequestContext, id: string) {
  const { body } = await new ApiClient(request).listContainers();
  return body.find((c: { id: string }) => c.id === id);
}

test.describe('New Worker — scripts and SSH keys', () => {
  test('an environment with its own scripts shows them as context', async ({ page, request }) => {
    const api = new ApiClient(request);
    const envName = `WCScripts-${Date.now()}`;
    const { status, body: env } = await api.createEnvironment({
      name: envName,
      dockerEnabled: false,
      setupScript: 'echo env-setup-marker',
      initScript: 'echo env-init-marker',
    });
    expect(status).toBe(201);
    try {
      await goToDashboard(page);
      const dialog = await openNewWorker(page);
      // The default environment has no scripts of its own.
      await expect(dialog.getByText(/^Runs first: setup script of environment/)).toHaveCount(0);

      await selectEnvironment(page, dialog, envName);
      const envSetup = dialog.locator('details').filter({ hasText: `Runs first: setup script of environment “${envName}”` });
      await expect(envSetup).toBeVisible();
      await envSetup.locator('summary').click();
      await expect(envSetup.getByText('echo env-setup-marker')).toBeVisible();

      // The environment's init script takes window 0; the worker's own one is optional / window 1.
      await expect(dialog.getByText(`Environment “${envName}” runs this in window 0, so the worker's init script is optional:`)).toBeVisible();
      await expect(dialog.getByText('echo env-init-marker')).toBeVisible();
      await dialog.getByRole('textbox', { name: 'Init script', exact: true }).fill('echo worker-init');
      await expect(dialog.getByText(`Environment “${envName}” runs this in window 0, so the worker's init script runs in window 1 (init):`)).toBeVisible();
    } finally {
      await api.deleteEnvironment(env.id).catch(() => {});
    }
  });

  test('attached SSH keys and the git signing key are stored on the new worker', async ({ page, request }) => {
    const stamp = Date.now();
    const keyA = await createSshKey(request, `wc-a-${stamp}`);
    const keyB = await createSshKey(request, `wc-b-${stamp}`);
    const displayName = `WCKeys-${stamp}`;
    let workerId: string | undefined;
    try {
      await goToDashboard(page);
      const dialog = await openNewWorker(page);
      await dialog.getByRole('textbox', { name: 'Display name', exact: true }).fill(displayName);

      const picker = dialog.getByTestId('ssh-key-picker');
      const keys = picker.getByRole('group', { name: 'Attached SSH keys' });
      const boxA = keys.getByRole('checkbox', { name: new RegExp(escapeRegex(keyA.name)) });
      const boxB = keys.getByRole('checkbox', { name: new RegExp(escapeRegex(keyB.name)) });
      await expect(boxA).toBeVisible({ timeout: 10_000 });
      await expect(boxA).toHaveAttribute('aria-checked', 'false');
      await expect(boxB).toHaveAttribute('aria-checked', 'false');

      // The signing key can only be one of the attached keys.
      const signing = picker.getByRole('combobox', { name: 'Git signing key' });
      await expect(signing).toBeDisabled();
      await boxA.click();
      await expect(boxA).toHaveAttribute('aria-checked', 'true');
      await expect(signing).toBeEnabled();
      await signing.click();
      await expect(page.getByRole('option', { name: keyB.name, exact: true })).toHaveCount(0);
      await page.getByRole('option', { name: keyA.name, exact: true }).click();
      await expect(picker.getByText('signs commits')).toBeVisible();

      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });

      await expect.poll(async () => {
        const { body } = await new ApiClient(request).listContainers();
        const worker = body.find((c: { displayName?: string }) => c.displayName === displayName);
        workerId = worker?.id;
        return worker ? { sshKeyIds: worker.sshKeyIds, gitSigningKeyId: worker.gitSigningKeyId } : null;
      }, { timeout: 30_000 }).toEqual({ sshKeyIds: [keyA.id], gitSigningKeyId: keyA.id });
    } finally {
      if (workerId) await cleanupWorker(request, workerId);
      await request.delete(`/api/account/ssh-keys/${keyA.id}`).catch(() => {});
      await request.delete(`/api/account/ssh-keys/${keyB.id}`).catch(() => {});
    }
  });
});

test.describe.serial('Worker Settings — tiers and unsaved changes', () => {
  let workerId: string;
  let displayName: string;
  let env1: { id: string; name: string };
  let env2: { id: string; name: string };

  test.beforeAll(async ({ request }) => {
    const api = new ApiClient(request);
    const stamp = Date.now();
    for (const [i, name] of [`WCTier1-${stamp}`, `WCTier2-${stamp}`].entries()) {
      const { status, body } = await api.createEnvironment({ name, dockerEnabled: false });
      expect(status).toBe(201);
      if (i === 0) env1 = { id: body.id, name };
      else env2 = { id: body.id, name };
    }
    displayName = `WCTiers-${stamp}`;
    workerId = (await createWorker(request, { displayName, environmentId: env1.id })).id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    const api = new ApiClient(request);
    for (const env of [env1, env2]) if (env) await api.deleteEnvironment(env.id).catch(() => {});
  });

  test('every setting is tagged with how it takes effect', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    const panel = dialog.getByRole('tabpanel');
    const expected: [string, string, number][] = [
      ['General', 'no rebuild needed', 1],
      ['General', 'requires rebuild', 1],
      ['Scripts', 'applies on next start', 2],
      ['Repos & mounts', 'requires rebuild', 2],
      ['SSH keys', 'no rebuild needed', 1],
    ];
    for (const [tab, badge, count] of expected) {
      await dialog.getByRole('tab', { name: tab, exact: true }).click();
      await expect(panel.getByText(badge, { exact: true })).toHaveCount(count);
    }
    await dialog.getByRole('tab', { name: 'Scripts', exact: true }).click();
    await expect(panel.getByText('requires rebuild', { exact: true })).toHaveCount(0);
  });

  test('script changes apply on the next start — no rebuild offered', async ({ page, request }) => {
    const dialog = await openSettings(page, displayName);
    await dialog.getByRole('tab', { name: 'Scripts', exact: true }).click();
    const marker = `echo wc-next-start-${Date.now()}`;
    await dialog.getByRole('textbox', { name: 'Init script', exact: true }).fill(marker);
    await dialog.getByRole('textbox', { name: 'Setup script', exact: true }).fill('echo wc-setup');

    await expect(dialog.getByRole('tab', { name: /^Scripts/ })).toHaveAccessibleName(/unsaved changes/);
    await expect(dialog.getByText('Script changes apply on the next start (restart or rebuild).')).toBeVisible();
    await expect(dialog.getByText('Changes require a rebuild to take effect.')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect.poll(async () => {
      const w = await getWorker(request, workerId);
      return { initScript: w?.initScript, setupScript: w?.setupScript, pendingRebuild: !!w?.pendingRebuild };
    }).toEqual({ initScript: marker, setupScript: 'echo wc-setup', pendingRebuild: false });
    await expect(workerCard(page, displayName).getByText('rebuild pending')).toHaveCount(0);
  });

  test('an environment change offers Save & Rebuild; Escape asks before discarding it', async ({ page, request }) => {
    const dialog = await openSettings(page, displayName);
    await expect(dialog.getByRole('combobox', { name: 'Environment' })).toHaveText(new RegExp(escapeRegex(env1.name)));
    await selectEnvironment(page, dialog, env2.name);
    await expect(dialog.getByRole('button', { name: 'Save & Rebuild' })).toBeVisible();
    await expect(dialog.getByText('Changes require a rebuild to take effect.')).toBeVisible();

    // Escape does not close a dirty form — it asks first.
    await page.keyboard.press('Escape');
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toBeVisible({ timeout: 10_000 });
    await expect(confirm).toContainText('Discard unsaved changes?');
    await confirm.getByRole('button', { name: 'Keep editing' }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('combobox', { name: 'Environment' })).toHaveText(new RegExp(escapeRegex(env2.name)));

    await page.keyboard.press('Escape');
    await expect(confirm).toBeVisible({ timeout: 10_000 });
    await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const w = await getWorker(request, workerId);
    expect(w.environmentId).toBe(env1.id);
    expect(w.pendingRebuild).toBeFalsy();
  });

  test('Close with unsaved changes asks too, and Discard restores the saved values', async ({ page }) => {
    let dialog = await openSettings(page, displayName);
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(`${displayName}-unsaved`);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText('Discard unsaved changes?');
    await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    await workerCard(page, displayName).getByRole('button', { name: 'Settings', exact: true }).click();
    dialog = page.getByRole('dialog', { name: `${displayName} — Settings` });
    await expect(dialog.getByRole('textbox', { name: 'Display name' })).toHaveValue(displayName);
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  });

  test('Manage next to Environment opens the worker\'s environment in the Environments modal', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await dialog.getByRole('button', { name: 'Manage', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const environments = page.getByRole('dialog', { name: 'Environments' });
    await expect(environments).toBeVisible({ timeout: 10_000 });
    await expect(environments.getByText(`Edit ${env1.name}`, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(environments.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(env1.name);
    await expect(environments.getByRole('button', { name: 'All environments' })).toBeVisible();
  });

  test('the SSH keys tab links to the SSH section of Account settings', async ({ page }) => {
    const dialog = await openSettings(page, displayName);
    await dialog.getByRole('tab', { name: 'SSH keys', exact: true }).click();
    const manage = dialog.getByTestId('ssh-key-picker').getByRole('button', { name: /^(Manage SSH keys|Add an SSH key)$/ });
    await expect(manage).toBeVisible({ timeout: 10_000 });
    await manage.click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const account = page.getByRole('dialog', { name: 'Account settings' });
    await expect(account).toBeVisible({ timeout: 10_000 });
    await expect(account.getByRole('tab', { name: 'SSH', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(account.getByTestId('ssh-keys-section')).toBeVisible();
  });
});
