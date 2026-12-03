import type { Duplex } from 'node:stream';
import type { Peer } from 'crossws';
import { useContainerManager, useDockerService, useRexGatewayManager } from './services';
import { getPeerId, getPeerUrl, toBuffer } from './ws-utils';
import { listWorkerWindows } from './rex-gateway';

/**
 * Rex gateway attach WebSocket (`/ws/rex/attach/:workerId/:windowId?token=…`):
 * the transport of every worker tab of the Rex gateway (`agentor-attach` in the
 * gateway connects here). One TTY exec per connection, attached to exactly one
 * tmux window (`@N`) of the worker through a per-tab session that only links
 * that window (see `DockerService.execAttachTmuxWindowPinned`).
 *
 * Auth: the token of a user with Rex enabled (query parameter — never logged)
 * AND the source address of the gateway container on `agentor-rex-net`; the
 * worker must belong to that user.
 *
 * Protocol (spec §5.4): binary frames in = raw terminal input; text frames in =
 * JSON control, `{"type":"resize","cols":N,"rows":N}` (duplicates are fine);
 * binary frames out = terminal output. The query may carry the tab's size
 * (`cols`, `rows` — the exec starts with it) and `history=1` (the tab is new:
 * in the native terminal mode its scrollback is filled with the window's tmux
 * history first). The user's terminal mode (Account → Rex) decides how tmux
 * draws (see `DockerService.execAttachTmuxWindowPinned`). Close codes:
 *   4400 bad URL, 4401 bad / revoked token, 4403 not from the gateway, not the
 *   user's worker or the user is banned (the client shows the reason and
 *   retries slowly), 4404 worker not running or window gone (the client then
 *   exits and Rex closes the tab), 1011 the attach failed or ended while the
 *   window still exists, or the windows could not be listed (the client
 *   reconnects), 1013 the orchestrator is still starting (the client
 *   reconnects).
 *
 * 4404 is only sent when the window is known to be gone: an unanswered tmux
 * listing is never read as "no windows" (that would close the tab, and the
 * sync would then treat the close as a program exit and reopen it at best).
 */

const CLOSE_BAD_REQUEST = 4400;
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_INTERNAL_ERROR = 1011;
const CLOSE_TRY_AGAIN = 1013;
const MAX_CONTROL_FRAME = 256;
const MAX_TERMINAL_DIMENSION = 2000;

interface AttachContext {
  closed: boolean;
  userId?: string;
  workerId?: string;
  windowId?: string;
  stream?: Duplex;
  execId?: string;
  dockerContainerId?: string;
  tmuxSession?: string;
}

const contexts = new Map<string, AttachContext>();
/** Open attach sockets per user (to reconnect them after a terminal mode change). */
const userPeers = new Map<string, Set<Peer>>();

/** Close every open worker tab connection of `userId` with 1012 (service
 * restart): the attach client reconnects at once and gets the user's current
 * terminal mode. */
export function closeRexAttaches(userId: string): void {
  for (const peer of [...(userPeers.get(userId) ?? [])]) {
    const ctx = contexts.get(getPeerId(peer));
    if (ctx) cleanup(peer, ctx);
    closePeer(peer, 1012, 'Terminal mode changed - reconnecting');
  }
}

function contextFor(peer: Peer): AttachContext {
  const id = getPeerId(peer);
  let ctx = contexts.get(id);
  if (!ctx) {
    ctx = { closed: false };
    contexts.set(id, ctx);
  }
  return ctx;
}

/** `/ws/rex/attach/<workerId>/<@N | %40N>?token=…[&cols=N&rows=N][&history=1]` */
function parseUrl(url: string | undefined): {
  workerId: string;
  windowId: string;
  token: string;
  size: { cols: number; rows: number } | null;
  history: boolean;
} | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url, 'http://localhost');
  } catch {
    return null;
  }
  const match = parsed.pathname.match(/^\/ws\/rex\/attach\/([A-Za-z0-9-]{1,64})\/([^/]{1,32})\/?$/);
  if (!match) return null;
  let windowId = match[2]!;
  try {
    windowId = decodeURIComponent(windowId);
  } catch {
    return null;
  }
  if (!/^@\d{1,9}$/.test(windowId)) return null;
  const cols = Number(parsed.searchParams.get('cols'));
  const rows = Number(parsed.searchParams.get('rows'));
  const size = validSize(cols, rows) ? { cols, rows } : null;
  return {
    workerId: match[1]!,
    windowId,
    token: parsed.searchParams.get('token') ?? '',
    size,
    history: parsed.searchParams.get('history') === '1',
  };
}

function validSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && Number.isInteger(rows)
    && cols > 0 && rows > 0 && cols <= MAX_TERMINAL_DIMENSION && rows <= MAX_TERMINAL_DIMENSION;
}

/** WebSocket close reasons are limited to 123 bytes — keep them short ASCII. */
function closePeer(peer: Peer, code: number, reason: string): void {
  try {
    peer.close(code, reason.slice(0, 120));
  } catch {
    // already closed
  }
}

function cleanup(peer: Peer, ctx: AttachContext): void {
  if (ctx.closed) return;
  ctx.closed = true;
  try {
    ctx.stream?.end();
  } catch {
    // ignore
  }
  if (ctx.dockerContainerId && ctx.tmuxSession) {
    useDockerService().killTmuxSession(ctx.dockerContainerId, ctx.tmuxSession).catch(() => {});
  }
  if (ctx.userId) {
    const peers = userPeers.get(ctx.userId);
    peers?.delete(peer);
    if (peers && peers.size === 0) userPeers.delete(ctx.userId);
  }
  contexts.delete(getPeerId(peer));
}

function reject(peer: Peer, ctx: AttachContext, code: number, reason: string): void {
  cleanup(peer, ctx);
  closePeer(peer, code, reason);
}

/** Whether the worker still has tmux window `windowId`. Unknown (tmux or
 * Docker not answering, e.g. mid-restart) counts as yes, so the client retries. */
async function windowExists(workerId: string, windowId: string): Promise<boolean> {
  const info = useContainerManager().get(workerId);
  if (!info || info.status !== 'running' || !info.containerId) return false;
  const windows = await listWorkerWindows(useDockerService(), info.containerId);
  return windows === null || windows.some((w) => w.id === windowId);
}

function handleOpen(peer: Peer): void {
  const ctx = contextFor(peer);
  const params = parseUrl(getPeerUrl(peer));
  if (!params) {
    reject(peer, ctx, CLOSE_BAD_REQUEST, 'Bad attach URL (expected /ws/rex/attach/<workerId>/@N)');
    return;
  }
  ctx.workerId = params.workerId;
  ctx.windowId = params.windowId;

  (async () => {
    const auth = await useRexGatewayManager().authenticate(params.token, peer.remoteAddress);
    if ('status' in auth) {
      const code = auth.status === 503 ? CLOSE_TRY_AGAIN : auth.status === 401 ? CLOSE_UNAUTHORIZED : CLOSE_FORBIDDEN;
      reject(peer, ctx, code, auth.message);
      return;
    }
    const containers = useContainerManager();
    const info = containers.get(params.workerId);
    if (!info) {
      reject(peer, ctx, CLOSE_NOT_FOUND, 'Worker not found');
      return;
    }
    if (info.userId !== auth.userId) {
      reject(peer, ctx, CLOSE_FORBIDDEN, 'This worker belongs to another user');
      return;
    }
    if (ctx.closed) return;
    ctx.userId = auth.userId;
    let peers = userPeers.get(auth.userId);
    if (!peers) userPeers.set(auth.userId, (peers = new Set()));
    peers.add(peer);
    if (info.status !== 'running' || !info.containerId) {
      reject(peer, ctx, CLOSE_NOT_FOUND, 'Worker is not running');
      return;
    }
    const windows = await listWorkerWindows(useDockerService(), info.containerId);
    if (windows === null) {
      reject(peer, ctx, CLOSE_INTERNAL_ERROR, 'Could not list the tmux windows of the worker');
      return;
    }
    if (!windows.some((w) => w.id === params.windowId)) {
      reject(peer, ctx, CLOSE_NOT_FOUND, `tmux window ${params.windowId} does not exist`);
      return;
    }
    if (ctx.closed) return;

    const docker = useDockerService();
    const dockerContainerId = info.containerId;
    const { exec, stream, tmuxSession } = await docker.execAttachTmuxWindowPinned(dockerContainerId, params.windowId, {
      mode: auth.record.terminalMode,
      history: params.history,
      size: params.size,
    });
    if (ctx.closed) {
      stream.end();
      docker.killTmuxSession(dockerContainerId, tmuxSession).catch(() => {});
      return;
    }
    ctx.stream = stream;
    ctx.execId = exec.id;
    ctx.dockerContainerId = dockerContainerId;
    ctx.tmuxSession = tmuxSession;

    stream.on('data', (chunk: Buffer) => {
      if (ctx.closed) return;
      try {
        peer.send(chunk);
      } catch {
        // The socket is gone (crossws' close event is not reliable in dev).
        cleanup(peer, ctx);
      }
    });
    let ended = false;
    const onEnd = () => {
      if (ended || ctx.closed) return;
      ended = true;
      // The tmux client exits when the window is killed (its per-tab session
      // dies with it) — then the tab should close; otherwise reconnect.
      windowExists(params.workerId, params.windowId).then((exists) => {
        if (ctx.closed) return;
        reject(peer, ctx, exists ? CLOSE_INTERNAL_ERROR : CLOSE_NOT_FOUND, exists ? 'Attach ended' : 'Window closed');
      });
    };
    stream.on('end', onEnd);
    stream.on('close', onEnd);
    stream.on('error', (err) => {
      useLogger().warn(`[rex-attach] stream error for worker ${params.workerId} ${params.windowId}: ${err.message}`);
      onEnd();
    });
  })().catch((err: unknown) => {
    useLogger().error(`[rex-attach] attach to worker ${params.workerId} ${params.windowId} failed: ${err instanceof Error ? err.message : String(err)}`);
    reject(peer, ctx, CLOSE_INTERNAL_ERROR, 'Attach failed');
  });
}

function handleMessage(peer: Peer, message: unknown): void {
  const ctx = contextFor(peer);
  if (ctx.closed || !ctx.stream) return;
  const raw = toBuffer(message);
  if (!raw || raw.length === 0) return;
  // crossws hands text and binary frames over alike, so control messages are
  // recognised by shape: a small JSON object with a known `type`. Keystrokes
  // never start with `{` followed by valid control JSON.
  if (raw.length <= MAX_CONTROL_FRAME && raw[0] === 0x7b /* { */) {
    try {
      const control = JSON.parse(raw.toString('utf8')) as { type?: unknown; cols?: unknown; rows?: unknown };
      if (control && control.type === 'resize') {
        const cols = Number(control.cols);
        const rows = Number(control.rows);
        if (ctx.execId && validSize(cols, rows)) {
          useDockerService().resizeExec(ctx.execId, cols, rows).catch(() => {});
        }
        return;
      }
    } catch {
      // not JSON — input
    }
  }
  try {
    ctx.stream.write(raw);
  } catch {
    cleanup(peer, ctx);
  }
}

function handleClose(peer: Peer): void {
  cleanup(peer, contextFor(peer));
}

export const rexAttachWsHandler = {
  open: handleOpen,
  message: handleMessage,
  close: handleClose,
  error: handleClose,
};
