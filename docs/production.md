# Production Systems

## Update Mechanism

Automatic image update detection and per-image or bulk updates for production deployments. Active when `WORKER_IMAGE_PREFIX` is set (GHCR images) and/or `BASE_DOMAINS` is set (Traefik). Tracks three images: orchestrator, worker (GHCR), and traefik (Docker Hub).

**Architecture:**
- `UpdateChecker` (`update-checker.ts`): Registry-agnostic digest checker. Parses image references (`parseImageRef`) to handle GHCR (`ghcr.io/org/repo:tag`), Docker Hub user images (`user/repo:tag`), and official images (`traefik:v3` → `library/traefik`). Token acquisition (`getRegistryToken`) handles GHCR (Basic auth + Bearer) and Docker Hub (anonymous token) separately; any other registry is asked for its `WWW-Authenticate` challenge and authenticated against the realm it names (Bearer token) or with Basic auth. Polls every 5 minutes.
- `UpdateNotification.vue`: Sidebar component showing per-image status with individual "Update" buttons and a bulk "Update All" button
- `useUpdates.ts`: composable for update status polling (60s), `applyUpdates()` for bulk, `applyImage(key)` for per-image updates, `pollHealth()` for the orchestrator restart (see step 3 below)

**Update flow:**
1. Worker: pull new image → workers use the new image on their next create / rebuild / unarchive (existing workers keep the previous image until rebuilt; an imported worker's derived image is re-derived then). Because every boot fetches the worker's setup and init scripts, a rebuild onto a new image restores a project whose agent persisted its setup there (@docs/worker.md). The Rex gateway runs the worker image too: its next 15 s check sees the new image id and recreates it (accounts are re-provisioned and sessions resynced, @docs/rex.md)
2. Traefik: pull new image → recreate Traefik container (via `TraefikManager.forceRecreate()`) → TLS certs persist on named volume
3. Orchestrator: pull new image → create replacement container with temp name (`-next`) on the orchestrator's primary network only, then connect its other networks (e.g. `agentor-rex-net`, dropping the old container's short-id alias; host / none / `container:` network modes are left alone) — Docker < 25 refuses to create a container on several networks at once → spawn a one-shot swapper container (`-swapper`, `AutoRemove: true`) that uses the Docker socket to stop→remove→rename→start the replacement → UI keeps the "Reconnecting..." overlay up and polls `/api/health` every 2s until the new server answers (a healthy probe only counts after an observed outage, or after ~30s since the swap must then have happened between two probes; it gives up after 5 minutes), then reloads the page to load the new client build — so installed PWAs need no manual reload. The swapper is needed because stopping the orchestrator's own container kills the Node.js process, so the remaining steps (remove, create, start) can't run in-process.

**Private registries:** `registry-auth.ts` resolves credentials per registry host — first from `REGISTRY_CREDENTIALS` (`host=username:password`, comma-separated; `docker.io` for Docker Hub), then from a docker `config.json` (`$DOCKER_CONFIG/config.json` or `~/.docker/config.json`, inline `auths` only, re-read on every lookup). They are passed to every pull the orchestrator makes (`authconfig`) and to the digest checks. Without either, pulls and checks stay anonymous. `ORCHESTRATOR_IMAGE` may be fully qualified (its first path segment is a registry host), in which case `WORKER_IMAGE_PREFIX` is not prepended — so a self-built orchestrator in its own registry is checked and updated in place instead of being swapped for the prefixed upstream image.

**Per-image updates:** The apply endpoint accepts an optional `{ images: UpdatableImage[] }` body to pull only specific images. The `UpdatableImage` type (`'orchestrator' | 'worker' | 'traefik'`) is defined in `shared/types.ts`.

**No version numbers** — only image digest hashes (sha256) are compared and displayed. Workers are NOT automatically restarted; they pick up the new image when next created, rebuilt or unarchived. With `TRAEFIK_MODE=external` the Traefik image is neither checked nor updated (`traefik: null`).

## Image Dependency Refresh (CI)

The `latest` images are rebuilt on a schedule so unpinned dependencies do not
drift. Nothing in the repo is pinned to a version — the base images, every apt
package, Node.js 26, the Claude / Codex / Antigravity CLIs and the Rex binary all
resolve at build time — so a rebuild of the same Dockerfile is what picks up
upstream updates. Without a
scheduled rebuild, `latest` would freeze at whatever was current on the last
source change.

`.github/workflows/docker-refresh.yml` runs **daily at 04:00 UTC** and on manual
dispatch (Actions → Refresh Docker Images → Run workflow):

1. **Rebuild both images cache-free.** Calls the shared
   `docker-image.yml` with `refresh: true`, which sets `no-cache` (so the
   `apt-get install` / CLI-install layers actually re-run instead of being
   restored from the GHA cache) and `pull` (so `ubuntu:24.04` and
   `node:26-alpine` re-resolve to the current digest). The refreshed layers are
   still exported to the build cache, so the next source-change build starts
   from them rather than from stale ones.
2. **Publish under a dated tag only** — `refresh-YYYYMMDD`. `latest` is not
   touched yet.
3. **Smoke-test on amd64 and arm64.** The worker image must report versions for
   `claude`, `codex`, `agy`, `rex` (`rex version`), node, npm, git, tmux,
   chromium, code-server, glab and op, carry the expected binaries (`gh`,
   `glab`, `op`, `code`, `docker`, `dnsmasq`, `microsocks`, `x11vnc`, `Xvfb`, `maim`,
   `xdotool`, `sshd`), run `agentor --help`, have the CLI and the env loaders
   linked by the install hooks, pass a syntax check of every worker script
   (`bash -n`, `node --check`, Python `ast.parse`), and survive a re-run of
   `install-hooks` as root (what an import does). The orchestrator image must
   boot against a Docker socket and answer `GET /api/health` with `status: ok`.
4. **Promote to `latest` + `main`** by retagging the verified manifest (no
   layers re-uploaded).

A broken upstream package therefore fails the workflow instead of reaching
deployments, which pull `latest` through the update mechanism above. The dated
`refresh-*` tags are kept as rollback targets — pin a compose file to one to
step back to a known-good build.

**Not covered by the refresh:** the orchestrator's npm dependencies are pinned
by `package-lock.json`, so a rebuild reinstalls the same versions by design.
Bumping those is a source change (e.g. Dependabot / Renovate on
`orchestrator/package.json`), not an image rebuild.

**Scheduled workflows are disabled by GitHub after 60 days without repository
activity** — re-enable from the Actions tab if the daily run stops firing.

## Agent Usage Monitoring

Polls agent usage APIs to show each user's remaining capacity in the sidebar. Works for OAuth-authenticated agents (per-user credential files under `<DATA_DIR>/users/<userId>/credentials/`, or the per-user `CLAUDE_CODE_OAUTH_TOKEN` set in the Account modal). API key auth has no usage endpoints.

**Architecture:**
- `UsageChecker` (`usage-checker.ts`): Singleton + 5min polling. State is per-user — `Map<userId, Map<agentId, AgentState>>` — persisted to `usage.json` in the data directory. Each user's agents track their own fetch time and backoff independently. On restart, serves persisted results immediately; only re-fetches agents whose data is stale. Reads each user's credential files via `UserCredentialManager`, detects auth type per agent (OAuth > API key > none) per-user, fetches usage in parallel.
- `/api/usage` and `/api/usage/refresh` are auth-gated. Each call returns only `requireAuth(event).user.id`'s state — users never see one another's usage.
- `UsagePanel.vue`: Sidebar component showing per-agent auth badge + progress bars per usage window (`role="progressbar"`, `aria-label="<Agent> <Window> usage"`) + "Fetched Xm ago" relative timestamp (for the signed-in user only; the 30s clock pauses while the page is hidden). If the first load fails it shows a `role="alert"` row "Couldn't load usage" (error text as title) with a **Retry** button instead of "Loading..." forever
- `useUsage.ts`: composable for 5min polling of `/api/usage` (one shared poller, paused while the page is hidden / offline); exposes `error` and `retry()`, and a failed poll after a successful one keeps the last data

**Supported agents:**

| Agent | Endpoint | Auth | Token Refresh |
|-------|----------|------|---------------|
| Claude | `GET https://api.anthropic.com/api/oauth/usage` | Bearer + `anthropic-beta: oauth-2025-04-20` | Not needed (CLI handles it). Supports per-user `claude.json` OAuth or per-user `CLAUDE_CODE_OAUTH_TOKEN` from Account env vars |
| Codex | `GET https://chatgpt.com/backend-api/wham/usage` | Bearer (+ optional `ChatGPT-Account-Id`) | Hardcoded client_id, refreshes when `last_refresh` > 8 days. Refreshed token is written back to that user's `codex/auth.json`. |
| Antigravity | `POST https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` (→ `cloudaicompanionProject`), then `:retrieveUserQuotaSummary` with that project | Bearer + `User-Agent: antigravity/cli/<version>` (older or unknown clients get only some model groups) | Not implemented (the CLI's OAuth client is not available in the orchestrator); reports an error once the 1 h access token has expired — any running `agy` refreshes it |

**Normalized output:** All APIs are mapped to a common `UsageWindow` type with `label`, `utilization` (0-100%), and `resetsAt` (ISO 8601). Claude shows Session/Weekly/Sonnet windows, Codex shows Session/Weekly (+ Reserve when credits available), and Antigravity shows one window per model group (`Gemini`, `Claude and GPT` — the API's group name without "models"; a group with several buckets gets the window appended; a missing `remainingFraction` counts as exhausted, since proto3 JSON omits zeros). Progress bars use green (<50%), amber (50-79%), red (>=80%) coloring.

## Resource Monitoring

Live **per-worker** CPU / RAM / disk / network metrics, shown on each worker card. There is intentionally **no host/system metrics** — whole-host CPU/RAM/disk are OS- and runtime-dependent (host `/proc` parsing, `statfs` over virtiofs on Docker Desktop, etc.), so the feature is scoped to per-worker metrics that are derived entirely through the Docker API and behave identically everywhere. Independent of agent usage monitoring.

**Architecture:**
- `ResourceMonitor` (`resource-monitor.ts`): singleton poller, structurally mirrors `UsageChecker` but holds **no persistence** — metrics are ephemeral, kept in memory only. Started in the services plugin after `reconcileWorkers()`. Two cadences, each with an overlap guard so a slow sample never stacks the next tick: a fast 3s poll for cpu/mem/net and a slow 60s poll for disk.
- **cpu / memory / network** come from dockerode `container.stats({ stream: false })` for each running worker (no compose change — the Docker socket is already mounted). CPU% is the cgroup `cpu_stats`/`precpu_stats` delta as a fraction of total host capacity; memory subtracts `inactive_file` to match `docker stats`; network rates derive from the previous sample (kept per `containerName`).
- **disk** is sampled on the slower 60s cadence as the container's writable-layer size (Docker `SizeRw` via `inspect({ size: true })`, which excludes the read-only base image — this captures files the worker writes anywhere in its own fs) plus a `du` of its `/workspace` + agent-data volumes (storage-mode-agnostic). It is kept in a separate map and overlaid onto each `WorkerMetrics` on read. The DinD image store (`/var/lib/docker`) is excluded. The manual refresh bypasses both interval guards so a just-created worker is reliably sampled.

**Normalized type** (`shared/types.ts`): `WorkerMetrics` (per-worker cpu/mem/disk/net/blkio). The UI reuses the usage progress-bar color scheme (green <50, amber 50-79, red ≥80).

**Endpoints:** `GET /api/worker-metrics` (caller-owned workers; admins see all), `POST /api/worker-metrics/refresh` (force a sample), `GET /api/containers/:id/metrics` (single worker, ownership-checked). All auth-gated. Composable: `useWorkerMetrics` (sidebar → per-card `metric` prop, 10s poll).

## Worker Export / Import

Download a complete, portable snapshot of a worker and restore it as a brand-new worker — on the same or another machine. Session-authenticated only: workers can't call either route (worker policy), and both are `x-mcp: false` (multi-GB bundles don't fit through MCP).

**Export** (`GET /api/containers/:id/export`, `ContainerManager.exportWorker`) streams a single `.tar` bundle, materialised to a temp dir then packed (sizes known, no buffering):
- `manifest.json` — the worker's own portable config (display name, repos, mounts, setup and init script — not its SSH key attachments or list position, which are per user / per install) + the **embedded environment definition** + its port/domain mappings (so it restores where that environment doesn't exist). On import the environment is normalized, so bundles from older versions (with `enabledCapabilityIds`, without `initScript` / `platformAccess`) restore cleanly.
- `workspace.tar.gz`, `agents.tar.gz` — the two persistent volumes. Secrets that are not portable are left out (`EXPORT_SECRET_PATHS.agents` in `worker-export.ts`): every agent's OAuth login file (derived from `AGENTS`), `.vscode/cli` (the VS Code tunnel login and registration) and `.agentor/ssh-host-keys` (the SSH app's host keys); the agents' MCP configs, whose `agentor` URL carries the worker token, are redacted (`?token=***…`).
- `rootfs.tar.gz` — a `docker export` of the container filesystem (captures non-volume changes), without `EXPORT_SECRET_PATHS.rootfs`: `/run/agentor` (the worker's secrets: SSH private keys, environment snapshot), `/opt/agentor` (Agentor's scripts — an import always gets the current ones), `/tmp`, `/home/agent/.agent-credentials` (the mountpoint of the owner's shared logins), and the gh / glab / Docker credential stores the boot fills with the owner's provider tokens (`~/.config/gh`, `~/.config/glab-cli`, `~/.docker/config.json`, for `agent` and `root`). A client that disconnects aborts the export, including the `docker export`; `<DATA_DIR>/tmp` (the scratch space of both routes) is emptied at startup. The filter works on the raw tar blocks, so kept entries — including binary extended attributes such as file capabilities — pass through unchanged. Included by default; `?includeRootfs=false` omits it (much smaller/faster — used by the test suite).

**Import** (`POST /api/containers/import`, raw `.tar` body streamed to disk, `ContainerManager.importWorker`): validates the bundle before creating anything — settings, mounts, scripts and the embedded environment go through the create routes' parsers (`parseEnvironmentInput`, `validateMounts`); an invalid bundle is a 400, disk / Docker / store errors keep their status or become 500; repos on git providers this server lacks are dropped with a warning; bundle mounts are dropped (logged) unless the importer may set host mounts, and Docker-in-Docker is coerced off for regular users unless `ALLOW_USER_DOCKER=true`. It then mints a fresh UUID worker, resolves/recreates the environment (a built-in reused by id, the importer's same-named environment reused, otherwise the embedded definition recreated as their own), `docker import`s the rootfs as the worker's **base image** `agentor-import-<id>:base` and **derives** the image it runs, `agentor-import-<id>:latest`, from it (falls back to the standard image on any failure), creates the container **stopped**, restores the volumes via `putArchive`, registers the worker, starts it, then recreates the mappings with the create routes' validation, the reserved-port / reserved-host checks and a strict Traefik apply (all at once, then one at a time; invalid, conflicting or unbindable ones and base domains not configured locally are skipped and logged). If restoring fails, everything created for it — environment, images, container, volumes, record — is removed again.

**Derived image** (`DockerService.deriveImportedImage`, plain container operations — no image builder): the current worker image's `/opt/agentor` replaces any copy in the base, `worker/agentor/bin/install-hooks` (the same script the worker Dockerfile runs: the `agentor` CLI symlink, the `/etc/profile.d` and `/etc/bash.bashrc` environment loaders) runs in the imported filesystem, and the worker image's config (entrypoint, env such as `BASH_ENV` / `PLAYWRIGHT_BROWSERS_PATH`, user, workdir, healthcheck) is committed onto it, labelled with the worker image id it came from. So a rootfs exported from an older worker image — even one without `/opt/agentor` — boots with today's scripts (packages the old image lacked stay missing; the boot's port checks fall back to `/proc/net/tcp` when `ss` is absent). `importedImage` on the `WorkerRecord` keeps pointing at `:latest`; rebuild and unarchive re-derive it from `:base` whenever the worker image changed (the previous derived image is left dangling — **Prune dangling images** removes it), and a worker restored before derived images existed has its raw `:latest` re-tagged as `:base` first. Both tags are removed on permanent delete.
