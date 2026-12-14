import { randomUUID } from 'node:crypto';
import { nanoid } from 'nanoid';
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator';
import type { Config } from './config';
import { getAppType } from './apps';
import { createReadStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { createError } from 'h3';
import { DockerService, isValidMemoryLimit, validateMounts, protectedMountPaths, normalizeMountPath } from './docker';
import { TMUX_NOT_READY_RE } from './http-errors';
import type { EnvironmentJsonPayload, WorkerJsonPayload } from './docker';
import { zeroUserEnvVars } from './user-env-store';
import {
  WORKER_EXPORT_VERSION, BUNDLE_FILES,
  EXPORT_WORKSPACE_PATH, EXPORT_AGENTS_PATH, RESTORE_WORKSPACE_PARENT, RESTORE_AGENTS_PARENT,
  EXPORT_SECRET_PATHS, writeManifest, writeGzipFile, writeFilteredAgentsGz, writeFilteredRootfsGz,
  packBundle, extractBundle,
} from './worker-export';
import type { WorkerExportManifest } from './worker-export';
import { lookupWorkerToken } from './worker-token';
import type { AppInstanceInfo, TmuxWindow } from '../../shared/types';
import { getAllGitCloneDomains, getWithheldGitCredentialEnvVars, listGitProviders, listWorkerGitProviders, parseRepoConfigs, resolveEnabledGitProviderIds } from './git-providers';
import { getAllAgentApiDomains } from './agent-config';
import { getPackageManagerDomains } from './package-manager-domains';
import { withoutEnvVarLines, normalizeEnvironmentFields, DEFAULT_ENVIRONMENT_ID } from './environments';
import type { EnvironmentPatch } from './environments';
import { parseEnvironmentInput, parseScript } from './environment-input';
import { checkDomainMappingFields, checkPortMappingFields } from './mapping-input';
import { TraefikPortConflictError } from './traefik-manager';
import { getUserById } from './auth';
import { WORKSPACE_ROOT } from './validation';
import type { EnvironmentStore, Environment } from './environments';
import type { WorkerStore, WorkerRecord } from './worker-store';
import type { UserCredentialManager } from './user-credentials';
import type { UserEnvVarStore } from './user-env-store';
import type { StorageManager } from './storage';
import type { AuthContext } from './auth-helpers';
import { emitWorkerEvent } from './worker-events';
import { effectiveDockerEnabled, userMayUseHostMounts, isAdminUser } from './worker-privileges';
import { noteWorkerContainerStarted } from './worker-endpoint';
import { DEFAULT_EXPOSE_APIS } from '../../shared/types';
import type { ServiceStatus, ContainerInfo, ContainerStatus, CreateContainerRequest, UpdateContainerSettingsRequest, RepoConfig, MountConfig, UserEnvVars, WorkerExecResult, TmuxKeysInput, DesktopInputAction } from '../../shared/types';


interface ResolvedEnvConfig {
  cpuLimit?: number;
  memoryLimit?: string;
  dockerEnabled?: boolean;
  environmentJson: EnvironmentJsonPayload;
}

/** What a worker container was built with: the environment and the
 * rebuild-tier settings baked into its `ENVIRONMENT` / `WORKER` env JSON.
 * `mounts` is unknown (undefined) for containers created before `WORKER`
 * carried them. See `ContainerManager.buildConfigs`. */
interface BuildConfig {
  environmentId: string;
  repos: RepoConfig[];
  mounts?: MountConfig[];
}

/** A Docker error status (dockerode sets `statusCode`), if any. */
function dockerStatus(err: unknown): number | undefined {
  const code = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === 'number' ? code : undefined;
}

/** Thrown when a restored worker's per-worker images no longer exist — the
 * only case in which its captured filesystem is given up (see `resolveImageOpts`). */
class ImportedImageGoneError extends Error {}

/** 400 for an export bundle that cannot be restored (the message is shown to
 * the user; keep it ASCII, h3 strips other characters from status messages). */
function invalidBundle(message: string): Error {
  return createError({ statusCode: 400, statusMessage: `Invalid worker export bundle: ${message}` });
}

/** Order of the worker list: `sortOrder` ascending (unset last), then creation time. */
function compareWorkerOrder(
  a: { sortOrder?: number; createdAt: string },
  b: { sortOrder?: number; createdAt: string },
): number {
  const sa = a.sortOrder ?? Number.POSITIVE_INFINITY;
  const sb = b.sortOrder ?? Number.POSITIVE_INFINITY;
  if (sa !== sb) return sa < sb ? -1 : 1;
  return a.createdAt.localeCompare(b.createdAt);
}

function sameStringList(a: string[] | undefined, b: string[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** Exit code of `docker exec` when the command does not exist in the container. */
const EXEC_COMMAND_NOT_FOUND = 127;
/** Worker CLI command that rewrites `/run/agentor/ssh/` + the git signing config
 * from `GET /api/worker-self/ssh-keys` (see the worker image's `agentor` CLI). */
const SSH_KEYS_SYNC_COMMAND = ['agentor', 'ssh-keys', 'sync'];
const SSH_KEYS_SYNC_TIMEOUT_MS = 30_000;

/** The worker's UUID `id` — the only identifying label on a worker container.
 * Everything else (userId, config) lives in the WorkerStore record. The
 * `agentor.managed` label string is owned by `docker.ts` (read/written there). */
const WORKER_ID_LABEL = 'agentor.id';
/** Repo prefix for per-worker images created by `docker import` on restore. */
const IMPORT_IMAGE_PREFIX = 'agentor-import-';
/** Tag of a restored worker's raw rootfs import (see `ensureImportedWorkerImage`). */
const IMPORT_BASE_TAG = 'base';
/** Label on a derived image: id of the worker image it was derived from. */
const IMPORT_DERIVED_FROM_LABEL = 'agentor.import.worker-image-id';
/** Label on a derived image: the base image it was derived from. */
const IMPORT_BASE_LABEL = 'agentor.import.base';

/** `agentor-import-<id>:latest` → its repo and the `:base` tag next to it. */
function importedImageTags(importedImage: string): { repo: string; base: string } {
  const colon = importedImage.lastIndexOf(':');
  const repo = colon > importedImage.lastIndexOf('/') ? importedImage.slice(0, colon) : importedImage;
  return { repo, base: `${repo}:${IMPORT_BASE_TAG}` };
}

export const EXEC_DEFAULT_TIMEOUT_SECONDS = 60;
export const EXEC_MAX_TIMEOUT_SECONDS = 600;
/** Per-stream (stdout / stderr) output cap for `execCommand`. */
const EXEC_MAX_OUTPUT_BYTES = 1024 * 1024;
const TMUX_ENTER_DELAY_MS = 150;
/** How long a tmux call waits for the session of a worker that is starting. */
const TMUX_SESSION_WAIT_MS = 20_000;
/** The Xvfb display every worker runs (see worker/agentor/boot.d/40-display.sh). */
const WORKER_DISPLAY = ':99';

const XDOTOOL_BUTTONS = { click: '1', middle_click: '2', right_click: '3', double_click: '1' } as const;
const XDOTOOL_SCROLL_BUTTONS = { up: '4', down: '5', left: '6', right: '7' } as const;

/** Translate a desktop input action into xdotool arguments. Validation of the
 * action's fields happens in the route; this only maps shapes. */
function xdotoolArgs(input: DesktopInputAction): string[] {
  const at = (x?: number, y?: number) => (x !== undefined && y !== undefined ? ['mousemove', '--sync', String(x), String(y)] : []);
  switch (input.action) {
    case 'click':
    case 'middle_click':
    case 'right_click':
      return [...at(input.x, input.y), 'click', XDOTOOL_BUTTONS[input.action]];
    case 'double_click':
      return [...at(input.x, input.y), 'click', '--repeat', '2', '--delay', '80', XDOTOOL_BUTTONS.double_click];
    case 'move':
      return at(input.x, input.y);
    case 'drag':
      return [...at(input.x, input.y), 'mousedown', '1', 'mousemove', '--sync', String(input.toX), String(input.toY), 'mouseup', '1'];
    case 'scroll':
      return [...at(input.x, input.y), 'click', '--repeat', String(input.amount ?? 3), XDOTOOL_SCROLL_BUTTONS[input.direction ?? 'down']];
    case 'type':
      return ['type', '--delay', '12', '--', input.text ?? ''];
    case 'key':
      return ['key', '--', ...(input.keys ?? '').split(/\s+/).filter(Boolean)];
  }
}

export class ContainerManager {
  /** Keyed by the worker's UUID `id` (stable across rebuild/unarchive). */
  private containers: Map<string, ContainerInfo> = new Map();
  private dockerService: DockerService;
  private config: Config;
  private environmentStore?: EnvironmentStore;
  private workerStore?: WorkerStore;
  private userCredentialManager?: UserCredentialManager;
  private userEnvStore?: UserEnvVarStore;
  private storageManager?: StorageManager;
  /** Workers whose rebuild is in progress — a second rebuild of the same worker
   * (e.g. a self-rebuild racing a dashboard click) is refused with 409. */
  private rebuilding = new Set<string>();
  /** Workers whose container `remove()` / `archive()` is taking down — `sync()`
   * must not mistake the disappearing container for an outside removal. */
  private detaching = new Set<string>();
  /** Bumped by every in-memory lifecycle change (`setEntry` / `deleteEntry`). */
  private mutationSeq = 0;
  /** Worker id → `mutationSeq` of its latest in-memory lifecycle change, kept
   * until a `sync()` whose Docker snapshot postdates it. See `sync()`. */
  private lastMutation = new Map<string, number>();
  private syncsInFlight = 0;
  /** Docker container id → what that container was built with (`null`: it has
   * no readable payload). Recorded when this process creates a container and
   * read back from `docker inspect` (`sync()`) for containers it did not
   * create, e.g. after an orchestrator restart. Runtime only — the container
   * itself is the source of truth. Used for:
   *   - the environment a worker is RUNNING with (`getBuiltEnvironmentId`):
   *     an environment switch applies on rebuild, so worker-self gates and live
   *     settings follow the built environment, not the assigned one;
   *   - `pendingRebuild`: whether the stored rebuild-tier settings still differ
   *     from the container (reverting an edit clears the flag). */
  private buildConfigs = new Map<string, BuildConfig | null>();
  /** Set once a malformed `DEFAULT_MEMORY_LIMIT` was reported. */
  private warnedDefaultMemoryLimit = false;
  constructor(dockerService: DockerService, config: Config) {
    this.dockerService = dockerService;
    this.config = config;
  }

  setEnvironmentStore(store: EnvironmentStore): void {
    this.environmentStore = store;
  }

  setWorkerStore(store: WorkerStore): void {
    this.workerStore = store;
  }

  setUserCredentialManager(manager: UserCredentialManager): void {
    this.userCredentialManager = manager;
  }

  setUserEnvStore(store: UserEnvVarStore): void {
    this.userEnvStore = store;
  }

  setStorageManager(manager: StorageManager): void {
    this.storageManager = manager;
  }

  /** Build the globally unique Docker container name from the worker's UUID `id`:
   * `<containerPrefix>-<id>`. UUIDs are DNS-label-safe. */
  buildContainerName(id: string): string {
    return `${this.config.containerPrefix}-${id}`;
  }

  /** VS Code tunnel name — must be 3-20 alphanumeric + hyphens. The worker `id`
   * already guarantees global uniqueness; take a userId-prefixed slice so it
   * fits the length cap. */
  private buildTunnelName(userId: string, workerId: string): string {
    const shortId = userId.slice(0, 8);
    return `${shortId}-${workerId}`.slice(0, 20);
  }

  private async resolveUserEnvAndBinds(
    userId: string,
    envConfig: ResolvedEnvConfig,
  ): Promise<{ userEnv: UserEnvVars; credentialBinds: string[] }> {
    let userEnv = this.userEnvStore?.getOrDefault(userId) ?? zeroUserEnvVars(userId);
    // The owner's tokens for git providers the environment does not enable
    // never reach the worker, so neither git, gh, glab nor the DinD registry
    // login can authenticate as the owner there.
    const withheld = getWithheldGitCredentialEnvVars(envConfig.environmentJson.enabledGitProviderIds);
    if (withheld.size > 0) {
      userEnv = { ...userEnv, envVars: userEnv.envVars.filter((e) => !withheld.has(e.key)) };
    }
    const credentialBinds: string[] = [];
    if (this.userCredentialManager && userId) {
      await this.userCredentialManager.ensureUserDir(userId);
      credentialBinds.push(...this.userCredentialManager.getBindMountsForUser(userId));
    }
    if (this.storageManager && userId) {
      await this.storageManager.ensureUserSshDir(userId);
      try {
        credentialBinds.push(this.storageManager.getSshAuthorizedKeysBind(userId));
      } catch (err) {
        useLogger().warn(
          `[container] unable to build ssh authorized_keys bind for user ${userId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return { userEnv, credentialBinds };
  }

  /** Build the `WORKER` env JSON: the worker's own settings plus what is
   * resolved live at build time — the owner's git identity (the worker references
   * the owner by `userId` only, so name/email always reflect the current profile),
   * the git provider registry the entrypoint sets up auth and clones from, and
   * the symlinks to the owner's shared agent logins (`credentialLinks`). */
  private buildWorkerJson(
    userId: string,
    worker: { id: string; displayName: string; repos?: RepoConfig[]; mounts?: MountConfig[]; setupScript?: string; initScript?: string },
  ): WorkerJsonPayload {
    const user = getUserById(userId);
    return {
      id: worker.id,
      displayName: worker.displayName,
      repos: worker.repos ?? [],
      mounts: worker.mounts ?? [],
      setupScript: worker.setupScript ?? '',
      initScript: worker.initScript ?? '',
      gitName: user?.name ?? '',
      gitEmail: user?.email ?? '',
      gitProviders: listWorkerGitProviders(),
      credentialLinks: this.userCredentialManager?.getLinksForUser(userId) ?? [],
    };
  }

  private resolveEnvironmentConfig(environmentId?: string): ResolvedEnvConfig {
    if (!this.environmentStore) {
      return {
        environmentJson: {
          id: DEFAULT_ENVIRONMENT_ID,
          name: 'default',
          networkMode: 'full',
          allowedDomains: [],
          dockerEnabled: true,
          setupScript: '',
          initScript: '',
          envVars: '',
          exposeApis: { ...DEFAULT_EXPOSE_APIS },
          platformAccess: 'owner',
          enabledGitProviderIds: resolveEnabledGitProviderIds(null),
        },
      };
    }

    const resolvedId = environmentId || DEFAULT_ENVIRONMENT_ID;
    const env = this.environmentStore.getById(resolvedId);
    if (!env) throw new Error(`Environment not found: ${resolvedId}`);

    let domains: string[] = [];
    if (env.networkMode === 'package-managers') {
      domains = [...getPackageManagerDomains()];
    } else if (env.networkMode === 'custom') {
      domains = [...env.allowedDomains];
      if (env.includePackageManagerDomains) {
        domains.push(...getPackageManagerDomains());
      }
    }

    if (env.networkMode !== 'full' && env.networkMode !== 'block-all') {
      domains.push(...(getAllAgentApiDomains()));
      domains.push(...getAllGitCloneDomains());
    }

    // Docker-in-Docker = a privileged container (root on the host): a regular
    // user's environment only gets it with ALLOW_USER_DOCKER=true, also when it
    // was saved with `dockerEnabled: true` before that rule existed.
    const dockerEnabled = effectiveDockerEnabled(env);
    if (env.dockerEnabled && !dockerEnabled) {
      useLogger().warn(`[container] environment '${env.name}' (${env.id}) enables Docker-in-Docker, but its owner is not an admin and ALLOW_USER_DOCKER is off - building without it`);
    }
    const enabledGitProviderIds = resolveEnabledGitProviderIds(env.enabledGitProviderIds);

    return {
      cpuLimit: env.cpuLimit != null ? env.cpuLimit : undefined,
      memoryLimit: env.memoryLimit || undefined,
      dockerEnabled,
      environmentJson: {
        id: env.id,
        name: env.name,
        networkMode: env.networkMode || 'full',
        allowedDomains: domains,
        dockerEnabled,
        setupScript: env.setupScript || '',
        initScript: env.initScript || '',
        // The selection also wins over git tokens written into the
        // environment's own env vars.
        envVars: withoutEnvVarLines(env.envVars || '', getWithheldGitCredentialEnvVars(enabledGitProviderIds)),
        exposeApis: { ...DEFAULT_EXPOSE_APIS, ...env.exposeApis },
        platformAccess: env.platformAccess,
        enabledGitProviderIds,
      },
    };
  }

  /** Derive the effective resource limits + DinD flag for a worker from its
   * resolved environment config, falling back to the orchestrator defaults.
   * Identical across create/rebuild/unarchive/import — extracted so the four
   * lifecycle paths can never drift. */
  private deriveLimits(env: ResolvedEnvConfig): { cpuLimit?: number; memoryLimit?: string; dockerEnabled: boolean } {
    // An environment's 0 / empty limit means "none set", so the orchestrator
    // defaults (DEFAULT_CPU_LIMIT / DEFAULT_MEMORY_LIMIT) apply; both unset
    // (or 0) means unlimited.
    return {
      cpuLimit: env.cpuLimit || this.config.defaultCpuLimit || undefined,
      memoryLimit: env.memoryLimit || this.defaultMemoryLimit(),
      dockerEnabled: env.dockerEnabled ?? true,
    };
  }

  /** `DEFAULT_MEMORY_LIMIT`, or undefined when unset or malformed. A malformed
   * value would make every create on an environment without its own limit fail
   * ("Invalid memory limit"), so it is reported once and ignored instead. */
  private defaultMemoryLimit(): string | undefined {
    const limit = this.config.defaultMemoryLimit?.trim();
    if (!limit) return undefined;
    if (isValidMemoryLimit(limit)) return limit;
    if (!this.warnedDefaultMemoryLimit) {
      this.warnedDefaultMemoryLimit = true;
      useLogger().error(`[container] DEFAULT_MEMORY_LIMIT "${limit}" is not a memory size such as 512m or 4g - ignored (workers without an environment memory limit run unlimited)`);
    }
    return undefined;
  }

  /** Record what a container this process just created was built with. */
  private recordBuild(containerId: string, cfg: BuildConfig): void {
    this.buildConfigs.set(containerId, {
      environmentId: cfg.environmentId,
      repos: cfg.repos.map((r) => ({ ...r })),
      mounts: (cfg.mounts ?? []).map((m) => ({ ...m })),
    });
  }

  /** What the worker's current container was built with, if known. */
  private buildConfigOf(info: ContainerInfo): BuildConfig | undefined {
    return info.containerId ? this.buildConfigs.get(info.containerId) ?? undefined : undefined;
  }

  /** The id of the environment the worker's container was BUILT with — the
   * environment it is actually running (firewall, Docker, env vars, git
   * credentials). Differs from the assigned `environmentId` while a switch is
   * pending (`pendingRebuild`). Undefined when not known (no container, or a
   * container whose payload could not be read): callers then fall back to the
   * assigned environment. */
  getBuiltEnvironmentId(id: string): string | undefined {
    const info = this.containers.get(id);
    return info ? this.buildConfigOf(info)?.environmentId : undefined;
  }

  /** Whether the stored rebuild-tier settings differ from `build`. Null when
   * that cannot be told (the container predates the mounts in its payload). */
  private differsFromBuild(info: { environmentId?: string; repos?: RepoConfig[]; mounts?: MountConfig[] }, build: BuildConfig): boolean | null {
    if (!build.mounts) return null;
    return (info.environmentId || DEFAULT_ENVIRONMENT_ID) !== build.environmentId
      || ContainerManager.normRepos(info.repos) !== ContainerManager.normRepos(build.repos)
      || ContainerManager.normMounts(info.mounts) !== ContainerManager.normMounts(build.mounts);
  }

  /** Read the build config of every listed container this process has not seen
   * yet (one `docker inspect` per container id, ever). A failed inspect is
   * retried on the next sync. Entries of containers that are gone are dropped. */
  private async loadBuildConfigs(dockerContainers: { Id: string }[]): Promise<void> {
    await Promise.all(dockerContainers
      .filter((dc) => !this.buildConfigs.has(dc.Id))
      .map(async (dc) => {
        try {
          this.buildConfigs.set(dc.Id, await this.dockerService.readWorkerBuildConfig(dc.Id));
        } catch (err) {
          useLogger().debug(`[container] could not inspect ${dc.Id.slice(0, 12)}: ${err instanceof Error ? err.message : err}`);
        }
      }));
    const listed = new Set(dockerContainers.map((dc) => dc.Id));
    // A container created after the listing was taken is not listed yet but is
    // already registered in memory — keep its entry.
    const registered = new Set([...this.containers.values()].map((c) => c.containerId));
    for (const containerId of this.buildConfigs.keys()) {
      if (!listed.has(containerId) && !registered.has(containerId)) this.buildConfigs.delete(containerId);
    }
  }

  private static readonly STATE_MAP: Record<string, ContainerStatus> = {
    running: 'running',
    exited: 'stopped',
    created: 'creating',
    dead: 'error',
    removing: 'removing',
  };

  /** Record a lifecycle change of a worker's in-memory entry (create, start,
   * stop, rebuild, …). `sync()` keeps such an entry over a Docker snapshot that
   * was taken before the change. */
  private setEntry(info: ContainerInfo): void {
    this.containers.set(info.id, info);
    this.lastMutation.set(info.id, ++this.mutationSeq);
  }

  /** Drop a worker's in-memory entry; an older `sync()` snapshot that still
   * lists its container must not bring it back. */
  private deleteEntry(id: string): void {
    this.containers.delete(id);
    this.lastMutation.set(id, ++this.mutationSeq);
  }

  /** Start a freshly created worker container whose entry (status `running`,
   * container id and name) the caller has ALREADY registered with `setEntry`.
   * The boot fetches `GET /api/worker-self/settings` about a second after start
   * and retries for only ~15 s before falling back to the scripts baked into
   * the container; `requireWorkerSelf` answers 401 / 409 until the worker is in
   * the map as running and its address is in the IP cache. Registering first
   * and flagging the start for the IP cache makes the very first call succeed.
   * Callers roll back their entry when this throws.
   *
   * After the start the entry is marked once more: a list poll whose Docker
   * snapshot was requested after the registration but answered before the
   * start saw the container `created` and would otherwise leave the worker
   * `creating` (worker-self calls answer 409 then) until the next poll. */
  private async startRegistered(id: string, container: { id: string; start(): Promise<unknown> }): Promise<void> {
    await container.start();
    noteWorkerContainerStarted();
    const current = this.containers.get(id);
    if (current && current.containerId === container.id) {
      current.status = 'running';
      this.setEntry(current);
    }
  }

  async sync(): Promise<void> {
    // The dashboard's list poll syncs while lifecycle operations run. A Docker
    // snapshot taken before a create / rebuild / restart / import finished would
    // drop the new worker, or reset it to `creating` / `stopped`, until the next
    // poll — and worker-self calls (the boot fetches its settings about a second
    // after start) would fail with 401 / 409 meanwhile. Entries changed after
    // the snapshot was requested therefore win over it.
    const snapshotSeq = this.mutationSeq;
    this.syncsInFlight++;
    let dockerContainers: Awaited<ReturnType<DockerService['listContainers']>>;
    try {
      dockerContainers = await this.dockerService.listContainers();
      // Inside the snapshot window, so lifecycle changes made meanwhile count
      // as newer than the snapshot.
      await this.loadBuildConfigs(dockerContainers);
    } finally {
      this.syncsInFlight--;
    }
    const newer = new Map<string, ContainerInfo | undefined>();
    for (const [id, seq] of this.lastMutation) {
      if (seq > snapshotSeq) newer.set(id, this.containers.get(id));
      // A change older than this snapshot is reflected in it — forget it, unless
      // another sync is still waiting for an even older snapshot.
      else if (this.syncsInFlight === 0) this.lastMutation.delete(id);
    }

    const previous = [...this.containers.values()];
    this.containers.clear();

    for (const dc of dockerContainers) {
      const containerName = dc.Names[0]?.replace(/^\//, '') || dc.Id.slice(0, 12);
      const labels = dc.Labels ?? {};
      // The worker UUID `id` is the only identifying label; resolve the
      // authoritative record (with userId + config) from the WorkerStore.
      const labelId = labels[WORKER_ID_LABEL] ?? '';
      const worker = labelId ? this.workerStore?.findById(labelId) : undefined;

      // A managed container without the label (hand-made, or from a pre-UUID
      // version) is keyed by its Docker id, so two of them cannot collide.
      const id = worker?.id || labelId || dc.Id;
      const now = new Date().toISOString();

      this.containers.set(id, {
        id,
        userId: worker?.userId ?? '',
        createdAt: worker?.createdAt ?? now,
        updatedAt: worker?.updatedAt ?? now,
        containerId: dc.Id,
        containerName,
        displayName: worker?.displayName ?? containerName,
        imageName: dc.Image,
        imageId: dc.ImageID,
        status: ContainerManager.STATE_MAP[dc.State] || 'error',
        repos: worker?.repos,
        mounts: worker?.mounts,
        setupScript: worker?.setupScript,
        initScript: worker?.initScript,
        sshKeyIds: worker?.sshKeyIds,
        gitSigningKeyId: worker?.gitSigningKeyId,
        sortOrder: worker?.sortOrder,
        environmentId: worker?.environmentId,
        pendingRebuild: worker?.pendingRebuild,
        importedImage: worker?.importedImage,
      });
    }

    for (const c of previous) {
      if (this.containers.has(c.id) || newer.has(c.id)) continue;
      if (!c.containerId || this.rebuilding.has(c.id) || this.detaching.has(c.id)) {
        // A worker mid-rebuild (old container removed, new one not created
        // yet), whose rebuild failed, or that is being removed / archived.
        // Docker cannot rediscover it, so keep it as it is.
        this.containers.set(c.id, c);
        continue;
      }
      // Its container disappeared outside Agentor (e.g. `docker container
      // prune` removes every stopped worker). The worker still exists (record,
      // volumes, mappings): keep it listed without a container, so the user
      // can rebuild, archive or remove it — instead of it vanishing from both
      // lists until the next orchestrator start archives it.
      if (this.workerStore?.findById(c.id)?.status !== 'active') continue;
      useLogger().warn(`[container] the container of worker ${c.displayName} (${c.containerName}) was removed outside Agentor - rebuild the worker to recreate it`);
      this.containers.set(c.id, { ...c, containerId: '', status: 'error', updatedAt: new Date().toISOString() });
    }

    for (const [id, info] of newer) {
      if (info) this.containers.set(id, info);
      else this.containers.delete(id);
    }

    useLogger().debug(`[container] synced ${this.containers.size} containers`);
  }

  /** Every active worker, in the user-defined order (`sortOrder`, then
   * creation time). */
  list(): ContainerInfo[] {
    return Array.from(this.containers.values()).sort(compareWorkerOrder);
  }

  /** Whether a rebuild of this worker is in progress. */
  isRebuilding(id: string): boolean {
    return this.rebuilding.has(id);
  }

  /** Next `sortOrder` for a new worker: one past the highest value of any
   * worker (every owner, active and archived). `sortOrder` is one global number
   * space, so an admin's merged list and each user's own list agree on the
   * order, and a new worker lands at the end of both. */
  private nextSortOrder(): number {
    let max = -1;
    for (const c of this.containers.values()) {
      if (typeof c.sortOrder === 'number') max = Math.max(max, c.sortOrder);
    }
    for (const w of this.workerStore?.list() ?? []) {
      if (typeof w.sortOrder === 'number') max = Math.max(max, w.sortOrder);
    }
    return max + 1;
  }

  /** Apply a user-defined order to the listed workers. `ids` are active worker
   * ids in the desired order; each must belong to the caller (admins may pass
   * any owner's workers). `sortOrder` is one global number space: the listed
   * workers' current positions are collected, sorted, and handed out again in
   * the requested order — so they swap places among themselves while every
   * other worker (another user's, or one the caller did not list) keeps its
   * position. A user's list and an admin's merged list therefore stay
   * consistent. Returns the caller's (admins: every) worker list in the new
   * order. */
  async reorder(auth: AuthContext, ids: string[]): Promise<ContainerInfo[]> {
    const isAdmin = auth.user.role === 'admin';
    const seen = new Set<string>();
    const listed: ContainerInfo[] = [];
    for (const id of ids) {
      if (seen.has(id)) throw createError({ statusCode: 400, statusMessage: `Duplicate worker id: ${id}` });
      seen.add(id);
      const info = this.containers.get(id);
      if (!info) throw createError({ statusCode: 400, statusMessage: `Unknown worker id: ${id} (archived workers cannot be reordered)` });
      if (!isAdmin && info.userId !== auth.user.id) {
        throw createError({ statusCode: 403, statusMessage: `Forbidden: worker ${id} belongs to another user` });
      }
      listed.push(info);
    }

    const changed = new Map<string, ContainerInfo>();
    const assign = (info: ContainerInfo, sortOrder: number) => {
      if (info.sortOrder === sortOrder) return;
      info.sortOrder = sortOrder;
      changed.set(info.id, info);
    };
    // Slots must be distinct for a permutation to express the order. Workers
    // without a position (created before ordering existed) or sharing one
    // (an unarchived worker keeps its old position) get fresh positions first,
    // keeping today's order.
    const active = this.list();
    const positions = active.map((c) => c.sortOrder);
    if (positions.some((p) => typeof p !== 'number') || new Set(positions).size !== positions.length) {
      active.forEach((info, position) => assign(info, position));
    }
    const slots = listed.map((info) => info.sortOrder!).sort((a, b) => a - b);
    listed.forEach((info, i) => assign(info, slots[i]!));

    // Persist from the entries just updated. All writes are issued at once:
    // each upsert updates the store's in-memory record synchronously, so a list
    // poll's sync that runs while the files are written already sees the new
    // positions. A container without a worker record (no owner) is never persisted.
    await Promise.all([...changed.values()]
      .filter((info) => this.workerStore && info.userId)
      .map((info) => this.workerStore!.upsert(this.containerInfoToWorkerRecord(info))));
    if (changed.size > 0) useLogger().info(`[container] reordered ${ids.length} worker(s) (${changed.size} position(s) changed)`);
    for (const ownerId of new Set([...changed.values()].map((c) => c.userId))) emitWorkerEvent(ownerId, '', 'reorder');

    const all = this.list();
    return isAdmin ? all : all.filter((c) => c.userId === auth.user.id);
  }

  /** Look up a worker by its UUID `id`. */
  get(id: string): ContainerInfo | undefined {
    return this.containers.get(id);
  }

  /** Resolve a worker `id` to its current Docker container id (for dockerode
   * calls). Throws if the worker is unknown. */
  private dockerIdFor(id: string): string {
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');
    if (!info.containerId) throw ContainerManager.noContainerError(info);
    return info.containerId;
  }

  /** 409 for operations on a worker that currently has no Docker container
   * (rebuild in progress, or the last rebuild failed). */
  private static noContainerError(info: ContainerInfo): Error {
    return createError({
      statusCode: 409,
      statusMessage: info.status === 'error'
        ? `Worker ${info.displayName} has no container (its last rebuild failed, or the container was removed outside Agentor) - rebuild it`
        : `Worker ${info.displayName} is being rebuilt`,
    });
  }

  /** Find an active worker by its globally unique Docker container name. */
  findByContainerName(containerName: string): ContainerInfo | undefined {
    for (const c of this.containers.values()) {
      if (c.containerName === containerName) return c;
    }
    return undefined;
  }

  /** Suggest a friendly display-name slug (e.g. `happy-panda`) for a new worker,
   * avoiding collisions with the user's existing display names where possible.
   * Display names are free-form and not required to be unique — this is only a
   * convenience default for the create form. */
  suggestDisplayName(userId: string): string {
    const taken = new Set<string>();
    for (const c of this.containers.values()) {
      if (c.userId === userId && c.displayName) taken.add(c.displayName.toLowerCase());
    }
    for (const w of this.workerStore?.listForUser(userId) ?? []) {
      if (w.displayName) taken.add(w.displayName.toLowerCase());
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = uniqueNamesGenerator({
        dictionaries: [adjectives, animals],
        separator: '-',
        style: 'lowerCase',
      });
      if (!taken.has(candidate)) return candidate;
    }
    return `worker-${nanoid(6).toLowerCase()}`;
  }

  async create(request: CreateContainerRequest): Promise<ContainerInfo> {
    const userId = request.userId ?? '';
    if (!userId) throw new Error('create: userId is required');

    const envConfig = this.resolveEnvironmentConfig(request.environmentId);

    // The worker's identity is an immutable UUID `id`. The user-facing label is
    // the free-form, editable `displayName` (defaulted to a friendly slug when
    // the user provides none). The Docker container is described by the separate
    // `containerId` (assigned by Docker) and `containerName` (`<prefix>-<id>`).
    const id = randomUUID();
    const displayName = request.displayName?.trim() || this.suggestDisplayName(userId);
    const containerName = this.buildContainerName(id);

    const repos = request.repos?.filter((r) => r.url) || [];
    const setupScript = request.setupScript?.trim() || undefined;
    const initScript = request.initScript?.trim() || undefined;
    const sshKeyIds = request.sshKeyIds?.length ? [...request.sshKeyIds] : undefined;
    const gitSigningKeyId = request.gitSigningKeyId && sshKeyIds?.includes(request.gitSigningKeyId)
      ? request.gitSigningKeyId
      : undefined;

    // Resource limits are an environment property (no per-worker override).
    const { cpuLimit, memoryLimit, dockerEnabled } = this.deriveLimits(envConfig);

    const mounts = request.mounts?.length ? request.mounts : undefined;
    const workerJson = this.buildWorkerJson(userId, { id, displayName, repos, mounts, setupScript, initScript });

    const { userEnv, credentialBinds } = await this.resolveUserEnvAndBinds(userId, envConfig);

    const container = await this.dockerService.createWorkerContainer({
      userId,
      id,
      containerName,
      cpuLimit,
      memoryLimit,
      mounts,
      dockerEnabled,
      credentialBinds,
      environmentJson: envConfig.environmentJson,
      workerJson,
      storageManager: this.storageManager,
      userEnv,
      // Started below, once the worker is registered (see startRegistered).
      start: false,
    });

    const imageName = this.config.workerImagePrefix + this.config.workerImage;
    const now = new Date().toISOString();

    const containerInfo: ContainerInfo = {
      id,
      userId,
      createdAt: now,
      updatedAt: now,
      containerId: container.id,
      containerName,
      displayName,
      imageName,
      imageId: '',
      status: 'running',
      repos: repos.length > 0 ? repos : undefined,
      mounts,
      setupScript,
      initScript,
      sshKeyIds,
      gitSigningKeyId,
      // New workers go to the end of the list.
      sortOrder: this.nextSortOrder(),
      environmentId: request.environmentId,
      pendingRebuild: false,
    };

    // If persisting the record or starting the container fails (disk full,
    // EACCES on the per-user workers.json, a port or device Docker refuses, …),
    // roll everything back (in-memory entry, record, container, volumes) so a
    // failed create doesn't leak an orphan worker. Mirrors importWorker.
    this.recordBuild(container.id, { environmentId: envConfig.environmentJson.id, repos, mounts });
    try {
      this.setEntry(containerInfo);
      if (this.workerStore) {
        await this.workerStore.upsert(this.containerInfoToWorkerRecord(containerInfo));
      }
      await this.startRegistered(id, container);
    } catch (err) {
      this.deleteEntry(id);
      await this.workerStore?.delete(userId, id).catch(() => {});
      await this.dockerService.removeContainer(container.id).catch(() => {});
      if (this.storageManager) {
        await this.storageManager.removeWorkerWorkspace(userId, id, containerName).catch(() => {});
        await this.storageManager.removeWorkerAgents(userId, id, containerName).catch(() => {});
        if (dockerEnabled) await this.storageManager.removeWorkerDocker(containerName).catch(() => {});
      }
      throw err;
    }

    // Attach log collector to the new container
    useLogCollector().attach(containerName, container.id, 'worker', displayName).catch(() => {});

    useLogger().info(`[container] created worker ${containerName} (${container.id.slice(0, 12)})`);
    emitWorkerEvent(userId, id, 'create');

    return containerInfo;
  }

  private assertRunning(id: string): ContainerInfo {
    const info = this.containers.get(id);
    if (!info || info.status !== 'running') {
      throw new Error('Worker container is not running');
    }
    return info;
  }

  async uploadToWorkspace(id: string, tarBuffer: Buffer): Promise<void> {
    const info = this.assertRunning(id);
    await this.dockerService.putWorkspaceArchive(info.containerId, tarBuffer);
  }

  /** Tar of `/workspace`, or of `workspacePath` (an absolute path inside the
   * workspace, see `resolveWorkspacePath`) — entries are prefixed with its basename. */
  async downloadWorkspace(id: string, workspacePath = WORKSPACE_ROOT): Promise<NodeJS.ReadableStream> {
    const info = this.assertRunning(id);
    return this.dockerService.getArchive(info.containerId, workspacePath);
  }

  async stop(id: string): Promise<void> {
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');
    if (!info.containerId) throw ContainerManager.noContainerError(info);
    useLogCollector().detach(info.containerId);
    await this.dockerService.stopContainer(info.containerId);
    // A list poll's sync may have replaced the entry object meanwhile.
    const current = this.containers.get(id) ?? info;
    current.status = 'stopped';
    current.updatedAt = new Date().toISOString();
    this.setEntry(current);
    useLogger().info(`[container] stopped ${info.containerName}`);
    emitWorkerEvent(info.userId, id, 'stop');
  }

  /** Restart the worker's container. The baked env stays (so `pendingRebuild`
   * stays), but the boot re-fetches the live setup / init scripts, so a restart
   * applies script edits. */
  async restart(id: string): Promise<void> {
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');
    if (!info.containerId) throw ContainerManager.noContainerError(info);
    useLogCollector().detach(info.containerId);
    await this.dockerService.restartContainer(info.containerId);
    noteWorkerContainerStarted();
    // Write the status on the CURRENT entry: a list poll's sync during the
    // restart replaces the object (and saw the container `exited`), and the
    // worker's boot asks for its settings about a second after the start.
    const current = this.containers.get(id) ?? info;
    current.status = 'running';
    current.updatedAt = new Date().toISOString();
    this.setEntry(current);
    useLogCollector().attach(info.containerName, info.containerId, 'worker', info.displayName).catch(() => {});
    useLogger().info(`[container] restarted ${info.containerName}`);
    emitWorkerEvent(info.userId, id, 'restart');
  }

  private static normRepos(repos: RepoConfig[] | undefined): string {
    return JSON.stringify((repos ?? []).map((r) => ({ provider: r.provider, url: r.url, branch: r.branch || '' })));
  }

  private static normMounts(mounts: MountConfig[] | undefined): string {
    return JSON.stringify((mounts ?? []).map((m) => ({ source: m.source, target: m.target, readOnly: !!m.readOnly })));
  }

  /** Update a worker's editable settings without forcing a recreation. The
   * patch must already be validated (see `applyWorkerSettingsPatch` in
   * `worker-settings.ts`, which also live-syncs SSH keys afterwards).
   *
   * The internal identity (`id`, `containerName`, volumes, routing) is always
   * immutable. Three tiers of settings exist:
   *
   * - **Live** — `displayName`, `sshKeyIds`, `gitSigningKeyId`. Stored and
   *   effective immediately (SSH keys are pushed into a running worker by
   *   `syncWorkerSshKeys`).
   * - **Next start** — `setupScript`, `initScript`. Stored; the worker fetches
   *   them live at every container start, so a restart or rebuild applies them.
   *   They never set `pendingRebuild`.
   * - **Rebuild** — `environmentId`, `repos`, `mounts`. Baked into the container
   *   (the `ENVIRONMENT`/`WORKER` env JSON and Docker `Binds`), so editing them
   *   stores the desired config and flags the worker `pendingRebuild` until the
   *   next `rebuild()`. The flag is recomputed against what the container was
   *   built with, so reverting an edit clears it again (containers whose build
   *   config is unknown keep the flag until the rebuild).
   *
   * Only the keys present in `patch` are touched. Returns the updated
   * ContainerInfo. */
  async updateSettings(id: string, patch: UpdateContainerSettingsRequest): Promise<ContainerInfo> {
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');

    let liveChanged = false;
    let rebuildChanged = false;
    let nextStartChanged = false;

    // Validate the new environment UP FRONT — `resolveEnvironmentConfig` is the
    // only operation that can throw (a since-deleted / non-existent environment),
    // and validating before mutating any field keeps `info` untouched on failure.
    // The worker only stores the `environmentId` FK; the config is resolved live
    // at build time, so nothing is snapshotted here. An absent `environmentId`
    // resolves to the built-in `default` environment, so treat `undefined` and the
    // default-env id as the same assignment — otherwise a pure display-name save
    // (which round-trips the form's default-env id) would spuriously flag a rebuild.
    const envChanged = patch.environmentId !== undefined && patch.environmentId !== (info.environmentId || DEFAULT_ENVIRONMENT_ID);
    if (envChanged) this.resolveEnvironmentConfig(patch.environmentId!); // throws → 400 on a bad id

    // Display name — applied immediately (no rebuild).
    if (patch.displayName !== undefined) {
      const next = patch.displayName.trim();
      if (next && next !== info.displayName) {
        info.displayName = next;
        liveChanged = true;
      }
    }

    // Environment assignment — rebuild. Only the FK is stored; the new env's
    // config is applied when the container is next (re)built.
    if (envChanged) {
      info.environmentId = patch.environmentId;
      rebuildChanged = true;
    }

    // Setup / init script — next start (fetched live by the worker's boot).
    if (patch.setupScript !== undefined) {
      const next = patch.setupScript.trim() || undefined;
      if (next !== info.setupScript) {
        info.setupScript = next;
        nextStartChanged = true;
      }
    }
    if (patch.initScript !== undefined) {
      const next = patch.initScript.trim() || undefined;
      if (next !== info.initScript) {
        info.initScript = next;
        nextStartChanged = true;
      }
    }

    // SSH keys — live (the caller syncs a running worker afterwards).
    if (patch.sshKeyIds !== undefined) {
      const next = patch.sshKeyIds.length > 0 ? [...new Set(patch.sshKeyIds)] : undefined;
      if (!sameStringList(next, info.sshKeyIds)) {
        info.sshKeyIds = next;
        liveChanged = true;
      }
    }
    if (patch.gitSigningKeyId !== undefined || patch.sshKeyIds !== undefined) {
      const wanted = patch.gitSigningKeyId !== undefined ? patch.gitSigningKeyId : info.gitSigningKeyId;
      // A signing key must stay one of the attached keys; detaching it clears it.
      const next = wanted && info.sshKeyIds?.includes(wanted) ? wanted : undefined;
      if ((next ?? null) !== (info.gitSigningKeyId ?? null)) {
        info.gitSigningKeyId = next;
        liveChanged = true;
      }
    }

    // Repositories — rebuild.
    if (patch.repos !== undefined) {
      const cleaned = patch.repos
        .filter((r) => r && r.url)
        .map((r) => ({ provider: r.provider, url: r.url, ...(r.branch ? { branch: r.branch } : {}) }));
      const next = cleaned.length > 0 ? cleaned : undefined;
      if (ContainerManager.normRepos(next) !== ContainerManager.normRepos(info.repos)) {
        info.repos = next;
        rebuildChanged = true;
      }
    }

    // Volume mounts — rebuild.
    if (patch.mounts !== undefined) {
      const cleaned = patch.mounts
        .filter((m) => m && m.source && m.target)
        .map((m) => ({ source: m.source, target: m.target, ...(m.readOnly ? { readOnly: true } : {}) }));
      const next = cleaned.length > 0 ? cleaned : undefined;
      if (ContainerManager.normMounts(next) !== ContainerManager.normMounts(info.mounts)) {
        info.mounts = next;
        rebuildChanged = true;
      }
    }

    const build = this.buildConfigOf(info);
    const differs = build ? this.differsFromBuild(info, build) : null;
    const pending = differs ?? (info.pendingRebuild === true || rebuildChanged);
    if (pending !== (info.pendingRebuild === true)) {
      info.pendingRebuild = pending;
      rebuildChanged = true;
    }

    if (liveChanged || rebuildChanged || nextStartChanged) {
      info.updatedAt = new Date().toISOString();
      if (this.workerStore) {
        await this.workerStore.upsert(this.containerInfoToWorkerRecord(info));
      }
      const tier = rebuildChanged ? (info.pendingRebuild ? ' (pending rebuild)' : ' (matches the container again)') : nextStartChanged ? ' (applies on next start)' : '';
      useLogger().info(`[container] updated settings for ${info.containerName}${tier}`);
      emitWorkerEvent(info.userId, id, 'settings');
    }

    return info;
  }

  /** Push the worker's attached SSH keys into the running container by running
   * `agentor ssh-keys sync` as the `agent` user (the worker CLI re-fetches them
   * from `GET /api/worker-self/ssh-keys`). Never throws: a stopped worker picks
   * the keys up at its next boot anyway, so failures — including an older worker
   * image without the CLI — are only logged. */
  async syncWorkerSshKeys(id: string): Promise<void> {
    const info = this.containers.get(id);
    if (!info || info.status !== 'running' || !info.containerId) return;
    try {
      const res = await this.dockerService.execCapture(info.containerId, SSH_KEYS_SYNC_COMMAND, {
        user: 'agent',
        timeoutMs: SSH_KEYS_SYNC_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
      });
      if (res.exitCode === 0) {
        useLogger().info(`[container] synced SSH keys into ${info.containerName}`);
      } else if (res.exitCode === EXEC_COMMAND_NOT_FOUND) {
        useLogger().warn(`[container] ${info.containerName} has no \`agentor\` CLI (older worker image) — SSH keys apply after a rebuild`);
      } else {
        const detail = res.timedOut ? 'timed out' : res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`;
        useLogger().warn(`[container] SSH key sync in ${info.containerName} failed: ${detail}`);
      }
    } catch (err) {
      useLogger().warn(`[container] SSH key sync in ${info.containerName} failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Detach a deleted SSH key from all of `userId`'s workers (active and
   * archived): drop it from `sshKeyIds`, clear it as `gitSigningKeyId`, persist,
   * and live-sync the running workers that referenced it. */
  async removeSshKeyReferences(userId: string, keyId: string): Promise<void> {
    const toSync: string[] = [];
    for (const record of this.workerStore?.listForUser(userId) ?? []) {
      const referenced = record.sshKeyIds?.includes(keyId) || record.gitSigningKeyId === keyId;
      if (!referenced) continue;
      const strip = (ids: string[] | undefined) => {
        const left = (ids ?? []).filter((k) => k !== keyId);
        return left.length > 0 ? left : undefined;
      };
      const live = this.containers.get(record.id);
      if (live) {
        live.sshKeyIds = strip(live.sshKeyIds);
        if (live.gitSigningKeyId === keyId) live.gitSigningKeyId = undefined;
        live.updatedAt = new Date().toISOString();
        await this.workerStore!.upsert(this.containerInfoToWorkerRecord(live));
        if (live.status === 'running') toSync.push(live.id);
      } else {
        // Archived (or currently container-less) worker: update the record as
        // it is NOW (an earlier await may have unarchived or edited it),
        // keeping its status.
        const current = this.workerStore!.get(userId, record.id);
        if (!current) continue;
        await this.workerStore!.upsert({
          ...current,
          sshKeyIds: strip(current.sshKeyIds),
          gitSigningKeyId: current.gitSigningKeyId === keyId ? undefined : current.gitSigningKeyId,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    await Promise.all(toSync.map((id) => this.syncWorkerSshKeys(id)));
    if (toSync.length > 0) useLogger().info(`[container] detached SSH key ${keyId} from ${toSync.length} running worker(s)`);
  }

  /** Remove a worker's container. A container that is already gone (removed
   * outside Agentor) counts as removed, so the worker's cleanup still runs. */
  private async removeContainerIfPresent(containerId: string): Promise<void> {
    try {
      await this.dockerService.removeContainer(containerId);
    } catch (err) {
      if (dockerStatus(err) !== 404) throw err;
      useLogger().warn(`[container] container ${containerId.slice(0, 12)} was already removed`);
    }
  }

  /** Stop (gracefully) and remove a worker's container; already stopped or
   * already removed containers are fine. */
  private async stopAndRemoveContainer(containerId: string, running: boolean): Promise<void> {
    if (running) {
      try {
        await this.dockerService.stopContainer(containerId);
      } catch (err) {
        if (dockerStatus(err) !== 404) throw err;
      }
    }
    await this.removeContainerIfPresent(containerId);
  }

  async remove(id: string): Promise<void> {
    this.assertNotRebuilding(id);
    const info = this.containers.get(id);
    if (info?.containerId) useLogCollector().detach(info.containerId);
    this.detaching.add(id);
    try {
      // A worker without a container (failed rebuild, or removed outside
      // Agentor) has nothing to remove in Docker.
      if (!info || info.containerId) await this.removeContainerIfPresent(info?.containerId ?? id);
      if (info) {
        // Each cleanup is best-effort: one failure (e.g. EACCES on a directory-mode
        // rm -rf, an in-use image) must not abort the rest or leave a half-removed
        // worker in memory. Log and continue.
        const warn = (what: string) => (err: unknown) =>
          useLogger().warn(`[container] remove ${info.containerName}: ${what} failed: ${err instanceof Error ? err.message : err}`);
        await cleanupWorkerMappings(info.containerName).catch(warn('mapping cleanup'));
        if (this.storageManager) {
          await this.storageManager.removeWorkerDocker(info.containerName).catch(warn('docker volume'));
          await this.storageManager.removeWorkerWorkspace(info.userId, info.id, info.containerName).catch(warn('workspace'));
          await this.storageManager.removeWorkerAgents(info.userId, info.id, info.containerName).catch(warn('agents'));
        }
        // Per-worker imported image (from restore) is owned by this worker — drop it.
        await this.removeImportedImages(info.importedImage).catch(warn('imported image'));
        if (this.workerStore && this.workerStore.get(info.userId, info.id)) {
          await this.workerStore.delete(info.userId, info.id).catch(warn('worker record'));
        }
        useLogger().info(`[container] removed ${info.containerName}`);
      }
    } finally {
      // Always drop the in-memory entry so the UI never shows a removed worker.
      this.detaching.delete(id);
      this.deleteEntry(id);
      emitWorkerEvent(info?.userId, id, 'remove');
    }
  }

  private assertNotRebuilding(id: string): void {
    if (this.rebuilding.has(id)) {
      throw createError({ statusCode: 409, statusMessage: 'A rebuild of this worker is in progress - try again when it finished' });
    }
  }

  async archive(id: string): Promise<void> {
    this.assertNotRebuilding(id);
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');

    this.detaching.add(id);
    try {
      // A worker without a container (failed rebuild, or removed outside
      // Agentor) just archives the record (unarchive recreates the container).
      if (info.containerId) {
        useLogCollector().detach(info.containerId);
        await this.stopAndRemoveContainer(info.containerId, info.status === 'running');
      }

      if (this.workerStore) {
        // The current entry: a list poll may have replaced the object meanwhile.
        await this.workerStore.upsert(this.containerInfoToWorkerRecord(this.containers.get(id) ?? info));
        await this.workerStore.archive(info.userId, info.id);
      }
    } finally {
      this.detaching.delete(id);
    }

    useLogger().info(`[container] archived ${info.containerName}`);
    this.deleteEntry(id);
    emitWorkerEvent(info.userId, id, 'archive');
  }

  /** Destroy and recreate a worker's container from its stored config (latest
   * image, live environment), preserving workspace, agent-data and DinD volumes
   * and port/domain mappings — equivalent to archive + unarchive. Applies and
   * clears `pendingRebuild`.
   *
   * Everything that can fail for config reasons (environment, owner env, image
   * pull, a restored worker's image) is resolved BEFORE the old container is
   * removed. If creating the new container still fails, the worker stays listed
   * with status `error` and no container (rebuild again, archive or remove it)
   * instead of disappearing. Concurrent rebuilds of the same worker are refused
   * with 409.
   *
   * The container is built from the settings as they are when the rebuild
   * starts. Settings saved while it runs (a dashboard or worker-self PATCH) are
   * kept, and `pendingRebuild` stays set when they touched a rebuild-tier field. */
  async rebuild(id: string): Promise<ContainerInfo> {
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');
    this.assertNotRebuilding(id);
    this.rebuilding.add(id);
    try {
      return await this.rebuildContainer(info);
    } finally {
      this.rebuilding.delete(id);
      emitWorkerEvent(info.userId, id, 'rebuild');
    }
  }

  private async rebuildContainer(start: ContainerInfo): Promise<ContainerInfo> {
    const id = start.id;
    // The worker's entry as it is NOW. A list poll's sync() replaces the object
    // and a settings PATCH edits it while the slow steps below run, so the
    // object read at the start must not be written back.
    const current = (): ContainerInfo => this.containers.get(id) ?? start;

    // What the new container is built from — captured once, so the container,
    // the recorded build config and `pendingRebuild` agree even if the settings
    // change while the rebuild runs.
    const baked = {
      displayName: start.displayName,
      environmentId: start.environmentId,
      repos: start.repos,
      mounts: start.mounts,
      setupScript: start.setupScript,
      initScript: start.initScript,
    };

    const envConfig = this.resolveEnvironmentConfigOrDefault(baked.environmentId, start.displayName);
    const { cpuLimit, memoryLimit, dockerEnabled } = this.deriveLimits(envConfig);
    const workerJson = this.buildWorkerJson(start.userId, { id, ...baked });
    const { userEnv, credentialBinds } = await this.resolveUserEnvAndBinds(start.userId, envConfig);

    // Imported workers reuse their per-worker image (captured rootfs) across
    // rebuilds. Throws (keeping the old container) unless the images are gone.
    const imageOpts = await this.resolveImageOpts(start.importedImage);
    const imageName = imageOpts.image || this.config.workerImagePrefix + this.config.workerImage;
    // Pull now, while the old container still exists — a registry failure must
    // not leave the worker without a container.
    await this.dockerService.ensureImage(imageName);

    // Stop and remove the old container — volumes are preserved.
    const old = current();
    if (old.containerId) {
      useLogCollector().detach(old.containerId);
      await this.stopAndRemoveContainer(old.containerId, old.status === 'running');
    }
    // Keep the worker listed while it has no container (`sync()` preserves
    // container-less entries).
    const markContainerless = (status: ContainerStatus) => {
      const entry = current();
      entry.containerId = '';
      entry.status = status;
      entry.updatedAt = new Date().toISOString();
      this.setEntry(entry);
    };
    markContainerless('creating');

    const failed = async (err: unknown): Promise<never> => {
      markContainerless('error');
      // Nothing is applied without a container: keep (or restore) the flag.
      const entry = current();
      const pending = start.pendingRebuild === true || entry.pendingRebuild === true;
      if (entry.pendingRebuild !== pending) {
        entry.pendingRebuild = pending;
        await this.workerStore?.upsert(this.containerInfoToWorkerRecord(entry)).catch(() => {});
      }
      useLogger().error(`[container] rebuild ${start.containerName} failed - the worker has no container now: ${err instanceof Error ? err.message : err}`);
      throw err;
    };

    let container: Awaited<ReturnType<DockerService['createWorkerContainer']>>;
    try {
      container = await this.dockerService.createWorkerContainer({
        userId: start.userId,
        id,
        containerName: start.containerName,
        cpuLimit,
        memoryLimit,
        mounts: baked.mounts,
        dockerEnabled,
        credentialBinds,
        environmentJson: envConfig.environmentJson,
        workerJson,
        storageManager: this.storageManager,
        userEnv,
        image: imageOpts.image,
        // Started below, once the worker is registered (see startRegistered).
        start: false,
      });
    } catch (err) {
      return await failed(err);
    }

    const build: BuildConfig = { environmentId: envConfig.environmentJson.id, repos: baked.repos ?? [], mounts: baked.mounts ?? [] };
    this.recordBuild(container.id, build);
    // Settings as they are now (edits made during the rebuild are kept); the
    // flag stays set when they differ from what was just built.
    const latest = current();
    const containerInfo: ContainerInfo = {
      ...latest,
      updatedAt: new Date().toISOString(),
      containerId: container.id,
      imageName,
      imageId: '',
      status: 'running',
      pendingRebuild: this.differsFromBuild(latest, build) === true,
      // Keep the imported-image link only while that image still exists.
      importedImage: imageOpts.image ? start.importedImage : undefined,
    };

    // Persist together with the entry: a list poll whose Docker snapshot is
    // newer than this change rebuilds the entry from the stored record, which
    // must already hold the new state (the store's in-memory record is updated
    // as soon as the upsert is issued).
    this.setEntry(containerInfo);
    try {
      if (this.workerStore) await this.workerStore.upsert(this.containerInfoToWorkerRecord(containerInfo));
      await this.startRegistered(id, container);
    } catch (err) {
      // A created-but-unstarted container would block the next rebuild (its
      // name is taken).
      await this.dockerService.removeContainer(container.id).catch(() => {});
      return await failed(err);
    }

    // Refresh Traefik config so the new container is picked up by DNS (no
    // restart needed — hot-reloaded via the file provider when mappings exist).
    // Best-effort: the rebuild already succeeded, so a transient Traefik error
    // must not turn it into a 500 (routing self-heals on the next reconcile).
    await reassignWorkerMappings(start.containerName).catch((err) => {
      useLogger().error(`[container] rebuild ${start.containerName}: traefik reconcile failed: ${err instanceof Error ? err.message : err}`);
    });

    useLogCollector().attach(start.containerName, container.id, 'worker', current().displayName).catch(() => {});

    useLogger().info(`[container] rebuilt ${start.containerName} (${container.id.slice(0, 12)})`);

    return current();
  }

  /** Resolve a worker's environment for a (re)build. A worker whose assigned
   * environment no longer exists (deleted before deletion reassigned workers)
   * is built with the built-in default — it no longer carries a config
   * snapshot to fall back to. Logged loudly: the worker's network, Docker and
   * platform access change. */
  private resolveEnvironmentConfigOrDefault(environmentId: string | undefined, label: string): ResolvedEnvConfig {
    try {
      return this.resolveEnvironmentConfig(environmentId);
    } catch {
      useLogger().error(`[container] the environment ${environmentId} of worker ${label} no longer exists - building it with the default environment`);
      return this.resolveEnvironmentConfig(undefined);
    }
  }

  async unarchive(userId: string, id: string): Promise<ContainerInfo> {
    if (!this.workerStore) throw new Error('WorkerStore not available');

    const worker = this.workerStore.get(userId, id);
    if (!worker || worker.status !== 'archived') {
      throw new Error('Archived worker not found');
    }

    // containerName is derived from the stable UUID `id`, not stored on the record.
    const containerName = this.buildContainerName(worker.id);

    // Re-resolve the environment config LIVE from the FK (deleted → default).
    const envConfig = this.resolveEnvironmentConfigOrDefault(worker.environmentId, worker.displayName);

    const { cpuLimit, memoryLimit, dockerEnabled } = this.deriveLimits(envConfig);

    const workerJson = this.buildWorkerJson(worker.userId, worker);

    const { userEnv, credentialBinds } = await this.resolveUserEnvAndBinds(worker.userId, envConfig);

    // Throws (the worker stays archived) unless the restored images are gone.
    const imageOpts = await this.resolveImageOpts(worker.importedImage);

    const container = await this.dockerService.createWorkerContainer({
      userId: worker.userId,
      id: worker.id,
      containerName,
      cpuLimit,
      memoryLimit,
      mounts: worker.mounts,
      dockerEnabled,
      credentialBinds,
      environmentJson: envConfig.environmentJson,
      workerJson,
      storageManager: this.storageManager,
      userEnv,
      image: imageOpts.image,
      // Started below, once the worker is registered (see startRegistered).
      start: false,
    });

    const imageName = imageOpts.image || this.config.workerImagePrefix + this.config.workerImage;
    const containerInfo: ContainerInfo = {
      id: worker.id,
      userId: worker.userId,
      createdAt: worker.createdAt,
      updatedAt: new Date().toISOString(),
      containerId: container.id,
      containerName,
      displayName: worker.displayName,
      imageName,
      imageId: '',
      status: 'running',
      repos: worker.repos,
      mounts: worker.mounts,
      setupScript: worker.setupScript,
      initScript: worker.initScript,
      sshKeyIds: worker.sshKeyIds,
      gitSigningKeyId: worker.gitSigningKeyId,
      // Back at its old position in the owner's list.
      sortOrder: worker.sortOrder,
      environmentId: worker.environmentId,
      // Unarchive recreates the container from the stored config, applying any
      // pending settings edits, so the flag is cleared.
      pendingRebuild: false,
      importedImage: imageOpts.image ? worker.importedImage : undefined,
    };

    this.recordBuild(container.id, { environmentId: envConfig.environmentJson.id, repos: worker.repos ?? [], mounts: worker.mounts ?? [] });
    // Persist the active record (status, cleared archivedAt and pendingRebuild,
    // dropped imported-image link) together with the entry: a list poll whose
    // Docker snapshot is newer than this change rebuilds the entry from the
    // stored record, which must not still say archived.
    const archivedRecord = { ...worker };
    this.setEntry(containerInfo);
    try {
      await this.workerStore.upsert(this.containerInfoToWorkerRecord(containerInfo));
      await this.startRegistered(worker.id, container);
    } catch (err) {
      // Back to archived; drop the container so a retry can reuse the name.
      this.deleteEntry(worker.id);
      await this.workerStore.upsert(archivedRecord).catch(() => {});
      await this.dockerService.removeContainer(container.id).catch(() => {});
      throw err;
    }

    // Best-effort Traefik refresh — unarchive already succeeded; a reconcile
    // blip must not fail it (routing self-heals on the next reconcile).
    await reassignWorkerMappings(containerName).catch((err) => {
      useLogger().error(`[container] unarchive ${containerName}: traefik reconcile failed: ${err instanceof Error ? err.message : err}`);
    });

    useLogCollector().attach(containerName, container.id, 'worker', worker.displayName).catch(() => {});

    useLogger().info(`[container] unarchived ${containerName} (${container.id.slice(0, 12)})`);
    emitWorkerEvent(worker.userId, worker.id, 'unarchive');

    return containerInfo;
  }

  async deleteArchived(userId: string, id: string): Promise<void> {
    if (!this.workerStore) throw new Error('WorkerStore not available');

    const worker = this.workerStore.get(userId, id);
    if (!worker || worker.status !== 'archived') {
      throw new Error('Archived worker not found');
    }

    // containerName is derived from the stable UUID `id`, not stored on the record.
    const containerName = this.buildContainerName(worker.id);

    // Best-effort cleanups — one failure must not block the others or the final
    // store delete (which is the source of truth for "this worker is gone").
    const warn = (what: string) => (err: unknown) =>
      useLogger().warn(`[container] deleteArchived ${containerName}: ${what} failed: ${err instanceof Error ? err.message : err}`);
    await cleanupWorkerMappings(containerName).catch(warn('mapping cleanup'));
    if (this.storageManager) {
      await this.storageManager.removeWorkerWorkspace(worker.userId, worker.id, containerName).catch(warn('workspace'));
      await this.storageManager.removeWorkerDocker(containerName).catch(warn('docker volume'));
      await this.storageManager.removeWorkerAgents(worker.userId, worker.id, containerName).catch(warn('agents'));
    }
    await this.removeImportedImages(worker.importedImage).catch(warn('imported image'));
    await this.workerStore.delete(worker.userId, worker.id);
  }

  // --- Worker export / import ---

  /**
   * The image a worker runs: `{}` (the standard worker image) for normal
   * workers, the derived image (`ensureImportedWorkerImage`) for restored ones.
   * Only when a restored worker's images no longer exist does it fall back to
   * the standard image — the captured filesystem is gone, but the worker boots
   * with its volumes and config, and its record drops the image link. Any other
   * failure (a derive timeout, a Docker error) is thrown, BEFORE the caller
   * touches the old container: dropping the link then would lose the captured
   * filesystem for good and leak its multi-GB images; a retry may well succeed.
   */
  private async resolveImageOpts(importedImage?: string): Promise<{ image?: string }> {
    if (!importedImage) return {};
    try {
      return { image: await this.ensureImportedWorkerImage(importedImage) };
    } catch (err) {
      if (!(err instanceof ImportedImageGoneError)) {
        throw createError({
          statusCode: 500,
          statusMessage: `Could not prepare the restored filesystem image ${importedImage} - the worker was left unchanged, try again: ${err instanceof Error ? err.message : err}`,
        });
      }
      useLogger().warn(`[container] ${err.message} - the worker's captured filesystem is gone, using the standard worker image`);
      // Drop leftovers (e.g. a lone derived tag) along with the link.
      await this.removeImportedImages(importedImage).catch(() => {});
      return {};
    }
  }

  /**
   * Images of a worker restored from an export bundle that captured the source
   * filesystem (`WorkerRecord.importedImage` = `agentor-import-<id>:latest`):
   *   - `agentor-import-<id>:base` — the `docker import` of the bundle's
   *     rootfs, kept unchanged for the worker's lifetime;
   *   - `agentor-import-<id>:latest` (`importedImage`, what the container runs)
   *     — derived from the base with the CURRENT worker image's /opt/agentor,
   *     runtime hooks and config (`DockerService.deriveImportedImage`), labelled
   *     with the worker image id it was derived from.
   * Re-derives from the base whenever the worker image changed (rebuild and
   * unarchive call this through `resolveImageOpts`), so an imported worker —
   * even one exported from an older worker image without /opt/agentor — always
   * boots with today's scripts. The previous derived image is left dangling
   * (Images panel → prune). Returns `importedImage`.
   */
  private async ensureImportedWorkerImage(importedImage: string): Promise<string> {
    const { repo, base } = importedImageTags(importedImage);
    const standard = this.config.workerImagePrefix + this.config.workerImage;
    await this.dockerService.ensureImage(standard);
    const worker = await this.dockerService.inspectImage(standard);
    if (!worker) throw new Error(`worker image ${standard} not found`);

    const derived = await this.dockerService.inspectImage(importedImage);
    const derivedFrom = derived?.labels[IMPORT_DERIVED_FROM_LABEL];
    if (derived && derivedFrom === worker.id) return importedImage;

    let baseImage = await this.dockerService.inspectImage(base);
    if (!baseImage && derived && !derivedFrom) {
      // Restored before images were derived: `:latest` IS the raw rootfs import.
      await this.dockerService.tagImage(importedImage, repo, IMPORT_BASE_TAG);
      baseImage = await this.dockerService.inspectImage(base);
    }
    if (!baseImage) {
      if (derivedFrom) {
        useLogger().warn(`[container] ${base} is gone — keeping ${importedImage}, derived from an older worker image`);
        return importedImage;
      }
      throw new ImportedImageGoneError(`neither ${base} nor a derived ${importedImage} exists`);
    }

    try {
      await this.dockerService.deriveImportedImage({
        base,
        target: importedImage,
        workerImage: standard,
        labels: { [IMPORT_DERIVED_FROM_LABEL]: worker.id, [IMPORT_BASE_LABEL]: base },
      });
    } catch (err) {
      // An image derived from an older worker image still boots; a raw import
      // (no config) would not.
      if (!derivedFrom) throw err;
      useLogger().warn(`[container] could not re-derive ${importedImage} from ${base} — keeping the one derived from an older worker image: ${err instanceof Error ? err.message : err}`);
    }
    return importedImage;
  }

  /** Remove a restored worker's images (both tags, see `ensureImportedWorkerImage`). */
  private async removeImportedImages(importedImage: string | undefined): Promise<void> {
    if (!importedImage?.startsWith(IMPORT_IMAGE_PREFIX)) return;
    await this.dockerService.removeImage(importedImage);
    await this.dockerService.removeImage(importedImageTags(importedImage).base);
  }

  /** Stream a complete worker export bundle (manifest + workspace + agents, and
   * optionally a `docker export` of the container filesystem). The worker must
   * have a container (running or stopped). Returns a tar stream + filename.
   *
   * The bundle is materialised in `<DATA_DIR>/tmp` first (sizes must be known).
   * `signal` (the client disconnected) stops that work — including the Docker
   * export — and removes the temp files; the call then rejects. */
  async exportWorker(id: string, opts: { includeRootfs: boolean; signal?: AbortSignal }): Promise<{ stream: Readable; filename: string }> {
    const { signal } = opts;
    const info = this.containers.get(id);
    if (!info) throw new Error('Container not found');
    if (info.status !== 'running' && info.status !== 'stopped') {
      // A worker that is creating/removing/error has no exportable container —
      // surface this as a client error (409), not a 500.
      const err = new Error('Worker must be running or stopped to export') as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }

    const env = this.environmentStore?.getById(info.environmentId || DEFAULT_ENVIRONMENT_ID)
      || this.environmentStore?.getById(DEFAULT_ENVIRONMENT_ID);
    if (!env) throw new Error('Environment not found for export');

    const portMappings = usePortMappingStore().list()
      .filter((m) => m.containerName === info.containerName)
      .map((m) => ({
        externalPort: m.externalPort,
        type: m.type,
        internalPort: m.internalPort,
        ...(m.appType ? { appType: m.appType } : {}),
        ...(m.instanceId ? { instanceId: m.instanceId } : {}),
      }));
    const domainMappings = useDomainMappingStore().list()
      .filter((m) => m.containerName === info.containerName)
      .map((m) => ({
        subdomain: m.subdomain,
        baseDomain: m.baseDomain,
        path: m.path,
        protocol: m.protocol,
        wildcard: m.wildcard,
        internalPort: m.internalPort,
        ...(m.basicAuth ? { basicAuth: m.basicAuth } : {}),
      }));

    signal?.throwIfAborted();
    const tmpDir = join(this.tempDir(), `export-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });

    // Single-shot temp-dir cleanup — fires on stream end/close/error, and runs
    // immediately if materialising the bundle throws before streaming starts
    // (otherwise a multi-GB rootfs.tar.gz would leak in `<dataDir>/tmp`).
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    };

    try {
      const manifest: WorkerExportManifest = {
        version: WORKER_EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        source: { id: info.id, displayName: info.displayName, containerName: info.containerName, imageName: info.imageName },
        worker: {
          displayName: info.displayName,
          repos: info.repos ?? [],
          mounts: info.mounts ?? [],
          setupScript: info.setupScript ?? '',
          initScript: info.initScript ?? '',
        },
        environment: env,
        portMappings,
        domainMappings,
        contents: { rootfs: opts.includeRootfs, workspace: true, agents: true },
      };
      await writeManifest(manifest, join(tmpDir, BUNDLE_FILES.manifest));

      const files: { name: string; path: string }[] = [
        { name: BUNDLE_FILES.manifest, path: join(tmpDir, BUNDLE_FILES.manifest) },
      ];

      const wsSrc = await this.dockerService.getArchive(info.containerId, EXPORT_WORKSPACE_PATH);
      await writeGzipFile(wsSrc, join(tmpDir, BUNDLE_FILES.workspace), signal);
      files.push({ name: BUNDLE_FILES.workspace, path: join(tmpDir, BUNDLE_FILES.workspace) });

      // The worker token is overwritten wherever it appears in a file (the
      // agents' MCP server configs carry it in the worker MCP URL): it would
      // otherwise travel with the bundle (see worker-token.ts).
      const workerToken = await lookupWorkerToken(info, (n) => this.dockerService.inspectContainerEnv(n)).catch(() => undefined);
      const redact = workerToken ? [workerToken] : [];

      // Without the owner's secrets (agent logins, VS Code tunnel login, SSH
      // host keys — see EXPORT_SECRET_PATHS).
      signal?.throwIfAborted();
      const agSrc = await this.dockerService.getArchive(info.containerId, EXPORT_AGENTS_PATH);
      await writeFilteredAgentsGz(agSrc, join(tmpDir, BUNDLE_FILES.agents), EXPORT_SECRET_PATHS.agents, signal, redact);
      files.push({ name: BUNDLE_FILES.agents, path: join(tmpDir, BUNDLE_FILES.agents) });

      if (opts.includeRootfs) {
        signal?.throwIfAborted();
        const rootfsSrc = await this.dockerService.exportContainer(info.containerId);
        // Without runtime secrets, git / registry credential stores and
        // /opt/agentor (re-added from the current worker image on import).
        await writeFilteredRootfsGz(rootfsSrc, join(tmpDir, BUNDLE_FILES.rootfs), EXPORT_SECRET_PATHS.rootfs, signal, redact);
        files.push({ name: BUNDLE_FILES.rootfs, path: join(tmpDir, BUNDLE_FILES.rootfs) });
      }

      signal?.throwIfAborted();
      const stream = packBundle(files);
      stream.on('end', cleanup);
      stream.on('close', cleanup);
      stream.on('error', cleanup);

      const safe = (info.displayName || info.id.slice(0, 12)).replace(/[^a-zA-Z0-9_-]/g, '_');
      useLogger().info(`[container] exporting worker ${info.containerName}${opts.includeRootfs ? ' (with rootfs)' : ''}`);
      return { stream, filename: `${safe}-worker-export.tar` };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  /** `<DATA_DIR>/tmp` — scratch space of exports and imports (emptied at startup). */
  private tempDir(): string {
    return this.storageManager?.getTempDir() ?? join(this.config.dataDir, 'tmp');
  }

  /** Restore a worker from an export bundle as a brand-new worker (fresh UUID).
   * Recreates the environment, restores the workspace + agent-data volumes, and
   * recreates port/domain mappings. When the bundle carries a captured rootfs it
   * is imported into a per-worker image; on any failure there it falls back to
   * the standard worker image (config + volumes are still restored).
   *
   * The bundle is untrusted input: its worker settings and environment get the
   * same validation as the create / environment routes BEFORE anything is
   * created (an invalid bundle is a 400, see `invalidBundle`), and its mappings
   * the same checks as the mapping routes. If restoring fails after that,
   * everything created for it — environment, images, container, volumes,
   * record — is removed again. */
  async importWorker(userId: string, bundlePath: string, opts: { displayName?: string }): Promise<ContainerInfo> {
    if (!userId) throw new Error('import: userId is required');

    const workDir = join(this.tempDir(), `import-${randomUUID()}`);
    try {
      let extracted: Awaited<ReturnType<typeof extractBundle>>;
      try {
        extracted = await extractBundle(bundlePath, workDir);
      } catch (err) {
        // File system errors (out of disk space, I/O) are server errors; a
        // malformed archive or manifest is a bad bundle.
        if (/^E[A-Z]+$/.test(String((err as NodeJS.ErrnoException).code ?? ''))) throw err;
        throw invalidBundle(err instanceof Error ? err.message : String(err));
      }
      const { manifest, rootfsPath, workspacePath, agentsPath } = extracted;
      if (!manifest || typeof manifest !== 'object' || typeof manifest.version !== 'number') {
        throw invalidBundle('manifest.json is not a worker export manifest');
      }

      // --- Validate everything first; nothing is created before this passes.
      const worker = (manifest.worker && typeof manifest.worker === 'object' ? manifest.worker : {}) as Partial<WorkerExportManifest['worker']>;
      const displayName = (opts.displayName?.trim() || (typeof worker.displayName === 'string' ? worker.displayName.trim() : '') || 'imported worker').slice(0, 100);
      const repos = this.importRepos(worker.repos);
      const bundleMounts = Array.isArray(worker.mounts)
        ? worker.mounts
          .filter((m): m is MountConfig => !!m && typeof m === 'object' && typeof m.source === 'string' && typeof m.target === 'string' && !!m.source && !!m.target)
          .map((m) => ({ source: m.source, target: m.target, ...(m.readOnly ? { readOnly: true } : {}) }))
        : [];
      // Host mounts are an admin decision (ALLOW_USER_HOST_MOUNTS opens them to
      // everyone): a bundle cannot grant them. Dropped, not fatal — the rest of
      // the worker restores fine without them.
      let mounts = bundleMounts;
      if (mounts.length > 0 && !userMayUseHostMounts(userId)) {
        useLogger().warn(`[container] import: dropped ${mounts.length} host mount(s) from the bundle (only admins may set host mounts unless ALLOW_USER_HOST_MOUNTS=true)`);
        mounts = [];
      }
      const mountError = validateMounts(mounts, protectedMountPaths(this.config.dataDir, this.storageManager));
      if (mountError) throw invalidBundle(`worker.mounts: ${mountError}`);
      mounts = mounts.map((m) => ({ ...m, source: normalizeMountPath(m.source), target: normalizeMountPath(m.target) }));
      // Scripts are optional in the manifest (`setupScript` is absent in bundles
      // written before it existed).
      const scriptOf = (v: unknown, field: string): string => {
        if (v === undefined || v === null) return '';
        try {
          return parseScript(v, field).trim();
        } catch (err) {
          throw invalidBundle(`worker.${(err as { statusMessage?: string }).statusMessage ?? field}`);
        }
      };
      const setupScript = scriptOf(worker.setupScript, 'setupScript');
      const initScript = scriptOf(worker.initScript, 'initScript');
      const envPlan = this.planImportEnvironment(userId, manifest.environment);

      // --- Restore. On any failure below, roll back what was created.
      const id = randomUUID();
      const containerName = this.buildContainerName(id);
      let createdEnvironmentId: string | undefined;
      let importedImage: string | undefined;
      let containerId: string | undefined;
      let dockerEnabled = false;
      let registered = false;
      try {
        let environmentId: string;
        if ('create' in envPlan) {
          environmentId = (await this.environmentStore!.create({ ...envPlan.create, userId })).id;
          createdEnvironmentId = environmentId;
        } else {
          environmentId = envPlan.id;
        }

        const envConfig = this.resolveEnvironmentConfig(environmentId);
        const limits = this.deriveLimits(envConfig);
        dockerEnabled = limits.dockerEnabled;
        const workerJson = this.buildWorkerJson(userId, { id, displayName, repos, mounts, setupScript, initScript });
        const { userEnv, credentialBinds } = await this.resolveUserEnvAndBinds(userId, envConfig);

        // Import the captured rootfs as the worker's base image and derive the
        // image it runs from it (see ensureImportedWorkerImage). Best-effort: on
        // any failure the worker runs the standard image (volumes and config are
        // restored either way).
        if (rootfsPath && manifest.contents?.rootfs) {
          const target = `${IMPORT_IMAGE_PREFIX}${id}:latest`;
          try {
            await this.dockerService.importImage(createReadStream(rootfsPath), importedImageTags(target).repo, IMPORT_BASE_TAG);
            importedImage = await this.ensureImportedWorkerImage(target);
          } catch (err) {
            useLogger().warn(`[container] import: restoring the captured filesystem failed, using the standard image: ${err instanceof Error ? err.message : err}`);
            await this.removeImportedImages(target).catch(() => {});
            importedImage = undefined;
          }
        }

        // Create the container stopped so volumes can be populated before the
        // entrypoint runs, then restore the volume tars, then start.
        const container = await this.dockerService.createWorkerContainer({
          userId,
          id,
          containerName,
          cpuLimit: limits.cpuLimit,
          memoryLimit: limits.memoryLimit,
          mounts,
          dockerEnabled,
          credentialBinds,
          environmentJson: envConfig.environmentJson,
          workerJson,
          storageManager: this.storageManager,
          userEnv,
          image: importedImage,
          start: false,
        });
        containerId = container.id;

        if (workspacePath) {
          await this.dockerService.putArchive(container.id, createReadStream(workspacePath), RESTORE_WORKSPACE_PARENT);
        }
        if (agentsPath) {
          await this.dockerService.putArchive(container.id, createReadStream(agentsPath), RESTORE_AGENTS_PARENT);
        }

        const now = new Date().toISOString();
        const containerInfo: ContainerInfo = {
          id,
          userId,
          createdAt: now,
          updatedAt: now,
          containerId: container.id,
          containerName,
          displayName,
          imageName: importedImage || this.config.workerImagePrefix + this.config.workerImage,
          imageId: '',
          status: 'running',
          repos: repos.length > 0 ? repos : undefined,
          mounts: mounts.length > 0 ? mounts : undefined,
          setupScript: setupScript || undefined,
          initScript: initScript || undefined,
          // SSH key attachments are per-user and not part of a bundle.
          sortOrder: this.nextSortOrder(),
          environmentId,
          pendingRebuild: false,
          ...(importedImage ? { importedImage } : {}),
        };

        // Register the worker, start it (see startRegistered).
        this.recordBuild(container.id, { environmentId: envConfig.environmentJson.id, repos, mounts });
        this.setEntry(containerInfo);
        registered = true;
        if (this.workerStore) {
          await this.workerStore.upsert(this.containerInfoToWorkerRecord(containerInfo));
        }
        await this.startRegistered(id, container);

        await this.recreateImportedMappings(userId, id, containerName, manifest);

        useLogCollector().attach(containerName, container.id, 'worker', displayName).catch(() => {});
        useLogger().info(`[container] imported worker ${containerName} (${container.id.slice(0, 12)})${importedImage ? ' with captured rootfs' : ''}`);
        emitWorkerEvent(userId, id, 'create');

        return this.containers.get(id) ?? containerInfo;
      } catch (err) {
        if (registered) this.deleteEntry(id);
        await this.workerStore?.delete(userId, id).catch(() => {});
        if (containerId) {
          await this.dockerService.removeContainer(containerId).catch(() => {});
          if (this.storageManager) {
            await this.storageManager.removeWorkerWorkspace(userId, id, containerName).catch(() => {});
            await this.storageManager.removeWorkerAgents(userId, id, containerName).catch(() => {});
            if (dockerEnabled) await this.storageManager.removeWorkerDocker(containerName).catch(() => {});
          }
        }
        await this.removeImportedImages(importedImage ?? `${IMPORT_IMAGE_PREFIX}${id}:latest`).catch(() => {});
        if (createdEnvironmentId) await this.environmentStore?.delete(createdEnvironmentId).catch(() => {});
        throw err;
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** A bundle's repos, validated like a create / settings body. Repos this
   * installation cannot clone (e.g. a self-managed GitLab provider configured
   * only on the source machine) are dropped with a warning — bundles move
   * between installations, and keeping them would make every later settings
   * save that sends the repos fail with 400. */
  private importRepos(raw: unknown): RepoConfig[] {
    if (!Array.isArray(raw)) return [];
    const repos: RepoConfig[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || !(entry as RepoConfig).url) continue;
      const parsed = parseRepoConfigs([entry]);
      if ('error' in parsed) {
        useLogger().warn(`[container] import: skipped repository ${String((entry as RepoConfig).url).slice(0, 200)} (${parsed.error})`);
        continue;
      }
      repos.push(...parsed.repos);
    }
    return repos;
  }

  /** Decide which environment an imported worker gets, without creating
   * anything yet. Built-in envs are reused by id; the importer's own env with
   * the bundle environment's name is reused; otherwise the embedded definition
   * is validated like `POST /api/environments` (an invalid one rejects the
   * import — falling back to another environment would silently change the
   * worker's network and access) and created as a new custom env. */
  private planImportEnvironment(userId: string, env: Environment | undefined): { id: string } | { create: EnvironmentPatch & { name: string } } {
    if (!this.environmentStore || !env || typeof env !== 'object') return { id: DEFAULT_ENVIRONMENT_ID };
    if (env.builtIn) {
      return { id: typeof env.id === 'string' && this.environmentStore.getById(env.id)?.builtIn ? env.id : DEFAULT_ENVIRONMENT_ID };
    }
    // Bundles from older versions carry removed fields (capability/instruction
    // ids) and lack newer ones (initScript, platformAccess) — normalize first.
    const fields = normalizeEnvironmentFields(env);
    const existing = this.environmentStore.list().find((e) => e.userId === userId && e.name === fields.name);
    if (existing) return { id: existing.id };
    // Git providers that are not configured here cannot be enabled; dropping
    // them keeps the selection as restrictive as it was.
    const known = new Set(listGitProviders().map((p) => p.id));
    const enabledGitProviderIds = fields.enabledGitProviderIds === null
      ? null
      : fields.enabledGitProviderIds.filter((p) => known.has(p));
    try {
      const validated = parseEnvironmentInput({ ...fields, enabledGitProviderIds }, { partial: false });
      const create = { ...fields, ...validated, enabledGitProviderIds, name: validated.name ?? fields.name };
      // Docker-in-Docker makes the worker privileged (root on the host); a
      // bundle cannot grant what the importer could not enable themselves.
      if (create.dockerEnabled && !useConfig().allowUserDocker && !isAdminUser(userId)) {
        useLogger().warn(`[container] import: environment "${create.name}" recreated without Docker-in-Docker (only admins may enable it unless ALLOW_USER_DOCKER=true)`);
        create.dockerEnabled = false;
      }
      return { create };
    } catch (err) {
      throw invalidBundle(`environment "${fields.name.slice(0, 100)}": ${(err as { statusMessage?: string }).statusMessage ?? (err instanceof Error ? err.message : err)}`);
    }
  }

  /** Recreate the bundle's port + domain mappings for the new worker, rewriting
   * identity (new owner, container name, worker id). They get the checks of
   * the mapping-create routes and are applied with a strict reconcile: a
   * mapping that is invalid, conflicts, or cannot be applied (e.g. an occupied
   * host port) is skipped and logged, never left in the store — there it would
   * break every later Traefik reconcile, for every user. */
  private async recreateImportedMappings(
    userId: string,
    workerId: string,
    containerName: string,
    manifest: WorkerExportManifest,
  ): Promise<void> {
    const portStore = usePortMappingStore();
    const domainStore = useDomainMappingStore();
    const traefik = useTraefikManager();
    const identity = { workerId, containerName, userId };
    type Planned = { label: string; add: () => Promise<() => Promise<unknown>> };
    const planned: Planned[] = [];

    for (const raw of Array.isArray(manifest.portMappings) ? manifest.portMappings : []) {
      const checked = checkPortMappingFields((raw ?? {}) as unknown as Record<string, unknown>);
      const label = `port mapping :${(raw as { externalPort?: unknown })?.externalPort}`;
      if ('error' in checked) {
        useLogger().warn(`[container] import: skipped ${label} (${checked.error})`);
        continue;
      }
      try {
        traefik.assertPortAcceptable(checked.ok.externalPort);
      } catch (err) {
        if (!(err instanceof TraefikPortConflictError)) throw err;
        useLogger().warn(`[container] import: skipped ${label} (${err.message})`);
        continue;
      }
      planned.push({
        label,
        add: async () => {
          const created = await portStore.add({ ...checked.ok, ...identity });
          return () => portStore.remove(created.externalPort);
        },
      });
    }

    for (const raw of Array.isArray(manifest.domainMappings) ? manifest.domainMappings : []) {
      const m = (raw ?? {}) as unknown as Record<string, unknown>;
      const label = `domain mapping ${typeof m.subdomain === 'string' && m.subdomain ? `${m.subdomain}.` : ''}${String(m.baseDomain)}${typeof m.path === 'string' ? m.path : ''}`;
      const checked = checkDomainMappingFields(m, this.config.baseDomainConfigs);
      if ('error' in checked) {
        useLogger().warn(`[container] import: skipped ${label} (${checked.error})`);
        continue;
      }
      planned.push({
        label,
        add: async () => {
          const created = await domainStore.add({ ...checked.ok, ...identity });
          return () => domainStore.remove(created.id);
        },
      });
    }
    if (planned.length === 0) return;

    // Add a set of mappings, apply them in one strict reconcile, and take them
    // out again if the apply fails. Returns the labels that could not be added.
    const applySet = async (set: Planned[]): Promise<{ ok: boolean; skipped: string[] }> => {
      const undo: (() => Promise<unknown>)[] = [];
      const skipped: string[] = [];
      for (const p of set) {
        try {
          undo.push(await p.add());
        } catch (err) {
          // A duplicate port / route or a reserved host — the store refused it.
          skipped.push(`${p.label} (${err instanceof Error ? err.message : err})`);
        }
      }
      if (undo.length === 0) return { ok: true, skipped };
      try {
        await traefik.reconcileStrict();
        return { ok: true, skipped };
      } catch (err) {
        for (const remove of undo) await remove().catch(() => {});
        useLogger().warn(`[container] import: applying ${undo.length} mapping(s) failed (${err instanceof Error ? err.message : err})`);
        return { ok: false, skipped };
      }
    };

    // Usually all mappings apply together (one Traefik reconcile). If that
    // fails, find the culprit(s) by applying them one by one.
    let result = await applySet(planned);
    const skipped = [...result.skipped];
    if (!result.ok) {
      skipped.length = 0;
      for (const p of planned) {
        result = await applySet([p]);
        skipped.push(...result.skipped);
        if (!result.ok) skipped.push(`${p.label} (Traefik could not apply it)`);
      }
    }
    for (const s of skipped) useLogger().warn(`[container] import: skipped ${s}`);
  }

  /** Archived workers, most recently archived first. */
  listArchived(): WorkerRecord[] {
    return (this.workerStore?.listArchived() ?? [])
      .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
  }

  async reconcileWorkers(): Promise<void> {
    if (!this.workerStore) return;

    // Workers created before the user-defined order existed have no
    // `sortOrder`: append them to the list by creation time, once.
    const unordered = this.list().filter((c) => c.userId && c.sortOrder === undefined);
    for (const info of unordered) info.sortOrder = this.nextSortOrder();

    const activeContainerNames = new Set<string>();
    for (const [, info] of this.containers) {
      if (!info.containerId) continue;
      activeContainerNames.add(info.containerName);
      if (!info.userId) {
        // No record for this container's `agentor.id` — persisting it would
        // create an ownerless `users//workers.json`.
        useLogger().warn(`[container] container ${info.containerName} has no worker record — left unmanaged`);
        continue;
      }
      const existing = this.workerStore.get(info.userId, info.id);
      if (!existing || existing.status === 'active') {
        await this.workerStore.upsert(this.containerInfoToWorkerRecord(info));
      }
    }

    for (const worker of this.workerStore.listActive()) {
      if (!activeContainerNames.has(this.buildContainerName(worker.id))) {
        await this.workerStore.archive(worker.userId, worker.id);
      }
    }
  }

  /** Project the runtime ContainerInfo down to the minimal persisted record —
   * dropping everything Docker can re-discover (containerId, containerName,
   * imageName, imageId) and keeping only the worker's identity + config. */
  private containerInfoToWorkerRecord(info: ContainerInfo): WorkerRecord {
    return {
      id: info.id,
      userId: info.userId,
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      displayName: info.displayName,
      status: 'active',
      environmentId: info.environmentId,
      repos: info.repos,
      mounts: info.mounts,
      setupScript: info.setupScript,
      initScript: info.initScript,
      sshKeyIds: info.sshKeyIds,
      gitSigningKeyId: info.gitSigningKeyId,
      sortOrder: info.sortOrder,
      pendingRebuild: info.pendingRebuild,
      importedImage: info.importedImage,
    };
  }

  async logs(id: string, tail?: number): Promise<string> {
    return this.dockerService.getLogs(this.dockerIdFor(id), tail);
  }

  async listTmuxWindows(id: string): Promise<TmuxWindow[]> {
    return this.dockerService.execListTmuxWindows(this.dockerIdFor(id));
  }

  /** Run a tmux operation in a worker. A worker reports `running` as soon as
   * its container starts, a moment before the boot has created the tmux server
   * and session `main`: when the operation fails for that reason, wait for the
   * session (bounded) and run it once more. */
  private async withTmuxSession<T>(containerId: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (!(err instanceof Error) || !TMUX_NOT_READY_RE.test(err.message)) throw err;
      const deadline = Date.now() + TMUX_SESSION_WAIT_MS;
      for (;;) {
        const res = await this.dockerService.execCapture(containerId, ['tmux', 'has-session', '-t', 'main'], { timeoutMs: 5_000 });
        if (res.exitCode === 0) break;
        // Still not there: the caller maps this error to "not ready yet" (409).
        if (Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return op();
    }
  }

  /** Create a window in session `main` and return it, including its stable id. */
  async createTmuxWindow(id: string, name?: string): Promise<TmuxWindow> {
    const containerId = this.dockerIdFor(id);
    const windowName = name || `shell-${nanoid(4)}`;
    // `-P -F` prints the new window's id: no guessing by name afterwards.
    const windowId = await this.withTmuxSession(containerId, async () => {
      const res = await this.dockerService.execCapture(
        containerId,
        ['tmux', 'new-window', '-t', 'main:', '-n', windowName, '-P', '-F', '#{window_id}'],
        { timeoutMs: 15_000 },
      );
      const out = res.stdout.toString('utf8').trim();
      if (res.exitCode !== 0 || !/^@\d+$/.test(out)) {
        throw new Error(`Failed to create tmux window: ${res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`}`);
      }
      return out;
    });
    const windows = await this.dockerService.execListTmuxWindows(containerId);
    const created = windows.find((w) => w.id === windowId);
    if (!created) {
      throw new Error('Failed to find newly created tmux window');
    }
    emitWorkerEvent(this.containers.get(id)?.userId, id, 'tmux');
    return created;
  }

  /** Window 0 runs the worker's init script and carries the respawn hook, so it
   * is never renamed or closed. `window` is an index or a tmux id (`@N`). */
  private async assertTmuxWindowNotMain(id: string, window: number | string, action: 'rename' | 'kill'): Promise<void> {
    const isMain = typeof window === 'number'
      ? window === 0
      : (await this.listTmuxWindows(id)).some((w) => w.id === window && w.index === 0);
    if (isMain) throw new Error(`Cannot ${action} the main tmux window`);
  }

  private static tmuxWindowTarget(window: number | string): string {
    const target = String(window);
    if (!/^(\d+|@\d+)$/.test(target)) throw new Error(`Invalid tmux window "${target}"`);
    return `main:${target}`;
  }

  async renameTmuxWindow(id: string, window: number | string, newName: string): Promise<void> {
    const target = ContainerManager.tmuxWindowTarget(window);
    await this.assertTmuxWindowNotMain(id, window, 'rename');
    await this.dockerService.execTmux(this.dockerIdFor(id), ['rename-window', '-t', target, newName]);
    emitWorkerEvent(this.containers.get(id)?.userId, id, 'tmux');
  }

  async killTmuxWindow(id: string, window: number | string): Promise<void> {
    const target = ContainerManager.tmuxWindowTarget(window);
    await this.assertTmuxWindowNotMain(id, window, 'kill');
    await this.dockerService.execTmux(this.dockerIdFor(id), ['kill-window', '-t', target]);
    emitWorkerEvent(this.containers.get(id)?.userId, id, 'tmux');
  }

  // --- Programmatic access (exec, tmux I/O, desktop) ---
  // The same interactions a human has through the terminal and desktop panes,
  // as request/response calls (used by the REST API and thereby MCP).

  /** Run a bash command in the worker as the `agent` user. Not a login shell:
   * `~/.bash_logout` would print terminal escapes into stdout on `exit`, and the
   * image's PATH already includes the agent CLIs. The command is bounded by
   * coreutils `timeout` inside the container. */
  async execCommand(id: string, command: string, opts: { cwd?: string; timeoutSeconds?: number } = {}): Promise<WorkerExecResult> {
    const timeoutSeconds = opts.timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_SECONDS;
    const started = Date.now();
    const res = await this.dockerService.execCapture(
      this.assertRunning(id).containerId,
      ['timeout', '--kill-after=5', String(timeoutSeconds), 'bash', '-c', command],
      {
        user: 'agent',
        workingDir: opts.cwd || '/workspace',
        maxOutputBytes: EXEC_MAX_OUTPUT_BYTES,
        timeoutMs: (timeoutSeconds + 15) * 1000,
      },
    );
    const durationMs = Date.now() - started;
    // 124 / 137 are coreutils `timeout`'s terminate / kill codes — but a
    // command can exit 124 itself or be OOM-killed (137), so only count them
    // once the time limit has actually elapsed.
    const killedByTimeout = (res.exitCode === 124 || res.exitCode === 137) && durationMs >= timeoutSeconds * 1000;
    return {
      exitCode: res.exitCode,
      stdout: res.stdout.toString('utf8'),
      stderr: res.stderr.toString('utf8'),
      truncated: res.truncated,
      timedOut: res.timedOut || killedByTimeout,
      durationMs,
    };
  }

  /** Run a tmux command, failing (unlike `execTmux`) when tmux reports an
   * error such as an unknown window. */
  private async tmuxStrict(id: string, args: string[]): Promise<string> {
    const res = await this.dockerService.execCapture(this.assertRunning(id).containerId, ['tmux', ...args], { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.toString('utf8').trim() || `tmux ${args[0]} failed`);
    }
    return res.stdout.toString('utf8');
  }

  /** Leave copy mode (or any other tmux mode) in `target` if it is in one — a
   * window someone scrolled back in would otherwise run typed keys as
   * copy-mode commands instead of passing them to the program. Best effort,
   * never throws: a failure here (no session yet, an old tmux) must not fail
   * the request; the keys themselves are sent strictly afterwards. */
  private async leaveTmuxMode(containerId: string, target: string): Promise<void> {
    try {
      const mode = await this.dockerService.execCapture(containerId, ['tmux', 'display-message', '-p', '-t', target, '#{pane_in_mode}'], { timeoutMs: 5_000 });
      if (mode.exitCode !== 0 || mode.stdout.toString('utf8').trim() !== '1') return;
      await this.dockerService.execCapture(containerId, ['tmux', 'copy-mode', '-q', '-t', target], { timeoutMs: 5_000 });
    } catch {
      // ignore — see above
    }
  }

  /** Type into a tmux window as if at the keyboard — see `TmuxKeysInput`. */
  async sendTmuxKeys(id: string, windowIndex: number, input: TmuxKeysInput): Promise<void> {
    const target = `main:${windowIndex}`;
    const containerId = this.assertRunning(id).containerId;
    await this.leaveTmuxMode(containerId, target);
    // Only the first tmux call waits for a session that is still being created
    // (withTmuxSession retries it once): nothing was typed when it failed, and
    // the later calls find the session.
    let first = true;
    const send = (args: string[]) => {
      if (!first) return this.tmuxStrict(id, args);
      first = false;
      return this.withTmuxSession(containerId, () => this.tmuxStrict(id, args));
    };
    // `--` ends tmux's options, so text such as `- item` or `--help` is typed, not parsed.
    if (input.keys?.length) await send(['send-keys', '-t', target, '--', ...input.keys]);
    if (input.text) await send(['send-keys', '-t', target, '-l', '--', input.text]);
    if (input.enter) {
      // TUIs (agent CLIs) treat an Enter that arrives in the same read as the
      // text as part of a paste; a short pause makes it a real key press.
      if (input.text) await new Promise((resolve) => setTimeout(resolve, TMUX_ENTER_DELAY_MS));
      await send(['send-keys', '-t', target, 'Enter']);
    }
  }

  /** The visible screen of a tmux window plus `historyLines` of scrollback, as
   * plain text (wrapped lines joined, trailing blank lines removed). */
  async captureTmuxWindow(id: string, windowIndex: number, historyLines = 0): Promise<string> {
    const output = await this.withTmuxSession(this.assertRunning(id).containerId, () => this.tmuxStrict(id, [
      'capture-pane', '-p', '-J', '-t', `main:${windowIndex}`, '-S', historyLines > 0 ? `-${historyLines}` : '0',
    ]));
    return output.replace(/\s+$/, '');
  }

  /** PNG screenshot of the worker's virtual display (Xvfb `:99`). */
  async captureDesktopScreenshot(id: string): Promise<Buffer> {
    const res = await this.dockerService.execCapture(this.assertRunning(id).containerId, ['maim', '--hidecursor'], {
      env: [`DISPLAY=${WORKER_DISPLAY}`],
      maxOutputBytes: 64 * 1024 * 1024,
      timeoutMs: 20_000,
    });
    if (res.exitCode !== 0 || res.stdout.length === 0) {
      throw new Error(`screenshot failed: ${res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`}`);
    }
    return res.stdout;
  }

  /** Perform one mouse / keyboard action on the worker's virtual display. */
  async sendDesktopInput(id: string, input: DesktopInputAction): Promise<void> {
    const res = await this.dockerService.execCapture(this.assertRunning(id).containerId, ['xdotool', ...xdotoolArgs(input)], {
      env: [`DISPLAY=${WORKER_DISPLAY}`],
      timeoutMs: 60_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`desktop input failed: ${res.stderr.toString('utf8').trim() || `exit ${res.exitCode}`}`);
    }
  }

  getServiceStatus(id: string): ServiceStatus {
    const info = this.containers.get(id);
    return {
      running: info?.status === 'running',
      containerId: info?.containerId,
    };
  }

  // --- Generic app instance methods ---

  async listAppInstances(id: string, appTypeId: string): Promise<AppInstanceInfo[]> {
    const info = this.containers.get(id);
    if (!info || info.status !== 'running') return [];
    const instances = await this.dockerService.listAppInstances(info.containerId, appTypeId);

    // Enrich instances with their externally mapped port (if any) so the UI
    // can render SSH connection strings etc. without a second round-trip.
    const appType = getAppType(appTypeId);
    if (appType?.autoPortMapping) {
      for (const inst of instances) {
        const mapping = usePortMappingStore().findByWorkerAndAppType(info.containerName, appTypeId, inst.id);
        if (mapping) inst.externalPort = mapping.externalPort;
      }
    }
    return instances;
  }

  /** AppCreateResult — returned by createAppInstance. `externalPort` is set for
   * apps with `autoPortMapping` (e.g. ssh) so the UI can render the connect
   * string immediately. */
  async createAppInstance(
    id: string,
    appTypeId: string,
  ): Promise<{ id: string; port: number; externalPort?: number }> {
    const info = this.assertRunning(id);

    const appType = getAppType(appTypeId);
    if (!appType) {
      throw new Error(`Unknown app type: ${appTypeId}`);
    }

    const existing = await this.dockerService.listAppInstances(info.containerId, appTypeId);

    if (appType.singleton) {
      const alreadyRunning = existing.find((i) => i.status === 'running' || i.status === 'auth_required');
      if (alreadyRunning) {
        const err = new Error(`${appType.displayName} is already running`) as Error & { statusCode?: number };
        err.statusCode = 409;
        throw err;
      }
    } else if (existing.length >= appType.maxInstances) {
      throw new Error(`Maximum ${appType.displayName} instances reached (${appType.maxInstances})`);
    }

    // Allocate an internal port. Apps without a port range (`ports: []`) use
    // port 0 as a sentinel — this fits the VS Code tunnel app, which talks to
    // Microsoft's relay and does not expose a local listening port.
    let port: number;
    if (appType.fixedInternalPort !== undefined) {
      port = appType.fixedInternalPort;
    } else if (appType.ports.length === 0) {
      port = 0;
    } else {
      const portDef = appType.ports[0]!;
      const usedPorts = new Set(existing.map((i) => i.port));
      let found: number | null = null;
      for (let p = portDef.internalPortStart; p <= portDef.internalPortEnd; p++) {
        if (!usedPorts.has(p)) { found = p; break; }
      }
      if (found === null) throw new Error(`No available ports for ${appType.displayName}`);
      port = found;
    }

    // Allocate an instance id. For singletons the id is fixed to the app type id
    // so restarts reuse the same identifier (and the same port mapping).
    const instanceId = appType.singleton ? appTypeId : `${appTypeId}-${Date.now().toString(36)}`;

    // Compose any app-type-specific extra args for `manage.sh start`.
    const extraArgs: string[] = [];
    if (appTypeId === 'vscode') {
      extraArgs.push(this.buildTunnelName(info.userId, info.id));
    }

    // Auto port mapping — allocate or reuse BEFORE calling manage.sh, so the
    // user sees a consistent mapping even if manage.sh later fails (they can
    // remove it manually if needed).
    let externalPort: number | undefined;
    if (appType.autoPortMapping) {
      externalPort = await this.ensureAutoPortMapping(info, appType, instanceId, port);
    }

    await this.dockerService.startAppInstance(info.containerId, appTypeId, instanceId, port, extraArgs);

    return { id: instanceId, port, ...(externalPort !== undefined ? { externalPort } : {}) };
  }

  private async ensureAutoPortMapping(
    info: ContainerInfo,
    appType: NonNullable<ReturnType<typeof getAppType>>,
    instanceId: string,
    internalPort: number,
  ): Promise<number> {
    const cfg = appType.autoPortMapping!;
    const store = usePortMappingStore();
    const traefik = useTraefikManager();
    const existing = store.findByWorkerAndAppType(info.containerName, appType.id, instanceId);
    if (existing) {
      return existing.externalPort;
    }

    // Allocate a port and apply it transactionally. If the chosen external port
    // turns out to be occupied on the host, the strict reconcile rolls Traefik
    // back and rejects; we drop that candidate and try the next free port rather
    // than leaving a mapping that Traefik can't bind. Bounded so a fully blocked
    // range fails fast instead of scanning thousands of ports.
    const tried = new Set<number>();
    const MAX_ATTEMPTS = 20;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const externalPort = store.findFreeExternalPort(cfg.externalPortStart, cfg.externalPortEnd, tried);
      if (externalPort === null) {
        throw new Error(
          `No available external ports for ${appType.displayName} in ${cfg.externalPortStart}-${cfg.externalPortEnd}`,
        );
      }
      tried.add(externalPort);
      await store.add({
        externalPort,
        type: cfg.type,
        workerId: info.id,
        containerName: info.containerName,
        internalPort,
        appType: appType.id,
        instanceId,
        userId: info.userId,
      });
      try {
        await traefik.reconcileStrict();
        return externalPort;
      } catch (err) {
        await store.remove(externalPort).catch(() => {});
        useLogger().warn(
          `[container] auto port mapping :${externalPort} for ${appType.displayName} could not be bound (${err instanceof Error ? err.message : err}) — trying next port`,
        );
      }
    }
    throw new Error(
      `Could not allocate a bindable external port for ${appType.displayName} after ${MAX_ATTEMPTS} attempts`,
    );
  }

  async stopAppInstance(id: string, appTypeId: string, instanceId: string): Promise<void> {
    const info = this.assertRunning(id);
    await this.dockerService.stopAppInstance(info.containerId, appTypeId, instanceId);
  }
}
