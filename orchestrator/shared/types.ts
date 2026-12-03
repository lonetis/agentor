export interface RepoConfig {
  /** Git provider id (see `GitProviderInfo.id`). */
  provider: string;
  /** Full clone URL, or the repo path on the provider (`owner/repo`,
   * `group/subgroup/project`). */
  url: string;
  branch?: string;
}

/** Hosting software behind a git provider — selects the API client and the
 * worker-side auth setup. */
export type GitProviderType = 'github' | 'gitlab';

/** A git provider as `GET /api/git-providers` returns it. gitlab.com and GitHub
 * are built in; self-managed GitLab servers come from `GITLAB_INSTANCES`. */
export interface GitProviderInfo {
  id: string;
  type: GitProviderType;
  displayName: string;
  /** Web base URL, e.g. `https://gitlab.example.com`. */
  url: string;
  placeholder: string;
  /** Per-user env var holding the token for this provider (e.g. `GITLAB_TOKEN`). */
  tokenEnvVar: string;
  /** Whether the calling user has a value set for `tokenEnvVar`. */
  tokenConfigured: boolean;
}

/** A repository on a git provider. `fullName` is its path there: `owner/repo`
 * on GitHub, `group[/subgroup…]/project` on GitLab. */
export interface GitRepoInfo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

export interface GitBranchInfo {
  name: string;
}

/** `GET /api/git-providers/:providerId/repos`. */
export interface GitRepoList {
  repos: GitRepoInfo[];
  tokenConfigured: boolean;
  /** The token's account — the default owner for new repositories. */
  username: string;
  /** Other namespaces (GitHub orgs, GitLab groups) the user can create repositories in. */
  namespaces: string[];
  /** Set when a token IS configured but the provider request failed. */
  error?: string;
}

/** `GET /api/git-providers/:providerId/branches`. */
export interface GitBranchList {
  branches: GitBranchInfo[];
  defaultBranch: string;
}

export interface MountConfig {
  source: string;
  target: string;
  readOnly?: boolean;
}

/**
 * Common shape shared by every persisted resource. Resources extend this (and
 * usually `UserOwnedResource`) and add their own fields — keeping the model
 * extensible: new optional fields can be added in a later release without
 * touching the base. `id` is always a UUID v4 minted server-side.
 */
export interface BaseResource {
  /** UUID v4 — the stable, immutable identity of the resource. */
  id: string;
  /** ISO 8601 timestamp of first creation. */
  createdAt: string;
  /** ISO 8601 timestamp of the last mutation. */
  updatedAt: string;
}

/** A resource owned by a user. `userId` is `null` only for platform-seeded
 * built-in entries (see `builtIn`). */
export interface UserOwnedResource extends BaseResource {
  userId: string;
}

/** A window of the worker's tmux session `main`. */
export interface TmuxWindow {
  /** tmux window id (`@N`): stable for the window's whole life, unlike `index`,
   * which tmux reuses after a window is closed. */
  id: string;
  /** Position in the session; 0 is the main window (never renamed or closed). */
  index: number;
  name: string;
  /** Whether it is session `main`'s current window (viewers each keep their own). */
  active: boolean;
}

export interface AppInstanceInfo {
  id: string;
  appType: string;
  /** Internal container port the app is listening on. `0` when the app does not expose a port (e.g. vscode tunnel). */
  port: number;
  status: 'running' | 'stopped' | 'auth_required';
  /** Externally reachable port from the auto-created port mapping, if any (e.g. ssh). */
  externalPort?: number;
  /** VS Code tunnel machine name once the tunnel has connected. */
  machineName?: string;
  /** Device-code auth URL (VS Code tunnel) while the app is in `auth_required`. */
  authUrl?: string;
  /** Device-code auth code (VS Code tunnel) while the app is in `auth_required`. */
  authCode?: string;
}

export type NetworkMode = 'block-all' | 'block' | 'package-managers' | 'full' | 'custom';

export interface ServiceStatus {
  running: boolean;
  containerId?: string;
}

/** Result of running a one-shot command in a worker (`POST /api/containers/:id/exec`). */
export interface WorkerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Output beyond the per-stream cap was dropped. */
  truncated: boolean;
  /** The command hit its timeout and was killed. */
  timedOut: boolean;
  durationMs: number;
}

/** Input for a tmux window, applied in order: `keys` (tmux key names such as
 * `C-c`, `Up`, `Escape`), then `text` (typed literally), then Enter. */
export interface TmuxKeysInput {
  keys?: string[];
  text?: string;
  enter?: boolean;
}

export type DesktopInputActionType =
  | 'click' | 'double_click' | 'right_click' | 'middle_click'
  | 'move' | 'drag' | 'scroll' | 'type' | 'key';

/** One mouse / keyboard action on a worker's virtual desktop. Coordinates are
 * screen pixels (the display is 1920x1080, same as the screenshot). */
export interface DesktopInputAction {
  action: DesktopInputActionType;
  x?: number;
  y?: number;
  /** Drag end point. */
  toX?: number;
  toY?: number;
  /** Text for `type`. */
  text?: string;
  /** xdotool key combination for `key`, e.g. `Return`, `ctrl+l`, `alt+Tab`. */
  keys?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  /** Scroll steps (default 3). */
  amount?: number;
}

export type ContainerStatus = 'creating' | 'running' | 'stopped' | 'removing' | 'error';

/** A worker. `id` is the worker's stable UUID identity (immutable across
 * rebuild/unarchive); `containerId`/`containerName` describe the current Docker
 * container (the `containerId` changes on every rebuild). Extends
 * `UserOwnedResource` so it carries `id`/`userId`/`createdAt`/`updatedAt`. */
export interface ContainerInfo extends UserOwnedResource {
  /** Current Docker container ID (64-hex; the short form is the in-container
   * hostname). Changes on every rebuild/unarchive — never use it as the worker's
   * identity (use `id`). */
  containerId: string;
  /** Globally unique Docker container name — `<containerPrefix>-<id>`. The stable
   * DNS identifier Traefik routes to and the prefix for per-worker volume names. */
  containerName: string;
  /** Editable, user-facing label shown throughout the dashboard. Free-form (may
   * contain spaces/mixed case, need not be unique). Defaults to a friendly
   * generated slug when the user provides none. Renameable without recreating
   * the container — see `PATCH /api/containers/:id`. */
  displayName: string;
  /** Worker image reference (e.g. `agentor-worker:latest`). */
  imageName: string;
  imageId: string;
  status: ContainerStatus;
  repos?: RepoConfig[];
  mounts?: MountConfig[];
  /** Worker-level setup script — runs at every container start, after the
   * environment's setup script. Fetched live by the worker at boot, so an edit
   * applies on the next start (restart or rebuild), not only after a rebuild. */
  setupScript?: string;
  /** Worker-level init script — the command started in tmux once setup finished
   * (window 0, or window 1 `init` when the environment has its own init
   * script). Fetched live at boot like `setupScript`. */
  initScript?: string;
  /** Ids of the owner's SSH keys attached to this worker (written to
   * `/run/agentor/ssh/` inside the worker). Applied live. */
  sshKeyIds?: string[];
  /** One of `sshKeyIds` used for git commit/tag signing, or null/absent for none. */
  gitSigningKeyId?: string | null;
  /** User-defined position in the worker list (lower first). New workers get the
   * owner's highest value + 1. */
  sortOrder?: number;
  /** Foreign key to the assigned environment. The environment's own config (CPU /
   * memory / network / docker / scripts / env vars / exposed APIs / platform
   * access) is NOT copied onto the worker — it is resolved live from the
   * EnvironmentStore by this id when the container is built. The git identity is
   * likewise resolved live from the owning `userId`. */
  environmentId?: string;
  /** True when the worker's stored rebuild-tier config (environment, repos,
   * mounts) differs from what its container was built with. Recomputed on every
   * settings change, so reverting an edit clears it again; edits saved while a
   * rebuild runs are kept and keep it set. Live edits (display name, SSH keys)
   * and next-start edits (setup / init script) never set it. Cleared when the
   * container is (re)created from the stored config — create, rebuild, unarchive. */
  pendingRebuild?: boolean;
  /** Set on workers restored from an export that captured the source container's
   * filesystem. The per-worker imported image the worker runs (reused across
   * rebuild/unarchive). Unset for normal workers running the standard image. */
  importedImage?: string;
}

export interface CreateContainerRequest {
  /** Editable, user-facing label. Free-form; defaults to a generated friendly
   * slug server-side when omitted. The internal worker identity is a UUID v4
   * minted by the orchestrator and is never client-supplied. */
  displayName?: string;
  repos?: RepoConfig[];
  mounts?: MountConfig[];
  /** Foreign key to the environment whose config (incl. CPU/memory limits) the
   * worker is built with. Resource limits are an environment property — there is
   * no per-worker limit override. */
  environmentId?: string;
  setupScript?: string;
  initScript?: string;
  /** Ids of the owner's SSH keys to attach (see `ContainerInfo.sshKeyIds`). */
  sshKeyIds?: string[];
  /** One of `sshKeyIds` used for git signing, or null. */
  gitSigningKeyId?: string | null;
  /** Populated server-side from the authenticated session — never sent by clients.
   * The owner; the worker's git identity is resolved live from this user. */
  userId?: string;
}

/** Partial worker-settings update accepted by `PATCH /api/containers/:id` (and,
 * restricted, `PATCH /api/worker-self/settings`). Every field is optional — only
 * the keys present are changed. Tiers:
 * - live: `displayName`, `sshKeyIds`, `gitSigningKeyId`
 * - next start (no rebuild needed): `setupScript`, `initScript`
 * - rebuild (`pendingRebuild` until the next rebuild): `environmentId`, `repos`, `mounts` */
export interface UpdateContainerSettingsRequest {
  displayName?: string;
  environmentId?: string;
  setupScript?: string;
  initScript?: string;
  repos?: RepoConfig[];
  mounts?: MountConfig[];
  sshKeyIds?: string[];
  gitSigningKeyId?: string | null;
}

/** Body of `PUT /api/containers/order`. */
export interface ReorderContainersRequest {
  /** Worker ids in the desired order (lower position first). */
  ids: string[];
}

export interface ImageUpdateInfo {
  name: string;
  localDigest: string;
  remoteDigest: string;
  updateAvailable: boolean;
  lastChecked: string;
  error?: string;
}

export type UpdatableImage = 'orchestrator' | 'worker' | 'traefik';

export interface UpdateStatus {
  orchestrator: ImageUpdateInfo | null;
  worker: ImageUpdateInfo | null;
  traefik: ImageUpdateInfo | null;
  isProductionMode: boolean;
}

export interface ApplyResult {
  orchestratorPulled: boolean;
  workerPulled: boolean;
  traefikPulled: boolean;
  orchestratorRestarting: boolean;
  errors: string[];
}

export interface PruneResult {
  imagesDeleted: number;
  spaceReclaimed: number;
}

export type AgentAuthType = 'oauth' | 'api-key' | 'none';

export interface UsageWindow {
  label: string;
  utilization: number;
  resetsAt: string | null;
}

export interface AgentUsageInfo {
  agentId: string;
  displayName: string;
  authType: AgentAuthType;
  usageAvailable: boolean;
  windows: UsageWindow[];
  planType?: string;
  error?: string;
  lastChecked?: string;
  lastFetchTime?: string;
}

export interface AgentUsageStatus {
  agents: AgentUsageInfo[];
}

export interface ExposeApis {
  portMappings: boolean;
  domainMappings: boolean;
  usage: boolean;
}

/** The single source of the `exposeApis` defaults (every worker-self API exposed). */
export const DEFAULT_EXPOSE_APIS: Readonly<ExposeApis> = Object.freeze({
  portMappings: true,
  domainMappings: true,
  usage: true,
});

/** How much of the platform a worker may control on its owner's behalf:
 * - `none`  — only the read-only worker-self routes (info, settings, guide, ssh keys)
 *            plus the APIs enabled in `exposeApis`;
 * - `self`  — additionally reconfigure itself (display name, scripts, repos) and
 *            rebuild / restart itself;
 * - `owner` — additionally switch its environment and call the whole REST API /
 *            worker MCP endpoint as its owner (role `user`). */
export type PlatformAccess = 'none' | 'self' | 'owner';

export const PLATFORM_ACCESS_LEVELS: readonly PlatformAccess[] = ['none', 'self', 'owner'];

/** A reusable worker configuration. Exactly one environment is `builtIn` — the
 * global default (editable by admins, never deletable, `userId: null`). */
export interface EnvironmentInfo {
  id: string;
  name: string;
  /** True only for the single global default environment. */
  builtIn: boolean;
  /** Owner; null for the built-in default. */
  userId: string | null;
  createdAt: string;
  updatedAt: string;
  cpuLimit: number;
  memoryLimit: string;
  networkMode: NetworkMode;
  allowedDomains: string[];
  includePackageManagerDomains: boolean;
  dockerEnabled: boolean;
  /** Extra env vars as `KEY=VALUE` lines. */
  envVars: string;
  /** Runs at every container start, before the worker's own setup script. */
  setupScript: string;
  /** Started in tmux window 0 at every container start; when the worker has
   * its own init script too, that one runs in window 1 (`init`). */
  initScript: string;
  exposeApis: ExposeApis;
  platformAccess: PlatformAccess;
  /** Git providers whose owner credentials workers get: null = all (also
   * providers configured later), [] = none, or a list of provider ids. */
  enabledGitProviderIds: string[] | null;
}

export interface CredentialInfo {
  agentId: string;
  fileName: string;
  configured: boolean;
}

/** A single env var the user wants injected into every worker they own, keyed by
 * the actual env var NAME (e.g. `GITHUB_TOKEN`). Predefined and custom env vars
 * are stored uniformly — the predefined/custom split is purely a UI convenience. */
export interface UserEnvVar {
  key: string;
  value: string;
}

export interface UserEnvVars {
  userId: string;
  createdAt: string;
  updatedAt: string;
  /** All env vars (predefined + custom alike), keyed by env var name. */
  envVars: UserEnvVar[];
}

/** Body of `PUT /api/account/env-vars`. A PUT REPLACES the whole list, so a
 * present `envVars` is the complete new set (and `[]` clears it). `envVars` is
 * optional only for backward compatibility — an omitted/`{}` body is treated by
 * the route as "no env vars supplied", not a partial merge. */
export type UserEnvVarsInput = { envVars?: UserEnvVar[] };

/** Well-known env var names the Account UI surfaces with dedicated inputs (in
 * order). Storage treats them identically to any other env var — this list is
 * only a UI affordance and is trivially extensible by adding a key. */
export const PREDEFINED_ENV_VAR_KEYS = [
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
] as const;

/** The user's SSH public key(s) — NOT an env var. Stored only in
 * `<DATA_DIR>/users/<userId>/ssh/authorized_keys` (1:1 with the Account UI field)
 * and bind-mounted read-only into every worker the user owns. */
export interface UserSshKey {
  sshPublicKey: string;
}

// --- Per-user SSH private keys (outbound ssh / git signing) -----------------

/** A user's SSH key pair, persisted in `<DATA_DIR>/users/<userId>/ssh-keys.json`.
 * Keys attached to a worker (`ContainerInfo.sshKeyIds`) are written into it as
 * `/run/agentor/ssh/<name>` — `name` doubles as that file name. Server-side
 * only: the private key never leaves the orchestrator except to the workers it
 * is attached to (`GET /api/worker-self/ssh-keys`). */
export interface SshKeyRecord extends UserOwnedResource {
  /** `[A-Za-z0-9._-]{1,64}`, unique per user (case-insensitive). */
  name: string;
  /** OpenSSH public key line: `<keyType> <base64> agentor:<name>`. */
  publicKey: string;
  /** Unencrypted private key in OpenSSH `openssh-key-v1` armor. */
  privateKey: string;
  /** `SHA256:<base64 without padding>` — the `ssh-keygen -l` fingerprint. */
  fingerprint: string;
  /** SSH algorithm name, e.g. `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`. */
  keyType: string;
}

/** The only SSH key shape account routes ever return (no private key). */
export type SshKeyInfo = Omit<SshKeyRecord, 'privateKey'>;

/** Body of `POST /api/account/ssh-keys`. Without `privateKey` an Ed25519 key is
 * generated; with it the key is imported (OpenSSH or PEM, unencrypted), and an
 * optional `publicKey` must be its public half. */
export interface CreateSshKeyRequest {
  name: string;
  privateKey?: string;
  publicKey?: string;
}

/** Body of `PATCH /api/account/ssh-keys/:id`. */
export interface UpdateSshKeyRequest {
  name: string;
}

// --- Rex terminal gateway (per user) ----------------------------------------

/** How worker tabs behave in Rex: `native` — Rex's own selection, copy, find
 * and scrollback (tmux draws on Rex's main screen, without mouse capture);
 * `tmux` — tmux's mouse mode (the wheel scrolls tmux's copy mode, a drag
 * selects in tmux). */
export type RexTerminalMode = 'native' | 'tmux';

/** SSH access to the Rex gateway (`ssh://<username>@<host>:<port>`). */
export interface RexSshAccess {
  /** False when the server publishes no SSH port (`REX_GATEWAY_SSH=off`). */
  available: boolean;
  enabled: boolean;
  /** Host and port users connect to (`REX_GATEWAY_HOST` / `REX_GATEWAY_PORT`). */
  host: string;
  port: number;
  /** `ssh://<username>@<host>:<port>` — what `rex hosts add` takes (empty while off). */
  url: string;
  /** Whether the user saved an SSH public key (Account → SSH); without it the
   * gateway refuses the login. */
  hasKey: boolean;
}

/** Tailscale access: the user's Rex server joins the user's own tailnet with
 * Rex's built-in Tailscale as device `hostname`; only the Tailscale login that
 * signed the device in may connect. */
export interface RexTailscaleAccess {
  /** False when the server does not offer it (`REX_GATEWAY_TAILSCALE=off`). */
  available: boolean;
  enabled: boolean;
  /** Tailnet device name of the user's Rex server. */
  hostname: string;
  /** The Rex server's Tailscale state as Rex reports it: `disabled`,
   * `starting`, `needs_login`, `running`, … (`unknown` until the first check). */
  state: string;
  /** Sign-in link while the device needs a login (`needs_login`). */
  authUrl?: string;
  /** The address to add in Rex once the device is up, e.g.
   * `https://agentor-alice.example.ts.net`. */
  url?: string;
  /** The Tailscale login that owns the device. */
  owner?: string;
  /** A problem turning Tailscale on or off, if any. */
  error?: string;
}

/** `GET /api/account/rex` — the caller's Rex gateway access. Every worker of
 * the user is a Rex session, every tmux window a tab; the user reaches their
 * own Rex server over SSH and/or Tailscale. */
export interface RexAccountStatus {
  /** False when the server runs without a gateway (`REX_GATEWAY=off`). */
  available: boolean;
  /** Any access on — the user has an account on the gateway. */
  enabled: boolean;
  /** The gateway account — the user's Agentor username. */
  username: string;
  ssh: RexSshAccess;
  tailscale: RexTailscaleAccess;
  /** `off` (no gateway), `starting` (container or the user's account still
   * being set up), `running` or `error`. Kept a string so new states don't
   * break older clients. */
  gatewayStatus: string;
  terminalMode: RexTerminalMode;
  /** A session the user creates in Rex creates a worker. */
  createWorkers: boolean;
  /** Environment of those workers (null = the default environment). */
  workerEnvironmentId: string | null;
  /** What is wrong or missing (gateway error, no SSH public key, …), if anything. */
  message?: string;
  /** Same as `ssh.host` / `ssh.port` / `ssh.url` / `ssh.hasKey` (older clients). */
  host: string;
  port: number;
  sshUrl: string;
  hasSshKey: boolean;
}

/** Body of `PUT /api/account/rex`: only the fields sent change. */
export interface UpdateRexAccountRequest {
  /** Older clients: the same as `ssh`. */
  enabled?: boolean;
  ssh?: boolean;
  tailscale?: boolean;
  tailscaleHostname?: string;
  /** One-time Tailscale auth key that enrolls the device without the browser
   * sign-in. Used once, never stored. */
  tailscaleAuthKey?: string;
  terminalMode?: RexTerminalMode;
  createWorkers?: boolean;
  workerEnvironmentId?: string | null;
}

/** Live resource metrics for a single worker container, sampled via the Docker
 * stats API. CPU is expressed as a percentage of the whole host (0-100 across
 * all cores); network/disk are live byte rates. */
export interface WorkerMetrics {
  /** The worker's UUID `id`. */
  workerId: string;
  /** Stable Docker container name (`<prefix>-<id>`). */
  containerName: string;
  displayName: string;
  status: ContainerStatus;
  /** 0-100 — fraction of total host CPU capacity used by this worker. */
  cpuUtilization: number;
  memoryUsedBytes: number;
  /** The worker's memory limit (cgroup limit; equals host memory when uncapped). */
  memoryLimitBytes: number;
  /** 0-100. */
  memoryUtilization: number;
  /** Disk space used by the worker's `/workspace` + agent-data (sampled on a
   * slower cadence than cpu/mem; 0 until first sampled). */
  diskUsedBytes: number;
  netRxBytesPerSec: number;
  netTxBytesPerSec: number;
  blkReadBytesPerSec: number;
  blkWriteBytesPerSec: number;
  lastChecked: string;
  error?: string;
}

export interface WorkerMetricsStatus {
  workers: WorkerMetrics[];
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSource = 'orchestrator' | 'worker' | 'traefik' | 'rex';

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  source: LogSource;
  sourceId?: string;
  sourceName?: string;
  message: string;
}
