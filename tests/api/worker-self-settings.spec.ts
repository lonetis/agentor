import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execOk,
  readBootStatus,
  waitForWorkerReady,
  workerSelf,
} from '../helpers/worker-exec';

/**
 * A worker reconfiguring itself through `PATCH /api/worker-self/settings`,
 * `POST /rebuild` and `POST /restart`, gated by its environment's platform
 * access (`none` < `self` < `owner`). The server reads the access level live
 * from the worker's environment, so the file switches levels by editing the
 * environment instead of creating one worker per level.
 */

const SETUP_SCRIPT = 'echo "setup-$((40+2))" >> /tmp/t2-settings-marker';
const INIT_SCRIPT = 'echo "T2_INIT_$((50+5))"; sleep 86400';

async function getContainer(api: ApiClient, id: string) {
  const { body } = await api.listContainers();
  return (body as Array<Record<string, any>>).find((c) => c.id === id);
}

test.describe.serial('Worker-self settings, rebuild and restart', () => {
  test.describe.configure({ timeout: 240_000 });

  let workerId: string;
  let envId: string;
  let env2Id: string;
  let foreignUser: CreatedUser | undefined;
  let foreignEnvId: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, { name: `ws-settings-${Date.now()}`, platformAccess: 'none' })).id;
    env2Id = (await createLightEnvironment(request, { name: `ws-settings-self-${Date.now()}`, platformAccess: 'self' })).id;

    // An environment of another user: even a worker of an admin acts with the
    // role `user`, so it must not be able to adopt it.
    foreignUser = await createTestUser('Worker Settings Foreign');
    const foreignCtx = await signedInContext(foreignUser.email, foreignUser.password);
    try {
      foreignEnvId = (await createLightEnvironment(foreignCtx, { name: `foreign-${Date.now()}` })).id;
    } finally {
      await foreignCtx.dispose();
    }

    const worker = await createWorker(request, { environmentId: envId });
    workerId = worker.id;
    await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
    await deleteEnvironmentQuietly(request, env2Id);
    if (foreignUser) await deleteTestUser(foreignUser.id);
  });

  test('platform access none: reads work, settings changes, rebuild and restart are refused', async ({ request }) => {
    const settings = await workerSelf(request, workerId, 'GET', '/settings');
    expect(settings.status).toBe(200);
    expect(settings.body.environment.platformAccess).toBe('none');

    const info = await workerSelf(request, workerId, 'GET', '/info');
    expect(info.body.platformAccess).toBe('none');

    const patch = await workerSelf(request, workerId, 'PATCH', '/settings', { setupScript: SETUP_SCRIPT });
    expect(patch.status).toBe(403);
    expect(patch.text).toContain("'self'");
    expect((await workerSelf(request, workerId, 'POST', '/rebuild')).status).toBe(403);
    expect((await workerSelf(request, workerId, 'POST', '/restart')).status).toBe(403);

    const container = await getContainer(new ApiClient(request), workerId);
    expect(container?.setupScript ?? '').toBe('');
  });

  test('platform access self: scripts and the display name change without a rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.updateEnvironment(envId, { platformAccess: 'self' })).status).toBe(200);
    const newName = `ws-self-renamed-${Date.now()}`;

    const patch = await workerSelf(request, workerId, 'PATCH', '/settings', {
      setupScript: SETUP_SCRIPT,
      initScript: INIT_SCRIPT,
      displayName: newName,
    });
    expect(patch.status).toBe(200);
    expect(patch.body.worker.setupScript).toBe(SETUP_SCRIPT);
    expect(patch.body.worker.initScript).toBe(INIT_SCRIPT);
    expect(patch.body.worker.displayName).toBe(newName);
    // Scripts apply on the next start: no rebuild needed.
    expect(patch.body.worker.pendingRebuild).toBe(false);
    expect(patch.body.environment.platformAccess).toBe('self');

    const container = await getContainer(api, workerId);
    expect(container?.setupScript).toBe(SETUP_SCRIPT);
    expect(container?.initScript).toBe(INIT_SCRIPT);
    expect(container?.displayName).toBe(newName);
    expect(container?.pendingRebuild).toBeFalsy();

    // Invalid values are 400.
    expect((await workerSelf(request, workerId, 'PATCH', '/settings', { setupScript: 123 })).status).toBe(400);
    expect((await workerSelf(request, workerId, 'PATCH', '/settings', { displayName: '   ' })).status).toBe(400);
  });

  test('platform access self: environment, host mounts and SSH keys stay out of reach', async ({ request }) => {
    const env = await workerSelf(request, workerId, 'PATCH', '/settings', { environmentId: env2Id });
    expect(env.status).toBe(403);
    expect(env.text).toContain("'owner'");

    const mounts = await workerSelf(request, workerId, 'PATCH', '/settings', { mounts: [{ source: '/tmp', target: '/mnt/host-tmp' }] });
    expect(mounts.status).toBe(403);
    const keys = await workerSelf(request, workerId, 'PATCH', '/settings', { sshKeyIds: [] });
    expect(keys.status).toBe(403);
    const signing = await workerSelf(request, workerId, 'PATCH', '/settings', { gitSigningKeyId: null });
    expect(signing.status).toBe(403);

    const container = await getContainer(new ApiClient(request), workerId);
    expect(container?.environmentId).toBe(envId);
    expect(container?.mounts ?? []).toEqual([]);
  });

  test('platform access owner: the worker switches its environment, which applies on rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.updateEnvironment(envId, { platformAccess: 'owner' })).status).toBe(200);

    // Another user's environment is off limits even to an admin's worker.
    const foreign = await workerSelf(request, workerId, 'PATCH', '/settings', { environmentId: foreignEnvId });
    expect(foreign.status).toBe(403);
    // An unknown environment is 400.
    expect((await workerSelf(request, workerId, 'PATCH', '/settings', { environmentId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);

    const patch = await workerSelf(request, workerId, 'PATCH', '/settings', { environmentId: env2Id });
    expect(patch.status).toBe(200);
    expect(patch.body.worker.environmentId).toBe(env2Id);
    expect(patch.body.worker.pendingRebuild).toBe(true);
    // The container still runs the environment it was built with (and its
    // live access level) until it is rebuilt.
    expect(patch.body.environment.id).toBe(envId);
    expect(patch.body.environment.platformAccess).toBe('owner');

    const info = await workerSelf(request, workerId, 'GET', '/info');
    expect(info.body.environmentId).toBe(envId);
    expect(info.body.platformAccess).toBe('owner');

    // Still `owner`, so the worker may switch back — which clears the pending
    // rebuild again (the stored settings match the container).
    const back = await workerSelf(request, workerId, 'PATCH', '/settings', { environmentId: envId });
    expect(back.status).toBe(200);
    expect(back.body.worker.environmentId).toBe(envId);
    expect(back.body.worker.pendingRebuild).toBe(false);
    expect((await getContainer(api, workerId))?.pendingRebuild).toBeFalsy();
  });

  test('POST /rebuild answers 202, the worker comes back and runs the live scripts', async ({ request }) => {
    const api = new ApiClient(request);
    const before = await getContainer(api, workerId);
    const prevStatus = await readBootStatus(request, workerId);

    const res = await workerSelf(request, workerId, 'POST', '/rebuild');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true, action: 'rebuild', workerId });

    // Polled from outside: the worker's own call can't survive its rebuild.
    await expect.poll(async () => {
      const c = await getContainer(api, workerId).catch(() => undefined);
      return c && c.status === 'running' && c.containerId && c.containerId !== before?.containerId;
    }, { timeout: 150_000, intervals: [2000] }).toBe(true);
    const status = await waitForWorkerReady(request, workerId, { previousStartedAt: prevStatus?.startedAt });
    expect(status.settingsSource).toBe('live');

    const after = await getContainer(api, workerId);
    expect(after?.pendingRebuild).toBeFalsy();
    expect(after?.environmentId).toBe(envId);

    // A fresh container: the setup script ran once, the init script runs in window 0.
    expect((await execOk(request, workerId, 'grep -c "^setup-42$" /tmp/t2-settings-marker')).trim()).toBe('1');
    await expect.poll(async () => (await api.captureTmuxWindow(workerId, 0)).body.content ?? '', { timeout: 20_000 })
      .toContain('T2_INIT_55');
  });

  test('POST /restart answers 202 and the boot runs again in the same container', async ({ request }) => {
    const api = new ApiClient(request);
    const before = await getContainer(api, workerId);
    const prevStatus = await readBootStatus(request, workerId);
    expect(prevStatus?.state).toBe('ready');

    const res = await workerSelf(request, workerId, 'POST', '/restart');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true, action: 'restart', workerId });

    await waitForWorkerReady(request, workerId, { previousStartedAt: prevStatus!.startedAt });
    const after = await getContainer(api, workerId);
    expect(after?.status).toBe('running');
    expect(after?.containerId).toBe(before?.containerId);
    // /tmp survives a restart, so the setup script's second run shows.
    expect((await execOk(request, workerId, 'grep -c "^setup-42$" /tmp/t2-settings-marker')).trim()).toBe('2');
  });
});
