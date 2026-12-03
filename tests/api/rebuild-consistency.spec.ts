import { test, expect, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { createLightEnvironment, deleteEnvironmentQuietly, execOk, waitForWorkerReady, workerSelf } from '../helpers/worker-exec';

/**
 * A worker's container and its stored settings stay consistent:
 *   - switching environments applies on rebuild: until then worker-self
 *     routes (platform access, exposed APIs, live settings) follow the
 *     environment the container was BUILT with;
 *   - `pendingRebuild` says whether the stored rebuild-tier settings differ
 *     from the container — reverting an edit clears it;
 *   - settings saved while a rebuild runs are kept, and the flag stays set when
 *     the new container was built without them;
 *   - a container removed outside Agentor leaves the worker listed (status
 *     `error`, no container) so it can be rebuilt.
 */

interface Worker { id: string; containerId: string; containerName: string; displayName: string; environmentId?: string; pendingRebuild?: boolean; status: string }

async function getWorker(ctx: APIRequestContext, id: string): Promise<Worker | undefined> {
  const { body } = await new ApiClient(ctx).listContainers();
  return (body as Worker[]).find((c) => c.id === id);
}

/** The environment id baked into the worker's container (`ENVIRONMENT` env JSON). */
async function bakedEnvironmentId(ctx: APIRequestContext, id: string): Promise<string> {
  return (await execOk(ctx, id, 'printenv ENVIRONMENT | jq -r .id')).trim();
}

test.describe.serial('Rebuild consistency', () => {
  test.describe.configure({ timeout: 240_000 });

  let envA: string;
  let envB: string;
  let workerId: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envA = (await createLightEnvironment(request, { name: `rc-a-${Date.now()}`, platformAccess: 'self' })).id;
    envB = (await createLightEnvironment(request, {
      name: `rc-b-${Date.now()}`,
      platformAccess: 'none',
      exposeApis: { usage: false },
    })).id;
    workerId = (await createWorker(request, { environmentId: envA })).id;
    await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envA);
    await deleteEnvironmentQuietly(request, envB);
  });

  test('a switched environment applies on rebuild: worker-self keeps the built one until then', async ({ request }) => {
    const api = new ApiClient(request);
    const patch = await api.updateContainerSettings(workerId, { environmentId: envB });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect(patch.body.pendingRebuild).toBe(true);

    const settings = await workerSelf(request, workerId, 'GET', '/settings');
    expect(settings.status).toBe(200);
    expect(settings.body.worker.environmentId).toBe(envB);
    expect(settings.body.worker.pendingRebuild).toBe(true);
    // Still running environment A: its access level and APIs apply.
    expect(settings.body.environment.id).toBe(envA);
    expect(settings.body.environment.platformAccess).toBe('self');
    const info = await workerSelf(request, workerId, 'GET', '/info');
    expect(info.body.environmentId).toBe(envA);
    expect(info.body.platformAccess).toBe('self');
    expect((await workerSelf(request, workerId, 'GET', '/usage')).status).toBe(200);
  });

  test('reverting a rebuild-tier edit clears pendingRebuild', async ({ request }) => {
    const api = new ApiClient(request);
    const back = await api.updateContainerSettings(workerId, { environmentId: envA });
    expect(back.status).toBe(200);
    expect(back.body.pendingRebuild).toBe(false);

    const added = await api.updateContainerSettings(workerId, { repos: [{ provider: 'github', url: 'octocat/Hello-World' }] });
    expect(added.body.pendingRebuild).toBe(true);
    const removed = await api.updateContainerSettings(workerId, { repos: [] });
    expect(removed.body.pendingRebuild).toBe(false);
    expect((await getWorker(request, workerId))?.pendingRebuild).toBeFalsy();
  });

  test('settings saved during a rebuild are kept; pendingRebuild matches the built container', async ({ request }) => {
    const api = new ApiClient(request);
    const before = await getWorker(request, workerId);
    const renamed = `rc-renamed-${Date.now()}`;

    const started = await api.rebuildContainerAsync(workerId);
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    // Lands while the rebuild stops / recreates the container.
    const patch = await api.updateContainerSettings(workerId, { displayName: renamed, environmentId: envB });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);

    await expect.poll(async () => {
      const w = await getWorker(request, workerId).catch(() => undefined);
      return !!w && w.status === 'running' && !!w.containerId && w.containerId !== before?.containerId;
    }, { timeout: 150_000, intervals: [1500] }).toBe(true);
    await waitForWorkerReady(request, workerId);

    const after = (await getWorker(request, workerId))!;
    // Nothing of the PATCH was lost …
    expect(after.displayName).toBe(renamed);
    expect(after.environmentId).toBe(envB);
    // … and the flag tells the truth about the container that was built.
    const baked = await bakedEnvironmentId(request, workerId);
    expect(after.pendingRebuild === true).toBe(baked !== envB);

    if (after.pendingRebuild) {
      const again = await api.rebuildContainer(workerId);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.pendingRebuild).toBe(false);
      await waitForWorkerReady(request, workerId);
    }
    expect(await bakedEnvironmentId(request, workerId)).toBe(envB);
  });

  test('after the rebuild, worker-self follows the new environment', async ({ request }) => {
    const settings = await workerSelf(request, workerId, 'GET', '/settings');
    expect(settings.status).toBe(200);
    expect(settings.body.environment.id).toBe(envB);
    expect(settings.body.environment.platformAccess).toBe('none');
    expect(settings.body.worker.pendingRebuild).toBe(false);
    expect((await workerSelf(request, workerId, 'GET', '/usage')).status).toBe(403);
  });
});

test.describe('Container removed outside Agentor', () => {
  test('the worker stays listed without a container and a rebuild recreates it', async ({ request }) => {
    test.setTimeout(240_000);
    const docker = (...args: string[]): string | null => {
      try {
        return execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {
        return null;
      }
    };
    test.skip(docker('version', '--format', '{{.Server.Version}}') === null, 'docker CLI not available to the test runner');

    const api = new ApiClient(request);
    const envId = (await createLightEnvironment(request, { name: `rc-gone-${Date.now()}` })).id;
    const worker = await createWorker(request, { environmentId: envId });
    try {
      expect(docker('rm', '-f', worker.containerName)).not.toBeNull();

      // The next list notices: listed, status error, no container.
      await expect.poll(async () => {
        const w = await getWorker(request, worker.id);
        return w ? `${w.status}:${w.containerId}` : 'missing';
      }, { timeout: 30_000, intervals: [1000] }).toBe('error:');

      const rebuilt = await api.rebuildContainer(worker.id);
      expect(rebuilt.status, JSON.stringify(rebuilt.body)).toBe(200);
      expect(rebuilt.body.containerId).toBeTruthy();
      expect(rebuilt.body.status).toBe('running');
    } finally {
      await cleanupWorker(request, worker.id);
      await deleteEnvironmentQuietly(request, envId);
    }
  });
});
