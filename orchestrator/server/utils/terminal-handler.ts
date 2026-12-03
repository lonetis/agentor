import type { Duplex } from 'node:stream';
import type { Peer } from 'crossws';
import { useDockerService, useContainerManager } from './services';
import { getPeerId, getPeerUrl, isAllowedWsOrigin, toBuffer } from './ws-utils';
import { authenticateWsPeer } from './auth-helpers';

/**
 * Dashboard terminal WebSocket (`/ws/terminal/:workerId[/:window]`): one TTY
 * exec per connection, attached to a grouped tmux session of the worker's
 * session `main`. `:window` is a window index (default 0) or a tmux window id
 * (`@N`, stable while the window exists).
 *
 * Protocol: keystrokes as text or binary frames, `{"type":"resize","cols","rows"}`
 * as a text frame, terminal output as binary frames. Failures send a text line
 * (shown in the terminal) and close with a code a client can act on:
 *   4400 bad URL, 4401 not signed in, 4403 forbidden (other user's worker or an
 *   untrusted page origin), 4404 worker not found, 1011 attach failed.
 */

const CLOSE_BAD_REQUEST = 4400;
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_INTERNAL_ERROR = 1011;

interface TerminalContext {
  dockerStream?: Duplex;
  execId?: string;
  /** The Docker container id (resolved from the worker UUID) for tmux cleanup. */
  dockerContainerId?: string;
  tmuxSession?: string;
  closed: boolean;
}

const peerContexts = new Map<string, TerminalContext>();

function getTerminalContext(peer: Peer): TerminalContext {
  const id = getPeerId(peer);
  let ctx = peerContexts.get(id);
  if (!ctx) {
    ctx = { closed: false };
    peerContexts.set(id, ctx);
  }
  return ctx;
}

function cleanupPeerContext(peer: Peer): void {
  peerContexts.delete(getPeerId(peer));
}

// The first capture is the worker's UUID `id` (the route segment), NOT a Docker
// container id — the handler resolves the live Docker container id from it.
// The window segment is an index or a tmux window id (`@N`, `%40N` encoded);
// anything else falls back to window 0 like a missing segment.
function parseWsParams(url: string | undefined): { workerId: string; window: number | string } | null {
  if (!url) return null;
  const match = url.match(/\/ws\/terminal\/([^/?]+)(?:\/([^/?]+))?/);
  if (!match?.[1]) return null;
  let rawWindow = match[2] ?? '';
  try {
    rawWindow = decodeURIComponent(rawWindow);
  } catch {
    rawWindow = '';
  }
  if (/^@\d+$/.test(rawWindow)) return { workerId: match[1], window: rawWindow };
  const windowIndex = /^\d+$/.test(rawWindow) ? Number(rawWindow) : 0;
  return { workerId: match[1], window: windowIndex };
}

/** Short ASCII close reasons (a WebSocket close reason is limited to 123 bytes;
 * the full message goes out as a text frame first). */
const CLOSE_REASONS: Record<number, string> = {
  [CLOSE_BAD_REQUEST]: 'Bad request',
  [CLOSE_UNAUTHORIZED]: 'Unauthorized',
  [CLOSE_FORBIDDEN]: 'Forbidden',
  [CLOSE_NOT_FOUND]: 'Not found',
  [CLOSE_INTERNAL_ERROR]: 'Terminal error',
};

/** Sends a one-line error the terminal shows, then closes with `code`. */
function reject(peer: Peer, code: number, message: string): void {
  try { peer.send(`\r\n${message}\r\n`); } catch {}
  try { peer.close(code, CLOSE_REASONS[code]); } catch {}
}

function cleanupTerminal(ctx: TerminalContext, peer: Peer): void {
  if (ctx.closed) return;
  ctx.closed = true;
  ctx.dockerStream?.end();
  if (ctx.dockerContainerId && ctx.tmuxSession) {
    useDockerService().killTmuxSession(ctx.dockerContainerId, ctx.tmuxSession);
  }
  cleanupPeerContext(peer);
}

function handleTerminalOpen(peer: Peer): void {
  const ctx = getTerminalContext(peer);
  const dockerService = useDockerService();
  const params = parseWsParams(getPeerUrl(peer));

  if (!params) {
    ctx.closed = true;
    cleanupPeerContext(peer);
    reject(peer, CLOSE_BAD_REQUEST, 'Error: Could not determine container from WebSocket URL');
    return;
  }

  // Authenticate & authorize before opening the Docker exec
  (async () => {
    // Cross-site WebSocket hijacking: browsers attach the SameSite=Lax session
    // cookie to WebSocket upgrades from same-site pages (e.g. a worker's domain
    // mapping on the dashboard's base domain), so the page origin must be one
    // the dashboard trusts — the same rule as the `/api` CSRF check.
    if (!(await isAllowedWsOrigin(peer))) {
      ctx.closed = true;
      cleanupPeerContext(peer);
      reject(peer, CLOSE_FORBIDDEN, 'Forbidden: untrusted page origin');
      return;
    }
    const auth = await authenticateWsPeer(peer);
    if (!auth) {
      ctx.closed = true;
      cleanupPeerContext(peer);
      reject(peer, CLOSE_UNAUTHORIZED, 'Unauthorized');
      return;
    }
    const info = useContainerManager().get(params.workerId);
    if (!info) {
      ctx.closed = true;
      cleanupPeerContext(peer);
      reject(peer, CLOSE_NOT_FOUND, 'Container not found');
      return;
    }
    if (auth.user.role !== 'admin' && info.userId !== auth.user.id) {
      ctx.closed = true;
      cleanupPeerContext(peer);
      reject(peer, CLOSE_FORBIDDEN, 'Forbidden');
      return;
    }
    if (ctx.closed) return;

    // `params.workerId` is the worker's UUID `id` (the route segment); Docker
    // exec needs the actual Docker container id, which lives on the resolved info.
    const dockerContainerId = info.containerId;
    dockerService
    .execAttachTmuxWindow(dockerContainerId, params.window)
    .then(({ exec, stream, tmuxSession }) => {
      if (ctx.closed) {
        stream.end();
        dockerService.killTmuxSession(dockerContainerId, tmuxSession);
        return;
      }

      ctx.dockerStream = stream;
      ctx.execId = exec.id;
      ctx.dockerContainerId = dockerContainerId;
      ctx.tmuxSession = tmuxSession;

      stream.on('data', (chunk: Buffer) => {
        if (ctx.closed) return;
        try {
          peer.send(chunk);
        } catch {
          // peer.send() failure means the WebSocket is disconnected — clean up
          cleanupTerminal(ctx, peer);
        }
      });

      stream.on('end', () => {
        cleanupTerminal(ctx, peer);
        try { peer.close(); } catch {}
      });

      stream.on('error', (err) => {
        useLogger().error(`[terminal-ws] Docker stream error: ${err.message}`);
        cleanupTerminal(ctx, peer);
        try { peer.close(CLOSE_INTERNAL_ERROR, CLOSE_REASONS[CLOSE_INTERNAL_ERROR]); } catch {}
      });
    })
    .catch((err) => {
      useLogger().error(`[terminal-ws] Exec error: ${err.message}`);
      ctx.closed = true;
      cleanupPeerContext(peer);
      reject(peer, CLOSE_INTERNAL_ERROR, `Error connecting to container: ${err.message}`);
    });
  })().catch((err: unknown) => {
    useLogger().error(`[terminal-ws] Open failed: ${err instanceof Error ? err.message : String(err)}`);
    ctx.closed = true;
    cleanupPeerContext(peer);
    reject(peer, CLOSE_INTERNAL_ERROR, 'Error opening the terminal');
  });
}

function handleTerminalMessage(peer: Peer, message: unknown): void {
  const ctx = getTerminalContext(peer);
  if (ctx.closed || !ctx.dockerStream) return;

  const dockerService = useDockerService();

  // Try to detect JSON resize messages
  let text: string | undefined;
  try {
    if (typeof message === 'string') {
      text = message;
    } else {
      const msg = message as { text?: () => string };
      if (typeof msg.text === 'function') {
        text = msg.text();
      } else if (Buffer.isBuffer(message) && message.length < 200) {
        text = message.toString('utf-8');
      }
    }
  } catch {}

  // Only attempt a JSON parse when the frame actually looks like a resize
  // object (`{...}`). Interactive keystrokes are the hot path and never start
  // with `{`, so this avoids a throw-and-catch on every character typed.
  if (text && text.length < 200 && text.charCodeAt(0) === 0x7b /* '{' */) {
    try {
      const parsed = JSON.parse(text);
      if (parsed.type === 'resize' && parsed.cols && parsed.rows && ctx.execId) {
        dockerService.resizeExec(ctx.execId, parsed.cols, parsed.rows).catch(() => {});
        return;
      }
    } catch {}
  }

  const raw = toBuffer(message);
  if (raw) ctx.dockerStream.write(raw);
}

function handleTerminalClose(peer: Peer): void {
  const ctx = getTerminalContext(peer);
  cleanupTerminal(ctx, peer);
}

export const terminalWsHandler = {
  open: handleTerminalOpen,
  message: handleTerminalMessage,
  close: handleTerminalClose,
  error: handleTerminalClose,
};
