defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Editor proxy (root)',
    description: 'Combined HTTP + WebSocket proxy to the worker\'s code-server root path (its service gate on port 8443, which only admits requests carrying the worker token). Session cookies and other dashboard credentials are not forwarded, and the worker cannot set dashboard session cookies.',
    operationId: 'proxyEditorRoot',
    parameters: [{ name: 'containerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Container ID' }],
    responses: {
      200: { description: 'Proxied response' },
      301: { description: 'Redirect to trailing slash' },
      404: { description: 'Container not found' },
    },
  },
});

import { createWsRelayHandlers } from '../../../utils/ws-utils';
import { resolveOwnedRunningContainer } from '../../../utils/auth-helpers';
import { EDITOR_SERVICE_PORT, proxyWorkerService } from '../../../utils/service-proxy';

const wsHandlers = createWsRelayHandlers(
  // The worker id is a UUID (with hyphens) — match the whole segment, not just hex.
  /\/editor\/([^/?]+)/,
  (containerName) => `ws://${containerName}:${EDITOR_SERVICE_PORT}/`,
);

export default defineEventHandler({
  handler: async (event) => {
    const containerId = getRouterParam(event, 'containerId')!;

    // Authenticate + ownership-check BEFORE the trailing-slash redirect so an
    // unauthenticated/unowned caller never gets a 301 (which would double as a
    // route-existence oracle). Mirrors the [...path] handler's ordering.
    const info = await resolveOwnedRunningContainer(event, containerId);

    // Redirect to trailing-slash URL so relative paths resolve correctly
    // (e.g., ./static/foo → /editor/{id}/static/foo instead of /editor/static/foo)
    const url = getRequestURL(event);
    if (!url.pathname.endsWith('/')) {
      return sendRedirect(event, `${url.pathname}/${url.search}`, 301);
    }

    return proxyWorkerService(event, info, EDITOR_SERVICE_PORT, '');
  },

  websocket: wsHandlers,
});
