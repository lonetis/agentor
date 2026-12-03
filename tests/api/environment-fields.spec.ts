import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';

/**
 * Environment fields added with the platform overhaul — `initScript` (the
 * command run in tmux window 0 of every worker of the environment) and
 * `platformAccess` (`none` | `self` | `owner`: what workers may change on the
 * platform) — plus the single input parser behind POST and PUT: validation
 * (400 per invalid field) and normalization (trimmed names, deduplicated
 * domains, merged exposeApis flags, removed and read-only keys ignored).
 * Every test cleans up the environments it creates.
 */

type Env = Record<string, any> & { id: string };

const created: string[] = [];

async function createEnv(request: APIRequestContext, data: Record<string, unknown>) {
  const res = await request.post('/api/environments', { data });
  const body = await res.json().catch(() => ({}));
  if (res.status() === 201 && body.id) created.push(body.id);
  return { status: res.status(), body: body as Env };
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

test.afterAll(async ({ request }) => {
  for (const id of created) await request.delete(`/api/environments/${id}`).catch(() => undefined);
});

test.describe('Environment initScript and platformAccess', () => {
  test('new environments default to platform access owner and empty scripts', async ({ request }) => {
    const { status, body } = await createEnv(request, { name: uniqueName('defaults') });
    expect(status).toBe(201);
    expect(body.platformAccess).toBe('owner');
    expect(body.initScript).toBe('');
    expect(body.setupScript).toBe('');
    expect(body.exposeApis).toEqual({ portMappings: true, domainMappings: true, usage: true });
    expect(body.enabledGitProviderIds).toBeNull();
    expect(body.builtIn).toBe(false);
    // Removed with the capability / instruction system.
    expect(body).not.toHaveProperty('enabledCapabilityIds');
    expect(body).not.toHaveProperty('enabledInstructionIds');
  });

  test('initScript, setupScript and platformAccess are stored and returned everywhere', async ({ request }) => {
    const initScript = 'cd /workspace && npm run dev';
    const setupScript = 'sudo apt-get install -y jq';
    const { status, body } = await createEnv(request, { name: uniqueName('scripts'), initScript, setupScript, platformAccess: 'self' });
    expect(status).toBe(201);
    expect(body).toEqual(expect.objectContaining({ initScript, setupScript, platformAccess: 'self' }));

    const fetched = (await (await request.get(`/api/environments/${body.id}`)).json()) as Env;
    expect(fetched).toEqual(expect.objectContaining({ initScript, setupScript, platformAccess: 'self' }));
    const listed = ((await (await request.get('/api/environments')).json()) as Env[]).find((e) => e.id === body.id);
    expect(listed).toEqual(expect.objectContaining({ initScript, setupScript, platformAccess: 'self' }));
  });

  test('platformAccess accepts exactly none, self and owner', async ({ request }) => {
    for (const level of ['none', 'self', 'owner']) {
      const { status, body } = await createEnv(request, { name: uniqueName(`pa-${level}`), platformAccess: level });
      expect(status, level).toBe(201);
      expect(body.platformAccess).toBe(level);
    }
    for (const bad of ['admin', 'OWNER', '', 1, true, ['owner'], { level: 'owner' }]) {
      const res = await createEnv(request, { name: uniqueName('pa-bad'), platformAccess: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // null counts as "not given" → the default.
    const nulled = await createEnv(request, { name: uniqueName('pa-null'), platformAccess: null });
    expect(nulled.status).toBe(201);
    expect(nulled.body.platformAccess).toBe('owner');
  });

  test('scripts must be strings of at most 64 KiB', async ({ request }) => {
    for (const [field, value] of [
      ['initScript', 42],
      ['initScript', ['echo hi']],
      ['initScript', { cmd: 'echo' }],
      ['setupScript', 42],
      ['initScript', 'x'.repeat(64 * 1024 + 1)],
      ['setupScript', 'x'.repeat(64 * 1024 + 1)],
    ] as const) {
      const res = await createEnv(request, { name: uniqueName('script-bad'), [field]: value });
      expect(res.status, `${field}=${typeof value === 'string' ? `${value.length} chars` : JSON.stringify(value)}`).toBe(400);
    }
    const max = await createEnv(request, { name: uniqueName('script-max'), initScript: 'x'.repeat(64 * 1024) });
    expect(max.status).toBe(201);
    expect(max.body.initScript.length).toBe(64 * 1024);
  });

  test('PUT changes the fields it is given and leaves the others alone', async ({ request }) => {
    const { body: env } = await createEnv(request, { name: uniqueName('put'), initScript: 'echo one', platformAccess: 'self' });

    const access = await request.put(`/api/environments/${env.id}`, { data: { platformAccess: 'none' } });
    expect(access.status()).toBe(200);
    expect(await access.json()).toEqual(expect.objectContaining({ platformAccess: 'none', initScript: 'echo one' }));

    const script = await request.put(`/api/environments/${env.id}`, { data: { initScript: 'echo two' } });
    expect(script.status()).toBe(200);
    expect(await script.json()).toEqual(expect.objectContaining({ platformAccess: 'none', initScript: 'echo two' }));

    expect((await request.put(`/api/environments/${env.id}`, { data: { platformAccess: 'bogus' } })).status()).toBe(400);
    expect((await request.put(`/api/environments/${env.id}`, { data: { initScript: 7 } })).status()).toBe(400);
    const unchanged = (await (await request.get(`/api/environments/${env.id}`)).json()) as Env;
    expect(unchanged).toEqual(expect.objectContaining({ platformAccess: 'none', initScript: 'echo two' }));

    const cleared = await request.put(`/api/environments/${env.id}`, { data: { initScript: '' } });
    expect((await cleared.json()).initScript).toBe('');
  });
});

test.describe('Environment input normalization and validation', () => {
  test('names are trimmed, domains deduplicated, exposeApis merged, read-only and removed keys ignored', async ({ request }) => {
    const me = (await new ApiClient(request).getCurrentUser()).body;
    const name = uniqueName('norm');
    const { status, body } = await createEnv(request, {
      name: `   ${name}   `,
      networkMode: 'custom',
      allowedDomains: [' a.example.com ', 'a.example.com', '*.b.example.com', '', '  '],
      exposeApis: { usage: false },
      memoryLimit: ' 512m ',
      enabledCapabilityIds: ['some-capability'],
      enabledInstructionIds: null,
      builtIn: true,
      userId: 'someone-else',
      id: 'chosen-id',
    });
    expect(status).toBe(201);
    expect(body.name).toBe(name);
    expect(body.allowedDomains).toEqual(['a.example.com', '*.b.example.com']);
    expect(body.exposeApis).toEqual({ portMappings: true, domainMappings: true, usage: false });
    expect(body.memoryLimit).toBe('512m');
    expect(body.builtIn).toBe(false);
    expect(body.userId).toBe(me.id);
    expect(body.id).not.toBe('chosen-id');
    expect(body).not.toHaveProperty('enabledCapabilityIds');
    expect(body).not.toHaveProperty('enabledInstructionIds');

    // A partial exposeApis on PUT merges onto the stored flags.
    const put = await request.put(`/api/environments/${body.id}`, { data: { exposeApis: { portMappings: false } } });
    expect(put.status()).toBe(200);
    expect((await put.json()).exposeApis).toEqual({ portMappings: false, domainMappings: true, usage: false });

    // A fetched environment can be sent back as is.
    const fetched = (await (await request.get(`/api/environments/${body.id}`)).json()) as Env;
    const roundTrip = await request.put(`/api/environments/${body.id}`, { data: fetched });
    expect(roundTrip.status()).toBe(200);
    const after = (await roundTrip.json()) as Env;
    expect({ ...after, updatedAt: undefined }).toEqual({ ...fetched, updatedAt: undefined });
  });

  test('invalid field values are 400', async ({ request }) => {
    const cases: Array<Record<string, unknown>> = [
      { memoryLimit: 'lots' },
      { memoryLimit: 512 },
      { cpuLimit: -1 },
      { cpuLimit: '2' },
      { networkMode: 'bogus' },
      { allowedDomains: 'a.example.com' },
      { allowedDomains: ['bad domain'] },
      { allowedDomains: ['https://a.example.com/path'] },
      { allowedDomains: [5] },
      { dockerEnabled: 'yes' },
      { includePackageManagerDomains: 1 },
      { exposeApis: { everything: true } },
      { exposeApis: { usage: 'no' } },
      { exposeApis: [] },
      { envVars: 5 },
      { enabledGitProviderIds: 'github' },
      { name: 'x'.repeat(101) },
      { name: '   ' },
      { name: 42 },
    ];
    for (const data of cases) {
      const res = await createEnv(request, { name: uniqueName('invalid'), ...data });
      expect(res.status, JSON.stringify(data).slice(0, 80)).toBe(400);
    }
    // A missing name and a body that is not an object.
    expect((await createEnv(request, { networkMode: 'full' })).status).toBe(400);
    expect((await request.post('/api/environments', { data: ['not', 'an', 'object'] })).status()).toBe(400);
    // Valid edge values.
    expect((await createEnv(request, { name: uniqueName('valid-edge'), memoryLimit: '', cpuLimit: 0, allowedDomains: [] })).status).toBe(201);
  });
});

test.describe('Environment ownership', () => {
  let user: CreatedUser | undefined;
  let userCtx: APIRequestContext;

  test.beforeAll(async () => {
    user = await createTestUser('Env Ownership');
    userCtx = await signedInContext(user.email, user.password);
  });

  test.afterAll(async () => {
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('a user can neither read, change nor build workers on another user\'s environment', async ({ request }) => {
    const { body: adminEnv } = await createEnv(request, { name: uniqueName('admin-owned'), dockerEnabled: false });

    expect((await userCtx.get(`/api/environments/${adminEnv.id}`)).status()).toBe(403);
    expect((await userCtx.put(`/api/environments/${adminEnv.id}`, { data: { platformAccess: 'none' } })).status()).toBe(403);
    expect((await userCtx.delete(`/api/environments/${adminEnv.id}`)).status()).toBe(403);
    const userList = (await (await userCtx.get('/api/environments')).json()) as Env[];
    expect(userList.map((e) => e.id)).not.toContain(adminEnv.id);

    const api = new ApiClient(userCtx);
    const foreign = await api.createContainer({ displayName: uniqueName('foreign-env'), environmentId: adminEnv.id });
    expect(foreign.status).toBe(403);
    const unknown = await api.createContainer({ displayName: uniqueName('unknown-env'), environmentId: '00000000-0000-4000-8000-000000000000' });
    expect(unknown.status).toBe(400);
    // Neither request created a worker.
    expect((await api.listContainers()).body).toEqual([]);
  });
});
