import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { cleanupWorker, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment, deleteEnvironmentQuietly } from '../helpers/worker-exec';

/**
 * `sortOrder` is ONE number space across all users: an admin's merged worker
 * list and each user's own list agree, so an admin's drag in the merged list
 * sticks (it used to snap back when positions were stored per owner), and a
 * user's reorder of their own workers leaves other users' workers in place.
 * Other specs create workers in parallel, so assertions look at the relative
 * order of this file's workers only.
 */

async function ids(ctx: APIRequestContext): Promise<string[]> {
  const { status, body } = await new ApiClient(ctx).listContainers();
  expect(status).toBe(200);
  return (body as Array<{ id: string }>).map((c) => c.id);
}

/** `all` reduced to the ids in `subset`, keeping `all`'s order. */
const only = (all: string[], subset: string[]) => all.filter((id) => subset.includes(id));

async function createAs(ctx: APIRequestContext, data: Record<string, unknown>): Promise<{ id: string; sortOrder: number }> {
  const { status, body } = await new ApiClient(ctx).createContainer(data);
  expect(status, JSON.stringify(body)).toBe(201);
  return body as { id: string; sortOrder: number };
}

test.describe.serial('Global worker order', () => {
  test.describe.configure({ timeout: 180_000 });

  let user: CreatedUser | undefined;
  let userCtx: APIRequestContext;
  let userEnvId: string | undefined;
  let adminEnvId: string | undefined;
  let u1: { id: string; sortOrder: number };
  let u2: { id: string; sortOrder: number };
  let a1: { id: string; sortOrder: number };

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    user = await createTestUser('Global Order');
    userCtx = await signedInContext(user.email, user.password);
    userEnvId = (await createLightEnvironment(userCtx, { name: `gorder-${Date.now()}` })).id;
    adminEnvId = (await createLightEnvironment(request, { name: `gorder-admin-${Date.now()}` })).id;
    const stamp = Date.now();
    // One after the other: creation order = expected position order.
    u1 = await createAs(userCtx, { displayName: `gorder-u1-${stamp}`, environmentId: userEnvId });
    u2 = await createAs(userCtx, { displayName: `gorder-u2-${stamp}`, environmentId: userEnvId });
    a1 = await createAs(request, { displayName: `gorder-a1-${stamp}`, environmentId: adminEnvId });
    await Promise.all([
      waitForWorkerRunning(userCtx, u1.id),
      waitForWorkerRunning(userCtx, u2.id),
      waitForWorkerRunning(request, a1.id),
    ]);
  });

  test.afterAll(async ({ request }) => {
    for (const w of [u1, u2]) if (w) await cleanupWorker(userCtx, w.id);
    if (a1) await cleanupWorker(request, a1.id);
    await deleteEnvironmentQuietly(userCtx, userEnvId);
    await deleteEnvironmentQuietly(request, adminEnvId);
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('a new worker goes after every existing worker, whoever owns it', async ({ request }) => {
    expect(u2.sortOrder).toBeGreaterThan(u1.sortOrder);
    // The admin's new worker is placed after the user's — positions are global.
    expect(a1.sortOrder).toBeGreaterThan(u2.sortOrder);
    expect(only(await ids(request), [u1.id, u2.id, a1.id])).toEqual([u1.id, u2.id, a1.id]);
  });

  test('an admin\'s reorder of the merged list sticks, and the user sees the same relative order', async ({ request }) => {
    const res = await new ApiClient(request).reorderContainers([u2.id, a1.id, u1.id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const returned = (res.body as Array<{ id: string }>).map((w) => w.id);
    expect(only(returned, [u1.id, u2.id, a1.id])).toEqual([u2.id, a1.id, u1.id]);
    // A fresh list (no snap back to per-owner positions).
    expect(only(await ids(request), [u1.id, u2.id, a1.id])).toEqual([u2.id, a1.id, u1.id]);
    expect(await ids(userCtx)).toEqual([u2.id, u1.id]);
  });

  test('a user reordering their own workers leaves another user\'s worker where it is', async ({ request }) => {
    const res = await new ApiClient(userCtx).reorderContainers([u1.id, u2.id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await ids(userCtx)).toEqual([u1.id, u2.id]);
    // u1 and u2 traded places around the admin's worker.
    expect(only(await ids(request), [u1.id, u2.id, a1.id])).toEqual([u1.id, a1.id, u2.id]);
  });
});
