import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Per-user Rex gateway access, one file per user at
 * `<DATA_DIR>/users/<userId>/rex.json` (mode 0600 — it holds the user's gateway
 * token):
 *
 *   { ssh, tailscale, tailscaleHostname, terminalMode, createWorkers,
 *     workerEnvironmentId, username, token, createdAt, updatedAt }
 *
 * The user has a gateway account while SSH access or Tailscale access is on
 * (`rexRecordActive`); each can be turned on and off on its own. `username`
 * is the name of that account as last provisioned — it follows the user's
 * Agentor username (the manager renames the account when they differ).
 * `token` authenticates the account's calls back to the orchestrator (attach
 * WebSocket, new-tab and new-session requests); it is rotated whenever the
 * account comes back after both kinds of access were off.
 *
 * Files written before Tailscale access existed (`{ enabled, … }`) are read as
 * SSH access = `enabled`.
 */
export type RexTerminalMode = 'native' | 'tmux';
export const REX_TERMINAL_MODES: readonly RexTerminalMode[] = ['native', 'tmux'];

export interface RexRecord {
  /** SSH access: the account accepts SSH logins with the user's public key. */
  ssh: boolean;
  /** Tailscale access: the account's Rex server joins the user's tailnet
   * (Rex's built-in Tailscale) as device `tailscaleHostname`. */
  tailscale: boolean;
  tailscaleHostname: string;
  /** How worker tabs behave in Rex: `native` = Rex's own selection, copy and
   * scrollback (tmux renders on the main screen without mouse capture);
   * `tmux` = tmux's mouse mode (wheel scrolls tmux's copy mode). */
  terminalMode: RexTerminalMode;
  /** A session the user creates in Rex creates a worker. */
  createWorkers: boolean;
  /** Environment of those workers (null = the default environment). */
  workerEnvironmentId: string | null;
  username: string;
  token: string;
  createdAt: string;
  updatedAt: string;
}

/** The settings a user changes (`PUT /api/account/rex`). */
export type RexSettingsPatch = Partial<Pick<RexRecord,
  'ssh' | 'tailscale' | 'tailscaleHostname' | 'terminalMode' | 'createWorkers' | 'workerEnvironmentId'>>;

/** Whether the user has a gateway account (any kind of access on). */
export function rexRecordActive(record: RexRecord | undefined | null): record is RexRecord {
  return !!record && (record.ssh || record.tailscale);
}

const FILENAME = 'rex.json';
const FILE_MODE = 0o600;
const USERNAME_RE = /^[a-z][a-z0-9_-]{0,30}$/;
/** One DNS label (what Rex accepts as a Tailscale device name). */
export const TAILSCALE_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** The Tailscale device name suggested for a username: `agentor-<username>`
 * as one DNS label. */
export function defaultTailscaleHostname(username: string): string {
  const label = `agentor-${username}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '');
  return TAILSCALE_HOSTNAME_RE.test(label) ? label : 'agentor';
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export class RexStore {
  private records = new Map<string, RexRecord>();
  /** sha256(token) per user, for constant-time token lookup. */
  private tokenHashes = new Map<string, Buffer>();
  /** Every change (enable, disable, username reassignment, removal) runs on
   * this one queue. A change reads the in-memory records to decide (e.g.
   * which usernames are taken) and memory is only updated once the file write
   * succeeded, so two changes running interleaved could both see a name as
   * free and give two users the same gateway account. */
  private mutations: Promise<unknown> = Promise.resolve();

  constructor(private dataDir: string) {}

  async init(): Promise<void> {
    let userIds: string[] = [];
    try {
      userIds = await readdir(join(this.dataDir, 'users'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const userId of userIds) {
      if (userId.startsWith('.')) continue;
      const file = this.filePath(userId);
      let raw: string;
      try {
        raw = await readFile(file, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          useLogger().error(`[rex-store] cannot read ${file}: ${err instanceof Error ? err.message : err}`);
        }
        continue;
      }
      try {
        const record = this.normalize(JSON.parse(raw));
        if (record) this.setMemory(userId, record);
        else useLogger().error(`[rex-store] ignoring malformed ${file}`);
      } catch (err) {
        useLogger().error(`[rex-store] corrupt ${file} — ignored: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  get(userId: string): RexRecord | undefined {
    return this.records.get(userId);
  }

  /** User ids with a record (enabled or not) — for the orphan sweeper. */
  listUserIds(): string[] {
    return [...this.records.keys()];
  }

  /** Users with a gateway account (SSH or Tailscale access on). */
  listEnabled(): { userId: string; record: RexRecord }[] {
    const out: { userId: string; record: RexRecord }[] = [];
    for (const [userId, record] of this.records) if (rexRecordActive(record)) out.push({ userId, record });
    return out;
  }

  /** The user (with an active gateway account) whose token this is, or
   * undefined. Every stored hash is compared (no early exit) so the answer
   * takes the same time whichever user — or none — matches. */
  findUserByToken(token: string): string | undefined {
    if (typeof token !== 'string' || token.length < 16 || token.length > 512) return undefined;
    const probe = sha256(token);
    let found: string | undefined;
    for (const [userId, hash] of this.tokenHashes) {
      const match = timingSafeEqual(probe, hash);
      if (match && rexRecordActive(this.records.get(userId)) && found === undefined) found = userId;
    }
    return found;
  }

  /** Change a user's settings, creating the record on first use (`username` =
   * the user's Agentor username, the gateway account's name). An account that
   * comes back after all access was off gets a fresh token. */
  update(userId: string, patch: RexSettingsPatch, username: string): Promise<RexRecord> {
    return this.mutate(async () => {
      const now = new Date().toISOString();
      const existing = this.records.get(userId);
      const base: RexRecord = existing ?? {
        ssh: false,
        tailscale: false,
        tailscaleHostname: defaultTailscaleHostname(username),
        terminalMode: 'native',
        createWorkers: true,
        workerEnvironmentId: null,
        username,
        token: this.newToken(),
        createdAt: now,
        updatedAt: now,
      };
      const next: RexRecord = { ...base, ...patch, updatedAt: now };
      if (!next.tailscaleHostname) next.tailscaleHostname = defaultTailscaleHostname(next.username || username);
      if (!rexRecordActive(existing) && rexRecordActive(next) && existing) next.token = this.newToken();
      // Not provisioned yet: the account will get the current username.
      if (!rexRecordActive(existing)) next.username = username;
      await this.save(userId, next);
      return next;
    });
  }

  /** The gateway account now carries `username` (it was renamed, or a fresh
   * one is about to be provisioned under it). */
  setUsername(userId: string, username: string): Promise<RexRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.records.get(userId);
      if (!existing || existing.username === username) return existing;
      const record = { ...existing, username, updatedAt: new Date().toISOString() };
      await this.save(userId, record);
      return record;
    });
  }

  /** Forget a user entirely (user deleted). */
  remove(userId: string): Promise<RexRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.records.get(userId);
      this.records.delete(userId);
      this.tokenHashes.delete(userId);
      await rm(this.filePath(userId), { force: true }).catch(() => {});
      return existing;
    });
  }

  /** Run `fn` after every change queued before it (see `mutations`). */
  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutations.then(fn);
    this.mutations = run.catch(() => {});
    return run;
  }

  private newToken(): string {
    return base64url(randomBytes(32));
  }

  private normalize(raw: unknown): RexRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.username !== 'string' || !USERNAME_RE.test(r.username)) return null;
    if (typeof r.token !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(r.token)) return null;
    const now = new Date().toISOString();
    const hostname = typeof r.tailscaleHostname === 'string' && TAILSCALE_HOSTNAME_RE.test(r.tailscaleHostname)
      ? r.tailscaleHostname
      : defaultTailscaleHostname(r.username);
    return {
      // Before Tailscale access existed, `enabled` meant SSH access.
      ssh: typeof r.ssh === 'boolean' ? r.ssh : r.enabled === true,
      tailscale: r.tailscale === true,
      tailscaleHostname: hostname,
      terminalMode: REX_TERMINAL_MODES.includes(r.terminalMode as RexTerminalMode) ? r.terminalMode as RexTerminalMode : 'native',
      createWorkers: r.createWorkers !== false,
      workerEnvironmentId: typeof r.workerEnvironmentId === 'string' && r.workerEnvironmentId ? r.workerEnvironmentId : null,
      username: r.username,
      token: r.token,
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
    };
  }

  private setMemory(userId: string, record: RexRecord): void {
    this.records.set(userId, record);
    this.tokenHashes.set(userId, sha256(record.token));
  }

  private filePath(userId: string): string {
    return join(this.dataDir, 'users', userId, FILENAME);
  }

  /** Persist atomically (temp file + rename); only called from `mutate`, so
   * writes never overlap. Memory is updated only after the write succeeded. */
  private async save(userId: string, record: RexRecord): Promise<void> {
    const file = this.filePath(userId);
    await mkdir(join(this.dataDir, 'users', userId), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(record, null, 2), { mode: FILE_MODE });
    await chmod(tmp, FILE_MODE);
    await rename(tmp, file);
    this.setMemory(userId, record);
  }
}
