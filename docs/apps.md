# Modular App System

Apps are services started on demand inside a worker. They are defined in `orchestrator/server/utils/apps.ts` (`APP_REGISTRY`); each app type has a `manage.sh` in `worker/agentor/apps/<id>/` (`/opt/agentor/apps/<id>/manage.sh` in the image) that implements a small shell interface — `start <id> <port> [extraArgs…]`, `stop <id>`, `list` — and emits NDJSON on stdout. The orchestrator runs it via `docker exec` (`DockerService.execAppManage`) behind the generic `/api/containers/:id/apps/*` endpoints (MCP tools `list_all_apps`, `start_app_instance`, `stop_app_instance`, …). Apps are not started by the boot; the Apps pane (or the API) starts them.

## `AppType` fields

Every entry in `APP_REGISTRY` has:

- **`id`**, **`displayName`**, **`description`** — registry identity.
- **`ports: AppPort[]`** — zero or more port-range definitions. Entry `0` drives the port selector / label in the UI. For apps with `fixedInternalPort` the range is collapsed to a single port.
- **`maxInstances`** — upper bound for non-singleton apps (e.g. chromium caps at 10). Ignored when `singleton: true`.
- **`manageScript`** — path relative to `/opt/agentor/apps/` inside the worker.
- **`singleton?: boolean`** — only one instance can run; the instance id is always the app-type id (`'vscode'`, `'ssh'`) so restarts reuse the same row + port mapping. Starting while one is running returns HTTP **409**.
- **`fixedInternalPort?: number`** — when set, the orchestrator skips the port-range scan and always passes this port to `manage.sh start`. Used by the SSH app (port 22).
- **`autoPortMapping?: { type, externalPortStart, externalPortEnd }`** — when set, starting the app also allocates a port mapping in `[externalPortStart, externalPortEnd]` and writes it to the port-mapping store with `appType` + `instanceId`. A matching `(containerName, appType, instanceId)` mapping is reused, so the external port stays stable across stop/start/restart/rebuild. The mapping goes through the strict Traefik reconcile; a candidate port that can't be bound is dropped and the next free one tried (@docs/networking.md → Reconcile Robustness).

## `manage.sh` interface

Every script implements the same CLI. Stdout is NDJSON (one JSON object per line); a non-zero exit code plus an `{"status":"error","message":"…"}` line signal failure. Shared helpers (`emit_err`, `is_running`, `kill_pid_graceful`, …) are in `apps/lib.sh`.

```
manage.sh start <id> <port> [extra args…]   # emit {"id","port","status":"running", …}
manage.sh stop  <id>                        # emit {"id","status":"stopped"} (idempotent)
manage.sh list                              # emit zero or more {"id","port","status", …} lines
```

Optional per-app fields on `list`:

- `machineName` (vscode) — the Microsoft tunnel machine name once connected.
- `authUrl`, `authCode` (vscode) — shown while the tunnel is in `auth_required` state.
- `externalPort` (populated server-side from the port-mapping store, not by manage.sh).

App processes mirror their output to the container log with a service tag (`[chromium-<id>]`, `[socks5-<id>]`, `[vscode-tunnel]`, `[sshd]`) so the centralized log can tell them apart.

## Current Apps

| id | Kind | Internal port | Auto port mapping | Extra args |
|----|------|---------------|-------------------|------------|
| `chromium` | multi (max 10) | 9222–9322 (CDP) | — | — |
| `socks5`   | multi (max 10) | 1080–1180 (microsocks) | — | — |
| `vscode`   | singleton      | — (`0`)   | — | Microsoft tunnel name (userId-prefixed, ≤ 20 chars) |
| `ssh`      | singleton      | 22 (fixed) | ext 22000–22999 (`type: external`) | — |

The Apps pane renders specialised rows for `vscode` (`VsCodeAppRow.vue`: GitHub device-code auth, machine name) and `ssh` (`SshAppRow.vue`: the `ssh agent@<host> -p <port>` command, missing-key warning).

**Residual risk — CDP and SOCKS5 have no authentication.** Chromium's DevTools port and microsocks listen on `0.0.0.0` inside the worker (a port mapping targets the worker's address), and every worker of every user shares the `agentor-net` bridge. Unlike code-server and noVNC, which sit behind the token-checking service gate (@docs/authentication.md → Service Gate), another worker can drive a running Chromium instance — including the sessions it is logged into — or relay traffic through the proxy, which then originates from this worker's address (the worker token keeps such traffic from passing as this worker on the worker-self API). Run these apps only while needed, and not in workers whose browser sessions matter on a multi-user instance. The SSH app accepts only the owner's public key.

## Adding a New App

1. Add an entry to `APP_REGISTRY` in `orchestrator/server/utils/apps.ts`.
2. Create `worker/agentor/apps/<id>/manage.sh` implementing the NDJSON interface above (source `../lib.sh`).
3. Install any binaries in `worker/Dockerfile`.
4. (Optional) Add a specialised row component in `orchestrator/app/components/` and dispatch it from `AppsPane.vue` (`rowComponentFor`).
5. (Optional) Register the app's outbound domains in `orchestrator/server/utils/agent-config.ts` so the network firewall allowlist covers them in restricted modes.
6. Mention it in the platform guide (`orchestrator/server/platform/agentor-skill.md` → Apps) so agents know about it.

## VS Code tunnel details

`code tunnel --accept-server-license-terms --name <name>`; the GitHub device-code login persists per worker in the agent-data volume (`~/.vscode` is symlinked into `~/.agent-data`), so it survives restarts, rebuilds and archive/unarchive — stopping and starting the app does not require a new login.

## SSH app details

- `openssh-server` with `PubkeyAuthentication yes`, `PasswordAuthentication no`, `StrictModes no` (bind-mount file ownership is irrelevant), `AllowUsers agent` (`/etc/ssh/sshd_config.d/10-agentor.conf`). Logins get the same environment as tmux windows (the env loader in `/etc/profile.d` and `/etc/bash.bashrc`, @docs/worker.md → Environment).
- The image ships **no host keys**: they are generated on the first start of the app in a worker and kept in its agent-data volume (`~/.agent-data/.agentor/ssh-host-keys`), so a rebuild keeps them and clients see no host-key warning.
- `authorized_keys` is the worker owner's inbound key from **Account → SSH** (`GET`/`PUT /api/account/ssh-key`, stored at `<DATA_DIR>/users/<userId>/ssh/authorized_keys`, not an env var), bind-mounted read-only at `/home/agent/.ssh/authorized_keys` — a key update is visible to every running SSH instance immediately. The same key logs in to the [Rex gateway](rex.md).
- The port mapping is created on Start (type `external`, external port in `22000–22999`) and kept across stop/start/rebuild/archive/unarchive; it is removed only when the worker is permanently deleted (or by hand in the Ports panel).
- For one terminal endpoint across all workers (tabs per tmux window) use the Rex gateway instead of per-worker SSH.
