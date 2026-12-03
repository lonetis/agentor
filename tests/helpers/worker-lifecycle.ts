import { APIRequestContext, expect } from '@playwright/test';
import { ApiClient } from './api-client';

let _portCounter = 0;
/**
 * Returns a unique port number in the 10000-59999 range.
 * Combines a random base with a monotonic counter to avoid collisions
 * even when multiple parallel workers call this simultaneously.
 */
export function uniquePort(): number {
  const base = 10000 + Math.floor(Math.random() * 40000);
  return base + (_portCounter++ % 10000);
}

/**
 * Calls `create` with a fresh {@link uniquePort} until it is not answered with
 * 409, at most `attempts` times, and returns the last result plus the port it
 * used. On the shared test stack a 409 means the port is taken: a parallel
 * test's mapping holds it, or the host port could not be bound (the
 * orchestrator then rolls the mapping back). For tests whose subject is not
 * the port itself. Only the port of a 201 is the caller's to delete — a 409
 * port may belong to another test.
 */
export async function onFreePort<T extends { status: number }>(
  create: (port: number) => Promise<T>,
  attempts = 5,
): Promise<T & { port: number }> {
  let result!: T & { port: number };
  for (let attempt = 0; attempt < attempts; attempt++) {
    const port = uniquePort();
    result = { ...(await create(port)), port };
    if (result.status !== 409) break;
  }
  return result;
}

/**
 * Creates a worker container and waits for it to reach 'running' status.
 * Returns the container info. Use `cleanupWorker` in afterEach/afterAll.
 *
 * The worker's `id` is a server-minted UUID v4 (its immutable identity, used in
 * every `/api/containers/:id` route); `containerId` is the Docker container id
 * and `displayName` is the editable, user-facing label. We pass a unique default
 * `displayName` unless the caller supplies one via `overrides.displayName`.
 */
export async function createWorker(
  request: APIRequestContext,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; containerId: string; containerName: string; [key: string]: unknown }> {
  const api = new ApiClient(request);
  const displayName = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const { status, body } = await api.createContainer({
    displayName,
    ...overrides,
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();

  // Wait for running state (workers take time to start)
  await waitForWorkerRunning(request, body.id, 90_000);

  return body;
}

/**
 * Waits for a container to reach 'running' status.
 *
 * Tolerates transient API errors (e.g. 502 Bad Gateway HTML from Traefik
 * during a reconcile, JSON parse errors from a partially-buffered response)
 * — under heavy concurrency in the dockerized runner the orchestrator can
 * occasionally return a malformed body. We just retry the next poll.
 */
export async function waitForWorkerRunning(
  request: APIRequestContext,
  containerId: string,
  timeoutMs = 90_000,
): Promise<void> {
  const api = new ApiClient(request);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const { body: containers } = await api.listContainers();
      const container = containers.find((c: { id: string }) => c.id === containerId);
      if (container && container.status === 'running') return;
      if (container && container.status === 'error') {
        throw new Error(`Container ${containerId} entered error state`);
      }
    } catch (e) {
      // Re-throw real container errors; swallow transient list-API errors
      if (e instanceof Error && e.message.includes('error state')) throw e;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error(`Container ${containerId} did not reach running state within ${timeoutMs}ms`);
}

/**
 * Stops and removes a worker container. Safe to call if already removed.
 *
 * The remove call retries on transient errors — under contention in the
 * dockerized test runner, the orchestrator can drop a connection mid-call
 * (`socket hang up`). A silent cleanup failure leaves the worker AND its
 * domain mappings around, which then breaks subsequent tests that expect
 * a clean slate.
 */
export async function cleanupWorker(
  request: APIRequestContext,
  containerId: string,
): Promise<void> {
  const api = new ApiClient(request);
  try {
    await api.stopContainer(containerId);
    await new Promise(r => setTimeout(r, 500));
  } catch {
    // Already stopped
  }
  // Retry remove a few times — under heavy concurrency the first attempt
  // can fail with `socket hang up` even though the server processed it.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { status } = await api.removeContainer(containerId);
      if (status >= 200 && status < 300) return;
      if (status === 404) return; // already gone
    } catch {
      // network error — retry
    }
    await new Promise(r => setTimeout(r, 500));
  }
}

/**
 * Creates a lightweight environment for test workers: no Docker-in-Docker (so
 * the worker is not privileged and gets no `-docker` volume), everything else
 * at the defaults unless overridden. Returns the created environment. Pair with
 * `cleanupEnvironment` after the workers using it are removed.
 */
export async function createTestEnvironment(
  request: APIRequestContext,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; name: string; [key: string]: unknown }> {
  const api = new ApiClient(request);
  const { status, body } = await api.createEnvironment({
    name: `test-env-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    dockerEnabled: false,
    ...overrides,
  });
  expect(status, JSON.stringify(body)).toBe(201);
  return body;
}

/** Deletes an environment created by `createTestEnvironment`. Never throws.
 * Forced, so an environment still assigned to a (e.g. archived) test worker is
 * removed too instead of leaking. */
export async function cleanupEnvironment(request: APIRequestContext, id: string | undefined): Promise<void> {
  if (!id) return;
  try {
    await new ApiClient(request).deleteEnvironment(id, true);
  } catch {
    // ignore
  }
}

/**
 * Waits until a worker's boot inside the container has finished
 * (`/run/agentor/boot-status.json` reports `ready`) — i.e. the setup scripts
 * ran and the init windows were started. `waitForWorkerRunning` only covers
 * the container start.
 */
export async function waitForWorkerBooted(
  request: APIRequestContext,
  id: string,
  timeoutMs = 120_000,
): Promise<void> {
  const api = new ApiClient(request);
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const { status, body } = await api.execCommand(id, {
        command: 'jq -r .state /run/agentor/boot-status.json 2>/dev/null || true',
        timeoutSeconds: 20,
      });
      if (status === 200) {
        last = String(body.stdout ?? '').trim();
        if (last === 'ready') return;
      }
    } catch {
      // transient — retry
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error(`Worker ${id} did not finish booting within ${timeoutMs}ms (last state: ${last || 'unknown'})`);
}
