/**
 * How workers reach the orchestrator. A module without imports so that both
 * `docker.ts` (which bakes `ORCHESTRATOR_URL` into every worker) and
 * `worker-auth.ts` (which refuses worker-self requests carrying any other
 * `Host`, see `rejectBrowserRequests`) read the same value without an import
 * cycle — if the two drifted apart, every worker-self call would get a 403.
 */

/** Host name of the orchestrator container on `agentor-net` (its container
 * name, resolved by Docker DNS). */
export const ORCHESTRATOR_INTERNAL_HOST = 'agentor-orchestrator';

/** `ORCHESTRATOR_URL` as workers see it. */
export const WORKER_ORCHESTRATOR_URL = `http://${ORCHESTRATOR_INTERNAL_HOST}:3000`;

/**
 * Counts worker container starts (create, rebuild, unarchive, import,
 * restart). A started container may have a new address on the worker network,
 * so `worker-auth.ts` treats its IP → worker cache as stale until it has
 * re-listed the containers after the latest start — otherwise the boot's first
 * worker-self call (about a second after start) could miss the cache and be
 * refused while the negative-cache window suppresses a refresh.
 */
let workerContainerStarts = 0;

/** `ContainerManager` calls this right after starting a worker container. */
export function noteWorkerContainerStarted(): void {
  workerContainerStarts++;
}

/** The number of worker container starts so far (compared, never interpreted). */
export function workerContainerStartCount(): number {
  return workerContainerStarts;
}
