defineRouteMeta({
  openAPI: {
    tags: ['Tmux'],
    summary: 'Rename tmux window',
    description: 'Renames a window of the worker\'s tmux session `main`. The main window (index 0) runs the init script and cannot be renamed (403).',
    operationId: 'renameTmuxWindow',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' },
      { name: 'windowIndex', in: 'path', required: true, schema: { type: 'integer' }, description: 'Tmux window index' },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['newName'],
            properties: {
              newName: { type: 'string', description: 'New window name: letters, digits, `-` and `_`' },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Window renamed',
        content: { 'application/json': { schema: { type: 'object', properties: { windowName: { type: 'string' } } } } },
      },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'The main window (index 0) cannot be renamed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../../utils/services';
import { requireContainerAccess } from '../../../../utils/auth-helpers';
import { WINDOW_NAME_RE } from '../../../../utils/validation';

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
    throw createError({ statusCode: 403, statusMessage: 'Cannot rename the main tmux window' });
  }
  const body = await readBody(event);

  const newName = typeof body?.newName === 'string' ? body.newName.trim() : '';
  if (!newName) {
    throw createError({ statusCode: 400, statusMessage: 'newName is required' });
  }
  if (!WINDOW_NAME_RE.test(newName)) {
    throw createError({ statusCode: 400, statusMessage: 'newName must be alphanumeric, dashes, or underscores' });
  }

  await containerManager.renameTmuxWindow(id, windowIndex, newName);
  return { windowName: newName };
});
