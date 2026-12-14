import { test, expect, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { cleanupWorker, createWorker, waitForWorkerBooted } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment, deleteEnvironmentQuietly, execInWorker } from '../helpers/worker-exec';

/**
 * Codex replaces ~/.codex/auth.json atomically when it saves a login and
 * deletes it on logout — both failed with EBUSY ("Resource busy") while the
 * file was a bind mount. The owner's Codex login now lives in a mounted
 * credential directory that ~/.codex/auth.json links into: logging in or out
 * in one worker applies to every worker of the user, and the orchestrator
 * never follows a symlink a worker plants in that directory.
 *
 * API-key logins (`codex login --with-api-key`) need no network and use the
 * same file as an OAuth login. Runs as a dedicated user, so the admin's own
 * Codex login is never touched.
 */

const SHARED_DIR = '/home/agent/.agent-credentials/codex';
const SHARED = `${SHARED_DIR}/auth.json`;

/** The docker CLI of the test runner (talks to the stack's daemon), if usable. */
function docker(...args: string[]): string | null {
  try {
    return execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

test.describe.serial('Codex login shared by a user\'s workers', () => {
  test.describe.configure({ timeout: 180_000 });

  let user: CreatedUser | undefined;
  let ctx: APIRequestContext;
  let api: ApiClient;
  let envId: string | undefined;
  let a: string;
  let b: string;

  const run = (worker: string, command: string) => execInWorker(ctx, worker, command, { timeoutSeconds: 60 });
  /** The API key the worker's Codex reads (empty when logged out). */
  const keyIn = async (worker: string) =>
    (await run(worker, 'jq -r ".OPENAI_API_KEY // empty" ~/.codex/auth.json 2>/dev/null')).stdout.trim();
  const codexConfigured = async () => {
    const { body } = await api.listAccountAgentCredentials();
    return (body as { agentId: string; configured: boolean }[]).find((c) => c.agentId === 'codex')?.configured;
  };

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    user = await createTestUser('Codex Login');
    ctx = await signedInContext(user.email, user.password);
    api = new ApiClient(ctx);
    envId = (await createLightEnvironment(ctx)).id;
    [a, b] = await Promise.all(
      ['A', 'B'].map(async (tag) => {
        const w = await createWorker(ctx, { environmentId: envId, displayName: `codex-login-${tag}-${Date.now()}` });
        await waitForWorkerBooted(ctx, w.id);
        return w.id;
      }),
    );
  });

  test.afterAll(async () => {
    for (const id of [a, b]) if (id) await cleanupWorker(ctx, id);
    await deleteEnvironmentQuietly(ctx, envId);
    await ctx?.dispose().catch(() => {});
    if (user) await deleteTestUser(user.id);
  });

  test('auth.json links into the mounted credential directory', async () => {
    // -x: the keeper's own command line, not this shell's (which contains the pattern).
    const r = await run(
      a,
      `readlink ~/.codex/auth.json; findmnt -no TARGET ${SHARED_DIR}; [ -e ${SHARED} ] || echo no-login; pgrep -fx '/bin/bash /opt/agentor/bin/credential-links watch' > /dev/null && echo keeper`,
    );
    // Logged out = no file: Codex reads even `{}` as a ChatGPT login.
    expect(r.stdout.trim().split('\n')).toEqual([SHARED, SHARED_DIR, 'no-login', 'keeper']);
    expect((await run(a, 'codex login status')).exitCode).not.toBe(0);
  });

  test('a login in one worker is visible in every worker of the user', async () => {
    const login = await run(a, 'echo sk-agentor-test-1 | codex login --with-api-key');
    expect(login.exitCode, login.stderr).toBe(0);
    expect(await keyIn(b)).toBe('sk-agentor-test-1');
    const status = await run(b, 'codex login status');
    expect(status.exitCode, status.stdout + status.stderr).toBe(0);
    expect(await codexConfigured()).toBe(true);
    // Codex replaced the shared file, not the link.
    expect((await run(a, 'readlink ~/.codex/auth.json')).stdout.trim()).toBe(SHARED);
  });

  test('a logout in one worker logs out every worker and keeps the link', async () => {
    const logout = await run(a, 'codex logout');
    expect(logout.exitCode, logout.stdout + logout.stderr).toBe(0);
    await expect.poll(codexConfigured, { timeout: 15_000 }).toBe(false);
    await expect
      .poll(async () => (await run(a, 'readlink ~/.codex/auth.json')).stdout.trim(), { timeout: 15_000 })
      .toBe(SHARED);
    expect((await run(b, 'codex login status')).exitCode).not.toBe(0);
  });

  test('logging in again right after a logout reaches every worker', async () => {
    expect((await run(a, 'echo sk-agentor-test-2 | codex login --with-api-key')).exitCode).toBe(0);
    const relogin = await run(a, 'codex logout && echo sk-agentor-test-3 | codex login --with-api-key');
    expect(relogin.exitCode, relogin.stdout + relogin.stderr).toBe(0);
    await expect.poll(() => keyIn(b), { timeout: 15_000 }).toBe('sk-agentor-test-3');
    await expect
      .poll(async () => (await run(a, 'readlink ~/.codex/auth.json')).stdout.trim(), { timeout: 15_000 })
      .toBe(SHARED);
    expect(await keyIn(a)).toBe('sk-agentor-test-3');
  });

  test('resetting the Codex login in the account logs out every worker', async () => {
    const { status } = await api.resetAccountAgentCredential('codex');
    expect(status).toBe(200);
    expect(await codexConfigured()).toBe(false);
    for (const w of [a, b]) {
      expect((await run(w, 'codex login status')).exitCode).not.toBe(0);
      expect((await run(w, 'readlink ~/.codex/auth.json')).stdout.trim()).toBe(SHARED);
    }
  });

  test('the orchestrator never follows a symlink planted in the credential directory', async () => {
    // /etc/hostname exists in the orchestrator's container and is not "{}":
    // read through the link, it would count as a login; a reset that followed
    // it would delete or overwrite it.
    const before = docker('exec', 'agentor-orchestrator', 'cat', '/etc/hostname');
    expect((await run(a, `ln -sfn /etc/hostname ${SHARED} && readlink ${SHARED}`)).stdout.trim()).toBe('/etc/hostname');
    expect(await codexConfigured()).toBe(false);

    expect((await api.resetAccountAgentCredential('codex')).status).toBe(200);
    // The reset removed the planted link itself.
    const r = await run(a, `[ -e ${SHARED} ] || [ -L ${SHARED} ] || echo gone`);
    expect(r.stdout.trim()).toBe('gone');
    if (before !== null) expect(docker('exec', 'agentor-orchestrator', 'cat', '/etc/hostname')).toBe(before);
  });
});
