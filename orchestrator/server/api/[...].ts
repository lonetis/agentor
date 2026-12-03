defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    // Not an operation: the answer for /api paths and methods no route serves.
    'x-mcp': false,
    summary: 'Unknown API path',
    description: 'Answers any /api path that no route serves with a JSON 404 (`Not found: <METHOD> <path>`), and a known path requested with a method it does not support with a 405 and an `Allow` header. HEAD on a GET route is answered by that GET route (headers only). Without it the dashboard\'s SPA fallback would answer such requests with an HTML page and status 200. More specific routes (`/api/auth/**`, `/api/docs`, `/api/worker-self/**`, every file route) always win.',
    operationId: 'apiNotFound',
    responses: {
      404: { description: 'No route serves this path' },
      405: { description: 'The path exists, but not for this method (see the Allow header)' },
    },
  },
});

import type { EventHandler } from 'h3';

/**
 * The router lands here for two kinds of requests:
 *
 * - a path no route serves: the lookup itself resolves to this wildcard;
 * - a path a route serves, but not for this method: h3 then falls back to the
 *   least specific route that has a handler for "any method", which is this
 *   one (it shadows the SPA renderer's `/**`). `event.context.matchedRoute`
 *   still holds the route the path resolved to, so its handlers tell which
 *   methods the path does support.
 *
 * The wildcard must stay unnamed (`[...].ts`, not `[...path].ts`): h3 finds
 * the fallback for a method mismatch with radix3's route matcher, which never
 * matches a named wildcard (`/api/**:path` becomes the prefix `/api:path`),
 * so such requests would still reach the SPA renderer.
 *
 * h3 does not map HEAD onto GET, so HEAD on a GET route reaches this handler
 * too; it is answered by the GET handler (Node sends the headers only). If the
 * matched route's shape is not what h3 1.x provides, every request ends in the
 * 404 below.
 */
export default defineEventHandler((event) => {
  const path = event.path.split('?')[0];
  const handlers = (event.context.matchedRoute as { handlers?: Record<string, EventHandler> } | undefined)?.handlers ?? {};
  // `all` is never a real route's handler here (it would have been chosen
  // directly); h3 caches this catch-all there after a fallback.
  const methods = Object.keys(handlers).filter((m) => m !== 'all' && typeof handlers[m] === 'function');

  if (methods.length === 0) {
    throw createError({ statusCode: 404, statusMessage: `Not found: ${event.method} ${path}` });
  }
  if (event.method === 'HEAD' && handlers.get) {
    return handlers.get(event);
  }
  const allowed = new Set(methods.map((m) => m.toUpperCase()));
  if (allowed.has('GET')) allowed.add('HEAD');
  setResponseHeader(event, 'Allow', [...allowed].sort().join(', '));
  throw createError({ statusCode: 405, statusMessage: `Method not allowed: ${event.method} ${path}` });
});
