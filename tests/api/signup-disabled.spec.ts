import { test, expect, request as playwrightRequest } from '@playwright/test';

/**
 * Accounts are created only by the first-run setup and by admins (`/api/users`,
 * the admin plugin). better-auth's public sign-up endpoint is turned off: even
 * a request from a trusted origin (what a page served by the dashboard sends)
 * creates no account.
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

test.describe('Public sign-up', () => {
  test('an email sign-up from a trusted origin creates no account', async ({ request }) => {
    const anon = await playwrightRequest.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: { Origin: BASE_URL },
      storageState: { cookies: [], origins: [] },
    });
    const email = `signup-${Date.now()}@test.example`;
    const password = `signup-pass-${Date.now()}`;
    try {
      const res = await anon.post('/api/auth/sign-up/email', { data: { email, password, name: 'Self registered' } });
      expect(res.status(), await res.text()).toBeGreaterThanOrEqual(400);
      // No account was created: signing in fails and admins don't see it.
      const signIn = await anon.post('/api/auth/sign-in/email', { data: { email, password } });
      expect(signIn.status()).toBe(401);
      const users = (await (await request.get('/api/users')).json()) as Array<{ email: string; id: string }>;
      const created = users.find((u) => u.email === email);
      if (created) await request.delete(`/api/users/${created.id}`);
      expect(created).toBeUndefined();
    } finally {
      await anon.dispose();
    }
  });

  test('admins still create users (users API and the admin plugin)', async ({ request }) => {
    const stamp = Date.now();
    const viaApi = await request.post('/api/users', {
      data: { email: `still-api-${stamp}@test.example`, password: `still-pass-${stamp}`, name: 'Via API', role: 'user' },
    });
    expect(viaApi.status(), await viaApi.text()).toBe(201);
    await request.delete(`/api/users/${(await viaApi.json()).id}`);
    const viaPlugin = await request.post('/api/auth/admin/create-user', {
      data: { email: `still-plugin-${stamp}@test.example`, password: `still-pass-${stamp}`, name: 'Via plugin', role: 'user' },
    });
    expect(viaPlugin.status(), await viaPlugin.text()).toBe(200);
    await request.delete(`/api/users/${(await viaPlugin.json()).user.id}`);
  });
});
