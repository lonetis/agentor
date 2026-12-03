import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker,
  cleanupWorker,
  createTestEnvironment,
  cleanupEnvironment,
  uniquePort,
  waitForWorkerRunning,
} from '../helpers/worker-lifecycle';

/**
 * Rebuild = destroy + recreate the worker's container with the current image
 * and environment, keeping the worker (same UUID `id`, `containerName`), its
 * settings, volumes and mappings. One worker carries every setting so a single
 * rebuild checks that all of them survive.
 */
test.describe.serial('POST /api/containers/:id/rebuild', () => {
  test.setTimeout(240_000);

  let envId: string | undefined;
  let worker: { id: string; containerId: string; containerName: string; [k: string]: any };
  let current: { [k: string]: any };
  const stamp = Date.now();
  const displayName = `Rebuild-${stamp}`;
  const initScript = '#!/bin/bash\necho "rebuild-test"';
  const setupScript = 'echo "SETUP_RAN=$((40+2))" > /tmp/rebuild-setup';
  const mountTarget = `/mnt/rebuild-mount-${stamp}`;
  const port = uniquePort();

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request, { networkMode: 'full', setupScript: 'echo rebuild-env' })).id;
    worker = await createWorker(request, {
      displayName,
      environmentId: envId,
      initScript,
      setupScript,
      mounts: [{ source: '/tmp', target: mountTarget, readOnly: true }],
    });
    current = worker;
    const { status } = await new ApiClient(request).createPortMapping({
      externalPort: port, internalPort: 8080, type: 'localhost', workerId: worker.id,
    });
    expect(status).toBe(201);
  });

  test.afterAll(async ({ request }) => {
    await new ApiClient(request).deletePortMapping(port).catch(() => {});
    if (worker) await cleanupWorker(request, worker.id);
    await cleanupEnvironment(request, envId);
  });

  test('rebuilds a running worker: same worker, new Docker container, settings kept', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.rebuildContainer(worker.id);
    expect(status).toBe(200);

    // Worker identity is STABLE across rebuild — it's the same worker...
    expect(body.id).toBe(worker.id);
    expect(body.containerName).toBe(worker.containerName);
    // ...but the underlying Docker container is recreated.
    expect(body.containerId).toBeTruthy();
    expect(body.containerId).not.toBe(worker.containerId);
    expect(body.status).toBe('running');

    // Metadata and settings survive.
    expect(body).toMatchObject({
      displayName,
      createdAt: worker.createdAt,
      environmentId: envId,
      initScript,
      setupScript,
      sortOrder: worker.sortOrder,
    });
    expect(body.mounts).toEqual([{ source: '/tmp', target: mountTarget, readOnly: true }]);
    expect(body.pendingRebuild).toBeFalsy();
    // The environment config is re-resolved live, never snapshotted onto the worker.
    expect(body.networkMode).toBeUndefined();
    expect(body.exposeApis).toBeUndefined();
    expect(typeof body.imageName).toBe('string');
    expect(typeof body.imageId).toBe('string');

    // The list agrees.
    const { body: list } = await api.listContainers();
    const found = list.find((c: { id: string }) => c.id === worker.id);
    expect(found.containerId).toBe(body.containerId);
    current = body;
  });

  test('the rebuilt container runs with the bind mount live and its scripts applied', async ({ request }) => {
    // Regression: rebuild() once dropped host bind mounts while the metadata
    // still listed them — check the mount inside the new container.
    await waitForWorkerRunning(request, worker.id, 120_000);
    const api = new ApiClient(request);
    const { body } = await api.execCommand(worker.id, { command: `echo "MNT=$(grep -c '${mountTarget}' /proc/mounts)"` });
    expect(body.stdout).toBe('MNT=1\n');
    // The worker setup script ran again in the fresh container (computed value).
    await expect.poll(async () => (await api.execCommand(worker.id, { command: 'cat /tmp/rebuild-setup 2>/dev/null' })).body.stdout, {
      timeout: 90_000,
    }).toBe('SETUP_RAN=42\n');
  });

  test('port mappings survive the rebuild (keyed by containerName)', async ({ request }) => {
    const { body: mappings } = await new ApiClient(request).listPortMappings();
    const found = mappings.find((m: { externalPort: number }) => m.externalPort === port);
    expect(found).toBeTruthy();
    expect(found.workerId).toBe(worker.id);
    expect(found.containerName).toBe(worker.containerName);
    expect(found.internalPort).toBe(8080);
  });

  test('rebuilds a stopped worker into a running one', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.stopContainer(worker.id)).status).toBe(200);
    const { status, body } = await api.rebuildContainer(worker.id);
    expect(status).toBe(200);
    expect(body.id).toBe(worker.id);
    expect(body.containerId).not.toBe(current.containerId);
    expect(body.status).toBe('running');
    current = body;
    await waitForWorkerRunning(request, worker.id);
  });

  test('async rebuild answers 202 at once and refuses a concurrent rebuild with 409', async ({ request }) => {
    const api = new ApiClient(request);
    const before = current.containerId;
    const { status, body } = await api.rebuildContainerAsync(worker.id);
    expect(status).toBe(202);
    expect(body).toEqual({ accepted: true, id: worker.id });

    // While it runs, another rebuild (async or not) is refused.
    const second = await api.rebuildContainerAsync(worker.id);
    expect(second.status).toBe(409);

    // Poll the list until the new container runs.
    await expect.poll(async () => {
      const { body: list } = await api.listContainers();
      const found = list.find((c: { id: string }) => c.id === worker.id);
      return found && found.status === 'running' && found.containerId && found.containerId !== before;
    }, { timeout: 120_000, intervals: [1000, 2000] }).toBe(true);

    const { body: list } = await api.listContainers();
    current = list.find((c: { id: string }) => c.id === worker.id);
    expect(current.displayName).toBe(displayName);
  });

  test('rebuilding a non-existent worker returns 404', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.rebuildContainer('non-existent-id')).status).toBe(404);
    expect((await api.rebuildContainerAsync('00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});
