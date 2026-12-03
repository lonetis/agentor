defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Get the calling worker\'s identity',
    description: 'Returns the calling worker\'s identity as resolved by source IP — worker id, container name, owning user id, status, display name — plus the environment it runs with (id, name: the one its container was built with; switching environments applies on rebuild, `pendingRebuild` in `GET /api/worker-self/settings`), that environment\'s platform access (`none` | `self` | `owner`: what the worker may change on the platform) and which worker-self APIs it exposes. Useful for diagnostics and for confirming worker-self auth works from inside a container.',
    operationId: 'workerSelfInfo',
    responses: {
      200: {
        description: 'Worker identity',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                workerId: { type: 'string' },
                containerName: { type: 'string' },
                userId: { type: 'string' },
                status: { type: 'string' },
                displayName: { type: 'string' },
                environmentId: { type: 'string' },
                environmentName: { type: 'string' },
                platformAccess: { type: 'string', enum: ['none', 'self', 'owner'] },
                exposeApis: {
                  type: 'object',
                  properties: { portMappings: { type: 'boolean' }, domainMappings: { type: 'boolean' }, usage: { type: 'boolean' } },
                },
              },
            },
          },
        },
      },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf, workerSelfSettings } from '../../utils/worker-auth';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  const { worker, environment } = workerSelfSettings(ctx.container);
  return {
    workerId: ctx.workerId,
    containerName: ctx.containerName,
    userId: ctx.userId,
    status: ctx.container.status,
    displayName: ctx.container.displayName,
    // The environment the worker runs with, consistent with the access and
    // APIs reported next to it (the assigned one is in /settings).
    environmentId: environment.id,
    environmentName: worker.environmentMissing ? '(deleted environment)' : environment.name,
    platformAccess: environment.platformAccess,
    exposeApis: environment.exposeApis,
  };
});
