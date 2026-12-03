defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    'x-mcp': false,
    summary: 'MCP endpoint for agents inside a worker',
    description: 'Model Context Protocol endpoint (stateless Streamable HTTP, POST; GET/DELETE answer 405) for agents running inside a worker: the same tools as the OAuth-protected `/mcp` endpoint, executed as the user who owns the calling worker with the role `user`, minus the routes not available to workers (account, users, auth, setup, worker-self, export/import). No OAuth — the caller is identified by its source IP plus its worker token: the `X-Agentor-Worker-Token` header, `Authorization: Bearer <token>`, or (only on this endpoint, for MCP clients that cannot set headers) the `token` query parameter, with the value of `$AGENTOR_WORKER_TOKEN`; browser requests are refused. Requires the worker\'s environment to grant platform access `owner`, independent of whether the OAuth MCP endpoint is enabled. Workers register it as MCP server `agentor` at boot, with the token in the URL (`agentor mcp-url` prints that URL).',
    operationId: 'workerSelfMcp',
    responses: {
      200: { description: 'MCP response (JSON or SSE)' },
      401: { description: 'Caller IP did not resolve to a managed worker, the worker token is missing or wrong, or the owner no longer exists' },
      403: { description: 'Platform access below `owner`, or a browser request' },
      405: { description: 'GET / DELETE (the endpoint is stateless)' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf, requirePlatformAccess, resolveWorkerOwnerAuth } from '../../utils/worker-auth';
import { handleWorkerMcpRequest } from '../../utils/mcp-server';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event, { allowQueryToken: true });
  const access = requirePlatformAccess(ctx, 'owner');
  const auth = await resolveWorkerOwnerAuth(ctx, access);
  return handleWorkerMcpRequest(toWebRequest(event), auth);
});
