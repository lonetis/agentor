import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

/**
 * HTTP requests to the orchestrator's own listener (`LOCAL_ORIGIN` in
 * `mcp-tools.ts`), used to re-dispatch MCP tool calls and worker platform-proxy
 * calls to the real REST routes.
 *
 * node:http rather than `fetch`: Node's fetch (undici) gives up when response
 * headers take longer than 300 s (`headersTimeout`) or the body stalls for
 * 300 s (`bodyTimeout`), so an `exec_command` with `timeoutSeconds: 600`, or a
 * slow workspace download, failed although the route was still working.
 * node:http has neither timeout — the route's own limits apply — and needs no
 * extra dependency.
 */

/** A fresh connection per request: reusing an idle keep-alive socket races the
 * server closing it (`keepAliveTimeout`), which fails a non-idempotent request
 * with ECONNRESET. Loopback connections are cheap. */
const agent = new http.Agent({ keepAlive: false });

export interface LoopbackRequestInit {
  method: string;
  headers: Record<string, string>;
  /** A complete body, or a stream piped with backpressure (e.g. the incoming
   * request of a proxy). */
  body?: string | Buffer | Readable;
  /** Aborts the request (and the response body, once it streams). */
  signal?: AbortSignal;
}

/**
 * Sends a request and resolves with the response as soon as its head arrives;
 * the body is the returned stream (read it, or `destroy()` it to close the
 * connection, which tells the route to stop). Redirects are not followed.
 * Rejects when the request fails before a response arrives (including an
 * abort through `signal`).
 */
export function loopbackRequest(url: URL | string, init: LoopbackRequestInit): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const headers = { ...init.headers };
    if ((typeof init.body === 'string' || Buffer.isBuffer(init.body)) && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(Buffer.byteLength(init.body));
    }
    const req = http.request(url, { method: init.method, headers, agent, signal: init.signal }, resolve);
    req.on('error', reject);

    const body = init.body;
    if (body === undefined) {
      req.end();
    } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
      req.end(body);
    } else {
      // `pipe` keeps backpressure. Not `pipeline`: if the route answers without
      // reading the whole body (e.g. a 4xx) the upload breaks off with EPIPE,
      // and `pipeline` would then destroy the request — and with it the
      // response that is still being read.
      body.on('error', (err) => req.destroy(err));
      body.pipe(req);
    }
  });
}
