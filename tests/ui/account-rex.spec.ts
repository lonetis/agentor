import { test, expect, type Locator, type Page } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { createTestUser, deleteTestUser, signInBrowserAsUser, signedInContext, type CreatedUser } from '../helpers/test-users';

// Account settings → Rex: the user's account on the Rex terminal gateway, reached
// over SSH and/or Tailscale (each switched on its own), the terminal mode of
// worker tabs and whether new Rex sessions create workers. SSH logins use the
// inbound SSH public key (Account → SSH), so the section warns while none is
// saved. Each test uses a fresh user and turns Rex off again, so the shared
// gateway container is removed once no user needs it. Tailscale registers with
// an unreachable control server in the test stack (never leaves needs_login).

test.use({ storageState: { cookies: [], origins: [] } });

function ed25519PublicLine(comment: string): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const sshString = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  return `ssh-ed25519 ${blob.toString('base64')} ${comment}`;
}

test.describe('Account settings — Rex', () => {
  let user: CreatedUser;

  test.beforeEach(async () => {
    user = await createTestUser('Rex UI');
  });

  test.afterEach(async () => {
    if (!user) return;
    // Never leave a gateway account behind.
    const ctx = await signedInContext(user.email, user.password).catch(() => null);
    if (ctx) {
      await ctx.put('/api/account/rex', { data: { ssh: false, tailscale: false } }).catch(() => {});
      await ctx.dispose();
    }
    await deleteTestUser(user.id);
  });

  async function openRex(page: Page): Promise<{ dialog: Locator; section: Locator }> {
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Account settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('tab', { name: 'Rex', exact: true }).click();
    const section = dialog.getByTestId('account-rex');
    await expect(section).toBeVisible();
    // Loaded: either the switch or the "not available" state.
    await expect(section.getByRole('switch', { name: 'SSH access' }).or(section.getByTestId('rex-unavailable'))).toBeVisible({ timeout: 15_000 });
    test.skip(await section.getByTestId('rex-unavailable').isVisible(), 'the Rex gateway is turned off on this server (REX_GATEWAY=off)');
    return { dialog, section };
  }

  test('without an SSH public key it warns and links to the SSH section; the account is the username', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    const { dialog, section } = await openRex(page);
    const me = await (await page.request.get('/api/account/me')).json();

    await expect(section.getByRole('heading', { name: 'Rex terminal gateway' })).toBeVisible();
    await expect(section.getByTestId('rex-username')).toHaveText(me.username);
    await expect(section.getByRole('switch', { name: 'SSH access' })).toHaveAttribute('aria-checked', 'false');
    await expect(section.getByRole('switch', { name: 'Tailscale access' })).toHaveAttribute('aria-checked', 'false');
    const warning = section.getByTestId('rex-no-ssh-key');
    await expect(warning).toContainText('you have not saved one yet');
    await expect(section.getByTestId('rex-ssh-url')).toHaveCount(0);
    await expect(section.getByTestId('rex-status')).toHaveCount(0);

    await warning.getByRole('button', { name: 'Add a public key' }).click();
    await expect(dialog.getByRole('tab', { name: 'SSH', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByTestId('account-ssh')).toBeVisible();
  });

  test('with a public key, SSH access can be turned on and off', async ({ page, context }) => {
    // The first user to turn Rex on starts the gateway container.
    test.setTimeout(180_000);
    await signInBrowserAsUser(context, user.email, user.password);
    const put = await page.request.put('/api/account/ssh-key', { data: { sshPublicKey: ed25519PublicLine('rex-ui@test') } });
    expect(put.status()).toBe(200);

    const { section } = await openRex(page);
    await expect(section.getByTestId('rex-no-ssh-key')).toHaveCount(0);
    const toggle = section.getByRole('switch', { name: 'SSH access' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 90_000 });
    await expect(section.getByTestId('rex-status')).toHaveText(/^Gateway \S+/);
    const url = section.getByTestId('rex-ssh-url');
    await expect(url).toHaveText(/^ssh:\/\/[^@\s]+@\S+:\d+$/);
    const sshUrl = (await url.textContent())!.trim();
    await expect(section.getByTestId('rex-hosts-command')).toHaveText(`rex hosts add agentor ${sshUrl}`);
    await expect(section.getByRole('button', { name: 'Copy SSH address' })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Copy Rex command' })).toBeVisible();

    const on = await (await page.request.get('/api/account/rex')).json();
    expect(on).toMatchObject({ available: true, enabled: true, hasSshKey: true, sshUrl, ssh: { enabled: true, url: sshUrl } });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
    await expect(section.getByTestId('rex-ssh-url')).toHaveCount(0);
    await expect(section.getByTestId('rex-hosts-command')).toHaveCount(0);
    await expect(section.getByTestId('rex-status')).toHaveCount(0);

    const off = await (await page.request.get('/api/account/rex')).json();
    expect(off).toMatchObject({ enabled: false, sshUrl: '' });
  });

  test('Tailscale access shows the device and its state, and can be turned off again', async ({ page, context }) => {
    test.setTimeout(180_000);
    await signInBrowserAsUser(context, user.email, user.password);
    const { section } = await openRex(page);
    const card = section.getByTestId('rex-tailscale');
    const hostname = card.getByTestId('rex-tailscale-hostname');
    await expect(hostname).toHaveValue(/^agentor-/);
    await hostname.fill(`rexui-${Date.now().toString(36)}`);
    const name = await hostname.inputValue();

    const toggle = card.getByRole('switch', { name: 'Tailscale access' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 90_000 });
    // No SSH needed: Tailscale alone gives the user a gateway account.
    await expect(section.getByRole('switch', { name: 'SSH access' })).toHaveAttribute('aria-checked', 'false');
    await expect(card.getByTestId('rex-tailscale-state')).toHaveText(/^(Starting|Needs sign-in)$/, { timeout: 60_000 });
    await expect(card.getByTestId('rex-tailscale-authkey')).toBeVisible();
    await expect(card.getByTestId('rex-tailscale-logout')).toBeVisible();
    const on = await (await page.request.get('/api/account/rex')).json();
    expect(on).toMatchObject({ enabled: true, ssh: { enabled: false }, tailscale: { enabled: true, hostname: name } });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
    await expect(card.getByTestId('rex-tailscale-state')).toHaveCount(0);
    const off = await (await page.request.get('/api/account/rex')).json();
    expect(off).toMatchObject({ enabled: false, tailscale: { enabled: false, state: 'disabled' } });
  });

  test('the terminal mode and the new-session settings are saved', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    const { section } = await openRex(page);

    const modes = section.getByTestId('rex-terminal-mode');
    await expect(modes.getByRole('radio', { name: /^Native/ })).toBeChecked();
    await modes.getByRole('radio', { name: /^tmux/ }).check();
    await expect.poll(async () => (await (await page.request.get('/api/account/rex')).json()).terminalMode).toBe('tmux');
    await expect(modes.getByRole('radio', { name: /^tmux/ })).toBeChecked();

    const create = section.getByRole('switch', { name: 'New sessions create workers' });
    await expect(create).toHaveAttribute('aria-checked', 'true');
    await expect(section.getByTestId('rex-worker-environment')).toBeVisible();
    await create.click();
    await expect(create).toHaveAttribute('aria-checked', 'false');
    await expect(section.getByTestId('rex-worker-environment')).toHaveCount(0);
    const saved = await (await page.request.get('/api/account/rex')).json();
    expect(saved).toMatchObject({ enabled: false, terminalMode: 'tmux', createWorkers: false });
  });
});
