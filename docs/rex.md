# Rex Terminal Gateway

[Rex](https://www.superlogical.com/rex) is a terminal app (macOS, iOS/iPadOS, Linux CLI) whose sessions live in a Rex server that clients reach over ssh. Agentor runs **one ssh endpoint** for it, the Rex gateway: after a user turns Rex on, every one of their workers shows up in Rex as a **session** and every tmux window of a worker as a **tab**. Typing in a tab types into the worker's tmux window, exactly like the dashboard terminal.

```
Rex app (Mac / iPhone)
   │  ssh -T … rex server status --json          (find the account's Rex server socket)
   │  ssh -N -L <local.sock>:<server.sock>       (Rex's transport: a Unix-socket forward)
   ▼
agentor-rex  (worker image, User root, network agentor-rex-net, port REX_GATEWAY_PORT → 22)
   sshd ── account "alice" (passwd shell agentor-rex-shell) ── alice's own Rex server
                                                                  │ one session per worker,
                                                                  │ one tab per tmux window
                                                                  ▼
            tab process: /opt/agentor/bin/agentor-attach <workerId> <@N>
                                                                  │ WebSocket, token auth
                                                                  ▼
agentor-orchestrator  /ws/rex/attach/<workerId>/<@N>  ──docker exec──▶  worker tmux window @N
        ▲
        │ docker exec agentor-rex …  (RexGatewayManager: ensure-user, rex-as <u> api call …,
        │                             rex-as <u> events --all --json)
        └── mirrors workers/windows into each user's Rex server and Rex changes back into tmux
```

Code: `orchestrator/server/utils/rex-gateway.ts` (`RexGatewayManager`, one `UserSync` per enabled user), `rex-store.ts` (per-user records), `rex-attach.ts` (attach WebSocket), `routes/ws/rex/attach/[workerId]/[windowId].ts`, `api/rex-gateway/windows.post.ts`, `api/account/rex.{get,put}.ts`; gateway side `worker/agentor/rex-gateway/` (→ `/opt/agentor/rex-gateway/` in the image) and `worker/agentor/bin/agentor-attach`.

## Connecting from Rex

1. Save an SSH public key in **Account → SSH** (the inbound key, the same one the worker SSH app uses). The gateway only accepts key logins; without a key the Rex section warns.
2. Turn on **Account → Rex**. It shows the user's address, `ssh://<username>@<host>:<port>`, and the command to add it.
3. In Rex for Mac choose **Add Remote Host…** and enter that address, or run `rex hosts add agentor ssh://<username>@<host>:<port>` (`agentor` is just the host's label in Rex). Rex's ssh uses the Mac's SSH agent (Rex → Settings → Remote Hosts → SSH), so the matching private key must be in it.

The host and port must be reachable from the Mac: the gateway publishes its sshd on `REX_GATEWAY_PORT` on all host interfaces, and `REX_GATEWAY_HOST` must resolve to the Docker host. Host keys live in the gateway's volume, so recreating the gateway (image update, config change) never triggers a host-key warning in Rex.

API: `GET /api/account/rex` (`getAccountRex`) → `{ available, enabled, username, host, port, sshUrl, hasSshKey, gatewayStatus, message? }`, `PUT /api/account/rex` `{ enabled }` (`updateAccountRex`; 409 when `REX_GATEWAY=off`, waits up to 20 s each for the gateway and the first sync). Both are account routes, so workers cannot call them.

## Configuration

Orchestrator env vars (documented in `.env.example`): `REX_GATEWAY` (`auto` runs the gateway while at least one user has Rex enabled, `off` never), `REX_GATEWAY_PORT` (host port), `REX_GATEWAY_HOST` (host shown in the `ssh://` URL; defaults to the public URL's host) and `REX_GATEWAY_EGRESS` (`local` / `any`, see below). Invalid values fail startup. System Settings → **Rex Gateway** shows the effective values, the gateway status and the enabled users.

## Gateway container

| | |
|---|---|
| Name / labels | `agentor-rex`; `agentor.managed=rex` (never `true`, so worker discovery, worker-self IP lookup and Traefik ignore it), `agentor.rex.config` (hash of image, port, egress), `agentor.rex.owner` (hash of the installation's data path) |
| Image | the worker image (`WORKER_IMAGE_PREFIX` + `WORKER_IMAGE`), `User: root`, entrypoint `/opt/agentor/rex-gateway/entrypoint.sh`, healthcheck `/opt/agentor/rex-gateway/healthcheck` (the image's own tmux healthcheck does not apply) |
| Runtime | `Init: true`, `no-new-privileges`, `unless-stopped`; `CAP_NET_ADMIN` only with egress `local`; env `AGENTOR_REX_ORCHESTRATOR_PORT` (the port egress allows) |
| Network | only `agentor-rex-net`. The orchestrator connects **itself** to that network with the alias `agentor-orchestrator` (and leaves it again when no gateway is wanted). The gateway is never on `agentor-net`: its accounts are shells and must not reach workers' services. During an orchestrator self-update the replacement container is created on its primary network only and the other networks are connected before the swap — Docker < 25 refuses to create a container on several networks (@docs/production.md) |
| Volume | `agentor-rex-data` at `/var/lib/agentor-rex` (always a named volume): `ssh/` host keys, `home/<user>` account homes, `users.json` registry |
| Port | container port 22 published on `0.0.0.0:REX_GATEWAY_PORT` (not through Traefik) |
| Logs | collected with log source `rex` |

**Lifecycle** (`RexGatewayManager`, checked every 15 s and on every enable/disable): the container exists while `REX_GATEWAY` is `auto` and at least one user has Rex enabled and is not banned; it is recreated when the worker image id, the port, the egress mode or the container spec version (`CONTAINER_SPEC_VERSION`) changes (so a worker image update reaches it within a tick), and removed when no user has Rex enabled. A failed start (typically the host port is taken) removes the half-created container and reports `error` with a message. After every new container the accounts no enabled user owns are pruned from the registry. The owner label stops one installation from removing another's gateway on a shared Docker daemon: a foreign `agentor-rex` is reported as an error (`docker rm -f agentor-rex` to take it over), never touched.

**Entrypoint** (`rex-gateway/entrypoint.sh`): generates the host keys once (kept in the volume), recreates the accounts listed in `users.json` (`/etc/passwd` does not survive a recreate) and restarts their Rex servers, installs the egress rules (re-applying the last orchestrator address pushed, else whatever `agentor-orchestrator` resolves to), starts a watchdog (`AGENTOR_REX_WATCHDOG_INTERVAL`, default 15 s) that restarts crashed Rex servers, then runs sshd in the foreground with all output on stdout. Every user process starts with a clean environment (`env -i`).

**Egress** (`REX_GATEWAY_EGRESS` → container env `AGENTOR_REX_EGRESS`): `local` (default) lets gateway accounts reach only **Docker's DNS (`127.0.0.11`) and the orchestrator's own address on its port** (TCP 3000). Everything else is rejected — the rest of `agentor-rex-net`, the Docker host behind the bridge gateway, other accounts' loopback services, IPv6 — so an `ssh -L` to anything else fails too. Rex clients can dial arbitrary host:port through a Rex server's tunnel blocks, so without this an account could reach anything the Docker host can. The rules are replaced in one `iptables-restore` transaction. The orchestrator pushes its current address with the root script `rex-gateway/egress <ip> <port>` whenever its address or the gateway container changes; the gateway keeps it in `/run/agentor-rex-egress` and re-applies it after a restart. `any` leaves egress unrestricted.

### sshd

`rex-gateway/sshd_config`, started with `sshd -f` (the worker image's `sshd_config.d/` for the SSH app is never read):

- key-only: `AuthenticationMethods publickey`, `AuthorizedKeysFile .ssh/authorized_keys`, no passwords, `PermitRootLogin no`, `UsePAM no`, `StrictModes yes`
- `AllowGroups agentor-rex` — only gateway accounts; `agent` and `root` are refused
- **`AllowTcpForwarding local`** + `AllowStreamLocalForwarding local`: Rex's transport is a Unix-socket `-L` forward, and OpenSSH applies `AllowTcpForwarding no` (and any `PermitOpen` list) to Unix-socket channels too, so `no` breaks every Rex connection ("request to connect to path … denied"). Local TCP forwards grant nothing an account's shell can't already do; the network design and the egress rules are the real limit
- no remote forwards (`GatewayPorts no`, `PermitListen none`), `X11Forwarding no`, `AllowAgentForwarding no`, `PermitTunnel no`, no sftp
- `PermitUserEnvironment no`, `PermitUserRC no`, no `AcceptEnv` (macOS's `LC_CTYPE=UTF-8` is rejected by Linux)
- `SetEnv REX_AUTOSTART=0`: Rex's status probe must never autostart a personal server with default flags (session restore on, 64-session limit)
- `MaxSessions 32` (Rex multiplexes the probe and forwards over one ControlMaster connection)

## Per-user accounts

`RexStore` keeps `<DATA_DIR>/users/<userId>/rex.json` (mode 0600): `{ enabled, username, token, createdAt, updatedAt }`. Every store change (enable, disable, username reassignment, removal) runs on one global queue, so two users enabling at once can never get the same free username.

**Bans**: a banned user (better-auth ban, read from the auth database; an expired ban no longer counts) is treated as having Rex off — the attach socket closes with 4403 and `POST /api/rex-gateway/windows` answers 403, and the next sync (≤ 15 s) removes the account; when no other user is active the gateway first prunes its registry, then the container goes away. Unbanning restores the account while Rex is still enabled. A deleted user → 401 / 4401.

- **Username**: derived from the email's local part (lower-cased, other characters folded to `-`, `[a-z][a-z0-9_-]{0,30}`), never a system or reserved name (`root`, `agent`, `rex`, `agentor`, …) and never another user's (digit suffix). Kept across disable / re-enable. If the gateway refuses it (exit 65: an existing system account), a new one is picked.
- **Token**: 32 random bytes, base64url; compared in constant time; a new one on every enable. It authenticates the account's calls back to the orchestrator and is never logged.

**Provisioning** (`docker exec agentor-rex /opt/agentor/rex-gateway/ensure-user <username>`, idempotent, as root): the input `{ authorizedKeys, token, orchestratorUrl, owner }` travels in an environment variable of the root exec (not argv, which every account can read). `owner` (the Agentor user id) is stored in `users.json`: a username registered to a **different** owner is wiped first — account, home, processes, temp files — and created fresh, so a stale account can never be inherited by another user; entries without an owner are adopted. A leftover gateway account (passwd entry with a gateway uid and group `agentor-rex` but no registry entry) is recreated; a name taken by an image account still exits 65. It creates the Unix account (uid from 20001, gid 20000 `agentor-rex`, both kept stable in `users.json`; home `/var/lib/agentor-rex/home/<user>`; password `*`; passwd shell `agentor-rex-shell`), writes `~/.ssh/authorized_keys` (the user's inbound SSH key), `~/.config/agentor/token` and `~/.config/agentor/orchestrator-url` — as the user, mode 0600, so a planted symlink can't redirect them — and starts the account's own Rex server (`rex server start --restore=false --max-sessions 0 --max-windows 0 --max-blocks 0`). Exit codes: 64 bad input, 65 name is a system account, 70 account setup failed, 71 Rex server did not start, 75 lock timeout. The manager re-runs it whenever the container, the SSH key, the token or the username changes, so a key change in Account → SSH reaches the gateway within seconds (extra keys a user adds to their own `authorized_keys` are overwritten then).

`remove-user <username>` (on disable, a ban, user delete via the orphan sweeper, or prune) — `rexgw_delete_account` in `lib.sh` — first locks the account (password `!`, no new ssh logins), stops its Rex server, kills its processes until none are left, then runs `userdel` and deletes the home and the account's files in `/tmp`, `/var/tmp` and `/dev/shm`. The registry entry goes only after the account is gone; a failure exits 70 and the orchestrator retries, so a lingering account never forces a username change. `rex-as <username> <rex args…>` runs `rex` as the account with a clean environment (exit 67: unknown user) and restarts a dead server once before retrying (never for `events` / `server`, so a dead `events` stream still means "resync").

One Rex server per account isolates users completely: anyone who can open a Rex server's socket can start programs as its account.

## Sync model

The orchestrator owns the mirror. Desired state per enabled user: their non-archived workers in worker order (`sortOrder`) and, for every running worker, its tmux windows (`TmuxWindow.id` = `@N`).

| Agentor | Rex |
|---|---|
| running / creating / stopped worker | one session, label = `displayName`, order = the user's worker order |
| tmux window of a running worker | one tab (window label = tmux name), block label `agentor:<workerId>:<@N>`, command `["/opt/agentor/bin/agentor-attach", workerId, "@N"]`, `shell: none`, `TERM=xterm-256color` |
| stopped worker | one placeholder tab, block label `agentor:<workerId>:stopped`, running `rex-gateway/placeholder` (the display name goes in its env, not argv); its text follows the worker state (stopped, starting, error, removing). Sessions are created with this tab (`session.create` with `initial_windows`), which the next phase swaps for the real tabs, so a session never exists empty or unlabelled |
| archived / deleted worker | session destroyed |

- **Mapping lives in Rex**: block labels are the only durable metadata Rex keeps, so the mapping is rebuilt from a snapshot on every pass — after orchestrator restarts and Rex server restarts too. Splits are mapped per block, detached (undo-held) blocks count as present.
- **Reconcile**: every 5 s per user and on worker events (create, stop, restart, settings, rename, reorder, archive, rebuild, unarchive, import, remove, tmux window create/rename/kill; 200 ms debounce), serialized per user, backing off up to 60 s on errors. One exec takes the snapshot (the server's `instance_id`, `ls`, `session.view` + `session.list_blocks` per session); the changes go out in one batched exec of `rex api call`s (arguments on stdin, batches ≤ 96 KiB because Linux caps one environment string at 128 KiB). A new `instance_id` means the Rex server restarted and lost its sessions: the mapping is reset and everything is recreated. Tab labels follow tmux names only when tmux changed.
- **Rex → Agentor** (one `rex-as <u> events --all --json` exec per user; a stale stream from an earlier orchestrator process is killed first): closing a mapped tab or pane kills its tmux window after 750 ms (so destroying a whole session in Rex, which closes every window, leaves the windows alone; the session comes back on the next pass) — never window 0, whose tab simply reopens. **A tab whose program ended is not a user close**: Rex emits `child_exited` before the close when a tab's process exits (and never on a user close), so such a close leaves the tmux window alone and the reconcile reopens the tab, backing off 2 s → 60 s if it keeps exiting. Dead tabs (still open after an exit) are closed and replaced — found from these events, plus one `com.superlogical.terminal.process` check after a restart or an event-stream gap. Renaming a tab renames the tmux window (sanitized to `[A-Za-z0-9_-]`). Moving a session reorders the user's workers (`reorder` with the user's subset — positions are global, @docs/architecture.md). Echoes of the manager's own changes are ignored: each `session.move` it pushed is matched by its (session, before) pair for 10 s, so a move the user makes right after a dashboard reorder is kept. Renaming a session is reverted to the worker's display name; tab order inside a session is not enforced.
- Every kill / rename / reorder checks that the worker belongs to that user first.
- **Unknown ≠ empty**: `listWorkerWindows()` returns `null` when a worker's windows are unknown (exec error, timeout, a tmux error other than "not ready") and `[]` only when tmux really has no server or session. Unknown means: tabs are left alone, a kill or rename is retried (up to 3 times), and the attach socket closes with 1011 (retry) instead of 4404.
- **Startup**: until the Rex store and the worker list are loaded the gateway routes answer 503 (attach: close 1013), and the account shell waits up to 45 s through 503s or an unreachable orchestrator before falling back to a plain shell. Concurrent calls share one gateway-address lookup (at most one per second).

### User-opened tabs

Rex starts a tab or split the user opens with the account's **passwd shell**, `agentor-rex-shell`:

- non-interactive (`-c …`: Rex's ssh status probe, its shell probe, `-lc` command wrappers) → `exec bash` with the same arguments; before the status probe a dead Rex server is restarted
- interactive inside a worker's session (`REX_BLOCK` set, the session's other blocks carry exactly one `agentor:<workerId>:…` id) → `POST /api/rex-gateway/windows` `{ workerId, blockId }` with the account token (passed to curl through a file descriptor). The orchestrator creates a tmux window and records a claim for 15 s so the reconcile does not open a second tab for it; it answers `201 { id: '@N', index, name }`. The shell relabels its block `agentor:<workerId>:@N`, renames the Rex window when the block is alone in it, and `exec`s `agentor-attach`
- anything else (non-worker session, stopped worker, any error, a plain `ssh` login) → a normal login bash

`POST /api/rex-gateway/windows` (tag Internal, `x-mcp: false`; `/api/rex-gateway/` is in the auth middleware's public prefixes and authenticates itself): needs the gateway container's address on `agentor-rex-net` (from the socket, never headers) **and** a Rex-enabled user's token; 401 bad token, 400 bad body, 403 from anywhere else (host, workers — the worker policy also denies `/api/rex-gateway/**`), 404 unknown or foreign worker.

## Attach protocol

`agentor-attach <workerId> <@N>` (Node, global `WebSocket`) connects to `ws://agentor-orchestrator:3000/ws/rex/attach/<workerId>/<@N>?token=<token>` (token from `~/.config/agentor/token`; `%40N` is accepted too).

- **Client**: puts the tty in raw mode with `stty raw -echo -iexten` (Node's `setRawMode` keeps ONLCR); sends input only as **binary** frames, and JSON control as **text** frames: `{"type":"resize","cols":N,"rows":N}` on open, after the first output and on SIGWINCH (50 ms debounce — the server tolerates duplicates). Input typed before the first output is held back and then sent; input typed while waiting to reconnect is dropped. SIGHUP / SIGTERM close with 1000 `client exit`; the tty is restored on exit.
- **Server** (`rex-attach.ts`): authenticates the token of a Rex-enabled user **and** the gateway's source address, checks the worker belongs to that user, then runs one TTY exec per connection: a per-tab tmux session that only `link-window`s `main:@N`, with `destroy-unattached on`, `prefix None` / `prefix2 None` (so `Ctrl+B c` can't create windows Agentor never sees) and `TERM` / `COLORTERM` set (`DockerService.execAttachTmuxWindowPinned`). Killing the window destroys that session, the client exits and Rex closes the tab; closing the tab only removes the per-tab session.

| Close code | Meaning | Client |
|---|---|---|
| 4400 | malformed URL | keeps the message on screen, retries every 30–60 s |
| 4401 | bad or revoked token (or deleted user) | same; re-reads the token before each attempt |
| 4403 | not from the gateway, not the user's worker, or a banned user | same |
| 4404 | worker not running, unknown, or window gone | exits 0 → Rex closes the tab |
| 1013 | orchestrator still starting | reconnects quickly |
| 1011 / 1000 / network errors | attach failed, the windows could not be listed, or the attach ended while the window may still exist | reconnects with backoff |

The client exits only on 4404 (and with 64 on a usage error); missing config files also mean "message + slow retry", so a tab never turns into a dead shell.

## Limitations

- **Rex is a preview release** (tested with 1.0.0-preview, API revision 31). The worker image installs the latest binary at build time (`--tarball`, preview channel fallback); an API change can break the sync. `rex version` (not `--version`) prints it.
- **Mac app details not verified live**: whether Cmd+T always goes through the account shell (the flow was tested with `session.new_window` on the account shell), and pane closes held for undo, which only send `block_closed` about a minute later — the tmux window then dies late. Closing a whole window is handled at once.
- **Sessions are not restored**: a restarted Rex server (`--restore=false`) starts empty; the next pass recreates everything (restored tabs would come back as plain shells running the wrapper).
- **`@N` is only stable within one tmux server**: after a worker restart or rebuild the same id can name another window; the reconcile remaps from the fresh window list.
- **Isolation between accounts**: no `hidepid` (it needs `CAP_SYS_ADMIN`, which the gateway does not get), so gateway accounts can list each other's processes (the `agentor-attach` argv shows worker ids; `/proc/<pid>/environ` and the token files are protected). The token is visible in the `ensure-user` exec's environment to holders of the Docker socket only.
- Killing a stale event stream with `pkill` also ends a `rex events` the user runs in their own gateway shell.
- **Cost**: every 5 s per Rex user, one snapshot exec in the gateway plus one `tmux list-windows` exec per running worker.
- **One orchestrator per Docker daemon** is still assumed by worker discovery, Traefik and the log collector; the gateway's owner label only protects the gateway itself. Orchestrator images built before that label existed delete any `agentor-rex` on the same daemon.
