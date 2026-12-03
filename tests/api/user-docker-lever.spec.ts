import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerRunning } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { workerSelf } from '../helpers/worker-exec';

// Docker-in-Docker runs the worker as a privileged container, i.e. root on the
// host. Only admins can enable it for an environment (their own or the
// default), unless the server sets ALLOW_USER_DOCKER=true — the test stack
// does not. Regular users' environments default to Docker off, refuse
// `dockerEnabled: true`, and a worker acting as its (admin) owner counts as a
// regular user. Import bundles cannot grant it, nor host mounts.

/** A one-file-per-entry ustar archive (enough for an import bundle). */
function tar(entries: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

test.describe.serial('Docker-in-Docker is an admin decision', () => {
  let user: CreatedUser;
  let userCtx: APIRequestContext;
  let userApi: ApiClient;
  const userEnvIds: string[] = [];
  const adminEnvIds: string[] = [];
  let adminWorkerId = '';
  let importedWorkerId = '';

  test.beforeAll(async () => {
    user = await createTestUser('Docker Lever');
    userCtx = await signedInContext(user.email, user.password);
    userApi = new ApiClient(userCtx);
  });

  test.afterAll(async ({ request }) => {
    if (adminWorkerId) await cleanupWorker(request, adminWorkerId);
    if (importedWorkerId) await cleanupWorker(request, importedWorkerId);
    for (const id of adminEnvIds) await cleanupEnvironment(request, id);
    await userCtx?.dispose().catch(() => undefined);
    // Deleting the user also removes their environments.
    if (user) await deleteTestUser(user.id);
  });

  test('the settings report both levers off', async ({ request }) => {
    const { status, body } = await new ApiClient(request).getSettings();
    expect(status).toBe(200);
    const items = body.flatMap((s: { items: { key: string; value: unknown }[] }) => s.items);
    expect(items.find((i: { key: string }) => i.key === 'ALLOW_USER_DOCKER')?.value).toBe(false);
    expect(items.find((i: { key: string }) => i.key === 'ALLOW_USER_HOST_MOUNTS')?.value).toBe(false);
  });

  test('a regular user\'s new environment has Docker off and cannot turn it on', async () => {
    const created = await userApi.createEnvironment({ name: `lever-default-${Date.now()}` });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    userEnvIds.push(created.body.id);
    expect(created.body.dockerEnabled).toBe(false);

    const explicit = await userApi.createEnvironment({ name: `lever-on-${Date.now()}`, dockerEnabled: true });
    expect(explicit.status).toBe(403);
    expect(explicit.body.statusMessage).toContain('ALLOW_USER_DOCKER');

    const enable = await userApi.updateEnvironment(created.body.id, { dockerEnabled: true });
    expect(enable.status).toBe(403);
    expect(enable.body.statusMessage).toContain('privileged');

    // Everything else, Docker off included, stays editable.
    const edit = await userApi.updateEnvironment(created.body.id, { dockerEnabled: false, memoryLimit: '1g' });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body).toMatchObject({ dockerEnabled: false, memoryLimit: '1g' });
  });

  test('an admin cannot enable it in a regular user\'s environment, only in their own', async ({ request }) => {
    const admin = new ApiClient(request);
    const onUserEnv = await admin.updateEnvironment(userEnvIds[0]!, { dockerEnabled: true });
    expect(onUserEnv.status).toBe(403);

    const own = await admin.createEnvironment({ name: `lever-admin-${Date.now()}` });
    expect(own.status).toBe(201);
    adminEnvIds.push(own.body.id);
    expect(own.body.dockerEnabled).toBe(true);
  });

  test('a worker acting as its admin owner counts as a regular user', async ({ request }) => {
    test.setTimeout(180_000);
    const env = await createTestEnvironment(request, { platformAccess: 'owner' });
    adminEnvIds.push(env.id);
    adminWorkerId = (await createWorker(request, { environmentId: env.id })).id;

    const enable = await workerSelf(request, adminWorkerId, 'PUT', `/platform/environments/${env.id}`, { dockerEnabled: true });
    expect(enable.status, enable.text).toBe(403);

    const created = await workerSelf(request, adminWorkerId, 'POST', '/platform/environments', { name: `lever-from-worker-${Date.now()}` });
    expect(created.status, created.text).toBe(201);
    adminEnvIds.push(created.body.id);
    expect(created.body.dockerEnabled).toBe(false);
  });

  test('a bundle imported by a regular user cannot grant Docker-in-Docker or host mounts', async () => {
    // The embedded environment predates platformAccess and blocks the network:
    // the upgrade rule makes it 'self', not 'owner' (a restricted setup must
    // not start acting as its owner).
    test.setTimeout(180_000);
    const envName = `lever-import-${Date.now()}`;
    const manifest = {
      version: 1,
      exportedAt: new Date().toISOString(),
      source: { id: 'x', displayName: 'crafted', containerName: 'x', imageName: 'x' },
      worker: { displayName: 'crafted', repos: [], mounts: [{ source: '/tmp', target: '/mnt/from-bundle' }], initScript: '' },
      environment: { id: 'foreign', name: envName, builtIn: false, userId: 'someone-else', dockerEnabled: true, networkMode: 'block' },
      portMappings: [],
      domainMappings: [],
      contents: { rootfs: false, workspace: false, agents: false },
    };
    const { status, body } = await userApi.importWorker(tar({ 'manifest.json': JSON.stringify(manifest) }), `lever-imported-${Date.now()}`);
    expect(status, JSON.stringify(body)).toBe(201);
    importedWorkerId = body.id;
    expect(body.mounts ?? []).toEqual([]);

    const env = (await userApi.listEnvironments()).body.find((e: { name: string }) => e.name === envName);
    expect(env, 'the bundle environment is recreated for the importer').toBeTruthy();
    expect(env.userId).toBe(user.id);
    expect(env.dockerEnabled).toBe(false);
    expect(env.platformAccess).toBe('self');
    expect(body.environmentId).toBe(env.id);

    await waitForWorkerRunning(userCtx, importedWorkerId, 90_000);
  });
});
