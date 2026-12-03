/**
 * What a worker may do when it acts on the platform as its owner.
 *
 * Workers whose environment grants `platformAccess: 'owner'` can call the REST
 * API through the platform proxy (`/api/worker-self/platform/**`) and the worker
 * MCP endpoint (`/api/worker-self/mcp`). Both re-dispatch to the real routes over
 * loopback with an internal auth capability whose `AuthContext.worker` is set,
 * so this single policy is enforced in one place — the `/api` auth middleware —
 * for every worker-originated call. The proxy checks it before dispatching (for
 * a clear error without a loopback round-trip) and the worker MCP endpoint uses
 * it to hide the tools a worker could never call.
 *
 * The owner's role is always downgraded to `user` for these calls, so admin-only
 * routes already refuse. The deny list below covers what a regular user may do
 * but a worker must not:
 *   - `/api/worker-self/**`: recursion, and those routes identify the caller by
 *     source IP + worker token (a loopback call would never resolve to a worker).
 *   - `/api/auth/**`, `/api/setup/**`: better-auth and first-run endpoints.
 *   - `/api/account/**`: the owner's account settings and secrets (env vars,
 *     SSH private keys, the inbound SSH key, OAuth apps, profile, password,
 *     agent logins) — they are the user's, not the agent's, to manage.
 *   - `/api/users/**`: user management.
 *   - `/api/rex-gateway/**`: the terminal gateway's own channel.
 *   - worker export / import: multi-GB bundles that carry the workspace.
 *
 * This is NOT a sandbox: `owner` means the owner's full power minus the above.
 * Such a worker can create a worker on a less restricted environment, exec
 * into the owner's other workers, or edit the owner's environments — so the
 * environment's git provider withholding, network policy and Expose APIs flags
 * only hold for workers at `none` / `self`. A worker always acts as role
 * `user`, so it can switch Docker-in-Docker on only where regular users may
 * (`ALLOW_USER_DOCKER`), and it can never attach host mounts or SSH keys to a
 * worker (the create / settings routes refuse worker callers).
 */

export type WorkerPlatformAccess = 'self' | 'owner';

/** Normalized paths (see `normalizeApiPath`) workers may never call, any method. */
const DENIED_PATHS: RegExp[] = [
  /^\/api\/worker-self(\/|$)/,
  /^\/api\/auth(\/|$)/,
  /^\/api\/setup(\/|$)/,
  /^\/api\/account(\/|$)/,
  /^\/api\/users(\/|$)/,
  /^\/api\/rex-gateway(\/|$)/,
  /^\/api\/containers\/import$/,
  /^\/api\/containers\/[^/]+\/export$/,
];

/** HTTP methods a worker may use at all (no CONNECT / TRACE). */
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * Canonical form of an API path for policy matching: dot segments resolved
 * (`..`, `%2e%2e`), percent-decoded, lower-cased, duplicate and trailing slashes
 * removed. Returns null for a path that cannot be decoded — callers deny it.
 * Lower-casing and decoding only ever make the match broader (the router is
 * case-sensitive and does not decode), so a variant spelling can't slip past.
 */
export function normalizeApiPath(path: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(path, 'http://policy.invalid').pathname;
  } catch {
    return null;
  }
  const segments: string[] = [];
  for (const raw of pathname.split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    // A decoded `/` (`%2F`) splits into further segments; `..` that only
    // appears after decoding is refused rather than resolved.
    for (const part of segment.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') return null;
      segments.push(part.toLowerCase());
    }
  }
  return `/${segments.join('/')}`;
}

/**
 * Whether a worker acting as its owner may call `method path`. `path` is a
 * request path (query allowed) or an OpenAPI path template such as
 * `/api/containers/{id}/export` — template parameters match like any segment.
 * Only `owner` access reaches the platform at all; `self` workers are limited
 * to the dedicated worker-self routes.
 */
export function workerMayCall(method: string, path: string, access: WorkerPlatformAccess = 'owner'): boolean {
  if (access !== 'owner') return false;
  if (!ALLOWED_METHODS.has(method.toUpperCase())) return false;
  const normalized = normalizeApiPath(path);
  if (!normalized || !normalized.startsWith('/api/')) return false;
  return !DENIED_PATHS.some((re) => re.test(normalized));
}
