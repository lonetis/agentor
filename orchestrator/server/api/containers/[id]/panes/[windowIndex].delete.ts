defineRouteMeta({
  openAPI: {
    tags: ['Tmux'],
    summary: 'Delete tmux window',
    description: 'Closes a window of the worker\'s tmux session `main`, ending the processes running in it. The main window (index 0) runs the init script and cannot be closed (403).',
    operationId: 'deleteTmuxWindow',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' },
      { name: 'windowIndex', in: 'path', required: true, schema: { type: 'integer' }, description: 'Tmux window index to delete' },
    ],
    responses: {
      200: { description: 'Window deleted', content: { 'application/json': { schema: { $ref: '#/components/schemas/SuccessResponse' } } } },
      403: { description: 'The main window (index 0) cannot be closed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'Window not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../../utils/services';
import { requireContainerAccess } from '../../../../utils/auth-helpers';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  // Ownership check first — don't leak validation feedback to a non-owner.
  const containerManager = useContainerManager();
  requireContainerAccess(event, containerManager.get(id));

  // Strict parse — `parseInt` would accept "1abc" as window 1.
  const windowIndex = Number(getRouterParam(event, 'windowIndex'));
  if (!Number.isInteger(windowIndex) || windowIndex < 0) {
    throw createError({ statusCode: 400, statusMessage: 'windowIndex must be a non-negative integer' });
  }

  if (windowIndex === 0) {
    throw createError({ statusCode: 403, statusMessage: 'Cannot kill the main tmux window' });
  }
  await containerManager.killTmuxWindow(id, windowIndex);
  return { ok: true };
});
