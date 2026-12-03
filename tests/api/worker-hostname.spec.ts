import { test, expect, type APIRequestContext } from '@playwright/test';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerBooted } from '../helpers/worker-lifecycle';
import { TerminalWsClient } from '../helpers/terminal-ws';

// Test workers run in a lightweight environment (no Docker-in-Docker → not
// privileged, no -docker volume): one per Playwright worker process.
let lightEnvId: string | undefined;
const newWorker = (request: APIRequestContext, overrides: Record<string, unknown> = {}) =>
  createWorker(request, { environmentId: lightEnvId, ...overrides });

test.beforeAll(async ({ request }) => {
  lightEnvId = (await createTestEnvironment(request)).id;
});

test.afterAll(async ({ request }) => {
  await cleanupEnvironment(request, lightEnvId);
});

/**
 * Worker identity:
 * - `id` is the worker's stable UUID v4 (the resource identity, used in every
 *   `/api/containers/:id` route, unchanged across rebuild/unarchive).
 * - `containerId` is the current Docker container ID (changes on rebuild).
 * - `containerName` is `<containerPrefix>-<id>`.
 * - No custom hostname is set, so Docker defaults the in-container `hostname` to
 *   the short container id (the first 12 chars of `containerId`).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test.describe('worker identity & default hostname', () => {
  /** The worker's `hostname`, read through the terminal WebSocket of window 0. */
  async function readHostname(request: APIRequestContext, workerId: string): Promise<string> {
    // Window 0's shell is started by the boot's last (launch) phase, which runs
    // just after the boot reports ready: until then the window shows the
    // loading screen and typed input is lost. So wait for the boot, then send
    // the command until the shell answers — rather than waiting for a prompt,
    // which tmux's status-line redraws can bury in the output.
    await waitForWorkerBooted(request, workerId);
    const ws = new TerminalWsClient(workerId);
    try {
      await ws.connect();
      const tag = `HN${Date.now().toString(36)}`;
      // Matches only the printed result: the echoed command has `%s` there.
      const pattern = new RegExp(`A_${tag}_([a-z0-9-]+)_${tag}_Z`, 'g');
      const deadline = Date.now() + 60_000;
      for (;;) {
        ws.sendLine(`printf 'A_${tag}_%s_${tag}_Z\\n' "$(hostname)"`);
        try {
          await ws.waitForOutput(new RegExp(pattern.source), 5_000);
          break;
        } catch (err) {
          if (Date.now() > deadline) throw err;
        }
      }
      const matches = [...ws.getBuffer().matchAll(pattern)];
      return matches[matches.length - 1][1];
    } finally {
      ws.close();
    }
  }

  test('auto-generated worker: id is a UUID, hostname is the docker short id', async ({ request }) => {
    const worker = await newWorker(request);
    try {
      expect(worker.id).toBeTruthy();
      expect(worker.id).toMatch(UUID);
      // containerName is `<prefix>-<id>` with no doubled prefix.
      expect(worker.containerName).toBe(`agentor-worker-${worker.id}`);
      expect(worker.containerName).not.toContain('agentor-worker-agentor-worker');
      // containerId is the Docker container id (64 hex), distinct from the worker id.
      expect(typeof worker.containerId).toBe('string');
      expect(worker.containerId).toMatch(/^[0-9a-f]{12,}$/);

      // The default hostname is the short container id (first 12 chars of containerId).
      const hostname = await readHostname(request, worker.id as string);
      expect(hostname).toBe((worker.containerId as string).slice(0, 12));
    } finally {
      await cleanupWorker(request, worker.id as string);
    }
  });

  test('custom display name: id is still a UUID, displayName is the label', async ({ request }) => {
    const worker = await newWorker(request, { displayName: 'my-custom-label' });
    try {
      expect(worker.displayName).toBe('my-custom-label');
      expect(worker.id).toMatch(UUID);
      expect(worker.id).not.toBe('my-custom-label');
      expect(worker.containerName).toBe(`agentor-worker-${worker.id}`);
      expect(worker.containerName).not.toContain('agentor-worker-agentor-worker');

      const hostname = await readHostname(request, worker.id as string);
      expect(hostname).toBe((worker.containerId as string).slice(0, 12));
    } finally {
      await cleanupWorker(request, worker.id as string);
    }
  });
});
