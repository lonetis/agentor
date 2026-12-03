defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Desktop WebSocket relay',
    description: 'WebSocket relay to the worker\'s websockify (VNC protocol) through its service gate on port 6080; the relay authenticates to the gate with the worker token and forwards none of the browser\'s headers.',
    operationId: 'wsDesktop',
    parameters: [{ name: 'containerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Container ID' }],
    responses: {
      101: { description: 'WebSocket upgrade' },
    },
  },
});

import { createWsRelayHandlers } from '../../../utils/ws-utils';
import { DESKTOP_SERVICE_PORT } from '../../../utils/service-proxy';

export default defineWebSocketHandler(
  createWsRelayHandlers(
    /\/ws\/desktop\/([^/?]+)/,
    (containerName) => `ws://${containerName}:${DESKTOP_SERVICE_PORT}/websockify`,
  ),
);
