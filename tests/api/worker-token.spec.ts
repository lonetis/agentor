import { test, expect } from '@playwright/test';
import zlib from 'node:zlib';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execOk,
  waitForWorkerReady,
  workerSelf,
} from '../helpers/worker-exec';

/**
 * Worker token (`AGENTOR_WORKER_TOKEN`): the second factor of the worker-self
 * identity next to the source address. Every worker of every user shares one
 * Docker network and can spoof another worker's address, so worker-self routes
 * also require the token of the container the address belongs to — sent as
 * `X-Agentor-Worker-Token` (or `Authorization: Bearer`, or `?token=` on the
 * worker MCP endpoint). A new token is minted for every container.
 *
 * All calls are real `curl`s inside the workers (exec API), i.e. from their
 * own addresses. Two workers: A is the subject, B the "other worker".
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

/** The worker's token, read inside it (the owner may exec into the worker). */
async function readToken(request: Parameters<typeof execOk>[0], workerId: string): Promise<string> {
  const token = (await execOk(request, workerId, 'printf %s "$AGENTOR_WORKER_TOKEN"')).trim();
  expect(token, 'AGENTOR_WORKER_TOKEN').toMatch(TOKEN_RE);
  return token;
}

test.describe.serial('Worker token', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerA: string;
  let workerB: string;
  let envId: string;
  let tokenA: string;
  let tokenB: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, { name: `ws-token-${Date.now()}`, platformAccess: 'owner' })).id;
    const [a, b] = await Promise.all([
      createWorker(request, { environmentId: envId }),
      createWorker(request, { environmentId: envId }),
    ]);
    workerA = a.id;
    workerB = b.id;
    await Promise.all([waitForWorkerReady(request, workerA), waitForWorkerReady(request, workerB)]);
    tokenA = await readToken(request, workerA);
    tokenB = await readToken(request, workerB);
  });

  test.afterAll(async ({ request }) => {
    if (workerA) await cleanupWorker(request, workerA);
    if (workerB) await cleanupWorker(request, workerB);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('every container gets its own token', () => {
    expect(tokenA).not.toBe(tokenB);
  });

  test('a worker-self call without the token is refused with 401, even from the worker itself', async ({ request }) => {
    for (const path of ['/info', '/settings', '/ssh-keys', '/platform-guide', '/platform/containers']) {
      const res = await workerSelf(request, workerA, 'GET', path, undefined, { workerToken: false });
      expect(res.status, path).toBe(401);
      expect(res.text, path).toContain('worker token missing or invalid');
    }
  });

  test('a wrong token is refused with 401', async ({ request }) => {
    const res = await workerSelf(request, workerA, 'GET', '/info', undefined, { workerToken: 'x'.repeat(43) });
    expect(res.status).toBe(401);
  });

  test('the token is accepted as X-Agentor-Worker-Token or Authorization: Bearer', async ({ request }) => {
    const viaHeader = await workerSelf(request, workerA, 'GET', '/info');
    expect(viaHeader.status).toBe(200);
    expect(viaHeader.body.workerId).toBe(workerA);

    const viaBearer = await workerSelf(request, workerA, 'GET', '/info', undefined, {
      workerToken: false,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(viaBearer.status).toBe(200);
    expect(viaBearer.body.workerId).toBe(workerA);
  });

  test('another worker cannot use a worker\'s token: it is bound to that worker\'s address', async ({ request }) => {
    // B presents A's real token from B's address → B's token is expected.
    const forged = await workerSelf(request, workerB, 'GET', '/info', undefined, { workerToken: tokenA });
    expect(forged.status).toBe(401);
    // ...while B with its own token is B.
    const own = await workerSelf(request, workerB, 'GET', '/info');
    expect(own.status).toBe(200);
    expect(own.body.workerId).toBe(workerB);
  });

  test('the token is only accepted as query parameter on the worker MCP endpoint', async ({ request }) => {
    const mcpNoToken = await workerSelf(request, workerA, 'POST', '/mcp', TOOLS_LIST, { workerToken: false, headers: MCP_HEADERS });
    expect(mcpNoToken.status).toBe(401);

    const mcpQuery = await workerSelf(request, workerA, 'POST', `/mcp?token=${tokenA}`, TOOLS_LIST, {
      workerToken: false, headers: MCP_HEADERS, timeoutSeconds: 90,
    });
    expect(mcpQuery.status).toBe(200);
    expect(mcpQuery.text).toContain('list_containers');

    const mcpWrongQuery = await workerSelf(request, workerA, 'POST', `/mcp?token=${tokenB}`, TOOLS_LIST, { workerToken: false, headers: MCP_HEADERS });
    expect(mcpWrongQuery.status).toBe(401);

    // Other worker-self routes ignore ?token=.
    const info = await workerSelf(request, workerA, 'GET', `/info?token=${tokenA}`, undefined, { workerToken: false });
    expect(info.status).toBe(401);
  });

  test('the agents are registered with the worker MCP URL that carries the token', async ({ request }) => {
    const url = (await execOk(request, workerA, 'agentor mcp-url')).trim();
    expect(url.endsWith(`/api/worker-self/mcp?token=${tokenA}`)).toBe(true);
    const claudeUrl = (await execOk(request, workerA, 'jq -r ".mcpServers.agentor.url // empty" ~/.claude.json')).trim();
    expect(claudeUrl).toBe(url);
  });

  test('the token is never returned by the API nor written to the logs', async ({ request }) => {
    const api = new ApiClient(request);
    const list = await request.get(`${BASE_URL}/api/containers`);
    expect(list.status()).toBe(200);
    const listText = await list.text();
    expect(listText).toContain(workerA);
    expect(listText).not.toContain(tokenA);
    const info = await workerSelf(request, workerA, 'GET', '/info');
    expect(info.text).not.toContain(tokenA);
    const settings = await workerSelf(request, workerA, 'GET', '/settings');
    expect(settings.text).not.toContain(tokenA);

    // The boot logs the agents' MCP registration (the URL carries the token):
    // only redacted. The worker's container log is collected by the orchestrator.
    const logs = await request.get(`${BASE_URL}/api/logs`, { params: { search: tokenA, limit: '5' } });
    expect(logs.status()).toBe(200);
    expect((await logs.json()).entries).toEqual([]);
    const redacted = await request.get(`${BASE_URL}/api/logs`, { params: { search: 'mcp?token=***', limit: '5' } });
    expect((await redacted.json()).entries.length).toBeGreaterThan(0);

    // Listed as orchestrator-provided and reserved for account env vars.
    const { body: envVars } = await api.listWorkerEnvVars();
    expect(envVars.map((e: { name: string }) => e.name)).toContain('AGENTOR_WORKER_TOKEN');
  });

  test('an export bundle does not contain the token (the agents\' MCP configs are redacted)', async ({ request }) => {
    const { status, body } = await new ApiClient(request).exportWorker(workerA, false);
    expect(status).toBe(200);
    const bundle = Buffer.from(body);
    expect(bundle.includes(Buffer.from(tokenA))).toBe(false);
    // agents.tar.gz is the gzip member after its tar header: find the gzip
    // magic and inflate everything up to the end of the bundle (gunzip stops
    // at the end of the member).
    const marker = bundle.indexOf(Buffer.from('agents.tar.gz'));
    expect(marker).toBeGreaterThanOrEqual(0);
    const headerStart = marker - (marker % 512);
    const size = parseInt(bundle.subarray(headerStart + 124, headerStart + 136).toString('latin1').replace(/\0.*$/s, '').trim(), 8);
    const agentsTar = zlib.gunzipSync(bundle.subarray(headerStart + 512, headerStart + 512 + size));
    expect(agentsTar.includes(Buffer.from(tokenA))).toBe(false);
    expect(agentsTar.includes(Buffer.from(`/api/worker-self/mcp?token=${'*'.repeat(43)}`))).toBe(true);
  });

  test('a rebuild mints a new token: the old one stops working and the agents are re-registered', async ({ request }) => {
    test.setTimeout(300_000);
    const api = new ApiClient(request);
    const startedAt = (await execOk(request, workerA, 'jq -r .startedAt /run/agentor/boot-status.json')).trim();
    expect((await api.rebuildContainer(workerA)).status).toBe(200);
    await waitForWorkerReady(request, workerA, { previousStartedAt: startedAt, timeoutMs: 240_000 });

    const fresh = await readToken(request, workerA);
    expect(fresh).not.toBe(tokenA);
    expect((await workerSelf(request, workerA, 'GET', '/info', undefined, { workerToken: tokenA })).status).toBe(401);
    expect((await workerSelf(request, workerA, 'GET', '/info')).status).toBe(200);
    const claudeUrl = (await execOk(request, workerA, 'jq -r ".mcpServers.agentor.url // empty" ~/.claude.json')).trim();
    expect(claudeUrl.endsWith(`?token=${fresh}`)).toBe(true);
    tokenA = fresh;
  });
});
