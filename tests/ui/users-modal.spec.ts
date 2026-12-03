import { test, expect } from '@playwright/test';
import { createTestUser, deleteTestUser, type CreatedUser } from '../helpers/test-users';

/**
 * Admin-only Users modal. Runs with the global admin storage state (default).
 */
test.describe('Users modal (admin)', () => {
  test('admin opens Users modal from the System tab and sees their own row', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });

    // Select the System tab (exact match — "System Settings" also contains "System").
    await page.getByRole('button', { name: 'System', exact: true }).click();
    // Click the Users quick link
    await page.getByRole('button', { name: 'Users', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Users' });
    await expect(dialog).toBeVisible();
    // Scope to the modal dialog so we don't also match the sidebar account card.
    const self = dialog.locator('[data-user-row="admin@agentor.test"]');
    await expect(self).toBeVisible();
    // Your own row is marked and has no actions on yourself.
    await expect(self.getByText('you', { exact: true })).toBeVisible();
    await expect(self.getByRole('button', { name: 'Delete' })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  test('admin can create a new user via the modal', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'System', exact: true }).click();
    await page.getByRole('button', { name: 'Users', exact: true }).click();

    await page.getByRole('button', { name: 'New user', exact: true }).click();

    const stamp = Date.now();
    const email = `modal-${stamp}@test.example`;
    await page.getByLabel('Name', { exact: true }).fill('Modal Created');
    await page.getByLabel('Email', { exact: true }).fill(email);
    // The username field suggests the email's local part; type another one.
    await expect(page.getByTestId('new-user-username')).toHaveAttribute('placeholder', `modal-${stamp}`);
    await page.getByTestId('new-user-username').fill(`Modal_${stamp}`);
    await page.getByLabel('Password', { exact: true }).fill('modal-pass-12345');

    await page.getByRole('button', { name: 'Create', exact: true }).click();

    // New user should appear in the list (data-user-row selector is stable)
    const row = page.locator(`[data-user-row="${email}"]`);
    try {
      await expect(row).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('dialog', { name: 'Users' }).getByRole('status')).toContainText(`Created ${email}`);
      await expect(row.getByText('user', { exact: true })).toBeVisible();
      await expect(row.getByTestId('user-username')).toHaveText(`@modal_${stamp}`);
    } finally {
      const users = await (await page.request.get('/api/users')).json();
      const created = users.find((u: { email: string }) => u.email === email);
      if (created) await deleteTestUser(created.id);
    }
  });

  test('the create form validates before submitting', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'System', exact: true }).click();
    await page.getByRole('button', { name: 'Users', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Users' });

    await dialog.getByRole('button', { name: 'New user', exact: true }).click();
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Name, email and password are required');

    await dialog.getByLabel('Name', { exact: true }).fill('Too Short');
    await dialog.getByLabel('Email', { exact: true }).fill(`short-${Date.now()}@test.example`);
    await dialog.getByLabel('Password', { exact: true }).fill('short');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('at least 8 characters');

    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'New user', exact: true })).toBeVisible();
  });

  test('admin can make a user admin and demote them back', async ({ page }) => {
    const user = await createTestUser('Modal Role');
    try {
      await page.goto('/');
      await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
      await page.getByRole('button', { name: 'System', exact: true }).click();
      await page.getByRole('button', { name: 'Users', exact: true }).click();

      const row = page.locator(`[data-user-row="${user.email}"]`);
      await expect(row).toBeVisible({ timeout: 10_000 });

      // Promote
      await row.getByRole('button', { name: 'Make admin' }).click();
      await expect(row.getByRole('button', { name: 'Demote' })).toBeVisible({ timeout: 10_000 });

      // Demote
      await row.getByRole('button', { name: 'Demote' }).click();
      await expect(row.getByRole('button', { name: 'Make admin' })).toBeVisible({ timeout: 10_000 });
    } finally {
      await deleteTestUser(user.id);
    }
  });

  test('admin can delete a user via the modal', async ({ page }) => {
    const user = await createTestUser('Modal Delete');
    let deleted = false;
    try {
      await page.goto('/');
      await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
      await page.getByRole('button', { name: 'System', exact: true }).click();
      await page.getByRole('button', { name: 'Users', exact: true }).click();

      const row = page.locator(`[data-user-row="${user.email}"]`);
      await expect(row).toBeVisible({ timeout: 10_000 });

      // Delete asks in the confirm dialog; Cancel keeps the user.
      const confirm = page.getByTestId('confirm-dialog');
      await row.getByRole('button', { name: 'Delete' }).click();
      await expect(confirm).toContainText(`Delete ${user.email}?`);
      await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(row).toBeVisible();

      await row.getByRole('button', { name: 'Delete' }).click();
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();

      // Row should disappear from the list
      await expect(row).toHaveCount(0, { timeout: 10_000 });
      deleted = true;
    } finally {
      if (!deleted) {
        await deleteTestUser(user.id);
      }
    }
  });

  test('admin can reset a user password via the modal', async ({ page, request }) => {
    const user = await createTestUser('Modal Reset');
    try {
      await page.goto('/');
      await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
      await page.getByRole('button', { name: 'System', exact: true }).click();
      await page.getByRole('button', { name: 'Users', exact: true }).click();

      const row = page.locator(`[data-user-row="${user.email}"]`);
      await expect(row).toBeVisible({ timeout: 10_000 });

      // "Reset password" opens an inline form in the row.
      const newPassword = 'reset-via-modal-12345';
      await row.getByRole('button', { name: 'Reset password' }).click();
      await expect(row.getByRole('button', { name: 'Reset password' })).toHaveAttribute('aria-expanded', 'true');
      const field = row.getByLabel('New password');
      await expect(field).toBeFocused();

      // Too short is refused inline.
      await field.fill('short');
      await row.getByRole('button', { name: 'Set password', exact: true }).click();
      await expect(row.getByRole('alert')).toContainText('at least 8 characters');

      // Wait for the set-password request (`PUT /api/users/:id/password`) to
      // finish before we try to sign in with the new password.
      await field.fill(newPassword);
      const [setPasswordResponse] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes(`/api/users/${user.id}/password`) && res.request().method() === 'PUT',
          { timeout: 10_000 },
        ),
        row.getByRole('button', { name: 'Set password', exact: true }).click(),
      ]);
      expect(setPasswordResponse.ok()).toBe(true);
      await expect(page.getByRole('dialog', { name: 'Users' }).getByRole('status')).toHaveText(`Password updated for ${user.email}`);
      await expect(row.getByLabel('New password')).toHaveCount(0);

      // Verify via a fresh request context — the `request` fixture has admin
      // cookies which would prevent a clean sign-in attempt.
      const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
      const freshCtx = await page.context().browser()!.newContext({
        baseURL: BASE_URL,
        ignoreHTTPSErrors: true,
      });
      try {
        const verifyRes = await freshCtx.request.post(`${BASE_URL}/api/auth/sign-in/email`, {
          headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
          data: { email: user.email, password: newPassword },
        });
        expect(verifyRes.ok()).toBe(true);
      } finally {
        await freshCtx.close();
      }
    } finally {
      await deleteTestUser(user.id);
    }
  });
});

/**
 * Non-admin users should not see the System tab at all.
 */
test.describe('Users modal — regular user', () => {
  let user: CreatedUser;

  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async () => {
    user = await createTestUser('No System');
  });

  test.afterEach(async () => {
    if (user) await deleteTestUser(user.id);
  });

  test('regular user does not see the System tab in the sidebar', async ({ page, context }) => {
    const res = await context.request.post('/api/auth/sign-in/email', {
      data: { email: user.email, password: user.password },
    });
    expect(res.ok()).toBe(true);

    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });

    // The System tab is hidden entirely for non-admins.
    const systemTab = page.getByRole('button', { name: 'System', exact: true });
    await expect(systemTab).toHaveCount(0);
  });
});
