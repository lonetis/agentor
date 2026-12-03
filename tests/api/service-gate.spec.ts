import { test, expect, request as playwrightRequest } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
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
 * Service gate: code-server (127.0.0.1:8444), websockify / noVNC
 * (127.0.0.1:6081) and x11vnc (localhost:5900) listen on loopback only; a gate
 * (`/opt/agentor/bin/service-gate`) publishes them on 8443 / 6080 and admits
 * only requests carrying the worker's token. Every worker of every user shares
 * one Docker network, so without the gate any worker could open a terminal in
 * another one. The dashboard's editor / desktop proxies add the token — and
 * forward none of the viewer's dashboard credentials.
 *
 * Worker A is the subject; worker B plays "another worker on the network".
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WS_URL = BASE_URL.replace(/^http/, 'ws');

/** Cookie header of the signed-in admin (the Playwright global setup's state). */
function adminCookieHeader(): string {
  const path = resolve(__dirname, '..', '.auth/admin-api.json');
  if (!existsSync(path)) return '';
  const state = JSON.parse(readFileSync(path, 'utf-8'));
  return ((state?.cookies ?? []) as Array<{ name: string; value: string }>).map((c) => `${c.name}=${c.value}`).join('; ');
}

/** First message of a WebSocket (as text), or an error after `timeoutMs`. */
function firstWsMessage(url: string, headers: Record<string, string>, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url, { headers, rejectUnauthorized: false });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error(`no message from ${url} within ${timeoutMs} ms`)); }, timeoutMs);
    ws.on('message', (data: Buffer) => {
      clearTimeout(timer);
      ws.close();
      resolvePromise(Buffer.from(data).toString('utf8'));
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
    ws.on('close', (code) => { clearTimeout(timer); reject(new Error(`${url} closed (${code}) before a message`)); });
  });
}

/** HTTP status of a plain curl from inside `workerId`, or `exit <n>` when curl
 * could not connect (exit 7 = connection refused). */
async function curlStatus(request: Parameters<typeof execInWorker>[0], workerId: string, url: string, headers: string[] = []): Promise<string> {
  const h = headers.map((x) => `-H ${shq(x)}`).join(' ');
  const r = await execInWorker(request, workerId, `curl -s -m 10 -o /dev/null -w '%{http_code}' ${h} ${shq(url)}; rc=$?; [ $rc -eq 0 ] || echo " exit $rc"`);
  return r.stdout.trim().replace(/^000 /, '');
}

// Stands in for code-server on 127.0.0.1:8444: echoes the request (path and
// headers) as JSON — over HTTP, and as the first message of a WebSocket — and
// tries to set dashboard session cookies next to an innocent one.
const ECHO_SERVER = `
const http = require('node:http');
const crypto = require('node:crypto');
const s = http.createServer((req, res) => {
  res.setHeader('set-cookie', [
    'agentor.session_token=evil; Path=/',
    '__Secure-agentor.session_data=evil; Path=/; Secure',
    'better-auth.session_token=evil; Path=/',
    'probe=1; Path=/',
  ]);
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ path: req.url, headers: req.headers }));
});
s.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  const payload = Buffer.from(JSON.stringify({ path: req.url, headers: req.headers }));
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  socket.write(Buffer.concat([head, payload]));
  socket.on('data', () => {});
});
s.listen(8444, '127.0.0.1');
`;

test.describe.serial('Service gate (code-server / noVNC)', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerA: string;
  let workerB: string;
  let hostA: string;
  let envId: string;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, { name: `svc-gate-${Date.now()}` })).id;
    const [a, b] = await Promise.all([
      createWorker(request, { environmentId: envId }),
      createWorker(request, { environmentId: envId }),
    ]);
    workerA = a.id;
    workerB = b.id;
    hostA = a.containerName;
    await Promise.all([waitForWorkerReady(request, workerA), waitForWorkerReady(request, workerB)]);
  });

  test.afterAll(async ({ request }) => {
    if (workerA) await cleanupWorker(request, workerA);
    if (workerB) await cleanupWorker(request, workerB);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('inside the worker the services listen on loopback only; only the gates listen on all interfaces', async ({ request }) => {
    const listening = (await execOk(request, workerA, "ss -Hltn | awk '{print $4}'")).split('\n').map((l) => l.trim()).filter(Boolean);
    expect(listening).toEqual(expect.arrayContaining(['127.0.0.1:8444', '127.0.0.1:6081', '0.0.0.0:8443', '0.0.0.0:6080']));
    for (const port of [8444, 6081, 5900]) {
      const exposed = listening.filter((a) => a.endsWith(`:${port}`) && !/^(127\.0\.0\.1|\[::1\]):/.test(a));
      expect(exposed, `port ${port} must be bound to loopback only`).toEqual([]);
    }
  });

  test('another worker gets 403 from the gates and cannot reach the services behind them', async ({ request }) => {
    const tokenB = (await execOk(request, workerB, 'printf %s "$AGENTOR_WORKER_TOKEN"')).trim();
    expect(await curlStatus(request, workerB, `http://${hostA}:8443/`)).toBe('403');
    expect(await curlStatus(request, workerB, `http://${hostA}:6080/vnc.html`)).toBe('403');
    // B's own token is not A's.
    expect(await curlStatus(request, workerB, `http://${hostA}:8443/`, [`X-Agentor-Worker-Token: ${tokenB}`])).toBe('403');
    // A WebSocket upgrade is refused too.
    expect(await curlStatus(request, workerB, `http://${hostA}:6080/websockify`, [
      'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    ])).toBe('403');
    // The services themselves are not reachable from the network at all.
    for (const port of [8444, 6081, 5900]) {
      expect(await curlStatus(request, workerB, `http://${hostA}:${port}/`), `port ${port}`).toBe('exit 7');
    }
  });

  test('the gate admits requests that carry the worker\'s own token', async ({ request }) => {
    const tokenA = (await execOk(request, workerA, 'printf %s "$AGENTOR_WORKER_TOKEN"')).trim();
    // code-server answers its root with 200 (or a redirect into the workspace).
    expect(await curlStatus(request, workerB, `http://${hostA}:8443/`, [`X-Agentor-Worker-Token: ${tokenA}`])).toMatch(/^(200|302)$/);
  });

  test('the dashboard\'s editor and desktop panes work through the gate', async ({ request }) => {
    await expect.poll(async () => (await request.get(`${BASE_URL}/editor/${workerA}/`)).status(), { timeout: 60_000 }).toBe(200);
    const editor = await request.get(`${BASE_URL}/editor/${workerA}/`);
    expect(editor.headers()['content-type']).toContain('text/html');

    const novnc = await request.get(`${BASE_URL}/desktop/${workerA}/vnc.html`);
    expect(novnc.status()).toBe(200);
    expect(await novnc.text()).toContain('noVNC');

    // The VNC server greets first ("RFB 003.008\n"), relayed through websockify.
    const greeting = await firstWsMessage(`${WS_URL}/ws/desktop/${workerA}`, { Cookie: adminCookieHeader() });
    expect(greeting).toMatch(/^RFB \d{3}\.\d{3}/);
  });

  test('the editor proxy forwards no dashboard credentials and the worker cannot set dashboard cookies', async ({ request }) => {
    // Replace code-server with the echo server ([c]ode-server: the pattern must
    // not match this command's own shell).
    await execOk(request, workerA, [
      "pkill -f '[c]ode-server' || true",
      "for i in $(seq 100); do ss -Hltn 'sport = :8444' | grep -q . || break; sleep 0.1; done",
      `printf %s ${shq(Buffer.from(ECHO_SERVER).toString('base64'))} | base64 -d > /tmp/echo-server.js`,
      'setsid -f node /tmp/echo-server.js > /tmp/echo-server.log 2>&1 < /dev/null',
      "for i in $(seq 100); do ss -Hltn 'sport = :8444' | grep -q . && exit 0; sleep 0.1; done; cat /tmp/echo-server.log; exit 1",
    ].join('\n'));

    const session = adminCookieHeader();
    expect(session).toMatch(/agentor\.session_token=/);
    const ctx = await playwrightRequest.newContext({ storageState: { cookies: [], origins: [] }, ignoreHTTPSErrors: true });
    try {
      const res = await ctx.get(`${BASE_URL}/editor/${workerA}/echo?x=1`, {
        headers: {
          Cookie: `${session}; probe-in=1`,
          Authorization: 'Bearer dashboard-credential',
          'X-Agentor-Internal-Auth': 'forged-capability',
          'X-Agentor-Worker-Token': 'forged-token',
        },
      });
      expect(res.status()).toBe(200);
      const echoed = await res.json() as { path: string; headers: Record<string, string> };
      expect(echoed.path).toBe('/echo?x=1');
      // Other cookies pass; the session cookie, credentials and the client's
      // token header do not (the gate strips the proxy's real token).
      expect(echoed.headers.cookie).toBe('probe-in=1');
      expect(echoed.headers.authorization).toBeUndefined();
      expect(echoed.headers['x-agentor-internal-auth']).toBeUndefined();
      expect(echoed.headers['x-agentor-worker-token']).toBeUndefined();

      const setCookies = res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value);
      expect(setCookies.some((c) => c.startsWith('probe=1'))).toBe(true);
      expect(setCookies.filter((c) => /^(__Secure-|__Host-)?(agentor|better-auth)\./.test(c))).toEqual([]);
    } finally {
      await ctx.dispose();
    }

    // The WebSocket relay opens its own connection: no browser header reaches
    // the worker, only the token, which the gate removes.
    const wsEcho = JSON.parse(await firstWsMessage(`${WS_URL}/editor/${workerA}/ws-echo?y=2`, {
      Cookie: `${session}; probe-in=1`,
      Authorization: 'Bearer dashboard-credential',
    })) as { path: string; headers: Record<string, string> };
    expect(wsEcho.path).toBe('/ws-echo?y=2');
    expect(wsEcho.headers.cookie).toBeUndefined();
    expect(wsEcho.headers.authorization).toBeUndefined();
    expect(wsEcho.headers['x-agentor-worker-token']).toBeUndefined();
  });
});
