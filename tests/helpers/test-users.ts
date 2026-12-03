import { request as playwrightRequest, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const ADMIN_STORAGE = resolve(__dirname, '..', '.auth/admin-api.json');

const CONTEXT_OPTS = {
  baseURL: BASE_URL,
  extraHTTPHeaders: { Origin: BASE_URL },
  storageState: { cookies: [], origins: [] },
};

export interface CreatedUser {
  email: string;
  password: string;
  name: string;
  id: string;
  /** Derived by the server from the email's local part (`pk-<stamp>`). */
  username: string;
}

/**
 * Creates a regular (role: 'user') account via Agentor's admin REST API
 * (`POST /api/users`, the same route the Users modal and MCP use). Returns the
 * generated email/password and the user ID. The caller is responsible for
 * cleanup (`deleteTestUser`).
 */
export async function createTestUser(name = 'Passkey Test'): Promise<CreatedUser> {
  const stamp = Date.now() + Math.floor(Math.random() * 10_000);
  const email = `pk-${stamp}@test.example`;
  const password = `pk-pass-${stamp}-strong`;

  const adminCtx = await playwrightRequest.newContext({
    ...CONTEXT_OPTS,
    storageState: ADMIN_STORAGE,
  });
  try {
    const res = await adminCtx.post('/api/users', {
      data: { email, password, name, role: 'user' },
    });
    if (!res.ok()) {
      throw new Error(`Failed to create test user: ${res.status()} ${await res.text()}`);
    }
    const body = await res.json();
    const id = body?.id ?? body?.user?.id;
    if (!id) throw new Error('POST /api/users did not return a user id');
    return { email, password, name, id, username: body?.username ?? '' };
  } finally {
    await adminCtx.dispose();
  }
}

/**
 * Sign a browser context in as the given user via the public sign-in
 * endpoint. Cookies stay attached to the context for subsequent navigations.
 *
 * `signInURL` defaults to the test's global `BASE_URL`. Pass an explicit URL
 * (e.g. `https://dash.docker.localhost`) for tests that need to exercise the
 * Traefik-terminated origin — this is required for passkey tests because
 * WebAuthn ties the credential to the exact origin the browser is on.
 */
export async function signInBrowserAsUser(
  context: BrowserContext,
  email: string,
  password: string,
  signInURL: string = BASE_URL,
): Promise<void> {
  const apiContext: APIRequestContext = context.request;
  const res = await apiContext.post(`${signInURL}/api/auth/sign-in/email`, {
    headers: { Origin: signInURL, 'Content-Type': 'application/json' },
    data: { email, password },
  });
  if (!res.ok()) {
    throw new Error(`Failed to sign in ${email}: ${res.status()} ${await res.text()}`);
  }
}

/** A request context signed in as `email` (for acting as a non-admin user via the API). */
export async function signedInContext(email: string, password: string): Promise<APIRequestContext> {
  const ctx = await playwrightRequest.newContext(CONTEXT_OPTS);
  const res = await ctx.post('/api/auth/sign-in/email', { data: { email, password } });
  if (!res.ok()) throw new Error(`sign-in as ${email} failed: ${res.status()} ${await res.text()}`);
  return ctx;
}

/**
 * Delete a test user (cleanup helper) via `DELETE /api/users/:id`, which also
 * sweeps all of the user's Agentor data (workers, environments, SSH keys, …)
 * right away. Idempotent — ignores errors.
 */
export async function deleteTestUser(userId: string): Promise<void> {
  const adminCtx = await playwrightRequest.newContext({
    ...CONTEXT_OPTS,
    storageState: ADMIN_STORAGE,
  });
  try {
    await adminCtx.delete(`/api/users/${encodeURIComponent(userId)}`);
  } catch {
    // ignore
  } finally {
    await adminCtx.dispose();
  }
}
