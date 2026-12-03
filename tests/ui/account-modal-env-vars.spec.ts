import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { createTestUser, signInBrowserAsUser, deleteTestUser, type CreatedUser } from '../helpers/test-users';

test.use({ storageState: { cookies: [], origins: [] } });

// The predefined env var slots rendered by the Account modal. These mirror
// PREDEFINED_ENV_VAR_KEYS in orchestrator/shared/types.ts — each is rendered as a
// masked input labeled by the KEY itself, addressable via `env-<KEY>`. (Token
// variables of configured self-managed GitLab instances are added on top.)
const PREDEFINED_KEYS = [
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
] as const;

test.describe('Account modal — env vars', () => {
  let user: CreatedUser;

  test.beforeEach(async () => {
    user = await createTestUser('Env Vars UI');
  });

  test.afterEach(async () => {
    if (user) await deleteTestUser(user.id);
  });

  /**
   * Sign in as the fresh test user, load the dashboard, and open the Account modal
   * via the user-info button in the sidebar footer (aria-label "Account settings").
   */
  async function openAccountModal(page: Page, context: BrowserContext, section = 'Environment variables') {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await reopenAccountModal(page, section);
  }

  /** Opens the modal (already signed in) and switches to a section tab — hidden
   * sections stay in the DOM but are not visible. */
  async function reopenAccountModal(page: Page, section: string) {
    await page.getByRole('button', { name: 'Account settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await expect(dialog).toBeVisible();
    const tab = dialog.getByRole('tab', { name: section, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }

  test('renders the predefined, custom, SSH, and agent login sections', async ({ page, context }) => {
    await openAccountModal(page, context);

    const predefined = page.locator('[data-testid="account-api-keys"]');
    const custom = page.locator('[data-testid="account-custom-env-vars"]');

    await expect(predefined).toBeVisible();
    await expect(custom).toBeVisible();
    await expect(custom.getByText('None configured.')).toBeVisible();

    // Predefined section renders the section heading and one masked input per
    // predefined key, each addressable by `env-<KEY>` with its label equal to the
    // env var NAME (not a friendly label).
    await expect(predefined.getByRole('heading', { name: 'Predefined environment variables' })).toBeVisible();
    for (const key of PREDEFINED_KEYS) {
      await expect(page.locator(`[data-testid="env-${key}"]`)).toBeVisible();
      await expect(predefined.getByText(key, { exact: true })).toBeVisible();
    }

    // The SSH section holds the inbound public key (and the key library).
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await dialog.getByRole('tab', { name: 'SSH', exact: true }).click();
    await expect(page.locator('[data-testid="account-ssh"]')).toBeVisible();

    // Agent logins section: 3 agents, all "Not logged in" for a fresh user,
    // whose Reset buttons are disabled.
    await dialog.getByRole('tab', { name: 'Agent logins', exact: true }).click();
    for (const agent of ['Claude', 'Codex', 'Antigravity']) {
      await expect(dialog.getByRole('button', { name: `Reset ${agent} login` })).toBeDisabled();
    }
    const claude = page.locator('[data-testid="agent-cred-claude"]');
    const codex = page.locator('[data-testid="agent-cred-codex"]');
    const antigravity = page.locator('[data-testid="agent-cred-antigravity"]');
    await expect(claude).toBeVisible();
    await expect(codex).toBeVisible();
    await expect(antigravity).toBeVisible();
    await expect(claude).toContainText(/Not logged in/i);
    await expect(codex).toContainText(/Not logged in/i);
    await expect(antigravity).toContainText(/Not logged in/i);
  });

  test('saves a predefined env var and persists across reload of the modal', async ({ page, context }) => {
    await openAccountModal(page, context);

    const tokenValue = `gh-ui-${Date.now()}`;
    await page.locator('[data-testid="env-GITHUB_TOKEN"]').fill(tokenValue);
    await page.locator('[data-testid="env-save"]').click();
    await expect(page.locator('[data-testid="env-success"]')).toBeVisible({ timeout: 10_000 });

    // Close + reload the page, then reopen — the value should be preserved.
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.reload();
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await reopenAccountModal(page, 'Environment variables');
    await expect(page.locator('[data-testid="env-GITHUB_TOKEN"]')).toHaveValue(tokenValue);
  });

  test('adds a custom env var that persists across reload of the modal', async ({ page, context }) => {
    await openAccountModal(page, context);

    const customSection = page.locator('[data-testid="account-custom-env-vars"]');
    const customKey = `AGENTOR_UI_${Date.now()}`;
    await customSection.getByRole('button', { name: 'Add variable' }).click();
    // The new row's KEY field takes focus.
    await expect(customSection.locator('[data-testid="custom-env-key"]').first()).toBeFocused();
    await customSection.locator('[data-testid="custom-env-key"]').first().fill(customKey);
    await customSection.locator('[data-testid="custom-env-value"]').first().fill('hello');
    await page.locator('[data-testid="env-save"]').click();
    await expect(page.locator('[data-testid="env-success"]')).toBeVisible({ timeout: 10_000 });

    // Close + reload, then reopen — the custom row should be restored.
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.reload();
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await reopenAccountModal(page, 'Environment variables');
    await expect(
      customSection.locator('[data-testid="custom-env-key"]').first(),
    ).toHaveValue(customKey, { timeout: 10_000 });
  });

  test('rejects an invalid custom env var key with an inline error', async ({ page, context }) => {
    await openAccountModal(page, context);

    const customSection = page.locator('[data-testid="account-custom-env-vars"]');
    await customSection.getByRole('button', { name: 'Add variable' }).click();
    await customSection.locator('[data-testid="custom-env-key"]').first().fill('badKey');
    await customSection.locator('[data-testid="custom-env-value"]').first().fill('x');
    await page.locator('[data-testid="env-save"]').click();
    // Server returns 400 for a lowercase key — surfaced inline.
    await expect(page.locator('[data-testid="env-error"]')).toBeVisible({ timeout: 5_000 });
  });

  test('saves the SSH public key via its own button and persists across reload', async ({ page, context }) => {
    await openAccountModal(page, context, 'SSH');

    const keyValue = `ssh-ed25519 AAAA-ui-${Date.now()} x@h`;
    await page.locator('[data-testid="env-sshPublicKey"]').fill(keyValue);
    // The SSH key has its OWN save button + endpoint — NOT the env-vars save.
    await page.locator('[data-testid="env-save-ssh"]').click();
    await expect(page.locator('[data-testid="ssh-success"]')).toBeVisible({ timeout: 10_000 });

    // Close + reload, then reopen — the textarea value should be preserved.
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.reload();
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await reopenAccountModal(page, 'SSH');
    await expect(page.locator('[data-testid="env-sshPublicKey"]')).toHaveValue(keyValue);
  });
});
