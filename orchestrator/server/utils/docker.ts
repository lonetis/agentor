import Docker from 'dockerode';
import { Writable } from 'node:stream';
import { posix } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Config } from './config';
import { getAppType } from './apps';
import { renderUserEnvVars } from './user-env-store';
import type { MountConfig, TmuxWindow, AppInstanceInfo, NetworkMode, ExposeApis, UserEnvVars, PlatformAccess } from '../../shared/types';
import type { StorageManager } from './storage';
import type { WorkerGitProvider } from './git-providers';
import { pullOptionsFor } from './registry-auth';
import { WORKER_ORCHESTRATOR_URL } from './worker-endpoint';
import { relocateTar } from './worker-export';
import { WORKER_TOKEN_ENV, mintWorkerToken, rememberWorkerToken } from './worker-token';

/** `ENVIRONMENT` env JSON — the worker's environment, baked at create/rebuild.
 * `setupScript` / `initScript` are only the fallback: the worker fetches the
 * live values from `GET /api/worker-self/settings` at every boot. */
export interface EnvironmentJsonPayload {
  id: string;
  name: string;
  networkMode: string;
  allowedDomains: string[];
  dockerEnabled: boolean;
  setupScript: string;
  initScript: string;
  envVars: string;
  exposeApis: ExposeApis;
  platformAccess: PlatformAccess;
  /** Providers the worker gets the owner's git credentials for (resolved —
   * never null). The entrypoint authenticates only these and scrubs credentials
   * an earlier boot left behind for the others. */
  enabledGitProviderIds: string[];
}

/** Result of `DockerService.execCapture`. `exitCode` is -1 when the host-side
 * timeout fired before the command exited. */
export interface ExecCaptureResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  timedOut: boolean;
}

/** `WORKER` env JSON — the worker's own config, baked at create/rebuild. As for
 * `ENVIRONMENT`, the scripts here are the fallback for the live values. */
export interface WorkerJsonPayload {
  id: string;
  displayName: string;
  repos: { provider: string; url: string; branch?: string }[];
  /** The host bind mounts the container was created with (informational for
   * the worker; the orchestrator reads it back to tell whether the stored
   * mounts still match the container — see `readWorkerBuildConfig`). */
  mounts: MountConfig[];
  setupScript: string;
  initScript: string;
  gitName: string;
  gitEmail: string;
  /** Every configured git provider — the entrypoint resolves repo paths against
   * `url` and sets up auth for each provider whose `tokenEnvVar` is set. */
  gitProviders: WorkerGitProvider[];
  /** The owner's shared agent logins that reach the worker as a symlink into a
   * mounted credential directory (`share: 'link'` in `agent-config.ts`); the
   * worker keeps each `path` a link to its `target` (`bin/credential-links`). */
  credentialLinks: { path: string; target: string }[];
}

/** Subset of the Docker container stats payload the resource monitor reads.
 * CPU% is derived from `total_usage`/`system_cpu_usage`/`online_cpus`; the
 * unused `percpu_usage` array is omitted. `cache` is read as a fallback for
 * `inactive_file` in the memory accounting. */
export interface RawContainerStats {
  cpu_stats: {
    cpu_usage: { total_usage: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats: {
    cpu_usage: { total_usage: number };
    system_cpu_usage?: number;
  };
  memory_stats: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number; cache?: number };
  };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: { op: string; value: number }[] };
}

const MANAGED_LABEL = 'agentor.managed';
const EXEC_EXIT_POLL_ATTEMPTS = 40;
const EXEC_EXIT_POLL_MS = 50;
/** The worker's UUID `id` — the only identifying label on a worker container.
 * Owner + config live in the WorkerStore record, not in labels. */
const ID_LABEL = 'agentor.id';

/** In-memory secrets dir in every worker (SSH private keys, boot state). A
 * tmpfs is never written to the container's layer, so `docker export` (worker
 * export bundles) and rebuilds never capture it. */
export const WORKER_RUNTIME_DIR = '/run/agentor';
const WORKER_RUNTIME_TMPFS_OPTIONS = 'rw,nosuid,nodev,mode=0755';

/** Agentor's scripts in the worker image (worker/agentor). */
const WORKER_AGENTOR_DIR = '/opt/agentor';
/** Where `deriveImportedImage` drops the fresh copy before swapping it in. */
const AGENTOR_INCOMING_PATH = 'opt/.agentor-incoming';
/** Runs in the imported filesystem (as root, no network): swap in the current
 * /opt/agentor, then link it into the system with the image's own hook script. */
const DERIVE_IMPORTED_IMAGE_SCRIPT = [
  'set -e',
  `rm -rf ${WORKER_AGENTOR_DIR}`,
  `mv /${AGENTOR_INCOMING_PATH} ${WORKER_AGENTOR_DIR}`,
  `exec ${WORKER_AGENTOR_DIR}/bin/install-hooks`,
].join('\n');
const DERIVE_TIMEOUT_MS = 120_000;
const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** Linux caps a single environment string at 128 KiB (MAX_ARG_STRLEN); a longer
 * `ENVIRONMENT=` / `WORKER=` value makes the container's exec fail. Stay below
 * it with headroom. */
const MAX_BAKED_ENV_VALUE_BYTES = 120 * 1024;

/** Serialize a JSON env payload. The baked scripts are only a fallback (the
 * worker fetches the live ones at boot), so if the payload would exceed the
 * kernel's per-string limit they are left out instead of failing the create. */
function bakeJsonEnv<T extends object>(name: string, payload: T, scriptKeys: (keyof T)[]): string {
  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > MAX_BAKED_ENV_VALUE_BYTES) {
    const slim = { ...payload } as Record<keyof T, unknown>;
    for (const key of scriptKeys) slim[key] = '';
    json = JSON.stringify(slim);
    useLogger().warn(`[docker] ${name} env payload exceeds ${MAX_BAKED_ENV_VALUE_BYTES} bytes — baked without its scripts (the worker fetches them live at boot)`);
  }
  return `${name}=${json}`;
}

const MEMORY_LIMIT_RE = /^(\d+(?:\.\d+)?)\s*(b|k|m|g|kb|mb|gb)$/i;

/** Whether `limit` is a memory size `createWorkerContainer` accepts (e.g.
 * `512m`, `4g`, `1.5gb`). Used to validate environments up front so a bad value
 * cannot break every later worker create. */
export function isValidMemoryLimit(limit: string): boolean {
  return MEMORY_LIMIT_RE.test(limit);
}

/** Host paths a worker may never bind-mount, together with everything below
 * and every directory above them (mounting `/var/run` exposes the socket just
 * like mounting the socket itself). The Docker / containerd sockets and state
 * (host root, other workers' volumes and layers) and the kernel interfaces. */
const PROTECTED_HOST_PATHS = [
  '/var/run/docker.sock', '/run/docker.sock', '/var/run/docker', '/run/docker',
  '/var/run/containerd', '/run/containerd', '/var/lib/docker', '/var/lib/containerd',
  '/proc', '/sys', '/dev',
];

/** Host-side sources of the orchestrator's own Docker socket mount (e.g.
 * `/run/user/1000/docker.sock` with rootless Docker), discovered once by
 * `DockerService.discoverSocketHostPaths` and protected like the defaults. */
const discoveredSocketHostPaths = new Set<string>();

/** The data-directory paths `validateMounts` must protect: the orchestrator's
 * in-container data dir plus its location on the host (`dataHostPath`, which
 * in volume mode is the volume's `_data` dir; in directory mode also
 * `dataRef`), and the discovered Docker socket sources. */
export function protectedMountPaths(
  dataDir: string,
  storage?: Pick<StorageManager, 'dataHostPath' | 'dataRef'> | null,
): string[] {
  const paths = [dataDir, ...discoveredSocketHostPaths];
  if (storage?.dataHostPath) paths.push(storage.dataHostPath);
  if (storage?.dataRef?.startsWith('/')) paths.push(storage.dataRef);
  return paths;
}

/** POSIX-normalized absolute path without a trailing slash (`/` stays `/`). */
export function normalizeMountPath(p: string): string {
  return posix.normalize(p).replace(/\/+$/, '') || '/';
}

/** Validate a list of host bind mounts before they are concatenated into Docker
 * `${source}:${target}[:ro]` bind strings. Returns an error message for the
 * first invalid mount, or `null` when all are acceptable. Rejects:
 * - relative paths, `..` segments and control characters (paths are compared
 *   after POSIX normalization, so `/var//run/./docker.sock` is the socket);
 * - a `:` in either side (would inject extra Docker mount options like `:Z`,
 *   `:rshared`, or an arbitrary mode segment);
 * - a source that is, contains or lies under a protected path: the Docker /
 *   containerd sockets and state, /proc, /sys, /dev, and every entry of
 *   `protectedPaths` (the orchestrator's data dir, in the container and on
 *   the host — see `protectedMountPaths`).
 * Host paths are not resolved, so a symlink on the host can still point
 * anywhere: that is why only admins may set mounts by default
 * (`ALLOW_USER_HOST_MOUNTS`). */
export function validateMounts(
  mounts: MountConfig[] | undefined,
  protectedPaths: string | string[],
): string | null {
  const isAncestorOrSelfOrChild = (a: string, b: string) =>
    a === b || a === '/' || b === '/' || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const guarded = [...PROTECTED_HOST_PATHS, ...(Array.isArray(protectedPaths) ? protectedPaths : [protectedPaths])]
    .filter((p) => typeof p === 'string' && p.startsWith('/'))
    .map(normalizeMountPath);
  for (const m of mounts || []) {
    const source = typeof m?.source === 'string' ? m.source : '';
    const target = typeof m?.target === 'string' ? m.target : '';
    if (source.includes(':') || target.includes(':')) {
      return 'mount source/target must not contain ":"';
    }
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(source + target)) return 'mount paths must not contain control characters';
    if (!source.startsWith('/')) return `mount source must be an absolute host path: "${source}"`;
    if (!target.startsWith('/')) return `mount target must be an absolute path inside the worker: "${target}"`;
    if (source.split('/').includes('..') || target.split('/').includes('..')) {
      return 'mount paths must not contain ".." segments';
    }
    if (normalizeMountPath(target) === '/') return 'mount target must not be /';
    const src = normalizeMountPath(source);
    for (const p of guarded) {
      if (!isAncestorOrSelfOrChild(src, p)) continue;
      if (/docker\.sock$|\/(docker|containerd)$/.test(p)) return `mounting ${src} is not allowed: it is or contains the Docker socket / container runtime state`;
      if (PROTECTED_HOST_PATHS.includes(p)) return `mounting ${src} is not allowed: it is or contains the protected host path ${p}`;
      return `mounting ${src} is not allowed: it is or contains the orchestrator data directory`;
    }
  }
  return null;
}

export class DockerService {
  private docker: Docker;
  private config: Config;

  constructor(config: Config) {
    this.docker = new Docker({ socketPath: '/var/run/docker.sock' });
    this.config = config;
    // Early, so the synchronous mount checks at the API boundary know the
    // socket's host path before the first worker is built.
    void this.discoverSocketHostPaths();
  }

  private socketDiscovery: Promise<void> | null = null;

  /** Find (once) where the orchestrator's Docker socket comes from on the
   * host, from its own container's mounts, so `validateMounts` protects that
   * path too. Outside a container (HOSTNAME unknown to Docker) only the
   * default socket paths apply. */
  discoverSocketHostPaths(): Promise<void> {
    this.socketDiscovery ??= (async () => {
      const self = process.env.HOSTNAME;
      if (!self) return;
      try {
        const info = await this.docker.getContainer(self).inspect();
        for (const m of info.Mounts || []) {
          if (m.Type === 'bind' && m.Source && /\/docker\.sock$/.test(m.Destination)) discoveredSocketHostPaths.add(m.Source);
        }
      } catch {
        // Not running in a container we can inspect.
      }
    })();
    return this.socketDiscovery;
  }

  async ensureNetwork(): Promise<void> {
    const networks = await this.docker.listNetworks({
      filters: { name: [this.config.dockerNetwork] },
    });
    if (networks.length === 0) {
      await this.docker.createNetwork({
        Name: this.config.dockerNetwork,
        Driver: 'bridge',
      });
      useLogger().info(`[docker] created network ${this.config.dockerNetwork}`);
    }
  }

  async createWorkerContainer(opts: {
    /** Owner user id — used for directory paths and env var injection. */
    userId: string;
    /** Worker UUID `id` (immutable internal identity) — used for the `agentor.id`
     * label and the workspace/agents dir leaf. The container's hostname is left
     * to Docker's default (the short container id). */
    id: string;
    /** Globally unique Docker container name (`<prefix>-<id>`). */
    containerName: string;
    cpuLimit?: number;
    memoryLimit?: string;
    mounts?: MountConfig[];
    dockerEnabled?: boolean;
    credentialBinds?: string[];
    environmentJson: EnvironmentJsonPayload;
    workerJson: WorkerJsonPayload;
    storageManager?: StorageManager;
    /** Per-user env vars (agent API keys, git provider tokens, custom). Already
     * resolved against the worker owner's account by the container manager. */
    userEnv: UserEnvVars;
    /** Image to run. Defaults to the standard worker image; set to a restored
     * worker's derived image (`deriveImportedImage`, which carries the worker
     * image's config) for imported workers. */
    image?: string;
    /** When false, the container is created but not started — the container
     * manager registers the worker first (so its boot's first worker-self call
     * resolves) and import populates the volumes. Defaults to true. */
    start?: boolean;
  }): Promise<Docker.Container> {
    const env: string[] = [];

    // The two structured JSON env vars the boot reads (see WORKER_SYSTEM_ENV_VARS).
    env.push(bakeJsonEnv('ENVIRONMENT', opts.environmentJson, ['setupScript', 'initScript']));
    env.push(bakeJsonEnv('WORKER', opts.workerJson, ['setupScript', 'initScript']));

    // Agent API keys, git provider tokens, and custom env vars — all
    // sourced from the worker owner's per-user account in a single pass
    // via `renderUserEnvVars`. CustomEnvVars entries can override well-known
    // slots using the same KEY.
    for (const line of renderUserEnvVars(opts.userEnv)) env.push(line);

    env.push(`ORCHESTRATOR_URL=${WORKER_ORCHESTRATOR_URL}`);
    env.push(`WORKER_CONTAINER_NAME=${opts.containerName}`);
    env.push(`WORKER_ID=${opts.id}`);
    // A fresh worker token for every container (see worker-token.ts). Pushed
    // last: Docker keeps the last of duplicate names, so nothing earlier in the
    // list (the name is reserved for account env vars anyway) can replace it.
    const workerToken = mintWorkerToken();
    env.push(`${WORKER_TOKEN_ENV}=${workerToken}`);

    const memBytes = opts.memoryLimit ? this.parseMemoryLimit(opts.memoryLimit) : 0;
    const nanoCpus = opts.cpuLimit ? Math.floor(opts.cpuLimit * 1e9) : 0;

    // Defense in depth — the API boundary already validates mounts, but
    // re-check here so import/rebuild paths can never build an unsafe bind
    // string (a `:` in either side could inject extra Docker mount options;
    // the Docker socket / data dir are off-limits).
    await this.discoverSocketHostPaths();
    const mountError = validateMounts(opts.mounts, protectedMountPaths(this.config.dataDir, opts.storageManager));
    if (mountError) {
      const err = new Error(mountError) as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }

    const binds = (opts.mounts || []).map(
      (m) => `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`
    );

    // Persistent workspace — named volume (volume mode) or host directory under
    // the user's data dir (directory mode).
    if (opts.storageManager) {
      await opts.storageManager.ensureWorkerDirs(opts.userId, opts.id);
      binds.push(opts.storageManager.getWorkerWorkspaceBind(opts.userId, opts.id, opts.containerName));
      binds.push(opts.storageManager.getWorkerAgentsBind(opts.userId, opts.id, opts.containerName));
      if (opts.dockerEnabled) {
        binds.push(opts.storageManager.getWorkerDockerBind(opts.containerName));
      }
    } else {
      binds.push(`${opts.containerName}-workspace:/workspace`);
      binds.push(`${opts.containerName}-agents:/home/agent/.agent-data`);
      if (opts.dockerEnabled) {
        binds.push(`${opts.containerName}-docker:/var/lib/docker`);
      }
    }

    if (opts.credentialBinds?.length) {
      binds.push(...opts.credentialBinds);
    }

    const image = opts.image || this.config.workerImagePrefix + this.config.workerImage;
    await this.ensureImage(image);

    // Add CAP_NET_ADMIN when network restrictions are needed (for iptables)
    // Docker-in-Docker requires --privileged (which implies all caps)
    const networkMode = opts.environmentJson.networkMode;
    const needsNetAdmin = networkMode && networkMode !== 'full';
    const capAdd = needsNetAdmin && !opts.dockerEnabled ? ['NET_ADMIN'] : [];

    const container = await this.docker.createContainer({
      Image: image,
      name: opts.containerName,
      // Hostname is left unset — Docker defaults it to the short container id
      // (e.g. `16b082a7681b`), so the in-container prompt looks like a normal
      // Docker container. The worker's identity lives in the `agentor.id` label.
      Env: env,
      Tty: true,
      OpenStdin: true,
      Labels: {
        [MANAGED_LABEL]: 'true',
        [ID_LABEL]: opts.id,
      },
      HostConfig: {
        NetworkMode: this.config.dockerNetwork,
        ...(nanoCpus > 0 ? { NanoCpus: nanoCpus } : {}),
        ...(memBytes > 0 ? { Memory: memBytes } : {}),
        ...(capAdd.length > 0 ? { CapAdd: capAdd } : {}),
        ...(opts.dockerEnabled ? { Privileged: true } : {}),
        Init: true,
        RestartPolicy: { Name: 'unless-stopped' },
        ShmSize: 512 * 1024 * 1024,
        Tmpfs: { [WORKER_RUNTIME_DIR]: WORKER_RUNTIME_TMPFS_OPTIONS },
        Binds: binds.length > 0 ? binds : undefined,
      },
    });

    rememberWorkerToken(opts.containerName, container.id, workerToken);
    if (opts.start !== false) await container.start();
    useLogger().info(`[docker] created container ${opts.containerName}${opts.image ? ` (image ${opts.image})` : ''}`);
    return container;
  }

  /** A container's id and `Config.Env` (by name or id), or null when it does
   * not exist. Used to read a worker's token back after an orchestrator
   * restart (worker-token.ts). */
  async inspectContainerEnv(nameOrId: string): Promise<{ id: string; env: string[] } | null> {
    try {
      const info = await this.docker.getContainer(nameOrId).inspect();
      return { id: info.Id, env: info.Config?.Env ?? [] };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return null;
      throw err;
    }
  }

  async listContainers(): Promise<Docker.ContainerInfo[]> {
    return this.docker.listContainers({
      all: true,
      filters: { label: [`${MANAGED_LABEL}=true`] },
    });
  }

  /** Attach a TTY exec to one window of session `main`. `window` is the window
   * index or its tmux id (`@N`). */
  async execAttachTmuxWindow(
    containerId: string,
    window: number | string,
  ): Promise<{ exec: Docker.Exec; stream: Duplex; tmuxSession: string }> {
    // The target is interpolated into a shell command: only a plain index or a
    // tmux window id may get through.
    const target = String(window);
    if (!/^(\d+|@\d+)$/.test(target)) throw new Error(`Invalid tmux window "${target}"`);
    const container = this.docker.getContainer(containerId);
    const tmuxSession = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    // Each WebSocket gets a linked session (shares windows with 'main' but has
    // its own current-window pointer). Cleaned up explicitly on disconnect;
    // `destroy-unattached` also removes it when the client dies without that
    // cleanup (an orchestrator restart or self-update) — it must be set after
    // the attach, an unattached session with the option set dies at once.
    // Destroying a grouped session never kills windows still linked to `main`.
    const attachExec = await container.exec({
      Cmd: [
        'sh', '-c',
        `tmux new-session -d -t main -s "${tmuxSession}" && { tmux select-window -t "${tmuxSession}:${target}" 2>/dev/null || true; } && exec tmux attach-session -t "${tmuxSession}" \\; set-option -t "${tmuxSession}" destroy-unattached on`,
      ],
      // Docker defaults a TTY exec to TERM=xterm, which tmux treats as an
      // 8-colour terminal; xterm.js (and Rex) render 256 colours and truecolor.
      Env: ['TERM=xterm-256color', 'COLORTERM=truecolor'],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    });

    const stream = (await attachExec.start({
      Detach: false,
      Tty: true,
      hijack: true,
      stdin: true,
    })) as Duplex;

    return { exec: attachExec, stream, tmuxSession };
  }

  /** Attach a TTY exec to exactly ONE window of session `main`, by tmux window
   * id (`@N`) — the attach behind every Rex gateway tab.
   *
   * Unlike the dashboard's grouped session (`execAttachTmuxWindow`, whose client
   * moves on to another window when its window is killed), the per-tab session
   * holds nothing but a link to the window: when the window is killed the
   * session is destroyed, the tmux client exits and the exec ends, so the Rex
   * tab can close. `prefix None` keeps `C-b c` & co. from creating windows that
   * exist only inside the tab's session (invisible to Agentor) — keystrokes go
   * to the program. `destroy-unattached` removes the session when the client
   * dies without our cleanup; it must be set after the attach (an unattached
   * session with it set dies at once). A missing window makes the script exit
   * 3 before attaching, so the stream ends right away.
   *
   * `mode` (the user's Rex terminal mode):
   *  - `native`: the client runs with TERM=xterm-rex (Rex's own terminfo
   *    entry) and the server-wide override `xterm-rex:smcup@:rmcup@:indn@`,
   *    so tmux draws on Rex's main screen and scrolls with real newlines —
   *    lines that scroll off land in Rex's scrollback — and the tab's session
   *    has `mouse off`, so Rex selects, copies and scrolls natively (a program
   *    that asks for the mouse still gets it). With `history`, the window's
   *    tmux history is printed first (and scrolled into the scrollback), so a
   *    new tab starts with the window's past. A burst of more than a screenful
   *    at once still reaches Rex's scrollback only partly (tmux redraws
   *    instead); tmux's own history stays complete. Images without the
   *    terminfo entry get it installed for the user from the Rex binary, else
   *    the tab falls back to `tmux`.
   *  - `tmux`: TERM=xterm-256color, tmux's mouse mode (the wheel scrolls tmux's
   *    copy mode, a drag selects in tmux) — the dashboard's settings. */
  async execAttachTmuxWindowPinned(
    containerId: string,
    windowId: string,
    opts: { mode?: 'native' | 'tmux'; history?: boolean; size?: { cols: number; rows: number } | null } = {},
  ): Promise<{ exec: Docker.Exec; stream: Duplex; tmuxSession: string }> {
    // Interpolated into a shell command: only a tmux window id may get through.
    if (!/^@\d+$/.test(windowId)) throw new Error(`Invalid tmux window id "${windowId}"`);
    const container = this.docker.getContainer(containerId);
    const tmuxSession = `rex-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const mode = opts.mode === 'tmux' ? 'tmux' : 'native';
    const script = [
      `S='${tmuxSession}'`,
      `MODE='${mode}'`,
      `HIST='${opts.history ? 1 : 0}'`,
      'if [ "$MODE" = native ] && ! infocmp xterm-rex >/dev/null 2>&1; then',
      '  { command -v rex >/dev/null 2>&1 && rex terminfo setup --entry-only >/dev/null 2>&1 && infocmp xterm-rex >/dev/null 2>&1; } || MODE=tmux',
      'fi',
      'if [ "$MODE" = native ]; then',
      '  TERM=xterm-rex; export TERM',
      "  tmux show-options -sv terminal-overrides 2>/dev/null | grep -q 'xterm-rex:smcup@' ||",
      "    tmux set-option -as terminal-overrides ',xterm-rex:smcup@:rmcup@:indn@'",
      'fi',
      // A placeholder window keeps the new session alive until the real window is linked.
      `PH=$(tmux new-session -d -P -F '#{window_id}' -s "$S" 'sleep 86400') || exit 1`,
      `tmux set-option -t "$S" status off \\; set-option -t "$S" prefix None \\; set-option -t "$S" prefix2 None`,
      '[ "$MODE" != native ] || tmux set-option -t "$S" mouse off',
      `if ! tmux link-window -s 'main:${windowId}' -t "$S:9" 2>/dev/null; then tmux kill-session -t "$S"; exit 3; fi`,
      'tmux kill-window -t "$PH"',
      'if [ "$MODE" = native ] && [ "$HIST" = 1 ]; then',
      `  H=$(tmux capture-pane -p -e -J -S -5000 -E -1 -t 'main:${windowId}' 2>/dev/null)`,
      '  if [ -n "$H" ]; then',
      "    printf '%s\\n' \"$H\"",
      // Scroll the history off the screen into the scrollback: tmux then draws on a blank screen.
      "    R=$(stty size 2>/dev/null | cut -d' ' -f1); [ -n \"$R\" ] || R=24",
      '    i=0; while [ "$i" -lt "$R" ]; do printf \'\\n\'; i=$((i + 1)); done',
      '  fi',
      'fi',
      'exec tmux attach-session -t "$S" \\; set-option -t "$S" destroy-unattached on',
    ].join('\n');
    const attachExec = await container.exec({
      // sh, not bash: bash would load the worker env (BASH_ENV), whose snapshot
      // resets TERM to the container's own.
      Cmd: ['sh', '-c', script],
      // See execAttachTmuxWindow: 256 colours + truecolor instead of Docker's
      // TERM=xterm (the native mode switches to xterm-rex in the script).
      Env: ['TERM=xterm-256color', 'COLORTERM=truecolor'],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      // The tab's size from the start, so the history and tmux's first frame fit it.
      ...(opts.size ? { ConsoleSize: [opts.size.rows, opts.size.cols] } : {}),
    } as Docker.ExecCreateOptions);
    const stream = (await attachExec.start({
      Detach: false,
      Tty: true,
      hijack: true,
      stdin: true,
      ...(opts.size ? { ConsoleSize: [opts.size.rows, opts.size.cols] } : {}),
    } as Docker.ExecStartOptions)) as Duplex;
    return { exec: attachExec, stream, tmuxSession };
  }

  async killTmuxSession(containerId: string, sessionName: string): Promise<void> {
    try {
      await this.execTmux(containerId, ['kill-session', '-t', sessionName]);
    } catch {}
  }

  async execTmux(containerId: string, args: string[]): Promise<void> {
    const container = this.docker.getContainer(containerId);
    const exec = await container.exec({
      Cmd: ['tmux', ...args],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ Detach: false, Tty: false });
    // Drain the stream so the command has completed before we resolve. tmux
    // rename/kill of a non-existent window is intentionally idempotent (a silent
    // no-op returning 200), so we deliberately do NOT fail on a non-zero exit
    // here; createTmuxWindow verifies success by re-listing windows instead.
    await this.streamToString(stream);
  }

  /** Run a command in a container (non-TTY) and capture stdout / stderr
   * separately as buffers, each capped at `maxOutputBytes` (the rest is
   * drained and dropped; `truncated` reports it). `timeoutMs` is a host-side
   * safety net — callers bound runtime inside the container (e.g. coreutils
   * `timeout`), this only guarantees the request never hangs. */
  async execCapture(
    containerId: string,
    cmd: string[],
    opts: {
      user?: string;
      workingDir?: string;
      env?: string[];
      maxOutputBytes?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<ExecCaptureResult> {
    const maxOutputBytes = opts.maxOutputBytes ?? 1024 * 1024;
    const container = this.docker.getContainer(containerId);
    const exec = await container.exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: opts.user,
      WorkingDir: opts.workingDir,
      Env: opts.env,
    });
    const stream = (await exec.start({ Detach: false, Tty: false })) as Duplex;

    let truncated = false;
    const collector = () => {
      const chunks: Buffer[] = [];
      let size = 0;
      const writable = new Writable({
        write(chunk: Buffer, _enc, done) {
          if (size < maxOutputBytes) {
            const keep = chunk.subarray(0, maxOutputBytes - size);
            chunks.push(keep);
            size += keep.length;
            if (keep.length < chunk.length) truncated = true;
          } else {
            truncated = true;
          }
          done();
        },
      });
      return { writable, read: () => Buffer.concat(chunks) };
    };
    const stdout = collector();
    const stderr = collector();
    this.docker.modem.demuxStream(stream, stdout.writable, stderr.writable);

    let timedOut = false;
    await new Promise<void>((resolve, reject) => {
      const timer = opts.timeoutMs
        ? setTimeout(() => {
          timedOut = true;
          stream.destroy();
          resolve();
        }, opts.timeoutMs)
        : undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      stream.on('end', finish);
      stream.on('close', finish);
      stream.on('error', (err) => {
        if (timer) clearTimeout(timer);
        if (timedOut) resolve();
        else reject(err);
      });
    });

    // The output stream can end a moment before Docker records the exit code.
    let info = await exec.inspect();
    for (let attempt = 0; !timedOut && info.Running && attempt < EXEC_EXIT_POLL_ATTEMPTS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, EXEC_EXIT_POLL_MS));
      info = await exec.inspect();
    }
    return {
      exitCode: timedOut || info.ExitCode == null ? -1 : info.ExitCode,
      stdout: stdout.read(),
      stderr: stderr.read(),
      truncated,
      timedOut,
    };
  }

  /** Windows of session `main`. An empty list while tmux is not up yet (early
   * boot) — callers poll. */
  async execListTmuxWindows(containerId: string): Promise<TmuxWindow[]> {
    // Tab-separated with the name last: a name may contain `:` (automatic
    // rename uses the running command), and everything after the third tab
    // belongs to it. Non-TTY exec so the output is not rewritten by a pty.
    const res = await this.execCapture(
      containerId,
      ['tmux', 'list-windows', '-t', 'main:', '-F', '#{window_index}\t#{window_id}\t#{window_active}\t#{window_name}'],
      { timeoutMs: 15_000 },
    );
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

  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    const exec = this.docker.getExec(execId);
    await exec.resize({ h: rows, w: cols });
  }

  /** Read the tail of a container's logs as a single string. Assumes a TTY
   * container (raw stream) — worker containers always run with `Tty: true`, so
   * the output has no 8-byte multiplex framing. The centralized `LogCollector`
   * handles non-TTY demuxing separately. */
  async getLogs(
    containerId: string,
    tail: number = 200
  ): Promise<string> {
    const container = this.docker.getContainer(containerId);
    const logs = await container.logs({
      stdout: true,
      stderr: true,
      tail,
      follow: false,
    });
    return logs.toString();
  }

  /** Stop a container. Stopping one that is already stopped is a success:
   * the caller's in-memory status is only refreshed by list polls, so it may
   * still say `running` after the container exited or was stopped outside
   * Agentor (Docker answers 304 "container already stopped"). */
  async stopContainer(containerId: string): Promise<void> {
    const container = this.docker.getContainer(containerId);
    try {
      await container.stop();
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 304) throw err;
    }
    useLogger().debug(`[docker] stopped container ${containerId.slice(0, 12)}`);
  }

  /** What a worker container was built with, read from its baked `ENVIRONMENT`
   * / `WORKER` env JSON: the environment id and the rebuild-tier settings.
   * `mounts` is undefined for containers created before the `WORKER` payload
   * carried them. Null when the container is gone or carries no readable
   * payload (not an Agentor worker); other Docker errors are thrown. */
  async readWorkerBuildConfig(containerId: string): Promise<{
    environmentId: string;
    repos: { provider: string; url: string; branch?: string }[];
    mounts?: MountConfig[];
  } | null> {
    const inspected = await this.inspectContainerEnv(containerId);
    if (!inspected) return null;
    const env = inspected.env;
    const json = (name: string): Record<string, unknown> | null => {
      const line = env.find((e) => e.startsWith(`${name}=`));
      if (!line) return null;
      try {
        const parsed = JSON.parse(line.slice(name.length + 1));
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
      } catch {
        return null;
      }
    };
    const environment = json('ENVIRONMENT');
    const worker = json('WORKER');
    if (!environment || typeof environment.id !== 'string' || !worker) return null;
    return {
      environmentId: environment.id,
      repos: Array.isArray(worker.repos) ? worker.repos as { provider: string; url: string; branch?: string }[] : [],
      ...(Array.isArray(worker.mounts) ? { mounts: worker.mounts as MountConfig[] } : {}),
    };
  }

  async removeContainer(containerId: string): Promise<void> {
    const container = this.docker.getContainer(containerId);
    await container.remove({ force: true });
    useLogger().debug(`[docker] removed container ${containerId.slice(0, 12)}`);
  }

  async removeVolume(name: string): Promise<void> {
    try {
      const volume = this.docker.getVolume(name);
      await volume.remove();
      useLogger().debug(`[docker] removed volume ${name}`);
    } catch {
      // Volume may not exist — ignore
    }
  }

  async restartContainer(containerId: string): Promise<void> {
    const container = this.docker.getContainer(containerId);
    await container.restart();
  }

  // --- Generic app instance management (runs in worker container) ---

  async execAppManage(containerId: string, appTypeId: string, args: string[]): Promise<string> {
    const appType = getAppType(appTypeId);
    if (!appType) throw new Error(`Unknown app type: ${appTypeId}`);

    const container = this.docker.getContainer(containerId);
    const exec = await container.exec({
      Cmd: [`/opt/agentor/apps/${appType.manageScript}`, ...args],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ Detach: false, Tty: true });
    return this.streamToString(stream);
  }

  async listAppInstances(containerId: string, appTypeId: string): Promise<AppInstanceInfo[]> {
    const output = await this.execAppManage(containerId, appTypeId, ['list']);
    const trimmed = output.trim();
    if (!trimmed) return [];

    const entries: AppInstanceInfo[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      // Tolerate occasional non-JSON stdout lines (e.g. a stray shell warning)
      // so a single bad line doesn't wipe the whole list.
      if (clean[0] !== '{') continue;
      try {
        const parsed = JSON.parse(clean) as Partial<AppInstanceInfo>;
        if (!parsed.id) continue;
        entries.push({
          id: String(parsed.id),
          appType: appTypeId,
          port: typeof parsed.port === 'number' ? parsed.port : parseInt(String(parsed.port ?? 0), 10) || 0,
          status: (parsed.status as AppInstanceInfo['status']) ?? 'stopped',
          ...(parsed.machineName ? { machineName: String(parsed.machineName) } : {}),
          ...(parsed.authUrl ? { authUrl: String(parsed.authUrl) } : {}),
          ...(parsed.authCode ? { authCode: String(parsed.authCode) } : {}),
        });
      } catch {
        // Malformed JSON line — skip.
      }
    }
    return entries;
  }

  async startAppInstance(
    containerId: string,
    appTypeId: string,
    id: string,
    port: number,
    extraArgs: string[] = [],
  ): Promise<void> {
    const output = await this.execAppManage(containerId, appTypeId, ['start', id, String(port), ...extraArgs]);
    this.assertManageOk(output, `start ${appTypeId}/${id}`);
  }

  async stopAppInstance(containerId: string, appTypeId: string, id: string): Promise<void> {
    const output = await this.execAppManage(containerId, appTypeId, ['stop', id]);
    this.assertManageOk(output, `stop ${appTypeId}/${id}`);
  }

  /** Scan NDJSON output from manage.sh and throw if any line signals an error. */
  private assertManageOk(output: string, context: string): void {
    const trimmed = output.trim();
    if (!trimmed) return;
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean[0] !== '{') continue;
      try {
        const parsed = JSON.parse(clean) as { status?: string; message?: string };
        if (parsed.status === 'error') {
          throw new Error(parsed.message || `app manage failed: ${context}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('app manage failed')) throw err;
        // Non-JSON line or parse error — ignore (likely stderr noise).
      }
    }
  }

  // --- Workspace archive methods ---

  async putWorkspaceArchive(containerId: string, tarBuffer: Buffer): Promise<void> {
    const container = this.docker.getContainer(containerId);
    await container.putArchive(tarBuffer, { path: '/workspace' });
  }

  // --- Generic archive + export/import (worker export/import) ---

  /** Stream a tar of an arbitrary path inside a container. Entries are prefixed
   * with the basename of `path` (e.g. `/workspace` → `workspace/...`). */
  async getArchive(containerId: string, path: string): Promise<NodeJS.ReadableStream> {
    return this.docker.getContainer(containerId).getArchive({ path });
  }

  /** Extract a tar (buffer or stream; gzip auto-detected) into `path` inside a
   * container. `path` is the directory the tar entries are written under. */
  async putArchive(containerId: string, src: Buffer | NodeJS.ReadableStream, path: string): Promise<void> {
    await this.docker.getContainer(containerId).putArchive(src, { path });
  }

  /** Stream the full container filesystem as a tar (`docker export`). Excludes
   * mounted volumes — those are exported separately via `getArchive`. */
  async exportContainer(containerId: string): Promise<NodeJS.ReadableStream> {
    return this.docker.getContainer(containerId).export();
  }

  /** Create a local image from a filesystem tar (`docker import`; gzip auto-
   * detected). Returns once the import progress stream completes. Rejects if any
   * progress event carries an error (Docker can report `errorDetail` inside an
   * otherwise-successful stream — followProgress alone would not surface it). */
  async importImage(src: Buffer | NodeJS.ReadableStream, repo: string, tag: string): Promise<string> {
    // dockerode's importImage overloads don't cleanly accept a stream union, so
    // the source is cast — the runtime accepts both a Buffer and a readable.
    const stream = (await this.docker.importImage(src as never, { repo, tag })) as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(
        stream,
        (err: Error | null) => (err ? reject(err) : resolve()),
        (event: { error?: string; errorDetail?: { message?: string } }) => {
          const message = event?.errorDetail?.message || event?.error;
          if (message) reject(new Error(message));
        },
      );
    });
    return `${repo}:${tag}`;
  }

  /** An image's id and labels, or null when it does not exist. Any other
   * Docker error is thrown: callers decide on "the image is gone" (e.g. drop a
   * restored worker's captured filesystem), which a daemon hiccup must not fake. */
  async inspectImage(image: string): Promise<{ id: string; labels: Record<string, string> } | null> {
    try {
      const info = await this.docker.getImage(image).inspect();
      return { id: info.Id, labels: info.Config?.Labels ?? {} };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return null;
      throw err;
    }
  }

  /** Give an existing image the additional tag `repo:tag`. */
  async tagImage(image: string, repo: string, tag: string): Promise<void> {
    await this.docker.getImage(image).tag({ repo, tag });
  }

  /**
   * Builds (or rebuilds) the image a restored worker runs, as `target`, from
   * `base` — the `docker import` of the source worker's exported filesystem. That
   * rootfs has no image config, and no or an outdated /opt/agentor when it was
   * exported from an older worker image (exports leave /opt/agentor out
   * altogether). The derived image gets:
   *   - the CURRENT /opt/agentor of `workerImage`, replacing any old copy;
   *   - the runtime hooks of `bin/install-hooks` (the same script the worker
   *     Dockerfile runs), executed in the imported filesystem;
   *   - `workerImage`'s config: entrypoint, env (BASH_ENV, PATH, …), user,
   *     workdir, healthcheck, exposed ports — plus `labels`.
   * Uses plain container operations (create, archive copy, run, commit) — no
   * image builder. The helper containers run without network and are always
   * removed. Returns the new image id.
   */
  async deriveImportedImage(opts: {
    base: string;
    target: string;
    workerImage: string;
    labels: Record<string, string>;
  }): Promise<string> {
    const workerConfig = (await this.docker.getImage(opts.workerImage).inspect()).Config;
    const colon = opts.target.lastIndexOf(':');
    const [repo, tag] = colon > opts.target.lastIndexOf('/') ? [opts.target.slice(0, colon), opts.target.slice(colon + 1)] : [opts.target, 'latest'];

    let source: Docker.Container | undefined;
    let helper: Docker.Container | undefined;
    try {
      // Only read from, never started.
      source = await this.docker.createContainer({
        Image: opts.workerImage,
        Entrypoint: ['/bin/true'],
        Cmd: [],
        NetworkDisabled: true,
        HostConfig: { NetworkMode: 'none' },
      });
      helper = await this.docker.createContainer({
        Image: opts.base,
        User: 'root',
        WorkingDir: '/',
        Tty: true, // plain (not multiplexed) logs for the error message
        Entrypoint: ['/bin/sh', '-c', DERIVE_IMPORTED_IMAGE_SCRIPT],
        Cmd: [],
        // A `docker import`ed image has no env at all.
        Env: [`PATH=${DEFAULT_PATH}`],
        NetworkDisabled: true,
        HostConfig: { NetworkMode: 'none' },
      });
      // putArchive only extracts into an existing directory, so the scripts are
      // moved under /opt/.agentor-incoming in the stream (parents are created).
      const scripts = await source.getArchive({ path: WORKER_AGENTOR_DIR });
      await helper.putArchive(relocateTar(scripts, 'agentor', AGENTOR_INCOMING_PATH), { path: '/' });
      await helper.start();
      const { StatusCode } = (await helper.wait({ abortSignal: AbortSignal.timeout(DERIVE_TIMEOUT_MS) })) as { StatusCode: number };
      if (StatusCode !== 0) {
        const output = (await helper.logs({ stdout: true, stderr: true, tail: 20 })).toString().trim();
        throw new Error(`setting up /opt/agentor in the imported filesystem failed (exit ${StatusCode})${output ? `: ${output}` : ''}`);
      }
      // The commit config replaces the helper's entrypoint / user / env; fields
      // left unset would be inherited from the helper container.
      const committed = (await helper.commit({
        _query: { container: helper.id, repo, tag, pause: false },
        _body: {
          Entrypoint: workerConfig?.Entrypoint ?? null,
          Cmd: workerConfig?.Cmd ?? null,
          Env: workerConfig?.Env ?? [],
          User: workerConfig?.User || 'root',
          WorkingDir: workerConfig?.WorkingDir || '/',
          Healthcheck: workerConfig?.Healthcheck ?? null,
          ExposedPorts: workerConfig?.ExposedPorts ?? {},
          Labels: { ...(workerConfig?.Labels ?? {}), ...opts.labels },
        },
      })) as { Id: string };
      useLogger().info(`[docker] derived image ${opts.target} from ${opts.base} with ${opts.workerImage}'s /opt/agentor`);
      return committed.Id;
    } finally {
      await helper?.remove({ force: true }).catch(() => {});
      await source?.remove({ force: true }).catch(() => {});
    }
  }

  async imageExists(image: string): Promise<boolean> {
    try {
      await this.docker.getImage(image).inspect();
      return true;
    } catch {
      return false;
    }
  }

  async removeImage(image: string): Promise<void> {
    try {
      await this.docker.getImage(image).remove({ force: true });
      useLogger().debug(`[docker] removed image ${image}`);
    } catch {
      // Image may not exist or still be in use — ignore.
    }
  }

  // --- Resource metrics ---

  /** One-shot container stats snapshot (cpu/memory/network/blkio). The Docker
   * engine includes `precpu_stats` so an instantaneous CPU% can be derived from
   * a single call; network/disk rates still need two samples. */
  async getContainerStats(containerId: string): Promise<RawContainerStats> {
    const container = this.docker.getContainer(containerId);
    // dockerode types `stats` as a stream; with `{ stream: false }` it resolves
    // with the parsed JSON object instead.
    return (await container.stats({ stream: false })) as unknown as RawContainerStats;
  }

  /** Total disk (bytes) a worker consumes: the container's writable layer (files
   * written anywhere in the container fs outside volumes — apt installs, /tmp,
   * the home dir outside .agent-data, etc.) plus its `/workspace` and agent-data
   * volumes. The writable layer comes from Docker's computed `SizeRw` (excludes
   * the read-only base image); the volumes are `du`'d inside the container so it
   * works regardless of storage mode. Excludes the Docker-in-Docker volume
   * (the inner image store — a separate concern). Any failure yields 0. */
  async getWorkerDiskUsageBytes(containerId: string): Promise<number> {
    const container = this.docker.getContainer(containerId);

    // Writable layer (the worker's changes to its own filesystem, outside the
    // base image and outside the mounted volumes).
    let writableLayer = 0;
    try {
      // @types/dockerode omits the `size` inspect option (the Docker API supports
      // `?size=true`). Cast the ARGUMENT (not the method — storing the method in a
      // variable would detach its `this` binding and make the call throw) so
      // `container.inspect(...)` still runs as a method and returns SizeRw.
      const info = (await container.inspect({ size: true } as unknown as Docker.ContainerInspectOptions)) as unknown as { SizeRw?: number };
      if (typeof info.SizeRw === 'number' && info.SizeRw > 0) writableLayer = info.SizeRw;
    } catch {
      // size may be unavailable on some drivers — fall back to volumes-only.
    }

    // Worker data volumes (mode-agnostic — du runs at the mount points).
    let volumes = 0;
    try {
      const dirExec = await container.exec({
        // No shell: `timeout` runs `du` directly; the `-c` total line is parsed in JS.
        Cmd: ['timeout', '20', 'du', '-skc', '/workspace', '/home/agent/.agent-data'],
        AttachStdout: true,
        AttachStderr: true,
      });
      const stream = await dirExec.start({ Detach: false, Tty: true });
      const out = await this.streamToString(stream);
      const lines = out.trim().split(/\r?\n/).filter(Boolean);
      const totalLine = [...lines].reverse().find((l) => /\btotal\b/.test(l)) ?? lines[lines.length - 1] ?? '';
      const kb = parseInt(totalLine.trim().split(/\s+/)[0] || '0', 10);
      if (Number.isFinite(kb) && kb > 0) volumes = kb * 1024;
    } catch {
      // keep volumes at 0
    }

    return writableLayer + volumes;
  }

  // --- Helpers ---

  async ensureImage(image: string): Promise<void> {
    try {
      await this.docker.getImage(image).inspect();
    } catch {
      useLogger().info(`[docker] pulling image ${image}...`);
      const stream = await this.docker.pull(image, pullOptionsFor(image));
      await new Promise<void>((resolve, reject) => {
        this.docker.modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve()));
      });
      useLogger().info(`[docker] pulled image ${image}`);
    }
  }

  private parseMemoryLimit(limit: string): number {
    const match = limit.match(MEMORY_LIMIT_RE);
    if (!match) throw new Error(`Invalid memory limit: ${limit}`);
    const value = parseFloat(match[1]!);
    const unit = match[2]!.toLowerCase();
    const multipliers: Record<string, number> = {
      b: 1,
      k: 1024,
      kb: 1024,
      m: 1024 ** 2,
      mb: 1024 ** 2,
      g: 1024 ** 3,
      gb: 1024 ** 3,
    };
    return Math.floor(value * (multipliers[unit] || 1));
  }

  private streamToString(stream: NodeJS.ReadableStream): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks).toString()));
      stream.on('error', reject);
    });
  }
}
