import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';

// The New Worker modal links to the modals that manage what it references:
// "Manage" next to Environment opens Environments, "Manage SSH keys" (or
// "Add an SSH key" without keys) opens Account settings on the SSH section.
// The New Worker modal closes first and keeps its unsent draft.

async function openNewWorker(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New Worker', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New Worker' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

test.describe('Cross-modal navigation from New Worker', () => {
  test.beforeEach(async ({ page }) => {
    await goToDashboard(page);
  });

  test('Manage next to Environment closes New Worker and opens Environments', async ({ page }) => {
    const newWorker = await openNewWorker(page);
    await newWorker.getByRole('button', { name: 'Manage', exact: true }).click();

    const environments = page.getByRole('dialog', { name: 'Environments' });
    await expect(environments).toBeVisible({ timeout: 10_000 });
    await expect(newWorker).toBeHidden();
    await expect(environments.getByTestId('environment-row').first()).toBeVisible();
  });

  test('after closing Environments, New Worker reopens with its unsent draft', async ({ page }) => {
    const draftName = `draft-${Date.now()}`;
    let newWorker = await openNewWorker(page);
    await newWorker.getByRole('textbox', { name: 'Display name', exact: true }).fill(draftName);
    await newWorker.getByRole('textbox', { name: 'Init script', exact: true }).fill('echo kept');
    await newWorker.getByRole('button', { name: 'Manage', exact: true }).click();

    const environments = page.getByRole('dialog', { name: 'Environments' });
    await expect(environments).toBeVisible({ timeout: 10_000 });
    await environments.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(environments).toBeHidden({ timeout: 10_000 });

    newWorker = await openNewWorker(page);
    await expect(newWorker.getByRole('textbox', { name: 'Display name', exact: true })).toHaveValue(draftName);
    await expect(newWorker.getByRole('textbox', { name: 'Init script', exact: true })).toHaveValue('echo kept');
  });

  test('the SSH key picker opens Account settings on the SSH section', async ({ page }) => {
    const newWorker = await openNewWorker(page);
    const picker = newWorker.getByTestId('ssh-key-picker');
    // "Add an SSH key" without keys, "Manage SSH keys" below the key list.
    const manage = picker.getByRole('button', { name: /^(Manage SSH keys|Add an SSH key)$/ });
    await expect(manage).toBeVisible({ timeout: 10_000 });
    await manage.click();

    const account = page.getByRole('dialog', { name: 'Account settings' });
    await expect(account).toBeVisible({ timeout: 10_000 });
    await expect(newWorker).toBeHidden();
    await expect(account.getByRole('tab', { name: 'SSH', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(account.getByTestId('ssh-keys-section')).toBeVisible();
  });
});
