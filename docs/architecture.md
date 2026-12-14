# Architecture

## Container Overview

```
Browser (Vue 3/Nuxt UI)  <--HTTP/JSON--> Orchestrator (Nuxt 4/Nitro) <--dockerode exec--> Worker (tmux/agent)
Browser (xterm.js)       <--WebSocket--> Nitro (crossws)             <--docker stream--> Worker (tmux)
Browser (noVNC iframe)   <--HTTP/WS----> Nitro (proxy, + worker token) <--HTTP/WS-----> Worker (service gate :6080 → websockify <--> x11vnc <--> Xvfb)
Browser (code-server)    <--HTTP/WS----> Nitro (proxy, + worker token) <--HTTP/WS-----> Worker (service gate :8443 → code-server 127.0.0.1:8444)
Browser (service worker) --navigations-> Nitro (SPA)  — offline.html on network error / 502-504; API/WS/proxy traffic bypasses it
Worker (agentor CLI)     <--HTTP/JSON--> Orchestrator /api/worker-self/* (Docker source IP + X-Agentor-Worker-Token, requireWorkerSelf())
Worker (agent CLIs, MCP) <--HTTP-------> Orchestrator /api/worker-self/mcp + /platform/** --loopback--> REST routes as the owner
Orchestrator             <--docker exec-> /opt/agentor/apps/*/manage.sh, `agentor ssh-keys sync`, tmux
Orchestrator (TraefikManager)    <--dockerode--> Traefik container (unified proxy: port mappings + domain routing, TLS)
Rex app (Mac/iOS)        <--ssh--------> Rex gateway agentor-rex (sshd + one Rex server per user)
Rex gateway (agentor-attach) <--WebSocket--> Nitro /ws/rex/attach <--docker exec--> Worker (one tmux window)
Orchestrator (RexGatewayManager) <--docker exec--> Rex gateway (ensure-user, rex api calls, rex events)
MCP client (AI agent)    <--OAuth 2.1 + HTTP /mcp--> MCP server --loopback--> REST routes as the user
```

Four kinds of managed containers:
- **Orchestrator** (`agentor-orchestrator`): Nuxt 4 app (SPA) with a Nitro 2 server, serving the dashboard and managing workers, Traefik and the Rex gateway through the Docker socket. The dashboard is an installable PWA (@docs/ui.md). It must run in a container named `agentor-orchestrator` on `agentor-net` — workers reach it under that name.
- **Traefik** (`agentor-traefik`, `agentor.managed=traefik`): unified reverse proxy for TCP port mappings and HTTP/HTTPS/TCP domain routing (@docs/networking.md). Exists while any port mapping, domain mapping or dashboard subdomain is configured; with `TRAEFIK_MODE=external` never created.
- **Rex gateway** (`agentor-rex`, `agentor.managed=rex`): one ssh endpoint for the Rex terminal app, built from the worker image (@docs/rex.md). Exists while any user has Rex enabled.
- **Workers** (`agentor-worker-<id>`, `agentor.managed=true`): one container per worker from the unified worker image (Ubuntu 24.04, all agent CLIs, tmux, display stack, code-server, Chromium, apps), booted by `/opt/agentor/bin/boot` (@docs/worker.md).

**One orchestrator per Docker daemon**: worker discovery (`agentor.managed=true`), Traefik and the log collector act on every matching container of the daemon. The Rex gateway carries an owner label so another installation never removes it, but a second orchestrator on the same daemon still sees the first one's workers.

## Worker Identity & Naming

Every worker has the base resource shape — `id`, `createdAt`, `updatedAt` — plus the owning `userId`. Only some fields are **persisted** in `workers.json`; the Docker-derived ones (`containerId`, `containerName`, `imageName`, `imageId`) are **discovered at runtime** and exist only on the merged `ContainerInfo` the API returns:

- **`id`** *(persisted)* — an immutable UUID v4 minted server-side (`crypto.randomUUID`); clients never choose it. The WorkerStore key, the `agentor.id` label, the basis for `containerName`, the directory-mode storage leaf, `WORKER_ID` inside the container. **Stable across rebuild and unarchive.** The API identifies workers by it everywhere (`/api/containers/:id`, `/api/archived/:id`). There is no `name` field.
- **`displayName`** *(persisted)* — the editable label shown in the dashboard and as the Rex session name. Free-form, not unique, ≤ 100 chars; defaults to a friendly adjective-animal slug.
- **`containerId`** *(runtime)* — the Docker container id; changes on every rebuild / unarchive. Resolved from `id` (the container carrying `agentor.id=<id>`) when the orchestrator talks to Docker.
- **`containerName`** *(runtime, recomputed as `agentor-worker-<id>`)* — the Docker container name, the prefix of per-worker volumes (`<containerName>-workspace`, `-agents`, `-docker`) and the DNS name Traefik routes to. Routing, log attachment, stale-worker cleanup and mapping reassignment key by it.
- **`imageName`** / **`imageId`** *(runtime)* — read from the container in `sync()`.

No custom `Hostname` is set, so the in-container prompt shows Docker's short container id.

## Worker Settings

The persisted `WorkerRecord` stores only the worker's own settings and foreign keys:

| Field | Tier when edited (`PATCH /api/containers/:id`) |
|---|---|
| `displayName` | live — applied at once, no recreation |
| `sshKeyIds` (owner's SSH keys), `gitSigningKeyId` (one of them or null) | live — persisted, then `agentor ssh-keys sync` in the running worker (@docs/worker.md → SSH Keys) |
| `setupScript`, `initScript` | next start — the boot fetches them live at every start, so a restart or rebuild applies them; no `pendingRebuild` |
| `environmentId`, `repos`, `mounts` | rebuild — baked into the container (`ENVIRONMENT` / `WORKER` JSON, Docker binds); `pendingRebuild` is true while the stored values differ from what the container was built with (reverting an edit clears it; a restart does not) — until the rebuild the worker keeps running its built environment entirely (@docs/environments.md → When changes apply) |
| `sortOrder` | user-defined list position (below) |
| `status`, `pendingRebuild`, `archivedAt`, `importedImage` | state |

Validation lives in `parseWorkerConfigInput` / `applyWorkerSettingsPatch` (`worker-settings.ts`), shared by create, PATCH and the worker-self settings route: the environment must be the default or one owned by the **worker's owner** — for admins too (`environmentUsableBy`; 403), SSH keys must belong to the worker's owner, mounts are admin-only unless `ALLOW_USER_HOST_MOUNTS=true` and validated (`validateMounts`, paths stored normalized), scripts ≤ 64 KiB. Callers inside a worker (worker-self API, platform proxy, worker MCP) can never set mounts or SSH keys (403), and switching the environment from inside needs platform access `owner` (@docs/environments.md).

Normalization: the record never copies the environment's config (limits, network, Docker, env vars, scripts, exposed APIs, platform access) or the git identity — both are resolved live at build time from the `EnvironmentStore` / the owner's profile. It also stores nothing Docker knows. So editing an environment or a profile is picked up on the next rebuild, and there is one source of truth for each piece of config. What a container was **built** with (its environment id, repos, mounts — the baked `ENVIRONMENT` / `WORKER` JSON) is recorded at creation and read back with `docker inspect` after an orchestrator restart (runtime only); it drives `pendingRebuild` and which environment's platform access, exposed APIs and live scripts apply (`getBuiltEnvironmentId`).

**Order**: the worker list is sorted by `sortOrder` (unset last), then `createdAt`. `sortOrder` is **one global number space** across all users. New workers get the global `max + 1` (active and archived); at startup, workers without a value are appended once by creation time; unarchive restores the old position, import appends. `PUT /api/containers/order` (`reorderContainers`, body `{ ids }`) collects the current positions of exactly the listed workers, sorts them and hands them out again in the requested order — the listed workers trade places, every other worker keeps its position — so a user's own list and an admin's merged list stay consistent. Send the ids of the list you show (the dashboard sends the visible, possibly filtered list; a single id moves nothing). A foreign id → 403 (admins may send any owner's ids), a duplicate, unknown or archived id → 400. Archived workers are listed by `archivedAt`, newest first. The Rex gateway mirrors the order into session order (and back, with the user's subset).

**Rebuild** (`POST /api/containers/:id/rebuild`) = archive + unarchive with the latest image and the stored settings: workspace, agent data, DinD volume and mappings survive, `pendingRebuild` clears. A second concurrent rebuild of the same worker → 409. `?async=true` (or body `{ async: true }`) answers 202 at once — required when a worker rebuilds itself through the platform proxy / MCP, because the request's own container goes away (`POST /api/worker-self/rebuild` is always async). The environment is resolved and the image pulled before the old container is removed; if creation still fails, the worker stays listed with `status: 'error'` and an empty `containerId` (stop / restart / tmux calls → 409) until a rebuild succeeds. A container removed outside Agentor (e.g. `docker container prune`) leaves the worker listed the same way; remove / archive treat the missing container as already gone, and a rebuild recreates it. The rebuild builds from one snapshot of the stored settings and re-reads the live entry after each slow step: settings saved meanwhile are kept (and keep `pendingRebuild` when the new container was built without them). An imported worker's per-worker image falls back to the standard image only when its images are gone; any other failure aborts the rebuild / unarchive with the old container intact. `stop` is idempotent (200 for an already stopped container).

**Start registration**: create, rebuild, unarchive and import create the container stopped, register the worker in memory as running, then start it (rolled back on failure), so the boot's first worker-self call already resolves. `sync()` keeps entries that changed after its Docker snapshot was requested, so a list poll can't drop a just-created worker.

## Storage Modes

Auto-detected from how `/data` is mounted (`StorageManager`, `server/utils/storage.ts`, inspects the orchestrator's own container):

| Mode | Mount type | Worker data storage |
|------|-----------|-------------------|
| **Volume** | `agentor-data:/data` | Docker named volumes (`<containerName>-workspace`, `-agents`, `-docker`, `agentor-traefik-certs`) |
| **Directory** | `./data:/data` | per-user subdirectories under the data directory on the host |

Switch modes by changing one line in the compose file. Traefik mounts only the `traefik/` subdirectory read-only (`traefik-config.yml` and the self-signed certs; a volume-mode `Subpath` mount or a host bind) — never the users' data. DinD data (`<containerName>-docker`) and the Rex gateway's `agentor-rex-data` are always named volumes.

### Directory Layout

```
/data/
├── auth.db                         ← better-auth SQLite DB (users, sessions, passkeys, OAuth clients)
├── auth.secret                     ← BETTER_AUTH_SECRET (auto-generated if unset)
├── traefik/                        ← the only part Traefik mounts (read-only, at /data)
│   ├── traefik-config.yml          ← dynamic Traefik config (written by the orchestrator)
│   └── selfsigned-certs/           ← self-signed CA + per-domain wildcards
├── logs/                           ← orchestrator + container logs (NDJSON + rotations)
├── tmp/                            ← export / import scratch space (emptied at startup)
├── traefik-certs/                  ← ACME storage (directory mode)
├── defaults/
│   └── environments.json           ← the default environment (seeded when missing, then admin-edited)
└── users/<userId>/
    ├── workers.json                ← this user's workers (active + archived)
    ├── port-mappings.json
    ├── domain-mappings.json
    ├── environments.json           ← this user's environments
    ├── env-vars.json               ← uniform key/value env var list ({ envVars: [{ key, value }] })
    ├── ssh/authorized_keys         ← the inbound SSH public key (SSH app, Rex logins)
    ├── ssh-keys.json               ← SSH private keys (mode 0600, never bind-mounted)
    ├── rex.json                    ← Rex gateway record { enabled, username, token } (mode 0600)
    ├── usage.json                  ← polled agent usage state
    ├── credentials/                ← agent logins, shared with every worker the user owns
    │   ├── claude.json, antigravity.json   ← bind-mounted at the CLI's path
    │   └── codex/auth.json         ← the directory is mounted; the worker links ~/.codex/auth.json to it
    ├── workspaces/<id>/            ← per-worker workspace (directory mode)
    └── agents/<id>/                ← per-worker agent data (directory mode)
```

The default environment's id is a stable UUID derived from its slug (RFC 4122 v5, `builtInId()` in `built-in-content.ts`), so stored references survive. Seeded `defaults/{capabilities,instructions,init-scripts}.json` from older versions are deleted at startup (users' own copies are left alone, unused).

### Bind String Construction

| Resource | Volume mode | Directory mode |
|----------|------------|----------------|
| Data (Traefik) | `<volumeName>` with `VolumeOptions.Subpath: traefik` → `/data` (ro; or `<dataHostPath>/traefik:/data:ro` when the host path is known) | `<hostPath>/traefik:/data:ro` |
| Worker workspace | `<containerName>-workspace:/workspace` | `<hostPath>/users/<userId>/workspaces/<id>:/workspace` |
| Worker agent data | `<containerName>-agents:/home/agent/.agent-data` | `<hostPath>/users/<userId>/agents/<id>:/home/agent/.agent-data` |
| Worker credentials (`bind`, ×2) | `<dataHostPath>/users/<userId>/credentials/{claude,antigravity}.json:/home/agent/.agent-data/{.claude/.credentials.json,.gemini/antigravity-cli/antigravity-oauth-token}` | same; the mountpoints are pre-created so Docker Desktop's virtiofs accepts the nested file bind |
| Worker credentials (`link`: Codex) | `<dataHostPath>/users/<userId>/credentials/codex:/home/agent/.agent-credentials/codex` (writable directory; the worker keeps `~/.codex/auth.json` a symlink into it) | same |
| Worker inbound SSH key | `<dataHostPath>/users/<userId>/ssh/authorized_keys:/home/agent/.ssh/authorized_keys:ro` | same |
| Worker runtime dir | tmpfs `/run/agentor` (`rw,nosuid,nodev,mode=0755`) | same |
| Worker DinD | `<containerName>-docker:/var/lib/docker` | same (always a named volume) |
| Traefik certs | `agentor-traefik-certs:/letsencrypt` | `<hostPath>/traefik-certs:/letsencrypt` |
| Rex gateway | `agentor-rex-data:/var/lib/agentor-rex` | same (always a named volume) |

`<dataHostPath>` is resolved at startup via Docker self-inspection. Only the worker owner's files are bind-mounted into a worker. Credential and `authorized_keys` files stay 0644 — 0600 breaks reads across the bind mount.

### Cleanup

| Operation | Volume mode | Directory mode |
|-----------|------------|----------------|
| Remove workspace | `docker volume rm <containerName>-workspace` | `rm -rf /data/users/<userId>/workspaces/<id>/` |
| Remove agent data | `docker volume rm <containerName>-agents` | `rm -rf /data/users/<userId>/agents/<id>/` |
| Remove DinD | `docker volume rm <containerName>-docker` | same |
| Remove user data (user deleted) | `rm -rf /data/users/<userId>/` | same |

The orphan sweeper (`server/utils/orphan-sweeper.ts`, at startup and every 10 minutes; also right after `DELETE /api/users/:id`, which waits for it) first removes a deleted user's workers — active and archived: containers, volumes / directory-mode data, imported images, port / domain mappings (then reconciles Traefik) — then drops the user from every per-user store (incl. SSH keys and the Rex record — removing their gateway account) and removes `/data/users/<userId>/`. Sweeps never overlap, and nothing is swept while the auth database has no users at all.

## Worker State & Persistence

| State | Container | Workspace + Agent data + DinD | Port/Domain Mappings | WorkerStore |
|-------|-----------|---------------------------|----------------------|-------------|
| **running** | Running | Mounted | Active | `active` |
| **stopped** | Stopped | Mounted | Preserved (idle) | `active` |
| **error** | Missing (failed rebuild, or removed outside Agentor) | Kept | Preserved (idle) | `active` |
| **archived** | Removed | Kept on disk | Preserved (idle) | `archived` |
| **deleted** | Removed | Removed | Removed | Removed |

Mappings are keyed by the stable `containerName`, so they survive stop/restart, archive/unarchive and rebuild; Traefik picks up a recreated container by DNS. They are only removed on permanent delete (`cleanupWorkerMappings` in `ContainerManager.remove()` / `deleteArchived()`). Everything outside `/workspace`, the agent data and the DinD volume is lost on rebuild — which is why workers persist their project setup in their setup / init scripts (@docs/worker.md).

### Export / Import

A worker can be **exported** to a single portable `.tar` bundle (`ContainerManager.exportWorker`) — `manifest.json` (the worker's portable config — display name, repos, mounts, setup and init script; not its SSH key attachments or list position — plus the embedded environment definition and its port/domain mappings), `workspace.tar.gz`, `agents.tar.gz` (without the secrets in `EXPORT_SECRET_PATHS.agents`: agent logins, the VS Code tunnel login, the SSH app's host keys; the agents' MCP URLs with the worker token are redacted), and optionally `rootfs.tar.gz` (a `docker export` of the container filesystem without `EXPORT_SECRET_PATHS.rootfs`: `/run/agentor`, `/opt/agentor`, `/tmp`, `/home/agent/.agent-credentials`, the gh / glab / Docker credential stores). **Import** (`ContainerManager.importWorker`) validates the whole bundle first (settings, mounts, scripts and the embedded environment through `parseEnvironmentInput`; an invalid bundle → 400; repos on providers this server lacks are dropped), restores it as a brand-new worker (fresh UUID): it resolves/recreates the environment (normalized — old bundles carry removed fields; Docker-in-Docker and mounts follow the importer's permissions), `docker import`s the rootfs as a per-worker base image (`agentor-import-<id>:base`) and derives the image the worker runs (`:latest` — the base plus the current worker image's `/opt/agentor`, `bin/install-hooks` and image config; falls back to the standard image on failure), creates the container stopped, restores the two volumes via `putArchive`, registers and starts it, and recreates the mappings with the create routes' checks. A failed import removes everything it created (environment, images, container, volumes, record). A worker restored with a captured filesystem stores its per-worker image reference in `WorkerRecord.importedImage` (the one Docker-image field that *is* persisted, since it is a per-worker config choice, not discoverable from a label) — re-derived from the base on rebuild/unarchive when the worker image changed, and removed (both tags) on permanent delete. Workers cannot export or import (worker policy). See @docs/production.md for the full flow.

### WorkerStore

`WorkerStore` (`server/utils/worker-store.ts`) extends `UserScopedJsonStore<string, WorkerRecord>` (`server/utils/user-scoped-store.ts`): it scans `users/*/workers.json` on init and keeps `Map<userId, Map<id, WorkerRecord>>`; each user's file is written independently (atomic writes; `UserScopedJsonStore` supports a file mode, used for `ssh-keys.json`). `list()` is a flat view, `listForUser(userId)` one user's, `findById(id)` one worker.

On startup the worker store loads **before** the first Docker sync, so every running worker has its owner from the first request on. `ContainerManager.reconcileWorkers()` then matches Docker containers carrying `agentor.id` to their records (never writing Docker data back), marks active workers whose containers are gone as archived, and saves nothing for an ownerless container.

### Docker Labels

| Container | Labels |
|---|---|
| worker | `agentor.managed=true`, `agentor.id=<worker uuid>` — deliberately minimal; owner and config live in the `WorkerRecord` |
| Traefik | `agentor.managed=traefik` |
| Rex gateway | `agentor.managed=rex`, `agentor.rex.config=<hash>`, `agentor.rex.owner=<hash>` (network `agentor-rex-net` is labelled too) |
| derived import image | the worker image id it was derived from |

Docker labels are the runtime source of truth for active containers (`sync()` lists `agentor.managed=true`, reads `agentor.id` and looks the record up); the WorkerStore is the persistent source of truth for archived workers.

## SSH Keys (data model)

Two kinds, both per user: the **inbound public key** (`users/<id>/ssh/authorized_keys`, `GET/PUT /api/account/ssh-key`) for logins into workers (SSH app) and the Rex gateway; and **private keys** (`SshKeyStore`, `users/<id>/ssh-keys.json`, `SshKeyRecord { id, userId, name, publicKey, privateKey, fingerprint, keyType, createdAt, updatedAt }`) that users attach to workers for git commit signing and ssh to other servers. Account routes only return `SshKeyInfo` (the record without `privateKey`); generation and import (OpenSSH `openssh-key-v1` encoding in TypeScript, `ssh-key-format.ts`) are verified byte-for-byte against `ssh-keygen`. Details in @docs/worker.md → SSH Keys.
