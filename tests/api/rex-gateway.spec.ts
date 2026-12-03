import { test, expect, type APIRequestContext } from '@playwright/test';
import net from 'node:net';
// `ssh2` ships as CommonJS; destructure from the default import so Playwright's
// ESM loader doesn't trip on named exports.
import ssh2 from 'ssh2';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import { createLightEnvironment, deleteEnvironmentQuietly, shq, waitForWorkerReady } from '../helpers/worker-exec';

const { Client, utils: sshUtils } = ssh2 as unknown as {
  Client: typeof import('ssh2').Client;
  utils: typeof import('ssh2').utils;
};

/**
 * The Rex terminal gateway (`PUT /api/account/rex`): one ssh endpoint per user
 * in which each of the user's workers is a Rex session and each tmux window a
 * tab (block label `agentor:<workerId>:@N`). The test plays the Rex client: it
 * logs in to the gateway with ssh2 (key saved via `PUT /api/account/ssh-key`)
 * and runs the gateway's `rex` CLI there. The gateway publishes its sshd on the
 * Docker host, i.e. on the test runner's loopback in the dockerized stack.
 * A dedicated non-admin user keeps the Rex state isolated.
 */

const GATEWAY_HOST = process.env.REX_GATEWAY_TEST_HOST || '127.0.0.1';

interface RexStatus {
  available: boolean;
  enabled: boolean;
  username: string;
  host: string;
  port: number;
  sshUrl: string;
  hasSshKey: boolean;
  gatewayStatus: string;
  message?: string;
}

interface SshResult { code: number; stdout: string; stderr: string }

function sshExec(port: number, username: string, privateKey: string, command: string): Promise<SshResult> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      client.end();
      reject(new Error(`ssh exec timed out: ${command}`));
    }, 45_000);
    client.on('ready', () => {
      client.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          client.end();
          reject(err);
          return;
        }
        stream.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        stream.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        stream.on('close', (code: number | null) => {
          clearTimeout(timer);
          client.end();
          resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr });
        });
      });
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // The gateway container can go away mid-handshake (Rex turned off, a
    // ban): ssh2 then only emits 'close'. (A no-op once the exec resolved.)
    client.on('close', () => {
      clearTimeout(timer);
      reject(new Error('ssh connection closed'));
    });
    client.connect({
      host: GATEWAY_HOST,
      port,
      username,
      privateKey,
      readyTimeout: 20_000,
      // The gateway's host keys are generated on its first start.
      hostVerifier: () => true,
    });
  });
}

/** Resolves once the port answers with an SSH banner. */
async function waitForSshBanner(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: GATEWAY_HOST, port });
        const timer = setTimeout(() => { socket.destroy(); reject(new Error('banner timeout')); }, 3000);
        socket.once('data', (chunk: Buffer) => {
          clearTimeout(timer);
          socket.destroy();
          if (chunk.toString('utf8').startsWith('SSH-')) resolve();
          else reject(new Error(`unexpected banner ${chunk.toString('utf8').slice(0, 40)}`));
        });
        socket.once('error', (err) => { clearTimeout(timer); reject(err); });
      });
      return;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`no ssh banner on ${GATEWAY_HOST}:${port} after ${timeoutMs} ms (${last})`);
}

/** Every `{block_id, label}` object nested in a window's layers. */
function collectBlockLabels(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectBlockLabels(item, out);
  } else if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.block_id === 'string' && typeof obj.label === 'string') out.push(obj.label);
    for (const value of Object.values(obj)) if (value && typeof value === 'object') collectBlockLabels(value, out);
  }
  return out;
}

interface Tab { label: string; windowId: string; blocks: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.describe.serial('Rex terminal gateway', () => {
  test.describe.configure({ timeout: 240_000 });

  let user: CreatedUser | undefined;
  let ctx: APIRequestContext;
  let envId: string;
  let workerId: string;
  let displayName: string;
  let privateKey: string;
  let status: RexStatus;
  let sessionId: string;

  async function getRex(): Promise<RexStatus> {
    const res = await ctx.get('/api/account/rex');
    expect(res.status()).toBe(200);
    return res.json();
  }

  async function rex(command: string): Promise<any> {
    const r = await sshExec(status.port, status.username, privateKey, command);
    if (r.code !== 0) throw new Error(`\`${command}\` exited ${r.code}: ${r.stderr.slice(0, 300)}`);
    return JSON.parse(r.stdout);
  }

  async function tabs(session = sessionId): Promise<Tab[]> {
    const view = await rex(`rex api call -s ${shq(session)} session.view`);
    return ((view?.windows ?? []) as Array<{ label?: string; window_id?: string; layers?: unknown }>).map((w) => ({
      label: w.label ?? '',
      windowId: w.window_id ?? '',
      blocks: collectBlockLabels(w.layers),
    }));
  }

  /** A shell command run as the user's gateway account (exit code + output). */
  async function gatewayShell(command: string): Promise<SshResult> {
    return sshExec(status.port, status.username, privateKey, command);
  }

  /** The user's Rex sessions (id + label), in Rex's order. */
  async function sessions(): Promise<Array<{ session_id: string; label: string }>> {
    const ls = await rex('rex ls --json');
    return (ls.sessions ?? []) as Array<{ session_id: string; label: string }>;
  }

  /** A new tmux window (via the API) and the Rex tab mirroring it. */
  async function paneWithTab(): Promise<{ id: string; index: number; block: string; tab: Tab }> {
    const created = await new ApiClient(ctx).createPane(workerId, `rexfix-${Math.random().toString(36).slice(2, 8)}`);
    expect(created.status).toBe(201);
    const block = `agentor:${workerId}:${created.body.id}`;
    let tab: Tab | undefined;
    await expect.poll(async () => {
      tab = (await tabs().catch(() => [] as Tab[])).find((t) => t.blocks.includes(block));
      return !!tab;
    }, { timeout: 20_000, intervals: [1000] }).toBe(true);
    return { id: created.body.id, index: created.body.index, block, tab: tab! };
  }

  async function paneIds(): Promise<string[]> {
    const { status: code, body } = await new ApiClient(ctx).listPanes(workerId);
    expect(code).toBe(200);
    return (body as Array<{ id: string }>).map((w) => w.id);
  }

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    user = await createTestUser('Rex Gateway');
    ctx = await signedInContext(user.email, user.password);
    const first = await getRex();
    test.skip(!first.available, 'the Rex gateway is turned off on this server (REX_GATEWAY=off)');

    envId = (await createLightEnvironment(ctx, { name: `rex-${Date.now()}` })).id;
    displayName = `rex-worker-${Date.now().toString(36)}`;
    const worker = await createWorker(ctx, { displayName, environmentId: envId });
    workerId = worker.id;
    await waitForWorkerReady(ctx, workerId);
  });

  test.afterAll(async () => {
    if (ctx) await ctx.put('/api/account/rex', { data: { enabled: false } }).catch(() => undefined);
    if (workerId) await cleanupWorker(ctx, workerId);
    await deleteEnvironmentQuietly(ctx, envId);
    await ctx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('Rex starts disabled; the toggle validates its body', async () => {
    const initial = await getRex();
    expect(initial.available).toBe(true);
    expect(initial.enabled).toBe(false);
    expect(initial.sshUrl).toBe('');
    expect(initial.hasSshKey).toBe(false);
    expect(typeof initial.port).toBe('number');

    expect((await ctx.put('/api/account/rex', { data: {} })).status()).toBe(400);
    expect((await ctx.put('/api/account/rex', { data: { enabled: 'yes' } })).status()).toBe(400);
  });

  test('enabling Rex provisions a gateway account the user reaches over ssh with their key', async () => {
    const pair = sshUtils.generateKeyPairSync('ed25519', { comment: 'rex-gateway-test' });
    privateKey = pair.private;
    const putKey = await ctx.put('/api/account/ssh-key', { data: { sshPublicKey: pair.public } });
    expect(putKey.status()).toBe(200);
    expect((await getRex()).hasSshKey).toBe(true);

    const res = await ctx.put('/api/account/rex', { data: { enabled: true }, timeout: 90_000 });
    expect(res.status(), await res.text()).toBe(200);
    status = await res.json();
    expect(status.enabled).toBe(true);
    expect(status.username).toMatch(/^[a-z_][a-z0-9_-]*$/);
    expect(status.sshUrl).toBe(`ssh://${status.username}@${status.host.includes(':') ? `[${status.host}]` : status.host}:${status.port}`);

    await expect.poll(async () => (await getRex()).gatewayStatus, { timeout: 120_000, intervals: [2000] }).toBe('running');
    status = await getRex();
    expect(status.message).toBeUndefined();

    await waitForSshBanner(status.port, 60_000);
    // One session per worker, labelled with the worker's display name.
    await expect.poll(async () => {
      const ls = await rex('rex ls --json').catch(() => ({ sessions: [] }));
      return (ls.sessions ?? []).map((s: { label?: string }) => s.label);
    }, { timeout: 60_000, intervals: [2000] }).toEqual([displayName]);
    const ls = await rex('rex ls --json');
    sessionId = ls.sessions[0].session_id;
    expect(typeof sessionId).toBe('string');
  });

  test('each tmux window is a tab labelled with its name; its block is labelled agentor:<workerId>:@N', async () => {
    const { body: windows } = await new ApiClient(ctx).listPanes(workerId);
    const expected = (windows as Array<{ id: string; name: string }>).map((w) => ({ label: w.name, block: `agentor:${workerId}:${w.id}` }));
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.find((w) => w.label === 'main')).toBeTruthy();

    await expect.poll(async () => {
      const current = await tabs().catch(() => [] as Tab[]);
      return expected.every((e) => current.some((t) => t.label === e.label && t.blocks.includes(e.block)));
    }, { timeout: 30_000, intervals: [1500] }).toBe(true);
    const current = await tabs();
    for (const tab of current) {
      for (const block of tab.blocks) expect(block).toMatch(new RegExp(`^agentor:${workerId}:@\\d+$`));
    }
  });

  test('a tmux window created through the API appears as a tab, and goes away with it', async () => {
    const api = new ApiClient(ctx);
    const name = `rextab-${Math.random().toString(36).slice(2, 8)}`;
    const created = await api.createPane(workerId, name);
    expect(created.status).toBe(201);
    const block = `agentor:${workerId}:${created.body.id}`;

    await expect.poll(async () => {
      const current = await tabs().catch(() => [] as Tab[]);
      return current.some((t) => t.label === name && t.blocks.includes(block));
    }, { timeout: 20_000, intervals: [1000] }).toBe(true);

    expect((await api.deletePane(workerId, created.body.index)).status).toBe(200);
    await expect.poll(async () => {
      const current = await tabs().catch(() => null);
      return current !== null && !current.some((t) => t.blocks.includes(block));
    }, { timeout: 20_000, intervals: [1000] }).toBe(true);
  });

  test('closing a tab in Rex kills its tmux window', async () => {
    const pane = await paneWithTab();
    await rex(`rex api call -s ${shq(sessionId)} session.close_window ${shq(JSON.stringify({ window_id: pane.tab.windowId }))}`);
    await expect.poll(async () => (await paneIds()).includes(pane.id), { timeout: 20_000, intervals: [1000] }).toBe(false);
  });

  test('a tab whose attach program exits keeps its tmux window and comes back', async () => {
    const pane = await paneWithTab();
    // The user's own process: kill it like a crash would end it. The bracket
    // keeps pkill from matching the shell that runs it.
    const killed = await gatewayShell(`pkill -KILL -f ${shq(`agentor-attac[h] ${workerId} ${pane.id}$`)}`);
    expect(killed.code, killed.stderr).toBe(0);

    // A program exit is no user close: the window survives (the kill of a
    // user close would come 750 ms after the tab closed) …
    await sleep(4000);
    expect(await paneIds()).toContain(pane.id);
    // … and the sync opens a fresh tab for it.
    await expect.poll(async () => {
      const current = await tabs().catch(() => [] as Tab[]);
      return current.some((t) => t.blocks.includes(pane.block) && t.windowId !== pane.tab.windowId);
    }, { timeout: 30_000, intervals: [1000] }).toBe(true);
    expect(await paneIds()).toContain(pane.id);
    expect((await new ApiClient(ctx).deletePane(workerId, pane.index)).status).toBe(200);
  });

  test('gateway accounts reach only the orchestrator and DNS', async () => {
    const health = await gatewayShell("curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://agentor-orchestrator:3000/api/health");
    expect(health.stdout).toBe('200');

    // The Docker host behind the bridge gateway (Traefik and other published
    // ports live there) and loopback services (sshd here; other accounts'
    // servers) are refused: curl exit 7 = could not connect.
    const gateway = await gatewayShell(
      'python3 -c \'import socket, struct\nfor l in open("/proc/net/route").readlines()[1:]:\n    f = l.split()\n    if f[1] == "00000000": print(socket.inet_ntoa(struct.pack("<L", int(f[2], 16))))\'',
    );
    const gw = gateway.stdout.trim().split('\n')[0] ?? '';
    expect(gw, gateway.stderr).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    for (const target of [`http://${gw}:80/`, `http://${gw}:443/`, 'http://127.0.0.1:22/']) {
      const r = await gatewayShell(`curl -s -o /dev/null --max-time 10 ${target}; echo "exit=$?"`);
      expect(r.stdout.trim(), target).toBe('exit=7');
    }
  });

  test('a session moved in Rex right after a dashboard reorder is kept', async () => {
    const api = new ApiClient(ctx);
    const secondName = `rex-second-${Date.now().toString(36)}`;
    const created = await api.createContainer({ displayName: secondName, environmentId: envId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const second = created.body.id as string;
    try {
      await expect.poll(async () => (await sessions().catch(() => [])).length, { timeout: 60_000, intervals: [1500] }).toBe(2);

      // Dashboard order: second worker first → Rex follows.
      expect((await api.reorderContainers([second, workerId])).status).toBe(200);
      await expect.poll(async () => (await sessions().catch(() => [])).map((x) => x.label), { timeout: 20_000, intervals: [500] })
        .toEqual([secondName, displayName]);

      // At once, the user drags the first worker's session back to the top.
      const current = await sessions();
      const first = current.find((x) => x.label === displayName)!.session_id;
      const other = current.find((x) => x.label === secondName)!.session_id;
      await rex(`rex api call -s ${shq(first)} session.move ${shq(JSON.stringify({ session_id: first, before_session_id: other }))}`);

      // The move wins: the worker order follows it and the sessions stay put
      // over later passes (5 s each).
      await expect.poll(async () => {
        const { body } = await api.listContainers();
        return (body as Array<{ id: string }>).map((c) => c.id);
      }, { timeout: 20_000, intervals: [1000] }).toEqual([workerId, second]);
      await sleep(12_000);
      expect((await sessions()).map((x) => x.label)).toEqual([displayName, secondName]);
    } finally {
      await cleanupWorker(ctx, second);
    }
    await expect.poll(async () => (await sessions().catch(() => [])).map((x) => x.label), { timeout: 30_000, intervals: [1500] })
      .toEqual([displayName]);
    sessionId = (await sessions())[0]!.session_id;
  });

  test('a banned user loses gateway access until unbanned', async ({ request }) => {
    const ban = await request.post('/api/auth/admin/ban-user', { data: { userId: user!.id, banReason: 'rex test' } });
    expect(ban.status(), await ban.text()).toBe(200);
    try {
      await expect.poll(async () => {
        try {
          await sshExec(status.port, status.username, privateKey, 'true');
          return 'logged in';
        } catch {
          return 'refused';
        }
      }, { timeout: 60_000, intervals: [2000] }).toBe('refused');
    } finally {
      const unban = await request.post('/api/auth/admin/unban-user', { data: { userId: user!.id } });
      expect(unban.status(), await unban.text()).toBe(200);
    }
    // Rex is still turned on: the account comes back (with the user's key).
    await expect.poll(async () => {
      try {
        return (await sshExec(status.port, status.username, privateKey, 'echo ok')).stdout.trim();
      } catch {
        return 'refused';
      }
    }, { timeout: 90_000, intervals: [2000] }).toBe('ok');
    // The ban ended the user's sessions: sign in again.
    await ctx.dispose().catch(() => undefined);
    ctx = await signedInContext(user!.email, user!.password);
    const again = await getRex();
    expect(again.enabled).toBe(true);
    expect(again.username).toBe(status.username);
    await expect.poll(async () => (await sessions().catch(() => [])).map((x) => x.label), { timeout: 60_000, intervals: [2000] })
      .toEqual([displayName]);
  });

  test('disabling Rex removes the gateway account: ssh logins fail', async () => {
    const res = await ctx.put('/api/account/rex', { data: { enabled: false }, timeout: 90_000 });
    expect(res.status()).toBe(200);
    const off = (await res.json()) as RexStatus;
    expect(off.enabled).toBe(false);
    expect(off.sshUrl).toBe('');

    await expect.poll(async () => {
      try {
        await sshExec(status.port, status.username, privateKey, 'true');
        return 'logged in';
      } catch {
        return 'refused';
      }
    }, { timeout: 30_000, intervals: [2000] }).toBe('refused');
  });
});

test.describe('Rex gateway usernames', () => {
  test.describe.configure({ timeout: 180_000 });

  test('two users whose emails share the local part turn Rex on at once and get different usernames', async ({ request }) => {
    const local = `rexdup${Date.now().toString(36)}`;
    const users: Array<{ id: string; email: string; password: string }> = [];
    const contexts: APIRequestContext[] = [];
    try {
      for (const domain of ['a.example', 'b.example']) {
        const email = `${local}@${domain}`;
        const password = `rexdup-pass-${Date.now()}`;
        const res = await request.post('/api/users', { data: { email, password, name: `Rex dup ${domain}`, role: 'user' } });
        expect(res.status(), await res.text()).toBe(201);
        users.push({ id: (await res.json()).id, email, password });
      }
      for (const u of users) contexts.push(await signedInContext(u.email, u.password));
      const first = (await (await contexts[0]!.get('/api/account/rex')).json()) as RexStatus;
      test.skip(!first.available, 'the Rex gateway is turned off on this server (REX_GATEWAY=off)');

      const results = await Promise.all(contexts.map((c) => c.put('/api/account/rex', { data: { enabled: true }, timeout: 90_000 })));
      const names: string[] = [];
      for (const r of results) {
        expect(r.status(), await r.text()).toBe(200);
        names.push(((await r.json()) as RexStatus).username);
      }
      expect(names[0]).not.toBe(names[1]);
      for (const name of names) expect(name.startsWith(local)).toBe(true);
    } finally {
      for (const c of contexts) {
        await c.put('/api/account/rex', { data: { enabled: false }, timeout: 90_000 }).catch(() => undefined);
        await c.dispose().catch(() => undefined);
      }
      for (const u of users) await deleteTestUser(u.id);
    }
  });
});
