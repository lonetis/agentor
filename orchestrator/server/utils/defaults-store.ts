import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

/** Single-file JSON store for platform-level (global) resources at
 * `<DATA_DIR>/defaults/<filename>` — today only the built-in default
 * environment. The file is seeded once from `server/built-in/` and then owned by
 * the admins who edit it, so writes must never lose data:
 * - writes are queued (one at a time) and atomic (unique temp file + rename);
 * - a corrupt file is moved aside to `<file>.corrupt-<timestamp>` instead of
 *   being silently overwritten, so an admin's edits can be recovered by hand. */
export class DefaultsStore<V> {
  private items = new Map<string, V>();
  private readonly filePath: string;
  private readonly keyFn: (item: V) => string;
  /** Applied to every record read from disk. Returning null drops the record
   * (logged); returning a value that differs from the raw record marks the
   * store dirty so `flush()` rewrites the file in the normalized shape. */
  private readonly normalize: (raw: unknown) => V | null;
  private saveQueue: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(
    dataDir: string,
    filename: string,
    keyFn: (item: V) => string,
    normalize: (raw: unknown) => V | null = (raw) => raw as V,
  ) {
    this.filePath = join(dataDir, 'defaults', filename);
    this.keyFn = keyFn;
    this.normalize = normalize;
  }

  async init(): Promise<void> {
    this.items.clear();
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      useLogger().error(`[defaults-store] failed to load ${this.filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    } catch (err: unknown) {
      // Corrupt file (e.g. a hand edit gone wrong). Keep it for manual recovery
      // and start empty — the owner re-seeds missing entries from the built-in
      // source right after init.
      const backup = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await rename(this.filePath, backup).catch(() => {});
      useLogger().error(`[defaults-store] corrupt ${this.filePath} moved to ${backup} — re-seeding: ${err instanceof Error ? err.message : err}`);
      return;
    }
    for (const entry of parsed) {
      const item = this.normalize(entry);
      if (!item) {
        useLogger().warn(`[defaults-store] dropped an invalid record from ${this.filePath}`);
        this.dirty = true;
        continue;
      }
      if (JSON.stringify(item) !== JSON.stringify(entry)) this.dirty = true;
      this.items.set(this.keyFn(item), item);
    }
  }

  list(): V[] {
    return Array.from(this.items.values());
  }

  get(id: string): V | undefined {
    return this.items.get(id);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Insert or replace one record and persist. */
  async set(item: V): Promise<void> {
    this.items.set(this.keyFn(item), item);
    await this.persist();
  }

  /** Remove one record and persist. Returns false when it did not exist. */
  async delete(id: string): Promise<boolean> {
    if (!this.items.delete(id)) return false;
    await this.persist();
    return true;
  }

  /** Persist when loading normalized (changed) any record. */
  async flush(): Promise<void> {
    if (this.dirty) await this.persist();
  }

  /** Queue an atomic write of the current state. Every caller awaits its own
   * write; a failed write is reported to that caller only and does not block
   * later writes. */
  private persist(): Promise<void> {
    const next = this.saveQueue.then(() => this.write());
    this.saveQueue = next.catch(() => {});
    return next;
  }

  private async write(): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      await writeFile(tmpPath, JSON.stringify(this.list(), null, 2));
      await rename(tmpPath, this.filePath);
      this.dirty = false;
    } catch (err) {
      useLogger().error(`[defaults-store] failed to save ${this.filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  }
}
