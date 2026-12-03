defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Archive container',
    description: 'Archives a worker container, keeping its workspace, agents, and DinD volumes (and its port/domain mappings) for unarchiving. Works for a worker whose container is already stopped or gone. Refused (409) while the worker is being rebuilt.',
    operationId: 'archiveContainer',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Container ID' }],
    responses: {
      200: { description: 'Container archived', content: { 'application/json': { schema: { $ref: '#/components/schemas/SuccessResponse' } } } },
      404: { description: 'Container not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../utils/services';
import { requireContainerAccess } from '../../../utils/auth-helpers';
import { rethrowAsHttpError } from '../../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  try {
    const cm = useContainerManager();
    requireContainerAccess(event, cm.get(id));
    await cm.archive(id);
    return { ok: true };
  } catch (err) {
    rethrowAsHttpError(err);
  }
});
