defineRouteMeta({
  openAPI: {
    tags: ['Tmux'],
    summary: 'Create tmux window',
    description: 'Opens a new window (terminal tab) running a shell in /workspace in the worker\'s tmux session `main` and returns it, including its stable `id` (`@N`) and `index` — use the index with the send-keys and capture endpoints. The name defaults to `shell-xxxx`. Right after a worker started, the call waits briefly for its tmux session.',
    operationId: 'createTmuxWindow',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' }],
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Window name: letters, digits, `-` and `_` (auto-generated if omitted)' },
            },
          },
        },
      },
    },
    responses: {
      201: { description: 'Created tmux window', content: { 'application/json': { schema: { $ref: '#/components/schemas/TmuxWindow' } } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      409: { description: 'The worker\'s terminal session is not ready yet (it is still starting)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../../utils/services';
import { requireContainerAccess } from '../../../../utils/auth-helpers';
import { WINDOW_NAME_RE } from '../../../../utils/validation';
import { rethrowTmuxError } from '../../../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  // Ownership check first — don't leak validation feedback to a non-owner.
  const containerManager = useContainerManager();
  requireContainerAccess(event, containerManager.get(id));

  const body = await readBody(event);

  const name = typeof body?.name === 'string' ? body.name.trim() : undefined;
  if (name && !WINDOW_NAME_RE.test(name)) {
    throw createError({ statusCode: 400, statusMessage: 'name must be alphanumeric, dashes, or underscores' });
  }

  try {
    const window = await containerManager.createTmuxWindow(id, name || undefined);
    setResponseStatus(event, 201);
    return window;
  } catch (err) {
    rethrowTmuxError(err);
  }
});
