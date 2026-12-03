/**
 * Header rules for the dashboard's reverse proxies into a worker's services
 * (code-server behind /editor/<id>/, noVNC behind /desktop/<id>/).
 *
 * Everything inside a worker is untrusted from the dashboard's point of view:
 * its code runs as root (passwordless sudo) and may run code the user does not
 * trust (platform access `none`, withheld git tokens). It can replace
 * code-server or sniff its port, so whatever the proxy forwards ends up in the
 * worker's hands. The browser sends the dashboard's session cookie with every
 * /editor/ and /desktop/ request — forwarding it would hand the worker the
 * viewer's whole session (an admin's, when an admin opens the pane).
 *
 * Pure functions (no h3 / services imports), used by `service-proxy.ts`;
 * `tests/api/service-gate.spec.ts` checks them end to end with an echo server
 * in place of code-server.
 */

/** Cookie name prefixes of the dashboard's own session cookies: better-auth
 * with `advanced.cookiePrefix: 'agentor'` (auth.ts) — `agentor.session_token`,
 * `agentor.session_data`, … — and better-auth's default prefix `better-auth`,
 * kept so a changed prefix setting cannot silently reopen the leak. */
const DASHBOARD_COOKIE_PREFIXES = ['agentor.', 'better-auth.'];

/** Whether `name` is one of the dashboard's session cookies (also with the
 * `__Secure-` / `__Host-` name prefixes browsers require on HTTPS). */
export function isDashboardCookieName(name: string): boolean {
  const bare = name.trim().replace(/^__(?:Secure|Host)-/, '');
  return DASHBOARD_COOKIE_PREFIXES.some((p) => bare.startsWith(p));
}

/** A `Cookie` request header without the dashboard's session cookies (other
 * cookies, e.g. code-server's own, are kept). Empty string when none remain. */
export function stripDashboardCookies(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair !== '' && !isDashboardCookieName(pair.split('=', 1)[0]!))
    .join('; ');
}

/** Request headers never forwarded to a worker service:
 * - credentials of the dashboard (`authorization`, `proxy-authorization`, the
 *   single-use internal capability header `x-agentor-internal-auth` that MCP
 *   tool calls carry, see internal-auth.ts);
 * - `x-agentor-worker-token`: the proxy sets the real worker token itself; a
 *   client-supplied value is dropped first;
 * - hop-by-hop / connection-level headers (the proxy makes its own connection)
 *   and `accept-encoding` (fetch decodes compressed bodies, and the response
 *   leaves without `content-encoding`), as h3's `proxyRequest` does;
 * - `host` (fetch sets it to the target). */
const DROPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-agentor-internal-auth',
  'x-agentor-worker-token',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'accept-encoding',
  'host',
]);

/** The request headers a worker-service proxy forwards (names lower-cased),
 * with the dashboard's session cookies removed from `cookie`. */
export function serviceProxyRequestHeaders(
  input: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.toLowerCase();
    if (rawValue === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(name === 'cookie' ? '; ' : ', ') : rawValue;
    if (name === 'cookie') {
      const kept = stripDashboardCookies(value);
      if (kept) out.cookie = kept;
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** The `Set-Cookie` values a worker-service response may pass to the browser:
 * none that would set (or overwrite / delete) a dashboard session cookie —
 * the proxied service runs on the dashboard's origin. */
export function serviceProxyResponseCookies(setCookies: readonly string[]): string[] {
  return setCookies.filter((c) => !isDashboardCookieName(c.split('=', 1)[0]!));
}
