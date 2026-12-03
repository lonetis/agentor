import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { cleanupWorker, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment, deleteEnvironmentQuietly } from '../helpers/worker-exec';

/**
 * The user-defined worker order (`sortOrder`): `GET /api/containers` lists
 * workers in it, `PUT /api/containers/order` sets it, new workers are appended.
 * `sortOrder` is one global number space: a reorder hands the listed workers'
 * current positions out again in the requested order, so unlisted workers keep
 * theirs. A dedicated non-admin user owns the workers, so their list holds
 * nothing but this file's workers while other specs create workers in parallel.
 */

async function putOrder(ctx: APIRequestContext, ids: unknown, raw?: unknown) {
  const res = await ctx.put('/api/containers/order', { data: raw !== undefined ? raw : { ids } });
  return { status: res.status(), body: await res.json().catch(() => ({})) };
}

async function listedIds(ctx: APIRequestContext): Promise<string[]> {
  const { status, body } = await new ApiClient(ctx).listContainers();
  expect(status).toBe(200);
  return (body as Array<{ id: string }>).map((c) => c.id);
}

async function createAs(ctx: APIRequestContext, data: Record<string, unknown>): Promise<string> {
  const { status, body } = await new ApiClient(ctx).createContainer(data);
  expect(status, JSON.stringify(body)).toBe(201);
  return body.id as string;
}

test.describe.serial('Worker order', () => {
  test.describe.configure({ timeout: 180_000 });

  let user: CreatedUser | undefined;
  let userCtx: APIRequestContext;
  let userEnvId: string;
  let adminEnvId: string;
  let a: string;
  let b: string;
  let c: string;
  let d: string | undefined;
  let foreign: string;
  let archivedD = false;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    user = await createTestUser('Worker Order');
    userCtx = await signedInContext(user.email, user.password);
    userEnvId = (await createLightEnvironment(userCtx, { name: `order-${Date.now()}` })).id;
    adminEnvId = (await createLightEnvironment(request, { name: `order-admin-${Date.now()}` })).id;

    // One after the other, so the creation order is deterministic.
    const stamp = Date.now();
    a = await createAs(userCtx, { displayName: `order-a-${stamp}`, environmentId: userEnvId });
    b = await createAs(userCtx, { displayName: `order-b-${stamp}`, environmentId: userEnvId });
    c = await createAs(userCtx, { displayName: `order-c-${stamp}`, environmentId: userEnvId });
    foreign = await createAs(request, { displayName: `order-admin-${stamp}`, environmentId: adminEnvId });
    await Promise.all([
      waitForWorkerRunning(userCtx, a),
      waitForWorkerRunning(userCtx, b),
      waitForWorkerRunning(userCtx, c),
      waitForWorkerRunning(request, foreign),
    ]);
  });

  test.afterAll(async ({ request }) => {
    for (const id of [a, b, c, ...(d && !archivedD ? [d] : [])]) {
      if (id) await cleanupWorker(userCtx, id);
    }
    if (d && archivedD) await new ApiClient(userCtx).deleteArchivedWorker(d).catch(() => undefined);
    if (foreign) await cleanupWorker(request, foreign);
    await deleteEnvironmentQuietly(userCtx, userEnvId);
    await deleteEnvironmentQuietly(request, adminEnvId);
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('new workers are listed in creation order with increasing sortOrder', async () => {
    expect(await listedIds(userCtx)).toEqual([a, b, c]);
    const { body } = await new ApiClient(userCtx).listContainers();
    const orders = (body as Array<{ sortOrder: number }>).map((w) => w.sortOrder);
    expect(orders.every((o) => typeof o === 'number')).toBe(true);
    expect([...orders].sort((x, y) => x - y)).toEqual(orders);
    expect(new Set(orders).size).toBe(orders.length);
  });

  test('PUT /api/containers/order sets the order', async () => {
    const res = await putOrder(userCtx, [c, a, b]);
    expect(res.status).toBe(200);
    expect((res.body as Array<{ id: string }>).map((w) => w.id)).toEqual([c, a, b]);
    // Distinct (global) positions, increasing in the new order.
    const orders = (res.body as Array<{ sortOrder: number }>).map((w) => w.sortOrder);
    expect([...orders].sort((x, y) => x - y)).toEqual(orders);
    expect(new Set(orders).size).toBe(3);
    expect(await listedIds(userCtx)).toEqual([c, a, b]);
  });

  test('a partial list swaps only those workers; unlisted workers keep their positions', async () => {
    // [c, a, b]: c and b trade places, a stays in the middle.
    const res = await putOrder(userCtx, [b, c]);
    expect(res.status).toBe(200);
    expect(await listedIds(userCtx)).toEqual([b, a, c]);
    // A single id has nothing to swap with.
    expect((await putOrder(userCtx, [a])).status).toBe(200);
    expect(await listedIds(userCtx)).toEqual([b, a, c]);
  });

  test('a worker created after a reorder is appended at the end', async () => {
    d = await createAs(userCtx, { displayName: `order-d-${Date.now()}`, environmentId: userEnvId });
    await waitForWorkerRunning(userCtx, d);
    expect(await listedIds(userCtx)).toEqual([b, a, c, d]);
  });

  test('another user\'s worker is 403; unknown, duplicate and malformed ids are 400; nothing changes', async () => {
    const foreignOnly = await putOrder(userCtx, [foreign]);
    expect(foreignOnly.status).toBe(403);
    const mixed = await putOrder(userCtx, [a, foreign]);
    expect(mixed.status).toBe(403);

    expect((await putOrder(userCtx, ['00000000-0000-4000-8000-000000000000'])).status).toBe(400);
    expect((await putOrder(userCtx, [a, a])).status).toBe(400);
    expect((await putOrder(userCtx, undefined, { ids: a })).status).toBe(400);
    expect((await putOrder(userCtx, [42])).status).toBe(400);
    expect((await putOrder(userCtx, undefined, {})).status).toBe(400);

    expect(await listedIds(userCtx)).toEqual([b, a, c, d]);
  });

  test('admins may reorder another user\'s workers', async ({ request }) => {
    // d and b trade places.
    const res = await putOrder(request, [d, b]);
    expect(res.status).toBe(200);
    // The admin gets the whole list back; the user's own order changed.
    expect((res.body as Array<{ id: string }>).map((w) => w.id)).toEqual(expect.arrayContaining([foreign, a, b, c, d!]));
    expect(await listedIds(userCtx)).toEqual([d, a, c, b]);
  });

  test('archived workers cannot be reordered and leave the list', async () => {
    const archive = await new ApiClient(userCtx).archiveContainer(d!);
    expect(archive.status).toBe(200);
    archivedD = true;

    const res = await putOrder(userCtx, [d, a]);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('archived');
    expect(await listedIds(userCtx)).toEqual([a, c, b]);
  });

  test('reordering needs a session', async ({ playwright }) => {
    const anon = await playwright.request.newContext({
      baseURL: process.env.BASE_URL || 'http://localhost:3000',
      extraHTTPHeaders: { Origin: process.env.BASE_URL || 'http://localhost:3000' },
      storageState: { cookies: [], origins: [] },
    });
    try {
      expect((await putOrder(anon, [a])).status).toBe(401);
    } finally {
      await anon.dispose();
    }
  });
});
