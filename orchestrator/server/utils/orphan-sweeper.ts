import { getAuthDb } from './auth';
import type { UserEnvVarStore } from './user-env-store';
import type { UserCredentialManager } from './user-credentials';
import type { UsageChecker } from './usage-checker';
import type { WorkerStore } from './worker-store';
import type { PortMappingStore } from './port-mapping-store';
import type { DomainMappingStore } from './domain-mapping-store';
import type { EnvironmentStore } from './environments';

/** Remove everything that belongs to users deleted from the auth DB: their
 * worker containers (with volumes / workspace directories and imported
 * images), port and domain mappings (Traefik stops routing them), custom
 * environments, SSH keys, Rex access, env vars, credentials and usage state.
 * Runs right after a user is deleted (`DELETE /api/users/:id` awaits it), once
 * at startup and on a 10-minute interval as a safety net. No middleware —
 * avoids any risk of interfering with better-auth's body parsing on the
 * delete-user endpoint. */
export class OrphanSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;

  constructor(
    private envStore: UserEnvVarStore,
    private credMgr: UserCredentialManager,
    private usage: UsageChecker,
    private workerStore: WorkerStore,
    private portStore: PortMappingStore,
    private domainStore: DomainMappingStore,
    private environmentStore: EnvironmentStore,
  ) {}

  start(intervalMs = 10 * 60 * 1000): void {
    this.sweep().catch((err) => {
      useLogger().error(`[orphan-sweeper] initial sweep failed: ${err instanceof Error ? err.message : err}`);
    });
    this.timer = setInterval(() => {
      this.sweep().catch((err) => {
        useLogger().error(`[orphan-sweeper] sweep failed: ${err instanceof Error ? err.message : err}`);
      });
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Run a sweep. Sweeps never overlap: while one runs, callers share ONE
   * follow-up sweep that starts when it finishes — so a caller that just
   * deleted a user always waits for a sweep that sees the deletion. */
  sweep(): Promise<void> {
    if (!this.running) {
      this.running = this.sweepNow().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    if (!this.queued) {
      this.queued = this.running.catch(() => {}).then(() => {
        this.queued = null;
        return this.sweep();
      });
    }
    return this.queued;
  }

  private async sweepNow(): Promise<void> {
    const existingIds = new Set<string>();
    try {
      const rows = getAuthDb().prepare('SELECT id FROM user').all() as { id: string }[];
      for (const r of rows) existingIds.add(r.id);
    } catch {
      // Auth DB not ready yet — nothing to sweep.
      return;
    }
    // A set-up installation always has a user (the first admin). An empty user
    // table means the auth DB is not the one the data belongs to (e.g. a
    // replaced or fresh auth.db next to existing data) — deleting every
    // worker and workspace on that basis would be catastrophic.
    if (existingIds.size === 0) return;

    // Collect every user id that has any per-user state on disk. Scanning all
    // of the stores (env vars, workers, mappings, environments, etc.) ensures
    // we clean up even if a user was created but never saved env vars.
    const candidates = new Set<string>();
    for (const entry of this.envStore.list()) candidates.add(entry.userId);
    // SSH keys (resolved via the auto-imported singleton, not a constructor arg)
    for (const userId of useSshKeyStore().listUserIds()) candidates.add(userId);
    for (const userId of useRexStore().listUserIds()) candidates.add(userId);
    for (const store of [
      this.workerStore,
      this.portStore,
      this.domainStore,
      this.environmentStore,
    ]) {
      for (const userId of store.listUserIds()) candidates.add(userId);
    }

    let removed = 0;
    let mappingsRemoved = 0;
    for (const userId of candidates) {
      if (existingIds.has(userId)) continue;
      // Workers first, while their records still name the owner: a container
      // left running would keep the deleted user's API keys and git tokens,
      // serve their mappings and keep calling worker-self routes.
      await this.removeWorkers(userId);
      await this.envStore.delete(userId).catch(() => {});
      await this.workerStore.removeForUser(userId).catch(() => {});
      mappingsRemoved += await this.portStore.removeForUser(userId).catch(() => 0);
      mappingsRemoved += await this.domainStore.removeForUser(userId).catch(() => 0);
      await this.environmentStore.removeForUser(userId).catch(() => {});
      await this.usage.forgetUser(userId).catch(() => {});
      // SSH keys: drop the in-memory copy (the user dir removal below deletes the file)
      await useSshKeyStore().removeForUser(userId).catch(() => {});
      // Rex: drop the record and delete the user's gateway account
      await useRexGatewayManager().forgetUser(userId).catch(() => {});
      // Removing the user's top-level dir cleans up any remaining files
      // (workspaces/, agents/, credentials/) that the stores don't manage.
      await this.credMgr.removeUserData(userId).catch(() => {});
      removed++;
    }
    // Mappings that belonged to no remaining worker (removing a worker already
    // reconciled its own): stop Traefik routing them.
    if (mappingsRemoved > 0) await useTraefikManager().reconcile();
    if (removed > 0) {
      useLogger().info(`[orphan-sweeper] cleaned up the data of ${removed} deleted user(s)`);
    }
  }

  /** Remove every worker of a deleted user — active ones (container, volumes,
   * mappings, imported image, record) and archived ones (volumes, mappings,
   * image, record). Failures are logged; the store rows are dropped afterwards
   * anyway. */
  private async removeWorkers(userId: string): Promise<void> {
    const containers = useContainerManager();
    for (const record of this.workerStore.listForUser(userId)) {
      try {
        if (record.status === 'active' && containers.get(record.id)) {
          await containers.remove(record.id);
        } else {
          // Archived, or active without a known container: nothing runs, so
          // remove its volumes, mappings and image the archived way.
          if (record.status === 'active') await this.workerStore.archive(userId, record.id);
          await containers.deleteArchived(userId, record.id);
        }
      } catch (err) {
        useLogger().warn(`[orphan-sweeper] removing worker ${record.displayName || record.id} of deleted user ${userId} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    // Active workers whose record is already gone but whose container still
    // carries the user's id in memory (e.g. a record write failed).
    for (const info of containers.list()) {
      if (info.userId !== userId) continue;
      await containers.remove(info.id).catch((err) => {
        useLogger().warn(`[orphan-sweeper] removing worker ${info.displayName} of deleted user ${userId} failed: ${err instanceof Error ? err.message : err}`);
      });
    }
  }
}
