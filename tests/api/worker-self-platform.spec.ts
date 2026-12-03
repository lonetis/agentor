import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execOk,
  waitForWorkerReady,
  workerSelf,
  type WorkerHttpResponse,
} from '../helpers/worker-exec';

/**
 * A worker acting on the platform as its owner — only with platform access
 * `owner`:
 *   - the platform proxy `/api/worker-self/platform/<path below /api>`, which
 *     re-dispatches to the REST routes as the owner with the role `user` and a
 *     deny list (account, users, auth, setup, worker-self, Rex gateway, worker
 *     export / import) that path tricks must not get around;
 *   - the worker MCP endpoint `/api/worker-self/mcp` (Streamable HTTP, no
 *     OAuth), which the agents inside the worker are registered with.
 * Every request is a curl run inside the worker.
 */

const MCP_HEADERS = {
  Accept: 'application/json, text/event-stream',
  'MCP-Protocol-Version': '2025-06-18',
};

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  result?: any;
  error?: { code: number; message: string };
}

/** The JSON-RPC message with `id` from a Streamable HTTP response body — a
 * plain JSON body or an SSE stream (`data:` lines). */
function parseMcpMessage(text: string, id: number): JsonRpcMessage | undefined {
  const trimmed = text.trim();
  const messages: JsonRpcMessage[] = [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  } else {
    for (const event of trimmed.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      try {
        messages.push(JSON.parse(data));
      } catch {
        // keep-alive or torn frame
      }
    }
  }
  return messages.find((m) => m.id === id) ?? messages[messages.length - 1];
}

async function mcp(
  request: Parameters<typeof workerSelf>[0],
  workerId: string,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<WorkerHttpResponse & { message?: JsonRpcMessage }> {
  const res = await workerSelf(request, workerId, 'POST', '/mcp', { jsonrpc: '2.0', id, method, params }, {
    headers: MCP_HEADERS,
    timeoutSeconds: 90,
  });
  return { ...res, message: res.status === 200 ? parseMcpMessage(res.text, id) : undefined };
}

test.describe.serial('Worker platform proxy and worker MCP endpoint', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerId: string;
  let envId: string;
  let ownerId: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, { name: `ws-platform-${Date.now()}`, platformAccess: 'owner' })).id;
    const worker = await createWorker(request, { environmentId: envId });
    workerId = worker.id;
    ownerId = (await new ApiClient(request).getCurrentUser()).body.id;
    await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('the proxy calls REST routes as the owner with the role user', async ({ request }) => {
    const list = await workerSelf(request, workerId, 'GET', '/platform/containers');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    const ids = (list.body as Array<{ id: string; userId: string }>).map((c) => c.id);
    expect(ids).toContain(workerId);
    // The owner is an admin, but the worker acts as a plain user: only the
    // owner's workers, never everyone's.
    for (const c of list.body as Array<{ userId: string }>) expect(c.userId).toBe(ownerId);

    // The /api prefix is optional.
    const prefixed = await workerSelf(request, workerId, 'GET', '/platform/api/environments');
    expect(prefixed.status).toBe(200);
    expect((prefixed.body as Array<{ id: string }>).map((e) => e.id)).toContain(envId);

    // Admin-only routes refuse: the role is downgraded.
    expect((await workerSelf(request, workerId, 'GET', '/platform/settings')).status).toBe(403);
    expect((await workerSelf(request, workerId, 'GET', '/platform/logs')).status).toBe(403);
  });

  test('the proxy can change the platform (rename this worker)', async ({ request }) => {
    const newName = `ws-platform-renamed-${Date.now()}`;
    const res = await workerSelf(request, workerId, 'PATCH', `/platform/containers/${workerId}`, { displayName: newName });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe(newName);
    const { body } = await new ApiClient(request).listContainers();
    expect(body.find((c: { id: string }) => c.id === workerId)?.displayName).toBe(newName);
  });

  test('the deny list holds, including against path tricks', async ({ request }) => {
    const denied: Array<[string, string]> = [
      ['GET', '/platform/account/env-vars'],
      ['GET', '/platform/account/ssh-keys'],
      ['GET', '/platform/account/me'],
      ['GET', '/platform/users'],
      ['GET', '/platform/worker-self/info'],
      ['GET', '/platform/auth/get-session'],
      ['GET', '/platform/setup/status'],
      ['POST', '/platform/rex-gateway/windows'],
      ['POST', '/platform/containers/import'],
      ['GET', `/platform/containers/${workerId}/export`],
      // Spelling variants of /api/account/env-vars.
      ['GET', '/platform/containers/%2e%2e/account/env-vars'],
      ['GET', '/platform/containers/%2E%2E/account/env-vars'],
      ['GET', '/platform/containers/../account/env-vars'],
      ['GET', '/platform/containers/..%2faccount/env-vars'],
      ['GET', '/platform/%61ccount/env-vars'],
      ['GET', '/platform/ACCOUNT/env-vars'],
      ['GET', '/platform//account/env-vars'],
      ['GET', '/platform/api/account/env-vars'],
    ];
    for (const [method, path] of denied) {
      const res = await workerSelf(request, workerId, method, path);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.text, `${method} ${path}`).not.toContain('envVars');
    }
  });

  test('credentials sent along are dropped: the proxy never acts as anyone but the worker\'s owner-as-user', async ({ request }) => {
    // The test's own admin session cookie and a forged internal capability.
    const state = await request.storageState();
    const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    expect(cookie).not.toBe('');
    const res = await workerSelf(request, workerId, 'GET', '/platform/settings', undefined, {
      headers: { Cookie: cookie, 'x-agentor-internal-auth': 'forged-capability', Authorization: 'Bearer forged' },
    });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('worker MCP: initialize identifies the worker', async ({ request }) => {
    const init = await mcp(request, workerId, 1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'agentor-tests', version: '1.0.0' },
    });
    expect(init.status).toBe(200);
    const result = init.message?.result;
    expect(result, init.text.slice(0, 500)).toBeTruthy();
    expect(result.serverInfo.name).toBe('agentor');
    expect(result.capabilities.tools).toBeTruthy();
    expect(result.instructions).toContain('You are running inside an Agentor worker');
    expect(result.instructions).toContain(workerId);

    // The initialized notification is accepted (no response body).
    const notified = await workerSelf(request, workerId, 'POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, {
      headers: MCP_HEADERS,
    });
    expect([200, 202]).toContain(notified.status);
  });

  test('worker MCP: tools/list offers platform tools but no account, user or admin tools', async ({ request }) => {
    const res = await mcp(request, workerId, 2, 'tools/list');
    expect(res.status).toBe(200);
    const tools: Array<{ name: string }> = res.message?.result?.tools ?? [];
    const names = tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(20);
    expect(names).toEqual(expect.arrayContaining([
      'list_containers',
      'create_container',
      'update_container_settings',
      'exec_command',
      'create_tmux_window',
      'list_environments',
    ]));
    for (const name of names) {
      expect(name, 'account tool').not.toContain('account');
      expect(name, 'user tool').not.toMatch(/(^|_)users?($|_)/);
      expect(name, 'worker-self tool').not.toMatch(/^worker_self/);
    }
    // Admin-only routes are hidden (the worker acts with the role user), and
    // worker export / import are never tools.
    for (const hidden of ['get_settings', 'get_logs', 'apply_updates', 'export_worker', 'import_worker']) {
      expect(names).not.toContain(hidden);
    }
  });

  test('worker MCP: tools/call runs the tool as the owner', async ({ request }) => {
    const res = await mcp(request, workerId, 3, 'tools/call', { name: 'list_containers', arguments: {} });
    expect(res.status).toBe(200);
    const result = res.message?.result;
    expect(result, res.text.slice(0, 500)).toBeTruthy();
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text ?? '';
    const containers = JSON.parse(text) as Array<{ id: string; userId: string }>;
    expect(containers.map((c) => c.id)).toContain(workerId);
    for (const c of containers) expect(c.userId).toBe(ownerId);
  });

  test('the agents in the worker are registered with the worker MCP endpoint', async ({ request }) => {
    const url = (await execOk(request, workerId, 'agentor mcp-url')).trim();
    // With the worker token as query parameter (not every agent CLI can send headers).
    expect(url).toMatch(/^http:\/\/[^/]+\/api\/worker-self\/mcp\?token=[A-Za-z0-9_-]{43}$/);
    // Claude Code (user scope) and Codex point at it; compared inside the
    // worker against $ORCHESTRATOR_URL.
    const claude = await execOk(request, workerId,
      '[ "$(jq -r \'.mcpServers.agentor.url // empty\' ~/.claude.json)" = "${ORCHESTRATOR_URL%/}/api/worker-self/mcp?token=$AGENTOR_WORKER_TOKEN" ] && echo claude-ok');
    expect(claude.trim()).toBe('claude-ok');
    const codex = await execOk(request, workerId,
      'grep -qF "mcp_servers.agentor" ~/.codex/config.toml && grep -qF "${ORCHESTRATOR_URL%/}/api/worker-self/mcp?token=$AGENTOR_WORKER_TOKEN" ~/.codex/config.toml && echo codex-ok');
    expect(codex.trim()).toBe('codex-ok');
  });

  test('below platform access owner, proxy and MCP are refused with 403', async ({ request }) => {
    const api = new ApiClient(request);
    try {
      for (const access of ['self', 'none'] as const) {
        expect((await api.updateEnvironment(envId, { platformAccess: access })).status).toBe(200);
        const proxy = await workerSelf(request, workerId, 'GET', '/platform/containers');
        expect(proxy.status, access).toBe(403);
        expect(proxy.text, access).toContain("'owner'");
        const tools = await mcp(request, workerId, 4, 'tools/list');
        expect(tools.status, access).toBe(403);
      }
    } finally {
      await api.updateEnvironment(envId, { platformAccess: 'owner' });
    }
    expect((await workerSelf(request, workerId, 'GET', '/platform/containers')).status).toBe(200);
  });
});
