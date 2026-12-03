import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createTestUser, deleteTestUser, type CreatedUser } from '../helpers/test-users';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

const UNAUTH_OPTS = {
  baseURL: BASE_URL,
  extraHTTPHeaders: { Origin: BASE_URL },
  storageState: { cookies: [], origins: [] },
};

async function signedInContext(user: CreatedUser): Promise<APIRequestContext> {
  const ctx = await playwrightRequest.newContext(UNAUTH_OPTS);
  const api = new ApiClient(ctx);
  const signIn = await api.signInEmail(user.email, user.password);
  if (signIn.status !== 200) {
    await ctx.dispose();
    throw new Error(`Failed to sign in ${user.email}: ${signIn.status}`);
  }
  return ctx;
}

/**
 * Regression coverage for per-user resource ownership across every resource
 * type the orchestrator exposes. Regular users must see only their own
 * resources + built-in/global rows; admins see everything.
 *
 * These tests use two users (alice, bob) and verify that each user's
 * resources do not leak into the other's list responses.
 */
test.describe.serial('Resource ownership per user', () => {
  let alice: CreatedUser;
  let bob: CreatedUser;
  let aliceCtx: APIRequestContext;
  let bobCtx: APIRequestContext;

  test.beforeAll(async () => {
    alice = await createTestUser('Alice Owner');
    bob = await createTestUser('Bob Owner');
    aliceCtx = await signedInContext(alice);
    bobCtx = await signedInContext(bob);
  });

  test.afterAll(async () => {
    await aliceCtx?.dispose();
    await bobCtx?.dispose();
    if (alice) await deleteTestUser(alice.id);
    if (bob) await deleteTestUser(bob.id);
  });

  test('environments: user-created environment is not visible to other users', async () => {
    const createRes = await aliceCtx.post('/api/environments', {
      data: { name: `alice-env-${Date.now()}` },
    });
    expect(createRes.status()).toBe(201);
    const env = await createRes.json();
    const envId = env?.id;
    expect(envId).toBeTruthy();

    // Alice sees her env
    const aliceList = await (await aliceCtx.get('/api/environments')).json();
    const aliceHas = aliceList.some((e: any) => e.id === envId);
    expect(aliceHas).toBe(true);

    // Bob does NOT see alice's env
    const bobList = await (await bobCtx.get('/api/environments')).json();
    const bobHas = bobList.some((e: any) => e.id === envId);
    expect(bobHas).toBe(false);

    // Bob cannot read it directly
    const bobGet = await bobCtx.get(`/api/environments/${envId}`);
    expect(bobGet.status()).toBe(403);

    // Bob cannot delete it
    const bobDel = await bobCtx.delete(`/api/environments/${envId}`);
    expect(bobDel.status()).toBe(403);

    // Alice can delete it
    const aliceDel = await aliceCtx.delete(`/api/environments/${envId}`);
    expect(aliceDel.status()).toBe(200);
  });

  test('ssh keys: a user\'s SSH keys are invisible and untouchable for other users', async () => {
    const createRes = await aliceCtx.post('/api/account/ssh-keys', { data: { name: `alice-key-${Date.now()}` } });
    expect(createRes.status()).toBe(201);
    const key = await createRes.json();
    expect(key.id).toBeTruthy();
    expect(key.privateKey).toBeUndefined();

    try {
      const bobList = await (await bobCtx.get('/api/account/ssh-keys')).json();
      expect(bobList.some((k: any) => k.id === key.id)).toBe(false);

      // Account SSH key routes are per user — another user's id does not exist for bob.
      expect((await bobCtx.patch(`/api/account/ssh-keys/${key.id}`, { data: { name: 'stolen' } })).status()).toBe(404);
      expect((await bobCtx.delete(`/api/account/ssh-keys/${key.id}`)).status()).toBe(404);

      // Bob cannot attach alice's key to a worker either (no container is created).
      const create = await bobCtx.post('/api/containers', { data: { displayName: `bob-steal-${Date.now()}`, sshKeyIds: [key.id] } });
      expect(create.status()).toBe(400);
    } finally {
      expect((await aliceCtx.delete(`/api/account/ssh-keys/${key.id}`)).status()).toBe(200);
    }
  });

  test('environments: another user\'s environment cannot be used for a worker', async () => {
    const createRes = await aliceCtx.post('/api/environments', { data: { name: `alice-private-${Date.now()}` } });
    expect(createRes.status()).toBe(201);
    const env = await createRes.json();
    try {
      // Rejected before any container is created.
      const create = await bobCtx.post('/api/containers', { data: { displayName: `bob-borrow-${Date.now()}`, environmentId: env.id } });
      expect(create.status()).toBe(403);
      const bobWorkers = await (await bobCtx.get('/api/containers')).json();
      expect(bobWorkers).toEqual([]);
    } finally {
      await aliceCtx.delete(`/api/environments/${env.id}`);
    }
  });

  test('the built-in default environment is visible to every user', async () => {
    const aliceEnvs = await (await aliceCtx.get('/api/environments')).json();
    const bobEnvs = await (await bobCtx.get('/api/environments')).json();
    const aliceBuiltIns = aliceEnvs.filter((e: any) => e.builtIn).map((e: any) => e.id).sort();
    const bobBuiltIns = bobEnvs.filter((e: any) => e.builtIn).map((e: any) => e.id).sort();
    expect(aliceBuiltIns).toEqual(bobBuiltIns);
    // Exactly one built-in: the global default (userId null).
    expect(aliceBuiltIns).toHaveLength(1);
    const builtIn = aliceEnvs.find((e: any) => e.builtIn);
    expect(builtIn.userId).toBeNull();
    expect((await bobCtx.get(`/api/environments/${builtIn.id}`)).status()).toBe(200);
  });

  test('the built-in default environment cannot be modified by regular users', async () => {
    const envs = await (await aliceCtx.get('/api/environments')).json();
    const builtIn = envs.find((e: any) => e.builtIn);
    expect(builtIn).toBeTruthy();

    // Only admins may edit or reset the default — regular users get 403.
    const update = await aliceCtx.put(`/api/environments/${builtIn.id}`, {
      data: { name: 'hijack-attempt' },
    });
    expect(update.status()).toBe(403);
    const reset = await aliceCtx.post(`/api/environments/${builtIn.id}/reset`);
    expect(reset.status()).toBe(403);

    // Nobody can delete it.
    const del = await aliceCtx.delete(`/api/environments/${builtIn.id}`);
    expect(del.status()).toBe(400);

    const after = await (await aliceCtx.get(`/api/environments/${builtIn.id}`)).json();
    expect(after.name).toBe(builtIn.name);
  });

  test('admin sees all users environments including alices', async ({ request }) => {
    // Alice creates one
    const created = await aliceCtx.post('/api/environments', {
      data: { name: `admin-visible-${Date.now()}` },
    });
    const env = await created.json();
    const envId = env?.id;

    try {
      const adminList = await (await request.get('/api/environments')).json();
      const found = adminList.find((e: any) => e.id === envId);
      expect(found).toBeTruthy();
      expect(found.userId).toBe(alice.id);
    } finally {
      await aliceCtx.delete(`/api/environments/${envId}`);
    }
  });

  test('archived worker listing is scoped by user', async ({ request }) => {
    // Admin sees all archived workers
    const adminList = await (await request.get('/api/archived')).json();
    expect(Array.isArray(adminList)).toBe(true);

    // A fresh user sees no archived workers (they haven't archived anything)
    const aliceList = await (await aliceCtx.get('/api/archived')).json();
    expect(Array.isArray(aliceList)).toBe(true);
    // Alice hasn't archived anything, so her list should be empty or at most
    // contain entries she owns (no cross-user leakage).
    for (const w of aliceList) {
      expect(w.userId === alice.id).toBe(true);
    }
  });

  test('port mappings list is scoped by user', async ({ request }) => {
    // Alice's list should not contain any mapping owned by another user.
    const aliceList = await (await aliceCtx.get('/api/port-mappings')).json();
    expect(Array.isArray(aliceList)).toBe(true);
    for (const m of aliceList) {
      expect(m.userId).toBe(alice.id);
    }

    // Admin sees all mappings unfiltered.
    const adminList = await (await request.get('/api/port-mappings')).json();
    expect(Array.isArray(adminList)).toBe(true);
  });

  test('domain mappings list is scoped by user', async ({ request }) => {
    const aliceList = await (await aliceCtx.get('/api/domain-mappings')).json();
    expect(Array.isArray(aliceList)).toBe(true);
    for (const m of aliceList) {
      expect(m.userId).toBe(alice.id);
    }

    const adminList = await (await request.get('/api/domain-mappings')).json();
    expect(Array.isArray(adminList)).toBe(true);
  });
});
