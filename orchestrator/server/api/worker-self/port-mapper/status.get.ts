defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Port mapper status (worker-self view)',
    description: 'Returns the number of port mappings that target the calling worker, by type (`localhost` = host only, `external` = network-reachable). Other workers\' and users\' mappings are not counted. Caller is identified by source IP.',
    operationId: 'workerSelfPortMapperStatus',
    responses: {
      200: { description: 'Port mapper status' },
      401: { description: 'Caller IP did not resolve to a managed worker' },
    },
  },
});

import { usePortMappingStore } from '../../../utils/services';
import { requireWorkerSelf } from '../../../utils/worker-auth';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);

  // Only the caller's own mappings — global counts would leak other users' activity.
  const mappings = usePortMappingStore().list().filter((m) => m.containerName === ctx.containerName);
  let localhostCount = 0;
  let externalCount = 0;
  for (const m of mappings) {
    if (m.type === 'localhost') localhostCount++;
    else externalCount++;
  }
  return {
    totalMappings: mappings.length,
    localhostCount,
    externalCount,
  };
});
