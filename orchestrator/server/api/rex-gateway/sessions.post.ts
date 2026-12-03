defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Create a worker for a Rex session',
    description: "Called by the Rex gateway when a tab opens in a Rex session that has no worker — one the user created in Rex: creates a worker for the session (named after it, in the environment the user chose in Account → Rex) and returns its main tmux window, which the tab attaches to. Another tab of the same session gets a new window of that worker. Only the Rex gateway container may call it (source address on `agentor-rex-net`), authenticated with `Authorization: Bearer <the user's Rex gateway token>`. Waits until the worker's main window exists (up to about 2.5 minutes).",
    operationId: 'rexGatewayCreateSessionWorker',
    'x-mcp': false,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['sessionId', 'blockId'],
            properties: {
              sessionId: { type: 'string', description: 'The Rex session, e.g. `session:<uuid>`' },
              blockId: { type: 'string', description: 'The Rex block (tab) that will attach, e.g. `block:<uuid>`' },
              label: { type: 'string', description: "The session's label - the new worker's display name" },
            },
          },
        },
      },
    },
    responses: {
      201: {
        description: 'The worker and the tmux window the tab attaches to',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                workerId: { type: 'string' },
                id: { type: 'string', description: 'tmux window id (`@N`)' },
                index: { type: 'integer' },
                name: { type: 'string' },
                created: { type: 'boolean', description: 'Whether this call created the worker' },
              },
            },
          },
        },
      },
      400: { description: 'Invalid body (or the worker settings were refused)' },
      401: { description: 'Missing, invalid or revoked gateway token (or the user was deleted)' },
      403: { description: 'Not called by the Rex gateway, the user is banned, or the chosen environment is not theirs' },
      409: { description: 'The user turned this off, the sync is not running, or the worker is not running' },
      500: { description: 'The worker could not be created or did not start' },
      503: { description: 'Agentor is still starting - retry shortly' },
    },
  },
});

import { useRexGatewayManager } from '../../utils/services';

const SESSION_ID_RE = /^session:[A-Za-z0-9-]{1,100}$/;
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
  const body = await readBody<{ sessionId?: unknown; blockId?: unknown; label?: unknown }>(event).catch(() => null);
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
  const blockId = typeof body?.blockId === 'string' ? body.blockId : '';
  const label = typeof body?.label === 'string' ? body.label.slice(0, 200) : '';
  if (!SESSION_ID_RE.test(sessionId) || !BLOCK_ID_RE.test(blockId)) {
    throw createError({ statusCode: 400, statusMessage: 'Body must be {"sessionId": "session:<id>", "blockId": "block:<id>", "label": "..."}' });
  }
  try {
    const { workerId, window, created } = await gateway.workerForSession(auth.userId, sessionId, blockId, label);
    setResponseStatus(event, 201);
    return { workerId, id: window.id, index: window.index, name: window.name, created };
  } catch (err) {
    const e = err as { statusCode?: number; statusMessage?: string; message?: string };
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    // ASCII only (h3 strips the rest from the status line).
    const message = (e.statusMessage || e.message || 'Could not create a worker').replace(/[^\x20-\x7e]/g, '-').slice(0, 300);
    throw createError({ statusCode: status, statusMessage: message });
  }
});
