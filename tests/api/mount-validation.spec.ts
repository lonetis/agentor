import { test, expect, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';

// Host bind mounts: paths are POSIX-normalized before they are checked, the
// Docker socket / runtime state, the kernel interfaces and the orchestrator's
// data directory (in the container AND on the host) are off limits together
// with every parent directory, and only admins may set mounts unless the
// server sets ALLOW_USER_HOST_MOUNTS=true (the test stack does not).

/** The host path behind the orchestrator's /data mount, or null without docker access. */
function hostDataPath(): string | null {
  try {
    const raw = execFileSync('docker', ['inspect', '--format', '{{json .Mounts}}', 'agentor-orchestrator'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const data = (JSON.parse(raw) as { Destination: string; Source: string }[]).find((m) => m.Destination === '/data');
    return data?.Source || null;
  } catch {
    return null;
  }
}

async function rejected(api: ApiClient, mounts: Array<Record<string, unknown>>): Promise<string> {
  const { status, body } = await api.createContainer({ displayName: `mnt-${Date.now()}`, mounts });
  expect(status, `${JSON.stringify(mounts)} -> ${JSON.stringify(body)}`).toBe(400);
  return body.statusMessage as string;
}

test.describe('Host bind mount validation (admin)', () => {
  test('spellings of the Docker socket and its parent directories are refused', async ({ request }) => {
    const api = new ApiClient(request);
    for (const source of ['/var//run/docker.sock', '/var/run/./docker.sock', '/var/run/', '/var/run', '/run', '/var', '/']) {
      expect(await rejected(api, [{ source, target: '/mnt/x' }])).toMatch(/not allowed/);
    }
    expect(await rejected(api, [{ source: '/var//run/docker.sock', target: '/mnt/x' }])).toContain('Docker socket');
  });

  test('container runtime state and kernel interfaces are refused', async ({ request }) => {
    const api = new ApiClient(request);
    for (const source of ['/var/lib/docker', '/var/lib/docker/volumes/x/_data', '/var/lib', '/run/containerd', '/proc', '/sys/kernel', '/dev']) {
      expect(await rejected(api, [{ source, target: '/mnt/x' }])).toMatch(/not allowed/);
    }
  });

  test('relative paths, ".." segments and a / target are refused', async ({ request }) => {
    const api = new ApiClient(request);
    expect(await rejected(api, [{ source: 'tmp/x', target: '/mnt/x' }])).toContain('absolute host path');
    expect(await rejected(api, [{ source: '/tmp', target: 'mnt/x' }])).toContain('absolute path inside the worker');
    expect(await rejected(api, [{ source: '/tmp/../var/run', target: '/mnt/x' }])).toContain('..');
    expect(await rejected(api, [{ source: '/tmp', target: '/mnt/../etc' }])).toContain('..');
    expect(await rejected(api, [{ source: '/tmp', target: '/' }])).toContain('target must not be /');
  });

  test('the orchestrator data directory is refused by its host path, below it and above it', async ({ request }) => {
    const host = hostDataPath();
    test.skip(!host, 'needs docker access to the orchestrator container');
    const api = new ApiClient(request);
    const parent = host!.split('/').slice(0, -1).join('/') || '/';
    for (const source of [host!, `${host}/users`, `${host}//auth.secret`, parent]) {
      expect(await rejected(api, [{ source, target: '/mnt/x' }])).toMatch(/not allowed/);
    }
    // The in-container data dir stays refused too.
    expect(await rejected(api, [{ source: '/data/users', target: '/mnt/x' }])).toContain('data directory');
  });
});

test.describe.serial('Host bind mounts: who may set them', () => {
  test.setTimeout(240_000);

  let user: CreatedUser;
  let userCtx: APIRequestContext;
  let userApi: ApiClient;
  let adminEnvId: string | undefined;
  let userEnvId: string | undefined;
  let adminWorkerId = '';
  let userWorkerId = '';

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    user = await createTestUser('Mount Rules');
    userCtx = await signedInContext(user.email, user.password);
    userApi = new ApiClient(userCtx);
    adminEnvId = (await createTestEnvironment(request)).id;
    userEnvId = (await createTestEnvironment(userCtx)).id;
    adminWorkerId = (await createWorker(request, { environmentId: adminEnvId })).id;
    userWorkerId = (await createWorker(userCtx, { environmentId: userEnvId })).id;
  });

  test.afterAll(async ({ request }) => {
    if (adminWorkerId) await cleanupWorker(request, adminWorkerId);
    if (userWorkerId) await cleanupWorker(request, userWorkerId);
    await cleanupEnvironment(request, adminEnvId);
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('an admin\'s mounts are stored normalized', async ({ request }) => {
    const { status, body } = await new ApiClient(request).updateContainerSettings(adminWorkerId, {
      mounts: [{ source: '/tmp//agentor-mnt/', target: '/mnt/mv/./x/', readOnly: true }],
    });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.mounts).toEqual([{ source: '/tmp/agentor-mnt', target: '/mnt/mv/x', readOnly: true }]);
    expect(body.pendingRebuild).toBe(true);
  });

  test('a regular user cannot create a worker with host mounts', async () => {
    const { status, body } = await userApi.createContainer({
      displayName: `mnt-user-${Date.now()}`, environmentId: userEnvId, mounts: [{ source: '/tmp', target: '/mnt/t' }],
    });
    expect(status).toBe(403);
    expect(body.statusMessage).toContain('ALLOW_USER_HOST_MOUNTS');
  });

  test('a regular user cannot add mounts to their worker', async () => {
    const { status, body } = await userApi.updateContainerSettings(userWorkerId, { mounts: [{ source: '/tmp', target: '/mnt/t' }] });
    expect(status).toBe(403);
    expect(body.statusMessage).toContain('ALLOW_USER_HOST_MOUNTS');
  });

  test('mounts an admin set can be sent back unchanged, made read-only only by an admin, and removed by the user', async ({ request }) => {
    const admin = new ApiClient(request);
    const set = await admin.updateContainerSettings(userWorkerId, { mounts: [{ source: '/tmp', target: '/mnt/admin-set', readOnly: true }] });
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    // The Worker Settings form sends the whole list back with other edits.
    const roundTrip = await userApi.updateContainerSettings(userWorkerId, {
      displayName: `mnt-user-renamed-${Date.now()}`,
      mounts: [{ source: '/tmp/', target: '/mnt/admin-set', readOnly: true }],
    });
    expect(roundTrip.status, JSON.stringify(roundTrip.body)).toBe(200);

    // Making the mount writable is a new mount as far as permissions go.
    const writable = await userApi.updateContainerSettings(userWorkerId, { mounts: [{ source: '/tmp', target: '/mnt/admin-set' }] });
    expect(writable.status).toBe(403);

    const removed = await userApi.updateContainerSettings(userWorkerId, { mounts: [] });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.mounts ?? []).toEqual([]);
  });
});
