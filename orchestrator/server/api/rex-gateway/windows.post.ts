defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Open a tmux window for a new Rex tab',
    description: "Called by the Rex gateway when a user opens a tab (or split) in a worker's Rex session: creates a tmux window in that worker and returns it, so the tab attaches to it and the sync does not add a second tab for it. Only the Rex gateway container may call it (source address on `agentor-rex-net`), authenticated with `Authorization: Bearer <the user's Rex gateway token>`; the worker must belong to that user and run.",
    operationId: 'rexGatewayCreateWindow',
    'x-mcp': false,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['workerId', 'blockId'],
            properties: {
              workerId: { type: 'string', description: 'Worker ID (from the session\'s other tabs\' block labels)' },
              blockId: { type: 'string', description: 'The Rex block (tab) that will attach to the new window, e.g. `block:<uuid>`' },
            },
          },
        },
      },
    },
    responses: {
      201: {
        description: 'The new tmux window',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'tmux window id (`@N`)' },
                index: { type: 'integer' },
                name: { type: 'string' },
              },
            },
          },
        },
      },
      400: { description: 'Invalid body' },
      401: { description: 'Missing, invalid or revoked gateway token (or the user was deleted)' },
      403: { description: 'Not called by the Rex gateway, or the user is banned' },
      404: { description: 'Worker not found (or not the caller\'s)' },
      409: { description: 'Worker is not running, or still starting (no terminal session yet)' },
      503: { description: 'Agentor is still starting - retry shortly' },
    },
  },
});

import { useContainerManager, useRexGatewayManager } from '../../utils/services';
import { rethrowTmuxError } from '../../utils/http-errors';

const WORKER_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const BLOCK_ID_RE = /^block:[A-Za-z0-9-]{1,100}$/;

export default defineEventHandler(async (event) => {
  // Public prefix (see middleware/auth.ts): this route authenticates itself.
  const header = getHeader(event, 'authorization') ?? '';
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  const gateway = useRexGatewayManager();
  const auth = await gateway.authenticate(token, event.node.req.socket?.remoteAddress);
  if ('status' in auth) {
    throw createError({ statusCode: auth.status, statusMessage: auth.message });
  }

  const body = await readBody<{ workerId?: unknown; blockId?: unknown }>(event).catch(() => null);
  const workerId = typeof body?.workerId === 'string' ? body.workerId : '';
  const blockId = typeof body?.blockId === 'string' ? body.blockId : '';
  if (!WORKER_ID_RE.test(workerId) || !BLOCK_ID_RE.test(blockId)) {
    throw createError({ statusCode: 400, statusMessage: 'Body must be {"workerId": "<worker id>", "blockId": "block:<id>"}' });
  }

  const containers = useContainerManager();
  const info = containers.get(workerId);
  if (!info || info.userId !== auth.userId) {
    throw createError({ statusCode: 404, statusMessage: 'Worker not found' });
  }
  if (info.status !== 'running' || !info.containerId) {
    throw createError({ statusCode: 409, statusMessage: `Worker ${info.displayName} is not running - start it from the Agentor dashboard` });
  }

  // While the window is created the sync must not open a mirror tab for it.
  const done = gateway.beginWindowRequest(auth.userId, workerId);
  try {
    let window;
    try {
      window = await containers.createTmuxWindow(workerId);
    } catch (err) {
      // A worker still starting has no tmux session yet: 409, not a 500.
      rethrowTmuxError(err);
    }
    gateway.recordClaim(auth.userId, workerId, window.id, blockId);
    setResponseStatus(event, 201);
    return { id: window.id, index: window.index, name: window.name };
  } finally {
    done();
  }
});
