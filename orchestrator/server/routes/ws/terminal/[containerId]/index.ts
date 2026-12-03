defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Terminal WebSocket (default)',
    description: 'WebSocket terminal connection to the main window (index 0) of the worker\'s tmux session. Requires the dashboard session cookie and, from a browser, a trusted page origin.',
    operationId: 'wsTerminalDefault',
    parameters: [{ name: 'containerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' }],
    responses: {
      101: { description: 'WebSocket upgrade' },
    },
  },
});

import { terminalWsHandler } from '../../../../utils/terminal-handler';

export default defineWebSocketHandler(terminalWsHandler);
