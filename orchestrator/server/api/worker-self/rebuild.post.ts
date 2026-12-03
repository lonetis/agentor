defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Rebuild the calling worker',
    description: 'Recreates the calling worker\'s container from the current worker image and its stored settings (applies a changed environment, repositories and mounts, and worker-image updates). /workspace and the agent data survive; everything else is rebuilt, and the setup scripts then restore it. Answers 202 at once and starts the rebuild about half a second later, so the response reaches the worker before its container goes away — every process in the worker, including the caller, ends. Requires platform access `self` or `owner`. Caller is identified by source IP; browser requests are refused.',
    operationId: 'workerSelfRebuild',
    responses: {
      202: { description: 'Rebuild scheduled', content: { 'application/json': { schema: { type: 'object', properties: { accepted: { type: 'boolean' }, action: { type: 'string' }, workerId: { type: 'string' } } } } } },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      403: { description: 'Platform access `none`, or a browser request' },
      409: { description: 'The calling worker is not running, or its rebuild is already in progress' },
    },
  },
});

import { requireWorkerSelf, requirePlatformAccess } from '../../utils/worker-auth';
import { useContainerManager } from '../../utils/services';

/** Long enough for the 202 to be flushed to the worker before its container is
 * stopped; the caller (the worker itself) would otherwise see a reset. */
const DEFER_MS = 500;

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  requirePlatformAccess(ctx, 'self');
  const { workerId, containerName } = ctx;
  // Answer a duplicate request now instead of accepting it and failing later.
  if (useContainerManager().isRebuilding(workerId)) {
    throw createError({ statusCode: 409, statusMessage: 'A rebuild of this worker is already in progress' });
  }
  useLogger().info(`[worker-self] ${containerName} requested a rebuild of itself`);
  setTimeout(() => {
    useContainerManager().rebuild(workerId).catch((err: unknown) => {
      useLogger().error(`[worker-self] rebuild of ${containerName} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, DEFER_MS);
  setResponseStatus(event, 202);
  return { accepted: true, action: 'rebuild', workerId };
});
