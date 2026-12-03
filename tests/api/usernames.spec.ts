import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';

/**
 * Usernames (better-auth `username` plugin, `user.username`): every user has
 * one — lower case, 2-31 characters, starting with a letter (letters, digits,
 * `-`, `_`), system account names reserved. It signs in like the email does,
 * names the user's Rex gateway account, and can be changed by the user
 * (`PATCH /api/account/profile`) and by admins (`PATCH /api/users/:id`).
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

async function anonymousContext(): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Origin: BASE_URL },
    storageState: { cookies: [], origins: [] },
  });
}

test.describe('Usernames', () => {
  const created: string[] = [];

  test.afterAll(async () => {
    for (const id of created) await deleteTestUser(id);
  });

  async function createUser(request: APIRequestContext, data: Record<string, unknown>) {
    const res = await request.post('/api/users', { data: { password: `user-pass-${Date.now()}`, role: 'user', ...data } });
    const body = await res.json().catch(() => ({}));
    if (res.status() === 201) created.push(body.id);
    return { status: res.status(), body };
  }

  test('every user has a username: the current user, the user list', async ({ request }) => {
    const me = await (await request.get('/api/account/me')).json();
    expect(me.username).toMatch(/^[a-z][a-z0-9_-]{1,30}$/);
    const list = (await (await request.get('/api/users')).json()) as Array<{ id: string; username: string }>;
    expect(list.length).toBeGreaterThan(0);
    for (const u of list) expect(u.username, u.id).toMatch(/^[a-z][a-z0-9_-]{1,30}$/);
    expect(new Set(list.map((u) => u.username)).size).toBe(list.length);
  });

  test('a new user without a username gets the email local part, or a free variant of it', async ({ request }) => {
    const local = `UN.${Date.now().toString(36)}`;
    const first = await createUser(request, { name: 'Derived', email: `${local}@a.example` });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const expected = local.toLowerCase().replace('.', '-');
    expect(first.body.username).toBe(expected);
    const second = await createUser(request, { name: 'Derived 2', email: `${local}@b.example` });
    expect(second.status).toBe(201);
    expect(second.body.username).toBe(`${expected}2`);
    // A reserved local part gets a free variant too.
    const root = await createUser(request, { name: 'Root', email: `root@${Date.now().toString(36)}.example` });
    expect(root.status).toBe(201);
    expect(root.body.username).toMatch(/^root\d+$/);
  });

  test('a user created through better-auth\'s own admin endpoint gets a username too', async ({ request }) => {
    const email = `ba-admin-${Date.now()}@test.example`;
    const res = await request.post('/api/auth/admin/create-user', {
      data: { email, password: `ba-pass-${Date.now()}`, name: 'Plugin created', role: 'user' },
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = await res.json();
    created.push(body.user.id);
    expect(body.user.username).toBe(email.split('@')[0]);
  });

  test('an explicit username is normalized, validated and unique', async ({ request }) => {
    const name = `Explicit_${Date.now().toString(36)}`;
    const ok = await createUser(request, { name: 'Explicit', email: `explicit-${Date.now()}@test.example`, username: `  ${name}  ` });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.username).toBe(name.toLowerCase());

    const taken = await createUser(request, { name: 'Taken', email: `taken-${Date.now()}@test.example`, username: name.toUpperCase() });
    expect(taken.status).toBe(409);

    for (const bad of ['a', '1abc', 'has space', 'dots.not.ok', 'root', 'agent', 'x'.repeat(32), 'ümlaut']) {
      const r = await createUser(request, { name: 'Bad', email: `bad-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.example`, username: bad });
      expect(r.status, bad).toBe(400);
    }
  });

  test.describe('changing a username', () => {
    let user: CreatedUser;
    let ctx: APIRequestContext;

    test.beforeAll(async () => {
      user = await createTestUser('Username change');
      ctx = await signedInContext(user.email, user.password);
    });

    test.afterAll(async () => {
      await ctx?.dispose().catch(() => undefined);
      if (user) await deleteTestUser(user.id);
    });

    test('the user changes their own username and signs in with it (and still with the email)', async () => {
      expect(user.username).toMatch(/^pk-\d+$/);
      const next = `renamed-${Date.now().toString(36)}`;
      const res = await ctx.patch('/api/account/profile', { data: { username: next.toUpperCase() } });
      expect(res.status(), await res.text()).toBe(200);
      expect((await res.json()).username).toBe(next);
      expect((await (await ctx.get('/api/account/me')).json()).username).toBe(next);

      const anon = await anonymousContext();
      try {
        const byName = await anon.post('/api/auth/sign-in/username', { data: { username: next, password: user.password } });
        expect(byName.status(), await byName.text()).toBe(200);
        expect((await byName.json()).user.email).toBe(user.email);
        const oldName = await anon.post('/api/auth/sign-in/username', { data: { username: user.username, password: user.password } });
        expect(oldName.status()).toBe(401);
        const wrong = await anon.post('/api/auth/sign-in/username', { data: { username: next, password: 'wrong-password' } });
        expect(wrong.status()).toBe(401);
        const byEmail = await anon.post('/api/auth/sign-in/email', { data: { email: user.email, password: user.password } });
        expect(byEmail.status()).toBe(200);
      } finally {
        await anon.dispose();
      }
      user.username = next;
    });

    test('invalid, reserved and taken usernames are refused', async ({ request }) => {
      const me = await (await request.get('/api/account/me')).json();
      for (const bad of ['', 'a', '9lives', 'with space', 'sshd', 'x'.repeat(32), 42]) {
        const r = await ctx.patch('/api/account/profile', { data: { username: bad } });
        expect(r.status(), String(bad)).toBe(400);
      }
      const taken = await ctx.patch('/api/account/profile', { data: { username: me.username } });
      expect(taken.status()).toBe(409);
      // better-auth's own update-user applies the same rules.
      const viaAuth = await ctx.post('/api/auth/update-user', { data: { username: 'root' } });
      expect(viaAuth.status()).toBe(400);
      expect((await (await ctx.get('/api/account/me')).json()).username).toBe(user.username);
    });

    test('an admin changes a user\'s username; taken and invalid names are refused', async ({ request }) => {
      const next = `admin-set-${Date.now().toString(36)}`;
      const res = await request.patch(`/api/users/${user.id}`, { data: { username: next } });
      expect(res.status(), await res.text()).toBe(200);
      expect((await res.json()).username).toBe(next);
      user.username = next;

      const me = await (await request.get('/api/account/me')).json();
      expect((await request.patch(`/api/users/${user.id}`, { data: { username: me.username } })).status()).toBe(409);
      expect((await request.patch(`/api/users/${user.id}`, { data: { username: 'Bad Name' } })).status()).toBe(400);
      expect((await request.patch(`/api/users/${user.id}`, { data: { username: 7 } })).status()).toBe(400);
      // A regular user may not change someone else's.
      expect((await ctx.patch(`/api/users/${user.id}`, { data: { username: 'nope-nope' } })).status()).toBe(403);
    });
  });

  test('the username availability check of better-auth answers', async () => {
    const anon = await anonymousContext();
    try {
      const free = await anon.post('/api/auth/is-username-available', { data: { username: `free-${Date.now().toString(36)}` } });
      expect(free.status()).toBe(200);
      expect((await free.json()).available).toBe(true);
    } finally {
      await anon.dispose();
    }
  });
});
