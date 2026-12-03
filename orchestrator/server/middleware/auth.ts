import { createError, getHeader, getRequestURL } from 'h3';
import { resolveAuthFromEvent } from '../utils/auth-helpers';
import { useAuth } from '../utils/auth';
import { workerMayCall } from '../utils/worker-policy';

/**
 * Public API prefixes that bypass session auth:
 * - /api/auth/** — better-auth's own sign-in/sign-out/session endpoints
 * - /api/health — health probe (Docker healthcheck, monitoring)
 * - /api/setup/** — first-run admin creation endpoints
 * - /api/docs/** — OpenAPI spec and Scalar UI
 * - /api/worker-self/** — endpoints called by workers inside agentor-net.
 *   These authenticate the caller by source IP via `requireWorkerSelf()`
 *   instead of session cookies, since worker containers have no session.
 *   Their platform proxy and MCP endpoint re-dispatch to non-public `/api/**`
 *   routes over loopback, which this middleware then authenticates (internal
 *   capability) and checks against the worker policy below.
 */
const PUBLIC_API_PREFIXES = [
  '/api/auth/',
  '/api/health',
  '/api/setup/',
  '/api/docs',
  '/api/worker-self/',
  // Called by the Rex gateway container; each route authenticates the caller
  // itself (gateway token + source address on agentor-rex-net).
  '/api/rex-gateway/',
];

function isPublicApi(path: string): boolean {
  return PUBLIC_API_PREFIXES.some((p) => path === p || path.startsWith(p));
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export default defineEventHandler(async (event) => {
  const path = getRequestURL(event).pathname;

  // Only guard /api/ routes. Non-API paths (SPA assets, /ws/, /editor/, /desktop/)
  // are either served as static files or handled by their own auth hooks.
  if (!path.startsWith('/api/')) return;
  if (isPublicApi(path)) return;

  const ctx = await resolveAuthFromEvent(event);
  if (!ctx) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
  }
  // CSRF: the session cookie is SameSite=Lax, which still lets same-site
  // pages (e.g. a worker's domain mapping on the dashboard's base domain)
  // submit forms to the API. State-changing cookie-authenticated requests must
  // come from a trusted origin, like better-auth's own endpoints. MCP tool
  // calls (single-use internal capability, no session) carry no cookie and are exempt.
  if (ctx.session && !SAFE_METHODS.has(event.method)) {
    const origin = getHeader(event, 'origin');
    if (!origin || !(await useAuth().$context).isTrustedOrigin(origin)) {
      throw createError({ statusCode: 403, statusMessage: 'Forbidden: untrusted request origin' });
    }
  }
  // Worker-originated calls (platform proxy, worker MCP tools) act as the
  // worker's owner with role `user`; the worker policy additionally keeps them
  // away from the owner's account secrets, user management, auth endpoints and
  // the worker-self routes themselves. One check covers both entry points.
  if (ctx.worker && !workerMayCall(event.method, path, ctx.worker.access)) {
    throw createError({ statusCode: 403, statusMessage: `Forbidden: ${event.method} ${path} is not available to workers` });
  }
  (event.context as any).auth = ctx;
});
