import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { createTestUser, signInBrowserAsUser, signedInContext, deleteTestUser, type CreatedUser } from '../helpers/test-users';
import { cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';
import {
  goToDashboard,
  workerCard,
  getVisibleContainers,
  setWorkerFilter,
  openWorkerMenu,
  menuItem,
  stubWorkerList,
  fakeWorker,
} from '../helpers/ui-helpers';

/**
 * The worker list order is the user's: drag a card by its handle, press
 * Alt+↑ / Alt+↓ on a focused card, or use More actions → Move up / Move down.
 * The order is saved (`PUT /api/containers/order`, only the ids of the
 * visible list) and is the order of `GET /api/containers`. Sort positions are
 * global, so an admin can reorder the merged list of every user's workers.
 *
 * Runs as a dedicated regular user, so the list holds exactly this suite's
 * three workers (the admin sees every test's workers).
 */
test.describe.serial('Worker reorder', () => {
  const ts = Date.now();
  const A = `Reorder-A-${ts}`;
  const B = `Reorder-B-${ts}`;
  const C = `Reorder-C-${ts}`;
  let user: CreatedUser;
  let userApi: APIRequestContext;
  let environmentId: string | undefined;
  const ids: Record<string, string> = {};

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    user = await createTestUser('Reorder Test');
    userApi = await signedInContext(user.email, user.password);
    const env = await createTestEnvironment(userApi);
    environmentId = env.id;
    const api = new ApiClient(userApi);
    // Created one after the other: the server appends each to the user's list.
    for (const name of [A, B, C]) {
      const { status, body } = await api.createContainer({ displayName: name, environmentId });
      expect(status, JSON.stringify(body)).toBe(201);
      ids[name] = body.id;
    }
    await Promise.all(Object.values(ids).map((id) => waitForWorkerRunning(userApi, id, 120_000)));
  });

  test.afterAll(async () => {
    if (userApi) {
      for (const id of Object.values(ids)) await cleanupWorker(userApi, id);
      await cleanupEnvironment(userApi, environmentId);
      await userApi.dispose();
    }
    if (user) await deleteTestUser(user.id);
  });

  async function serverOrder(): Promise<string[]> {
    const { status, body } = await new ApiClient(userApi).listContainers();
    expect(status).toBe(200);
    return (body as { displayName: string }[]).map((c) => c.displayName);
  }

  async function setServerOrder(names: string[]) {
    const { status } = await new ApiClient(userApi).reorderContainers(names.map((n) => ids[n]));
    expect(status).toBe(200);
  }

  async function openAsUser(page: Page, context: BrowserContext) {
    await signInBrowserAsUser(context, user.email, user.password);
    await page.goto('/');
    await expect(workerCard(page, A)).toBeVisible({ timeout: 20_000 });
    await setWorkerFilter(page, 'All');
  }

  async function expectOrder(page: Page, names: string[]) {
    await expect.poll(() => getVisibleContainers(page), { timeout: 10_000 }).toEqual(names);
    await expect.poll(serverOrder, { timeout: 10_000 }).toEqual(names);
  }

  test('the list starts in creation order, with a drag handle per card', async ({ page, context }) => {
    expect(await serverOrder()).toEqual([A, B, C]);
    await openAsUser(page, context);
    expect(await getVisibleContainers(page)).toEqual([A, B, C]);
    for (const name of [A, B, C]) {
      await expect(workerCard(page, name).locator('[data-reorder-handle]')).toBeVisible();
    }
  });

  test('dragging a card by its handle reorders the list (and survives a reload)', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C]);

    const handle = (await workerCard(page, C).locator('[data-reorder-handle]').boundingBox())!;
    const top = (await workerCard(page, A).boundingBox())!;
    const dragged = (await workerCard(page, C).boundingBox())!;
    const startX = handle.x + handle.width / 2;
    const startY = handle.y + handle.height / 2;
    // Drop with the dragged card's centre just above the first card's centre.
    const endY = startY + (top.y + top.height / 2) - (dragged.y + dragged.height / 2) - 10;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 4, { steps: 2 });
    await page.mouse.move(startX, endY, { steps: 12 });
    await page.mouse.up();

    await expectOrder(page, [C, A, B]);
    // Screen readers hear which card moved where.
    await expect(page.locator('aside [aria-live="polite"]')).toHaveText(`${C} moved to position 1 of 3.`);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(workerCard(page, A)).toBeVisible({ timeout: 20_000 });
    expect(await getVisibleContainers(page)).toEqual([C, A, B]);
  });

  test('Escape during a drag cancels it', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C]);

    const handle = (await workerCard(page, A).locator('[data-reorder-handle]').boundingBox())!;
    const last = (await workerCard(page, C).boundingBox())!;
    const startX = handle.x + handle.width / 2;
    const startY = handle.y + handle.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, last.y + last.height, { steps: 12 });
    await page.keyboard.press('Escape');
    await page.mouse.up();

    await page.waitForTimeout(500);
    expect(await getVisibleContainers(page)).toEqual([A, B, C]);
    expect(await serverOrder()).toEqual([A, B, C]);
  });

  test('Alt+ArrowDown / Alt+ArrowUp move the focused card and keep focus on it', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C]);

    const nameOfA = workerCard(page, A).locator('.worker-card-name');
    await nameOfA.focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expectOrder(page, [B, A, C]);
    await expect(nameOfA).toBeFocused();
    await expect(page.locator('aside [aria-live="polite"]')).toHaveText(`${A} moved to position 2 of 3.`);

    await page.keyboard.press('Alt+ArrowDown');
    await expectOrder(page, [B, C, A]);
    await expect(nameOfA).toBeFocused();

    // At the end of the list Alt+ArrowDown does nothing.
    await page.keyboard.press('Alt+ArrowDown');
    await page.waitForTimeout(300);
    expect(await getVisibleContainers(page)).toEqual([B, C, A]);

    await page.keyboard.press('Alt+ArrowUp');
    await expectOrder(page, [B, A, C]);
    await expect(nameOfA).toBeFocused();
  });

  test('More actions → Move up / Move down, disabled at the ends', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C]);

    let menu = await openWorkerMenu(page, A);
    await expect(menuItem(menu, 'Move up')).toBeDisabled();
    await expect(menuItem(menu, 'Move down')).toBeEnabled();
    await menuItem(menu, 'Move down').click();
    await expectOrder(page, [B, A, C]);

    menu = await openWorkerMenu(page, C);
    await expect(menuItem(menu, 'Move down')).toBeDisabled();
    await menuItem(menu, 'Move up').click();
    await expectOrder(page, [B, C, A]);
  });

  test('Alt+ArrowDown on the More actions button moves the card without opening the menu', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C]);

    const more = workerCard(page, A).getByRole('button', { name: 'More actions', exact: true });
    await more.focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expectOrder(page, [B, A, C]);
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(more).toBeFocused();
  });

  test('a worker removed elsewhere since the last poll does not reject the new order', async ({ page, context }) => {
    await setServerOrder([A, B, C]);
    // The list shows a worker the server no longer has (removed by another tab,
    // MCP or an agent within the poll interval) until the reorder is sent.
    const stale = fakeWorker({ id: `reorder-stale-${ts}`, displayName: `Reorder-Stale-${ts}`, userId: user.id });
    let showStale = true;
    await page.route((url) => url.pathname === '/api/containers', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const list = await response.json() as unknown[];
      await route.fulfill({ response, json: showStale ? [...list, stale] : list });
    });
    const sent: string[][] = [];
    await page.route((url) => url.pathname === '/api/containers/order', async (route) => {
      sent.push((route.request().postDataJSON() as { ids: string[] }).ids);
      showStale = false;
      await route.continue();
    });

    await openAsUser(page, context);
    await expect.poll(() => getVisibleContainers(page)).toEqual([A, B, C, stale.displayName]);
    await workerCard(page, A).locator('.worker-card-name').focus();
    await page.keyboard.press('Alt+ArrowDown');

    await expectOrder(page, [B, A, C]);
    expect(sent).toEqual([
      [ids[B], ids[A], ids[C], stale.id],
      [ids[B], ids[A], ids[C]],
    ]);
    await expect(page.getByText('Could not save the worker order')).toHaveCount(0);
  });

  test('a filtered list offers no drag handles', async ({ page, context }) => {
    await openAsUser(page, context);
    await setWorkerFilter(page, 'Running');
    await expect(workerCard(page, A)).toBeVisible();
    await expect(page.locator('aside [data-reorder-handle]')).toHaveCount(0);
    await setWorkerFilter(page, 'All');
    await expect(page.locator('aside [data-reorder-handle]')).toHaveCount(3);
  });

  test('in a filtered list Alt+ArrowDown swaps visible neighbours; only their ids are saved', async ({ page, context }) => {
    test.setTimeout(120_000);
    await setServerOrder([A, B, C]);
    const api = new ApiClient(userApi);
    expect((await api.stopContainer(ids[B])).status).toBe(200);

    const sent: string[][] = [];
    page.on('request', (req) => {
      if (req.method() === 'PUT' && new URL(req.url()).pathname === '/api/containers/order') {
        sent.push((req.postDataJSON() as { ids: string[] }).ids);
      }
    });
    await openAsUser(page, context);
    await setWorkerFilter(page, 'Running');
    await expect.poll(() => getVisibleContainers(page), { timeout: 30_000 }).toEqual([A, C]);

    await workerCard(page, A).locator('.worker-card-name').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect.poll(() => getVisibleContainers(page)).toEqual([C, A]);
    await expect(page.locator('aside [aria-live="polite"]')).toHaveText(`${A} moved to position 2 of 2.`);
    // The hidden worker keeps its place: A and C swapped positions around it.
    await expect.poll(serverOrder, { timeout: 10_000 }).toEqual([C, B, A]);
    expect(sent).toEqual([[ids[C], ids[A]]]);
  });

  test('an admin reorders the merged list of several users\' workers and the order sticks', async ({ page, request }) => {
    test.setTimeout(180_000);
    // The admin's own worker, created after this suite's: new workers go to the
    // end of the global order, so none can land between it and the suite's.
    const adminApi = new ApiClient(request);
    const X = `Reorder-X-${ts}`;
    const { status, body } = await adminApi.createContainer({ displayName: X });
    expect(status, JSON.stringify(body)).toBe(201);
    const xId: string = body.id;
    try {
      const userOrderBefore = await serverOrder();
      await goToDashboard(page);
      await setWorkerFilter(page, 'All');
      await expect(workerCard(page, X)).toBeVisible({ timeout: 20_000 });

      // Move X up until it sits directly above the nearest of the user's
      // workers — past any other test's workers, then past that one.
      const userNames = new Set(userOrderBefore);
      const names0 = await getVisibleContainers(page);
      const target = names0.slice(0, names0.indexOf(X)).reverse().find((n) => userNames.has(n));
      expect(target, 'one of the user\'s workers is listed above the admin\'s new worker').toBeTruthy();
      const nameButton = workerCard(page, X).locator('.worker-card-name');
      for (let step = 0; step < 100; step++) {
        const names = await getVisibleContainers(page);
        if (names.indexOf(X) === names.indexOf(target!) - 1) break;
        const saved = page.waitForResponse((res) => res.request().method() === 'PUT'
          && new URL(res.url()).pathname === '/api/containers/order');
        await nameButton.focus();
        await page.keyboard.press('Alt+ArrowUp');
        expect((await saved).status()).toBe(200);
        // The server's answer (the merged list in global order) replaced the local one.
        await expect.poll(async () => (await getVisibleContainers(page)).indexOf(X)).toBeLessThan(names.indexOf(X));
      }

      const adjacent = (names: string[]) => names.indexOf(X) !== -1 && names.indexOf(X) === names.indexOf(target!) - 1;
      expect(adjacent(await getVisibleContainers(page))).toBe(true);
      // Sticks: the admin's list from the server, after a reload, too.
      const { body: adminList } = await adminApi.listContainers();
      expect(adjacent((adminList as { displayName: string }[]).map((c) => c.displayName))).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(workerCard(page, X)).toBeVisible({ timeout: 20_000 });
      expect(adjacent(await getVisibleContainers(page))).toBe(true);
      // The user's own order is untouched: X only moved past their workers.
      expect(await serverOrder()).toEqual(userOrderBefore);
    } finally {
      await cleanupWorker(request, xId);
    }
  });
});

/**
 * Pointer edge cases on a stubbed list (no server round-trip needed: nothing
 * may be reordered).
 */
test.describe('Worker reorder — a lost mouse release', () => {
  test('a press whose release never reached the page does not turn hovering into a drag', async ({ page }) => {
    const ts = Date.now();
    const workers = ['One', 'Two', 'Three'].map((n) => fakeWorker({ id: `lost-up-${n}-${ts}`, displayName: `LostUp-${n}-${ts}` }));
    await stubWorkerList(page, workers);
    const reorders: string[] = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/containers/order') reorders.push(req.method());
    });
    await goToDashboard(page);
    await setWorkerFilter(page, 'All');
    const first = workerCard(page, workers[0]!.displayName as string);
    await expect(first).toBeVisible({ timeout: 15_000 });

    // Press on the card body (its top padding — not a control), then lose the
    // release: e.g. the button was let go after switching to another app.
    const box = (await first.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + 4;
    await page.evaluate(() => {
      window.addEventListener('pointerup', (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();

    // Plain hovering afterwards (no button held) must not start a drag.
    await page.mouse.move(x, y + 40, { steps: 4 });
    await page.mouse.move(x, y + 120, { steps: 4 });
    expect(await page.evaluate(() => document.body.classList.contains('reorder-dragging'))).toBe(false);
    await expect(page.locator('aside [data-reorder-dragging]')).toHaveCount(0);
    expect(await getVisibleContainers(page)).toEqual(workers.map((w) => w.displayName));
    expect(reorders).toEqual([]);
  });
});
