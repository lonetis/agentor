defineRouteMeta({
  openAPI: {
    tags: ['Tmux'],
    summary: 'List tmux windows',
    description: 'Returns the windows of the worker\'s tmux session `main` (what the dashboard shows as terminal tabs). Window 0 is the main window, which runs the init script (often an agent CLI). Each window has a stable `id` (`@N`) besides its `index`, which tmux reuses after a window closes. Empty while the worker is still booting.',
    operationId: 'listTmuxWindows',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' }],
    responses: {
      200: {
        description: 'Array of tmux windows',
        content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/TmuxWindow' } } } },
      },
    },
    $global: {
      components: {
        schemas: {
          TmuxWindow: {
            type: 'object',
            required: ['id', 'index', 'name', 'active'],
            properties: {
              id: { type: 'string', description: 'tmux window id (`@N`), stable while the window exists' },
              index: { type: 'integer', description: 'Window position; 0 is the main window (cannot be renamed or closed)' },
              name: { type: 'string' },
              active: { type: 'boolean', description: 'Whether it is session `main`\'s current window' },
            },
          },
        },
      },
    },
  },
});

import { useContainerManager } from '../../../../utils/services';
import { requireContainerAccess } from '../../../../utils/auth-helpers';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  const containerManager = useContainerManager();
  requireContainerAccess(event, containerManager.get(id));
  return containerManager.listTmuxWindows(id);
});
