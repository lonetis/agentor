import { isIP } from 'node:net';
import type { H3Event } from 'h3';
import { createError, getHeader, getQuery } from 'h3';
import { useDockerService, useContainerManager, useConfig, useEnvironmentStore, useLogger } from './services';
import { DEFAULT_ENVIRONMENT_ID } from './environments';
import type { Environment } from './environments';
import { useAuth } from './auth';
import type { AuthContext } from './auth-helpers';
import type { WorkerPlatformAccess } from './worker-policy';
import { ORCHESTRATOR_INTERNAL_HOST, WORKER_ORCHESTRATOR_URL, workerContainerStartCount } from './worker-endpoint';
import { WORKER_TOKEN_HEADER, lookupWorkerToken, workerTokensMatch } from './worker-token';
import { DEFAULT_EXPOSE_APIS } from '../../shared/types';
import type { ContainerInfo, ExposeApis, NetworkMode, PlatformAccess, RepoConfig } from '../../shared/types';

export interface WorkerSelfContext {
  container: ContainerInfo;
  userId: string;
  containerName: string;
  /** The calling worker's UUID `id`. */
  workerId: string;
}

interface IpMapEntry {
  containerName: string;
}

let ipCache: Map<string, IpMapEntry> = new Map();
let cacheTime = 0;
const CACHE_TTL_MS = 3000;
/** `workerContainerStartCount()` when the cached listing was requested: a
 * worker started since then may be missing from it (see worker-endpoint.ts). */
let cacheStarts = -1;

// A single shared in-flight refresh promise coalesces concurrent refreshes so
// that a burst of first-hit worker-self calls triggers exactly one Docker API
// round-trip instead of one per request (thundering herd).
let refreshInFlight: Promise<void> | null = null;

// Short negative cache: remember when we last refreshed because of an unknown
// source IP, so a stream of unknown-IP probes (a non-worker caller, or a worker
// whose container hasn't joined the cache yet) can't pin the orchestrator to a
// Docker-API call per request.
let lastUnknownRefresh = 0;
const UNKNOWN_REFRESH_TTL_MS = 1500;

function normalizeIp(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip;
}

async function refreshIpCache(): Promise<void> {
  // Coalesce concurrent refreshes onto one Docker call.
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const starts = workerContainerStartCount();
    const dockerService = useDockerService();
    const network = useConfig().dockerNetwork;
    const dockerContainers = await dockerService.listContainers();
    const next = new Map<string, IpMapEntry>();
    for (const c of dockerContainers) {
      const net = c.NetworkSettings?.Networks?.[network];
      if (!net?.IPAddress) continue;
      const containerName = c.Names[0]?.replace(/^\//, '');
      if (!containerName) continue;
      next.set(net.IPAddress, { containerName });
    }
    ipCache = next;
    cacheTime = Date.now();
    cacheStarts = starts;
  })();
  try {
    await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

async function resolveCallerByIp(remoteIp: string): Promise<ContainerInfo | null> {
  const containerManager = useContainerManager();

  const stale = Date.now() - cacheTime > CACHE_TTL_MS || cacheStarts !== workerContainerStartCount();
  const missing = !ipCache.has(remoteIp);
  // Only force a refresh for a missing IP if we haven't recently refreshed for
  // an unknown IP — otherwise an unknown-IP flood would refresh every request.
  const allowUnknownRefresh = Date.now() - lastUnknownRefresh > UNKNOWN_REFRESH_TTL_MS;
  if (stale || (missing && allowUnknownRefresh)) {
    if (missing && !stale) lastUnknownRefresh = Date.now();
    await refreshIpCache();
    // The refresh joined may have been requested before a worker started — the
    // newly started caller's address is then missing; list once more.
    if (!ipCache.has(remoteIp) && cacheStarts !== workerContainerStartCount()) await refreshIpCache();
  }
  const entry = ipCache.get(remoteIp);
  if (!entry) return null;

  const container = containerManager.findByContainerName(entry.containerName);
  if (container) return container;

  // Cache hit for a name that no longer resolves to a running worker (e.g. the
  // container was rebuilt and got a new id under the same name) — force one
  // refresh and retry.
  await refreshIpCache();
  const retry = ipCache.get(remoteIp);
  if (!retry) return null;
  return containerManager.findByContainerName(retry.containerName) ?? null;
}

/** The host name of a `Host` header (port and IPv6 brackets removed). */
function hostName(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) return trimmed.slice(1, trimmed.indexOf(']'));
  return trimmed.replace(/:\d+$/, '');
}

/**
 * Refuses requests made by a web browser. Worker-self routes trust everything
 * that sends from a worker's IP, which includes web pages open in the worker's
 * Chromium (the agents browse arbitrary sites through Playwright / CDP). A page
 * could otherwise post to these routes (CSRF) or, after rebinding its own DNS
 * name to the orchestrator's address, read them — including the worker's SSH
 * private keys. CLIs, curl and MCP clients send neither `Origin` nor
 * `Sec-Fetch-Site`, and address the orchestrator by `ORCHESTRATOR_URL`'s host
 * (or an IP literal), so they are unaffected:
 *   - `Origin` / `Sec-Fetch-Site` present → a browser made the request;
 *   - any other `Host` → a DNS-rebinding page (over plain http browsers send no
 *     `Sec-Fetch-*` headers and no `Origin` on same-origin GETs, so only the
 *     host name gives such a request away).
 * `requireWorkerSelf` applies it to every worker-self route; it is exported for
 * routes that want the check before any other work.
 */
export function rejectBrowserRequests(event: H3Event): void {
  if (getHeader(event, 'origin') !== undefined || getHeader(event, 'sec-fetch-site') !== undefined) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden: worker-self endpoints do not accept browser requests (Origin / Sec-Fetch-Site header present). Call them with curl, the agentor CLI or an MCP client from inside the worker.',
    });
  }
  const host = getHeader(event, 'host');
  if (host) {
    const name = hostName(host);
    if (name !== ORCHESTRATOR_INTERNAL_HOST && name !== 'localhost' && isIP(name) === 0) {
      throw createError({
        statusCode: 403,
        statusMessage: `Forbidden: unexpected Host "${host}" - call worker-self endpoints through $ORCHESTRATOR_URL (${WORKER_ORCHESTRATOR_URL}).`,
      });
    }
  }
}

/**
 * The worker token of a worker's current container (see worker-token.ts):
 * the token, `null` for a container created before worker tokens existed, or
 * `undefined` when the container does not exist (any more).
 */
export function getWorkerToken(target: { containerName: string; containerId?: string }): Promise<string | null | undefined> {
  return lookupWorkerToken(target, (nameOrId) => useDockerService().inspectContainerEnv(nameOrId));
}

/** Containers without a worker token already warned about (one warning each). */
const legacyWarned = new Set<string>();

/** The token a request presents: `X-Agentor-Worker-Token`, else
 * `Authorization: Bearer`, else (only where allowed) the `token` query
 * parameter. */
function presentedWorkerToken(event: H3Event, allowQueryToken: boolean): string | undefined {
  const header = getHeader(event, WORKER_TOKEN_HEADER)?.trim();
  if (header) return header;
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(getHeader(event, 'authorization') ?? '')?.[1];
  if (bearer) return bearer;
  if (allowQueryToken) {
    const q = getQuery(event).token;
    const value = Array.isArray(q) ? q[0] : q;
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/**
 * Second factor of the worker identity: the request must present the token of
 * the container the source IP resolved to. 401 when it is missing or wrong —
 * without it, any worker that spoofs another worker's address (or relays
 * through a service in it) would be taken for that worker. A container created
 * before worker tokens existed has none in its env: it stays identified by its
 * address alone (one warning per container) until it is rebuilt.
 */
async function requireWorkerToken(event: H3Event, container: ContainerInfo, allowQueryToken: boolean): Promise<void> {
  let expected: string | null | undefined;
  try {
    expected = await getWorkerToken(container);
  } catch {
    throw createError({
      statusCode: 503,
      statusMessage: 'Cannot verify the worker token right now (the Docker API did not answer) - try again',
    });
  }
  if (expected === null) {
    if (!legacyWarned.has(container.containerId)) {
      legacyWarned.add(container.containerId);
      useLogger().warn(`[worker-auth] worker ${container.containerName} has no worker token (its container predates worker tokens): its worker-self calls are identified by source IP only until it is rebuilt`);
    }
    return;
  }
  if (expected === undefined || !workerTokensMatch(expected, presentedWorkerToken(event, allowQueryToken))) {
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthorized: worker token missing or invalid. Worker-self calls must send the X-Agentor-Worker-Token header with the value of $AGENTOR_WORKER_TOKEN (the agentor CLI does this); every new container (rebuild, unarchive, import) gets a new token.',
    });
  }
}

export interface RequireWorkerSelfOptions {
  /** Also accept the token as the `token` query parameter. Only the worker MCP
   * endpoint allows it: some agent CLIs register an MCP server by URL alone
   * and cannot send headers. */
  allowQueryToken?: boolean;
}

/**
 * Resolves the calling worker: by its source IP on the Docker bridge network
 * (Docker assigns each container a unique address on `agentor-net`, which the
 * orchestrator shares) AND its worker token (`requireWorkerToken`) — an
 * address alone can be spoofed by another worker on the same bridge.
 *
 * Routes mounted under `/api/worker-self/*` use this in place of session auth,
 * letting agents inside workers call the orchestrator without a session cookie
 * or API key. Browser requests are refused afterwards (see
 * `rejectBrowserRequests`) — after the caller check, so a request from outside
 * the Docker network still gets its 401.
 */
export async function requireWorkerSelf(event: H3Event, opts: RequireWorkerSelfOptions = {}): Promise<WorkerSelfContext> {
  const remoteIp = normalizeIp(event.node.req.socket?.remoteAddress ?? undefined);
  if (!remoteIp) {
    throw createError({ statusCode: 401, statusMessage: 'Unable to determine caller IP' });
  }

  const container = await resolveCallerByIp(remoteIp);
  if (!container) {
    throw createError({
      statusCode: 401,
      statusMessage: `No managed worker container found for caller IP ${remoteIp}. Worker-self endpoints can only be reached from inside a managed agentor worker on the Docker bridge network.`,
    });
  }

  // Before the state check, so a caller without the token learns nothing
  // about the worker it pretends to be.
  await requireWorkerToken(event, container, opts.allowQueryToken === true);

  // A container without a worker record (its owner was deleted, or it is not
  // one of this orchestrator's workers) acts for nobody: anything it created
  // would be stored without an owner.
  if (!container.userId) {
    throw createError({
      statusCode: 401,
      statusMessage: 'This container has no Agentor worker record (its owner may have been deleted) - worker-self endpoints are not available to it',
    });
  }

  if (container.status !== 'running') {
    throw createError({
      statusCode: 409,
      statusMessage: `Worker container is not in running state (status: ${container.status})`,
    });
  }

  rejectBrowserRequests(event);

  return {
    container,
    userId: container.userId,
    containerName: container.containerName,
    workerId: container.id,
  };
}

export interface WorkerEnvironment {
  /** The environment the worker runs with: the one its container was BUILT
   * with (live content), the default environment when that one was deleted,
   * or — when the built environment is unknown — the assigned one. Undefined
   * only if even the default is gone. */
  environment: Environment | undefined;
  /** The worker references an environment that no longer exists (and is not
   * running a known existing one): platform access fails closed. */
  assignedMissing: boolean;
}

/**
 * The environment whose settings apply to a worker NOW. Switching a worker's
 * environment applies on rebuild: until then its container keeps the
 * environment it was built with (firewall, Docker, env vars, git credentials
 * are baked in), so platform access, exposed APIs and the live setup / init
 * scripts follow that environment too — with its CURRENT content, so editing
 * an environment's access / API flags applies at once and its scripts at the
 * next start. A built environment that was deleted (deleting an environment
 * reassigns its workers) means the default environment until the rebuild.
 */
export function resolveWorkerEnvironment(ctx: { container: ContainerInfo }): WorkerEnvironment {
  const store = useEnvironmentStore();
  const assignedId = ctx.container.environmentId || DEFAULT_ENVIRONMENT_ID;
  const builtId = useContainerManager().getBuiltEnvironmentId(ctx.container.id);
  if (builtId) {
    const built = store.getById(builtId);
    if (built) return { environment: built, assignedMissing: false };
    return { environment: store.getById(DEFAULT_ENVIRONMENT_ID), assignedMissing: !store.getById(assignedId) };
  }
  const assigned = store.getById(assignedId);
  if (assigned) return { environment: assigned, assignedMissing: false };
  return { environment: store.getById(DEFAULT_ENVIRONMENT_ID), assignedMissing: true };
}

/**
 * The calling worker's platform access. Fails closed: a worker whose assigned
 * environment was deleted gets `none` — falling back to the default
 * environment's (usually `owner`) would hand an "untrusted code" worker the
 * whole platform just because its environment was removed. The user reassigns
 * an environment from the dashboard.
 */
export function workerPlatformAccess(ctx: { container: ContainerInfo }, resolved = resolveWorkerEnvironment(ctx)): PlatformAccess {
  if (resolved.assignedMissing || !resolved.environment) return 'none';
  return resolved.environment.platformAccess ?? 'none';
}

const ACCESS_RANK: Record<PlatformAccess, number> = { none: 0, self: 1, owner: 2 };

/**
 * Requires the calling worker's environment to grant at least `min` platform
 * access; returns the actual level. 403 names the environment setting to change.
 */
export function requirePlatformAccess(ctx: WorkerSelfContext, min: WorkerPlatformAccess): WorkerPlatformAccess {
  const resolved = resolveWorkerEnvironment(ctx);
  const access = workerPlatformAccess(ctx, resolved);
  if (ACCESS_RANK[access] >= ACCESS_RANK[min]) return access as WorkerPlatformAccess;
  const what = min === 'owner'
    ? 'acting on the platform as the user (platform proxy, worker MCP endpoint, switching environments)'
    : 'changing this worker\'s own settings or rebuilding / restarting it';
  if (resolved.assignedMissing) {
    throw createError({
      statusCode: 403,
      statusMessage: `Forbidden: this worker's environment (${ctx.container.environmentId}) no longer exists, so it has platform access 'none'; ${what} needs '${min}'. Assign an existing environment to the worker in the dashboard (Worker settings > Environment) and rebuild it.`,
    });
  }
  const name = resolved.environment?.name ?? 'default';
  throw createError({
    statusCode: 403,
    statusMessage: `Forbidden: ${what} needs platform access '${min}', but this worker's environment "${name}" grants '${access}'. The user can change it in the dashboard: Environments > ${name} > Platform access.`,
  });
}

/**
 * Enforces the worker environment's `exposeApis` gate: 403 when the operator
 * disabled `api` for the calling worker's environment. Fails open when no
 * environment can be resolved at all (the default config exposes every API).
 */
export function requireExposedApi(ctx: WorkerSelfContext, api: keyof ExposeApis): void {
  const { environment } = resolveWorkerEnvironment(ctx);
  if (environment && environment.exposeApis?.[api] === false) {
    throw createError({
      statusCode: 403,
      statusMessage: `This worker's environment "${environment.name}" does not expose the ${api} API (exposeApis.${api} is disabled). The user can enable it in the dashboard: Environments > ${environment.name} > Expose APIs.`,
    });
  }
}

/**
 * The `AuthContext` a worker acts with on the platform: its owner, re-read from
 * the auth database (401 when the owner was deleted or banned — the orphan
 * sweeper only removes a deleted user's workers every few minutes), with the
 * role forced to `user` (a worker never gets admin rights, even when its owner
 * is an admin) and `worker` set, so the `/api` middleware applies the worker
 * policy to every request made with it. `access` defaults to the worker's
 * current platform access (403 when that is `none`).
 */
export async function resolveWorkerOwnerAuth(ctx: WorkerSelfContext, access?: WorkerPlatformAccess): Promise<AuthContext> {
  const level = access ?? requirePlatformAccess(ctx, 'self');
  const authContext = await useAuth().$context;
  const user = await authContext.internalAdapter.findUserById(ctx.userId);
  if (!user || user.banned) {
    throw createError({
      statusCode: 401,
      statusMessage: 'The user who owns this worker no longer exists or is banned',
    });
  }
  return {
    user: { id: user.id, email: user.email, name: user.name, role: 'user' },
    worker: { workerId: ctx.workerId, containerName: ctx.containerName, access: level },
  };
}

/** `GET /api/worker-self/settings` (also returned by the PATCH): the worker's
 * own settings plus the parts of its environment the worker acts on. The
 * worker's boot fetches it to run the live setup / init scripts (the copies
 * baked into the container's env JSON are only the fallback). */
export interface WorkerSelfSettings {
  worker: {
    id: string;
    displayName: string;
    /** The assigned environment (the default environment's id when none is set). */
    environmentId: string;
    /** The assigned environment was deleted; `environment` then describes the
     * default environment and platform access is `none`. */
    environmentMissing?: true;
    setupScript: string;
    initScript: string;
    repos: RepoConfig[];
    sshKeyIds: string[];
    gitSigningKeyId: string | null;
    pendingRebuild: boolean;
  };
  /** The environment the worker RUNS with (`resolveWorkerEnvironment`): the
   * one its container was built with, which differs from
   * `worker.environmentId` while an environment switch waits for a rebuild. */
  environment: {
    id: string;
    name: string;
    builtIn: boolean;
    setupScript: string;
    initScript: string;
    platformAccess: PlatformAccess;
    exposeApis: ExposeApis;
    networkMode: NetworkMode;
    dockerEnabled: boolean;
  };
}

export function workerSelfSettings(container: ContainerInfo): WorkerSelfSettings {
  const resolved = resolveWorkerEnvironment({ container });
  const env = resolved.environment;
  const assignedId = container.environmentId || DEFAULT_ENVIRONMENT_ID;
  return {
    worker: {
      id: container.id,
      displayName: container.displayName,
      environmentId: assignedId,
      ...(resolved.assignedMissing ? { environmentMissing: true as const } : {}),
      setupScript: container.setupScript ?? '',
      initScript: container.initScript ?? '',
      repos: container.repos ?? [],
      sshKeyIds: container.sshKeyIds ?? [],
      gitSigningKeyId: container.gitSigningKeyId ?? null,
      pendingRebuild: container.pendingRebuild === true,
    },
    environment: {
      id: env?.id ?? assignedId,
      name: env?.name ?? 'unknown',
      builtIn: env?.builtIn === true,
      setupScript: env?.setupScript ?? '',
      initScript: env?.initScript ?? '',
      platformAccess: workerPlatformAccess({ container }, resolved),
      exposeApis: { ...DEFAULT_EXPOSE_APIS, ...env?.exposeApis },
      networkMode: env?.networkMode ?? 'full',
      dockerEnabled: env?.dockerEnabled ?? false,
    },
  };
}
