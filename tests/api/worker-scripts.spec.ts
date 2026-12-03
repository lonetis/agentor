import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import {
  bootPhase,
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execOk,
  readBootStatus,
  waitForWorkerReady,
  type BootStatus,
} from '../helpers/worker-exec';

/**
 * Setup and init scripts of an environment and of a worker, run by the worker
 * boot at every container start from the live settings:
 *   - setup scripts: the environment's, then the worker's (no stdin, logged to
 *     /var/log/agentor/setup-<kind>.log and the container log); a failing
 *     script marks the boot step `warn` and the boot goes on;
 *   - init scripts: the environment's in tmux window 0 (`main`), the worker's
 *     in window `init`, each tagged `@agentor-init`; when one exits, a plain
 *     shell takes its place;
 *   - changed scripts apply at the next start — no rebuild.
 * Markers are values the shell computed (`$((…))`), never literals.
 */

const ENV_SETUP = 'echo env > /tmp/t2-setup-order; echo "ENV_SETUP_OUT_$((6*7))"; exit 3';
const ENV_INIT = 'echo "ENV_INIT_$((40+2))"; sleep 86400';
const workerSetup = (version: number) =>
  `echo worker >> /tmp/t2-setup-order; echo "WORKER_SETUP_OUT_$((7*6))"; echo "live-$((10+${version}))" > /tmp/t2-live-marker`;
const WORKER_INIT_V1 = 'echo "WORKER_INIT_$((40+3))"; while [ ! -e /tmp/t2-stop-init ]; do sleep 0.5; done';
const WORKER_INIT_V2 = 'echo "WORKER_INIT_V2_$((50+5))"; sleep 86400';

test.describe.serial('Worker setup and init scripts', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerId: string;
  let envId: string;
  let bootStatus: BootStatus;

  /** Index of the window tagged as the worker's init window. */
  async function initWindowIndex(api: ApiClient): Promise<number> {
    const { body } = await api.listPanes(workerId);
    const win = (body as Array<{ index: number; name: string }>).find((w) => w.name === 'init');
    expect(win, JSON.stringify(body)).toBeTruthy();
    return win!.index;
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, {
      name: `scripts-${Date.now()}`,
      setupScript: ENV_SETUP,
      initScript: ENV_INIT,
    })).id;
    const worker = await createWorker(request, {
      environmentId: envId,
      setupScript: workerSetup(1),
      initScript: WORKER_INIT_V1,
    });
    workerId = worker.id;
    bootStatus = await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('setup scripts run environment first, then worker, each logged under its kind', async ({ request }) => {
    expect(await execOk(request, workerId, 'cat /tmp/t2-setup-order')).toBe('env\nworker\n');
    expect(await execOk(request, workerId, 'cat /var/log/agentor/setup-environment.log')).toContain('ENV_SETUP_OUT_42');
    expect(await execOk(request, workerId, 'cat /var/log/agentor/setup-worker.log')).toContain('WORKER_SETUP_OUT_42');
    expect((await execOk(request, workerId, 'cat /tmp/t2-live-marker')).trim()).toBe('live-11');

    // The container log carries the output with a per-kind prefix.
    const res = await request.get(`/api/containers/${workerId}/logs?tail=5000`);
    expect(res.status()).toBe(200);
    const { logs } = await res.json();
    expect(logs).toContain('[setup:environment] ENV_SETUP_OUT_42');
    expect(logs).toContain('[setup:worker] WORKER_SETUP_OUT_42');
  });

  test('a failing setup script marks the setup step warn, and the boot still finishes', async () => {
    expect(bootStatus.state).toBe('ready');
    expect(bootStatus.settingsSource).toBe('live');
    const setup = bootPhase(bootStatus, 'setup');
    expect(setup?.status).toBe('warn');
    expect(setup?.label).toContain('environment exit 3');
    // The worker script after it and the launch still ran.
    expect(setup?.label).not.toContain('worker');
    expect(bootPhase(bootStatus, 'launch')?.status).toBe('done');
  });

  test('init windows: the environment\'s in window 0 "main", the worker\'s in window "init", both tagged', async ({ request }) => {
    const api = new ApiClient(request);
    const { body: windows } = await api.listPanes(workerId);
    const main = (windows as Array<{ index: number; name: string; id: string }>).find((w) => w.index === 0);
    expect(main?.name).toBe('main');
    expect(main?.id).toMatch(/^@\d+$/);
    const initIndex = await initWindowIndex(api);
    expect(initIndex).toBeGreaterThan(0);

    expect((await execOk(request, workerId, 'tmux show -wv -t main:0 @agentor-init')).trim()).toBe('environment');
    expect((await execOk(request, workerId, `tmux show -wv -t main:${initIndex} @agentor-init`)).trim()).toBe('worker');

    await expect.poll(async () => (await api.captureTmuxWindow(workerId, 0)).body.content ?? '', { timeout: 20_000 })
      .toContain('ENV_INIT_42');
    await expect.poll(async () => (await api.captureTmuxWindow(workerId, initIndex)).body.content ?? '', { timeout: 20_000 })
      .toContain('WORKER_INIT_43');
  });

  test('when an init script exits, a plain shell takes over its window', async ({ request }) => {
    const api = new ApiClient(request);
    const initIndex = await initWindowIndex(api);
    const target = `main:${initIndex}`;
    expect(await execOk(request, workerId, `tmux display -p -t ${target} '#{pane_start_command}'`)).toContain('init-window worker');

    // The script waits for this file, then exits on its own.
    await execOk(request, workerId, 'touch /tmp/t2-stop-init');
    try {
      await expect.poll(async () => {
        const out = await execOk(request, workerId, `tmux display -p -t ${target} '#{pane_dead}|#{pane_start_command}|#{pane_current_command}'`);
        return out.trim();
      }, { timeout: 30_000 }).toMatch(/^0\|[^|]*bash[^|]*\|bash$/);
    } finally {
      await execOk(request, workerId, 'rm -f /tmp/t2-stop-init');
    }
    // Same window, still tagged; the respawned shell is not the init script.
    expect(await execOk(request, workerId, `tmux display -p -t ${target} '#{pane_start_command}'`)).not.toContain('init-window');
    expect((await execOk(request, workerId, `tmux show -wv -t ${target} @agentor-init`)).trim()).toBe('worker');
    expect((await api.listPanes(workerId)).body.find((w: { name: string }) => w.name === 'init')?.index).toBe(initIndex);
  });

  test('changed scripts apply at the next start without a rebuild', async ({ request }) => {
    const api = new ApiClient(request);
    const patch = await api.updateContainerSettings(workerId, { setupScript: workerSetup(2), initScript: WORKER_INIT_V2 });
    expect(patch.status).toBe(200);
    expect(patch.body.pendingRebuild).toBeFalsy();
    expect(patch.body.setupScript).toBe(workerSetup(2));

    const prev = await readBootStatus(request, workerId);
    const restart = await api.restartContainer(workerId);
    expect(restart.status).toBe(200);
    const status = await waitForWorkerReady(request, workerId, { previousStartedAt: prev?.startedAt });
    expect(status.settingsSource).toBe('live');

    // The new worker setup script ran (after the environment's again).
    expect((await execOk(request, workerId, 'cat /tmp/t2-live-marker')).trim()).toBe('live-12');
    expect(await execOk(request, workerId, 'cat /tmp/t2-setup-order')).toBe('env\nworker\n');
    // The new worker init script runs in a fresh "init" window.
    const initIndex = await initWindowIndex(api);
    await expect.poll(async () => (await api.captureTmuxWindow(workerId, initIndex)).body.content ?? '', { timeout: 20_000 })
      .toContain('WORKER_INIT_V2_55');
    expect((await execOk(request, workerId, 'tmux show -wv -t main:0 @agentor-init')).trim()).toBe('environment');

    const { body } = await api.listContainers();
    expect(body.find((c: { id: string }) => c.id === workerId)?.pendingRebuild).toBeFalsy();
  });
});
