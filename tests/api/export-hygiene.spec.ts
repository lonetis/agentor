import { test, expect } from '@playwright/test';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { createLightEnvironment, deleteEnvironmentQuietly, execOk, waitForWorkerReady } from '../helpers/worker-exec';
import { readTar } from '../helpers/tar';

/** Names in the orchestrator's `<DATA_DIR>/tmp`, or null without a docker CLI. */
function orchestratorTempEntries(): string[] | null {
  try {
    const out = execFileSync('docker', ['exec', 'agentor-orchestrator', 'sh', '-c', 'ls -1 /data/tmp 2>/dev/null || true'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * An export bundle never carries the owner's non-portable secrets. In the
 * agent-data volume (`agents.tar.gz`) those are, besides the agents' OAuth
 * files: the VS Code tunnel CLI's login / tunnel registration (`.vscode/cli`)
 * and the SSH app's host keys (`.agentor/ssh-host-keys`). Everything else in
 * the volume (agent history, settings, other VS Code data) is kept.
 *
 * The rootfs filter (git / registry credential stores, runtime secrets) uses
 * the same entry filter; a rootfs export takes minutes, so it is not exercised
 * here.
 */
test.describe.serial('Export hygiene', () => {
  test.describe.configure({ timeout: 240_000 });

  let envId: string | undefined;
  let workerId: string | undefined;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, { name: `export-hygiene-${Date.now()}` })).id;
    workerId = (await createWorker(request, { environmentId: envId })).id;
    // The agent-data symlinks (~/.vscode → ~/.agent-data/.vscode, …) exist once
    // the boot is through.
    await waitForWorkerReady(request, workerId!);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('agents.tar.gz leaves out the VS Code tunnel login and the SSH host keys, keeps the rest', async ({ request }) => {
    await execOk(request, workerId!, [
      'set -e',
      'mkdir -p ~/.vscode/cli ~/.agent-data/.agentor/ssh-host-keys ~/.claude',
      'echo TUNNEL-TOKEN-SECRET > ~/.vscode/cli/token.json',
      'echo TUNNEL-REGISTRATION > ~/.vscode/cli/code_tunnel.json',
      'echo kept > ~/.vscode/keep-me.txt',
      'echo HOST-KEY-SECRET > ~/.agent-data/.agentor/ssh-host-keys/ssh_host_ed25519_key',
      'echo kept > ~/.claude/keep-me.txt',
    ].join('\n'));

    const exported = await new ApiClient(request).exportWorker(workerId!, false);
    expect(exported.status).toBe(200);
    const bundle = readTar(Buffer.from(exported.body));
    const agents = bundle.find((e) => e.name === 'agents.tar.gz');
    expect(agents, 'agents.tar.gz entry').toBeTruthy();
    const entries = readTar(zlib.gunzipSync(agents!.data));
    const names = entries.map((e) => e.name.replace(/\/$/, ''));

    // Kept: ordinary agent and VS Code data.
    expect(names).toContain('.agent-data/.vscode/keep-me.txt');
    expect(names).toContain('.agent-data/.claude/keep-me.txt');
    // Left out: the tunnel CLI directory and the host keys, with everything below them.
    expect(names.filter((n) => n === '.agent-data/.vscode/cli' || n.startsWith('.agent-data/.vscode/cli/'))).toEqual([]);
    expect(names.filter((n) => n.startsWith('.agent-data/.agentor/ssh-host-keys'))).toEqual([]);
    // No secret value made it into any kept file either.
    for (const e of entries) {
      const text = e.data.toString('latin1');
      expect(text, e.name).not.toContain('TUNNEL-TOKEN-SECRET');
      expect(text, e.name).not.toContain('HOST-KEY-SECRET');
    }
  });

  test('an export abandoned while the bundle is prepared stops and removes its temp files', async ({ request }) => {
    const before = orchestratorTempEntries();
    test.skip(before === null, 'docker CLI not available to the test runner');
    // A rootfs export takes minutes to prepare; give up after a few seconds.
    await request.get(`${new ApiClient(request).baseUrl}/api/containers/${workerId}/export?includeRootfs=true`, { timeout: 4_000 })
      .then(() => { throw new Error('the export answered before the client gave up'); }, () => undefined);
    const started = orchestratorTempEntries()!.filter((e) => e.startsWith('export-') && !before!.includes(e));
    // The abandoned export's directory (and any other export started meanwhile)
    // goes away within seconds instead of after the whole rootfs was written.
    await expect.poll(() => orchestratorTempEntries()!.filter((e) => started.includes(e)), { timeout: 30_000, intervals: [1000] }).toEqual([]);
  });
});

