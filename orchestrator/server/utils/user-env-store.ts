import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserEnvVars, UserEnvVarsInput, UserEnvVar } from '../../shared/types';

export const USER_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

/** The env vars the orchestrator (or the worker entrypoint) injects into every
 * worker container. This is the *complete* set of orchestrator-provided env a
 * worker actually receives — nothing else from the orchestrator's own process
 * env (BETTER_AUTH_*, DASHBOARD_*, ACME_*, BASE_DOMAINS, LOG_*, …) is ever passed
 * to a worker. It is the single source of truth behind both the reserved-key
 * guard (users may not override these) and the read-only "provided by the
 * orchestrator" list surfaced in the worker Environment editor
 * (`GET /api/worker-env-vars`). */
export const WORKER_SYSTEM_ENV_VARS: { name: string; description: string }[] = [
  { name: 'ENVIRONMENT', description: 'Environment config JSON (baked at create/rebuild) — id, name, network mode, allowed domains, Docker, setup + init script, env vars, exposed APIs, platform access, git provider access' },
  { name: 'WORKER', description: 'Worker identity & config JSON (baked at create/rebuild) — id, display name, repos, setup + init script, git identity, git providers. The worker fetches its live scripts from the orchestrator at boot; these are the fallback' },
  { name: 'WORKER_ID', description: "This worker's UUID (the id used by every worker API route)" },
  { name: 'ORCHESTRATOR_URL', description: 'Base URL of the orchestrator API (used by worker-self calls)' },
  { name: 'WORKER_CONTAINER_NAME', description: "This worker's Docker container name" },
  { name: 'AGENTOR_WORKER_TOKEN', description: "Secret that proves this worker's identity to the orchestrator: worker-self calls send it as the X-Agentor-Worker-Token header (the agentor CLI does this). New for every container (create, rebuild, unarchive, import); never print or share it" },
  { name: 'AGENTOR_PLATFORM_ACCESS', description: "How much of the platform this worker may control on its owner's behalf: none, self or owner (from the environment)" },
  { name: 'EXPOSE_PORT_MAPPINGS', description: 'Whether the worker-self port-mapping API is exposed (from Expose APIs)' },
  { name: 'EXPOSE_DOMAIN_MAPPINGS', description: 'Whether the worker-self domain-mapping API is exposed (from Expose APIs)' },
  { name: 'EXPOSE_USAGE', description: 'Whether the worker-self usage API is exposed (from Expose APIs)' },
];

/** Names the worker's boot runner depends on — keep in sync with
 * `ENV_RESERVED_RE` in `worker/agentor/lib/common.sh`: the runner's own state
 * (`PHASE_*`, internal `AGENTOR_*` paths and flags, `AGENT_*`), variables that
 * change how every bash parses and runs (`BASH_ENV`, `ENV`, `IFS`) and tmux's
 * session variables. In the container env (account env vars) they would derail
 * every boot phase; in an environment's `envVars` the boot skips them with a
 * warning. Both inputs reject them up front instead. Tunables such as
 * `AGENTOR_SETUP_TIMEOUT` are not reserved. */
export const WORKER_BOOT_RESERVED_ENV_RE =
  /^(PHASE_[A-Za-z0-9_]*|AGENTOR_(ENV_LOADED|BOOT_MS|HOME|RUN|LOG_DIR|ENV_FILE|SETTINGS_FILE|EVENTS_FILE|STATUS_FILE|GUIDE_FILE|STATE_DIR|API|WORKER_TOKEN|PLATFORM_ACCESS|INIT_KIND|MCP_NAME|MCP_URL)|AGENT_(USER|HOME|DATA|ID|DIR)|BASH_ENV|ENV|IFS|TMUX|TMUX_PANE|TMUX_TMPDIR)$/;

const WORKER_SYSTEM_ENV_NAMES = new Set(WORKER_SYSTEM_ENV_VARS.map((v) => v.name));

/** Whether an environment's `envVars` line may not set `key`: an
 * orchestrator-provided variable or a name the boot runner depends on. */
export function isReservedEnvironmentEnvVar(key: string): boolean {
  return WORKER_SYSTEM_ENV_NAMES.has(key) || WORKER_BOOT_RESERVED_ENV_RE.test(key);
}

/** Reserved env var names that must not appear in a user's env vars: the
 * orchestrator-injected names (`WORKER_SYSTEM_ENV_VARS`), three OS-level vars
 * the entrypoint relies on, and the boot runner's names
 * (`WORKER_BOOT_RESERVED_ENV_RE`). */
const RESERVED_KEYS = new Set<string>([
  ...WORKER_SYSTEM_ENV_NAMES,
  'HOME',
  'PATH',
  'USER',
]);

export function zeroUserEnvVars(userId: string): UserEnvVars {
  return {
    userId,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    envVars: [],
  };
}

/** Look up a single env var's value by name (empty string if unset). */
export function getUserEnvVar(env: UserEnvVars, key: string): string {
  return env.envVars.find((e) => e.key === key)?.value ?? '';
}

const FILENAME = 'env-vars.json';

/** Per-user env vars, persisted as a single JSON object at
 * `<DATA_DIR>/users/<userId>/env-vars.json`. The file carries the owner `userId`
 * (matching the directory name) like every other user-scoped resource.
 *
 * Serialized writes per user via an in-memory save queue. */
export class UserEnvVarStore {
  private items = new Map<string, UserEnvVars>();
  private dataDir: string;
  private saveQueues = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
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
    // Load each user independently — a single corrupt env-vars file must not
    // crash the boot for everyone else (mirrors UserScopedJsonStore.init).
    const results = await Promise.allSettled(
      userIds
        .filter((userId) => !userId.startsWith('.'))
        .map((userId) => this.loadUser(userId)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        useLogger().error(
          `[user-env-store] skipped a corrupt/unreadable ${FILENAME} during init: ${result.reason instanceof Error ? result.reason.message : result.reason}`,
        );
      }
    }
  }

  async loadUser(userId: string): Promise<void> {
    const filePath = this.filePath(userId);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      useLogger().error(`[user-env-store] failed to load ${filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
    let parsed: Partial<UserEnvVars>;
    try {
      parsed = JSON.parse(raw) as Partial<UserEnvVars>;
    } catch (err: unknown) {
      // Corrupt JSON (e.g. truncated write). Quarantine (log + skip) rather than
      // crash the load for every other user.
      useLogger().error(`[user-env-store] corrupt ${filePath} — skipping this user: ${err instanceof Error ? err.message : err}`);
      return;
    }
    const now = new Date().toISOString();
    // Tolerate a (valid-JSON) file that predates the uniform `envVars` list — a
    // missing/non-array `envVars` loads as an empty list rather than breaking the
    // renderer. `userId` is always taken from the directory name, not the file.
    this.items.set(userId, {
      userId,
      createdAt: parsed.createdAt ?? now,
      updatedAt: parsed.updatedAt ?? now,
      envVars: Array.isArray(parsed.envVars) ? parsed.envVars : [],
    });
  }

  list(): UserEnvVars[] {
    return Array.from(this.items.values());
  }

  getOrDefault(userId: string): UserEnvVars {
    return this.items.get(userId) ?? zeroUserEnvVars(userId);
  }

  async upsert(userId: string, input: UserEnvVarsInput): Promise<UserEnvVars> {
    const existing = this.items.get(userId) ?? zeroUserEnvVars(userId);
    const envVars = input.envVars !== undefined
      ? sanitizeEnvVars(input.envVars)
      : existing.envVars;

    const merged: UserEnvVars = {
      userId,
      createdAt: existing.createdAt && existing.createdAt !== new Date(0).toISOString()
        ? existing.createdAt
        : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      envVars,
    };
    this.items.set(userId, merged);
    await this.persist(userId);
    useLogger().debug(`[user-env-store] upserted env vars for user ${userId}`);
    return merged;
  }

  async delete(userId: string): Promise<void> {
    if (!this.items.has(userId)) return;
    this.items.delete(userId);
    try {
      await rm(this.filePath(userId), { force: true });
    } catch {
      // best effort — directory may already be gone
    }
    useLogger().info(`[user-env-store] removed env vars for user ${userId}`);
  }

  private filePath(userId: string): string {
    return join(this.dataDir, 'users', userId, FILENAME);
  }

  private persist(userId: string): Promise<void> {
    const prev = this.saveQueues.get(userId) ?? Promise.resolve();
    const next = prev.then(() => this.write(userId));
    this.saveQueues.set(userId, next.catch(() => {}));
    return next;
  }

  private async write(userId: string): Promise<void> {
    const entry = this.items.get(userId);
    if (!entry) return;
    const filePath = this.filePath(userId);
    try {
      await mkdir(join(this.dataDir, 'users', userId), { recursive: true });
      // Persist the full record (incl. `userId`) like every user-scoped resource.
      // Atomic write — temp file + rename, so a hard kill mid-write can't leave a
      // truncated file that crashes the next boot's parse.
      const tmpPath = `${filePath}.tmp.${process.pid}`;
      await writeFile(tmpPath, JSON.stringify(entry, null, 2));
      await rename(tmpPath, filePath);
    } catch (err) {
      useLogger().error(`[user-env-store] failed to save ${filePath}: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  }
}

/** Validate + dedupe a user's env var list. All env vars (predefined + custom)
 * go through the same checks: key format `[A-Z_][A-Z0-9_]*`, not a reserved name,
 * no duplicates. Empty-keyed entries are dropped. */
function sanitizeEnvVars(input: UserEnvVar[]): UserEnvVar[] {
  if (!Array.isArray(input)) throw new Error('envVars must be an array');
  const out: UserEnvVar[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    if (!entry || typeof entry.key !== 'string' || typeof entry.value !== 'string') continue;
    const key = entry.key.trim();
    if (!key) continue;
    if (!USER_ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid env var name: "${key}". Must match ${USER_ENV_KEY_RE}.`);
    }
    if (RESERVED_KEYS.has(key) || WORKER_BOOT_RESERVED_ENV_RE.test(key)) {
      throw new Error(`"${key}" is reserved and cannot be set as an env var.`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate env var name: "${key}"`);
    }
    seen.add(key);
    out.push({ key, value: entry.value });
  }
  return out;
}

/** Render user env vars as a list of `KEY=VALUE` strings, skipping empty values.
 * Order follows the stored list; later entries shadow earlier ones on key clash. */
export function renderUserEnvVars(env: UserEnvVars): string[] {
  const merged = new Map<string, string>();
  for (const { key, value } of env.envVars) {
    if (value) merged.set(key, value);
  }
  return [...merged.entries()].map(([k, v]) => `${k}=${v}`);
}
