import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker,
  cleanupWorker,
  createTestEnvironment,
  cleanupEnvironment,
  waitForWorkerRunning,
} from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext } from '../helpers/test-users';

/** Runs a command in the worker (exec, no tmux) and returns its stdout. The
 * assertions below only ever look at values the shell computes. */
async function sh(request: APIRequestContext, id: string, command: string): Promise<string> {
  const { status, body } = await new ApiClient(request).execCommand(id, { command, timeoutSeconds: 30 });
  expect(status, JSON.stringify(body)).toBe(200);
  return String(body.stdout);
}

// Settings tiers (PATCH /api/containers/:id):
// - live:          displayName, sshKeyIds, gitSigningKeyId
// - next start:    setupScript, initScript (fetched by the worker at every boot)
// - rebuild:       environmentId, repos, mounts (pendingRebuild until a rebuild)

// ─────────────────────────────────────────────────────────────────────────────
// PATCH metadata + validation (one shared worker, no rebuilds)
// ─────────────────────────────────────────────────────────────────────────────
test.describe.serial('Worker settings — PATCH metadata & validation', () => {
  let worker: { id: string; [k: string]: unknown };
  let lightEnvId: string | undefined;
  let customEnvId: string | undefined;
  let sshKeyId: string | undefined;
  let otherKeyId: string | undefined;

  test.beforeAll(async ({ request }) => {
    const api = new ApiClient(request);
    lightEnvId = (await createTestEnvironment(request)).id;
    customEnvId = (await createTestEnvironment(request, { networkMode: 'full' })).id;
    worker = await createWorker(request, { environmentId: lightEnvId });
    const stamp = Date.now();
    const key = await api.createAccountSshKey({ name: `wset-key-${stamp}` });
    expect(key.status).toBe(201);
    sshKeyId = key.body.id;
    const other = await api.createAccountSshKey({ name: `wset-other-${stamp}` });
    expect(other.status).toBe(201);
    otherKeyId = other.body.id;
  });

  test.afterAll(async ({ request }) => {
    const api = new ApiClient(request);
    if (worker) await cleanupWorker(request, worker.id);
    for (const id of [sshKeyId, otherKeyId]) if (id) await api.deleteAccountSshKey(id).catch(() => {});
    await cleanupEnvironment(request, customEnvId);
    await cleanupEnvironment(request, lightEnvId);
  });

  test('displayName applies immediately — no pendingRebuild, identity unchanged', async ({ request }) => {
    const api = new ApiClient(request);
    const label = `live-${Date.now()}`;
    const { status, body } = await api.updateContainerSettings(worker.id, { displayName: label });
    expect(status).toBe(200);
    expect(body.displayName).toBe(label);
    expect(body.id).toBe(worker.id);     // UUID id immutable; not recreated
    expect(body.containerId).toBe(worker.containerId);
    expect(body.pendingRebuild).toBeFalsy();

    const { body: list } = await api.listContainers();
    const found = list.find((c: { id: string }) => c.id === worker.id);
    expect(found.displayName).toBe(label);
    expect(found.pendingRebuild).toBeFalsy();
  });

  test('setupScript and initScript are stored without flagging pendingRebuild', async ({ request }) => {
    const api = new ApiClient(request);
    const setup = `sudo apt-get install -y jq # ${Date.now()}`;
    const init = `echo init-${Date.now()}`;
    const { status, body } = await api.updateContainerSettings(worker.id, { setupScript: setup, initScript: init });
    expect(status).toBe(200);
    expect(body.setupScript).toBe(setup);
    expect(body.initScript).toBe(init);
    // Scripts are fetched live at every container start — a restart applies them.
    expect(body.pendingRebuild).toBeFalsy();
    expect(body.containerId).toBe(worker.containerId);
  });

  test('scripts must be strings of at most 64 KiB', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.updateContainerSettings(worker.id, { setupScript: 42 })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { initScript: { cmd: 'x' } })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { initScript: 'x'.repeat(64 * 1024 + 1) })).status).toBe(400);
  });

  test('SSH keys attach live and one of them can sign git commits', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.updateContainerSettings(worker.id, {
      sshKeyIds: [sshKeyId, otherKeyId, sshKeyId],
      gitSigningKeyId: sshKeyId,
    });
    expect(status).toBe(200);
    expect(body.sshKeyIds).toEqual([sshKeyId, otherKeyId]); // deduplicated, order kept
    expect(body.gitSigningKeyId).toBe(sshKeyId);
    expect(body.pendingRebuild).toBeFalsy();

    // Only the signing key changes.
    const { body: switched } = await api.updateContainerSettings(worker.id, { gitSigningKeyId: otherKeyId });
    expect(switched.gitSigningKeyId).toBe(otherKeyId);
    expect(switched.sshKeyIds).toEqual([sshKeyId, otherKeyId]);

    // Detaching the signing key clears it.
    const { body: detached } = await api.updateContainerSettings(worker.id, { sshKeyIds: [sshKeyId] });
    expect(detached.sshKeyIds).toEqual([sshKeyId]);
    expect(detached.gitSigningKeyId ?? null).toBeNull();

    const { body: cleared } = await api.updateContainerSettings(worker.id, { gitSigningKeyId: null });
    expect(cleared.gitSigningKeyId ?? null).toBeNull();
  });

  test('SSH key settings are validated', async ({ request }) => {
    const api = new ApiClient(request);
    // A key that is not the owner's (or does not exist).
    expect((await api.updateContainerSettings(worker.id, { sshKeyIds: ['00000000-0000-4000-8000-000000000000'] })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { sshKeyIds: 'not-an-array' })).status).toBe(400);
    // The signing key must be one of the attached keys.
    await api.updateContainerSettings(worker.id, { sshKeyIds: [sshKeyId] });
    expect((await api.updateContainerSettings(worker.id, { gitSigningKeyId: otherKeyId })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { gitSigningKeyId: 42 })).status).toBe(400);
    await api.updateContainerSettings(worker.id, { sshKeyIds: [] });
  });

  test('deleting an account SSH key detaches it from the worker', async ({ request }) => {
    const api = new ApiClient(request);
    const { body: key } = await api.createAccountSshKey({ name: `wset-temp-${Date.now()}` });
    await api.updateContainerSettings(worker.id, { sshKeyIds: [key.id], gitSigningKeyId: key.id });
    expect((await api.deleteAccountSshKey(key.id)).status).toBe(200);
    const { body: list } = await api.listContainers();
    const found = list.find((c: { id: string }) => c.id === worker.id);
    expect(found.sshKeyIds ?? []).not.toContain(key.id);
    expect(found.gitSigningKeyId ?? null).toBeNull();
  });

  test('environmentId change flags pendingRebuild and stores only the FK', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.updateContainerSettings(worker.id, { environmentId: customEnvId });
    expect(status).toBe(200);
    expect(body.environmentId).toBe(customEnvId);
    // Only the FK is stored — the env config is not snapshotted onto the worker.
    expect(body.environmentName).toBeUndefined();
    expect(body.networkMode).toBeUndefined();
    expect(body.platformAccess).toBeUndefined();
    expect(body.pendingRebuild).toBe(true);
    expect(body.id).toBe(worker.id); // still not recreated — only stored
  });

  test('repos change flags pendingRebuild and stores the repo list', async ({ request }) => {
    const api = new ApiClient(request);
    const url = 'https://github.com/octocat/Hello-World';
    const { status, body } = await api.updateContainerSettings(worker.id, {
      repos: [{ provider: 'github', url, branch: 'master' }],
    });
    expect(status).toBe(200);
    expect(Array.isArray(body.repos)).toBe(true);
    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].url).toBe(url);
    expect(body.repos[0].branch).toBe('master');
    expect(body.pendingRebuild).toBe(true);
  });

  test('mounts change flags pendingRebuild and stores the mount list', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.updateContainerSettings(worker.id, {
      mounts: [{ source: '/tmp', target: '/mnt/wset-meta', readOnly: true }],
    });
    expect(status).toBe(200);
    expect(Array.isArray(body.mounts)).toBe(true);
    expect(body.mounts).toHaveLength(1);
    expect(body.mounts[0].source).toBe('/tmp');
    expect(body.mounts[0].target).toBe('/mnt/wset-meta');
    expect(body.mounts[0].readOnly).toBe(true);
    expect(body.pendingRebuild).toBe(true);
  });

  test('partial update changes only the targeted field', async ({ request }) => {
    const api = new ApiClient(request);
    const baseScript = `echo base-${Date.now()}`;
    await api.updateContainerSettings(worker.id, { initScript: baseScript, displayName: 'baseline-label' });
    // Now change ONLY the display name.
    const newLabel = `partial-${Date.now()}`;
    const { status, body } = await api.updateContainerSettings(worker.id, { displayName: newLabel });
    expect(status).toBe(200);
    expect(body.displayName).toBe(newLabel);
    expect(body.initScript).toBe(baseScript); // untouched
  });

  test('clearing initScript with an empty string removes it', async ({ request }) => {
    const api = new ApiClient(request);
    await api.updateContainerSettings(worker.id, { initScript: 'echo something' });
    const { status, body } = await api.updateContainerSettings(worker.id, { initScript: '' });
    expect(status).toBe(200);
    expect(body.initScript == null || body.initScript === '').toBe(true);
  });

  test('empty / whitespace displayName is rejected with 400', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.updateContainerSettings(worker.id, { displayName: '' })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { displayName: '   ' })).status).toBe(400);
  });

  test('displayName longer than 100 chars is rejected with 400', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.updateContainerSettings(worker.id, { displayName: 'x'.repeat(101) });
    expect(status).toBe(400);
  });

  test('non-existent environmentId is rejected with 400', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.updateContainerSettings(worker.id, { environmentId: 'does-not-exist-xyz' });
    expect(status).toBe(400);
  });

  test('malformed repos / mounts are rejected with 400', async ({ request }) => {
    const api = new ApiClient(request);
    // repos that don't parse as JSON / aren't an array
    expect((await api.updateContainerSettings(worker.id, { repos: 'not-json' })).status).toBe(400);
    // mount with a non-string source
    expect((await api.updateContainerSettings(worker.id, { mounts: [{ source: 123, target: '/x' }] })).status).toBe(400);
    // repo on a git provider that does not exist
    const unknown = await api.updateContainerSettings(worker.id, { repos: [{ provider: 'nope', url: 'a/b' }] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.statusMessage).toContain('Unknown git provider "nope"');
  });

  test('repos on any configured git provider are accepted', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.updateContainerSettings(worker.id, {
      repos: [{ provider: 'gitlab', url: 'group/subgroup/project', branch: 'main' }, { url: 'octocat/Hello-World' }],
    });
    expect(status).toBe(200);
    // A repo without a provider defaults to GitHub.
    expect(body.repos).toEqual([
      { provider: 'gitlab', url: 'group/subgroup/project', branch: 'main' },
      { provider: 'github', url: 'octocat/Hello-World' },
    ]);
    expect(body.pendingRebuild).toBe(true);
  });

  test('unsafe mounts are rejected with 400 on PATCH', async ({ request }) => {
    const api = new ApiClient(request);
    // colon in source/target (Docker mount-option injection)
    expect((await api.updateContainerSettings(worker.id, { mounts: [{ source: '/tmp:rshared', target: '/x' }] })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { mounts: [{ source: '/tmp', target: '/x:Z' }] })).status).toBe(400);
    // the Docker socket and the data directory are off-limits
    expect((await api.updateContainerSettings(worker.id, { mounts: [{ source: '/var/run/docker.sock', target: '/sock' }] })).status).toBe(400);
    expect((await api.updateContainerSettings(worker.id, { mounts: [{ source: '/data/users', target: '/steal' }] })).status).toBe(400);
  });

  test('PATCH on a non-existent container returns 404', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.updateContainerSettings('non-existent-id', { displayName: 'whatever' });
    expect(status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ownership
// ─────────────────────────────────────────────────────────────────────────────
test.describe('Worker settings — ownership', () => {
  test('a regular user cannot update another user\'s worker settings', async ({ request }) => {
    const env = await createTestEnvironment(request);
    const adminWorker = await createWorker(request, { environmentId: env.id });
    const user = await createTestUser('WSet Regular User');
    const userCtx = await signedInContext(user.email, user.password);
    try {
      const userApi = new ApiClient(userCtx);
      // The worker is in the orchestrator's in-memory map, so it resolves and
      // then fails the ownership check — a deterministic 403 (not a 404).
      expect((await userApi.updateContainerSettings(adminWorker.id, { displayName: 'hijacked' })).status).toBe(403);
      expect((await userApi.updateContainerSettings(adminWorker.id, { initScript: 'echo pwned' })).status).toBe(403);
      expect((await userApi.reorderContainers([adminWorker.id])).status).toBe(403);
    } finally {
      await userCtx.dispose();
      await deleteTestUser(user.id);
      await cleanupWorker(request, adminWorker.id);
      await cleanupEnvironment(request, env.id);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Applied in the running worker (one worker: a restart, then rebuilds)
// ─────────────────────────────────────────────────────────────────────────────
test.describe.serial('Worker settings — applied on restart / rebuild', () => {
  test.setTimeout(300_000);

  let worker: { id: string; [k: string]: unknown };
  let envId: string | undefined;
  let otherEnvId: string | undefined;
  const stamp = Date.now();
  const envMarker = `WSETENV${stamp}`;
  const mountTarget = `/mnt/wset${stamp}`;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request)).id;
    otherEnvId = (await createTestEnvironment(request, { envVars: `WSET_ENV_MARKER=${envMarker}` })).id;
    worker = await createWorker(request, { environmentId: envId });
  });

  test.afterAll(async ({ request }) => {
    if (worker) await cleanupWorker(request, worker.id);
    await cleanupEnvironment(request, envId);
    await cleanupEnvironment(request, otherEnvId);
  });

  // That setup / init script edits apply on the next start without a rebuild
  // is covered end to end in worker-scripts.spec.ts.

  test('mounts and repos stay pending across a restart and are baked in by a rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.updateContainerSettings(worker.id, {
      repos: [{ provider: 'github', url: 'https://github.com/octocat/Hello-World' }],
      mounts: [{ source: '/tmp', target: mountTarget, readOnly: true }],
    });
    expect(status).toBe(200);
    expect(body.pendingRebuild).toBe(true);

    // A restart does NOT apply rebuild-requiring edits — the flag stays.
    await api.restartContainer(worker.id);
    await waitForWorkerRunning(request, worker.id);
    let { body: list } = await api.listContainers();
    expect(list.find((c: { id: string }) => c.id === worker.id).pendingRebuild).toBe(true);
    expect(await sh(request, worker.id, `echo "M=$(grep -c '${mountTarget}' /proc/mounts)"`)).toBe('M=0\n');

    // A rebuild applies them and clears the flag.
    const { status: rbStatus, body: rebuilt } = await api.rebuildContainer(worker.id);
    expect(rbStatus).toBe(200);
    expect(rebuilt.id).toBe(worker.id);                   // identity stable
    expect(rebuilt.containerId).not.toBe(worker.containerId);
    expect(rebuilt.pendingRebuild).toBeFalsy();
    await waitForWorkerRunning(request, worker.id, 120_000);

    const out = await sh(
      request,
      worker.id,
      `echo "M=$(grep -c '${mountTarget}' /proc/mounts) R=$(tr '\\0' '\\n' < /proc/1/environ | grep '^WORKER=' | grep -c Hello-World)"`,
    );
    expect(out).toBe('M=1 R=1\n');

    ({ body: list } = await api.listContainers());
    const found = list.find((c: { id: string }) => c.id === worker.id);
    expect(found.pendingRebuild).toBeFalsy();
    expect(found.mounts?.[0]?.target).toBe(mountTarget);
    expect(found.repos?.[0]?.url).toBe('https://github.com/octocat/Hello-World');
  });

  test('reassigning the environment is applied after a rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    // Before: the new env's marker is nowhere in the container's baked env.
    expect(await sh(request, worker.id, `echo "E=$(grep -ca '${envMarker}' /proc/1/environ)"`)).toBe('E=0\n');

    const { status, body } = await api.updateContainerSettings(worker.id, { environmentId: otherEnvId });
    expect(status).toBe(200);
    expect(body.environmentId).toBe(otherEnvId);
    expect(body.pendingRebuild).toBe(true);

    const { status: rbStatus } = await api.rebuildContainer(worker.id);
    expect(rbStatus).toBe(200);
    await waitForWorkerRunning(request, worker.id, 120_000);

    // The baked ENVIRONMENT JSON carries the reassigned environment's id and vars.
    const env = JSON.parse(await sh(request, worker.id, `tr '\\0' '\\n' < /proc/1/environ | sed -n 's/^ENVIRONMENT=//p'`));
    expect(env.id).toBe(otherEnvId);
    expect(env.envVars).toContain(envMarker);

    const { body: list } = await api.listContainers();
    const found = list.find((c: { id: string }) => c.id === worker.id);
    expect(found.environmentId).toBe(otherEnvId);
    expect(found.pendingRebuild).toBeFalsy();
  });
});
