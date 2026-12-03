defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Get the calling worker owner\'s agent usage status',
    description: 'Returns usage monitoring data for the OAuth-authenticated agents of the user who owns the calling worker. Caller is identified by source IP.',
    operationId: 'workerSelfGetUsage',
    responses: {
      200: { description: 'Agent usage status' },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      403: { description: 'Worker environment does not expose the usage API' },
    },
  },
});

import { useUsageChecker } from '../../../utils/services';
import { requireWorkerSelf, requireExposedApi } from '../../../utils/worker-auth';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  requireExposedApi(ctx, 'usage');
  return useUsageChecker().getStatus(ctx.userId);
});
