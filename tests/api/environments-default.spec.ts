import { test, expect, type APIRequestContext } from '@playwright/test';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment, deleteEnvironmentQuietly } from '../helpers/worker-exec';

/**
 * The built-in default environment: global (visible to every user), editable
 * by admins only, never deletable, and resettable to its shipped definition
 * (`POST /api/environments/:id/reset`).
 *
 * Nearly every other spec creates workers on this environment in parallel, so
 * the edits here touch only `envVars` (a uniquely named variable — never the
 * scripts, network or name, which other workers would pick up), and the
 * original values are restored at the end.
 */

/** `orchestrator/server/built-in/environments/default.json`. */
const SHIPPED = {
  cpuLimit: 0,
  memoryLimit: '',
  networkMode: 'full',
  allowedDomains: [],
  includePackageManagerDomains: false,
  dockerEnabled: true,
  envVars: '',
  setupScript: '',
  initScript: '',
  exposeApis: { portMappings: true, domainMappings: true, usage: true },
  platformAccess: 'owner',
  enabledGitProviderIds: null,
};

const EDITABLE_FIELDS = [
  'name', 'cpuLimit', 'memoryLimit', 'networkMode', 'allowedDomains', 'includePackageManagerDomains',
  'dockerEnabled', 'envVars', 'setupScript', 'initScript', 'exposeApis', 'platformAccess', 'enabledGitProviderIds',
] as const;

type Env = Record<string, any> & { id: string };

function editable(env: Env): Record<string, unknown> {
  return Object.fromEntries(EDITABLE_FIELDS.map((k) => [k, env[k]]));
}

test.describe.serial('Default environment', () => {
  let user: CreatedUser | undefined;
  let userCtx: APIRequestContext;
  let original: Env;

  async function getDefault(ctx: APIRequestContext): Promise<Env> {
    const res = await ctx.get(`/api/environments/${original.id}`);
    expect(res.status()).toBe(200);
    return res.json();
  }

  test.beforeAll(async ({ request }) => {
    const list = (await (await request.get('/api/environments')).json()) as Env[];
    const builtIns = list.filter((e) => e.builtIn);
    expect(builtIns).toHaveLength(1);
    original = builtIns[0]!;
    user = await createTestUser('Default Env');
    userCtx = await signedInContext(user.email, user.password);
  });

  test.afterAll(async ({ request }) => {
    // Put back whatever the default looked like before this file ran.
    const current = (await (await request.get(`/api/environments/${original.id}`)).json()) as Env;
    if (JSON.stringify(editable(current)) !== JSON.stringify(editable(original))) {
      await request.put(`/api/environments/${original.id}`, { data: editable(original) });
    }
    await userCtx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('exactly one built-in default exists and every user sees it', async () => {
    expect(original.userId).toBeNull();
    expect(original.platformAccess).toBe('owner');
    expect(typeof original.initScript).toBe('string');
    const userList = (await (await userCtx.get('/api/environments')).json()) as Env[];
    const seen = userList.filter((e) => e.builtIn);
    expect(seen.map((e) => e.id)).toEqual([original.id]);
    expect((await userCtx.get(`/api/environments/${original.id}`)).status()).toBe(200);
  });

  test('regular users cannot edit, reset or delete it', async ({ request }) => {
    expect((await userCtx.put(`/api/environments/${original.id}`, { data: { envVars: 'HACKED=1' } })).status()).toBe(403);
    // Authorization comes before validation: no hints from validation errors.
    expect((await userCtx.put(`/api/environments/${original.id}`, { data: { networkMode: 'bogus' } })).status()).toBe(403);
    expect((await userCtx.post(`/api/environments/${original.id}/reset`)).status()).toBe(403);
    expect((await userCtx.delete(`/api/environments/${original.id}`)).status()).toBe(400);
    expect(editable(await getDefault(request))).toEqual(editable(original));
  });

  test('admins cannot delete it either; invalid edits are 400 and change nothing', async ({ request }) => {
    const del = await request.delete(`/api/environments/${original.id}`);
    expect(del.status()).toBe(400);
    for (const data of [
      { networkMode: 'bogus' },
      { platformAccess: 'root' },
      { initScript: 5 },
      { memoryLimit: 'lots' },
      { exposeApis: { everything: true } },
    ]) {
      expect((await request.put(`/api/environments/${original.id}`, { data })).status(), JSON.stringify(data)).toBe(400);
    }
    expect(editable(await getDefault(request))).toEqual(editable(original));
  });

  test('admins edit it in place: id, createdAt, name and the built-in flag are kept', async ({ request }) => {
    const mark = `AGENTOR_T2_DEFAULT_ENV_EDIT=${Date.now()}`;
    const res = await request.put(`/api/environments/${original.id}`, { data: { envVars: mark } });
    expect(res.status()).toBe(200);
    const updated = (await res.json()) as Env;
    expect(updated.id).toBe(original.id);
    expect(updated.createdAt).toBe(original.createdAt);
    expect(updated.builtIn).toBe(true);
    expect(updated.userId).toBeNull();
    expect(updated.name).toBe(original.name);
    expect(updated.envVars).toBe(mark);
    expect(updated.platformAccess).toBe(original.platformAccess);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(original.updatedAt));

    const fetched = await getDefault(request);
    expect(fetched.envVars).toBe(mark);
    // A regular user sees the admin's edit.
    expect((await getDefault(userCtx)).envVars).toBe(mark);
  });

  test('reset restores the shipped definition and keeps id and createdAt', async ({ request }) => {
    const res = await request.post(`/api/environments/${original.id}/reset`);
    expect(res.status()).toBe(200);
    const reset = (await res.json()) as Env;
    expect(reset).toEqual(expect.objectContaining(SHIPPED));
    expect(reset.id).toBe(original.id);
    expect(reset.createdAt).toBe(original.createdAt);
    expect(reset.builtIn).toBe(true);
    expect(reset.userId).toBeNull();
    expect((await getDefault(request)).envVars).toBe('');
  });

  test('reset only exists for the built-in default', async ({ request }) => {
    const custom = await createLightEnvironment(request, { name: `reset-custom-${Date.now()}` });
    try {
      expect((await request.post(`/api/environments/${custom.id}/reset`)).status()).toBe(400);
    } finally {
      await deleteEnvironmentQuietly(request, custom.id);
    }
    expect((await request.post('/api/environments/00000000-0000-4000-8000-000000000000/reset')).status()).toBe(404);
  });
});
