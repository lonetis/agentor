import { test, expect, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { cleanupWorker, uniquePort, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment } from '../helpers/worker-exec';

/**
 * Deleting a user removes everything they had running: their worker
 * containers (with volumes), archived workers, port / domain mappings (Traefik
 * stops routing them) and custom environments — by the time
 * `DELETE /api/users/:id` answers, not at the next periodic orphan sweep.
 * Previously only the store files went away, and the containers kept running
 * with the deleted user's API keys and tokens.
 */

/** The docker CLI of the test runner (talks to the stack's daemon), if usable. */
function docker(...args: string[]): string | null {
  try {
    return execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

test.describe.serial('Deleting a user removes their workers', () => {
  test.describe.configure({ timeout: 240_000 });

  let user: CreatedUser | undefined;
  let userCtx: APIRequestContext;
  let envId: string;
  let running: { id: string; containerName: string };
  let archived: { id: string; containerName: string };
  let port: number;
  let deleted = false;

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    user = await createTestUser('Delete Cleanup');
    userCtx = await signedInContext(user.email, user.password);
    envId = (await createLightEnvironment(userCtx, { name: `delete-cleanup-${Date.now()}` })).id;
    const api = new ApiClient(userCtx);
    const a = await api.createContainer({ displayName: `del-running-${Date.now()}`, environmentId: envId });
    const b = await api.createContainer({ displayName: `del-archived-${Date.now()}`, environmentId: envId });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    running = a.body;
    archived = b.body;
    await Promise.all([waitForWorkerRunning(userCtx, running.id), waitForWorkerRunning(userCtx, archived.id)]);
    port = uniquePort();
    const pm = await api.createPortMapping({ externalPort: port, internalPort: 8080, type: 'localhost', workerId: running.id });
    expect(pm.status, JSON.stringify(pm.body)).toBe(201);
    expect((await api.archiveContainer(archived.id)).status).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    if (!deleted) {
      if (running) await cleanupWorker(userCtx, running.id);
      if (archived) await new ApiClient(userCtx).deleteArchivedWorker(archived.id).catch(() => undefined);
      await new ApiClient(request).deletePortMapping(port).catch(() => undefined);
    }
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('DELETE /api/users/:id removes containers, archived workers, mappings and environments', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await request.delete(`${api.baseUrl}/api/users/${user!.id}`, { timeout: 180_000 });
    expect(res.status(), await res.text()).toBe(200);
    deleted = true;

    const { body: containers } = await api.listContainers();
    expect((containers as Array<{ id: string }>).map((c) => c.id)).not.toContain(running.id);
    const { body: archivedList } = await api.listArchived();
    expect((archivedList as Array<{ id: string }>).map((w) => w.id)).not.toContain(archived.id);
    const { body: mappings } = await api.listPortMappings();
    expect((mappings as Array<{ externalPort: number }>).map((m) => m.externalPort)).not.toContain(port);
    const { body: envs } = await api.listEnvironments();
    expect((envs as Array<{ id: string }>).map((e) => e.id)).not.toContain(envId);

    // Docker side (when the runner can reach the stack's daemon): no container
    // left, and no volumes of either worker (volume storage mode).
    const listed = docker('ps', '-aq', '--filter', `label=agentor.id=${running.id}`);
    test.skip(listed === null, 'docker CLI not available to the test runner');
    expect(listed).toBe('');
    for (const name of [running.containerName, archived.containerName]) {
      expect(docker('volume', 'ls', '-q', '--filter', `name=${name}`)).toBe('');
    }
  });
});
