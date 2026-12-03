defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Rex gateway tab attach (WebSocket)',
    description: 'Transport of the Rex gateway: attaches one Rex tab to exactly one tmux window (`@N`) of a worker. Only the Rex gateway container (source address on `agentor-rex-net`) may connect, with the `token` of a user who has Rex enabled; the worker must belong to that user. Binary frames carry terminal input and output, text frames JSON control messages (`{"type":"resize","cols","rows"}`). Close codes: 4400 bad URL, 4401 bad token, 4403 forbidden (not the gateway, not the user\'s worker, or the user is banned), 4404 worker not running or window gone, 1011 attach failed or windows could not be listed (retry), 1013 Agentor is still starting (retry).',
    operationId: 'wsRexAttach',
    'x-mcp': false,
    parameters: [
      { name: 'workerId', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker ID' },
      { name: 'windowId', in: 'path', required: true, schema: { type: 'string' }, description: 'tmux window id, e.g. `@3` (also accepted URL-encoded: `%403`)' },
      { name: 'token', in: 'query', required: true, schema: { type: 'string' }, description: "The user's Rex gateway token" },
    ],
    responses: {
      101: { description: 'WebSocket upgrade' },
    },
  },
});

import { rexAttachWsHandler } from '../../../../../utils/rex-attach';

export default defineWebSocketHandler(rexAttachWsHandler);
