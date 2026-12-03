defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Export a worker',
    description:
      'Streams a complete worker export bundle (`.tar`) — manifest (settings, environment, port/domain mappings), the workspace and agent-data volumes, and (by default) a `docker export` of the container filesystem. Pass `?includeRootfs=false` to omit the filesystem snapshot (much smaller/faster). The worker must be running or stopped.',
    operationId: 'exportWorker',
    // Multi-GB binary bundles do not fit through MCP tool results.
    'x-mcp': false,
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker UUID' },
      { name: 'includeRootfs', in: 'query', required: false, schema: { type: 'boolean', default: true }, description: 'Include a docker-export snapshot of the container filesystem' },
    ],
    responses: {
      200: { description: 'Worker export bundle (tar stream)', content: { 'application/x-tar': { schema: { type: 'string', format: 'binary' } } } },
      401: { description: 'Unauthorized' },
      403: { description: 'Forbidden' },
      404: { description: 'Worker not found' },
      409: { description: 'Worker not in an exportable state (must be running or stopped)' },
    },
  },
});

import { useContainerManager } from '../../../utils/services';
import { requireContainerAccess } from '../../../utils/auth-helpers';
import { rethrowAsHttpError } from '../../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  const mgr = useContainerManager();
  const info = mgr.get(id);
  requireContainerAccess(event, info);

  const q = getQuery(event);
  // Default to including the full filesystem snapshot (the user-chosen behavior).
  const includeRootfs = q.includeRootfs !== 'false' && q.includeRootfs !== '0';

  // The bundle is materialised before streaming (minutes for a large rootfs).
  // A client that disconnects meanwhile aborts that work and its temp files;
  // listen BEFORE starting it — the connection may close at any point.
  const aborted = new AbortController();
  let stream: Awaited<ReturnType<typeof mgr.exportWorker>>['stream'] | undefined;
  event.node.res.on('close', () => {
    if (event.node.res.writableEnded) return;
    aborted.abort();
    // Destroying the bundle stream fires its cleanup of the temp dir.
    stream?.destroy();
  });

  // A bad-state worker throws a 409 here (mapped from the manager's
  // statusCode-tagged error) rather than a 500.
  let filename: string;
  try {
    ({ stream, filename } = await mgr.exportWorker(id, { includeRootfs, signal: aborted.signal }));
  } catch (err) {
    if (aborted.signal.aborted) return; // nobody is listening any more
    rethrowAsHttpError(err);
  }
  if (aborted.signal.aborted) {
    stream.destroy();
    return;
  }

  setResponseHeaders(event, {
    'Content-Type': 'application/x-tar',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Transfer-Encoding': 'chunked',
  });
  return sendStream(event, stream);
});
