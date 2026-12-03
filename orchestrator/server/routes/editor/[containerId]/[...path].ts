defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Editor proxy (subpath)',
    description: 'Combined HTTP + WebSocket proxy to the worker\'s code-server sub-paths (its service gate on port 8443, which only admits requests carrying the worker token). Session cookies and other dashboard credentials are not forwarded, and the worker cannot set dashboard session cookies.',
    operationId: 'proxyEditorSubpath',
    parameters: [
      { name: 'containerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Container ID' },
      { name: 'path', in: 'path', required: true, schema: { type: 'string' }, description: 'Proxied path' },
    ],
    responses: {
      200: { description: 'Proxied response' },
      404: { description: 'Container not found' },
    },
  },
});

import { createWsRelayHandlers, getPeerUrl } from '../../../utils/ws-utils';
import { resolveOwnedRunningContainer } from '../../../utils/auth-helpers';
import { EDITOR_SERVICE_PORT, proxyWorkerService } from '../../../utils/service-proxy';

const wsHandlers = createWsRelayHandlers(
  // The worker id is a UUID (with hyphens) — match the whole segment, not just hex.
  /\/editor\/([^/?]+)/,
  (containerName, workerId, peer) => {
    const url = getPeerUrl(peer);
    const prefix = `/editor/${workerId}`;
    const idx = url?.indexOf(prefix) ?? -1;
    const targetPath = idx !== -1 ? url!.slice(idx + prefix.length) || '/' : '/';
    return `ws://${containerName}:${EDITOR_SERVICE_PORT}${targetPath}`;
  },
);

export default defineEventHandler({
  handler: async (event) => {
    const containerId = getRouterParam(event, 'containerId')!;
    const path = getRouterParam(event, 'path') || '';

    const info = await resolveOwnedRunningContainer(event, containerId);
    return proxyWorkerService(event, info, EDITOR_SERVICE_PORT, path);
  },

  websocket: wsHandlers,
});
