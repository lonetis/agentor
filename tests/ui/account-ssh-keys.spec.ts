import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createTestUser, deleteTestUser, signInBrowserAsUser, type CreatedUser } from '../helpers/test-users';

// Account settings → SSH → SSH keys: the user's key-pair library (generate,
// import, rename, delete). Workers get the keys attached in their settings.
// The browser only ever sees public keys. Every test signs in a fresh user, so
// the library starts empty and never collides with other tests.

test.use({ storageState: { cookies: [], origins: [] }, permissions: ['clipboard-read', 'clipboard-write'] });

/** A fresh Ed25519 pair: unencrypted PKCS#8 PEM private key, the OpenSSH
 * public key line and its `ssh-keygen -l` style SHA256 fingerprint. */
function ed25519Pair(comment: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const sshString = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  return {
    privatePem,
    publicLine: `ssh-ed25519 ${blob.toString('base64')} ${comment}`,
    fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
  };
}

test.describe('Account settings — SSH keys', () => {
  let user: CreatedUser;

  test.beforeEach(async () => {
    user = await createTestUser('SSH Keys UI');
  });
  test.afterEach(async () => {
    if (user) await deleteTestUser(user.id);
  });

  async function signIn(page: Page, context: BrowserContext) {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await page.waitForSelector('h1:has-text("Agentor")', { timeout: 15_000 });
  }

  /** Opens Account settings on the SSH section; returns the key library section. */
  async function openSshKeys(page: Page): Promise<Locator> {
    await page.getByRole('button', { name: 'Account settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('tab', { name: 'SSH', exact: true }).click();
    const section = dialog.getByTestId('ssh-keys-section');
    await expect(section).toBeVisible();
    return section;
  }

  async function listKeys(page: Page): Promise<{ id: string; name: string; publicKey: string; fingerprint: string }[]> {
    const res = await page.request.get('/api/account/ssh-keys');
    expect(res.status()).toBe(200);
    return res.json();
  }

  function keyRow(section: Locator, name: string): Locator {
    return section.locator(`[data-testid="ssh-key-row"][data-ssh-key-name="${name}"]`);
  }

  test('generating a key shows its public key, copies it and lists it', async ({ page, context }) => {
    await signIn(page, context);
    const section = await openSshKeys(page);
    await expect(section.getByTestId('ssh-keys-empty')).toBeVisible();

    await section.getByTestId('ssh-key-generate').click();
    const form = section.getByTestId('ssh-key-form');
    await expect(form.getByRole('heading', { name: 'Generate an Ed25519 key' })).toBeVisible();
    await expect(form.getByTestId('ssh-key-private-input')).toHaveCount(0);
    await form.getByTestId('ssh-key-name-input').fill('github');
    await form.getByTestId('ssh-key-submit').click();

    const generated = section.getByTestId('ssh-key-generated');
    await expect(generated).toContainText('Key "github" generated');
    const publicKey = section.getByTestId('ssh-key-new-public');
    await expect(publicKey).toHaveText(/^ssh-ed25519 AAAA[0-9A-Za-z+/=]+/);
    const publicText = (await publicKey.textContent())!.trim();

    await page.evaluate(() => navigator.clipboard.writeText(''));
    await generated.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(publicText);

    const row = keyRow(section, 'github');
    await expect(row).toBeVisible();
    await expect(row.getByText('Ed25519', { exact: true })).toBeVisible();
    await expect(row.getByTestId('ssh-key-fingerprint')).toHaveText(/^SHA256:[0-9A-Za-z+/]{43}$/);
    await expect(section.getByTestId('ssh-keys-empty')).toHaveCount(0);

    // The row can show the public key too.
    await row.getByRole('button', { name: 'Show public key of github' }).click();
    await expect(row.getByTestId('ssh-key-public')).toHaveText(publicText);
    await expect(row.getByRole('button', { name: 'Hide public key of github' })).toHaveAttribute('aria-expanded', 'true');

    // The API lists the key — never its private half.
    const keys = await listKeys(page);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ name: 'github', publicKey: publicText });
    expect(keys[0]).not.toHaveProperty('privateKey');
    expect(JSON.stringify(keys)).not.toContain('PRIVATE KEY');
  });

  test('importing an existing key keeps its fingerprint', async ({ page, context }) => {
    const pair = ed25519Pair('me@laptop');
    await signIn(page, context);
    const section = await openSshKeys(page);

    await section.getByTestId('ssh-key-import').click();
    const form = section.getByTestId('ssh-key-form');
    await expect(form.getByRole('heading', { name: 'Import an existing key' })).toBeVisible();
    await form.getByTestId('ssh-key-name-input').fill('laptop');
    await form.getByTestId('ssh-key-private-input').fill(pair.privatePem);
    await form.getByTestId('ssh-key-public-input').fill(pair.publicLine);
    await form.getByTestId('ssh-key-submit').click();

    await expect(section.getByText('Imported "laptop"', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(form).toHaveCount(0);
    await expect(section.getByTestId('ssh-key-generated')).toHaveCount(0);
    const row = keyRow(section, 'laptop');
    await expect(row.getByTestId('ssh-key-fingerprint')).toHaveText(pair.fingerprint);

    const keys = await listKeys(page);
    expect(keys.map((k) => ({ name: k.name, fingerprint: k.fingerprint }))).toEqual([{ name: 'laptop', fingerprint: pair.fingerprint }]);
  });

  test('invalid names and keys are refused with an inline error', async ({ page, context }) => {
    const pair = ed25519Pair('a');
    const other = ed25519Pair('b');
    await signIn(page, context);
    const section = await openSshKeys(page);
    await section.getByTestId('ssh-key-import').click();
    const form = section.getByTestId('ssh-key-form');
    const error = form.getByTestId('ssh-key-error');
    const name = form.getByTestId('ssh-key-name-input');
    const privateKey = form.getByTestId('ssh-key-private-input');
    const submit = form.getByTestId('ssh-key-submit');

    await submit.click();
    await expect(error).toHaveText('Enter a name for the key');
    await name.fill('bad/name');
    await submit.click();
    await expect(error).toHaveText(/Use 1-64 letters/);
    await name.fill('id.pub');
    await submit.click();
    await expect(error).toHaveText('The name must not end with ".pub"');

    await name.fill('broken');
    await submit.click();
    await expect(error).toHaveText('Paste the private key to import');
    // Rejected by the server.
    await privateKey.fill('this is not a private key');
    await submit.click();
    await expect(error).toContainText('not a recognized private key', { timeout: 10_000 });
    await privateKey.fill(pair.publicLine);
    await submit.click();
    await expect(error).toContainText('contains a public key', { timeout: 10_000 });
    await privateKey.fill(pair.privatePem);
    await form.getByTestId('ssh-key-public-input').fill(other.publicLine);
    await submit.click();
    await expect(error).toContainText('does not match the private key', { timeout: 10_000 });

    await form.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(section.getByTestId('ssh-keys-empty')).toBeVisible();
    expect(await listKeys(page)).toEqual([]);
  });

  test('a key is renamed inline; duplicate names are refused', async ({ page, context }) => {
    await signIn(page, context);
    for (const name of ['old-name', 'other']) {
      expect((await page.request.post('/api/account/ssh-keys', { data: { name } })).status()).toBe(201);
    }
    const section = await openSshKeys(page);
    const row = keyRow(section, 'old-name');
    const fingerprint = await row.getByTestId('ssh-key-fingerprint').textContent();

    await row.getByRole('button', { name: 'Rename old-name' }).click();
    const input = section.getByRole('textbox', { name: 'New name for old-name' });
    await expect(input).toHaveValue('old-name');

    // A name another key already has (case-insensitive) is refused; Escape cancels.
    await input.fill('OTHER');
    await input.press('Enter');
    await expect(row.getByRole('alert')).toHaveText('A key named "OTHER" already exists');
    await input.press('Escape');
    await expect(input).toHaveCount(0);
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: 'Rename old-name' }).click();
    await section.getByRole('textbox', { name: 'New name for old-name' }).fill('new.name');
    await section.getByRole('textbox', { name: 'New name for old-name' }).press('Enter');
    const renamed = keyRow(section, 'new.name');
    await expect(renamed).toBeVisible({ timeout: 10_000 });
    await expect(keyRow(section, 'old-name')).toHaveCount(0);
    await expect(renamed.getByTestId('ssh-key-fingerprint')).toHaveText(fingerprint!);
    expect((await listKeys(page)).map((k) => k.name).sort()).toEqual(['new.name', 'other']);
  });

  test('deleting a key asks for confirmation', async ({ page, context }) => {
    await signIn(page, context);
    expect((await page.request.post('/api/account/ssh-keys', { data: { name: 'to-delete' } })).status()).toBe(201);
    const section = await openSshKeys(page);
    const row = keyRow(section, 'to-delete');
    const confirm = page.getByTestId('confirm-dialog');

    await row.getByRole('button', { name: 'Delete to-delete' }).click();
    await expect(confirm).toContainText('Delete SSH key "to-delete"?');
    await expect(confirm).toContainText('detached from every worker');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: 'Delete to-delete' }).click();
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(row).toHaveCount(0, { timeout: 10_000 });
    await expect(section.getByText('Deleted "to-delete"', { exact: true })).toBeVisible();
    await expect(section.getByTestId('ssh-keys-empty')).toBeVisible();
    expect(await listKeys(page)).toEqual([]);
  });
});
