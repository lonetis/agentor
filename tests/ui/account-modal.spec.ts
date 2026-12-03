import { test, expect } from '@playwright/test';
import { createTestUser, signInBrowserAsUser, deleteTestUser, type CreatedUser } from '../helpers/test-users';

// Use a fresh browser context per test and sign in as a test user so we can
// mutate profile/password freely without affecting the global admin state.
test.use({ storageState: { cookies: [], origins: [] } });

test.describe('Account modal', () => {
  let user: CreatedUser;

  test.beforeEach(async () => {
    user = await createTestUser('Account UI');
  });

  test.afterEach(async () => {
    if (user) await deleteTestUser(user.id);
  });

  test('opens from the sidebar footer on the Profile & security section', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });

    await page.getByRole('button', { name: 'Account settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Change password' })).toBeVisible();
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(user.name);
    await expect(dialog.getByLabel('Email', { exact: true })).toHaveValue(user.email);
  });

  test('the sections are tabs; switching shows one section at a time', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account settings' });

    const tablist = dialog.getByRole('tablist', { name: 'Account sections' });
    await expect(tablist).toBeVisible();
    // "MCP access" is only listed while the MCP server is enabled.
    const names = ['Profile & security', 'Environment variables', 'SSH', 'Agent logins', 'Rex'];
    for (const name of names) await expect(tablist.getByRole('tab', { name, exact: true })).toBeVisible();
    await expect(tablist.getByRole('tab', { name: 'Profile & security' })).toHaveAttribute('aria-selected', 'true');

    await tablist.getByRole('tab', { name: 'SSH', exact: true }).click();
    await expect(tablist.getByRole('tab', { name: 'SSH', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByTestId('ssh-keys-section')).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Profile', exact: true })).toBeHidden();

    await tablist.getByRole('tab', { name: 'Agent logins' }).click();
    await expect(dialog.getByTestId('account-agent-credentials')).toBeVisible();
    await expect(dialog.getByTestId('ssh-keys-section')).toBeHidden();
  });

  test('updates the user name', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();

    const newName = `Renamed ${Date.now()}`;
    await page.getByLabel('Name', { exact: true }).fill(newName);
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Profile updated')).toBeVisible({ timeout: 10_000 });

    // Close and reopen the modal — the field should still show the new name
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Account settings' }).click();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue(newName);
  });

  test('updates the user email and the new email signs in', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();

    const newEmail = `renamed-${Date.now()}@test.example`;
    await page.getByLabel('Email', { exact: true }).fill(newEmail);
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Profile updated')).toBeVisible({ timeout: 10_000 });

    // Sign out and sign back in with the new email to confirm the change
    // actually landed in the database.
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 10_000 });

    await page.fill('input[name="identifier"]', newEmail);
    await page.fill('input[type="password"]', user.password);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => url.pathname === '/' || url.pathname === '', { timeout: 15_000 });
    await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
  });

  test('changes the username; the new username signs in', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();

    const field = page.getByTestId('account-username');
    await expect(field).toHaveValue(/^pk-\d+$/);
    // Invalid names are refused before anything is sent.
    await field.fill('9 lives');
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByRole('dialog', { name: 'Account settings' }).getByRole('alert')).toContainText('Username must start with a letter');

    const next = `handle-${Date.now().toString(36)}`;
    await field.fill(next);
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Profile updated')).toBeVisible({ timeout: 10_000 });
    expect((await (await page.request.get('/api/account/me')).json()).username).toBe(next);

    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 10_000 });
    await page.fill('input[name="identifier"]', next);
    await page.fill('input[type="password"]', user.password);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => url.pathname === '/' || url.pathname === '', { timeout: 15_000 });
    await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
  });

  test('changes password with known current password', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();

    const newPassword = 'brand-new-account-modal-pw-12345';
    await page.getByLabel('Current password', { exact: true }).fill(user.password);
    await page.getByLabel('New password', { exact: true }).fill(newPassword);
    await page.getByLabel('Confirm new password', { exact: true }).fill(newPassword);
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByText('Password changed')).toBeVisible({ timeout: 10_000 });

    // Verify: sign out then sign in with the new password
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 10_000 });

    await page.fill('input[name="identifier"]', user.email);
    await page.fill('input[type="password"]', newPassword);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => url.pathname === '/' || url.pathname === '', { timeout: 15_000 });
    await expect(page.locator('h1:has-text("Agentor")')).toBeVisible();
  });

  test('close button dismisses the modal', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();
    await expect(page.getByRole('heading', { name: 'Account settings' })).toBeVisible();

    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Account settings' })).toHaveCount(0);
  });
});
