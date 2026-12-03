import { test, expect, type Locator, type Page, type Request } from '@playwright/test';
import { goToDashboard, stubWorkerList, fakeWorker, workerCard, setWorkerFilter } from '../helpers/ui-helpers';
import { ApiClient } from '../helpers/api-client';

/**
 * Worker Settings keeps the user's draft honest and safe:
 * - a field the user did not touch follows the polled worker (workers change
 *   their own scripts and name), so Save sends only the user's own edits;
 * - a rejected save keeps the dialog and every edit open, with the reason;
 * - a Manage round-trip (SSH keys, environments) keeps the draft, and
 *   "Rebuild now" with unsaved edits offers to save them first;
 * - attached keys that were deleted meanwhile are never sent back.
 *
 * The worker list, its PATCH / rebuild routes and the SSH key library are
 * stubbed, so the worker can change "on the server" at will and no container
 * is needed.
 */

type FakeWorker = Record<string, unknown> & { id: string; displayName: string };

function isWorkerListRequest(req: Request): boolean {
  return req.method() === 'GET' && new URL(req.url()).pathname === '/api/containers';
}

/** Answers PATCH /api/containers/<id> with `respond`; records every body. */
async function stubSettingsSave(
  page: Page,
  worker: FakeWorker,
  respond: (body: Record<string, unknown>) => { status: number; body: unknown },
): Promise<Record<string, unknown>[]> {
  const bodies: Record<string, unknown>[] = [];
  await page.route((url) => url.pathname === `/api/containers/${worker.id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    bodies.push(body);
    const answer = respond(body);
    await route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
  });
  return bodies;
}

/** A save the server accepts: the stubbed worker takes the new values. */
function accept(worker: FakeWorker) {
  return (body: Record<string, unknown>) => {
    Object.assign(worker, body);
    return { status: 200, body: worker };
  };
}

async function openSettings(page: Page, worker: FakeWorker): Promise<Locator> {
  const card = workerCard(page, worker.displayName);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `${worker.displayName} — Settings` });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

async function nextWorkerListPoll(page: Page): Promise<void> {
  // The list is polled every 10 s.
  await page.waitForResponse((res) => isWorkerListRequest(res.request()), { timeout: 20_000 });
}

test.describe('Worker Settings draft', () => {
  let myId: string;

  test.beforeAll(async ({ request }) => {
    const { status, body } = await new ApiClient(request).getCurrentUser();
    expect(status).toBe(200);
    myId = body.id;
  });

  function makeWorker(prefix: string, overrides: Record<string, unknown> = {}): FakeWorker {
    const ts = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    // Stopped: a fake running worker would make the dialog ask it for its apps.
    return fakeWorker({ id: `wsd-${ts}`, displayName: `${prefix}-${ts}`, status: 'stopped', userId: myId, ...overrides }) as FakeWorker;
  }

  async function open(page: Page, worker: FakeWorker): Promise<void> {
    await stubWorkerList(page, [worker]);
    await goToDashboard(page);
    await setWorkerFilter(page, 'All');
  }

  test('a field changed on the server while the dialog is open follows it; Save sends only the user\'s edits', async ({ page }) => {
    test.setTimeout(60_000);
    const worker = makeWorker('WsdFollow', { setupScript: 'echo setup-before', initScript: 'echo init-before' });
    const saves = await stubSettingsSave(page, worker, accept(worker));
    await open(page, worker);
    const dialog = await openSettings(page, worker);

    const renamed = `${worker.displayName}-renamed`;
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(renamed);
    await dialog.getByRole('tab', { name: 'Scripts', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Init script', exact: true }).fill('echo init-mine');

    // Meanwhile the agent in the worker persists its setup and init scripts.
    worker.setupScript = 'echo setup-agent';
    worker.initScript = 'echo init-agent';
    await nextWorkerListPoll(page);

    // The untouched setup script follows the server; the edited init script
    // keeps the user's version and is flagged.
    await expect(dialog.getByRole('textbox', { name: 'Setup script', exact: true })).toHaveValue('echo setup-agent');
    await expect(dialog.getByRole('textbox', { name: 'Init script', exact: true })).toHaveValue('echo init-mine');
    await expect(dialog.getByTestId('worker-settings-conflict'))
      .toContainText('Changed elsewhere while you were editing: Init script.');

    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    expect(saves).toEqual([{ displayName: renamed, initScript: 'echo init-mine' }]);
  });

  test('a change on the server alone never makes the form dirty', async ({ page }) => {
    test.setTimeout(60_000);
    const worker = makeWorker('WsdClean', { setupScript: 'echo before' });
    await open(page, worker);
    const dialog = await openSettings(page, worker);

    worker.setupScript = 'echo after';
    worker.repos = [{ provider: 'github', url: 'octo/agent-added' }];
    await nextWorkerListPoll(page);

    await expect(dialog.getByRole('tab', { name: 'Scripts', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    // Closing does not ask about edits the user never made.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
  });

  test('a rejected save keeps the dialog open with the reason and every edit', async ({ page }) => {
    const worker = makeWorker('WsdReject');
    const reason = 'Mount source must not be the Docker socket';
    const saves = await stubSettingsSave(page, worker, () => ({ status: 400, body: { statusCode: 400, statusMessage: reason } }));
    await open(page, worker);
    const dialog = await openSettings(page, worker);

    const renamed = `${worker.displayName}-renamed`;
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(renamed);
    await dialog.getByRole('tab', { name: 'Scripts', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Init script', exact: true }).fill('echo keep-me');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();

    const error = dialog.getByTestId('worker-settings-error');
    await expect(error).toBeVisible({ timeout: 10_000 });
    await expect(error).toHaveAttribute('role', 'alert');
    await expect(error).toContainText(reason);
    expect(saves).toHaveLength(1);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Init script', exact: true })).toHaveValue('echo keep-me');
    await dialog.getByRole('tab', { name: /^General/ }).click();
    await expect(dialog.getByRole('textbox', { name: 'Display name' })).toHaveValue(renamed);

    // Still unsaved: closing asks.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText('Discard unsaved changes?');
    await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  test('Manage SSH keys keeps the draft for the way back', async ({ page }) => {
    const worker = makeWorker('WsdManage');
    await open(page, worker);
    let dialog = await openSettings(page, worker);

    const renamed = `${worker.displayName}-renamed`;
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(renamed);
    await dialog.getByRole('tab', { name: 'SSH keys', exact: true }).click();
    await dialog.getByTestId('ssh-key-picker').getByRole('button', { name: /^(Manage SSH keys|Add an SSH key)$/ }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    // No discard question on the way out.
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
    const account = page.getByRole('dialog', { name: 'Account settings' });
    await expect(account).toBeVisible({ timeout: 10_000 });
    await account.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(account).toBeHidden({ timeout: 10_000 });

    dialog = await openSettings(page, worker);
    await expect(dialog.getByRole('tab', { name: /^SSH keys/ })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByText('Your unsaved changes from before were kept.')).toBeVisible();
    await dialog.getByRole('tab', { name: /^General/ }).click();
    await expect(dialog.getByRole('textbox', { name: 'Display name' })).toHaveValue(renamed);
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  });

  test('"Rebuild now" with unsaved edits offers to save them first', async ({ page }) => {
    const worker = makeWorker('WsdRebuild', { pendingRebuild: true });
    const saves = await stubSettingsSave(page, worker, accept(worker));
    const rebuilds: string[] = [];
    await page.route((url) => url.pathname === `/api/containers/${worker.id}/rebuild`, async (route) => {
      rebuilds.push(route.request().method());
      worker.pendingRebuild = false;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(worker) });
    });
    await open(page, worker);
    const dialog = await openSettings(page, worker);

    const renamed = `${worker.displayName}-renamed`;
    await dialog.getByRole('textbox', { name: 'Display name' }).fill(renamed);
    const banner = dialog.getByTestId('pending-rebuild-banner');
    const confirm = page.getByTestId('confirm-dialog');

    await banner.getByRole('button', { name: 'Rebuild now' }).click();
    await expect(confirm).toContainText('Save your changes and rebuild?');
    await confirm.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    expect(saves).toHaveLength(0);
    expect(rebuilds).toHaveLength(0);

    await banner.getByRole('button', { name: 'Rebuild now' }).click();
    await confirm.getByRole('button', { name: 'Save & Rebuild', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    expect(saves).toEqual([{ displayName: renamed }]);
    await expect.poll(() => rebuilds).toEqual(['POST']);
  });

  test('an attached key that was deleted is not sent back with an SSH change', async ({ page }) => {
    const now = new Date().toISOString();
    const libraryKey = {
      id: `wsd-key-${Date.now()}`,
      userId: myId,
      name: 'github',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJ0ZXN0a2V5Zm9ydGhlZHJhZnRzcGVjAAAAAAAA agentor:github',
      fingerprint: 'SHA256:draftspecdraftspecdraftspecdraftspecdraf',
      keyType: 'ssh-ed25519',
      createdAt: now,
      updatedAt: now,
    };
    await page.route((url) => url.pathname === '/api/account/ssh-keys', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([libraryKey]) })
        : route.continue(),
    );
    // Still attached in the cached worker: deleted from the library a moment ago.
    const worker = makeWorker('WsdSsh', { sshKeyIds: ['wsd-key-deleted'] });
    const saves = await stubSettingsSave(page, worker, accept(worker));
    await open(page, worker);
    const dialog = await openSettings(page, worker);

    await dialog.getByRole('tab', { name: 'SSH keys', exact: true }).click();
    const picker = dialog.getByTestId('ssh-key-picker');
    await expect(picker.getByText('1 attached key is not in your account')).toBeVisible({ timeout: 10_000 });
    await picker.getByRole('checkbox', { name: /github/ }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    expect(saves).toEqual([{ sshKeyIds: [libraryKey.id], gitSigningKeyId: null }]);
  });
});
