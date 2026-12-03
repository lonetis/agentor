import { test, expect, type Locator, type Page } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { createTestUser, deleteTestUser, signInBrowserAsUser, signedInContext, type CreatedUser } from '../helpers/test-users';

// Account settings → Rex: turns the user's account on the Rex terminal gateway
// on or off. The gateway signs users in with their inbound SSH public key
// (Account → SSH), so the section warns while none is saved. Each test uses a
// fresh user and turns Rex off again, so the shared gateway container is
// removed once no user needs it.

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
      await ctx.put('/api/account/rex', { data: { enabled: false } }).catch(() => {});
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
    await expect(section.getByRole('switch', { name: 'Enable Rex access' }).or(section.getByTestId('rex-unavailable'))).toBeVisible({ timeout: 15_000 });
    test.skip(await section.getByTestId('rex-unavailable').isVisible(), 'the Rex gateway is turned off on this server (REX_GATEWAY=off)');
    return { dialog, section };
  }

  test('without an SSH public key it warns and links to the SSH section', async ({ page, context }) => {
    await signInBrowserAsUser(context, user.email, user.password);
    const { dialog, section } = await openRex(page);

    await expect(section.getByRole('heading', { name: 'Rex terminal gateway' })).toBeVisible();
    await expect(section.getByRole('switch', { name: 'Enable Rex access' })).toHaveAttribute('aria-checked', 'false');
    const warning = section.getByTestId('rex-no-ssh-key');
    await expect(warning).toContainText('you have not saved one yet');
    await expect(section.getByTestId('rex-ssh-url')).toHaveCount(0);
    await expect(section.getByTestId('rex-status')).toHaveCount(0);

    await warning.getByRole('button', { name: 'Add a public key' }).click();
    await expect(dialog.getByRole('tab', { name: 'SSH', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByTestId('account-ssh')).toBeVisible();
  });

  test('with a public key, Rex access can be turned on and off', async ({ page, context }) => {
    // The first user to turn Rex on starts the gateway container.
    test.setTimeout(180_000);
    await signInBrowserAsUser(context, user.email, user.password);
    const put = await page.request.put('/api/account/ssh-key', { data: { sshPublicKey: ed25519PublicLine('rex-ui@test') } });
    expect(put.status()).toBe(200);

    const { section } = await openRex(page);
    await expect(section.getByTestId('rex-no-ssh-key')).toHaveCount(0);
    const toggle = section.getByRole('switch', { name: 'Enable Rex access' });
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
    expect(on).toMatchObject({ available: true, enabled: true, hasSshKey: true, sshUrl });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
    await expect(section.getByTestId('rex-ssh-url')).toHaveCount(0);
    await expect(section.getByTestId('rex-hosts-command')).toHaveCount(0);
    await expect(section.getByTestId('rex-status')).toHaveCount(0);

    const off = await (await page.request.get('/api/account/rex')).json();
    expect(off).toMatchObject({ enabled: false, sshUrl: '' });
  });
});
