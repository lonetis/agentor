import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Worker token: a per-container secret that proves "this request comes from
 * worker X", next to its source IP on the Docker network.
 *
 * The source IP alone is not enough: every worker (of every user) sits on the
 * same bridge, keeps NET_RAW / NET_ADMIN and has passwordless sudo, so it can
 * spoof another worker's address — and relays in a worker (socks5 app, CDP)
 * originate traffic from that worker's address too. The token is the second
 * factor of the worker-self routes (`requireWorkerSelf`) and the key of the
 * service gate in front of code-server / noVNC inside the worker
 * (`/opt/agentor/bin/service-gate`), which the dashboard's editor / desktop
 * proxies pass.
 *
 * A new token is minted at every container creation (create, rebuild,
 * unarchive, import) and baked into the container's env as
 * `AGENTOR_WORKER_TOKEN` — the only place it is stored. The orchestrator keeps
 * it in memory (per container) and reads it back from `docker inspect` after a
 * restart. It is never persisted, logged or returned by an API.
 *
 * Dependency-free on purpose (no services / h3 imports), so it can be imported
 * anywhere without import cycles.
 */
export const WORKER_TOKEN_ENV = 'AGENTOR_WORKER_TOKEN';
/** Request header that carries the token (worker-self routes, service gate). */
export const WORKER_TOKEN_HEADER = 'x-agentor-worker-token';

/** 32 random bytes, base64url (43 characters, URL-safe: usable in `?token=`). */
export function mintWorkerToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison (both sides hashed first, so the lengths match). */
export function workerTokensMatch(expected: string, presented: string | null | undefined): boolean {
  if (!presented) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(presented).digest();
  return timingSafeEqual(a, b);
}

/** The token in a container's `Config.Env`, or null when it has none (a
 * container created before worker tokens existed). */
export function workerTokenFromEnv(env: readonly string[] | null | undefined): string | null {
  const prefix = `${WORKER_TOKEN_ENV}=`;
  const entry = env?.find((e) => e.startsWith(prefix));
  const value = entry?.slice(prefix.length) ?? '';
  return value || null;
}

interface CachedToken {
  /** The Docker container id the token belongs to (a rebuild keeps the name). */
  containerId: string;
  /** null = the container has no token (legacy). */
  token: string | null;
}

// Keyed by container name: the name is stable across rebuilds, so a lookup for
// a worker whose `ContainerInfo` still carries an old container id finds the
// entry, notices the id changed and re-inspects. Entries are tiny and their
// number is bounded by the number of worker names ever seen in this process.
const byName = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<CachedToken | null>>();

/** Record the token of a container the orchestrator just created. */
export function rememberWorkerToken(containerName: string, containerId: string, token: string | null): void {
  byName.set(containerName, { containerId, token });
}

/** What `inspect` returns for a container: its id and `Config.Env`, or null
 * when no container with that name exists. */
export type InspectContainerEnv = (nameOrId: string) => Promise<{ id: string; env: string[] } | null>;

/**
 * The token of the container that currently carries `target.containerName` —
 * the container the worker's address and DNS name resolve to. Answers from the
 * cache when the cached entry belongs to `target.containerId`, else inspects
 * the container by name (and caches the result).
 *
 * Returns the token, `null` for a legacy container without one, or `undefined`
 * when no such container exists. Docker API errors other than "not found"
 * propagate.
 */
export async function lookupWorkerToken(
  target: { containerName: string; containerId?: string },
  inspect: InspectContainerEnv,
): Promise<string | null | undefined> {
  const cached = byName.get(target.containerName);
  if (cached && (!target.containerId || cached.containerId === target.containerId)) return cached.token;

  let pending = inflight.get(target.containerName);
  if (!pending) {
    pending = (async () => {
      const info = await inspect(target.containerName);
      if (!info) {
        byName.delete(target.containerName);
        return null;
      }
      const entry: CachedToken = { containerId: info.id, token: workerTokenFromEnv(info.env) };
      byName.set(target.containerName, entry);
      return entry;
    })();
    inflight.set(target.containerName, pending);
    pending.finally(() => inflight.delete(target.containerName)).catch(() => {});
  }
  const entry = await pending;
  return entry ? entry.token : undefined;
}
