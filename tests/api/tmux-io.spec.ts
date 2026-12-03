import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment } from '../helpers/worker-lifecycle';

/** Polls a tmux window until its captured content matches. */
async function waitForCapture(api: ApiClient, workerId: string, windowIndex: number, pattern: RegExp, history?: number): Promise<string> {
  let content = '';
  await expect.poll(async () => {
    const { body } = await api.captureTmuxWindow(workerId, windowIndex, history);
    content = body.content ?? '';
    return pattern.test(content);
  }, { timeout: 20_000 }).toBe(true);
  return content;
}

test.describe.serial('Tmux send-keys / capture API', () => {
  let workerId: string;
  let windowIndex: number;
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request)).id;
    workerId = (await createWorker(request, { environmentId: envId })).id;
    // Deliberately right after the container started, before the boot has
    // created the tmux session: the API waits for the session.
    const { status, body } = await new ApiClient(request).createPane(workerId, `io-${Date.now()}`);
    expect(status).toBe(201);
    windowIndex = body.index;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await cleanupEnvironment(request, envId);
  });

  test('typed text + Enter runs in the window and the capture shows its output', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.sendTmuxKeys(workerId, windowIndex, { text: 'echo "SUM=$((20+22))"', enter: true });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    // `SUM=$((` is what the shell echoes back; `SUM=42` only appears once it ran.
    await waitForCapture(api, workerId, windowIndex, /SUM=42/);
  });

  test('named keys are sent before the text (C-c interrupts a running command)', async ({ request }) => {
    const api = new ApiClient(request);
    await api.sendTmuxKeys(workerId, windowIndex, { text: 'sleep 1000', enter: true });
    const { status } = await api.sendTmuxKeys(workerId, windowIndex, { keys: ['C-c'], text: 'echo "AFTER=$((1+1))"', enter: true });
    expect(status).toBe(200);
    await waitForCapture(api, workerId, windowIndex, /AFTER=2/);
  });

  test('text starting with a dash is typed, not parsed as tmux options', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.sendTmuxKeys(workerId, windowIndex, { text: '- item --help' })).status).toBe(200);
    await waitForCapture(api, workerId, windowIndex, /- item --help$/m);
    // Clear the unsubmitted line again.
    expect((await api.sendTmuxKeys(workerId, windowIndex, { keys: ['C-u'] })).status).toBe(200);
  });

  test('history includes scrollback beyond the visible screen', async ({ request }) => {
    const api = new ApiClient(request);
    await api.sendTmuxKeys(workerId, windowIndex, { text: 'seq 1001 1300', enter: true });
    const visible = await waitForCapture(api, workerId, windowIndex, /^1300$/m);
    expect(visible).not.toMatch(/^1001$/m);
    const withHistory = await waitForCapture(api, workerId, windowIndex, /^1001$/m, 2000);
    expect(withHistory).toMatch(/^1300$/m);
  });

  test('keys reach the program while the window is scrolled back in copy mode', async ({ request }) => {
    const api = new ApiClient(request);
    const tmux = async (args: string) => {
      const { status, body } = await api.execCommand(workerId, { command: `tmux ${args}` });
      expect(status).toBe(200);
      return String(body.stdout ?? '').trim();
    };
    // What the mouse wheel does: copy mode that exits at the bottom, scrolled up.
    await tmux(`copy-mode -e -t main:${windowIndex} \\; send-keys -t main:${windowIndex} -X -N 5 scroll-up`);
    expect(await tmux(`display -p -t main:${windowIndex} '#{pane_in_mode}'`)).toBe('1');
    const { status } = await api.sendTmuxKeys(workerId, windowIndex, { text: 'echo "MODE=$((6*7))"', enter: true });
    expect(status).toBe(200);
    await waitForCapture(api, workerId, windowIndex, /^MODE=42$/m);
    expect(await tmux(`display -p -t main:${windowIndex} '#{pane_in_mode}'`)).toBe('0');
  });

  test('unknown window returns 404', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.captureTmuxWindow(workerId, 99)).status).toBe(404);
    expect((await api.sendTmuxKeys(workerId, 99, { text: 'x' })).status).toBe(404);
  });

  test('validates input', async ({ request }) => {
    const api = new ApiClient(request);
    for (const data of [
      {},
      { keys: 'C-c' },
      { keys: ['rm -rf /'] },
      { keys: ['-t'] },
      { text: 42 },
      { enter: 'yes' },
    ]) {
      const { status } = await api.sendTmuxKeys(workerId, windowIndex, data);
      expect(status, JSON.stringify(data)).toBe(400);
    }
    expect((await api.sendTmuxKeys(workerId, 'abc', { text: 'x' })).status).toBe(400);
    expect((await api.captureTmuxWindow(workerId, windowIndex, -1)).status).toBe(400);
    expect((await api.captureTmuxWindow(workerId, windowIndex, 'lots')).status).toBe(400);
  });

  test('returns 404 for an unknown worker', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.captureTmuxWindow('00000000-0000-4000-8000-000000000000', 0)).status).toBe(404);
  });

  // Last: it stops the worker's tmux server.
  test('a worker whose tmux session never appears answers 409 after waiting for it', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.execCommand(workerId, { command: 'tmux kill-server' })).status).toBe(200);
    const started = Date.now();
    const { status, body } = await api.createPane(workerId, 'too-early');
    expect(status, JSON.stringify(body)).toBe(409);
    expect(String(body.message)).toContain('not ready yet');
    expect(Date.now() - started).toBeGreaterThan(15_000);
  });
});
