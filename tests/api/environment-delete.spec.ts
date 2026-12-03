import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';

// Environment deletion and assignment:
// - deleting an environment that workers (active or archived) use is a 409
//   naming them; `force=true` moves them to the default environment and flags
//   them pendingRebuild (they would otherwise silently fall back to the
//   default's far broader settings on their next rebuild);
// - a worker can only use the default environment or one owned by the worker's
//   owner — for admins too.

interface Env { id: string; builtIn: boolean; name: string }

test.describe.serial('Environment deletion and assignment', () => {
  test.setTimeout(180_000);

  let defaultEnvId = '';
  let workerId = '';
  let workerName = '';
  const envIds: string[] = [];
  let user: CreatedUser;
  let userCtx: APIRequestContext;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000);
    const api = new ApiClient(request);
    defaultEnvId = ((await api.listEnvironments()).body as Env[]).find((e) => e.builtIn)!.id;
    const env = await createTestEnvironment(request);
    envIds.push(env.id);
    const worker = await createWorker(request, { environmentId: env.id });
    workerId = worker.id;
    workerName = worker.displayName as string;
    user = await createTestUser('Env Assignment');
    userCtx = await signedInContext(user.email, user.password);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) {
      // Archived by the last test; removed either way.
      await new ApiClient(request).deleteArchivedWorker(workerId).catch(() => undefined);
      await cleanupWorker(request, workerId);
    }
    for (const id of envIds) await cleanupEnvironment(request, id);
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('an unused environment deletes without force', async ({ request }) => {
    const api = new ApiClient(request);
    const env = await createTestEnvironment(request);
    const { status, body } = await api.deleteEnvironment(env.id);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, reassignedWorkers: 0 });
  });

  test('an environment an active worker uses is refused, naming the worker', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.deleteEnvironment(envIds[0]!);
    expect(status).toBe(409);
    expect(body.statusMessage).toContain(workerName);
    expect(body.statusMessage).toContain('force=true');
    expect((await api.getEnvironment(envIds[0]!)).status).toBe(200);
  });

  test('force moves the worker to the default environment and flags a rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.deleteEnvironment(envIds[0]!, true);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ ok: true, reassignedWorkers: 1 });
    expect((await api.getEnvironment(envIds[0]!)).status).toBe(404);

    const worker = ((await api.listContainers()).body as Array<{ id: string; environmentId?: string; pendingRebuild?: boolean }>)
      .find((c) => c.id === workerId);
    expect(worker).toMatchObject({ environmentId: defaultEnvId, pendingRebuild: true });
  });

  test('a worker cannot be given another user\'s environment, not even by an admin', async ({ request }) => {
    const admin = new ApiClient(request);
    const userEnv = await createTestEnvironment(userCtx);

    // The user's environment on an admin's (existing or new) worker.
    const patch = await admin.updateContainerSettings(workerId, { environmentId: userEnv.id });
    expect(patch.status).toBe(403);
    expect(patch.body.statusMessage).toContain("owner's own environments");
    const create = await admin.createContainer({ displayName: `env-foreign-${Date.now()}`, environmentId: userEnv.id });
    expect(create.status).toBe(403);

    // The default environment and the owner's own are fine.
    const own = await createTestEnvironment(request);
    envIds.push(own.id);
    expect((await admin.updateContainerSettings(workerId, { environmentId: own.id })).status).toBe(200);
    expect((await admin.updateContainerSettings(workerId, { environmentId: defaultEnvId })).status).toBe(200);
  });

  test('an environment an archived worker uses is refused too; force rewrites the archived record', async ({ request }) => {
    const api = new ApiClient(request);
    const env = await createTestEnvironment(request);
    envIds.push(env.id);
    expect((await api.updateContainerSettings(workerId, { environmentId: env.id })).status).toBe(200);
    expect((await api.archiveContainer(workerId)).status).toBe(200);

    const refused = await api.deleteEnvironment(env.id);
    expect(refused.status).toBe(409);
    expect(refused.body.statusMessage).toContain(workerName);

    const forced = await api.deleteEnvironment(env.id, true);
    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    expect(forced.body.reassignedWorkers).toBe(1);
    const archived = ((await api.listArchived()).body as Array<{ id: string; environmentId?: string }>).find((w) => w.id === workerId);
    expect(archived?.environmentId).toBe(defaultEnvId);
  });
});
