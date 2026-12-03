import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Per-user Rex gateway access, one file per user at
 * `<DATA_DIR>/users/<userId>/rex.json` (mode 0600 — it holds the user's gateway
 * token):
 *
 *   { enabled, username, token, createdAt, updatedAt }
 *
 * `username` is the user's Unix account on the gateway (stable across disable /
 * enable, so a Rex host entry keeps working). `token` authenticates the
 * gateway account's calls back to the orchestrator (attach WebSocket, new-tab
 * window requests); it is rotated whenever Rex is turned on again.
 */
export interface RexRecord {
  enabled: boolean;
  username: string;
  token: string;
  createdAt: string;
  updatedAt: string;
}

const FILENAME = 'rex.json';
const FILE_MODE = 0o600;
const USERNAME_RE = /^[a-z][a-z0-9_-]{0,30}$/;
const USERNAME_MAX = 31;

/** Names a gateway account must never get: accounts and groups of the worker
 * image (Ubuntu base + what the image adds), names that read like privileged
 * roles, and Agentor's own. The gateway's ensure-user also refuses any name
 * that already exists in its /etc/passwd (exit 65) — the manager then picks
 * another name — so this list only has to cover the common cases. */
const RESERVED_USERNAMES = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy',
  'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'nogroup', '_apt', 'systemd-network',
  'systemd-resolve', 'systemd-timesync', 'messagebus', 'syslog', 'uuidd', 'tcpdump', 'tss',
  'sshd', 'polkitd', 'dnsmasq', 'ubuntu', 'agent', 'docker', 'node', 'admin', 'administrator',
  'adm', 'sudo', 'wheel', 'staff', 'users', 'operator', 'rex', 'agentor', 'agentor-rex', 'git',
  'test', 'guest', 'ftp', 'postgres', 'mysql', 'redis',
]);

function base64url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Username candidate from an email address: the local part, lower-cased,
 * other characters folded to `-`, starting with a letter, at most 31 chars. */
export function usernameBaseFromEmail(email: string): string {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  let name = local
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/[-_]+$/, '');
  if (!name) name = 'user';
  return name.slice(0, USERNAME_MAX);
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

  /** Users with Rex turned on. */
  listEnabled(): { userId: string; record: RexRecord }[] {
    const out: { userId: string; record: RexRecord }[] = [];
    for (const [userId, record] of this.records) if (record.enabled) out.push({ userId, record });
    return out;
  }

  /** The user (with Rex enabled) whose token this is, or undefined. Every
   * stored hash is compared (no early exit) so the answer takes the same time
   * whichever user — or none — matches. */
  findUserByToken(token: string): string | undefined {
    if (typeof token !== 'string' || token.length < 16 || token.length > 512) return undefined;
    const probe = sha256(token);
    let found: string | undefined;
    for (const [userId, hash] of this.tokenHashes) {
      const match = timingSafeEqual(probe, hash);
      if (match && this.records.get(userId)?.enabled && found === undefined) found = userId;
    }
    return found;
  }

  /** Turn Rex on. The first time a username is derived from `email`; turning
   * it on again keeps the username and issues a fresh token. */
  enable(userId: string, email: string): Promise<RexRecord> {
    return this.mutate(async () => {
      const now = new Date().toISOString();
      const existing = this.records.get(userId);
      if (existing?.enabled) return existing;
      const record: RexRecord = existing
        ? { ...existing, enabled: true, token: this.newToken(), updatedAt: now }
        : { enabled: true, username: this.allocateUsername(email, userId), token: this.newToken(), createdAt: now, updatedAt: now };
      await this.save(userId, record);
      return record;
    });
  }

  disable(userId: string): Promise<RexRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.records.get(userId);
      if (!existing || !existing.enabled) return existing;
      const record = { ...existing, enabled: false, updatedAt: new Date().toISOString() };
      await this.save(userId, record);
      return record;
    });
  }

  /** Give the user another username — the gateway refused the current one
   * because an image account of that name exists. */
  reassignUsername(userId: string, email: string): Promise<RexRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.records.get(userId);
      if (!existing) return undefined;
      const record = {
        ...existing,
        username: this.allocateUsername(email, userId, existing.username),
        updatedAt: new Date().toISOString(),
      };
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

  /** A free username derived from `email`: not reserved, not another user's
   * (enabled or not), not `avoid`; digits are appended on a clash. */
  private allocateUsername(email: string, userId: string, avoid?: string): string {
    const taken = new Set<string>();
    for (const [id, record] of this.records) if (id !== userId) taken.add(record.username);
    if (avoid) taken.add(avoid);
    const base = usernameBaseFromEmail(email);
    const free = (name: string) => USERNAME_RE.test(name) && !RESERVED_USERNAMES.has(name) && !taken.has(name);
    if (free(base)) return base;
    for (let n = 2; n < 100_000; n++) {
      const suffix = String(n);
      const candidate = `${base.slice(0, USERNAME_MAX - suffix.length)}${suffix}`;
      if (free(candidate)) return candidate;
    }
    // Practically unreachable; a random name is still a valid one.
    return `u${randomBytes(6).toString('hex')}`;
  }

  private normalize(raw: unknown): RexRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.username !== 'string' || !USERNAME_RE.test(r.username)) return null;
    if (typeof r.token !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(r.token)) return null;
    const now = new Date().toISOString();
    return {
      enabled: r.enabled === true,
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
