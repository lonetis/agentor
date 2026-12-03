defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    // Not an operation: the 404 for paths below /api/worker-self that no route serves.
    'x-mcp': false,
    summary: 'Unknown worker-self path',
    description: 'Answers 404 (JSON) for any path below /api/worker-self that no worker-self route serves. Without it the dashboard\'s SPA fallback would answer such paths with an HTML page and status 200 — and MCP clients probing path-appended OAuth discovery (e.g. `/api/worker-self/mcp/.well-known/openid-configuration`) when the worker MCP endpoint is registered would take that for a discovery document. The worker-self endpoints use no OAuth; the caller is identified by its source IP.',
    operationId: 'workerSelfNotFound',
    parameters: [
      { name: 'path', in: 'path', required: true, schema: { type: 'string' }, description: 'Any path below /api/worker-self without a route' },
    ],
    responses: {
      404: { description: 'No worker-self route serves this path' },
    },
  },
});

export default defineEventHandler((event) => {
  throw createError({
    statusCode: 404,
    statusMessage: `Not found: ${event.method} ${event.path.split('?')[0]} is not a worker-self endpoint (run \`agentor --help\` inside the worker for the available commands)`,
  });
});
