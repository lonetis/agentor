defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Terminal WebSocket (specific window)',
    description: 'WebSocket terminal connection to a window of the worker\'s tmux session `main`, by index or by tmux window id (`@N`). Requires the dashboard session cookie and, from a browser, a trusted page origin.',
    operationId: 'wsTerminalNamed',
    parameters: [
      { name: 'containerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' },
      { name: 'windowIndex', in: 'path', required: true, schema: { type: 'string' }, description: 'tmux window index (e.g. `2`) or window id (e.g. `@5`)' },
    ],
    responses: {
      101: { description: 'WebSocket upgrade' },
    },
  },
});

import { terminalWsHandler } from '../../../../utils/terminal-handler';

export default defineWebSocketHandler(terminalWsHandler);
