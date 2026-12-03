import { WebSocket } from 'ws';
import type { Peer } from 'crossws';
import { useContainerManager } from './services';
import { authenticateWsPeer, isTrustedRequestOrigin } from './auth-helpers';
import { workerServiceAuthHeaders } from './service-proxy';

export function getPeerId(peer: Peer): string {
  return peer.id ?? String(peer);
}

export function getPeerUrl(peer: Peer): string | undefined {
  return peer.request?.url;
}

function peerHeader(peer: Peer, name: string): string | null {
  const headers = peer?.request?.headers as Headers | Record<string, string | undefined> | undefined;
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  return (headers as Record<string, string | undefined>)[name] ?? null;
}

/**
 * Cross-site WebSocket hijacking guard for the cookie-authenticated WebSockets
 * (terminal, editor and desktop relays). Browsers send the SameSite=Lax session
 * cookie with WebSocket upgrades from same-site pages — e.g. a worker's domain
 * mapping on the dashboard's base domain — and WebSockets are not subject to
 * CORS, so the page origin has to be checked: it must be a trusted origin (the
 * list the `/api` CSRF check uses) or the origin of the requested host. Browsers
 * always send `Origin` on upgrades; a client without one is not a browser page
 * and cannot ride on someone else's cookie, so it is allowed.
 */
export async function isAllowedWsOrigin(peer: Peer): Promise<boolean> {
  const origin = peerHeader(peer, 'origin');
  if (!origin) return true;
  return isTrustedRequestOrigin(origin, peerHeader(peer, 'host'));
}

export function toBuffer(message: unknown): Buffer | null {
  try {
    if (Buffer.isBuffer(message)) return message;
    if (message instanceof Uint8Array) return Buffer.from(message);
    if (typeof message === 'string') return Buffer.from(message);
    const msg = message as { uint8Array?: () => Uint8Array; text?: () => string };
    if (typeof msg.uint8Array === 'function') return Buffer.from(msg.uint8Array());
    if (typeof msg.text === 'function') return Buffer.from(msg.text());
    return Buffer.from(String(message));
  } catch {
    return null;
  }
}

interface RelayContext {
  containerWs?: WebSocket;
  bufferedMessages: Buffer[];
  bufferedBytes: number;
  closed: boolean;
}

const relayContexts = new Map<string, RelayContext>();

// Cap how much a client may buffer while the backend WS finishes its handshake
// (normally sub-second). A flood of pre-handshake data must not grow unbounded.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * Creates crossws WebSocket handlers that relay to a backend WebSocket.
 * Buffers messages while the backend connection is still opening.
 *
 * The route segment captured by `workerIdPattern` is the worker's UUID `id`
 * (passed to `get()`), NOT the Docker container id — the relay forwards to the
 * worker by its stable `containerName` via Docker DNS.
 *
 * The backend connection is a new WebSocket that carries none of the browser's
 * headers (no session cookie reaches the worker), only the worker token the
 * worker's service gate requires (`workerServiceAuthHeaders`).
 */
export function createWsRelayHandlers(
  workerIdPattern: RegExp,
  getTargetWsUrl: (containerName: string, workerId: string, peer: Peer) => string,
) {
  return {
    open(peer: Peer) {
      const id = getPeerId(peer);
      const ctx: RelayContext = { bufferedMessages: [], bufferedBytes: 0, closed: false };
      relayContexts.set(id, ctx);

      const url = getPeerUrl(peer);
      const workerId = url ? workerIdPattern.exec(url)?.[1] : null;
      if (!workerId) {
        relayContexts.delete(id);
        try { peer.close(); } catch {}
        return;
      }

      const info = useContainerManager().get(workerId);
      if (!info || info.status !== 'running') {
        relayContexts.delete(id);
        try { peer.close(); } catch {}
        return;
      }

      // Check the page origin, authenticate and verify ownership before
      // opening the relay.
      isAllowedWsOrigin(peer).then(async (originOk) => (originOk ? authenticateWsPeer(peer) : null)).then(async (auth) => {
        if (ctx.closed) return;
        if (!auth) {
          ctx.closed = true;
          relayContexts.delete(id);
          try { peer.close(); } catch {}
          return;
        }
        if (auth.user.role !== 'admin' && info.userId !== auth.user.id) {
          ctx.closed = true;
          relayContexts.delete(id);
          try { peer.close(); } catch {}
          return;
        }

        const headers = await workerServiceAuthHeaders(info);
        if (ctx.closed) return;
        const ws = new WebSocket(getTargetWsUrl(info.containerName, workerId, peer), { headers });
        ctx.containerWs = ws;

        ws.on('open', () => {
          for (const msg of ctx.bufferedMessages) ws.send(msg);
          ctx.bufferedMessages = [];
          ctx.bufferedBytes = 0;
        });

        ws.on('message', (data: Buffer) => {
          if (ctx.closed) return;
          try { peer.send(data); } catch {}
        });

        ws.on('close', () => {
          if (ctx.closed) return;
          ctx.closed = true;
          relayContexts.delete(id);
          try { peer.close(); } catch {}
        });

        ws.on('error', () => {
          if (ctx.closed) return;
          ctx.closed = true;
          relayContexts.delete(id);
          try { peer.close(); } catch {}
        });
      }).catch(() => {
        ctx.closed = true;
        relayContexts.delete(id);
        try { peer.close(); } catch {}
      });
    },

    message(peer: Peer, message: unknown) {
      const id = getPeerId(peer);
      const ctx = relayContexts.get(id);
      if (!ctx || ctx.closed) return;

      const raw = toBuffer(message);
      if (!raw) return;

      if (ctx.containerWs?.readyState === WebSocket.OPEN) {
        ctx.containerWs.send(raw);
      } else if (!ctx.containerWs || ctx.containerWs.readyState === WebSocket.CONNECTING) {
        // Backend WS not open yet (still resolving auth or mid-handshake) —
        // buffer, but bail out if a flood blows past the cap.
        if (ctx.bufferedBytes + raw.length > MAX_BUFFERED_BYTES) {
          ctx.closed = true;
          relayContexts.delete(id);
          try { ctx.containerWs?.close(); } catch {}
          try { peer.close(); } catch {}
          return;
        }
        ctx.bufferedMessages.push(raw);
        ctx.bufferedBytes += raw.length;
      }
    },

    close(peer: Peer) {
      const id = getPeerId(peer);
      const ctx = relayContexts.get(id);
      if (!ctx) return;
      ctx.closed = true;
      try { ctx.containerWs?.close(); } catch {}
      relayContexts.delete(id);
    },

    error(peer: Peer) {
      const id = getPeerId(peer);
      const ctx = relayContexts.get(id);
      if (!ctx) return;
      ctx.closed = true;
      try { ctx.containerWs?.close(); } catch {}
      relayContexts.delete(id);
    },
  };
}
