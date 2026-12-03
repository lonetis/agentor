defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Desktop proxy',
    description: 'Reverse proxy to the worker\'s noVNC desktop (its service gate on port 6080, which only admits requests carrying the worker token). Session cookies and other dashboard credentials are not forwarded, and the worker cannot set dashboard session cookies.',
    operationId: 'proxyDesktop',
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

import { resolveOwnedRunningContainer } from '../../../utils/auth-helpers';
import { DESKTOP_SERVICE_PORT, proxyWorkerService } from '../../../utils/service-proxy';

export default defineEventHandler(async (event) => {
  const containerId = getRouterParam(event, 'containerId')!;
  const path = getRouterParam(event, 'path') || '';

  const info = await resolveOwnedRunningContainer(event, containerId);
  return proxyWorkerService(event, info, DESKTOP_SERVICE_PORT, path);
});
