defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Restart the calling worker',
    description: 'Restarts the calling worker\'s container (same image and baked settings): every process ends and the boot runs again, including the current setup and init scripts. Answers 202 at once and restarts about half a second later, so the response reaches the worker first. Requires platform access `self` or `owner`. Caller is identified by source IP; browser requests are refused.',
    operationId: 'workerSelfRestart',
    responses: {
      202: { description: 'Restart scheduled', content: { 'application/json': { schema: { type: 'object', properties: { accepted: { type: 'boolean' }, action: { type: 'string' }, workerId: { type: 'string' } } } } } },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      403: { description: 'Platform access `none`, or a browser request' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf, requirePlatformAccess } from '../../utils/worker-auth';
import { useContainerManager } from '../../utils/services';

/** Long enough for the 202 to be flushed to the worker before it restarts. */
const DEFER_MS = 500;

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  requirePlatformAccess(ctx, 'self');
  const { workerId, containerName } = ctx;
  useLogger().info(`[worker-self] ${containerName} requested a restart of itself`);
  setTimeout(() => {
    useContainerManager().restart(workerId).catch((err: unknown) => {
      useLogger().error(`[worker-self] restart of ${containerName} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, DEFER_MS);
  setResponseStatus(event, 202);
  return { accepted: true, action: 'restart', workerId };
});
