import type { H3Event } from 'h3';
import { getRequestHeaders, getRequestURL, readRawBody, sendProxy } from 'h3';
import type { ContainerInfo } from '../../shared/types';
import { getWorkerToken } from './worker-auth';
import { WORKER_TOKEN_HEADER } from './worker-token';
import { serviceProxyRequestHeaders, serviceProxyResponseCookies } from './service-proxy-headers';

/**
 * The worker's browser-facing services, as the orchestrator reaches them: the
 * worker's service gate (`/opt/agentor/bin/service-gate`) listens on these
 * ports on all interfaces and forwards to the service on loopback (code-server
 * 127.0.0.1:8444, websockify / noVNC 127.0.0.1:6081) only when the request
 * carries the worker token — other workers on the shared Docker network get
 * 403. The dashboard's proxies and WebSocket relays add the token.
 */
export const EDITOR_SERVICE_PORT = 8443;
export const DESKTOP_SERVICE_PORT = 6080;

const PAYLOAD_METHODS = new Set(['PATCH', 'POST', 'PUT', 'DELETE']);

/** Headers that authenticate a dashboard → worker-service connection (the
 * WebSocket relays use them too). Empty for a container without a token (it
 * predates worker tokens and runs its services without the gate). */
export async function workerServiceAuthHeaders(info: Pick<ContainerInfo, 'containerName' | 'containerId'>): Promise<Record<string, string>> {
  const token = await getWorkerToken(info).catch(() => undefined);
  return token ? { [WORKER_TOKEN_HEADER]: token } : {};
}

/**
 * Reverse-proxy the current request to `http://<containerName>:<port>/<path>`
 * (query string kept). Unlike a bare `proxyRequest`, it never hands the worker
 * the viewer's dashboard credentials — session cookies, `Authorization`, the
 * internal auth header (`serviceProxyRequestHeaders`) — and never lets the
 * response set a dashboard session cookie on the dashboard's origin
 * (`serviceProxyResponseCookies`). Ownership is checked by the caller.
 */
export async function proxyWorkerService(event: H3Event, info: ContainerInfo, port: number, path: string): Promise<unknown> {
  const url = getRequestURL(event);
  const target = `http://${info.containerName}:${port}/${path}${url.search}`;
  const headers = {
    ...serviceProxyRequestHeaders(getRequestHeaders(event)),
    ...(await workerServiceAuthHeaders(info)),
  };
  const body = PAYLOAD_METHODS.has(event.method)
    ? await readRawBody(event, false).catch(() => undefined)
    : undefined;
  return sendProxy(event, target, {
    fetchOptions: {
      method: event.method,
      // A Buffer is a valid fetch body (Uint8Array); the cast only bridges the
      // lib typings of ArrayBufferLike vs. ArrayBuffer.
      body: body as BodyInit | undefined,
      headers,
    },
    onResponse(ev) {
      const setCookie = ev.node.res.getHeader('set-cookie');
      if (setCookie === undefined) return;
      const kept = serviceProxyResponseCookies(Array.isArray(setCookie) ? setCookie : [String(setCookie)]);
      if (kept.length > 0) ev.node.res.setHeader('set-cookie', kept);
      else ev.node.res.removeHeader('set-cookie');
    },
  });
}
