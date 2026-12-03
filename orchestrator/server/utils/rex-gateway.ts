import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { Writable } from 'node:stream';
import type { Duplex } from 'node:stream';
import Docker from 'dockerode';
import type { Config } from './config';
import type { RexStore, RexRecord, RexSettingsPatch } from './rex-store';
import { defaultTailscaleHostname, rexRecordActive } from './rex-store';
import type { DockerService } from './docker';
import type { ContainerManager } from './container';
import type { StorageManager } from './storage';
import type { AuthContext } from './auth-helpers';
import { onWorkerEvent } from './worker-events';
import { ORCHESTRATOR_INTERNAL_HOST, WORKER_ORCHESTRATOR_URL } from './worker-endpoint';
import { getAuthDb, getUserById } from './auth';
import { TMUX_NOT_READY_RE } from './http-errors';
import { parseWorkerConfigInput } from './worker-settings';
import { environmentUsableBy } from './worker-privileges';
import type { ContainerInfo, RexAccountStatus, RexTailscaleAccess, TmuxWindow } from '../../shared/types';

/**
 * Rex terminal gateway (spec §5): one Rex server per user, reached over SSH
 * (one ssh endpoint for everyone) and/or the user's own tailnet (Rex's
 * built-in Tailscale); every worker of a user is a Rex session there, every
 * tmux window of the worker a tab, and a session the user creates in Rex
 * becomes a new worker.
 *
 * The manager owns
 *  - the gateway container `agentor-rex` (worker image, gateway entrypoint,
 *    network `agentor-rex-net`, volume `agentor-rex-data`, published sshd),
 *    managed like Traefik: it exists while at least one user has Rex enabled
 *    (and `REX_GATEWAY` is not `off`) and is recreated when its image, port or
 *    egress mode changes;
 *  - one `UserSync` per enabled user: provisions the user's gateway account
 *    (`ensure-user`), mirrors the user's workers and tmux windows into the
 *    user's own Rex server (`rex-as <user> api call …`), and follows the
 *    server's event stream to turn tab closes / renames / session moves made
 *    in Rex back into tmux and worker-order changes. A banned user (or one
 *    deleted but not swept yet) has no account and no sync until that changes.
 *
 * Mapping state lives in Rex itself: every mirror tab's block carries the
 * label `agentor:<workerId>:<@N>` (a stopped worker's placeholder
 * `agentor:<workerId>:stopped`), so the mapping is rebuilt from a snapshot of
 * the user's sessions on every reconcile — after orchestrator or Rex server
 * restarts as well.
 */

export type RexGatewayStatus = 'off' | 'starting' | 'running' | 'error';

const GATEWAY_CONTAINER = 'agentor-rex';
const MANAGED_LABEL = 'agentor.managed';
const MANAGED_VALUE = 'rex';
/** Hash of the settings baked into the container (image ref, port, egress);
 * a different hash → recreate. */
const CONFIG_LABEL = 'agentor.rex.config';
/** Which Agentor installation owns the container (hash of its data directory's
 * host path). Several orchestrators may share one Docker daemon (e.g. a dev
 * stack next to test stacks): one must never remove or recreate another's
 * gateway just because it has no Rex users itself. */
const OWNER_LABEL = 'agentor.rex.owner';
/** Bump when the container spec changes in a way the config hash cannot see. */
const CONTAINER_SPEC_VERSION = 3;
export const REX_NETWORK = 'agentor-rex-net';
const REX_VOLUME = 'agentor-rex-data';
const GW_DIR = '/opt/agentor/rex-gateway';
const REX_AS = `${GW_DIR}/rex-as`;
const ENSURE_USER = `${GW_DIR}/ensure-user`;
const REMOVE_USER = `${GW_DIR}/remove-user`;
const RENAME_USER = `${GW_DIR}/rename-user`;
const EGRESS = `${GW_DIR}/egress`;
const PLACEHOLDER = `${GW_DIR}/placeholder`;
const ATTACH = '/opt/agentor/bin/agentor-attach';
const TERMINAL_FLAVOR = 'com.superlogical.terminal.shell';

const GATEWAY_TICK_MS = 15_000;
const GATEWAY_STARTING_RECHECK_MS = 2_000;
const GATEWAY_ERROR_BACKOFF_MS = 30_000;
const USER_TICK_MS = 5_000;
const USER_MAX_BACKOFF_MS = 60_000;
const EVENTS_MAX_BACKOFF_MS = 30_000;
/** A claimed window (new tab opened in Rex) is left to the tab's shell for this
 * long before the reconcile opens a mirror tab for it itself. */
const CLAIM_TTL_MS = 15_000;
/** After a tab close, the tmux window is killed after this delay — long enough
 * for a `session_destroyed` (whole session closed: keep the windows) to arrive. */
const CLOSE_GRACE_MS = 750;
const PENDING_KILL_TTL_MS = 15_000;
const OWN_ACTION_TTL_MS = 120_000;
/** How long a `session.move` we pushed waits for its `session_moved` echo. A
 * move that changed nothing emits no event, so its entry just expires. */
const OWN_MOVE_ECHO_MS = 10_000;
const ORDER_PULL_DEBOUNCE_MS = 750;
const SET_ENABLED_WAIT_MS = 20_000;
/** Gateway calls (attach, new-tab window requests) that arrive while the first
 * gateway sync after an orchestrator start is still running wait this long
 * for it before they are answered. */
const FIRST_SYNC_WAIT_MS = 10_000;
/** A mirror tab whose program (`agentor-attach` / `placeholder`) exited is
 * replaced by the reconcile. Repeated exits of the same tab back off
 * (2 s, 4 s, … up to 60 s) so a client that keeps crashing cannot open tabs in
 * a tight loop. */
const TAB_EXIT_TTL_MS = 120_000;
const TAB_REOPEN_MAX_BACKOFF_MS = 60_000;
/** A failed tmux listing before killing the window of a tab the user closed is
 * retried this often, this far apart. */
const KILL_RETRIES = 3;
const KILL_RETRY_MS = 2_000;
/** Budget for the ops (or ensure-user input) passed in one exec env string:
 * Linux caps a single env string at 128 KiB (MAX_ARG_STRLEN). */
const MAX_OPS_ENV_BYTES = 96 * 1024;
const MAX_ENSURE_INPUT_BYTES = 120 * 1024;
/** A session the user created in Rex becomes a worker if it is adopted within
 * this long of its `session_created` event. */
const NEW_SESSION_TTL_MS = 5 * 60_000;
/** How long a session's worker creation may take until the worker's main tmux
 * window exists (create + the boot's tmux phase). */
const ADOPT_WINDOW_WAIT_MS = 150_000;

const CLOSE_METHODS = new Set(['session.close_window', 'block.close', 'session.destroy']);
const BLOCK_LABEL_RE = /^agentor:([A-Za-z0-9-]{1,64}):(@\d+|stopped)$/;
const WINDOW_NAME_RE = /^[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const TMUX_WINDOW_FORMAT = '#{window_index}\t#{window_id}\t#{window_active}\t#{window_name}';

/** Runs the batched Rex API calls of one reconcile inside the gateway: one
 * `{"m":method,"s":sessionId,"a":args}` JSON object per line in
 * `$AGENTOR_REX_OPS` (env, not argv: other gateway accounts can read every
 * command line), one `{"ok":…}` result line per call on stdout. The args go to
 * `rex api call` on stdin for the same reason. */
const OPS_SCRIPT = `
ops=$AGENTOR_REX_OPS; unset AGENTOR_REX_OPS
while IFS= read -r op; do
  [ -n "$op" ] || continue
  m=$(jq -r '.m' <<<"$op"); s=$(jq -r '.s // ""' <<<"$op"); a=$(jq -c '.a' <<<"$op")
  if [ -n "$s" ]; then out=$(${REX_AS} "$1" api call -s "$s" "$m" - <<<"$a" 2>&1); rc=$?
  else out=$(${REX_AS} "$1" api call "$m" - <<<"$a" 2>&1); rc=$?; fi
  if [ "$rc" -eq 0 ]; then
    jq -c '{ok:true, result:.}' <<<"\${out:-null}" 2>/dev/null || jq -nc --arg r "$out" '{ok:true, result:null, raw:$r}'
  else
    jq -nc --arg e "$out" --argjson c "$rc" '{ok:false, code:$c, error:$e}'
  fi
done <<<"$ops"
`;

/** One exec that prints the state of a user's Rex server: the server's
 * instance id (a new one = the server restarted and lost its sessions), the
 * session list, then one `{session_id, view, blocks}` line per session.
 * Exit 67 = no such gateway account. */
const SNAPSHOT_SCRIPT = `
u=$1
st=$(${REX_AS} "$u" server status --json 2>/dev/null) || {
  rc=$?; [ "$rc" -eq 67 ] && exit 67
  ${REX_AS} "$u" ls --json >/dev/null 2>&1
  st=$(${REX_AS} "$u" server status --json) || exit 10
}
jq -c '{instance_id, tailscale}' <<<"$st" || exit 12
ls=$(${REX_AS} "$u" ls --json) || exit 11
jq -c . <<<"$ls" || exit 12
for s in $(jq -r '.sessions[]?.session_id' <<<"$ls"); do
  v=$(${REX_AS} "$u" api call -s "$s" session.view 2>/dev/null) || v=null
  b=$(${REX_AS} "$u" api call -s "$s" session.list_blocks 2>/dev/null) || b=null
  jq -nc --arg s "$s" --argjson v "\${v:-null}" --argjson b "\${b:-null}" '{session_id:$s, view:$v, blocks:$b}' 2>/dev/null ||
    jq -nc --arg s "$s" '{session_id:$s, view:null, blocks:null}'
done
`;

function normalizeIp(ip: string | undefined | null): string {
  if (!ip) return '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** A Rex label (≤ 128 characters, no control characters). */
function rexLabel(value: string, fallback: string): string {
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim().slice(0, 128);
  return cleaned || fallback;
}

/** A Rex tab label typed by the user → a valid tmux window name. */
/** A worker display name from a Rex session label (control characters
 * dropped, at most 100 characters); '' when nothing is left. */
export function workerDisplayName(label: string): string {
  return label.replace(CONTROL_CHARS_RE, '').trim().slice(0, 100).trim();
}

export function sanitizeWindowName(label: string): string {
  return label
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function placeholderLabel(status: ContainerInfo['status']): string {
  switch (status) {
    case 'running':
    case 'creating':
      return 'starting';
    case 'removing':
      return 'removing';
    case 'error':
      return 'error';
    default:
      return 'stopped';
  }
}

function idempotencyKey(): string {
  return `agentor-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function prune(map: Map<string, number>, now: number): void {
  for (const [key, expiry] of map) if (expiry <= now) map.delete(key);
}

/**
 * The tmux windows (session `main`) of a worker container for the Rex gateway,
 * or `null` when the answer is unknown: the exec failed or timed out, or tmux
 * failed for another reason than "no server / no session `main`" (which means
 * the worker really has no windows right now, e.g. while it boots).
 * `ContainerManager.listTmuxWindows` reads every failure as an empty list —
 * fine for a poll, but here an empty list closes tabs and kills windows, so
 * "unknown" must stay distinguishable.
 */
export async function listWorkerWindows(dockerService: DockerService, dockerContainerId: string): Promise<TmuxWindow[] | null> {
  let res;
  try {
    res = await dockerService.execCapture(
      dockerContainerId,
      ['tmux', 'list-windows', '-t', 'main:', '-F', TMUX_WINDOW_FORMAT],
      { timeoutMs: 15_000 },
    );
  } catch {
    return null;
  }
  if (res.timedOut) return null;
  if (res.exitCode !== 0) return TMUX_NOT_READY_RE.test(res.stderr.toString('utf8')) ? [] : null;
  // Tab-separated with the name last: everything after the third tab is the
  // name (it may contain any character tmux allows).
  return res.stdout
    .toString('utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter(Boolean)
    .flatMap((line): TmuxWindow[] => {
      const [index, id, active, ...name] = line.split('\t');
      const parsed = Number(index);
      if (!Number.isInteger(parsed) || !id?.startsWith('@')) return [];
      return [{ id, index: parsed, name: name.join('\t'), active: active === '1' }];
    });
}

/**
 * Why a user may not use the Rex gateway right now, or null. `deleted`: the
 * user is gone from the auth database (the orphan sweeper forgets the Rex
 * record only every few minutes). `banned`: better-auth's admin ban — an
 * expired ban no longer counts, as for sign-ins. Read straight from the auth
 * database because bans are applied through better-auth's own endpoints,
 * which do not notify Agentor.
 */
export function rexAccessBlocked(userId: string): 'deleted' | 'banned' | null {
  let row: { banned?: unknown; banExpires?: unknown } | undefined;
  try {
    row = getAuthDb().prepare('SELECT banned, banExpires FROM user WHERE id = ?').get(userId) as typeof row;
  } catch (err) {
    // An unreadable auth database must not make the sync delete every
    // gateway account; the dashboard and the attach routes fail anyway.
    useLogger().warn(`[rex-gateway] cannot read user ${userId} from the auth database: ${errorMessage(err)}`);
    return null;
  }
  if (!row) return 'deleted';
  if (!row.banned) return null;
  const expires = row.banExpires;
  if (expires !== null && expires !== undefined && expires !== '') {
    // better-auth stores dates as ISO strings in SQLite; accept epoch ms too.
    const at = typeof expires === 'number' ? expires : Date.parse(String(expires));
    if (Number.isFinite(at) && at <= Date.now()) return null;
  }
  return 'banned';
}

// --- snapshot model -----------------------------------------------------------

interface SnapBlock {
  blockId: string;
  label: string;
  windowId: string | null;
  placed: boolean;
}

interface SnapWindow {
  windowId: string;
  label: string;
  blockIds: string[];
}

interface SnapSession {
  sessionId: string;
  label: string;
  /** False when the session's view could not be read — leave it alone. */
  ok: boolean;
  windows: SnapWindow[];
  /** Every block of the session, placed and detached. */
  blocks: SnapBlock[];
}

interface Snapshot {
  instanceId: string;
  /** The server's `tailscale` status object (`rex server status --json`). */
  tailscale: JsonObject | null;
  sessions: SnapSession[];
}

interface BlockRef {
  sessionId: string;
  windowId: string | null;
  workerId: string;
  /** `@N` or `stopped`. */
  suffix: string;
}

interface RexOp {
  m: string;
  s?: string;
  a: Record<string, unknown>;
}

interface RexOpResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: number;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

/** Every `{block_id, label}` object nested anywhere in `node` (a window's
 * layers, tiled or floating). */
function collectBlocks(node: unknown, out: { blockId: string; label: string }[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectBlocks(item, out);
    return;
  }
  const obj = asObject(node);
  if (!obj) return;
  if (typeof obj.block_id === 'string' && typeof obj.label === 'string') {
    out.push({ blockId: obj.block_id, label: obj.label });
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') collectBlocks(value, out);
  }
}

function parseSnapshot(stdout: string): Snapshot {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const status = asObject(JSON.parse(lines[0] ?? 'null'));
  const instanceId = typeof status?.instance_id === 'string' ? status.instance_id : '';
  if (!instanceId) throw new Error('unexpected `rex server status` output');
  const tailscale = asObject(status?.tailscale);
  const list = asObject(JSON.parse(lines[1] ?? 'null'));
  const listed = Array.isArray(list?.sessions) ? (list!.sessions as unknown[]) : [];
  const details = new Map<string, JsonObject>();
  for (const line of lines.slice(2)) {
    try {
      const obj = asObject(JSON.parse(line));
      if (obj && typeof obj.session_id === 'string') details.set(obj.session_id, obj);
    } catch {
      // A torn line only costs that session one round.
    }
  }

  const sessions: SnapSession[] = [];
  for (const entry of listed) {
    const s = asObject(entry);
    if (!s || typeof s.session_id !== 'string') continue;
    const detail = details.get(s.session_id);
    const view = asObject(detail?.view);
    const session: SnapSession = {
      sessionId: s.session_id,
      label: typeof s.label === 'string' ? s.label : '',
      ok: !!view,
      windows: [],
      blocks: [],
    };
    const seen = new Set<string>();
    for (const w of Array.isArray(view?.windows) ? (view!.windows as unknown[]) : []) {
      const win = asObject(w);
      if (!win || typeof win.window_id !== 'string') continue;
      const found: { blockId: string; label: string }[] = [];
      collectBlocks(win.layers, found);
      const blockIds: string[] = [];
      for (const b of found) {
        if (seen.has(b.blockId)) continue;
        seen.add(b.blockId);
        blockIds.push(b.blockId);
        session.blocks.push({ blockId: b.blockId, label: b.label, windowId: win.window_id, placed: true });
      }
      session.windows.push({ windowId: win.window_id, label: typeof win.label === 'string' ? win.label : '', blockIds });
    }
    // Detached blocks (e.g. held for undo after a close in the app) still
    // count as existing, so no duplicate tab is opened for their window.
    const listedBlocks = asObject(detail?.blocks);
    for (const b of Array.isArray(listedBlocks?.blocks) ? (listedBlocks!.blocks as unknown[]) : []) {
      const block = asObject(b);
      if (!block || typeof block.block_id !== 'string' || seen.has(block.block_id)) continue;
      seen.add(block.block_id);
      session.blocks.push({
        blockId: block.block_id,
        label: typeof block.label === 'string' ? block.label : '',
        windowId: typeof block.window_id === 'string' ? block.window_id : null,
        placed: block.placement === 'placed',
      });
    }
    sessions.push(session);
  }
  return { instanceId, tailscale, sessions };
}

/** The parts of a Rex server's `tailscale` status the account page shows.
 * Rex reports `state` (`disabled`, `starting`, `needs_login`, `running`, …)
 * and `auth_url` while the device needs a sign-in; the device's address and
 * owner are looked up by shape, so a renamed field does not lose them. */
export function parseTailscaleStatus(raw: JsonObject | null): Pick<RexTailscaleAccess, 'state' | 'authUrl' | 'url' | 'owner'> {
  if (!raw) return { state: 'unknown' };
  const state = typeof raw.state === 'string' && raw.state ? raw.state : 'unknown';
  const authUrl = typeof raw.auth_url === 'string' && /^https:\/\//.test(raw.auth_url) ? raw.auth_url : undefined;
  let url: string | undefined;
  let owner: string | undefined;
  const visit = (node: unknown, key: string, depth: number): void => {
    if (depth > 4) return;
    if (typeof node === 'string') {
      if (!owner && /login|owner|user/i.test(key) && /^[^\s@]+@[^\s@]+$/.test(node)) owner = node;
      // The control server and the sign-in link are no address of the device.
      if (url || node === authUrl || /control|auth/i.test(key)) return;
      if (/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(node) && !/login\.tailscale\.com/.test(node)) url = node.replace(/\/$/, '');
      else if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.ts\.net\.?$/.test(node)) url = `https://${node.replace(/\.$/, '')}`;
      return;
    }
    const obj = asObject(node);
    if (!obj) return;
    // The HTTPS address first: it is what clients connect to.
    const keys = Object.keys(obj).sort((a, b) => Number(b === 'https') - Number(a === 'https'));
    for (const k of keys) visit(obj[k], k, depth + 1);
  };
  visit(raw, '', 0);
  return { state, ...(authUrl ? { authUrl } : {}), ...(url ? { url } : {}), ...(owner ? { owner } : {}) };
}

// --- manager ------------------------------------------------------------------

class ForeignGatewayError extends Error {
  constructor() {
    super(`another Agentor installation on this Docker host runs the Rex gateway (container ${GATEWAY_CONTAINER}) - only one gateway can exist per Docker host. If it is a leftover (e.g. after moving the data directory), remove it with: docker rm -f ${GATEWAY_CONTAINER}`);
    this.name = 'ForeignGatewayError';
  }
}

export class RexGatewayManager {
  private docker = new Docker({ socketPath: '/var/run/docker.sock' });
  private status: RexGatewayStatus = 'off';
  private statusMessage = '';
  private gateway: { containerId: string; ip: string } | null = null;
  private gatewayQueue: Promise<void> = Promise.resolve();
  private gatewayTimer: ReturnType<typeof setInterval> | null = null;
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private gatewayRetryAt = 0;
  private prunedFor = '';
  private lastGatewayError = '';
  private lastIpRefresh = 0;
  /** The gateway address lookup in flight: concurrent callers share it. */
  private ipRefresh: Promise<void> | null = null;
  private users = new Map<string, UserSync>();
  private started = false;
  private stopped = false;
  /** Settles once the first gateway sync after `start()` has finished. */
  private firstSync: Promise<void> | null = null;
  /** Enabled users whose gateway account was removed because they may not use
   * Rex right now (banned, or deleted but not swept yet). When that changes,
   * the user's sync starts again and provisions a fresh account. */
  private suspended = new Set<string>();
  /** `<gateway container id>|<orchestrator address>` last applied to the
   * gateway's egress rules (see `pushEgress`). */
  private egressPushed = '';
  private lastEgressError = '';
  /** Whether this orchestrator's container is attached to agentor-rex-net
   * (null until known). */
  private onRexNet: boolean | null = null;
  private unsubscribe: (() => void) | null = null;
  /** One-time Tailscale auth keys waiting for the user's next provisioning
   * (memory only — never stored, never logged). */
  private tailscaleAuthKeys = new Map<string, string>();

  constructor(
    readonly config: Config,
    readonly store: RexStore,
    readonly dockerService: DockerService,
    readonly containers: ContainerManager,
    readonly storage: StorageManager,
  ) {}

  /** Start managing the gateway (non-blocking). Called once the Rex store and
   * the worker list are loaded; until then the gateway's calls are answered
   * with "try again" (see `authenticate`). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = onWorkerEvent((e) => this.users.get(e.userId)?.schedule(200));
    this.firstSync = this.syncGateway().catch((err) => useLogger().error(`[rex-gateway] sync failed: ${errorMessage(err)}`));
    this.gatewayTimer = setInterval(() => this.kickGateway(), GATEWAY_TICK_MS);
  }

  /** Stop timers and event streams (orchestrator shutdown). The gateway
   * container keeps running; the next orchestrator start adopts it. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.gatewayTimer) clearInterval(this.gatewayTimer);
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.unsubscribe?.();
    for (const sync of this.users.values()) sync.stop();
    this.users.clear();
  }

  getStatus(): { status: RexGatewayStatus; message: string } {
    if (this.config.rexGatewayMode === 'off') {
      return { status: 'off', message: 'The Rex gateway is turned off on this server (REX_GATEWAY=off).' };
    }
    return { status: this.status, message: this.statusMessage };
  }

  enabledUserCount(): number {
    return this.store.listEnabled().length;
  }

  /** `GET /api/account/rex` for `userId`. */
  async accountStatus(userId: string): Promise<RexAccountStatus> {
    const available = this.config.rexGatewayMode !== 'off';
    const sshAvailable = available && this.config.rexGatewaySsh;
    const tailscaleAvailable = available && this.config.rexGatewayTailscale !== 'off';
    const record = this.store.get(userId);
    const sshEnabled = sshAvailable && !!record?.ssh;
    const tailscaleEnabled = tailscaleAvailable && !!record?.tailscale;
    const enabled = sshEnabled || tailscaleEnabled;
    const keys = await this.storage.readSshAuthorizedKeys(userId).catch(() => '');
    const hasSshKey = keys.trim() !== '';
    const host = this.config.rexGatewayHost;
    const hostPart = host.includes(':') ? `[${host}]` : host;
    const port = this.config.rexGatewayPort;
    // The account carries the user's Agentor username (renamed when it changes).
    const username = getUserById(userId)?.username || record?.username || '';
    const sync = this.users.get(userId);

    let gatewayStatus: RexGatewayStatus = available ? this.status : 'off';
    const messages: string[] = [];
    if (!available) {
      messages.push(this.getStatus().message);
    } else if (enabled) {
      if (this.status === 'error') messages.push(this.statusMessage || 'The Rex gateway failed to start.');
      else if (sync?.lastError) {
        gatewayStatus = 'error';
        messages.push(`Syncing your workers to Rex failed: ${sync.lastError}`);
      } else if (!sync?.ready) {
        // The container may already run while the user's account is still being set up.
        gatewayStatus = 'starting';
      }
      if (sshEnabled && !hasSshKey) messages.push('Save an SSH public key in Account → SSH: the gateway only accepts key logins.');
    }
    const message = messages.join(' ');
    const sshUrl = sshEnabled && username ? `ssh://${username}@${hostPart}:${port}` : '';
    const tailscaleState = tailscaleEnabled ? sync?.tailscaleStatus() ?? { state: 'unknown' } : { state: 'disabled' };
    const tailscaleError = tailscaleEnabled ? sync?.tailscaleError : '';
    return {
      available,
      enabled,
      username,
      ssh: { available: sshAvailable, enabled: sshEnabled, host, port, url: sshUrl, hasKey: hasSshKey },
      tailscale: {
        available: tailscaleAvailable,
        enabled: tailscaleEnabled,
        hostname: record?.tailscaleHostname || defaultTailscaleHostname(username || 'user'),
        ...tailscaleState,
        ...(tailscaleError ? { error: tailscaleError } : {}),
      },
      gatewayStatus,
      terminalMode: record?.terminalMode ?? 'native',
      createWorkers: record?.createWorkers ?? true,
      workerEnvironmentId: record?.workerEnvironmentId ?? null,
      ...(message ? { message } : {}),
      host,
      port,
      sshUrl,
      hasSshKey,
    };
  }

  /** Change a user's Rex settings (`PUT /api/account/rex`). Turning the first
   * kind of access on creates the gateway account (and waits, bounded, for the
   * gateway and the user's first sync, so the returned status is usually
   * final); turning the last one off removes it. `tailscaleAuthKey` enrolls
   * the user's device once; it is kept in memory until the account is
   * provisioned and never stored. Throws `{ statusCode, message }`-style
   * errors for settings the server does not offer. */
  async updateSettings(userId: string, patch: RexSettingsPatch, opts: { tailscaleAuthKey?: string } = {}): Promise<void> {
    const unavailable = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
    if (this.config.rexGatewayMode === 'off' && (patch.ssh || patch.tailscale)) {
      throw unavailable('The Rex gateway is turned off on this server (REX_GATEWAY=off)');
    }
    if (patch.ssh && !this.config.rexGatewaySsh) throw unavailable('SSH access to the Rex gateway is turned off on this server (REX_GATEWAY_SSH=off)');
    if (patch.tailscale && this.config.rexGatewayTailscale === 'off') {
      throw unavailable('Tailscale access to Rex is turned off on this server (REX_GATEWAY_TAILSCALE=off)');
    }
    const user = getUserById(userId);
    if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
    const before = this.store.get(userId);
    const wasActive = rexRecordActive(before);
    const record = await this.store.update(userId, patch, user.username);
    const active = rexRecordActive(record);
    if (opts.tailscaleAuthKey && record.tailscale) this.tailscaleAuthKeys.set(userId, opts.tailscaleAuthKey);
    if (!active) {
      this.tailscaleAuthKeys.delete(userId);
      if (wasActive && before) {
        await this.dropUser(userId, before.username);
        useLogger().info(`[rex] turned off for user ${userId} (account ${before.username} removed)`);
        this.kickGateway();
      }
      return;
    }
    if (!wasActive) useLogger().info(`[rex] turned on for user ${userId} (account ${record.username}: ssh ${record.ssh ? 'on' : 'off'}, tailscale ${record.tailscale ? 'on' : 'off'})`);
    await this.withTimeout(this.syncGateway(), SET_ENABLED_WAIT_MS);
    const sync = this.users.get(userId);
    if (sync) await this.withTimeout(sync.reconcileNow(), SET_ENABLED_WAIT_MS);
  }

  /** Sign the user's Rex server out of Tailscale (forget the device), then —
   * with Tailscale access still on — start the sign-in again (a new link). */
  async tailscaleLogout(userId: string): Promise<void> {
    const record = this.store.get(userId);
    const sync = this.users.get(userId);
    if (!record?.tailscale || !sync) throw Object.assign(new Error('Tailscale access is not on'), { statusCode: 409 });
    await sync.tailscaleLogout(record);
  }

  /** Something about the user changed (e.g. their username): sync soon. */
  userChanged(userId: string): void {
    this.users.get(userId)?.schedule(0);
  }

  /** Hand the pending one-time Tailscale auth key over (provisioning takes it). */
  takeTailscaleAuthKey(userId: string): string | undefined {
    const key = this.tailscaleAuthKeys.get(userId);
    this.tailscaleAuthKeys.delete(userId);
    return key;
  }

  /** Give a key back that could not be applied (the provisioning failed). */
  restoreTailscaleAuthKey(userId: string, key: string): void {
    if (!this.tailscaleAuthKeys.has(userId)) this.tailscaleAuthKeys.set(userId, key);
  }

  /** `POST /api/rex-gateway/sessions`: the tab `blockId` opened in the Rex
   * session `sessionId`, which has no worker yet (the user created it in Rex).
   * Creates a worker for the session — once per session; another tab of the
   * same session gets a new tmux window of that worker — and returns the
   * window the tab attaches to. Throws `statusCode` errors (409 when the user
   * turned this off or the gateway sync is not running). */
  async workerForSession(userId: string, sessionId: string, blockId: string, label: string):
    Promise<{ workerId: string; window: TmuxWindow; created: boolean }> {
    const record = this.store.get(userId);
    if (!record?.createWorkers) {
      throw Object.assign(new Error('Creating workers from Rex sessions is turned off (Account settings > Rex) - this tab is a plain gateway shell'), { statusCode: 409 });
    }
    const sync = this.users.get(userId);
    if (!sync) throw Object.assign(new Error('The Rex sync of this user is not running yet - try again shortly'), { statusCode: 409 });
    return sync.adoptSession(sessionId, blockId, label);
  }

  /** A deleted user (orphan sweeper): forget the record, remove the account. */
  async forgetUser(userId: string): Promise<void> {
    this.suspended.delete(userId);
    this.tailscaleAuthKeys.delete(userId);
    const record = await this.store.remove(userId);
    if (!record) return;
    await this.dropUser(userId, record.username);
    this.kickGateway();
  }

  /** Remember that the gateway opened tmux window `windowId` of `workerId` for
   * the Rex block `blockId` (a tab the user opened), so the reconcile does not
   * add a second tab for it. */
  recordClaim(userId: string, workerId: string, windowId: string, blockId: string): void {
    this.users.get(userId)?.claim(workerId, windowId, blockId);
  }

  /** Mark a window request of the gateway in flight (see `UserSync.pending`). */
  beginWindowRequest(userId: string, workerId: string): () => void {
    return this.users.get(userId)?.beginRequest(workerId) ?? (() => {});
  }

  /** Authenticate a call from the gateway (attach WebSocket, window request):
   * it must come from the gateway container's address on `agentor-rex-net`
   * and carry the token of a user with Rex enabled who is not banned.
   * 503 = not ready yet (orchestrator starting): the caller should retry. */
  async authenticate(token: string | null | undefined, remoteAddress: string | null | undefined):
    Promise<{ userId: string; record: RexRecord } | { status: 401 | 403 | 503; message: string }> {
    // Nitro serves requests while the services plugin is still starting. Until
    // `start()` the Rex store is empty (every token would read as revoked) and
    // the owner check could not recognise this installation's gateway — both
    // answers the attach client treats as final. Tell it to come back instead.
    if (!this.started) return { status: 503, message: 'Agentor is starting - try again shortly' };
    if (this.firstSync) await this.withTimeout(this.firstSync, FIRST_SYNC_WAIT_MS);
    const ip = normalizeIp(remoteAddress);
    if (!ip || ip !== this.gateway?.ip) {
      // Right after an orchestrator start (or a gateway recreate) the address
      // may not be known yet — look it up before refusing.
      await this.refreshGatewayIp();
      if (!ip || ip !== this.gateway?.ip) {
        return { status: 403, message: 'Only the Rex gateway may call this endpoint' };
      }
    }
    const userId = token ? this.store.findUserByToken(token) : undefined;
    const record = userId ? this.store.get(userId) : undefined;
    if (!userId || !rexRecordActive(record)) return { status: 401, message: 'Invalid or revoked Rex gateway token' };
    const blocked = rexAccessBlocked(userId);
    if (blocked === 'deleted') return { status: 401, message: 'The user of this Rex gateway token no longer exists' };
    if (blocked === 'banned') return { status: 403, message: 'Rex access is suspended: this user is banned' };
    return { userId, record };
  }

  /** The tmux windows of a running worker, or null when unknown (see
   * `listWorkerWindows`). A worker without a container has none. */
  async listWindows(worker: ContainerInfo): Promise<TmuxWindow[] | null> {
    if (!worker.containerId) return [];
    return listWorkerWindows(this.dockerService, worker.containerId);
  }

  // --- gateway container -----------------------------------------------------

  /** Bring the gateway container in line with the enabled users; serialized. */
  syncGateway(): Promise<void> {
    const run = this.gatewayQueue.then(() => this.syncGatewayNow());
    this.gatewayQueue = run.catch(() => {});
    return run;
  }

  private kickGateway(): void {
    if (this.stopped) return;
    this.syncGateway().catch((err) => useLogger().error(`[rex-gateway] sync failed: ${errorMessage(err)}`));
  }

  /** The enabled users who may use the gateway now, and the ones who may not
   * (banned, or deleted but not swept yet — see `rexAccessBlocked`). */
  private partitionUsers(): { active: { userId: string; record: RexRecord }[]; blocked: { userId: string; record: RexRecord; why: string }[] } {
    const active: { userId: string; record: RexRecord }[] = [];
    const blocked: { userId: string; record: RexRecord; why: string }[] = [];
    for (const entry of this.store.listEnabled()) {
      const why = rexAccessBlocked(entry.userId);
      if (why) blocked.push({ ...entry, why });
      else active.push(entry);
    }
    // A user who is no longer blocked (unbanned) or no longer enabled leaves
    // the suspended set: an unbanned user's sync starts again below.
    for (const userId of [...this.suspended]) {
      if (blocked.some((b) => b.userId === userId)) continue;
      this.suspended.delete(userId);
      if (active.some((a) => a.userId === userId)) useLogger().info(`[rex] restored gateway access of user ${userId}`);
    }
    return { active, blocked };
  }

  /** Remove the gateway account of every newly blocked user (once). */
  private async suspendBlocked(blocked: { userId: string; record: RexRecord; why: string }[]): Promise<void> {
    for (const b of blocked) {
      if (this.suspended.has(b.userId)) continue;
      this.suspended.add(b.userId);
      await this.dropUser(b.userId, b.record.username);
      useLogger().info(`[rex] suspended gateway access of user ${b.userId} (${b.why}) - account ${b.record.username} removed`);
    }
  }

  private async syncGatewayNow(): Promise<void> {
    if (this.stopped) return;
    const { active, blocked } = this.partitionUsers();
    const wanted = this.config.rexGatewayMode === 'auto' && active.length > 0;
    let existing: Docker.ContainerInfo | null;
    try {
      existing = await this.findGateway();
    } catch (err) {
      if (!(err instanceof ForeignGatewayError)) throw err;
      for (const sync of this.users.values()) sync.stop();
      this.users.clear();
      this.gateway = null;
      if (wanted) {
        this.setStatus('error', err.message);
        if (err.message !== this.lastGatewayError) useLogger().error(`[rex-gateway] ${err.message}`);
        this.lastGatewayError = err.message;
      } else {
        this.setStatus('off', '');
      }
      return;
    }

    if (!wanted) {
      for (const sync of this.users.values()) sync.stop();
      this.users.clear();
      if (existing) {
        if (existing.State === 'running') {
          // The volume keeps the account registry: remove the accounts of
          // users who may not use Rex first, or a later gateway would bring
          // them back (with their ssh keys) until its first prune.
          this.gateway = { containerId: existing.Id, ip: this.gateway?.ip ?? '' };
          await this.pruneAccounts(new Set(active.map((e) => e.record.username))).catch((err) =>
            useLogger().warn(`[rex-gateway] could not prune gateway accounts: ${errorMessage(err)}`));
        }
        for (const b of blocked) this.suspended.add(b.userId);
        await this.removeGateway(existing.Id, this.config.rexGatewayMode === 'off'
          ? 'REX_GATEWAY=off'
          : blocked.length > 0 ? 'no user may use Rex right now' : 'no user has Rex enabled');
      }
      this.gateway = null;
      this.setStatus('off', '');
      // Leave agentor-rex-net: the orchestrator stays on it only while there
      // is a gateway (an extra network also complicates its self-update).
      await this.disconnectSelf().catch((err) =>
        useLogger().warn(`[rex-gateway] could not leave ${REX_NETWORK}: ${errorMessage(err)}`));
      return;
    }
    if (Date.now() < this.gatewayRetryAt) return;

    try {
      await this.ensureNetwork();
      const selfIp = await this.connectSelf();
      const image = this.config.workerImagePrefix + this.config.workerImage;
      await this.dockerService.ensureImage(image);
      const imageId = (await this.docker.getImage(image).inspect()).Id;
      const configHash = sha256(JSON.stringify({
        v: CONTAINER_SPEC_VERSION,
        image,
        port: this.config.rexGatewaySsh ? this.config.rexGatewayPort : 0,
        egress: this.config.rexGatewayEgress,
      }));

      let info = existing ? await this.docker.getContainer(existing.Id).inspect() : null;
      if (info && (info.Config?.Labels?.[CONFIG_LABEL] !== configHash || info.Image !== imageId)) {
        const why = info.Image !== imageId ? 'the worker image changed' : 'its ssh port / egress settings changed';
        await this.removeGateway(info.Id, `${why} - recreating`);
        info = null;
      }
      if (info && !info.State?.Running) {
        try {
          await this.docker.getContainer(info.Id).start();
          info = await this.docker.getContainer(info.Id).inspect();
          useLogCollector().attach(GATEWAY_CONTAINER, info.Id, 'rex', undefined, { sinceNow: true }).catch(() => {});
        } catch (err) {
          await this.removeGateway(info.Id, `it would not start (${errorMessage(err)}) - recreating`);
          info = null;
        }
      }
      if (!info) info = await this.createGateway(image, configHash);

      const ip = info.NetworkSettings?.Networks?.[REX_NETWORK]?.IPAddress ?? '';
      const changed = this.gateway?.containerId !== info.Id;
      this.gateway = { containerId: info.Id, ip };
      // (Logs: a container found running was attached by the log collector's
      // own startup scan; new and restarted ones are attached where they start.)
      if (changed) for (const sync of this.users.values()) sync.gatewayChanged();

      const health = info.State?.Health?.Status;
      if (!info.State?.Running) this.setStatus('error', 'The gateway container is not running');
      else if (health === 'unhealthy') this.setStatus('error', 'The gateway container is unhealthy (sshd not listening)');
      else if (health === 'starting') this.setStatus('starting', '');
      else this.setStatus('running', '');
      if (this.status === 'starting') this.scheduleRecheck();
      this.gatewayRetryAt = 0;
      this.lastGatewayError = '';

      if (info.State?.Running) {
        await this.pushEgress(info.Id, selfIp).catch((err) => {
          // Retried on every tick; logged once per distinct problem.
          const message = errorMessage(err);
          if (message !== this.lastEgressError) useLogger().warn(`[rex-gateway] could not update the gateway's egress rules: ${message}`);
          this.lastEgressError = message;
        });
        // Fresh lists: Rex may have been turned on or off (or a user banned)
        // while this sync awaited Docker.
        const current = this.partitionUsers();
        if (this.prunedFor !== info.Id) {
          // Set first: a disable that cannot remove its account meanwhile
          // resets it, so the next sync prunes again.
          this.prunedFor = info.Id;
          try {
            await this.pruneAccounts(new Set(current.active.map((e) => e.record.username)));
          } catch (err) {
            this.prunedFor = '';
            throw err;
          }
        }
        this.syncUserSet(current.active.map((e) => e.userId));
        await this.suspendBlocked(current.blocked);
      }
    } catch (err) {
      const message = errorMessage(err);
      this.setStatus('error', `The Rex gateway could not be started: ${message}`);
      this.gatewayRetryAt = Date.now() + GATEWAY_ERROR_BACKOFF_MS;
      if (message !== this.lastGatewayError) {
        useLogger().error(`[rex-gateway] ${message} (retrying every ${GATEWAY_ERROR_BACKOFF_MS / 1000}s)`);
        this.lastGatewayError = message;
      }
    }
  }

  private setStatus(status: RexGatewayStatus, message: string): void {
    const becameRunning = status === 'running' && this.status !== 'running';
    this.status = status;
    this.statusMessage = message;
    if (becameRunning) for (const sync of this.users.values()) sync.schedule(0);
  }

  private scheduleRecheck(): void {
    if (this.recheckTimer || this.stopped) return;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null;
      this.kickGateway();
    }, GATEWAY_STARTING_RECHECK_MS);
  }

  private syncUserSet(userIds: string[]): void {
    const wanted = new Set(userIds);
    for (const userId of userIds) {
      if (this.users.has(userId)) continue;
      const sync = new UserSync(this, userId);
      this.users.set(userId, sync);
      sync.start();
    }
    for (const [userId, sync] of this.users) {
      if (wanted.has(userId)) continue;
      sync.stop();
      this.users.delete(userId);
    }
  }

  /** Stop a user's sync (waiting for its current step) and remove the gateway
   * account, so no in-flight reconcile can re-create it afterwards. */
  private async dropUser(userId: string, username: string): Promise<void> {
    const sync = this.users.get(userId);
    this.users.delete(userId);
    if (sync) await this.withTimeout(sync.shutdown(), 15_000);
    // An account left behind would still accept ssh logins with the user's
    // key. When it cannot be removed now (gateway not known yet, e.g. right
    // after an orchestrator start, or the exec failed), the next gateway sync
    // prunes every account no enabled user owns.
    if (!this.gateway) {
      this.prunedFor = '';
      return;
    }
    await this.removeAccount(username).catch((err) => {
      this.prunedFor = '';
      useLogger().warn(`[rex-gateway] could not remove gateway account ${username}: ${errorMessage(err)}`);
    });
  }

  /** This installation's owner id (see OWNER_LABEL). */
  private ownerId(): string {
    return sha256(this.storage.dataHostPath || this.config.dataDir).slice(0, 16);
  }

  /** The gateway container if it belongs to this installation. A container
   * without an owner label predates the label and is adopted. A foreign one
   * makes this installation report an error instead of touching it. */
  private async findGateway(): Promise<Docker.ContainerInfo | null> {
    const list = await this.docker.listContainers({
      all: true,
      filters: { label: [`${MANAGED_LABEL}=${MANAGED_VALUE}`] },
    });
    const owner = this.ownerId();
    const mine = list.find((c) => !c.Labels?.[OWNER_LABEL] || c.Labels[OWNER_LABEL] === owner);
    if (mine) return mine;
    if (list.length > 0) throw new ForeignGatewayError();
    return null;
  }

  /** Look the gateway's address up again. Callers arriving while a lookup is
   * in flight wait for that one (a burst of attaches after a gateway restart
   * must not be refused because the first caller's lookup is still running);
   * a new lookup starts at most once per second. */
  private refreshGatewayIp(): Promise<void> {
    if (this.ipRefresh) return this.ipRefresh;
    if (Date.now() - this.lastIpRefresh < 1000) return Promise.resolve();
    this.lastIpRefresh = Date.now();
    this.ipRefresh = (async () => {
      try {
        const found = await this.findGateway().catch(() => null);
        if (!found) return;
        const info = await this.docker.getContainer(found.Id).inspect();
        const ip = info.NetworkSettings?.Networks?.[REX_NETWORK]?.IPAddress ?? '';
        if (ip) this.gateway = { containerId: info.Id, ip };
      } catch {
        // keep the cached value
      }
    })().finally(() => {
      this.ipRefresh = null;
    });
    return this.ipRefresh;
  }

  private async ensureNetwork(): Promise<void> {
    const networks = await this.docker.listNetworks({ filters: { name: [REX_NETWORK] } });
    if (networks.some((n) => n.Name === REX_NETWORK)) return;
    await this.docker.createNetwork({
      Name: REX_NETWORK,
      Driver: 'bridge',
      Labels: { [MANAGED_LABEL]: MANAGED_VALUE },
    });
    useLogger().info(`[rex-gateway] created network ${REX_NETWORK}`);
  }

  /** Connect the orchestrator's own container to the gateway network (as
   * `agentor-orchestrator`, the host name gateway accounts call) and return
   * its address there. The gateway itself never joins `agentor-net`: its
   * accounts are shells and must not reach other workers' unauthenticated
   * services. */
  private async connectSelf(): Promise<string> {
    let info: Docker.ContainerInspectInfo;
    try {
      info = await this.docker.getContainer(hostname()).inspect();
    } catch {
      throw new Error('the orchestrator must run in a Docker container (it joins the gateway network to receive its calls)');
    }
    let ip = info.NetworkSettings?.Networks?.[REX_NETWORK]?.IPAddress;
    if (!info.NetworkSettings?.Networks?.[REX_NETWORK]) {
      await this.docker.getNetwork(REX_NETWORK).connect({
        Container: info.Id,
        EndpointConfig: { Aliases: [ORCHESTRATOR_INTERNAL_HOST] },
      });
      useLogger().info(`[rex-gateway] connected the orchestrator to ${REX_NETWORK}`);
      ip = (await this.docker.getContainer(info.Id).inspect()).NetworkSettings?.Networks?.[REX_NETWORK]?.IPAddress;
    }
    this.onRexNet = true;
    return ip ?? '';
  }

  /** Leave agentor-rex-net again (no gateway wanted). */
  private async disconnectSelf(): Promise<void> {
    if (this.onRexNet === false) return;
    let info: Docker.ContainerInspectInfo;
    try {
      info = await this.docker.getContainer(hostname()).inspect();
    } catch {
      this.onRexNet = false; // not in a container: never connected
      return;
    }
    if (info.NetworkSettings?.Networks?.[REX_NETWORK]) {
      await this.docker.getNetwork(REX_NETWORK).disconnect({ Container: info.Id });
      useLogger().info(`[rex-gateway] disconnected the orchestrator from ${REX_NETWORK}`);
    }
    this.onRexNet = false;
  }

  /** Limit the gateway accounts' egress to this orchestrator's address on
   * agentor-rex-net (its HTTP port) plus Docker's DNS: nothing else on the
   * network, not the Docker host behind the bridge gateway, no loopback
   * service of another account. The address changes when the orchestrator
   * container is recreated, so it is pushed after every change (the gateway
   * keeps the last one across its own restarts). */
  private async pushEgress(gatewayId: string, selfIp: string): Promise<void> {
    if (this.config.rexGatewayEgress !== 'local' || !selfIp) return;
    const key = `${gatewayId}|${selfIp}`;
    if (this.egressPushed === key) return;
    const port = new URL(WORKER_ORCHESTRATOR_URL).port || '80';
    const res = await this.gatewayExec([EGRESS, selfIp, port], { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      throw new Error(res.stdout.toString('utf8').trim() || res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`);
    }
    this.egressPushed = key;
    this.lastEgressError = '';
  }

  private async createGateway(image: string, configHash: string): Promise<Docker.ContainerInspectInfo> {
    const port = this.config.rexGatewayPort;
    const egress = this.config.rexGatewayEgress;
    const container = await this.docker.createContainer({
      Image: image,
      name: GATEWAY_CONTAINER,
      User: 'root',
      Entrypoint: [`${GW_DIR}/entrypoint.sh`],
      Cmd: [],
      Env: [`AGENTOR_REX_EGRESS=${egress}`, `AGENTOR_REX_ORCHESTRATOR_PORT=${new URL(WORKER_ORCHESTRATOR_URL).port || '80'}`],
      Labels: { [MANAGED_LABEL]: MANAGED_VALUE, [CONFIG_LABEL]: configHash, [OWNER_LABEL]: this.ownerId() },
      ExposedPorts: { '22/tcp': {} },
      // The worker image's own healthcheck watches the worker tmux session,
      // which the gateway does not run.
      Healthcheck: {
        Test: ['CMD', `${GW_DIR}/healthcheck`],
        Interval: 15_000_000_000,
        Timeout: 5_000_000_000,
        Retries: 3,
        StartPeriod: 60_000_000_000,
        StartInterval: 1_000_000_000,
      } as Docker.HealthConfig,
      HostConfig: {
        NetworkMode: REX_NETWORK,
        // No published port without SSH access (Tailscale only).
        ...(this.config.rexGatewaySsh ? { PortBindings: { '22/tcp': [{ HostIp: '0.0.0.0', HostPort: String(port) }] } } : {}),
        RestartPolicy: { Name: 'unless-stopped' },
        Init: true,
        Binds: [`${REX_VOLUME}:/var/lib/agentor-rex`],
        SecurityOpt: ['no-new-privileges'],
        // The iptables rules (entrypoint.sh, `egress`) limit gateway accounts
        // to Docker's DNS and the orchestrator's HTTP port (see pushEgress).
        ...(egress === 'local' ? { CapAdd: ['NET_ADMIN'] } : {}),
      },
    });
    try {
      await container.start();
    } catch (err) {
      // Typically the host port is taken. Leave nothing half-created behind.
      await container.remove({ force: true }).catch(() => {});
      throw new Error(`gateway container did not start${this.config.rexGatewaySsh ? ` (host port ${port} in use?)` : ''}: ${errorMessage(err)}`);
    }
    useLogger().info(`[rex-gateway] created ${GATEWAY_CONTAINER} (${this.config.rexGatewaySsh ? `ssh port ${port}` : 'no ssh port'}, egress ${egress}, image ${image})`);
    useLogCollector().attach(GATEWAY_CONTAINER, container.id, 'rex').catch(() => {});
    return container.inspect();
  }

  private async removeGateway(containerId: string, reason: string): Promise<void> {
    try {
      useLogCollector().detach(containerId);
      await this.docker.getContainer(containerId).remove({ force: true });
      useLogger().info(`[rex-gateway] removed ${GATEWAY_CONTAINER}: ${reason}`);
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }
    if (this.gateway?.containerId === containerId) this.gateway = null;
  }

  /** Remove registered gateway accounts that no enabled user owns any more
   * (Rex turned off / user deleted while the gateway was down, or a username
   * that was reassigned). The volume keeps the registry across recreates. */
  private async pruneAccounts(keep: Set<string>): Promise<void> {
    const res = await this.gatewayExec(
      ['sh', '-c', 'jq -r \'.users // {} | keys[]\' /var/lib/agentor-rex/users.json 2>/dev/null || true'],
      { timeoutMs: 15_000 },
    );
    const registered = res.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const username of registered) {
      if (keep.has(username)) continue;
      await this.removeAccount(username).catch((err) =>
        useLogger().warn(`[rex-gateway] could not remove stale account ${username}: ${errorMessage(err)}`),
      );
    }
  }

  async removeAccount(username: string): Promise<void> {
    const res = await this.gatewayExec([REMOVE_USER, username], { timeoutMs: 60_000 });
    if (res.exitCode !== 0) {
      throw new Error(res.stdout.toString('utf8').trim() || res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`);
    }
    useLogger().info(`[rex-gateway] removed gateway account ${username}`);
  }

  gatewayContainerId(): string | null {
    return this.gateway?.containerId ?? null;
  }

  /** Whether user syncs may run: the container is up (sshd may still start). */
  gatewayUsable(): boolean {
    return !!this.gateway && (this.status === 'running' || this.status === 'starting');
  }

  /** Run a command in the gateway as root (non-TTY, output captured). */
  gatewayExec(cmd: string[], opts: { env?: string[]; timeoutMs?: number; maxOutputBytes?: number } = {}) {
    const containerId = this.gateway?.containerId;
    if (!containerId) return Promise.reject(new Error('the Rex gateway is not running'));
    return this.dockerService.execCapture(containerId, cmd, {
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 8 * 1024 * 1024,
    });
  }

  /** Run a long-lived command in the gateway and stream its stdout line by
   * line. `onEnd` fires once when the stream ends for any reason other than
   * `destroy()`. */
  async streamGatewayExec(
    cmd: string[],
    onLine: (line: string) => void,
    onEnd: (stderrTail: string) => void,
  ): Promise<{ destroy: () => void }> {
    const containerId = this.gateway?.containerId;
    if (!containerId) throw new Error('the Rex gateway is not running');
    const exec = await this.docker.getContainer(containerId).exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = (await exec.start({ Detach: false, Tty: false })) as Duplex;
    let buffer = '';
    let stderrTail = '';
    let done = false;
    const stdout = new Writable({
      write(chunk: Buffer, _enc, next) {
        buffer += chunk.toString('utf8');
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            onLine(line);
          } catch {
            // one bad event must not end the stream
          }
        }
        if (buffer.length > 1024 * 1024) buffer = '';
        next();
      },
    });
    const stderr = new Writable({
      write(chunk: Buffer, _enc, next) {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
        next();
      },
    });
    this.docker.modem.demuxStream(stream, stdout, stderr);
    const finish = () => {
      if (done) return;
      done = true;
      onEnd(stderrTail.trim());
    };
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
    return {
      destroy: () => {
        done = true;
        stream.destroy();
      },
    };
  }

  private async withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

// --- per-user sync ------------------------------------------------------------

/** Mirrors one user's workers into the user's Rex server and follows its
 * events. All work runs on one serialized queue. */
class UserSync {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private dueTimer: ReturnType<typeof setTimeout> | null = null;
  private dueAt = Infinity;
  private queued = false;
  private retryAt = 0;
  private errorStreak = 0;
  lastError = '';
  /** True once the account was provisioned and one reconcile succeeded. */
  ready = false;

  private provisioned: { containerId: string; username: string; token: string; keysHash: string; settingsHash: string } | null = null;
  private instanceId = '';
  /** The Rex server's Tailscale status (from the last snapshot or
   * provisioning) and the last problem turning it on / off. */
  private tailscale: JsonObject | null = null;
  tailscaleError = '';
  /** Sessions the user created in Rex that are becoming workers, by session
   * id. `done` once the worker's main window exists (or the attempt ended). */
  private adoptions = new Map<string, {
    promise: Promise<{ workerId: string; window: TmuxWindow }>;
    workerId?: string;
    done: boolean;
    /** The tab that takes the main window (the first one that asked). */
    mainClaimedBy?: string;
  }>();
  /** Sessions announced by `session_created` (expiry): the user's new
   * sessions are adopted as workers; sessions that existed before are never
   * touched. */
  private newSessions = new Map<string, number>();
  /** Session labels we set (`session_label_changed` echoes). */
  private ownSessionLabels = new Map<string, string>();

  /** Rex session → worker, from block labels (kept for sessions that lost
   * their labelled blocks, e.g. all tabs closed). */
  private sessionWorker = new Map<string, string>();
  /** Mirror blocks of the last snapshot (+ the ones created since). */
  private blocks = new Map<string, BlockRef>();
  /** Rex window → its blocks (last snapshot). */
  private windowBlocks = new Map<string, string[]>();
  /** The tmux name last pushed to (or taken from) each mirror tab's window. */
  private syncedNames = new Map<string, string>();
  /** `${workerId}|${@N}` → a tab the user opened in Rex is taking that window. */
  private claims = new Map<string, { blockId: string; at: number }>();
  /** Window requests from the gateway in flight, per worker. */
  private pending = new Map<string, number>();
  /** `${workerId}|${@N}` whose tab the user closed: don't reopen it. */
  private pendingKills = new Map<string, number>();
  /** Blocks / windows we close or destroy ourselves (their events are echoes),
   * and blocks whose close was already handled. */
  private ignore = new Map<string, number>();
  /** Window labels we set (`window_label_changed` echoes). */
  private ownLabels = new Map<string, string>();
  private destroyedSessions = new Map<string, number>();
  /** Blocks whose program exited (`child_exited`) → expiry. A tab that closes
   * after that is its program ending (agentor-attach after "window gone", or a
   * crash), not the user closing it, so its tmux window is never killed. A
   * block still placed after its program exited (Rex keeps a program that
   * fails within 250 ms open) is a dead tab the reconcile replaces. */
  private exitedBlocks = new Map<string, number>();
  /** `${workerId}|${suffix}` → how often that tab's program exited lately, for
   * the reopen backoff (TAB_EXIT_TTL_MS). */
  private tabExits = new Map<string, { count: number; at: number }>();
  /** Ask Rex once whether each mirror tab's program still runs — after an
   * orchestrator start, a Rex server restart or an event stream gap, exits
   * may have happened unseen. */
  private probeLiveness = true;
  /** `session_moved` echoes of our own moves: `${sessionId}|${beforeId}` →
   * expiry. Any other move is the user's and is pulled into the worker order. */
  private ownMoves = new Map<string, number>();
  /** The user moved a session in Rex and the new order is not applied to the
   * workers yet: the reconcile must not move the sessions back meanwhile. */
  private orderPullPending = false;
  private orderTimer: ReturnType<typeof setTimeout> | null = null;

  private events: { destroy: () => void } | null = null;
  private eventsGen = 0;
  private eventsStartedAt = 0;
  private eventsBackoff = 0;
  private eventsRetryAt = 0;

  constructor(private mgr: RexGatewayManager, readonly userId: string) {}

  start(): void {
    this.tickTimer = setInterval(() => this.schedule(0), USER_TICK_MS);
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.dueTimer) clearTimeout(this.dueTimer);
    if (this.orderTimer) clearTimeout(this.orderTimer);
    this.stopEvents();
  }

  /** Stop and wait for the step in progress. */
  async shutdown(): Promise<void> {
    this.stop();
    await this.queue;
  }

  /** The gateway container was (re)created: its accounts and Rex servers are
   * new — provision again and rebuild the mapping. */
  gatewayChanged(): void {
    this.provisioned = null;
    this.ready = false;
    this.stopEvents();
    this.resetMapping();
    this.schedule(0);
  }

  claim(workerId: string, windowId: string, blockId: string): void {
    this.claims.set(`${workerId}|${windowId}`, { blockId, at: Date.now() });
  }

  beginRequest(workerId: string): () => void {
    this.pending.set(workerId, (this.pending.get(workerId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.pending.get(workerId) ?? 1) - 1;
      if (left > 0) this.pending.set(workerId, left);
      else this.pending.delete(workerId);
    };
  }

  /** Reconcile soon (coalesced). */
  schedule(delayMs: number): void {
    if (this.stopped) return;
    const due = Date.now() + Math.max(delayMs, this.retryAt - Date.now(), 0);
    if (due >= this.dueAt) return;
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.dueAt = due;
    this.dueTimer = setTimeout(() => {
      this.dueTimer = null;
      this.dueAt = Infinity;
      if (this.queued || this.stopped) return;
      this.queued = true;
      this.enqueue(async () => {
        this.queued = false;
        await this.reconcile();
      });
    }, Math.max(0, due - Date.now()));
  }

  /** Reconcile now and wait for it (used when Rex is turned on). */
  reconcileNow(): Promise<void> {
    return this.enqueue(() => this.reconcile());
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn);
    this.queue = run.catch((err) => useLogger().warn(`[rex] ${this.label()}: ${errorMessage(err)}`));
    return this.queue;
  }

  /** Like `enqueue`, but the caller gets `fn`'s result or error. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  private label(): string {
    return this.provisioned?.username ?? this.mgr.store.get(this.userId)?.username ?? this.userId;
  }

  /** The Rex server's Tailscale state for the account page. */
  tailscaleStatus(): Pick<RexTailscaleAccess, 'state' | 'authUrl' | 'url' | 'owner'> {
    return parseTailscaleStatus(this.tailscale);
  }

  private resetMapping(): void {
    this.instanceId = '';
    this.sessionWorker.clear();
    this.blocks.clear();
    this.windowBlocks.clear();
    this.syncedNames.clear();
    this.ownLabels.clear();
    this.ownSessionLabels.clear();
    this.exitedBlocks.clear();
    this.ownMoves.clear();
    this.probeLiveness = true;
  }

  // --- reconcile ------------------------------------------------------------

  private async reconcile(): Promise<void> {
    if (this.stopped || !this.mgr.gatewayUsable()) return;
    const containerId = this.mgr.gatewayContainerId();
    let record = this.mgr.store.get(this.userId);
    if (!containerId || !rexRecordActive(record)) return;
    try {
      record = await this.ensureProvisioned(containerId, record);
      if (this.stopped) return;
      await this.ensureEvents(record.username);
      const snap = await this.snapshot(record.username);
      if (this.stopped) return;
      if (this.instanceId && snap.instanceId !== this.instanceId) {
        useLogger().info(`[rex] ${record.username}: Rex server restarted - resyncing all sessions`);
        this.resetMapping();
        this.stopEvents();
        this.eventsRetryAt = 0; // the old stream ended with the old server — start the new one now
        await this.ensureEvents(record.username);
      }
      this.instanceId = snap.instanceId;
      this.tailscale = snap.tailscale;
      await this.apply(record.username, snap, record);
      this.ready = true;
      this.errorStreak = 0;
      this.retryAt = 0;
      if (this.lastError) useLogger().info(`[rex] ${record.username}: sync recovered`);
      this.lastError = '';
    } catch (err) {
      const message = errorMessage(err);
      this.errorStreak++;
      const backoff = Math.min(USER_MAX_BACKOFF_MS, USER_TICK_MS * 2 ** (this.errorStreak - 1));
      this.retryAt = Date.now() + backoff;
      if (message !== this.lastError) {
        useLogger().warn(`[rex] ${record.username}: sync failed: ${message} (retrying in ${Math.round(backoff / 1000)}s)`);
      }
      this.lastError = message;
    }
  }

  /** Create / update the gateway account when the gateway container, the
   * user's SSH public key, the token, the access settings or the username
   * changed. A changed Agentor username renames the account first (its home
   * and the Rex server's Tailscale login move along). Returns the record as
   * provisioned. */
  private async ensureProvisioned(containerId: string, record: RexRecord): Promise<RexRecord> {
    const wanted = getUserById(this.userId)?.username;
    if (wanted && wanted !== record.username) record = await this.renameAccount(record, wanted);

    const config = this.mgr.config;
    const ssh = record.ssh && config.rexGatewaySsh;
    const tailscale = {
      enabled: record.tailscale && config.rexGatewayTailscale !== 'off',
      hostname: record.tailscaleHostname,
      controlUrl: config.rexTailscaleControlUrl,
    };
    const keys = ssh ? await this.mgr.storage.readSshAuthorizedKeys(this.userId).catch(() => '') : '';
    const keysHash = sha256(keys);
    const settingsHash = sha256(JSON.stringify({ ssh, tailscale }));
    const p = this.provisioned;
    const authKey = this.mgr.takeTailscaleAuthKey(this.userId);
    if (!authKey && p && p.containerId === containerId && p.username === record.username && p.token === record.token
      && p.keysHash === keysHash && p.settingsHash === settingsHash) return record;

    // stdin of ensure-user via an env var of the root shell (not readable by
    // gateway accounts); never logged — it carries the token (and maybe a
    // Tailscale auth key). `owner` binds the account to this Agentor user: an
    // account (and home) left behind by another user who held the same
    // username is wiped first.
    const input = JSON.stringify({
      authorizedKeys: keys,
      token: record.token,
      orchestratorUrl: WORKER_ORCHESTRATOR_URL,
      owner: this.userId,
      ssh,
      tailscale,
      ...(authKey && tailscale.enabled ? { tailscaleAuthKey: authKey } : {}),
    });
    if (Buffer.byteLength(input) > MAX_ENSURE_INPUT_BYTES) {
      throw new Error('the SSH public keys saved in Account -> SSH are too large for the gateway (keep them under 64 KiB)');
    }
    let res;
    try {
      res = await this.mgr.gatewayExec(
        ['bash', '-c', `in=$AGENTOR_REX_INPUT; unset AGENTOR_REX_INPUT; exec ${ENSURE_USER} "$1" <<<"$in"`, 'ensure-user', record.username],
        { env: [`AGENTOR_REX_INPUT=${input}`], timeoutMs: 120_000 },
      );
    } catch (err) {
      if (authKey) this.mgr.restoreTailscaleAuthKey(this.userId, authKey);
      throw err;
    }
    if (res.exitCode !== 0 && authKey) this.mgr.restoreTailscaleAuthKey(this.userId, authKey);
    if (res.exitCode === 65) {
      throw new Error(`the Rex gateway already has a system account "${record.username}" - choose another username in Account settings > Profile`);
    }
    let out: JsonObject | null = null;
    try {
      out = asObject(JSON.parse(res.stdout.toString('utf8').trim().split('\n').pop() || '{}'));
    } catch {
      // keep null
    }
    if (res.exitCode !== 0) {
      const detail = (typeof out?.error === 'string' && out.error) || res.stderr.toString('utf8').trim();
      throw new Error(`ensure-user failed (exit ${res.exitCode}): ${detail || 'no output'}`);
    }
    this.tailscale = asObject(out?.tailscale);
    this.tailscaleError = typeof out?.tailscaleError === 'string' ? out.tailscaleError.slice(0, 500) : '';
    if (this.tailscaleError) useLogger().warn(`[rex] ${record.username}: ${this.tailscaleError}`);
    const first = !p || p.containerId !== containerId;
    this.provisioned = { containerId, username: record.username, token: record.token, keysHash, settingsHash };
    if (first || !p || p.token !== record.token) this.stopEvents();
    useLogger().info(`[rex] provisioned gateway account ${record.username} (ssh ${ssh ? (keys.trim() ? 'on' : 'on, but no SSH public key saved - logins are refused until one is') : 'off'}, tailscale ${tailscale.enabled ? `on as ${tailscale.hostname}` : 'off'})`);
    return record;
  }

  /** The user's Agentor username changed: rename the gateway account. */
  private async renameAccount(record: RexRecord, wanted: string): Promise<RexRecord> {
    const res = await this.mgr.gatewayExec([RENAME_USER, record.username, wanted], { timeoutMs: 90_000 });
    if (res.exitCode === 65) {
      throw new Error(`the username "${wanted}" belongs to a system account on the Rex gateway - choose another username in Account settings > Profile`);
    }
    if (res.exitCode !== 0 && res.exitCode !== 66) {
      let detail = res.stderr.toString('utf8').trim();
      try {
        detail = (JSON.parse(res.stdout.toString('utf8').trim().split('\n').pop() || '{}') as { error?: string }).error || detail;
      } catch {
        // keep stderr
      }
      throw new Error(`renaming the gateway account ${record.username} to ${wanted} failed (exit ${res.exitCode}): ${detail || 'no output'}`);
    }
    // 66: nothing to rename (no account yet) — the new name is provisioned fresh.
    if (res.exitCode === 0) useLogger().info(`[rex] gateway account ${record.username} renamed to ${wanted} (username changed)`);
    const updated = await this.mgr.store.setUsername(this.userId, wanted) ?? { ...record, username: wanted };
    // The renamed account's Rex server stopped: its sessions are recreated.
    this.provisioned = null;
    this.stopEvents();
    this.resetMapping();
    return updated;
  }

  /** Sign the Rex server out of Tailscale; with Tailscale access still on,
   * start a new sign-in. */
  async tailscaleLogout(record: RexRecord): Promise<void> {
    await this.serial(async () => {
      const username = this.provisioned?.username ?? record.username;
      const logout = await this.mgr.gatewayExec([REX_AS, username, 'server', 'tailscale', 'logout', '--json'], { timeoutMs: 30_000 });
      if (logout.exitCode !== 0) {
        throw new Error(`could not sign out of Tailscale: ${(logout.stderr.toString('utf8') || logout.stdout.toString('utf8')).trim().slice(0, 300)}`);
      }
      const args = [REX_AS, username, 'server', 'tailscale', 'on', '--hostname', record.tailscaleHostname, '--json'];
      if (this.mgr.config.rexTailscaleControlUrl) args.push('--control-url', this.mgr.config.rexTailscaleControlUrl);
      const on = await this.mgr.gatewayExec(args, { timeoutMs: 30_000 });
      this.tailscaleError = on.exitCode === 0 ? '' : `could not turn Tailscale on again: ${on.stderr.toString('utf8').trim().slice(0, 300)}`;
      try {
        this.tailscale = asObject(JSON.parse(on.stdout.toString('utf8'))) ?? this.tailscale;
      } catch {
        // the next snapshot reads it
      }
      useLogger().info(`[rex] ${username}: signed the Rex server out of Tailscale`);
    });
    this.schedule(1_000);
  }

  private async snapshot(username: string): Promise<Snapshot> {
    const res = await this.mgr.gatewayExec(['bash', '-c', SNAPSHOT_SCRIPT, 'rex-snapshot', username], { timeoutMs: 60_000 });
    if (res.exitCode === 67) {
      this.provisioned = null; // the account is gone (gateway volume reset?) — provision again
      throw new Error(`the gateway has no account ${username}`);
    }
    if (res.exitCode !== 0) {
      throw new Error(`could not read the Rex sessions (exit ${res.exitCode}): ${res.stderr.toString('utf8').trim().slice(0, 300)}`);
    }
    return parseSnapshot(res.stdout.toString('utf8'));
  }

  /** Runs `ops` in the gateway, in order, one exec per batch: the ops travel in
   * one environment string, and Linux refuses an exec whose single env string
   * exceeds 128 KiB (MAX_ARG_STRLEN) — a first sync of a user with many workers
   * and windows would otherwise fail on every attempt. */
  private async runOps(username: string, ops: RexOp[]): Promise<RexOpResult[]> {
    const results: RexOpResult[] = [];
    let batch: string[] = [];
    let bytes = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      results.push(...(await this.runOpsBatch(username, batch)));
      batch = [];
      bytes = 0;
    };
    for (const op of ops) {
      const line = JSON.stringify({ m: op.m, s: op.s ?? '', a: op.a });
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > MAX_OPS_ENV_BYTES) await flush();
      batch.push(line);
      bytes += size;
    }
    await flush();
    return results;
  }

  private async runOpsBatch(username: string, lines: string[]): Promise<RexOpResult[]> {
    const res = await this.mgr.gatewayExec(['bash', '-c', OPS_SCRIPT, 'rex-ops', username], {
      env: [`AGENTOR_REX_OPS=${lines.join('\n')}`],
      timeoutMs: 20_000 + lines.length * 5_000,
    });
    const out = res.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.map((_, i) => {
      try {
        return JSON.parse(out[i] ?? '') as RexOpResult;
      } catch {
        return { ok: false, error: res.timedOut ? 'timed out' : 'no result' };
      }
    });
  }

  /** The block (flavor, label, options) of a mirror tab: the attach to tmux
   * window `suffix` (`@N`) of worker `w`, or its placeholder (`stopped`). */
  private tabBlock(w: ContainerInfo, suffix: string): JsonObject {
    const options = suffix === 'stopped'
      ? {
          shell: 'none',
          command: [PLACEHOLDER, w.id],
          env: { TERM: 'xterm-256color', AGENTOR_WORKER_NAME: rexLabel(w.displayName, 'worker'), AGENTOR_WORKER_STATE: placeholderLabel(w.status) },
        }
      : { shell: 'none', command: [ATTACH, w.id, suffix], env: { TERM: 'xterm-256color' } };
    return { flavor: TERMINAL_FLAVOR, label: `agentor:${w.id}:${suffix}`, options };
  }

  /** A mirror tab's program exited: remember it for the close that follows
   * and for the reopen backoff, and let the reconcile repair the tab. */
  private onChildExited(blockId: string): void {
    const now = Date.now();
    this.exitedBlocks.set(blockId, now + TAB_EXIT_TTL_MS);
    const ref = this.blocks.get(blockId);
    if (!ref) return;
    const key = `${ref.workerId}|${ref.suffix}`;
    const prev = this.tabExits.get(key);
    this.tabExits.set(key, { count: prev && now - prev.at < TAB_EXIT_TTL_MS ? prev.count + 1 : 1, at: now });
    // The window_closed / block_closed of a program exit follow right away;
    // a quick failure leaves a dead tab. Either way the next pass repairs it.
    this.schedule(500);
  }

  /** Whether a tab whose program exited may be opened again now: at once the
   * first time, then after 2 s, 4 s, … (max TAB_REOPEN_MAX_BACKOFF_MS). */
  private reopenAllowed(key: string, now: number): boolean {
    const exits = this.tabExits.get(key);
    if (!exits || exits.count <= 1) return true;
    const wait = Math.min(TAB_REOPEN_MAX_BACKOFF_MS, 1000 * 2 ** (exits.count - 1));
    if (now - exits.at >= wait) return true;
    this.schedule(wait - (now - exits.at));
    return false;
  }

  /** Mark every mirror block whose terminal program no longer runs as exited
   * (`com.superlogical.terminal.process` reports a `last_exit`). */
  private async probeTabs(username: string, sessions: SnapSession[]): Promise<void> {
    const targets: { sessionId: string; blockId: string }[] = [];
    for (const s of sessions) {
      const workerId = this.sessionWorker.get(s.sessionId);
      if (!workerId || !s.ok) continue;
      for (const b of s.blocks) {
        const m = BLOCK_LABEL_RE.exec(b.label);
        if (m && m[1] === workerId && b.placed) targets.push({ sessionId: s.sessionId, blockId: b.blockId });
      }
    }
    const results = targets.length === 0
      ? []
      : await this.runOps(username, targets.map((t) => ({
          m: 'com.superlogical.terminal.process',
          s: t.sessionId,
          a: { block_id: t.blockId },
        })));
    const now = Date.now();
    results.forEach((r, i) => {
      // A failed call is almost always a block that closed meanwhile.
      const lastExit = r.ok ? asObject(r.result)?.last_exit : null;
      if (lastExit && typeof lastExit === 'object') this.exitedBlocks.set(targets[i]!.blockId, now + TAB_EXIT_TTL_MS);
    });
    // Once per occasion: exits from now on arrive as child_exited events.
    this.probeLiveness = false;
  }

  private async apply(username: string, snap: Snapshot, record: RexRecord): Promise<void> {
    const now = Date.now();
    prune(this.newSessions, now);
    prune(this.ignore, now);
    prune(this.pendingKills, now);
    prune(this.destroyedSessions, now);
    prune(this.exitedBlocks, now);
    prune(this.ownMoves, now);
    for (const [key, c] of this.claims) if (now - c.at > CLAIM_TTL_MS * 4) this.claims.delete(key);
    for (const [key, e] of this.tabExits) if (now - e.at > TAB_EXIT_TTL_MS) this.tabExits.delete(key);

    const workers = this.mgr.containers.list().filter((c) => c.userId === this.userId);
    const workerIds = new Set(workers.map((w) => w.id));

    // Map sessions to workers by their blocks' labels.
    const byWorker = new Map<string, SnapSession>();
    const toDestroy: SnapSession[] = [];
    const liveSessions = new Set<string>();
    this.blocks.clear();
    this.windowBlocks.clear();
    for (const s of snap.sessions) {
      liveSessions.add(s.sessionId);
      for (const w of s.windows) this.windowBlocks.set(w.windowId, w.blockIds);
      const counts = new Map<string, number>();
      for (const b of s.blocks) {
        const m = BLOCK_LABEL_RE.exec(b.label);
        if (m) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
      }
      let workerId = this.sessionWorker.get(s.sessionId);
      if (counts.size > 0 && !(workerId && counts.has(workerId))) {
        workerId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      }
      if (!workerId) workerId = this.adoptions.get(s.sessionId)?.workerId;
      if (!workerId) {
        // A session the user created in Rex (and announced while we listened)
        // becomes a worker — also one created without any tab (`rex api call
        // session.create`), whose shell would never ask. Any other unlabelled
        // session is the user's own: not ours to touch.
        if (s.ok && record.createWorkers && this.newSessions.has(s.sessionId) && !this.adoptions.has(s.sessionId)) {
          this.startAdoption(s.sessionId, s.label);
        }
        continue;
      }
      this.newSessions.delete(s.sessionId);
      this.sessionWorker.set(s.sessionId, workerId);
      for (const b of s.blocks) {
        const m = BLOCK_LABEL_RE.exec(b.label);
        // A block closed since the snapshot was taken must not come back
        // into the cache (it would look like a pane still showing its window).
        if (m && m[1] === workerId && !this.ignore.has(b.blockId)) {
          this.blocks.set(b.blockId, { sessionId: s.sessionId, windowId: b.windowId, workerId, suffix: m[2]! });
        }
      }
      if (!workerIds.has(workerId) || byWorker.has(workerId)) {
        // Archived / deleted worker, or a duplicate session for one worker.
        if (s.ok || !workerIds.has(workerId)) toDestroy.push(s);
        continue;
      }
      byWorker.set(workerId, s);
    }
    for (const sessionId of this.sessionWorker.keys()) {
      if (!liveSessions.has(sessionId)) this.sessionWorker.delete(sessionId);
    }
    if (this.probeLiveness && !this.stopped) await this.probeTabs(username, snap.sessions);

    // Phase 1: sessions for workers that have none. Each is born with the
    // worker's placeholder tab: a session without any `agentor:` block would
    // look like the user's own session after an orchestrator restart (or a
    // failed first pass) and stay forever next to a new duplicate. Phase 2
    // swaps the placeholder for the real tabs of a running worker.
    // A worker whose Rex session is being adopted already has its session
    // (maybe not in this snapshot yet).
    const adopting = new Set([...this.adoptions.values()].map((a) => a.workerId).filter(Boolean));
    const missing = workers.filter((w) => !byWorker.has(w.id) && !adopting.has(w.id));
    if (missing.length > 0 && !this.stopped) {
      const results = await this.runOps(username, missing.map((w) => ({
        m: 'session.create',
        a: {
          label: rexLabel(w.displayName, 'worker'),
          idempotency_key: idempotencyKey(),
          initial_windows: [{ window_label: placeholderLabel(w.status), layout: { block: this.tabBlock(w, 'stopped') } }],
        },
      })));
      results.forEach((r, i) => {
        const w = missing[i]!;
        const res = asObject(r.result);
        const sessionId = res?.session_id;
        if (!r.ok || typeof sessionId !== 'string') {
          useLogger().warn(`[rex] ${username}: could not create a session for worker ${w.displayName}: ${r.error ?? 'no session id'}`);
          return;
        }
        this.sessionWorker.set(sessionId, w.id);
        const session: SnapSession = { sessionId, label: rexLabel(w.displayName, 'worker'), ok: true, windows: [], blocks: [] };
        const first = asObject(Array.isArray(res?.initial_windows) ? res!.initial_windows[0] : undefined);
        const windowId = typeof first?.window_id === 'string' ? first.window_id : null;
        const blockId = Array.isArray(first?.block_ids) && typeof first!.block_ids[0] === 'string' ? first!.block_ids[0] : null;
        if (windowId && blockId) {
          session.windows.push({ windowId, label: placeholderLabel(w.status), blockIds: [blockId] });
          session.blocks.push({ blockId, label: `agentor:${w.id}:stopped`, windowId, placed: true });
          this.blocks.set(blockId, { sessionId, windowId, workerId: w.id, suffix: 'stopped' });
          this.windowBlocks.set(windowId, [blockId]);
        }
        byWorker.set(w.id, session);
      });
      const created = results.filter((r) => r.ok).length;
      if (created > 0) useLogger().info(`[rex] ${username}: created ${created} session(s)`);
    }

    // Phase 2: everything else, in one batch.
    const ops: RexOp[] = [];
    const after: ((r: RexOpResult) => void)[] = [];
    const push = (op: RexOp, then?: (r: RexOpResult) => void) => {
      ops.push(op);
      after.push(then ?? (() => {}));
    };
    let tabsAdded = 0;
    let tabsClosed = 0;

    for (const s of toDestroy) {
      for (const b of s.blocks) this.ignore.set(b.blockId, now + OWN_ACTION_TTL_MS);
      this.destroyedSessions.set(s.sessionId, now + OWN_ACTION_TTL_MS);
      push({ m: 'session.destroy', s: s.sessionId, a: { session_id: s.sessionId } }, (r) => {
        if (r.ok) this.sessionWorker.delete(s.sessionId);
      });
    }

    for (const w of workers) {
      const s = byWorker.get(w.id);
      if (!s || !s.ok) continue;
      // A session becoming this worker: its first tab takes the main window
      // once the worker runs — leave its tabs alone until then.
      const adoption = this.adoptions.get(s.sessionId);
      if (adoption && !adoption.done) continue;

      const label = rexLabel(w.displayName, 'worker');
      if (s.label !== label) {
        this.ownSessionLabels.set(s.sessionId, label);
        push({ m: 'session.set_label', s: s.sessionId, a: { session_id: s.sessionId, label } });
      }

      // Desired tabs: one per tmux window of a running worker, else a placeholder.
      const running = w.status === 'running' && !!w.containerId;
      const windows = running ? await this.mgr.listWindows(w) : [];
      if (windows === null) continue; // can't tell right now — leave the tabs alone
      const showWindows = running && windows.length > 0;
      const desired = showWindows ? windows.map((x) => x.id) : ['stopped'];
      const windowById = new Map(windows.map((x) => [x.id, x]));
      const mine = s.blocks.filter((b) => {
        const m = BLOCK_LABEL_RE.exec(b.label);
        return m && m[1] === w.id;
      });
      const suffixOf = (b: SnapBlock) => BLOCK_LABEL_RE.exec(b.label)![2]!;
      // A tab whose program has exited counts as missing: it is closed below
      // and opened afresh.
      const dead = new Set(mine.filter((b) => this.exitedBlocks.has(b.blockId)).map((b) => b.blockId));
      const present = new Set(mine.filter((b) => !dead.has(b.blockId)).map(suffixOf));
      const blockIds = new Set(s.blocks.map((b) => b.blockId));

      for (const suffix of desired) {
        const key = `${w.id}|${suffix}`;
        if (present.has(suffix)) {
          this.claims.delete(key);
          continue;
        }
        if (suffix !== 'stopped') {
          if (this.pendingKills.has(key)) continue;
          if (this.pending.has(w.id)) continue; // a tab opened in Rex is getting a window right now
          const c = this.claims.get(key);
          if (c && !this.exitedBlocks.has(c.blockId) && (blockIds.has(c.blockId) || now - c.at < CLAIM_TTL_MS)) continue;
          this.claims.delete(key);
        }
        if (!this.reopenAllowed(key, now)) continue;
        const tmux = windowById.get(suffix);
        const windowLabel = suffix === 'stopped'
          ? placeholderLabel(w.status)
          : rexLabel(tmux?.name ?? suffix, suffix);
        tabsAdded++;
        push({
          m: 'session.new_window',
          s: s.sessionId,
          a: {
            session_id: s.sessionId,
            window_label: windowLabel,
            focus: false,
            idempotency_key: idempotencyKey(),
            layout: { block: this.tabBlock(w, suffix) },
          },
        }, (r) => {
          const res = asObject(r.result);
          const blockId = Array.isArray(res?.block_ids) ? res!.block_ids[0] : undefined;
          const windowId = typeof res?.window_id === 'string' ? res.window_id : null;
          if (!r.ok || typeof blockId !== 'string') {
            useLogger().warn(`[rex] ${username}: could not open tab ${suffix} of worker ${w.displayName}: ${r.error ?? 'no block id'}`);
            return;
          }
          this.blocks.set(blockId, { sessionId: s.sessionId, windowId, workerId: w.id, suffix });
          if (windowId) this.windowBlocks.set(windowId, [blockId]);
          if (suffix !== 'stopped') this.syncedNames.set(blockId, tmux?.name ?? suffix);
        });
      }

      // Close tabs whose window is gone (or the placeholder of a running
      // worker), and dead tabs (replaced above).
      const stale = mine.filter((b) => dead.has(b.blockId) || !desired.includes(suffixOf(b)));
      const staleIds = new Set(stale.map((b) => b.blockId));
      const closedBlocks = new Set<string>();
      for (const win of s.windows) {
        const inWin = win.blockIds.filter((id) => staleIds.has(id));
        if (inWin.length === 0) continue;
        if (inWin.length === win.blockIds.length) {
          this.ignore.set(win.windowId, now + OWN_ACTION_TTL_MS);
          for (const id of inWin) this.ignore.set(id, now + OWN_ACTION_TTL_MS);
          push({ m: 'session.close_window', s: s.sessionId, a: { session_id: s.sessionId, window_id: win.windowId } });
        } else {
          for (const id of inWin) {
            this.ignore.set(id, now + OWN_ACTION_TTL_MS);
            push({ m: 'block.close', s: s.sessionId, a: { session_id: s.sessionId, block_id: id } });
          }
        }
        for (const id of inWin) closedBlocks.add(id);
      }
      for (const b of stale) {
        if (closedBlocks.has(b.blockId)) continue; // detached
        this.ignore.set(b.blockId, now + OWN_ACTION_TTL_MS);
        push({ m: 'block.close', s: s.sessionId, a: { session_id: s.sessionId, block_id: b.blockId } });
      }
      tabsClosed += stale.length;

      // Tab labels follow tmux window names (tmux → Rex only when tmux
      // changed; Rex → tmux happens through window_label_changed events).
      for (const win of s.windows) {
        if (win.blockIds.length !== 1) continue; // splits keep whatever label they have
        const ref = this.blocks.get(win.blockIds[0]!);
        if (!ref || ref.workerId !== w.id || staleIds.has(win.blockIds[0]!)) continue;
        let wanted: string | undefined;
        if (ref.suffix === 'stopped') {
          wanted = placeholderLabel(w.status);
        } else {
          const name = windowById.get(ref.suffix)?.name;
          if (!name) continue;
          const synced = this.syncedNames.get(win.blockIds[0]!);
          this.syncedNames.set(win.blockIds[0]!, name);
          if (synced === name) continue;
          wanted = rexLabel(name, ref.suffix);
        }
        if (wanted && win.label !== wanted) {
          this.ownLabels.set(win.windowId, wanted);
          push({ m: 'session.set_window_label', s: s.sessionId, a: { session_id: s.sessionId, window_id: win.windowId, label: wanted } });
        }
      }
    }

    // Session order = worker order (sessions created above are at the end).
    const order = [
      ...snap.sessions
        .filter((s) => {
          const wid = this.sessionWorker.get(s.sessionId);
          return wid && byWorker.get(wid)?.sessionId === s.sessionId;
        })
        .map((s) => this.sessionWorker.get(s.sessionId)!),
      ...missing.filter((w) => byWorker.has(w.id)).map((w) => w.id),
    ];
    const desiredOrder = workers.filter((w) => byWorker.has(w.id)).map((w) => w.id);
    const reorder = !this.orderPullPending && !sameList(order, desiredOrder);
    if (reorder) {
      for (let i = desiredOrder.length - 1; i >= 0; i--) {
        const sessionId = byWorker.get(desiredOrder[i]!)!.sessionId;
        const before = i < desiredOrder.length - 1 ? byWorker.get(desiredOrder[i + 1]!)!.sessionId : undefined;
        // Rex echoes a move that changed something as session_moved with the
        // same pair (no before_session_id for "to the end").
        this.ownMoves.set(`${sessionId}|${before ?? ''}`, now + OWN_MOVE_ECHO_MS);
        push({ m: 'session.move', s: sessionId, a: { session_id: sessionId, ...(before ? { before_session_id: before } : {}) } });
      }
    }

    if (ops.length === 0 || this.stopped) return;
    const results = await this.runOps(username, ops);
    let failed = 0;
    results.forEach((r, i) => {
      // A tab / session that closed on its own meanwhile (its attach exited
      // when the tmux window went away) is not a failure.
      if (!r.ok && CLOSE_METHODS.has(ops[i]!.m) && /not[_ ]found|status=404/.test(r.error ?? '')) r.ok = true;
      if (!r.ok) failed++;
      after[i]!(r);
    });
    const parts: string[] = [];
    if (toDestroy.length) parts.push(`${toDestroy.length} session(s) removed`);
    if (tabsAdded) parts.push(`${tabsAdded} tab(s) opened`);
    if (tabsClosed) parts.push(`${tabsClosed} tab(s) closed`);
    if (reorder) parts.push('sessions reordered');
    if (failed) parts.push(`${failed} call(s) failed: ${results.find((r) => !r.ok)?.error?.slice(0, 200) ?? ''}`);
    if (parts.length) useLogger().info(`[rex] ${username}: ${parts.join(', ')}`);
  }

  // --- events ---------------------------------------------------------------

  private stopEvents(): void {
    this.eventsGen++;
    this.events?.destroy();
    this.events = null;
  }

  /** One long-lived `rex events --all --json` per user. A leftover stream of a
   * previous orchestrator process (exec processes survive their client) is
   * killed first. */
  private async ensureEvents(username: string): Promise<void> {
    if (this.events || this.stopped || Date.now() < this.eventsRetryAt) return;
    const gen = ++this.eventsGen;
    await this.mgr.gatewayExec(['pkill', '-u', username, '-f', '^(/usr/local/bin/)?rex events'], { timeoutMs: 10_000 }).catch(() => {});
    if (gen !== this.eventsGen || this.stopped) return;
    try {
      const handle = await this.mgr.streamGatewayExec(
        [REX_AS, username, 'events', '--all', '--json'],
        (line) => this.onEvent(line),
        (stderr) => this.onEventsEnd(gen, stderr),
      );
      if (gen !== this.eventsGen || this.stopped) {
        handle.destroy();
        return;
      }
      this.events = handle;
      this.eventsStartedAt = Date.now();
      // Tab exits during the gap without a stream went unseen.
      this.probeLiveness = true;
    } catch (err) {
      this.onEventsEnd(gen, errorMessage(err));
    }
  }

  private onEventsEnd(gen: number, detail: string): void {
    if (gen !== this.eventsGen || this.stopped) return;
    this.events = null;
    // A stream that ran for a while restarts at once; repeated quick ends back off.
    this.eventsBackoff = Date.now() - this.eventsStartedAt > 60_000
      ? 1_000
      : Math.min(EVENTS_MAX_BACKOFF_MS, Math.max(1_000, this.eventsBackoff * 2));
    this.eventsRetryAt = Date.now() + this.eventsBackoff;
    if (this.eventsBackoff >= 8_000) {
      useLogger().warn(`[rex] ${this.label()}: event stream ended${detail ? ` (${detail.slice(0, 200)})` : ''} - restarting in ${this.eventsBackoff / 1000}s`);
    }
    // The server may have restarted: the next reconcile restarts the stream and resyncs.
    this.schedule(this.eventsBackoff);
  }

  private onEvent(line: string): void {
    if (this.stopped) return;
    let ev: JsonObject | null;
    try {
      ev = asObject(JSON.parse(line));
    } catch {
      return;
    }
    const payload = asObject(ev?.payload);
    if (!ev || !payload) return;
    switch (ev.type) {
      case 'session_moved': {
        const key = `${typeof payload.session_id === 'string' ? payload.session_id : ''}|${typeof payload.before_session_id === 'string' ? payload.before_session_id : ''}`;
        const echo = this.ownMoves.get(key);
        if (echo !== undefined && echo > Date.now()) {
          this.ownMoves.delete(key);
          return;
        }
        // The user moved a session in Rex. (An echo we failed to match only
        // costs a pull of the order we pushed ourselves, which changes nothing.)
        this.orderPullPending = true;
        this.scheduleOrderPull();
        return;
      }
      case 'session_created': {
        // Ours (born with a labelled placeholder tab) map by label; any other
        // is the user's new session — the next pass adopts it as a worker.
        const sessionId = asObject(payload.session)?.session_id;
        if (typeof sessionId === 'string' && !this.sessionWorker.has(sessionId)) {
          this.newSessions.set(sessionId, Date.now() + NEW_SESSION_TTL_MS);
          this.schedule(1_500);
        }
        return;
      }
      case 'session_destroyed':
        if (typeof payload.session_id === 'string') {
          this.destroyedSessions.set(payload.session_id, Date.now() + OWN_ACTION_TTL_MS);
          this.newSessions.delete(payload.session_id);
          this.schedule(1_000);
        }
        return;
      case 'session_event': {
        const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
        const inner = asObject(payload.event);
        const data = asObject(inner?.payload);
        if (!sessionId || !inner || !data) return;
        if (inner.type === 'window_closed' && typeof data.window_id === 'string') this.onWindowClosed(sessionId, data.window_id);
        else if (inner.type === 'block_closed' && typeof data.block_id === 'string') this.onBlockClosed(sessionId, data.block_id);
        else if (inner.type === 'block_event' && data.name === 'child_exited' && typeof data.block_id === 'string') this.onChildExited(data.block_id);
        else if (inner.type === 'window_label_changed' && typeof data.window_id === 'string' && typeof data.label === 'string') {
          this.onWindowLabel(data.window_id, data.label);
        } else if (inner.type === 'session_label_changed' && typeof data.label === 'string') {
          this.onSessionLabel(sessionId, data.label);
        }
        return;
      }
      default:
    }
  }

  /** A closed tab: when the app holds a closed window for undo, its blocks only
   * close a minute later, so the window close is what counts. */
  private onWindowClosed(sessionId: string, windowId: string): void {
    if (this.ignore.has(windowId)) return;
    for (const blockId of this.windowBlocks.get(windowId) ?? []) this.userClosedBlock(sessionId, blockId);
  }

  private onBlockClosed(sessionId: string, blockId: string): void {
    this.userClosedBlock(sessionId, blockId);
  }

  /** The user closed a mirror tab (or pane): kill its tmux window — except
   * window 0, which the next reconcile reopens — unless the whole session was
   * closed (then the windows stay and the session comes back). A tab that
   * closed because its program exited first (Rex emits child_exited before
   * the close; a user's close comes without it) is no user close: the window
   * stays, and the reconcile reopens the tab if the window still exists. */
  private userClosedBlock(sessionId: string, blockId: string): void {
    if (this.ignore.has(blockId)) return;
    if (this.exitedBlocks.has(blockId)) {
      this.ignore.set(blockId, Date.now() + OWN_ACTION_TTL_MS);
      this.blocks.delete(blockId);
      for (const [key, c] of this.claims) if (c.blockId === blockId) this.claims.delete(key);
      this.schedule(500);
      return;
    }
    let ref = this.blocks.get(blockId);
    if (!ref) {
      // A tab the user opened and closed again before any snapshot saw it.
      for (const [key, c] of this.claims) {
        if (c.blockId !== blockId) continue;
        const [workerId, windowId] = key.split('|');
        ref = { sessionId, windowId: null, workerId: workerId!, suffix: windowId! };
        this.claims.delete(key);
        break;
      }
    }
    if (!ref || !ref.suffix.startsWith('@')) return;
    this.ignore.set(blockId, Date.now() + OWN_ACTION_TTL_MS);
    this.blocks.delete(blockId);
    const key = `${ref.workerId}|${ref.suffix}`;
    this.pendingKills.set(key, Date.now() + PENDING_KILL_TTL_MS);
    setTimeout(() => {
      if (this.stopped) return;
      this.enqueue(() => this.killClosedWindow(sessionId, blockId, ref, key, 1));
    }, CLOSE_GRACE_MS);
  }

  private async killClosedWindow(sessionId: string, blockId: string, ref: BlockRef, key: string, attempt: number): Promise<void> {
    if (this.destroyedSessions.has(sessionId)) {
      this.pendingKills.delete(key);
      return;
    }
    // Another tab (e.g. a split elsewhere) still shows the window: keep it.
    for (const [otherId, other] of this.blocks) {
      if (otherId === blockId || this.ignore.has(otherId)) continue;
      if (other.workerId === ref.workerId && other.suffix === ref.suffix) {
        this.pendingKills.delete(key);
        return;
      }
    }
    const worker = this.mgr.containers.get(ref.workerId);
    if (!worker || worker.userId !== this.userId || worker.status !== 'running' || !worker.containerId) return;
    const windows = await this.mgr.listWindows(worker);
    if (windows === null) {
      // Unknown (tmux / Docker did not answer): try again shortly; the
      // pending kill keeps the reconcile from reopening the tab meanwhile.
      if (attempt < KILL_RETRIES) {
        this.pendingKills.set(key, Date.now() + PENDING_KILL_TTL_MS);
        setTimeout(() => {
          if (!this.stopped) this.enqueue(() => this.killClosedWindow(sessionId, blockId, ref, key, attempt + 1));
        }, KILL_RETRY_MS);
      } else {
        this.pendingKills.delete(key);
        useLogger().warn(`[rex] ${this.label()}: tab closed in Rex, but the tmux windows of worker ${worker.displayName} could not be listed - window ${ref.suffix} was kept`);
      }
      return;
    }
    const target = windows.find((w) => w.id === ref.suffix);
    if (!target || target.index === 0) {
      this.pendingKills.delete(key);
      if (target) this.schedule(0);
      return;
    }
    await this.mgr.containers.killTmuxWindow(worker.id, ref.suffix);
    useLogger().info(`[rex] ${this.label()}: tab closed in Rex - killed tmux window ${ref.suffix} (${target.name}) of worker ${worker.displayName}`);
  }

  /** A tab renamed in Rex → rename the tmux window (sanitized). */
  private onWindowLabel(windowId: string, label: string): void {
    const own = this.ownLabels.get(windowId);
    if (own !== undefined) {
      this.ownLabels.delete(windowId);
      if (own === label) return;
    }
    const blockIds = this.windowBlocks.get(windowId);
    if (!blockIds || blockIds.length !== 1) return;
    const blockId = blockIds[0]!;
    const ref = this.blocks.get(blockId);
    if (!ref || !ref.suffix.startsWith('@')) return;
    const name = sanitizeWindowName(label);
    if (!name || !WINDOW_NAME_RE.test(name)) return;
    this.enqueue(async () => {
      const worker = this.mgr.containers.get(ref.workerId);
      if (!worker || worker.userId !== this.userId || worker.status !== 'running' || !worker.containerId) return;
      const windows = await this.mgr.listWindows(worker);
      const target = windows?.find((w) => w.id === ref.suffix);
      if (!target) return;
      if (target.name === name) {
        this.syncedNames.set(blockId, name);
        return;
      }
      if (target.index === 0) {
        // Window 0 is never renamed — put the tmux name back on the tab.
        this.syncedNames.delete(blockId);
        this.schedule(0);
        return;
      }
      await this.mgr.containers.renameTmuxWindow(worker.id, ref.suffix, name);
      this.syncedNames.set(blockId, name);
      useLogger().info(`[rex] ${this.label()}: tab renamed in Rex - tmux window ${ref.suffix} of worker ${worker.displayName} is now "${name}"`);
    });
  }

  /** A session renamed in Rex → rename its worker (display name). */
  private onSessionLabel(sessionId: string, label: string): void {
    const own = this.ownSessionLabels.get(sessionId);
    if (own !== undefined) {
      this.ownSessionLabels.delete(sessionId);
      if (own === label) return;
    }
    const workerId = this.sessionWorker.get(sessionId);
    const name = workerDisplayName(label);
    if (!workerId || !name) return;
    this.enqueue(async () => {
      const worker = this.mgr.containers.get(workerId);
      if (!worker || worker.userId !== this.userId || worker.displayName === name) return;
      if (rexLabel(worker.displayName, 'worker') === label) return; // only shortened in Rex
      await this.mgr.containers.updateSettings(worker.id, { displayName: name });
      useLogger().info(`[rex] ${this.label()}: session renamed in Rex - worker ${worker.id} is now "${name}"`);
    });
  }

  // --- sessions created in Rex → workers --------------------------------------

  /** The tab `blockId` of session `sessionId` (no worker yet) asks for its
   * worker: the first tab gets the new worker's main window, later ones a new
   * window each. */
  async adoptSession(sessionId: string, blockId: string, label: string): Promise<{ workerId: string; window: TmuxWindow; created: boolean }> {
    let entry = this.adoptions.get(sessionId);
    if (!entry) {
      const mapped = this.sessionWorker.get(sessionId);
      if (mapped) return { workerId: mapped, window: await this.openWindowFor(mapped, blockId), created: false };
      entry = this.startAdoption(sessionId, label);
    }
    const { workerId, window } = await entry.promise;
    if (entry.mainClaimedBy === undefined || entry.mainClaimedBy === blockId) {
      entry.mainClaimedBy = blockId;
      this.claim(workerId, window.id, blockId);
      return { workerId, window, created: true };
    }
    return { workerId, window: await this.openWindowFor(workerId, blockId), created: false };
  }

  /** Create the worker for a session the user created in Rex (once per
   * session) and wait for its main tmux window. */
  private startAdoption(sessionId: string, label: string) {
    const entry: { promise: Promise<{ workerId: string; window: TmuxWindow }>; workerId?: string; done: boolean; mainClaimedBy?: string } = {
      promise: Promise.resolve() as unknown as Promise<{ workerId: string; window: TmuxWindow }>,
      done: false,
    };
    this.newSessions.delete(sessionId);
    entry.promise = (async () => {
      const user = getUserById(this.userId);
      if (!user) throw Object.assign(new Error('User not found'), { statusCode: 401 });
      const record = this.mgr.store.get(this.userId);
      let environmentId: string | undefined = record?.workerEnvironmentId ?? undefined;
      if (environmentId) {
        const env = useEnvironmentStore().getById(environmentId);
        if (!env || !environmentUsableBy(env, this.userId)) {
          useLogger().warn(`[rex] ${this.label()}: the environment chosen for workers from Rex sessions (${environmentId}) is gone - using the default environment`);
          environmentId = undefined;
        }
      }
      const auth: AuthContext = { user: { id: this.userId, email: user.email, name: user.name, role: user.role } };
      const displayName = workerDisplayName(label);
      const input = parseWorkerConfigInput(auth, this.userId, {
        ...(displayName ? { displayName } : {}),
        ...(environmentId ? { environmentId } : {}),
      }, { allowMounts: false, allowEnvironment: true, allowSshKeys: false });
      const worker = await this.mgr.containers.create({ ...input, userId: this.userId });
      entry.workerId = worker.id;
      this.sessionWorker.set(sessionId, worker.id);
      useLogger().info(`[rex] ${this.label()}: session "${label}" created in Rex - created worker ${worker.id} ("${worker.displayName}")`);
      const window = await this.waitForMainWindow(worker.id);
      return { workerId: worker.id, window };
    })();
    entry.promise.then(
      () => {
        entry.done = true;
        // The main window's claim keeps the reconcile from adding its tab
        // until the tab has labelled itself.
        setTimeout(() => this.adoptions.delete(sessionId), CLAIM_TTL_MS * 4).unref?.();
        this.schedule(0);
      },
      (err) => {
        entry.done = true;
        this.adoptions.delete(sessionId);
        useLogger().warn(`[rex] ${this.label()}: could not turn the Rex session "${label}" into a worker: ${errorMessage(err)}`);
        this.schedule(0);
      },
    );
    this.adoptions.set(sessionId, entry);
    return entry;
  }

  /** Wait (bounded) until the worker runs and tmux has its main window. */
  private async waitForMainWindow(workerId: string): Promise<TmuxWindow> {
    const deadline = Date.now() + ADOPT_WINDOW_WAIT_MS;
    while (Date.now() < deadline && !this.stopped) {
      const worker = this.mgr.containers.get(workerId);
      if (!worker) throw new Error('the new worker is gone');
      if (worker.status === 'error') throw new Error('the new worker failed to start');
      if (worker.status === 'running' && worker.containerId) {
        const windows = await this.mgr.listWindows(worker);
        const main = windows?.find((w) => w.index === 0);
        if (main) return main;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error('the new worker did not start in time');
  }

  /** A new tmux window of `workerId` for the tab `blockId` (claimed, so the
   * reconcile does not open a second tab for it). */
  private async openWindowFor(workerId: string, blockId: string): Promise<TmuxWindow> {
    const worker = this.mgr.containers.get(workerId);
    if (!worker || worker.userId !== this.userId) throw Object.assign(new Error('Worker not found'), { statusCode: 404 });
    if (worker.status !== 'running' || !worker.containerId) {
      throw Object.assign(new Error(`Worker ${worker.displayName} is not running - start it from the Agentor dashboard`), { statusCode: 409 });
    }
    const done = this.beginRequest(workerId);
    try {
      const window = await this.mgr.containers.createTmuxWindow(workerId);
      this.claim(workerId, window.id, blockId);
      return window;
    } finally {
      done();
    }
  }

  private scheduleOrderPull(): void {
    if (this.orderTimer) clearTimeout(this.orderTimer);
    this.orderTimer = setTimeout(() => {
      this.orderTimer = null;
      if (!this.stopped) this.enqueue(() => this.pullOrder());
    }, ORDER_PULL_DEBOUNCE_MS);
  }

  /** Sessions reordered in Rex → the same order for the user's workers. */
  private async pullOrder(): Promise<void> {
    try {
      await this.pullOrderNow();
    } finally {
      this.orderPullPending = false;
    }
  }

  private async pullOrderNow(): Promise<void> {
    const username = this.provisioned?.username;
    if (!username) return;
    const res = await this.mgr.gatewayExec([REX_AS, username, 'ls', '--json'], { timeoutMs: 20_000 });
    if (res.exitCode !== 0) return;
    let sessions: unknown[] = [];
    try {
      sessions = (asObject(JSON.parse(res.stdout.toString('utf8')))?.sessions as unknown[]) ?? [];
    } catch {
      return;
    }
    const workers = this.mgr.containers.list().filter((c) => c.userId === this.userId);
    const known = new Set(workers.map((w) => w.id));
    const rexOrder: string[] = [];
    for (const entry of sessions) {
      const wid = this.sessionWorker.get(String(asObject(entry)?.session_id ?? ''));
      if (wid && known.has(wid) && !rexOrder.includes(wid)) rexOrder.push(wid);
    }
    const current = workers.map((w) => w.id).filter((id) => rexOrder.includes(id));
    if (rexOrder.length < 2 || sameList(rexOrder, current)) return;
    const auth: AuthContext = { user: { id: this.userId, email: '', name: '', role: 'user' } };
    await this.mgr.containers.reorder(auth, rexOrder);
    useLogger().info(`[rex] ${username}: sessions reordered in Rex - worker order updated`);
  }
}
