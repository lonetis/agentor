import { useAuth } from '../../utils/auth';

/**
 * OAuth discovery documents that MCP clients fetch from the root of the
 * origin: RFC 9728 protected-resource metadata
 * (`/.well-known/oauth-protected-resource[/mcp]`) and RFC 8414 issuer-inserted
 * authorization-server metadata (`/.well-known/oauth-authorization-server/api/auth`).
 * better-auth's MCP / OAuth provider plugins answer them from `auth.handler`;
 * everything they don't recognise falls through to its 404.
 *
 * Exception: discovery for anything under `/api/worker-self/` is answered with
 * 404 before better-auth sees it. The worker MCP endpoint
 * (`/api/worker-self/mcp`) has no OAuth — the caller is identified by its
 * source IP — but MCP clients probe the path-inserted discovery documents when
 * a server is registered (Codex does so on `codex mcp add --url …` during the
 * worker boot) and would try to start an OAuth login against the worker
 * endpoint if any of them answered.
 */

/** `/.well-known/<document>/<resource path>` → the resource path, or '' when
 * the request has none (root discovery, which belongs to `/mcp`). */
function resourcePathOf(requestPath: string): string {
  const pathname = requestPath.split('?')[0] ?? '';
  const match = /^\/\.well-known\/[^/]+(\/.*)$/.exec(pathname);
  if (!match) return '';
  let suffix = match[1]!;
  try {
    suffix = decodeURIComponent(suffix);
  } catch {
    // Malformed escapes: match on the raw path.
  }
  // Collapse `//` (a leading `//` would make `new URL` read a host name) and
  // resolve `.` / `..`, so `/api/./worker-self` or `/api//worker-self` can't
  // slip past the prefix check.
  return new URL(suffix.replace(/\/{2,}/g, '/'), 'http://localhost').pathname.toLowerCase();
}

function isWorkerSelfResource(requestPath: string): boolean {
  const resource = resourcePathOf(requestPath);
  return resource === '/api/worker-self' || resource.startsWith('/api/worker-self/');
}

export default defineEventHandler((event) => {
  if (isWorkerSelfResource(event.path)) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Not found: worker-self endpoints use no OAuth (workers are identified by their source IP)',
    });
  }
  return useAuth().handler(toWebRequest(event));
});
