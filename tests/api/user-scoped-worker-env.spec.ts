import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, waitForWorkerBooted } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext } from '../helpers/test-users';

async function createUserAndSignIn(tag: string) {
  const user = await createTestUser(tag);
  const ctx = await signedInContext(user.email, user.password);
  return { ctx, api: new ApiClient(ctx), email: user.email, id: user.id };
}

async function cleanupUser(u: { ctx: APIRequestContext; id: string }): Promise<void> {
  await u.ctx.dispose().catch(() => {});
  if (u.id) await deleteTestUser(u.id);
}

/** Creates a worker for the user in a lightweight environment the user owns
 * (no Docker-in-Docker) and waits until its boot has exported the environment. */
async function createUserWorker(u: { ctx: APIRequestContext }, overrides: Record<string, unknown> = {}) {
  const environmentId = overrides.environmentId ?? (await createTestEnvironment(u.ctx)).id;
  const container = await createWorker(u.ctx, { ...overrides, environmentId });
  await waitForWorkerBooted(u.ctx, container.id);
  return container;
}

/** `printenv NAME` in the worker as the agent user (exec; the shell loads the
 * worker environment the boot exported, like a terminal does). */
async function readEnvFromWorker(ctx: APIRequestContext, containerId: string, name: string): Promise<string> {
  const { status, body } = await new ApiClient(ctx).execCommand(containerId, { command: `printenv ${name} || true` });
  expect(status, JSON.stringify(body)).toBe(200);
  return String(body.stdout).trim();
}

test.describe('Per-user worker env vars', () => {
  test.describe.configure({ mode: 'serial' });

  test("well-known + custom env vars from the user's account propagate into their workers", async () => {
    test.setTimeout(240_000);

    // One combined test for well-known slots (GITHUB_TOKEN, ANTHROPIC_API_KEY)
    // plus a customEnvVars entry — same code path for all three, one worker
    // spin-up verifies the whole pipeline.
    const u = await createUserAndSignIn('env-combined');
    let containerId: string | undefined;
    try {
      const github = `gh-token-${Date.now()}`;
      const anthropic = `sk-ant-${Date.now()}`;
      await u.api.putAccountEnvVars({
        envVars: [
          { key: 'GITHUB_TOKEN', value: github },
          { key: 'ANTHROPIC_API_KEY', value: anthropic },
          { key: 'AGENTOR_CUSTOM_X', value: 'hello-world-42' },
        ],
      });

      const container = await createUserWorker(u, {
        displayName: `env-combined-${Date.now()}`,
      });
      containerId = container.id;

      expect(await readEnvFromWorker(u.ctx, container.id, 'GITHUB_TOKEN')).toBe(github);
      expect(await readEnvFromWorker(u.ctx, container.id, 'ANTHROPIC_API_KEY')).toBe(anthropic);
      expect(await readEnvFromWorker(u.ctx, container.id, 'AGENTOR_CUSTOM_X')).toBe('hello-world-42');
    } finally {
      if (containerId) await cleanupWorker(u.ctx, containerId);
      await cleanupUser(u);
    }
  });

  test("user B's worker uses B's token, not A's", async () => {
    test.setTimeout(240_000);

    const a = await createUserAndSignIn('env-iso-a');
    const b = await createUserAndSignIn('env-iso-b');
    let aContainerId: string | undefined;
    let bContainerId: string | undefined;
    try {
      await a.api.putAccountEnvVars({ envVars: [{ key: 'GITHUB_TOKEN', value: 'gh-USER-A' }] });
      await b.api.putAccountEnvVars({ envVars: [{ key: 'GITHUB_TOKEN', value: 'gh-USER-B' }] });

      const aContainer = await createUserWorker(a, { displayName: `iso-a-${Date.now()}` });
      aContainerId = aContainer.id;
      const bContainer = await createUserWorker(b, { displayName: `iso-b-${Date.now()}` });
      bContainerId = bContainer.id;

      const aGot = await readEnvFromWorker(a.ctx, aContainer.id, 'GITHUB_TOKEN');
      const bGot = await readEnvFromWorker(b.ctx, bContainer.id, 'GITHUB_TOKEN');
      expect(aGot).toBe('gh-USER-A');
      expect(bGot).toBe('gh-USER-B');
    } finally {
      if (aContainerId) await cleanupWorker(a.ctx, aContainerId);
      if (bContainerId) await cleanupWorker(b.ctx, bContainerId);
      await cleanupUser(a);
      await cleanupUser(b);
    }
  });

  test("an Environment's envVars override the user's account env vars", async () => {
    test.setTimeout(180_000);

    const u = await createUserAndSignIn('env-override');
    let containerId: string | undefined;
    let environmentId: string | undefined;
    try {
      await u.api.putAccountEnvVars({ envVars: [{ key: 'GITHUB_TOKEN', value: 'gh-from-account' }] });

      // Create a custom environment with envVars overriding GITHUB_TOKEN.
      const env = await u.api.createEnvironment({
        name: `env-override-${Date.now()}`,
        cpuLimit: 0,
        memoryLimit: '',
        networkMode: 'full',
        allowedDomains: [],
        includePackageManagerDomains: false,
        dockerEnabled: false,
        envVars: 'GITHUB_TOKEN=gh-from-environment\n',
        setupScript: '',
        exposeApis: { portMappings: true, domainMappings: true, usage: true },
      });
      expect(env.status).toBe(201);
      environmentId = env.body.id;

      const container = await createUserWorker(u, {
        displayName: `env-override-${Date.now()}`,
        environmentId,
      });
      containerId = container.id;

      const got = await readEnvFromWorker(u.ctx, container.id, 'GITHUB_TOKEN');
      // Environment.envVars are exported by the entrypoint AFTER Docker's
      // env array, so they win.
      expect(got).toBe('gh-from-environment');
    } finally {
      if (containerId) await cleanupWorker(u.ctx, containerId);
      if (environmentId) await u.api.deleteEnvironment(environmentId);
      await cleanupUser(u);
    }
  });
});
