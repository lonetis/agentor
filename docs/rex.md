# Rex Terminal Gateway

[Rex](https://www.superlogical.com/rex) is a terminal app (macOS, iOS/iPadOS, Linux CLI) whose sessions live in a Rex server that clients reach over ssh or a network listener. Agentor runs the Rex gateway: one container holding a Rex server per user (a personal server of the user's gateway account, named after their Agentor username). Every one of the user's workers shows up in Rex as a **session** and every tmux window of a worker as a **tab**; typing in a tab types into the worker's tmux window, exactly like the dashboard terminal; a session the user creates in Rex becomes a new worker. Users reach their server over **SSH** (one ssh endpoint for everyone) and/or over **Tailscale** (their server joins their own tailnet with Rex's built-in Tailscale) — each switched on separately.

```
Rex app (Mac / iPhone)
   │  SSH:       ssh -T … rex server status --json  +  ssh -N -L <local.sock>:<server.sock>
   │  Tailscale: https://<device>.<tailnet>.ts.net  (the server is a tailnet device itself)
   ▼
agentor-rex  (worker image, User root, network agentor-rex-net, port REX_GATEWAY_PORT → 22)
   sshd ── account "alice" (passwd shell agentor-rex-shell) ── alice's own Rex server
                                                  (built-in Tailscale: device in alice's tailnet)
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

Code: `orchestrator/server/utils/rex-gateway.ts` (`RexGatewayManager`, one `UserSync` per user with Rex access), `rex-store.ts` (per-user records), `rex-attach.ts` (attach WebSocket), `routes/ws/rex/attach/[workerId]/[windowId].ts`, `api/rex-gateway/{windows,sessions}.post.ts`, `api/account/rex.{get,put}.ts`, `api/account/rex/tailscale/logout.post.ts`; gateway side `worker/agentor/rex-gateway/` (→ `/opt/agentor/rex-gateway/` in the image) and `worker/agentor/bin/agentor-attach`.

### Official Rex server modes vs. the gateway

Rex ships three server modes (Rex docs → Linux → Server Modes) and several listeners (→ Remote Access). The gateway uses the official pieces where they fit:

| Rex feature | Used? | Why |
|---|---|---|
| **Personal server** per account, reached over **SSH** (Rex's recommended setup) | yes | every gateway account runs exactly that: `ssh://<username>@host` finds the account's personal server |
| **Built-in Tailscale** (`--tailscale`, `rex server tailscale on/off/login/logout/rename`) | yes | Tailscale access: each user's server is its own device in the user's own tailnet; only the login that signed it in may connect — no shared tailscaled, no accounts file |
| `rex server start` flags (`--restore=false`, limits off) | yes | the orchestrator owns the sessions; restored tabs would come back as plain shells |
| **Login server** (root, maps Tailscale / peer identities to accounts through `/etc/rex/accounts.jsonc`, PAM) | no | it adds nothing over SSH (Rex's SSH transport targets personal servers), needs one tailnet shared by all users plus a mapping Agentor would have to keep in sync, and starts account servers with default flags — the per-user built-in Tailscale gives the same isolation per user |
| **Shared server** (one `rex` account for a group) | no | every user would see and type into every other user's sessions |
| `rex server install` (systemd) | no | the container has no systemd; the gateway's entrypoint + watchdog keep the servers running |
| Session restore / Program Resume | no | sessions are rebuilt from Agentor state on every pass |

What stays custom is what Rex has no notion of: one Unix account per Agentor user with an owner check (`ensure-user`, `rename-user`, `remove-user`), the egress rules, the session/tab mirror with its block labels, the tab program (`agentor-attach`) and the worker creation for new sessions.

## Connecting from Rex

Account → Rex shows the user's gateway account (their Agentor username, Account → Profile) and two switches:

**SSH access**
1. Save an SSH public key in **Account → SSH** (the inbound key, the same one the worker SSH app uses). The gateway only accepts key logins; without a key the section warns.
2. Turn on **SSH access**. It shows the user's address, `ssh://<username>@<host>:<port>`, and the command to add it.
3. In Rex for Mac choose **Add Remote Host…** and enter that address, or run `rex hosts add agentor ssh://<username>@<host>:<port>` (`agentor` is just the host's label in Rex). Rex's ssh uses the Mac's SSH agent (Rex → Settings → Remote Hosts → SSH), so the matching private key must be in it.

The host and port must be reachable from the Mac: the gateway publishes its sshd on `REX_GATEWAY_PORT` on all host interfaces, and `REX_GATEWAY_HOST` must resolve to the Docker host. Host keys live in the gateway's volume, so recreating the gateway (image update, config change) never triggers a host-key warning in Rex.

**Tailscale access**
1. Turn on **Tailscale access** (optionally with a device name — default `agentor-<username>` — and a one-time auth key). The user's Rex server starts its built-in Tailscale (`rex server tailscale on --hostname <name>`).
2. Without an auth key the section shows **Sign in to Tailscale** (Rex's `auth_url`): signing in adds the device to the user's own tailnet. The device belongs to that login, and only it may connect (Rex's default "node owner" rule).
3. Once the device runs, the section shows its address, e.g. `https://agentor-alice.example.ts.net`, and `rex hosts add agentor-tailnet <url>`; add it in Rex on any device of that tailnet. The tailnet needs MagicDNS and HTTPS certificates (Rex's requirement).

The device's login (Tailscale state) lives in the account's home on the gateway volume, so it survives gateway recreates and username changes. **Sign out of Tailscale** forgets it and starts a new sign-in. No port is published for Tailscale; the server reaches Tailscale's control plane, DERP relays and peers over the internet (see **Egress**). `REX_TAILSCALE_CONTROL_URL` registers the devices with another control server (Headscale).

SSH and Tailscale are independent: the gateway account exists while either is on; with only Tailscale on, sshd refuses the account (it is not in `agentor-rex-ssh`).

API: `GET /api/account/rex` (`getAccountRex`) → `{ available, enabled, username, ssh: { available, enabled, host, port, url, hasKey }, tailscale: { available, enabled, hostname, state, authUrl?, url?, owner?, error? }, gatewayStatus, terminalMode, createWorkers, workerEnvironmentId, message?, host, port, sshUrl, hasSshKey }` (the last four mirror `ssh.*` for older clients); `PUT /api/account/rex` (`updateAccountRex`) with any of `{ ssh, tailscale, tailscaleHostname, tailscaleAuthKey, terminalMode, createWorkers, workerEnvironmentId }` (`enabled` = older alias of `ssh`; 409 for access the server does not offer; waits up to 20 s each for the gateway and the first sync); `POST /api/account/rex/tailscale/logout` (`logoutAccountRexTailscale`). All are account routes, so workers cannot call them. The auth key is kept in memory until the account is provisioned, passed to `rex` on stdin, never stored or logged.

## Worker tabs: terminal modes

A worker tab shows the worker's tmux window through tmux (the window is shared with the dashboard and agents), so Rex sees tmux's rendering. Account → Rex → **Worker tabs** picks how that behaves (`terminalMode`; open tabs reconnect when it changes):

- **Native** (default): Rex's own selection, copy, find and scrollback. The tab's tmux client runs with `TERM=xterm-rex` (Rex's terminfo entry, installed in the worker image; images without it get it from the Rex binary at attach time, else the tab falls back to tmux mode) and the server-wide override `xterm-rex:smcup@:rmcup@:indn@`: tmux draws on Rex's main screen and scrolls with real newlines, so lines that scroll off land in Rex's scrollback; the tab's own tmux session has `mouse off`, so a drag selects in Rex and the wheel scrolls Rex (a program that asks for the mouse still gets it). A new tab (`history=1` on its first connection) first prints the window's tmux history (up to 5000 lines, `capture-pane -e -J`) and scrolls it off the screen, so the tab starts with the window's past. Limits, inherent to tmux in between: output that floods by faster than a screen per tmux update reaches Rex's scrollback only partly (tmux redraws instead of scrolling — measured with tmux 3.4); full-screen programs (vim, less) leave copies of their screens in the scrollback; while another client makes the window larger than the tab, nothing reaches the scrollback. tmux's own history stays complete (dashboard text view, capture API).
- **tmux**: `TERM=xterm-256color`, tmux's mouse mode (the dashboard's settings): the wheel enters tmux's copy mode, a drag selects in tmux (yellow) and copies through OSC 52 when the drag ends — the selection then disappears, as in tmux.

Fully native output (Rex receiving the program's raw byte stream, e.g. through tmux control mode) would need the window to always have the tab's size, a mapping of tmux panes to Rex splits and the replay of terminal modes and query replies for every attach; it is not done.

## Sessions created in Rex

`createWorkers` (default on): a session the user creates in Rex becomes a worker, named after the session's label (Rex picks one like `quiet-meadow` when none is given), in `workerEnvironmentId` (the default environment or one of the user's own; a deleted one falls back to the default). Two paths lead to it, deduplicated per session:

- the session's first tab runs the account shell (`agentor-rex-shell`), which finds no worker tabs in its session and calls `POST /api/rex-gateway/sessions` `{ sessionId, blockId, label }`: the orchestrator creates the worker, waits (≤ 150 s) for its main tmux window and answers `201 { workerId, id: '@N', index, name, created }`; the shell labels its block `agentor:<workerId>:@N` and attaches — the first tab is the worker's main window. Another tab of the same session gets a new window of that worker
- a session without tabs (e.g. `rex api call session.create '{}'`) is adopted from its `session_created` event on the next pass (only sessions announced while the event stream ran — sessions that existed before are never touched)

While the worker is created and booting, the reconcile maps the session to it but leaves its tabs alone (no placeholder, no second main tab). Renaming a session in Rex renames its worker (ignoring the manager's own `session.set_label` echoes); closing a session keeps the worker (the session comes back). With `createWorkers` off a new session stays a plain gateway session (login shell).

## Configuration

Orchestrator env vars (documented in `.env.example`): `REX_GATEWAY` (`auto` runs the gateway while at least one user has Rex access, `off` never), `REX_GATEWAY_PORT` (host port), `REX_GATEWAY_HOST` (host shown in the `ssh://` URL; defaults to the public URL's host), `REX_GATEWAY_EGRESS` (`local` / `any`, see below), `REX_GATEWAY_SSH` (`on` / `off`: `off` publishes no ssh port and offers no SSH access), `REX_GATEWAY_TAILSCALE` (`auto` / `off`) and `REX_TAILSCALE_CONTROL_URL` (empty = Tailscale; e.g. a Headscale URL). Invalid values fail startup. System Settings → **Rex Gateway** shows the effective values, the gateway status and the number of users with Rex access.

## Gateway container

| | |
|---|---|
| Name / labels | `agentor-rex`; `agentor.managed=rex` (never `true`, so worker discovery, worker-self IP lookup and Traefik ignore it), `agentor.rex.config` (hash of image, published ssh port, egress), `agentor.rex.owner` (hash of the installation's data path) |
| Image | the worker image (`WORKER_IMAGE_PREFIX` + `WORKER_IMAGE`), `User: root`, entrypoint `/opt/agentor/rex-gateway/entrypoint.sh`, healthcheck `/opt/agentor/rex-gateway/healthcheck` (the image's own tmux healthcheck does not apply) |
| Runtime | `Init: true`, `no-new-privileges`, `unless-stopped`; `CAP_NET_ADMIN` only with egress `local`; env `AGENTOR_REX_ORCHESTRATOR_PORT` (the port egress allows) |
| Network | only `agentor-rex-net`. The orchestrator connects **itself** to that network with the alias `agentor-orchestrator` (and leaves it again when no gateway is wanted). The gateway is never on `agentor-net`: its accounts are shells and must not reach workers' services. During an orchestrator self-update the replacement container is created on its primary network only and the other networks are connected before the swap — Docker < 25 refuses to create a container on several networks (@docs/production.md) |
| Volume | `agentor-rex-data` at `/var/lib/agentor-rex` (always a named volume): `ssh/` host keys, `home/<user>` account homes (incl. each Rex server's Tailscale state), `users.json` registry (`{ uid, owner, ssh, tailscale: { enabled, hostname, controlUrl } }` per account) |
| Port | container port 22 published on `0.0.0.0:REX_GATEWAY_PORT` (not through Traefik); none with `REX_GATEWAY_SSH=off` |
| Logs | collected with log source `rex` |

**Lifecycle** (`RexGatewayManager`, checked every 15 s and on every settings change): the container exists while `REX_GATEWAY` is `auto` and at least one user has Rex access (SSH or Tailscale) and is not banned; it is recreated when the worker image id, the published port, the egress mode or the container spec version (`CONTAINER_SPEC_VERSION`) changes (so a worker image update reaches it within a tick), and removed when no user has Rex access. A failed start (typically the host port is taken) removes the half-created container and reports `error` with a message. After every new container the accounts no enabled user owns are pruned from the registry. The owner label stops one installation from removing another's gateway on a shared Docker daemon: a foreign `agentor-rex` is reported as an error (`docker rm -f agentor-rex` to take it over), never touched.

**Entrypoint** (`rex-gateway/entrypoint.sh`): generates the host keys once (kept in the volume), recreates the accounts listed in `users.json` (`/etc/passwd` does not survive a recreate; SSH group membership from the registry) and restarts their Rex servers (with built-in Tailscale for accounts that have it on), installs the egress rules (re-applying the last orchestrator address pushed, else whatever `agentor-orchestrator` resolves to), starts a watchdog (`AGENTOR_REX_WATCHDOG_INTERVAL`, default 15 s) that restarts crashed Rex servers, then runs sshd in the foreground with all output on stdout. Every user process starts with a clean environment (`env -i`).

**Egress** (`REX_GATEWAY_EGRESS` → container env `AGENTOR_REX_EGRESS`): `local` (default) lets gateway accounts reach only **Docker's DNS (`127.0.0.11`) and the orchestrator's own address on its port** (TCP 3000). Everything else is rejected — the rest of `agentor-rex-net`, the Docker host behind the bridge gateway, other accounts' loopback services, IPv6 — so an `ssh -L` to anything else fails too. **Accounts with Tailscale access on** may also reach public IPv4 addresses (their Rex server is a tailnet device: control plane, DERP relays, direct UDP paths) — never private, shared or reserved ranges (`AGENTOR_REX_PRIVATE` chain, per uid); their shells share the uid and get the same. `ensure-user` re-applies the rules whenever an account's Tailscale setting changes. Rex clients can dial arbitrary host:port through a Rex server's tunnel blocks, so without this an account could reach anything the Docker host can. The rules are replaced in one `iptables-restore` transaction. The orchestrator pushes its current address with the root script `rex-gateway/egress <ip> <port>` whenever its address or the gateway container changes; the gateway keeps it in `/run/agentor-rex-egress` and re-applies it after a restart. `any` leaves egress unrestricted.

### sshd

`rex-gateway/sshd_config`, started with `sshd -f` (the worker image's `sshd_config.d/` for the SSH app is never read):

- key-only: `AuthenticationMethods publickey`, `AuthorizedKeysFile .ssh/authorized_keys`, no passwords, `PermitRootLogin no`, `UsePAM no`, `StrictModes yes`
- `AllowGroups agentor-rex-ssh` — only gateway accounts whose user turned SSH access on (supplementary group, gid 19999); `agent`, `root` and Tailscale-only accounts are refused
- **`AllowTcpForwarding local`** + `AllowStreamLocalForwarding local`: Rex's transport is a Unix-socket `-L` forward, and OpenSSH applies `AllowTcpForwarding no` (and any `PermitOpen` list) to Unix-socket channels too, so `no` breaks every Rex connection ("request to connect to path … denied"). Local TCP forwards grant nothing an account's shell can't already do; the network design and the egress rules are the real limit
- no remote forwards (`GatewayPorts no`, `PermitListen none`), `X11Forwarding no`, `AllowAgentForwarding no`, `PermitTunnel no`, no sftp
- `PermitUserEnvironment no`, `PermitUserRC no`, no `AcceptEnv` (macOS's `LC_CTYPE=UTF-8` is rejected by Linux)
- `SetEnv REX_AUTOSTART=0`: Rex's status probe must never autostart a personal server with default flags (session restore on, 64-session limit)
- `MaxSessions 32` (Rex multiplexes the probe and forwards over one ControlMaster connection)

## Per-user accounts

`RexStore` keeps `<DATA_DIR>/users/<userId>/rex.json` (mode 0600): `{ ssh, tailscale, tailscaleHostname, terminalMode, createWorkers, workerEnvironmentId, username, token, createdAt, updatedAt }` (a file from before Tailscale access, `{ enabled, … }`, reads as `ssh = enabled`). The account exists while `ssh || tailscale`. Every store change runs on one global queue.

**Bans**: a banned user (better-auth ban, read from the auth database; an expired ban no longer counts) is treated as having Rex off — the attach socket closes with 4403 and the gateway routes answer 403, and the next sync (≤ 15 s) removes the account; when no other user is active the gateway first prunes its registry, then the container goes away. Unbanning restores the account while Rex access is still on. A deleted user → 401 / 4401.

- **Username**: the user's Agentor username (@docs/authentication.md → Usernames: unique, `[a-z][a-z0-9_-]{1,30}`, system names reserved). `username` in the record is the account's name as last provisioned; when the Agentor username changes, the next pass runs `rename-user <old> <new>` (account, uid, home and the Rex server's Tailscale login move along; the server restarts and the sessions are recreated) — the user's Rex host entry must then use `ssh://<new>@…` (the Tailscale device keeps its name). Users created before usernames existed got their Rex account's name as username, so existing host entries keep working. A name the gateway refuses (exit 65: an image account) is reported — the user picks another username.
- **Token**: 32 random bytes, base64url; compared in constant time; a new one whenever the account comes back after all access was off. It authenticates the account's calls back to the orchestrator and is never logged.

**Provisioning** (`docker exec agentor-rex /opt/agentor/rex-gateway/ensure-user <username>`, idempotent, as root): the input `{ authorizedKeys, token, orchestratorUrl, owner, ssh, tailscale: { enabled, hostname, controlUrl }, tailscaleAuthKey? }` travels in an environment variable of the root exec (not argv, which every account can read). `owner` (the Agentor user id) is stored in `users.json`: a username registered to a **different** owner is wiped first — account, home, processes, temp files — and created fresh, so a stale account can never be inherited by another user; entries without an owner are adopted. A leftover gateway account (passwd entry with a gateway uid and group `agentor-rex` but no registry entry) is recreated; a name taken by an image account still exits 65. It creates the Unix account (uid from 20001, gid 20000 `agentor-rex`, both kept stable in `users.json`; home `/var/lib/agentor-rex/home/<user>`; password `*`; passwd shell `agentor-rex-shell`), puts it in `agentor-rex-ssh` only with SSH access, writes `~/.ssh/authorized_keys` (the user's inbound SSH key; empty without SSH access), `~/.config/agentor/token`, `~/.config/agentor/orchestrator-url` and `~/.config/agentor/server-flags` — as the user, mode 0600, so a planted symlink can't redirect them — and starts the account's own Rex server (`rex server start --restore=false --max-sessions 0 --max-windows 0 --max-blocks 0`, plus `--tailscale --tailscale-hostname <name> [--tailscale-control-url …]` with Tailscale access). A server that already runs is brought in line at runtime — `rex server tailscale on|off|rename`, no restart; an auth key turns the node off and on again with `--auth-key-file -` (stdin). Its output carries the server's `tailscale` status and a `tailscaleError` when Tailscale could not be changed (the account is still provisioned). Exit codes: 64 bad input, 65 name is a system account, 70 account setup failed, 71 Rex server did not start, 75 lock timeout. The manager re-runs it whenever the container, the SSH key, the token, the access settings or the username changes, or an auth key is pending, so a key change in Account → SSH reaches the gateway within seconds (extra keys a user adds to their own `authorized_keys` are overwritten then).

`rename-user <old> <new>` (username changed): stops the account's Rex server and processes, wipes a leftover account of the new name, `usermod -l -d -m`, moves the registry entry (uid, owner, settings). Exit 65 the new name is an image account, 66 no account of the old name (then the new one is provisioned fresh), 70 failure.

`remove-user <username>` (on disable, a ban, user delete via the orphan sweeper, or prune) — `rexgw_delete_account` in `lib.sh` — first locks the account (password `!`, no new ssh logins), stops its Rex server, kills its processes until none are left, then runs `userdel` and deletes the home and the account's files in `/tmp`, `/var/tmp` and `/dev/shm`. The registry entry goes only after the account is gone; a failure exits 70 and the orchestrator retries, so a lingering account never forces a username change. `rex-as <username> <rex args…>` runs `rex` as the account with a clean environment (exit 67: unknown user) and restarts a dead server once before retrying (never for `events` / `server`, so a dead `events` stream still means "resync").

One Rex server per account isolates users completely: anyone who can open a Rex server's socket can start programs as its account.

## Sync model

The orchestrator owns the mirror. Desired state per enabled user: their non-archived workers in worker order (`sortOrder`) and, for every running worker, its tmux windows (`TmuxWindow.id` = `@N`).

| Agentor | Rex |
|---|---|
| running / creating / stopped worker | one session, label = `displayName`, order = the user's worker order (a session the user created in Rex becomes a worker) |
| tmux window of a running worker | one tab (window label = tmux name), block label `agentor:<workerId>:<@N>`, command `["/opt/agentor/bin/agentor-attach", workerId, "@N"]`, `shell: none`, `TERM=xterm-256color` |
| stopped worker | one placeholder tab, block label `agentor:<workerId>:stopped`, running `rex-gateway/placeholder` (the display name goes in its env, not argv); its text follows the worker state (stopped, starting, error, removing). Sessions are created with this tab (`session.create` with `initial_windows`), which the next phase swaps for the real tabs, so a session never exists empty or unlabelled |
| archived / deleted worker | session destroyed |

- **Mapping lives in Rex**: block labels are the only durable metadata Rex keeps, so the mapping is rebuilt from a snapshot on every pass — after orchestrator restarts and Rex server restarts too. Splits are mapped per block, detached (undo-held) blocks count as present.
- **Reconcile**: every 5 s per user and on worker events (create, stop, restart, settings, rename, reorder, archive, rebuild, unarchive, import, remove, tmux window create/rename/kill; 200 ms debounce), serialized per user, backing off up to 60 s on errors. One exec takes the snapshot (the server's `instance_id`, `ls`, `session.view` + `session.list_blocks` per session); the changes go out in one batched exec of `rex api call`s (arguments on stdin, batches ≤ 96 KiB because Linux caps one environment string at 128 KiB). A new `instance_id` means the Rex server restarted and lost its sessions: the mapping is reset and everything is recreated. Tab labels follow tmux names only when tmux changed.
- **Rex → Agentor** (one `rex-as <u> events --all --json` exec per user; a stale stream from an earlier orchestrator process is killed first): closing a mapped tab or pane kills its tmux window after 750 ms (so destroying a whole session in Rex, which closes every window, leaves the windows alone; the session comes back on the next pass) — never window 0, whose tab simply reopens. **A tab whose program ended is not a user close**: Rex emits `child_exited` before the close when a tab's process exits (and never on a user close), so such a close leaves the tmux window alone and the reconcile reopens the tab, backing off 2 s → 60 s if it keeps exiting. Dead tabs (still open after an exit) are closed and replaced — found from these events, plus one `com.superlogical.terminal.process` check after a restart or an event-stream gap. Renaming a tab renames the tmux window (sanitized to `[A-Za-z0-9_-]`). Moving a session reorders the user's workers (`reorder` with the user's subset — positions are global, @docs/architecture.md). Echoes of the manager's own changes are ignored: each `session.move` it pushed is matched by its (session, before) pair for 10 s, so a move the user makes right after a dashboard reorder is kept. Renaming a session renames its worker (the manager's own `session.set_label` echoes are ignored); a new session is adopted as a worker (see **Sessions created in Rex**); tab order inside a session is not enforced.
- Every kill / rename / reorder checks that the worker belongs to that user first.
- **Unknown ≠ empty**: `listWorkerWindows()` returns `null` when a worker's windows are unknown (exec error, timeout, a tmux error other than "not ready") and `[]` only when tmux really has no server or session. Unknown means: tabs are left alone, a kill or rename is retried (up to 3 times), and the attach socket closes with 1011 (retry) instead of 4404.
- **Startup**: until the Rex store and the worker list are loaded the gateway routes answer 503 (attach: close 1013), and the account shell waits up to 45 s through 503s or an unreachable orchestrator before falling back to a plain shell. Concurrent calls share one gateway-address lookup (at most one per second).

### User-opened tabs

Rex starts a tab or split the user opens with the account's **passwd shell**, `agentor-rex-shell`:

- non-interactive (`-c …`: Rex's ssh status probe, its shell probe, `-lc` command wrappers) → `exec bash` with the same arguments; before the status probe a dead Rex server is restarted (with the flags in `~/.config/agentor/server-flags`)
- interactive inside a worker's session (`REX_BLOCK` set, the session's other blocks carry exactly one `agentor:<workerId>:…` id) → `POST /api/rex-gateway/windows` `{ workerId, blockId }` with the account token (passed to curl through a file descriptor). The orchestrator creates a tmux window and records a claim for 15 s so the reconcile does not open a second tab for it; it answers `201 { id: '@N', index, name }`. The shell relabels its block `agentor:<workerId>:@N`, renames the Rex window when the block is alone in it, and `exec`s `agentor-attach`
- interactive in a session without worker tabs (one the user created in Rex) → `POST /api/rex-gateway/sessions` (see **Sessions created in Rex**), then the same labelling and attach; 409 (turned off) or any error → login bash
- anything else (stopped worker, any error, a plain `ssh` login) → a normal login bash

`POST /api/rex-gateway/windows` (tag Internal, `x-mcp: false`; `/api/rex-gateway/` is in the auth middleware's public prefixes and authenticates itself): needs the gateway container's address on `agentor-rex-net` (from the socket, never headers) **and** a Rex-enabled user's token; 401 bad token, 400 bad body, 403 from anywhere else (host, workers — the worker policy also denies `/api/rex-gateway/**`), 404 unknown or foreign worker.

## Attach protocol

`agentor-attach <workerId> <@N>` (Node, global `WebSocket`) connects to `ws://agentor-orchestrator:3000/ws/rex/attach/<workerId>/<@N>?token=<token>&cols=<C>&rows=<R>[&history=1]` (token from `~/.config/agentor/token`; `%40N` is accepted too; `history=1` only until the tab first showed output — a reconnect never prints the history again).

- **Client**: puts the tty in raw mode with `stty raw -echo -iexten` (Node's `setRawMode` keeps ONLCR); sends input only as **binary** frames, and JSON control as **text** frames: `{"type":"resize","cols":N,"rows":N}` on open, after the first output and on SIGWINCH (50 ms debounce — the server tolerates duplicates). Input typed before the first output is held back and then sent; input typed while waiting to reconnect is dropped. SIGHUP / SIGTERM close with 1000 `client exit`; the tty is restored on exit.
- **Server** (`rex-attach.ts`): authenticates the token of a user with Rex access **and** the gateway's source address, checks the worker belongs to that user, then runs one TTY exec per connection (created at the tab's size): a per-tab tmux session that only `link-window`s `main:@N`, with `destroy-unattached on`, `prefix None` / `prefix2 None` (so `Ctrl+B c` can't create windows Agentor never sees), `TERM` / `COLORTERM` set and the user's terminal mode applied (`DockerService.execAttachTmuxWindowPinned`, see **Worker tabs: terminal modes**). Killing the window destroys that session, the client exits and Rex closes the tab; closing the tab only removes the per-tab session. A terminal mode change closes the user's open attach sockets with 1012, so the tabs reconnect in the new mode.

| Close code | Meaning | Client |
|---|---|---|
| 4400 | malformed URL | keeps the message on screen, retries every 30–60 s |
| 4401 | bad or revoked token (or deleted user) | same; re-reads the token before each attempt |
| 4403 | not from the gateway, not the user's worker, or a banned user | same |
| 4404 | worker not running, unknown, or window gone | exits 0 → Rex closes the tab |
| 1013 | orchestrator still starting | reconnects quickly |
| 1011 / 1012 / 1000 / network errors | attach failed, the windows could not be listed, the terminal mode changed, or the attach ended while the window may still exist | reconnects with backoff |

The client exits only on 4404 (and with 64 on a usage error); missing config files also mean "message + slow retry", so a tab never turns into a dead shell.

## Limitations

- **Rex is a preview release** (tested with 1.0.0-preview.2, API revision 31). The worker image installs the latest binary at build time (`--tarball`, preview channel fallback); an API change can break the sync. `rex version` (not `--version`) prints it.
- **Mac app details not verified live**: whether Cmd+T always goes through the account shell (the flow was tested with `session.new_window` on the account shell), and pane closes held for undo, which only send `block_closed` about a minute later — the tmux window then dies late. Closing a whole window is handled at once.
- **Sessions are not restored**: a restarted Rex server (`--restore=false`) starts empty; the next pass recreates everything (restored tabs would come back as plain shells running the wrapper).
- **`@N` is only stable within one tmux server**: after a worker restart or rebuild the same id can name another window; the reconcile remaps from the fresh window list.
- **Isolation between accounts**: no `hidepid` (it needs `CAP_SYS_ADMIN`, which the gateway does not get), so gateway accounts can list each other's processes (the `agentor-attach` argv shows worker ids; `/proc/<pid>/environ` and the token files are protected). The token is visible in the `ensure-user` exec's environment to holders of the Docker socket only.
- Killing a stale event stream with `pkill` also ends a `rex events` the user runs in their own gateway shell.
- **Cost**: every 5 s per Rex user, one snapshot exec in the gateway plus one `tmux list-windows` exec per running worker.
- **Tailscale not verified against a real tailnet in the test suite**: the test stack registers devices with an unreachable control server (`REX_TAILSCALE_CONTROL_URL`), so tests cover enabling, renaming, signing out, the egress rules and SSH-off — not a signed-in device. The device address shown in the account page is read from Rex's status by shape (Rex documents `state` and `auth_url`, not the field names of a running node).
- **Native terminal mode not verified in the Mac app**: the tmux output stream was verified (no alternate screen, newlines for scrolling, no mouse capture); how Rex for Mac renders it — e.g. whether a `CSI 2 J` pushes the screen into its scrollback — was not.
- **One orchestrator per Docker daemon** is still assumed by worker discovery, Traefik and the log collector; the gateway's owner label only protects the gateway itself. Orchestrator images built before that label existed delete any `agentor-rex` on the same daemon.
