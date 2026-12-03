import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';

// Worker import lives in the New Worker modal's "Import from bundle" tab: a
// drop zone (hidden file input `import-file`), an optional display name, an
// upload progress bar and an inline error. The bundle is streamed as the raw
// request body to POST /api/containers/import.

async function openImportTab(page: Page): Promise<Locator> {
  await goToDashboard(page);
  await page.getByRole('button', { name: 'New Worker', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New Worker' });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('tab', { name: 'Import from bundle' }).click();
  await expect(dialog.getByRole('tab', { name: 'Import from bundle' })).toHaveAttribute('aria-selected', 'true');
  return dialog;
}

const BUNDLE = { name: 'worker-export.tar', mimeType: 'application/x-tar', buffer: Buffer.from('not-a-real-bundle') };

test.describe('New Worker — Import from bundle', () => {
  test('the import tab has a bundle drop zone, a display name and a disabled Import button', async ({ page }) => {
    const dialog = await openImportTab(page);
    await expect(dialog.getByRole('button', { name: 'Choose an export bundle' })).toBeVisible();
    // The file input is hidden inside the drop zone but accepts files.
    await expect(dialog.getByTestId('import-file')).toBeAttached();
    await expect(dialog.getByTestId('import-file')).toHaveAttribute('accept', /\.tar/);
    await expect(dialog.getByTestId('import-name')).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: /^Display name/ })).toBeVisible();
    // The footer switches from Create to Import.
    await expect(dialog.getByTestId('import-submit')).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toHaveCount(0);
  });

  test('choosing a bundle lists it, enables Import and can be cleared', async ({ page }) => {
    const dialog = await openImportTab(page);
    await dialog.getByTestId('import-file').setInputFiles(BUNDLE);
    await expect(dialog.getByText('worker-export.tar', { exact: true })).toBeVisible();
    await expect(dialog.getByTestId('import-submit')).toBeEnabled();

    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(dialog.getByText('worker-export.tar', { exact: true })).toHaveCount(0);
    await expect(dialog.getByTestId('import-submit')).toBeDisabled();
  });

  test('an invalid bundle is rejected with an inline error and no worker', async ({ page, request }) => {
    const dialog = await openImportTab(page);
    const name = `ImportBad-${Date.now()}`;
    await dialog.getByTestId('import-file').setInputFiles(BUNDLE);
    await dialog.getByTestId('import-name').fill(name);

    const response = page.waitForResponse((res) => res.url().includes('/api/containers/import') && res.request().method() === 'POST');
    await dialog.getByTestId('import-submit').click();
    expect((await response).status()).toBe(400);

    await expect(dialog.getByTestId('import-error')).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toBeVisible();
    const containers = await (await request.get('/api/containers')).json();
    expect(containers.some((c: { displayName?: string }) => c.displayName === name)).toBe(false);
  });

  test('switching back to Create restores the Create button; Cancel closes the modal', async ({ page }) => {
    const dialog = await openImportTab(page);
    await dialog.getByRole('tab', { name: 'Create' }).click();
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
    await expect(dialog.getByTestId('import-submit')).toHaveCount(0);

    await dialog.getByRole('tab', { name: 'Import from bundle' }).click();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });
});
