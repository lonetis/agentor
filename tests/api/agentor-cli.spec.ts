import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execInWorker,
  execOk,
  shq,
  waitForWorkerReady,
} from '../helpers/worker-exec';

/**
 * The `agentor` CLI inside a worker — a thin client over the worker-self API
 * (identity, boot status, live setup / init scripts, SSH keys, the platform
 * proxy). Commands run through the exec API; assertions read their stdout /
 * exit codes and values the shell computed, plus the orchestrator's side of
 * every change.
 */

const INIT_SCRIPT = 'echo "T2_CLI_INIT_$((6*6))"; sleep 86400';
const SETUP_SCRIPT = 'echo "cli-setup-$((3+4))" | tee /tmp/t2-cli-setup';

test.describe.serial('agentor CLI inside a worker', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerId: string;
  let envId: string;
  let envName: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    const env = await createLightEnvironment(request, { name: `cli-${Date.now()}`, platformAccess: 'owner' });
    envId = env.id;
    envName = env.name;
    const worker = await createWorker(request, { environmentId: envId, initScript: INIT_SCRIPT });
    workerId = worker.id;
    await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('agentor info prints the worker identity as the orchestrator sees it', async ({ request }) => {
    const info = JSON.parse(await execOk(request, workerId, 'agentor info'));
    expect(info.workerId).toBe(workerId);
    expect(info.environmentId).toBe(envId);
    expect(info.environmentName).toBe(envName);
    expect(info.platformAccess).toBe('owner');
    expect(info.status).toBe('running');

    const settings = JSON.parse(await execOk(request, workerId, 'agentor settings'));
    expect(settings.worker.id).toBe(workerId);
    expect(settings.worker.initScript).toBe(INIT_SCRIPT);
  });

  test('agentor status shows the finished boot', async ({ request }) => {
    const text = await execOk(request, workerId, 'agentor status');
    expect(text).toMatch(/^Boot: ready /m);
    const status = JSON.parse(await execOk(request, workerId, 'agentor status --json'));
    expect(status.state).toBe('ready');
    expect(status.settingsSource).toBe('live');
    const ids = (status.phases as Array<{ id: string }>).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['config', 'setup', 'launch']));
    expect(status.phases.find((p: { id: string }) => p.id === 'config').status).toBe('done');
  });

  test('agentor setup set / show / run round-trip through the orchestrator', async ({ request }) => {
    const b64 = Buffer.from(SETUP_SCRIPT).toString('base64');
    const set = await execInWorker(request, workerId, `printf %s ${shq(b64)} | base64 -d | agentor setup set -`);
    expect(set.exitCode, set.stderr).toBe(0);
    expect(set.stderr).toContain('saved');

    expect(await execOk(request, workerId, 'agentor setup show')).toBe(SETUP_SCRIPT);
    // The orchestrator stored it as the worker's setup script (next start, no rebuild).
    const { body } = await new ApiClient(request).listContainers();
    const container = body.find((c: { id: string }) => c.id === workerId);
    expect(container.setupScript).toBe(SETUP_SCRIPT);
    expect(container.pendingRebuild).toBeFalsy();

    const run = await execInWorker(request, workerId, 'agentor setup run worker', { timeoutSeconds: 120 });
    expect(run.exitCode, run.stderr).toBe(0);
    expect((await execOk(request, workerId, 'cat /tmp/t2-cli-setup')).trim()).toBe('cli-setup-7');
    // The run is logged like a boot's.
    expect(await execOk(request, workerId, 'cat /var/log/agentor/setup-worker.log')).toContain('cli-setup-7');
  });

  test('agentor init show prints the init scripts; the worker\'s runs in window 0', async ({ request }) => {
    expect(await execOk(request, workerId, 'agentor init show')).toBe(INIT_SCRIPT);
    expect(await execOk(request, workerId, 'agentor init show environment')).toBe('');
    const capture = await new ApiClient(request).captureTmuxWindow(workerId, 0);
    expect(capture.body.content).toContain('T2_CLI_INIT_36');
  });

  test('agentor env show prints the live environment', async ({ request }) => {
    const env = JSON.parse(await execOk(request, workerId, 'agentor env show'));
    expect(env.id).toBe(envId);
    expect(env.name).toBe(envName);
    expect(env.platformAccess).toBe('owner');
    expect(env.dockerEnabled).toBe(false);
  });

  test('agentor ssh-keys list explains that no keys are attached', async ({ request }) => {
    expect(await execOk(request, workerId, 'agentor ssh-keys list')).toContain('No SSH keys attached to this worker');
  });

  test('agentor api calls REST routes as the owner; account routes stay closed', async ({ request }) => {
    const containers = JSON.parse(await execOk(request, workerId, 'agentor api GET /api/containers'));
    expect(containers.map((c: { id: string }) => c.id)).toContain(workerId);
    const envs = JSON.parse(await execOk(request, workerId, 'agentor api GET environments'));
    expect(envs.map((e: { id: string }) => e.id)).toContain(envId);

    const account = await execInWorker(request, workerId, 'agentor api GET /account/env-vars');
    expect(account.exitCode).toBe(1);
    expect(account.stderr).toContain('HTTP 403');
    expect(account.stdout).toBe('');
  });

  test('agentor guide prints the platform guide', async ({ request }) => {
    const guide = await execOk(request, workerId, 'agentor guide');
    expect(guide.startsWith('---\nname: agentor\n')).toBe(true);
    expect(guide).toContain(workerId);
  });

  test('usage errors exit 2; a 403 explains which platform access is missing', async ({ request }) => {
    const unknown = await execInWorker(request, workerId, 'agentor definitely-not-a-command');
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain('unknown command');

    const api = new ApiClient(request);
    expect((await api.updateEnvironment(envId, { platformAccess: 'self' })).status).toBe(200);
    try {
      const denied = await execInWorker(request, workerId, 'agentor api GET /containers');
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain('HTTP 403');
      expect(denied.stderr).toContain("'owner'");
      expect(denied.stderr).toContain(envName);
    } finally {
      await api.updateEnvironment(envId, { platformAccess: 'owner' });
    }
  });

  test('an option given without its value is a usage error, not an endless loop', async ({ request }) => {
    // `timeout` turns a hang into exit 124 instead of blocking the exec route.
    for (const [command, option] of [
      ['agentor ports add 9000 3000 --type', '--type'],
      ['agentor domains add api 3000 --protocol', '--protocol'],
      ['agentor domains add api 3000 --base-domain', '--base-domain'],
    ]) {
      const r = await execInWorker(request, workerId, `timeout 10 ${command}`, { timeoutSeconds: 30 });
      expect(r.exitCode, command).toBe(2);
      expect(r.stderr).toContain(`option ${option} needs a value`);
    }
  });
});
