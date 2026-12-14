# Worker System

## Worker Image

One image, `agentor-worker` (`worker/Dockerfile`, Ubuntu 24.04), carries every agent CLI and everything a worker runs. Layer order matters for build caching:

1. system packages and tools (rarely change)
2. one layer per agent CLI — `worker/agentor/agents/<id>/install.sh`, bind-mounted with `RUN --mount=type=bind` (needs BuildKit), so a broken upstream installer is isolated to its own layer
3. the Rex binary (`/usr/local/bin/rex`; the [Rex gateway](rex.md) runs it) and its terminfo entry `xterm-rex` (`/usr/share/terminfo`, used by Rex tabs in the native terminal mode)
4. **one late `COPY worker/agentor/ → /opt/agentor/`** (Agentor's own scripts), then `bin/install-hooks` (as root) and `bin/install-agents --missing` / `--clean-home` — editing a script never re-downloads the CLIs

Contents:
- Node.js 26 (NodeSource `setup_26.x`), npm, Python 3 (pip, venv), build-essential, git, tmux, curl, wget, ripgrep, fd-find, jq, sudo, locales; neovim / vim / nano, htop, btop, tree, less, rsync, strace, dnsutils, net-tools, iproute2 (`ss`, used by the boot scripts), psmisc, iputils-ping, file, man-db, openssh-client
- display stack: Xvfb (`DISPLAY=:99`, 1920x1080), fluxbox, x11vnc (localhost only), noVNC / websockify (`127.0.0.1:6081`, published on 6080 through the service gate); maim + xdotool for the desktop screenshot / input API
- code-server (VS Code in the browser, `127.0.0.1:8444`, published on 8443 through the service gate) and the VS Code CLI (tunnel mode)
- `service-gate` (`/opt/agentor/bin/service-gate`, dependency-free Node): token gate in front of code-server and noVNC (@docs/authentication.md → Service Gate)
- Chromium (from Debian bookworm — Ubuntu only ships a snap) and Playwright with its Chromium + Firefox in `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` (owned by `agent`, so other versions install at runtime)
- `gh` (GitHub CLI), `glab` (GitLab CLI) and `op` (1Password CLI, from 1Password's apt repository), Docker Engine (opt-in DinD), microsocks, openssh-server (SSH app; no host keys baked in), dnsmasq + ipset + iptables (firewall)
- user `agent` (uid 1000, passwordless sudo via `/etc/sudoers.d/agent`, in group `docker`)
- `ENV BASH_ENV=/opt/agentor/lib/env-loader.sh`, `HEALTHCHECK tmux has-session -t main`, `ENTRYPOINT /opt/agentor/bin/boot`

Nothing is pinned: base images, apt packages, the CLIs and Rex resolve at build time; the daily refresh build keeps `latest` current (see @docs/production.md).

### Layout

```
/opt/agentor/                      (worker/agentor/ in the repo — part of the image, never edited at runtime)
  bin/boot                         entrypoint: runs boot.d/ phases
  bin/agentor                      the worker CLI (symlinked into /usr/local/bin by install-hooks)
  bin/run-script                   runs a script from memory (memfd) — setup and init scripts
  bin/init-window                  the process of an init window (reads the live settings)
  bin/install-agents               installs agents/<id>/install.sh at build time
  bin/install-hooks                ties the system to /opt/agentor (CLI symlink, env loaders)
  bin/agentor-attach               Rex gateway tab → tmux window (see docs/rex.md)
  bin/credential-links             keeps the shared Codex login a symlink (see Credentials)
  lib/*.sh                         shared helpers: common (logging, events, env_export, port waits),
                                   env-loader, settings, setup, init, git, ssh-keys
  boot.d/NN-*.sh                   boot phases (self-describing, see below)
  agents/lib.sh                    helpers + the contract for agent setup scripts
  agents/<id>/{agent.json,install.sh,setup.sh}
  apps/lib.sh, apps/<id>/manage.sh app scripts (docs/apps.md)
  rex-gateway/                     gateway-mode scripts (docs/rex.md)
  tmux.conf, loading-screen.sh
/run/agentor/                      tmpfs (memory only, cleared on every start, never in a `docker export`)
  env.sh (0600)                    environment for every shell
  settings.json                    the live worker settings (or the baked fallback)
  boot.events, boot-status.json    loading-screen protocol / machine-readable boot state
  platform-guide.md                the guide fetched this boot
  ssh/<name>, ssh/<name>.pub       attached SSH private keys (0600)
/var/log/agentor/                  boot.log, boot.prev.log, setup-environment.log, setup-worker.log,
                                   <daemon>.log (size-capped, one previous generation)
~/.agent-data/.agentor/            Agentor state that must survive rebuilds: one-time migration and
                                   seeded-defaults markers, the SSH app's host keys
```

## Container

The orchestrator creates every worker (`DockerService.createWorkerContainer`) with `Tty`, `Init: true` (docker-init as PID 1 — fast `docker stop`), `unless-stopped`, 512 MiB `/dev/shm`, a tmpfs at `/run/agentor` (`rw,nosuid,nodev,mode=0755`), `CAP_NET_ADMIN` for every network mode but `full` (or `--privileged` with Docker-in-Docker), the environment's CPU / memory limits, and the volumes and binds described in @docs/architecture.md (workspace, agent data, optional DinD volume, the owner's shared agent logins, `~/.ssh/authorized_keys`, host bind mounts).

Container environment:

| Variable | Content |
|---|---|
| `ENVIRONMENT` | JSON baked at create/rebuild: `id, name, networkMode, allowedDomains, dockerEnabled, setupScript, initScript, envVars, exposeApis, platformAccess, enabledGitProviderIds` (resolved, never null) |
| `WORKER` | JSON: `id, displayName, repos, mounts, setupScript, initScript, gitName, gitEmail, gitProviders, credentialLinks` |
| `WORKER_ID` | the worker UUID |
| `AGENTOR_WORKER_TOKEN` | the container's worker token — new at every container creation; the `agentor` CLI and the boot send it to the worker-self API, the service gate requires it (@docs/authentication.md → Worker Token). Never printed, logged or exported |
| `ORCHESTRATOR_URL` | `http://agentor-orchestrator:3000` (`worker-endpoint.ts`; the worker-self Host allowlist uses the same constant) |
| `WORKER_CONTAINER_NAME` | `agentor-worker-<id>` |
| the owner's account env vars | rendered verbatim by `renderUserEnvVars` (agent API keys, git provider tokens, custom keys) — minus git tokens the environment withholds (@docs/environments.md → Git Provider Access) |

The baked scripts are only the fallback — the boot fetches the live ones. Linux caps one environment string at 128 KiB, so an `ENVIRONMENT` / `WORKER` payload above 120 KiB is baked without its scripts (logged). `GET /api/worker-env-vars` lists the system variables (incl. `AGENTOR_WORKER_TOKEN`, `AGENTOR_PLATFORM_ACCESS` and `EXPOSE_*`, exported by the boot); they are reserved names in account env vars and environment env vars, together with the names the boot runner depends on (`PHASE_*`, `BASH_ENV`, `ENV`, `IFS`, `TMUX*`, internal `AGENTOR_*` — `ENV_RESERVED_RE` in `lib/common.sh`, mirrored by `WORKER_BOOT_RESERVED_ENV_RE` in the orchestrator, which refuses them with 400; the boot skips any that slip through with a warning, and the env snapshot leaves out `IFS` / `ENV`).

## Credentials

OAuth / subscription tokens are per user, under `<DATA_DIR>/users/<userId>/credentials/`, shared with every worker the user owns at the exact path each CLI reads and writes — `~/.agent-data/.claude/.credentials.json`, `~/.agent-data/.codex/auth.json`, `~/.agent-data/.gemini/antigravity-cli/antigravity-oauth-token` (Antigravity uses that file instead of the OS keyring because workers have no D-Bus session bus). Since the agents' home paths are symlinks into `~/.agent-data`, a login in one worker is visible in all of the user's workers at once. How a file is shared depends on how the CLI writes it (`share` in `AGENTS`, `agent-config.ts`):

- **`bind`** (Claude `claude.json`, Antigravity `antigravity.json`): the file itself is bind-mounted at the CLI's path. The CLI rewrites it in place. In directory mode the orchestrator pre-creates the mountpoint files so Docker Desktop's virtiofs accepts the nested bind.
- **`link`** (Codex `codex/auth.json`): Codex saves a login by renaming a temp file over `auth.json` and deletes it on logout — a bind-mounted file refuses both (`Resource busy (os error 16)`). The directory `credentials/codex/` (owned by the agent user, holding nothing else) is mounted at `/home/agent/.agent-credentials/codex`, and the WORKER JSON lists the link (`credentialLinks: [{ path, target }]`). `bin/credential-links sync` (phase `agent-data`) makes `~/.agent-data/.codex/auth.json` a symlink to it; Codex follows the link when it saves, so logins and token refreshes are shared at once. The `credential-links watch` daemon (every 2 s) repairs what Codex does to the link: a removed link is a logout, so it deletes the shared login (every worker is logged out, as with the dashboard's Reset, which deletes it too — Codex reads even `{}` as a ChatGPT login, so logged out means no file) and links again; a regular file (a login saved while the link was gone) moves into the shared file unless that one is newer. A link the user pointed elsewhere is left alone. Workers can write anything into that directory, so the orchestrator never follows a symlink there (reads refuse non-regular files, writes replace the entry) and never uses a file in it as a bind source. The earlier `credentials/codex.json` is copied over once; workers built before the switch keep binding it until they are rebuilt.

Copying tokens from a local machine is not supported (refresh-token rotation would desync both copies) — always log in inside a worker. API keys, git provider tokens and custom variables come from the user's account env vars (`<DATA_DIR>/users/<userId>/env-vars.json`); the inbound SSH public key (`users/<userId>/ssh/authorized_keys`) and the SSH private keys (`users/<userId>/ssh-keys.json`) are separate (see **SSH Keys**).

## Boot

`bin/boot` runs every `boot.d/*.sh` in order. Each phase file defines metadata and a `phase_run` function:

```bash
PHASE_ID=docker              # stable id (loading screen, boot-status.json)
PHASE_LABEL="Docker daemon"  # label shown while it runs
PHASE_TIMEOUT=60             # seconds; killed after that (may use exported variables)
PHASE_CRITICAL=no            # yes → a failure aborts the boot (the container exits and restarts)
PHASE_KIND=step              # step (shown, counted in TOTAL) | hidden | final (runs after READY)
```

Every phase runs in its own `bash` under `timeout -k 10` (a `PHASE_TIMEOUT` of 0 means no limit), stdin `/dev/null`, with the environment earlier phases exported. A non-zero exit or a timeout marks it `warn` and the boot goes on; only the critical phases abort. A phase reports a custom result with `phase_done` / `phase_warn` / `phase_skip` (`lib/common.sh`) — without one, exit 0 is `done` and anything else `warn`, so a phase can never show as done after failing. A phase file that cannot even be sourced (syntax error, a failing metadata expression) runs as a plain step named after its file and is marked `warn` instead of aborting the loop. The runner unsets `PHASE_*` and `TMUX*` inherited from the container env at start, and `svc_start` strips its internals (`PHASE_*`, `AGENTOR_BOOT_MS`, `AGENTOR_ENV_LOADED`) from daemons.

| # | id | label | timeout | notes |
|---|---|---|---|---|
| 00 | tmux | Terminal session | 15 s | hidden, **critical**; session `main`, window 0 `main` shows the animated loading screen (moved back to index 0 should a user hook have moved it) |
| 05 | agent-data | Agent data | 180 s | **critical** only when the volume itself is not writable; symlinks every manifest `persist` path (+ `~/.vscode`, `~/.ssh/known_hosts`) into `~/.agent-data` (home-side parent directories are created, so nested paths work), migrates old layouts; one entry that fails is a warning ("not persisted: …"); then links the shared `link` logins and starts the `credential-links` daemon (see **Credentials**) |
| 10 | env | Environment | 15 s | writes `/run/agentor/env.sh` (see **Environment**) |
| 15 | config | Worker settings | attempts × (timeout + 5) + 15 s (93 s by default) | `GET /api/worker-self/settings` → `settings.json`; 6 attempts (`AGENTOR_SETTINGS_ATTEMPTS`, 8 s each: `AGENTOR_SETTINGS_TIMEOUT`), then the baked JSON (`warn`); refreshes `AGENTOR_PLATFORM_ACCESS` / `EXPOSE_*` from the environment the worker runs |
| 20 | ssh-keys | SSH keys | 30 s | `agentor ssh-keys sync` (before git and clones, so SSH remotes and signing work at once) |
| 25 | agents | Agent setup | 300 s | per installed agent: platform skill, legacy cleanup, `setup.sh` (see **Agents**) |
| 30 | docker | Docker daemon | `AGENTOR_DOCKER_TIMEOUT` + 60 s (240 s by default; no limit when the tunable is 0) | DinD only: dockerd (overlay2 on the volume), waits until its API answers (not just until its socket exists — restoring many containers and initializing BuildKit can take minutes), then logs in to each authenticated provider's registry (20 s each) |
| 40 | display | Display stack | 30 s | Xvfb + fluxbox + x11vnc (localhost) + websockify/noVNC on `127.0.0.1:6081`, published on 6080 by the service gate (`desktop-gate` daemon) |
| 45 | editor | Code editor | 30 s | code-server on `127.0.0.1:8444` (`--auth none`), published on 8443 by the service gate (`editor-gate` daemon), opening `/workspace`; the orchestrator's proxy checks session + ownership and adds the worker token |
| 50 | git | Git configuration | 60 s | identity + per-provider credentials (see **Git Provider System**) |
| 60 | repos | Repositories | `AGENTOR_CLONE_TIMEOUT` (900 s; 0 = no limit) | at **every** start, parallel clones of the baked `WORKER.repos` whose `/workspace/<name>` is missing; existing directories are left alone |
| 70 | firewall | Network firewall | 30 s | after everything that needs the network, before the setup scripts (@docs/environments.md) |
| 80 | setup | Setup scripts | 2 × `AGENTOR_SETUP_TIMEOUT` + 60 s (no limit when the tunable is 0) | environment's, then worker's (see **Setup Scripts**) |
| 90 | launch | Launch | 30 s | final: replaces the loading screen with the init window(s) |

Outputs: `/run/agentor/boot.events` (append-only loading-screen protocol: `BOOT|<ms>`, `TOTAL|<n>`, `<id>|active|<label>`, `<id>|done|warn|…|<elapsed ms>`, `<id>|skip|<label>`, `READY|` — all times in milliseconds), `/run/agentor/boot-status.json` (`{ state: booting|ready|failed, startedAt, readyAt, settingsSource: live|baked, log, phases: [{ id, label, status, kind, critical, exitCode, durationMs }] }`, shown by `agentor status`) and `/var/log/agentor/boot.log` (the previous boot's in `boot.prev.log`), also mirrored to the container log. Background daemons start detached (`svc_start`: own session, output tagged `[<name>]` on the container log and in `/var/log/agentor/<name>.log`). Adding a phase = dropping a new `NN-name.sh` into `boot.d/`; `TOTAL` is computed from the phases.

A full boot takes about 2–3 s plus clones, setup scripts and DinD. The orchestrator registers a worker in memory **before** starting its container (create, rebuild, unarchive, import), so the boot's first `GET /settings` already resolves; if it ever answers 409 for longer than the config phase retries, the worker quietly runs its baked scripts (`settingsSource: baked`).

## Environment

The env phase writes `/run/agentor/env.sh` (0600): a snapshot of the container environment (minus session variables and `PATH`), then the Agentor exports — `WORKER_ID`, `EXPOSE_PORT_MAPPINGS` / `EXPOSE_DOMAIN_MAPPINGS` / `EXPOSE_USAGE`, `AGENTOR_PLATFORM_ACCESS`, every agent manifest's `env` (e.g. `CLAUDE_CONFIG_DIR`), then the environment's `envVars` (values literal) — last, so an environment overrides any account variable; the git phase adds `GH_TOKEN` when GitHub is authenticated. `env_export` (`lib/common.sh`) appends shell-quoted lines and pushes the variable into tmux's global environment.

Every way into the worker loads the same file through `lib/env-loader.sh` (POSIX sh, guarded by `AGENTOR_ENV_LOADED` so it loads once per process tree; tmux is started without that variable, so tmux shells and init windows load the file too — which also carries values too large for tmux's own environment, logged by `env_export`): `/etc/profile.d/agentor.sh` (login shells — ssh, `sh -l`, new tmux windows), `BASH_ENV` (non-interactive bash — `docker exec … bash -c`, the exec API, scripts) and the **first line** of `/etc/bash.bashrc` (interactive non-login bash and commands run over ssh, which read `bash.bashrc` instead of `BASH_ENV`). `sh -c` (dash, non-login) does not load it — the orchestrator always uses `bash -c`. Side effect: the first bash in a `docker exec` resets any variable `env.sh` also defines.

## Live Settings, Setup and Init Scripts

**Settings** (`lib/settings.sh`): `settings.json` has one normalized shape for both sources — `{ source: live|baked, fetchedAt, worker: { id, displayName, environmentId, setupScript, initScript, repos, sshKeyIds, gitSigningKeyId, pendingRebuild }, environment: { id, name, builtIn, setupScript, initScript, platformAccess, exposeApis, networkMode, dockerEnabled } }`. `environment` is the environment the worker **runs** — the one its container was built with; a switched `environmentId` waits for the rebuild (@docs/environments.md → When changes apply). A payload without `platformAccess` gets the orchestrator's migration rule (`[]` git providers or network `block` / `block-all` → `self`, else `owner`). Because scripts come from the live settings, a plain **restart** applies script edits — no rebuild needed. Repos are cloned from the baked `WORKER` JSON (list changes apply on rebuild; a missing repo directory is re-cloned at every start).

**Setup scripts** (`lib/setup.sh`, boot phase `setup`, also `agentor setup run`): the environment's `setupScript`, then the worker's, at **every** container start, after the firewall. Each runs through `run-script` from memory (shebang honoured, default bash), as `agent` in `/workspace`, with stdin `/dev/null` (a prompt can never hang the boot), killed after `AGENTOR_SETUP_TIMEOUT` seconds (default 1800 → exit 124; 0 = no limit), output prefixed `[setup:environment]` / `[setup:worker]` on the container log and appended raw (between `=== … start (setup-<kind>)` / `=== exit N` lines, no prefix) to `/var/log/agentor/setup-<kind>.log`. When the supervisor itself is interrupted or killed (SIGINT / SIGTERM / SIGHUP), `run-script` ends the script's process group (SIGKILL after 5 s) and exits 128+N, so no setup script outlives its boot. A failing or timed-out script marks the step `warn`; the worker's still runs after a failed environment script. Background processes a script starts survive it (they write to the log file, not a pipe).

**Init windows** (`lib/init.sh`, boot phase `launch`, `bin/init-window`):
- window 0 (`main`) runs the environment's `initScript` if it has one, else the worker's, else a plain shell
- when **both** are set, the worker's runs in its own window `init` (index 1)
- every init window carries the window option `@agentor-init` (`environment` | `worker`, or `shell` on window 0 without a script) and **its own window-level `pane-died` hook** that respawns a clean `bash` — the script is never re-run automatically, and window 0 can never disappear (the healthcheck and every attach need it). The orchestrator refuses renaming or killing window 0 (403)
- scripts run through `run-script` in plain mode (they replace it and get `/dev/tty` as stdin, so interactive programs such as agent CLIs work)
- `agentor init restart [environment|worker]` re-runs a script in its window. Without an init window yet it takes over window 0 only while that is an idle shell (`init_window_idle`); otherwise — something runs there, e.g. a process started by hand — it opens a new `init` window. It refuses to restart the pane it runs in, checked before window 0 is retagged, so a refusal changes nothing; `--force` overrides both

Settings tiers on the orchestrator side (`PATCH /api/containers/:id`; `PATCH /api/worker-self/settings` applies the same tiers to the fields a worker may change): `displayName` and SSH keys are live, `setupScript` / `initScript` apply on the next start (restart or rebuild, no `pendingRebuild`), `environmentId` / `repos` / `mounts` need a rebuild (`pendingRebuild` while they differ from the container). See @docs/architecture.md.

`tmux.conf`: `mouse on`, `status off`, `history-limit 10000`, extended keys + `xterm*:RGB` (truecolor), Shift+Enter → CSI-u; `~/.tmux.conf` is sourced first, then `base-index 0`, `pane-base-index 0` and `renumber-windows off` are forced — window 0 is addressed by index everywhere (main-window protection, the default terminal, Rex), so a user's `base-index 1` must not move it. `terminal-overrides ',xterm-rex:smcup@:rmcup@:indn@'` makes tmux draw Rex tabs in the native terminal mode on Rex's main screen and scroll them with newlines (@docs/rex.md → Worker tabs); dashboard clients (`xterm-256color`) are unaffected.

## Agents

Built in: **Claude Code** (`claude`), **OpenAI Codex** (`codex`), **Google Antigravity** (`agy`, replaced the Gemini CLI; installed with Google's installer into `~/.local/bin`, self-updating, everything under `~/.gemini`). An agent is one directory, `worker/agentor/agents/<id>/`:

- **`agent.json`** — manifest: `id`, `displayName`, `command` (CLI on PATH; the agent is skipped at boot when it is missing), `versionCommand`, `persist` (paths under `$HOME` kept in the agent-data volume: `"<dir>"`, or `{ path, type: dir|file, default, storeAt }` — a file with `storeAt` lives at that path inside the volume, e.g. inside a persisted directory, so tools that save atomically never replace a symlink), `skillsDir` (where the CLI loads user skills), `legacyInstructionFiles` (migration only), `env` (exported to every shell), `setupTimeout` (default 60 s; claude 90 s).
- **`install.sh`** — installs the CLI at image build time as `agent`; must fail when the CLI did not end up on PATH (a broken agent fails the build, not the boot).
- **`setup.sh`** — runs on every boot (phase `agents`) when the CLI is installed, killed after `setupTimeout`. Agent-specific config only, idempotent, never fails the boot. Environment: `AGENT_ID`, `AGENT_DIR`, `AGENTOR_MCP_NAME` (`agentor`), `AGENTOR_MCP_URL` (empty unless platform access is `owner`), `AGENTOR_PLATFORM_ACCESS`, plus the worker environment. Helpers in `agents/lib.sh`.

**Merge, never clobber**: defaults are merged *under* the user's values (`json_merge_defaults`: `$defaults * .`, the user wins wherever both have a key); a file that is not a JSON object is left untouched with a warning; Codex's `config.toml` is never rewritten — missing tables are appended after a `tomllib` check. The Playwright and Chrome DevTools MCP servers are seeded **once** per agent (marker in `~/.agent-data/.agentor/seeded/`), so a server the user deleted does not come back. Claude: `CLAUDE_CONFIG_DIR=~/.claude` moves `.claude.json` into the persisted directory (`~/.claude.json` stays a symlink to it; old layouts are migrated), plus bypass-permissions / onboarding / `/workspace` trust defaults. Antigravity: `/workspace` in `trustedWorkspaces`, `modelProvider: "gemini"` while the user has a `GEMINI_API_KEY` but no OAuth login (removed again when the key goes, because `agy` refuses to start without it); onboarding (colour scheme, Terms of Service) is left to the user.

**Platform skill** (every boot): the platform guide from `GET /api/worker-self/platform-guide` (`orchestrator/server/platform/agentor-skill.md`, YAML frontmatter `name: agentor`, a few per-worker placeholders filled at request time) is written to `<skillsDir>/agentor/SKILL.md` for every installed agent — `~/.claude/skills/`, `~/.agents/skills/` (Codex), `~/.gemini/config/skills/`. The previous copy stays when the orchestrator is unreachable. The guide teaches the agent what survives a rebuild, how to persist a project in the setup / init scripts, platform access, the `agentor` CLI, mappings, tmux, SSH keys, apps, Rex. User-owned `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` are never written.

**Legacy cleanup** (once per agent-data volume, marker `legacy-platform-content-v1`): older images generated the built-in capability skills `<skillsDir>/agentor-{port-mapping,domain-mapping,usage,tmux}` — deleted (skills generated from users' own capabilities stay) — and instruction files whose first two lines are `platform-guide` + a `====` underline (the removed instructions) — renamed to `<file>.agentor-legacy`, never deleted. Any other user content is left alone.

**MCP server `agentor`** (every boot): present in each agent's config, pointing at `$ORCHESTRATOR_URL/api/worker-self/mcp?token=<worker token>` (streamable HTTP, no OAuth; the token goes in the URL because some CLIs cannot send headers — redacted in logs and exports, re-registered after a rebuild mints a new token), while the environment's platform access is `owner`; removed otherwise. Each setup script uses its CLI's own command and touches the config only when the entry differs: `claude mcp remove -s user agentor` + `claude mcp add --transport http -s user agentor URL`, `codex mcp add agentor --url URL` / `codex mcp remove agentor`, `agy mcp add --type http agentor URL` / `agy mcp remove agentor`, each with a direct jq / TOML edit as fallback (Codex: `toml_remove_table` keeps a `.agentor-bak` copy and writes only when the result parses and equals the original minus that table). The orchestrator answers the agents' OAuth discovery probes for worker-self paths with 404 (Codex probes them on `mcp add`).

### Adding an Agent

1. Create `worker/agentor/agents/<id>/` with `agent.json`, `install.sh` and `setup.sh` (copy an existing agent; the contract is at the top of `agents/lib.sh`). `install-agents --missing` installs it after the late COPY, so no Dockerfile change is needed — add a dedicated `RUN --mount=type=bind,source=agentor/agents/<id>/install.sh,…` line next to the others for better layer caching.
2. Orchestrator: one entry in `AGENTS` (`orchestrator/server/utils/agent-config.ts`) — its API / auth domains (`apiDomains`, firewall allowlist) and, if it has an OAuth login file, `credential: { fileName, containerPath }` (container path inside `~/.agent-data`; `share: 'link'` when the CLI saves the file atomically or deletes it on logout, see **Credentials**). The credential mounts, the directory-mode mountpoints and the export exclusions derive from it (`AGENT_CREDENTIAL_MAPPINGS`, a view of it in the same file). Usage monitoring (`usage-checker.ts`) is optional.
3. Rebuild the worker image. Agent setup, skill install, legacy cleanup and MCP registration need no boot changes.

There are no init-script presets: to start an agent automatically, put its command in the worker's or the environment's init script (e.g. `claude --dangerously-skip-permissions`).

## The `agentor` CLI

`/opt/agentor/bin/agentor` (bash + curl + jq; `/usr/local/bin/agentor`) is a thin client over `$ORCHESTRATOR_URL/api/worker-self/*` — no login: the orchestrator identifies the worker by its address plus the worker token, which the CLI sends as `X-Agentor-Worker-Token` from `$AGENTOR_WORKER_TOKEN`. `agentor --help` and `agentor <command> --help` document everything:

| Command | Needs | |
|---|---|---|
| `info`, `status [--json]`, `settings [get]`, `guide` | — | identity, boot phases, live settings, the platform guide |
| `settings patch JSON\|@FILE\|-` | `self` | change `displayName`, `setupScript`, `initScript`, `repos` (replaces the whole list) |
| `setup show\|set FILE\|-\|edit\|clear\|run` | `self` (show/run: —) | the worker's setup script; `run` runs both setup scripts like a start does |
| `init show\|set\|edit\|clear\|restart [--force]` | `self` (show/restart: —) | the worker's init script |
| `rebuild`, `restart` | `self` | 202, then the orchestrator rebuilds / restarts this worker |
| `env show\|list\|use ID` | list/use: `owner` | the environment this worker runs / switch it (applies on rebuild; until then the old one stays in force) |
| `ssh-keys sync\|list` | — | attached SSH keys |
| `ports list\|add\|rm`, `domains list\|add\|rm\|status`, `usage [refresh]` | exposed APIs | port / domain mappings to this worker, the user's agent usage |
| `api METHOD PATH [JSON\|@file\|-]` | `owner` | any REST endpoint as the user, through the platform proxy (`PATH` with or without `/api`) |
| `mcp-url` | `owner` | the worker MCP endpoint |

Errors explain themselves: a 403 names the environment setting that blocks the call (platform access or Expose APIs), 401 means "not inside a worker" (or a missing / stale worker token), 409 "not running yet". Exit 1 on errors, 2 on usage errors (also an option given without its value, e.g. `agentor ports add --type`). `show` falls back to this boot's settings copy when the orchestrator is unreachable. Requests time out after `AGENTOR_API_TIMEOUT` seconds (default 120, `agentor api` 900 — `exec` may run up to 600 s).

`run-script` (Python): runs a script from an anonymous memfd (never on disk). Plain mode (no `--timeout`/`--log`/`--prefix`) execs the script with `/dev/tty` as stdin (init windows); supervised mode runs it in its own session with stdin `/dev/null`, kills the process group on `--timeout` (exit 124), writes `--log` and echoes lines with `--prefix`. Also `--cwd`, `--name`, `--file`, `--no-tty`.

## SSH Keys

Users keep SSH **private** keys in their account (Account → SSH, `GET/POST /api/account/ssh-keys`, `PATCH/DELETE /api/account/ssh-keys/:id`; generated as Ed25519 or imported — OpenSSH, PEM, PKCS8 of RSA / ECDSA / Ed25519; passphrase-protected keys are refused because workers can't unlock them). Account routes only ever return `SshKeyInfo` (name, public key, `SHA256:` fingerprint, type) — the private key never leaves the server except to the workers it is attached to. Storage: `<DATA_DIR>/users/<userId>/ssh-keys.json` (mode 0600, never bind-mounted). Names (`[A-Za-z0-9._-]{1,64}`, unique per user, case-insensitive) become file names in the worker. Deleting a key detaches it from every worker first.

A worker's `sshKeyIds` (keys of its **owner**) and optional `gitSigningKeyId` (one of them) are live settings: the orchestrator runs `docker exec <worker> agentor ssh-keys sync` (30 s timeout, never fatal) after every change, and the boot runs it before git. Workers cannot attach keys themselves (403 from the worker-self API, the platform proxy and the worker MCP).

`agentor ssh-keys sync` (`lib/ssh-keys.sh`) fetches `GET /api/worker-self/ssh-keys` → `{ keys: [{ id, name, publicKey, privateKey }], gitSigningKeyId }` — the response is staged on the `/run/agentor` tmpfs, never in `/tmp` (`agentor ssh-keys list` keeps only the public fields and deletes it at once) — and makes the worker match it: `/run/agentor/ssh/<name>` (0600, tmpfs — never on disk, never exported) + `.pub`, stale files deleted; a managed block at the **end** of `~/.ssh/config` (`Host *`, one `IdentityFile` per key, `StrictHostKeyChecking accept-new` with `~/.ssh/known_hosts` persisted in the agent data, so accepted host keys survive rebuilds — the user's own Host blocks win; a block whose END marker went missing loses only the stray BEGIN line, with a warning). ssh offers every listed key in turn, so with six or more keys a server may hit its `MaxAuthTries` before the right one: put a `Host <server>` block with `IdentityFile /run/agentor/ssh/<name>` above the managed block (`IdentitiesOnly` is deliberately not set — it would also hide ssh-agent keys); with a signing key `gpg.format ssh`, `user.signingkey /run/agentor/ssh/<name>`, `commit.gpgsign` / `tag.gpgsign true` and `~/.ssh/allowed_signers`. Signing settings are only removed when they point into `/run/agentor/ssh`, so a user's own signing setup is never touched. If the keys can't be fetched at boot, signing is unset (unsigned commits still work).

The inbound key — `users/<userId>/ssh/authorized_keys`, `GET/PUT /api/account/ssh-key` (≤ 64 KiB) — is separate: bind-mounted read-only at `~/.ssh/authorized_keys` for the SSH app, and the login key of the Rex gateway.

## Git Provider System

Git providers are defined in `orchestrator/server/utils/git-providers.ts`. `listGitProviders()` returns GitHub and gitlab.com (built in) followed by one provider per self-managed GitLab server in `GITLAB_INSTANCES` (`.env.example`). Each `GitProvider` has:
- `id` — what a worker repo's `provider` field references (`github`, `gitlab`, `gitlab-<name>`)
- `type` (`github` | `gitlab`) — selects the hosting API client and the worker-side auth setup
- `url` — web base URL (no trailing slash, may include a GitLab relative URL root); clone URLs, the API base and per-host git credentials derive from it
- `tokenEnvVar` — the env var NAME holding the user's token in their account env vars (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITLAB_<NAME>_TOKEN`). There is no separate token store.
- `cloneDomains` — injected into restricted firewall modes so cloning and pushing work
- `containerRegistry` (optional) — the DinD daemon logs into it with the provider token (`ghcr.io`, `registry.gitlab.com`; not derivable for self-managed GitLab)

`parseRepoConfigs()` validates the `repos` field on worker create / PATCH — an unknown provider id is a 400.

**Hosting API** (`git-hosting-client.ts`, `git-hosting.ts`, `github.ts`, `gitlab.ts`): `GitHostingService` is the provider-neutral interface the dashboard needs (`getUsername`, `listRepos`, `listNamespaces`, `listBranches`, `createRepo`). `GitHostingClient` holds the shared HTTP plumbing — auth headers, 30 s timeouts, a 60 s per-instance response cache, pagination, and error mapping (upstream 401 → 502 so a rejected provider token is never confused with the caller's own session; 422 → 400; 5xx/unreachable → 502; no response within 30 s → 504). `GitHubService` paginates via `Link`. `GitLabService` lists projects with keyset pagination (`pagination=keyset&order_by=id`) — offset pages make GitLab count the whole membership set and time out on large self-managed instances — and pages on its own URL (only the query of a `Link` header, else `X-Next-Page`), because GitLab builds `Link` from its external URL, which often differs from the one the orchestrator uses. GitLab authenticates with `Authorization: Bearer`, counts `internal` projects as private and maps nested groups to `group/subgroup/project`. `getGitHostingService(provider, token)` caches instances per provider + token (5 min idle eviction, LRU-capped). Routes: `/api/git-providers` (list + per-user `tokenConfigured`), `/api/git-providers/:providerId/{repos,branches}`.

**Worker side** (`lib/git.sh`): `WORKER.gitProviders` lists every provider (`{ id, type, url, tokenEnvVar, containerRegistry? }`), so the boot is data-driven. A provider counts as **authenticated** when the environment enables it (`ENVIRONMENT.enabledGitProviderIds`, see @docs/environments.md → Git Provider Access) and its token variable holds a token.
- **Auth** (phase `git`) — `github` → `gh auth git-credential` as the credential helper for its origin (+ `GH_TOKEN`); `gitlab` → an inline credential helper for its origin that prints `username=oauth2` and `password=$<TOKEN_VAR>` read at use time (the token is never written to git config), plus per-host `glab` config (token, `api_protocol`, `git_protocol https`, `api_host` for a port or relative URL root; a host with a port also gets a bare-host alias because `glab --hostname` rejects ports). Authenticated providers get `url.<url>/.insteadOf git@<host>:` so SSH-style remotes use the token over HTTPS. Credentials and rewrites an earlier boot left for a provider that is **not** authenticated this boot are scrubbed (a rootfs restored from an export carries the source worker's); its SSH remotes then use the worker's SSH keys.
- **Clone** (phase `repos`) — `github` repos use `gh repo clone` when GitHub is authenticated; everything else (incl. GitHub without a token — gh refuses to run unauthenticated, public repos clone anonymously) uses `git clone`, resolving a repo path to `<provider url>/<path>.git`; full clone URLs are used as-is. Clones run with `GIT_TERMINAL_PROMPT=0` and ssh in batch mode: a repo needing credentials the worker lacks fails instead of blocking the boot.
- **DinD** (phase `docker`) — `docker login` to each authenticated provider's `containerRegistry`.

glab gives a `GITLAB_TOKEN` environment variable precedence over its per-host config for **every** host. A user with tokens for gitlab.com and a self-managed instance needs `env -u GITLAB_TOKEN glab …` for the instance (git is unaffected — its helpers are per host). The platform guide tells agents this.

**Adding a provider type** (e.g. Gitea): add the type to `GitProviderType` (`shared/types.ts`) and the registry / config parsing in `git-providers.ts` (+ `config.ts` for configurable instances); implement a `GitHostingClient` subclass returned from `createService()` in `git-hosting.ts`; add its auth case (and a clone case if plain `git clone` is not enough) to `lib/git.sh` / `boot.d/50-git.sh` / `boot.d/60-repos.sh` and install its CLI in `worker/Dockerfile`; document the token variable in `.env.example`.

## Git Identity

A worker's git identity is the **owning user's** profile (name and email), resolved live at build time from `userId` (`getUserById`) and passed as `WORKER.gitName` / `gitEmail`; the git phase sets `git config --global user.name` / `user.email`. It is never stored on the worker, so it survives rebuild and archive/unarchive and always reflects the current profile. Agent CLIs add their own `Co-authored-by` trailers.

## Docker-in-Docker

Enabled per environment (`dockerEnabled`) — only admins may enable it unless `ALLOW_USER_DOCKER=true`, because the container then runs **privileged**, which gives root in the worker root on the host (@docs/environments.md → Docker-in-Docker and host mounts). The container runs with a named volume `<containerName>-docker` at `/var/lib/docker` (overlay2 can't nest on the container's overlayfs root, but works on a volume — even in directory storage mode it is a named volume). The docker phase cleans stale PID files / sockets, writes `/etc/docker/daemon.json`, starts dockerd detached and waits until its API answers `/_ping` (`wait_for_docker_api`, at most `AGENTOR_DOCKER_TIMEOUT` seconds, default 180): dockerd creates its socket long before it serves requests, so a worker with many containers would otherwise reach its registry logins, setup and init scripts with a Docker that is not ready yet. `agent` is in the `docker` group; Compose and BuildKit work; images and containers persist across restarts and rebuilds (the volume is removed on permanent delete). The inner bridge (`172.17.0.0/16`) is a private range the firewall allows.

## Host Bind Mounts

Optional per worker (`mounts: [{ source, target, readOnly }]`, `MountConfig` in `shared/types.ts`), set in the New Worker / Worker Settings modals (`MountInput.vue`) — a rebuild-tier setting. Admin-only unless `ALLOW_USER_HOST_MOUNTS=true`. Validated on create, PATCH, import and in `createWorkerContainer` (`validateMounts`): normalized absolute paths, no `..` segments, `:` (Docker mount-option injection) or control characters, no `/` target, and no source that is, contains or lies under the Docker / containerd socket or state, `/proc`, `/sys`, `/dev` or the orchestrator's data directory (also by their host paths). Only the dashboard (and the REST / OAuth MCP API) can set them — never a worker (403).

## Imported Workers

A worker restored from an export bundle with a captured filesystem runs a per-worker image derived from that rootfs: the current worker image's `/opt/agentor` replaces any copy in it, `bin/install-hooks` runs there (CLI symlink, `/etc/profile.d` and `/etc/bash.bashrc` loaders, a Playwright path fallback), and the worker image's config (entrypoint, `BASH_ENV`, `PLAYWRIGHT_BROWSERS_PATH`, user, workdir, healthcheck) is committed onto it. So a rootfs from an older image boots with today's scripts; packages the old image lacked stay missing (`port_listening` falls back to `/proc/net/tcp` without `ss`). Rebuild and unarchive re-derive it when the worker image changed. Details in @docs/production.md → Worker Export / Import.

## Worker Tunables

Read inside the worker, so set them in an environment's **Environment Variables** (baked, so they apply on the next rebuild) or a user's account env vars — not in `.env`. The env phase exports them before the phases that read them. Values are taken leniently (`tunable_int`): surrounding blanks and one pair of quotes are dropped (`"3600"` works); anything that is not a whole number 0–999999999 falls back to the default with a warning instead of breaking the boot:

| Variable | Default | Effect |
|---|---|---|
| `AGENTOR_SETUP_TIMEOUT` | 1800 | seconds before each setup script is killed (0 = no limit) |
| `AGENTOR_CLONE_TIMEOUT` | 900 | seconds for the whole repos phase (0 = no limit) |
| `AGENTOR_DOCKER_TIMEOUT` | 180 | seconds the docker phase waits for the Docker API (DinD only; 0 = no limit) |
| `AGENTOR_SETTINGS_ATTEMPTS` / `AGENTOR_SETTINGS_TIMEOUT` | 6 / 8 | live-settings fetch attempts at boot / seconds per attempt |
| `AGENTOR_API_TIMEOUT` | 120 (`agentor api`: 900) | seconds before an `agentor` CLI request gives up |
