import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';

// Upload to Workspace: opened from a running worker card's "More actions" menu.
// A drop zone (click / tap opens a plain multi-file picker), a separate folder
// picker, a file list, an upload progress bar and an inline error.

test.describe.serial('Workspace upload modal', () => {
  let workerId: string;
  let displayName: string;

  test.beforeAll(async ({ request }) => {
    displayName = `Upload-${Date.now()}`;
    workerId = (await createWorker(request, { displayName })).id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
  });

  async function openUpload(page: Page): Promise<Locator> {
    await goToDashboard(page);
    const card = page.getByRole('article', { name: displayName });
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await card.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Upload to workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'Upload to Workspace' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    return dialog;
  }

  test('the More actions menu of a running worker offers the workspace actions', async ({ page }) => {
    await goToDashboard(page);
    const card = page.getByRole('article', { name: displayName });
    await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
    await card.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Upload to workspace' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Download workspace' })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('the modal names the worker and has a drop zone, a folder picker and a disabled Upload', async ({ page }) => {
    const dialog = await openUpload(page);
    await expect(dialog.getByText(displayName)).toBeVisible();
    const zone = dialog.getByRole('button', { name: 'Choose files to upload' });
    await expect(zone).toBeVisible();
    await expect(zone).toContainText('Drop files or folders here');
    await expect(zone).toContainText('or click to choose files');
    await expect(dialog.getByRole('button', { name: 'Choose a folder' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Upload/ })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  });

  test('picking files lists them; a file can be removed again', async ({ page }) => {
    const dialog = await openUpload(page);
    // Phones have no folder picker, so the drop zone opens a plain file input.
    const filesInput = dialog.locator('input[type="file"]:not([webkitdirectory])');
    await expect(filesInput).toHaveCount(1);
    await filesInput.setInputFiles([
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
      { name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from('world') },
    ]);
    await expect(dialog.getByText('notes.txt', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Upload/ })).toHaveText(/Upload \(2 files\)/);

    await dialog.getByRole('button', { name: 'Remove other.txt' }).click();
    await expect(dialog.getByText('other.txt', { exact: true })).toHaveCount(0);
    const upload = dialog.getByRole('button', { name: /^Upload/ });
    await expect(upload).toHaveText(/Upload \(1 file\)/);
    await expect(upload).toBeEnabled();
  });

  test('uploading writes the file into /workspace and closes the modal', async ({ page, request }) => {
    const dialog = await openUpload(page);
    const fileName = `upload-${Date.now()}.txt`;
    const content = `uploaded-${Date.now()}`;
    await dialog.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
      name: fileName, mimeType: 'text/plain', buffer: Buffer.from(content),
    });
    await dialog.getByRole('button', { name: /^Upload/ }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    // The shell reads the file back (computed by the worker, not echoed by us).
    const res = await request.post(`/api/containers/${workerId}/exec`, {
      data: { command: `wc -c < /workspace/${fileName}; stat -c %U /workspace/${fileName}` },
    });
    expect(res.status()).toBe(200);
    const out = await res.json();
    expect(out.exitCode).toBe(0);
    expect(out.stdout.trim().split(/\s+/)).toEqual([String(content.length), 'agent']);
  });

  test('Cancel and Escape close the modal', async ({ page }) => {
    let dialog = await openUpload(page);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const card = page.getByRole('article', { name: displayName });
    await card.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Upload to workspace' }).click();
    dialog = page.getByRole('dialog', { name: 'Upload to Workspace' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });
});
