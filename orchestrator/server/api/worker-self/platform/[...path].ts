defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    // A generic proxy, not an operation an MCP client should call — and its
    // source-IP auth would never resolve over the MCP loopback anyway.
    'x-mcp': false,
    summary: 'Call any Agentor API as the worker owner',
    description: 'Platform proxy for agents inside a worker: `<METHOD> /api/worker-self/platform/<path>` is forwarded to `<METHOD> /api/<path>` (query string and body included, a leading `api/` in `<path>` is accepted too) and executed as the user who owns the calling worker, with the role `user`. Requires the worker\'s environment to grant platform access `owner`. Routes under /api/account, /api/users, /api/auth, /api/setup, /api/worker-self, /api/rex-gateway and worker export/import are not available to workers (403). The caller is identified by its source IP; browser requests are refused. Request headers other than Content-Type, Accept and Content-Length are dropped; bodies stream in both directions. The full API reference is at /api/docs.',
    operationId: 'workerSelfPlatformProxy',
    parameters: [
      { name: 'path', in: 'path', required: true, schema: { type: 'string' }, description: 'API path below /api, e.g. `containers` or `environments/<id>`' },
    ],
    responses: {
      200: { description: 'The proxied route\'s response (status, headers and body passed through)' },
      401: { description: 'Caller IP did not resolve to a managed worker, or its owner no longer exists' },
      403: { description: 'Platform access below `owner`, a route not available to workers, or a browser request' },
      409: { description: 'The calling worker is not running' },
      502: { description: 'The proxied request failed' },
    },
  },
});

import type { IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { requireWorkerSelf, requirePlatformAccess, resolveWorkerOwnerAuth } from '../../../utils/worker-auth';
import { workerMayCall } from '../../../utils/worker-policy';
import { INTERNAL_AUTH_HEADER, issueInternalAuthToken } from '../../../utils/internal-auth';
import { LOCAL_ORIGIN } from '../../../utils/mcp-tools';
import { loopbackRequest } from '../../../utils/loopback';

const PREFIX = '/api/worker-self/platform';

/** The only request headers forwarded: everything else (cookies, authorization,
 * origin, a caller-supplied internal auth header, forwarding headers) could
 * change who the request acts as. */
const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept', 'content-length'];

/** Response headers never passed back: hop-by-hop headers and cookies (a route
 * must not set a session in the worker). Length and encoding pass through
 * unchanged — the body is relayed byte for byte (no Accept-Encoding is
 * forwarded, so routes answer uncompressed anyway). */
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer',
  'proxy-authenticate', 'proxy-authorization', 'set-cookie',
]);

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  const access = requirePlatformAccess(ctx, 'owner');

  const method = event.method.toUpperCase();
  let rest = event.path.startsWith(PREFIX) ? event.path.slice(PREFIX.length) : '';
  if (!rest.startsWith('/')) {
    throw createError({ statusCode: 400, statusMessage: 'Missing API path: call /api/worker-self/platform/<path below /api>' });
  }
  // `agentor api GET /api/containers` and `… GET containers` both work.
  if (/^\/api(\/|\?|$)/i.test(rest)) rest = rest.slice(4) || '/';
  // `new URL` resolves `..` / `%2e%2e` segments, so the policy and the router
  // see the same canonical path.
  const target = new URL(`/api${rest}`, LOCAL_ORIGIN);
  if (!workerMayCall(method, target.pathname, access)) {
    throw createError({ statusCode: 403, statusMessage: `Forbidden: ${method} ${target.pathname} is not available to workers` });
  }

  const auth = await resolveWorkerOwnerAuth(ctx, access);
  useLogger()[method === 'GET' || method === 'HEAD' ? 'debug' : 'info'](
    `[worker-platform] ${ctx.containerName} (${ctx.container.displayName}) → ${method} ${target.pathname}`,
  );

  const headers: Record<string, string> = { [INTERNAL_AUTH_HEADER]: issueInternalAuthToken(auth) };
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = getHeader(event, name);
    if (value) headers[name] = value;
  }
  const req = event.node.req;
  const hasBody = method !== 'GET' && method !== 'HEAD'
    && (Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined);

  // Abort the upstream call when the worker goes away mid-request, so the route
  // stops working for nobody (an abandoned workspace download would otherwise
  // keep Docker's archive stream — and a lock on the container — open).
  const res = event.node.res;
  const upstreamAbort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) upstreamAbort.abort();
  });

  // node:http, not fetch: fetch gives up after 300 s without response headers,
  // which broke e.g. `exec` calls with a longer timeout (see utils/loopback.ts).
  let upstream: IncomingMessage;
  try {
    upstream = await loopbackRequest(target, {
      method,
      headers,
      // Streamed with backpressure — h3's body helpers would buffer it.
      body: hasBody ? req : undefined,
      signal: upstreamAbort.signal,
    });
  } catch (err) {
    if (upstreamAbort.signal.aborted) return;
    throw createError({
      statusCode: 502,
      statusMessage: `Platform proxy request failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  setResponseStatus(event, upstream.statusCode ?? 502, upstream.statusMessage);
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue;
    setResponseHeader(event, name, value);
  }

  if (method === 'HEAD') {
    upstream.resume();
    res.end();
    return;
  }
  // `pipeline` honours the worker's backpressure and tears both sides down when
  // either one fails or closes.
  await pipeline(upstream, res).catch(() => {
    upstreamAbort.abort();
  });
});
