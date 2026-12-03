import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * JSON store partitioned per user. Each user's items live in their own file at
 * `<dataDir>/users/<userId>/<filename>`. On init, scans `<dataDir>/users/*` and
 * loads every matching file into an in-memory `Map<userId, Map<K, V>>`. Writes
 * are serialized per user (each user has its own save queue).
 *
 * Subclasses expose typed `create`/`update`/`delete` methods that call the
 * protected `setItem` / `deleteItem` / `removeWhere` helpers.
 */
export class UserScopedJsonStore<K, V> {
  protected items = new Map<string, Map<K, V>>();
  protected dataDir: string;
  protected filename: string;
  protected keyFn: (item: V) => K;
  private saveQueues = new Map<string, Promise<void>>();
  /** File mode for the per-user files; unset = the process default (umask).
   * Stores holding secrets that are never bind-mounted into a worker (e.g. SSH
   * private keys) pass 0o600. */
  private readonly fileMode?: number;

  constructor(dataDir: string, filename: string, keyFn: (item: V) => K, opts: { fileMode?: number } = {}) {
    this.dataDir = dataDir;
    this.filename = filename;
    this.keyFn = keyFn;
    this.fileMode = opts.fileMode;
  }

  async init(): Promise<void> {
    const usersDir = join(this.dataDir, 'users');
    let userIds: string[] = [];
    try {
      userIds = await readdir(usersDir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    // A single corrupt or unreadable per-user file must NOT take down the whole
    // orchestrator for every other user — load each user independently and
    // quarantine (log + skip) any that fail rather than rejecting the boot.
    const results = await Promise.allSettled(
      userIds
        .filter((userId) => !userId.startsWith('.'))
        .map((userId) => this.loadUser(userId)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        useLogger().error(
          `[user-scoped-store] skipped a corrupt/unreadable ${this.filename} during init: ${result.reason instanceof Error ? result.reason.message : result.reason}`,
        );
      }
    }
  }

  /** Load (or reload) a single user's file. Useful after a user dir is created
   * mid-run by some other subsystem. A corrupt (unparseable) file is logged and
   * skipped rather than thrown, so one bad file never blocks the rest. */
  async loadUser(userId: string): Promise<void> {
    const filePath = this.filePathForUser(userId);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      useLogger().error(`[user-scoped-store] failed to load ${filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
    let parsed: V[];
    try {
      parsed = JSON.parse(raw) as V[];
    } catch (err: unknown) {
      // Corrupt JSON (e.g. a truncated write from a hard kill). Quarantine the
      // user (log + skip) instead of crashing every user's load.
      useLogger().error(`[user-scoped-store] corrupt ${filePath} — skipping this user: ${err instanceof Error ? err.message : err}`);
      return;
    }
    const map = new Map<K, V>();
    for (const item of parsed) map.set(this.keyFn(item), item);
    if (map.size > 0) this.items.set(userId, map);
  }

  /** Flat list of every item across every user. */
  list(): V[] {
    const out: V[] = [];
    for (const map of this.items.values()) {
      for (const v of map.values()) out.push(v);
    }
    return out;
  }

  /** User ids that currently have at least one item in this store. Cheaper
   * than iterating the whole dataset when the caller only needs the key set. */
  listUserIds(): string[] {
    return Array.from(this.items.keys());
  }

  listForUser(userId: string): V[] {
    return Array.from(this.items.get(userId)?.values() ?? []);
  }

  get(userId: string, key: K): V | undefined {
    return this.items.get(userId)?.get(key);
  }

  has(userId: string, key: K): boolean {
    return this.items.get(userId)?.has(key) ?? false;
  }

  /** Find the first item across all users matching a predicate, along with its owner. */
  findWithOwner(predicate: (item: V) => boolean): { userId: string; item: V } | undefined {
    for (const [userId, map] of this.items) {
      for (const item of map.values()) {
        if (predicate(item)) return { userId, item };
      }
    }
    return undefined;
  }

  protected async setItem(userId: string, item: V): Promise<void> {
    let map = this.items.get(userId);
    if (!map) {
      map = new Map<K, V>();
      this.items.set(userId, map);
    }
    map.set(this.keyFn(item), item);
    await this.persistUser(userId);
  }

  protected async deleteItem(userId: string, key: K): Promise<boolean> {
    const map = this.items.get(userId);
    if (!map || !map.has(key)) return false;
    map.delete(key);
    if (map.size === 0) this.items.delete(userId);
    await this.persistUser(userId);
    return true;
  }

  protected async removeWhere(predicate: (item: V) => boolean): Promise<number> {
    let count = 0;
    const dirty = new Set<string>();
    for (const [userId, map] of this.items) {
      const toRemove: K[] = [];
      for (const [key, item] of map) {
        if (predicate(item)) toRemove.push(key);
      }
      for (const key of toRemove) map.delete(key);
      if (toRemove.length > 0) {
        dirty.add(userId);
        count += toRemove.length;
        if (map.size === 0) this.items.delete(userId);
      }
    }
    for (const userId of dirty) await this.persistUser(userId);
    return count;
  }

  /** Remove every item for a user and delete their file. Called by the orphan
   * sweeper (user deletion) and similar admin paths. */
  async removeForUser(userId: string): Promise<number> {
    const map = this.items.get(userId);
    const count = map?.size ?? 0;
    this.items.delete(userId);
    try {
      await rm(this.filePathForUser(userId), { force: true });
    } catch {
      // best effort — the containing dir may already be gone
    }
    return count;
  }

  private filePathForUser(userId: string): string {
    return join(this.dataDir, 'users', userId, this.filename);
  }

  /** Serialize writes per user so concurrent `setItem` calls do not clobber
   * each other on disk. */
  protected persistUser(userId: string): Promise<void> {
    const prev = this.saveQueues.get(userId) ?? Promise.resolve();
    const next = prev.then(() => this.writeUser(userId));
    this.saveQueues.set(userId, next.catch(() => {}));
    return next;
  }

  private async writeUser(userId: string): Promise<void> {
    const filePath = this.filePathForUser(userId);
    const items = Array.from(this.items.get(userId)?.values() ?? []);
    try {
      if (items.length === 0) {
        await rm(filePath, { force: true });
        return;
      }
      await mkdir(join(this.dataDir, 'users', userId), { recursive: true });
      // Write to a temp file in the same directory, then atomically rename it
      // into place. A hard kill mid-write (OOM, container stop, self-update
      // swap) can then only leave a stray `.tmp` file, never a truncated store
      // that crashes the next boot's parse.
      const tmpPath = `${filePath}.tmp.${process.pid}`;
      await writeFile(tmpPath, JSON.stringify(items, null, 2), this.fileMode !== undefined ? { mode: this.fileMode } : undefined);
      // `mode` only applies when the file is created; a temp file left behind
      // by a crash keeps its old mode otherwise.
      if (this.fileMode !== undefined) await chmod(tmpPath, this.fileMode);
      await rename(tmpPath, filePath);
    } catch (err) {
      useLogger().error(`[user-scoped-store] failed to save ${filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  }
}
