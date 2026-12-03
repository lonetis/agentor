import { randomUUID } from 'node:crypto';
import { DefaultsStore } from './defaults-store';
import { UserScopedJsonStore } from './user-scoped-store';
import { builtInId, type BuiltInEnvironment } from './built-in-content';
import { DEFAULT_EXPOSE_APIS, PLATFORM_ACCESS_LEVELS } from '../../shared/types';
import type { EnvironmentInfo, ExposeApis, NetworkMode, PlatformAccess } from '../../shared/types';

/** Server name for the shared `EnvironmentInfo` shape. */
export type Environment = EnvironmentInfo;

/** The configurable fields of an environment (everything but identity/ownership). */
export type EnvironmentFields = Omit<Environment, 'id' | 'builtIn' | 'userId' | 'createdAt' | 'updatedAt'>;

/** A partial update. `exposeApis` is merged onto the existing flags, so a client
 * may send only the flags it changes. */
export type EnvironmentPatch = Partial<Omit<EnvironmentFields, 'exposeApis'>> & { exposeApis?: Partial<ExposeApis> };

/** Id of the built-in default environment — the fallback used when a worker
 * has no explicit `environmentId`. Stable across restarts and installs (derived
 * UUID); it must never change because stored workers point at it. */
export const DEFAULT_ENVIRONMENT_ID = builtInId('environment', 'default');

export const NETWORK_MODES: readonly NetworkMode[] = ['full', 'package-managers', 'custom', 'block', 'block-all'];

/** Drop the `KEY=VALUE` lines whose key is in `keys` from an environment's
 * `envVars` text (the format the worker entrypoint exports line by line). */
export function withoutEnvVarLines(envVars: string, keys: Set<string>): string {
  return envVars
    .split('\n')
    .filter((line) => !keys.has(line.trim().split('=')[0]!.trim()))
    .join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exposed-API flags with every known key present: booleans from `raw` win,
 * anything missing or malformed comes from `base`. Unknown keys are dropped. */
export function normalizeExposeApis(raw: unknown, base: ExposeApis = DEFAULT_EXPOSE_APIS): ExposeApis {
  const src = isRecord(raw) ? raw : {};
  const out = { ...base };
  for (const key of Object.keys(DEFAULT_EXPOSE_APIS) as (keyof ExposeApis)[]) {
    if (typeof src[key] === 'boolean') out[key] = src[key] as boolean;
  }
  return out;
}

/** Bring a stored or imported environment into the current shape: fills keys
 * added since it was written, coerces malformed values to their defaults and
 * drops removed keys (e.g. `enabledCapabilityIds` / `enabledInstructionIds`).
 *
 * `platformAccess` migration: environments written before the setting existed
 * get `'self'` when they show an "untrusted code" setup — every git provider
 * withheld (`enabledGitProviderIds: []`) or the network blocked (`block` /
 * `block-all`); such a worker must not start acting as its owner after an
 * upgrade. Everything else gets `'owner'`. */
export function normalizeEnvironmentFields(raw: unknown): EnvironmentFields {
  const r = isRecord(raw) ? raw : {};
  const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
  const gitIds = r.enabledGitProviderIds;
  const enabledGitProviderIds = Array.isArray(gitIds)
    ? [...new Set(gitIds.filter((id): id is string => typeof id === 'string'))]
    : null;
  const networkMode: NetworkMode = NETWORK_MODES.includes(r.networkMode as NetworkMode) ? r.networkMode as NetworkMode : 'full';
  const looksRestricted = (Array.isArray(gitIds) && gitIds.length === 0) || networkMode === 'block' || networkMode === 'block-all';
  const platformAccess: PlatformAccess = PLATFORM_ACCESS_LEVELS.includes(r.platformAccess as PlatformAccess)
    ? r.platformAccess as PlatformAccess
    : looksRestricted ? 'self' : 'owner';
  return {
    name: str(r.name).trim() || 'Unnamed environment',
    cpuLimit: typeof r.cpuLimit === 'number' && Number.isFinite(r.cpuLimit) && r.cpuLimit >= 0 ? r.cpuLimit : 0,
    memoryLimit: str(r.memoryLimit).trim(),
    networkMode,
    allowedDomains: Array.isArray(r.allowedDomains)
      ? r.allowedDomains.filter((d): d is string => typeof d === 'string' && d.trim() !== '').map((d) => d.trim())
      : [],
    includePackageManagerDomains: r.includePackageManagerDomains === true,
    dockerEnabled: typeof r.dockerEnabled === 'boolean' ? r.dockerEnabled : true,
    envVars: str(r.envVars),
    setupScript: str(r.setupScript),
    initScript: str(r.initScript),
    exposeApis: normalizeExposeApis(r.exposeApis),
    platformAccess,
    enabledGitProviderIds,
  };
}

/** `normalizeEnvironmentFields` plus identity. Returns null for a record that
 * has no usable id (it cannot be referenced and is dropped). */
export function normalizeEnvironment(raw: unknown): Environment | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  const now = new Date().toISOString();
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : now;
  return {
    id: raw.id,
    builtIn: raw.builtIn === true,
    userId: typeof raw.userId === 'string' && raw.userId ? raw.userId : null,
    createdAt,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt,
    ...normalizeEnvironmentFields(raw),
  };
}

function snapshotBuiltIn(source: BuiltInEnvironment, createdAt: string, updatedAt: string): Environment {
  const env = normalizeEnvironment({ ...source, id: source.id, builtIn: true, userId: null, createdAt, updatedAt })!;
  // A source file without `platformAccess` must not inherit the migration rule
  // meant for old stored records — new defaults grant `owner`.
  if (!PLATFORM_ACCESS_LEVELS.includes(source.platformAccess)) env.platformAccess = 'owner';
  return env;
}

/** Environments: exactly one global built-in default (`builtIn: true`,
 * `userId: null`) at `<DATA_DIR>/defaults/environments.json`, plus user-created
 * environments at `<DATA_DIR>/users/<userId>/environments.json`.
 *
 * The default is seeded from `server/built-in/environments/default.json` only
 * when it is missing; afterwards it belongs to the admins (editable, never
 * deletable, resettable via `resetBuiltIn`). Every record is normalized on load
 * so older data gains new fields and loses removed ones. */
export class EnvironmentStore extends UserScopedJsonStore<string, Environment> {
  private defaults: DefaultsStore<Environment>;

  constructor(dataDir: string) {
    super(dataDir, 'environments.json', (e) => e.id);
    this.defaults = new DefaultsStore<Environment>(dataDir, 'environments.json', (e) => e.id, (raw) => {
      const env = normalizeEnvironment(raw);
      return env ? { ...env, builtIn: true, userId: null } : null;
    });
  }

  override async init(): Promise<void> {
    await this.defaults.init();
    await super.init();
    // Normalize user records in memory (stale keys dropped, new keys filled).
    // They are written back in the new shape on the owner's next write.
    for (const [userId, map] of this.items) {
      for (const [id, item] of map) {
        const env = normalizeEnvironment(item);
        if (!env) {
          map.delete(id);
          useLogger().warn(`[environment] dropped an invalid environment record of user ${userId}`);
          continue;
        }
        map.set(id, { ...env, builtIn: false, userId });
      }
      if (map.size === 0) this.items.delete(userId);
    }
  }

  /** Built-in default first, then by name. */
  override list(): Environment[] {
    const user = super.list().sort((a, b) => a.name.localeCompare(b.name));
    return [...this.defaults.list(), ...user];
  }

  getById(id: string): Environment | undefined {
    return this.defaults.get(id) ?? this.findWithOwner((e) => e.id === id)?.item;
  }

  /** The built-in default environment (always present after `seedBuiltIns`). */
  getDefault(): Environment | undefined {
    return this.defaults.get(DEFAULT_ENVIRONMENT_ID);
  }

  /** Seed the built-in environments that are missing; never overwrite an
   * existing (possibly admin-edited) one. Built-ins that are no longer defined
   * by a source file are removed so exactly the defined set stays `builtIn`. */
  async seedBuiltIns(sources: BuiltInEnvironment[]): Promise<void> {
    const now = new Date().toISOString();
    const sourceIds = new Set(sources.map((s) => s.id));
    for (const existing of this.defaults.list()) {
      if (!sourceIds.has(existing.id)) {
        await this.defaults.delete(existing.id);
        useLogger().warn(`[environment] removed unknown built-in environment '${existing.name}' (${existing.id})`);
      }
    }
    let seeded = 0;
    for (const source of sources) {
      if (this.defaults.has(source.id)) continue;
      await this.defaults.set(snapshotBuiltIn(source, now, now));
      seeded++;
    }
    await this.defaults.flush();
    if (seeded > 0) useLogger().info(`[environment] seeded ${seeded} built-in environment(s)`);
  }

  async create(data: EnvironmentPatch & { name: string; userId: string }): Promise<Environment> {
    if (!data.userId) throw new Error('create: userId is required for user environments');
    const now = new Date().toISOString();
    const env = normalizeEnvironment({
      ...data,
      exposeApis: { ...DEFAULT_EXPOSE_APIS, ...data.exposeApis },
      // New environments default to full platform access; the migration rule in
      // `normalizeEnvironmentFields` is only for records written before it existed.
      platformAccess: data.platformAccess ?? 'owner',
      id: randomUUID(),
      builtIn: false,
      userId: data.userId,
      createdAt: now,
      updatedAt: now,
    })!;
    await this.setItem(data.userId, env);
    useLogger().info(`[environment] created "${env.name}" (${env.id}) for user ${env.userId}`);
    return env;
  }

  /** Apply a partial update. The built-in default is updatable here — the
   * admin-only rule is enforced by the route. */
  async update(id: string, patch: EnvironmentPatch): Promise<Environment> {
    const builtIn = this.defaults.get(id);
    const owner = builtIn ? undefined : this.findWithOwner((e) => e.id === id);
    const existing = builtIn ?? owner?.item;
    if (!existing) throw new Error(`environment not found: ${id}`);
    const updated = normalizeEnvironment({
      ...existing,
      ...patch,
      exposeApis: { ...existing.exposeApis, ...patch.exposeApis },
      id: existing.id,
      builtIn: existing.builtIn,
      userId: existing.userId,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    })!;
    if (builtIn) await this.defaults.set(updated);
    else await this.setItem(owner!.userId, updated);
    useLogger().info(`[environment] updated '${updated.name}' (${id})`);
    return updated;
  }

  async delete(id: string): Promise<void> {
    if (this.defaults.has(id)) throw new Error('Cannot delete the built-in default environment');
    const owner = this.findWithOwner((e) => e.id === id);
    if (!owner) throw new Error(`environment not found: ${id}`);
    await this.deleteItem(owner.userId, id);
    useLogger().info(`[environment] deleted '${owner.item.name}' (${id})`);
  }

  /** Restore a built-in environment from its source definition, keeping its id
   * and `createdAt`. */
  async resetBuiltIn(id: string, source: BuiltInEnvironment): Promise<Environment> {
    const existing = this.defaults.get(id);
    if (!existing || source.id !== id) throw new Error(`built-in environment not found: ${id}`);
    const reset = snapshotBuiltIn(source, existing.createdAt, new Date().toISOString());
    await this.defaults.set(reset);
    useLogger().info(`[environment] reset built-in '${reset.name}' (${id}) to its defaults`);
    return reset;
  }
}
