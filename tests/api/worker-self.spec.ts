import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, onFreePort, uniquePort } from '../helpers/worker-lifecycle';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  waitForWorkerReady,
  workerCurl,
  workerSelf,
} from '../helpers/worker-exec';

/**
 * Worker-self routes (`/api/worker-self/*`): no session — the orchestrator
 * identifies the caller by its source address on the Docker network. Every
 * call here is a real `curl` run inside the worker through the exec API
 * (`helpers/worker-exec.ts`), so the request comes from the worker's address.
 *
 * One worker (on a light environment owned by the admin) is shared by the
 * whole file; a second worker owns the "foreign" mappings. The exposeApis gate
 * is exercised by flipping the environment's flags, which the routes read live.
 */
test.describe.serial('Worker-self API', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerId: string;
  let containerName: string;
  let displayName: string;
  let otherWorkerId: string;
  let envId: string;
  let envName: string;
  let ownerId: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    const env = await createLightEnvironment(request, { name: `ws-self-${Date.now()}` });
    envId = env.id;
    envName = env.name;
    const [worker, other] = await Promise.all([
      createWorker(request, { environmentId: envId }),
      createWorker(request, { environmentId: envId }),
    ]);
    workerId = worker.id;
    containerName = worker.containerName;
    displayName = worker.displayName as string;
    otherWorkerId = other.id;
    const me = await new ApiClient(request).getCurrentUser();
    ownerId = me.body.id;
    await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    if (otherWorkerId) await cleanupWorker(request, otherWorkerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('GET /info returns the calling worker identity and its environment', async ({ request }) => {
    const { status, body } = await workerSelf(request, workerId, 'GET', '/info');
    expect(status).toBe(200);
    expect(body.workerId).toBe(workerId);
    expect(body.containerName).toBe(containerName);
    expect(body.userId).toBe(ownerId);
    expect(body.status).toBe('running');
    expect(body.displayName).toBe(displayName);
    expect(body.environmentId).toBe(envId);
    expect(body.environmentName).toBe(envName);
    expect(body.platformAccess).toBe('owner');
    expect(body.exposeApis).toEqual({ portMappings: true, domainMappings: true, usage: true });
  });

  test('GET /settings returns the worker settings plus the parts of its environment it acts on', async ({ request }) => {
    const { status, body, headers } = await workerSelf(request, workerId, 'GET', '/settings');
    expect(status).toBe(200);
    expect(headers['cache-control']).toContain('no-store');
    expect(body.worker).toEqual(expect.objectContaining({
      id: workerId,
      displayName,
      environmentId: envId,
      setupScript: '',
      initScript: '',
      repos: [],
      sshKeyIds: [],
      gitSigningKeyId: null,
      pendingRebuild: false,
    }));
    expect(body.worker.environmentMissing).toBeUndefined();
    expect(body.environment).toEqual(expect.objectContaining({
      id: envId,
      name: envName,
      builtIn: false,
      setupScript: '',
      initScript: '',
      platformAccess: 'owner',
      exposeApis: { portMappings: true, domainMappings: true, usage: true },
      networkMode: 'full',
      dockerEnabled: false,
    }));
  });

  test('worker-self routes refuse callers outside the Docker network with 401', async ({ request }) => {
    // From the test runner the source address belongs to no managed worker.
    for (const path of ['/api/worker-self/info', '/api/worker-self/settings', '/api/worker-self/platform-guide', '/api/worker-self/ssh-keys']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(401);
    }
    const mcp = await request.post('/api/worker-self/mcp', { data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(mcp.status()).toBe(401);
    const proxy = await request.get('/api/worker-self/platform/containers');
    expect(proxy.status()).toBe(401);
  });

  test('requests that look like they come from a browser are refused with 403', async ({ request }) => {
    // Control: the plain CLI-style request works.
    expect((await workerSelf(request, workerId, 'GET', '/info')).status).toBe(200);

    const withOrigin = await workerSelf(request, workerId, 'GET', '/info', undefined, {
      headers: { Origin: 'http://attacker.example' },
    });
    expect(withOrigin.status).toBe(403);
    expect(withOrigin.text).toContain('browser');

    const withFetchSite = await workerSelf(request, workerId, 'GET', '/ssh-keys', undefined, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(withFetchSite.status).toBe(403);

    // DNS rebinding: a page that points its own name at the orchestrator sends
    // its own host name.
    const foreignHost = await workerSelf(request, workerId, 'GET', '/settings', undefined, {
      headers: { Host: 'rebind.attacker.example:3000' },
    });
    expect(foreignHost.status).toBe(403);
    expect(foreignHost.text).toContain('Host');

    // A mutation with an Origin is refused before it is applied.
    const patch = await workerSelf(request, workerId, 'PATCH', '/settings', { displayName: 'browser-rename' }, {
      headers: { Origin: 'http://attacker.example' },
    });
    expect(patch.status).toBe(403);
    const { body } = await workerSelf(request, workerId, 'GET', '/settings');
    expect(body.worker.displayName).toBe(displayName);
  });

  test('GET /platform-guide is the agentor skill, rendered for this worker', async ({ request }) => {
    const res = await workerSelf(request, workerId, 'GET', '/platform-guide');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/markdown');
    const lines = res.text.split('\n');
    expect(lines[0]).toBe('---');
    expect(lines[1]).toBe('name: agentor');
    const end = lines.indexOf('---', 1);
    expect(end).toBeGreaterThan(1);
    expect(lines.slice(1, end).some((l) => l.startsWith('description: '))).toBe(true);
    // Placeholders are filled with this worker's values.
    expect(res.text).toContain(workerId);
    expect(res.text).toContain(`environment "${envName}"`);
    expect(res.text).toContain('platform access **owner**');
    expect(res.text).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  test('GET /ssh-keys returns no keys for a worker without attached keys', async ({ request }) => {
    const { status, body } = await workerSelf(request, workerId, 'GET', '/ssh-keys');
    expect(status).toBe(200);
    expect(body).toEqual({ keys: [], gitSigningKeyId: null });
  });

  test('unknown worker-self paths answer 404 JSON instead of the dashboard page', async ({ request }) => {
    for (const [method, path] of [
      ['GET', '/definitely-not-a-route'],
      ['POST', '/definitely/not/a/route'],
      ['GET', '/mcp/.well-known/openid-configuration'],
      ['GET', '/mcp/.well-known/oauth-protected-resource'],
    ] as const) {
      const res = await workerSelf(request, workerId, method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers['content-type'], `${method} ${path}`).toContain('application/json');
      expect(res.text).not.toContain('<html');
    }
  });

  test('OAuth discovery for the worker MCP endpoint is 404 (it uses no OAuth)', async ({ request }) => {
    for (const path of [
      '/.well-known/oauth-protected-resource/api/worker-self/mcp',
      '/.well-known/oauth-authorization-server/api/worker-self/mcp',
      '/.well-known/openid-configuration/api/worker-self/mcp',
      // Spelling variants that resolve to the same resource.
      '/.well-known/oauth-protected-resource/api//worker-self/mcp',
      '/.well-known/oauth-protected-resource/api/%77orker-self/mcp',
    ]) {
      const res = await workerCurl(request, workerId, 'GET', path);
      expect(res.status, path).toBe(404);
    }

    // The OAuth-protected /mcp endpoint keeps its discovery document.
    const setup = await new ApiClient(request).getSetupStatus();
    if (setup.body.mcpUrl) {
      const prm = await request.get('/.well-known/oauth-protected-resource/mcp');
      expect(prm.status()).toBe(200);
    }
  });

  test('port mappings: create (a body workerId is ignored), list, duplicate 409, own counts, delete', async ({ request }) => {
    const api = new ApiClient(request);
    let createdPort: number | undefined;
    try {
      const created = await onFreePort((port) => workerSelf(request, workerId, 'POST', '/port-mappings', {
        externalPort: port,
        type: 'localhost',
        internalPort: 9999,
        workerId: otherWorkerId,
      }, { timeoutSeconds: 90 }));
      expect(created.status, created.text).toBe(201);
      const port = createdPort = created.port;
      expect(created.body.externalPort).toBe(port);
      expect(created.body.internalPort).toBe(9999);
      expect(created.body.type).toBe('localhost');
      // The caller's address decides the target, never the body.
      expect(created.body.workerId).toBe(workerId);
      expect(created.body.containerName).toBe(containerName);

      const list = await workerSelf(request, workerId, 'GET', '/port-mappings');
      expect(list.status).toBe(200);
      expect(list.body.map((m: { externalPort: number }) => m.externalPort)).toEqual([port]);

      const status = await workerSelf(request, workerId, 'GET', '/port-mapper/status');
      expect(status.status).toBe(200);
      expect(status.body).toEqual({ totalMappings: 1, localhostCount: 1, externalCount: 0 });

      // Re-creating the same external port is a 409, not an unhandled 500.
      const dup = await workerSelf(request, workerId, 'POST', '/port-mappings', {
        externalPort: port,
        type: 'localhost',
        internalPort: 9998,
      }, { timeoutSeconds: 90 });
      expect(dup.status).toBe(409);

      const del = await workerSelf(request, workerId, 'DELETE', `/port-mappings/${port}`, undefined, { timeoutSeconds: 90 });
      expect(del.status).toBe(200);
      const after = await workerSelf(request, workerId, 'GET', '/port-mappings');
      expect(after.body).toEqual([]);
    } finally {
      if (createdPort !== undefined) await api.deletePortMapping(createdPort).catch(() => undefined);
    }
  });

  test('port mappings of another worker are neither listed, counted nor deletable', async ({ request }) => {
    const api = new ApiClient(request);
    let createdPort: number | undefined;
    try {
      const created = await onFreePort((port) => api.createPortMapping({
        externalPort: port,
        type: 'localhost',
        internalPort: 9000,
        workerId: otherWorkerId,
      }));
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const otherPort = createdPort = created.port;

      const list = await workerSelf(request, workerId, 'GET', '/port-mappings');
      expect(list.status).toBe(200);
      expect(list.body.find((m: { externalPort: number }) => m.externalPort === otherPort)).toBeFalsy();

      const counts = await workerSelf(request, workerId, 'GET', '/port-mapper/status');
      expect(counts.body.totalMappings).toBe(0);

      const del = await workerSelf(request, workerId, 'DELETE', `/port-mappings/${otherPort}`);
      expect(del.status).toBe(403);
      const { body } = await api.listPortMappings();
      expect(body.find((m: { externalPort: number }) => m.externalPort === otherPort)).toBeTruthy();
    } finally {
      if (createdPort !== undefined) await api.deletePortMapping(createdPort).catch(() => undefined);
    }
  });

  test('DELETE /port-mappings/:port rejects a garbage-suffixed port with 400', async ({ request }) => {
    // Strict integer parse: "8080abc" must not be read as 8080.
    const del = await workerSelf(request, workerId, 'DELETE', '/port-mappings/8080abc');
    expect(del.status).toBe(400);
  });

  test('GET /domain-mapper/status reports availability and only the caller\'s mappings', async ({ request }) => {
    const { status, body } = await workerSelf(request, workerId, 'GET', '/domain-mapper/status');
    expect(status).toBe(200);
    expect(typeof body.enabled).toBe('boolean');
    expect(Array.isArray(body.baseDomains)).toBe(true);
    expect(body.totalMappings).toBe(0);
  });

  test('GET /usage returns the owner\'s usage status', async ({ request }) => {
    const refresh = await workerSelf(request, workerId, 'POST', '/usage/refresh', undefined, { timeoutSeconds: 90 });
    expect(refresh.status).toBe(200);
    const { status, body } = await workerSelf(request, workerId, 'GET', '/usage');
    expect(status).toBe(200);
    expect(Array.isArray(body.agents)).toBe(true);
    const ids = body.agents.map((a: { agentId: string }) => a.agentId);
    expect(ids).toEqual(expect.arrayContaining(['claude', 'codex', 'antigravity']));
  });

  test('a disabled exposeApis flag refuses its routes with 403; the others stay reachable', async ({ request }) => {
    const api = new ApiClient(request);
    const put = await api.updateEnvironment(envId, { exposeApis: { portMappings: false, domainMappings: true, usage: false } });
    expect(put.status).toBe(200);
    try {
      // info is never gated and reports the live flags.
      const info = await workerSelf(request, workerId, 'GET', '/info');
      expect(info.status).toBe(200);
      expect(info.body.exposeApis).toEqual({ portMappings: false, domainMappings: true, usage: false });

      expect((await workerSelf(request, workerId, 'GET', '/port-mappings')).status).toBe(403);
      const createPort = await workerSelf(request, workerId, 'POST', '/port-mappings', {
        externalPort: uniquePort(),
        type: 'localhost',
        internalPort: 9001,
      });
      expect(createPort.status).toBe(403);
      expect(createPort.text).toContain('exposeApis.portMappings');
      expect((await workerSelf(request, workerId, 'GET', '/usage')).status).toBe(403);
      expect((await workerSelf(request, workerId, 'POST', '/usage/refresh')).status).toBe(403);

      // Status routes are never gated; an enabled flag keeps its routes.
      expect((await workerSelf(request, workerId, 'GET', '/port-mapper/status')).status).toBe(200);
      const domains = await workerSelf(request, workerId, 'GET', '/domain-mappings');
      expect(domains.status).toBe(200);
      expect(Array.isArray(domains.body)).toBe(true);
    } finally {
      await api.updateEnvironment(envId, { exposeApis: { portMappings: true, domainMappings: true, usage: true } });
    }
    expect((await workerSelf(request, workerId, 'GET', '/port-mappings')).status).toBe(200);
  });
});
