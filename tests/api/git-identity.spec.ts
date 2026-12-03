import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker,
  cleanupWorker,
  createTestEnvironment,
  cleanupEnvironment,
  waitForWorkerRunning,
  waitForWorkerBooted,
} from '../helpers/worker-lifecycle';

// The admin created by global-setup.ts (the project-level session).
const TEST_ADMIN_NAME = 'Test Admin';
const TEST_ADMIN_EMAIL = 'admin@agentor.test';

/** exec as the agent user (no tmux echo) → stdout. */
async function sh(request: APIRequestContext, id: string, command: string): Promise<string> {
  const { status, body } = await new ApiClient(request).execCommand(id, { command, timeoutSeconds: 30 });
  expect(status, JSON.stringify(body)).toBe(200);
  return String(body.stdout);
}

/** `git config --global user.name` / `user.email`, one per line. */
const IDENTITY_CMD = 'git config --global user.name; git config --global user.email';

/**
 * A worker's git identity is the OWNER's profile (name + email), resolved live
 * at create / rebuild / unarchive and passed in the `WORKER` env JSON — never
 * stored on the worker. One worker goes through rebuild and archive/unarchive.
 */
test.describe.serial('Git identity — owner profile, resolved live', () => {
  test.setTimeout(240_000);

  let worker: { id: string; [k: string]: unknown };
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request)).id;
    worker = await createWorker(request, { environmentId: envId, displayName: `GitId-${Date.now()}` });
    // The git phase of the boot writes ~/.gitconfig.
    await waitForWorkerBooted(request, worker.id);
  });

  test.afterAll(async ({ request }) => {
    if (worker) await cleanupWorker(request, worker.id);
    await cleanupEnvironment(request, envId);
  });

  test('git user.name / user.email are the creating user\'s profile', async ({ request }) => {
    expect(await sh(request, worker.id, IDENTITY_CMD)).toBe(`${TEST_ADMIN_NAME}\n${TEST_ADMIN_EMAIL}\n`);
  });

  test('the WORKER env var carries gitName and gitEmail', async ({ request }) => {
    const out = await sh(request, worker.id, `tr '\\0' '\\n' < /proc/1/environ | sed -n 's/^WORKER=//p' | jq -r '.gitName, .gitEmail'`);
    expect(out).toBe(`${TEST_ADMIN_NAME}\n${TEST_ADMIN_EMAIL}\n`);
  });

  test('no git wrapper installed at /usr/local/bin/git', async ({ request }) => {
    expect(await sh(request, worker.id, 'test -e /usr/local/bin/git && echo EXISTS || echo ABSENT; command -v git')).toBe('ABSENT\n/usr/bin/git\n');
  });

  test('ContainerInfo does not expose gitName/gitEmail', async ({ request }) => {
    // Resolved at build time, NOT snapshotted onto the worker record / API response.
    expect(worker.gitName).toBeUndefined();
    expect(worker.gitEmail).toBeUndefined();
    const { body } = await new ApiClient(request).listContainers();
    const found = body.find((c: { id: string }) => c.id === worker.id);
    expect(found).toBeTruthy();
    expect(found.gitName).toBeUndefined();
    expect(found.gitEmail).toBeUndefined();
  });

  test('git identity persists after a rebuild', async ({ request }) => {
    const { status, body } = await new ApiClient(request).rebuildContainer(worker.id);
    expect(status).toBe(200);
    expect(body.id).toBe(worker.id);
    await waitForWorkerRunning(request, worker.id, 120_000);
    await waitForWorkerBooted(request, worker.id);
    expect(await sh(request, worker.id, IDENTITY_CMD)).toBe(`${TEST_ADMIN_NAME}\n${TEST_ADMIN_EMAIL}\n`);
  });

  test('git identity persists after archive and unarchive', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.archiveContainer(worker.id)).status).toBe(200);
    const { status, body } = await api.unarchiveWorker(worker.id);
    expect(status).toBe(200);
    expect(body.id).toBe(worker.id);
    await waitForWorkerRunning(request, worker.id, 120_000);
    await waitForWorkerBooted(request, worker.id);
    expect(await sh(request, worker.id, IDENTITY_CMD)).toBe(`${TEST_ADMIN_NAME}\n${TEST_ADMIN_EMAIL}\n`);
  });
});
