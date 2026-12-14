# Logging System

## Overview

Centralized logging system that collects logs from all platform containers (orchestrator, workers, Traefik, the Rex gateway) into the orchestrator. Logs are persisted to disk with rotation and streamed live to the web dashboard via WebSocket. Inside each worker the boot, its setup scripts and its daemons additionally keep their own files under `/var/log/agentor/` (see **Worker-side logs**).

## Architecture

```
Worker containers ─────┐
Traefik container ─────┤── dockerode container.logs({ follow }) ──→ LogCollector ──→ LogStore (NDJSON files)
Rex gateway ───────────┤                                                         ──→ LogBroadcaster (WebSocket)
Orchestrator (self) ───┘
Orchestrator code ──→ Logger ──→ LogStore + LogBroadcaster

Browser (LogPane) ←── WebSocket /ws/logs ←── LogBroadcaster
Browser (LogPane) ←── REST GET /api/logs ←── LogStore
```

Four components:
- **Logger** (`logger.ts`): Replaces `console.log/warn/error` in the orchestrator for *intentional* logging. Buffers entries before `setReady()` during early startup. Writes directly to the log store — never to stdout — so it does not double-record alongside the LogCollector self-attach.
- **LogStore** (`log-store.ts`): NDJSON file storage with size-based rotation. Two log categories: `orchestrator.log` and `containers.log`.
- **LogBroadcaster** (`log-broadcaster.ts`): Manages WebSocket peers for live log streaming.
- **LogCollector** (`log-collector.ts`): Attaches to Docker containers via `container.logs({ follow: true })`. Handles both TTY (raw, `\r\n`-terminated) and non-TTY (8-byte-framed, demuxed into independent stdout/stderr buffers) streams. Parses Docker timestamps and detects log level heuristically. `attachSelf()` runs at the very top of the services plugin and pulls the orchestrator container's own stdout (Nuxt/Nitro/Vite output, `console.warn` outside `useLogger`, unhandled exceptions) into `orchestrator.log` with the orchestrator container name as `sourceId`.

## Log Entry Format

```typescript
interface LogEntry {
  timestamp: string;    // ISO 8601
  level: LogLevel;      // 'debug' | 'info' | 'warn' | 'error'
  source: LogSource;    // 'orchestrator' | 'worker' | 'traefik' | 'rex'
  sourceId?: string;    // Container name (for container logs)
  sourceName?: string;  // Display name (for worker containers)
  message: string;
}
```

## Storage

Logs are stored as NDJSON (one JSON entry per line) in `<DATA_DIR>/logs/`:

```
/data/logs/
├── orchestrator.log       ← orchestrator internal logs
├── orchestrator.1.log     ← rotated
├── containers.log         ← all container logs (workers, traefik, rex gateway)
└── containers.1.log       ← rotated
```

**Rotation**: When a log file exceeds `LOG_MAX_SIZE`, it's renamed to `.1.log`, shifting existing rotated files up. The oldest file (`.{LOG_MAX_FILES}.log`) is deleted. Default: 50MB max size, 5 rotated files per category.

## Container Log Collection

The LogCollector attaches to:
- The orchestrator's own container (via `attachSelf()`, identified by `os.hostname()`) — runs as the very first thing in the services plugin so framework stdout is captured from as early as possible. Source = `orchestrator`.
- All other containers carrying the `agentor.managed` label, on startup (`init()`) and when containers are created/restarted/rebuilt/unarchived/imported. Source by label value: `true` → `worker`, `traefik` → `traefik`, `rex` → `rex`.

It detaches when containers are stopped, removed, archived, or replaced (rebuild/unarchive detach the old container ID, attach the new one). `TraefikManager` and `RexGatewayManager` attach / detach their containers themselves (the gateway on create, and with `sinceNow` when an existing gateway is adopted after an orchestrator restart).

**Since filter**: `init()` uses `since: now` to avoid replaying historical lines on orchestrator restart (those lines are already on disk). `attachSelf()` reads from the start of the server process (`performance.timeOrigin`; in dev the server worker, which restarts on code changes), so lines printed before the plugin ran — Nitro's `Listening on …` — are kept without replaying an earlier lifetime. Fresh attaches from `ContainerManager` and `TraefikManager` / `RexGatewayManager` creates skip the filter so the entire container history (which is at most milliseconds old) is captured.

**TTY vs non-TTY**: Worker containers use TTY mode (raw stream, `\r\n` line endings — split on `\r?\n` to avoid the trailing `\r` breaking the timestamp regex). Traefik and the Rex gateway run non-TTY (8-byte-framed multiplex), demuxed via `docker.modem.demuxStream` into independent stdout/stderr handlers, each with its own line buffer so partial lines never leak across streams. The stderr handler force-tags entries as `error` — which is why the gateway entrypoint merges its stderr into stdout (`exec 2>&1`; sshd runs with `-e`): otherwise every sshd and gateway line would be an error.

**Not captured by design**: tmux pane output inside workers (interactive shell / agent CLI output, init windows) is served over the terminal WebSocket (and the Rex attach socket), not as Docker logs.

**Level detection**: Log level is detected heuristically from message content:
- `[error]`, `error:` → error
- `[warn]`, `warning:` → warn
- `[debug]`, `debug:` → debug
- Default → info

The worker scripts log through `warn` / `err` helpers (`worker/agentor/lib/common.sh`) that emit `warning:` / `error:` for exactly this reason.

## What a worker writes to its container log

Everything reaches PID 1's stdout (the container log) with a tag, so the centralized log can tell the parts apart:

| Tag | Source |
|-----|--------|
| `[boot:<phase> +<ms>ms]` | Boot phases (`/opt/agentor/bin/boot` runs `boot.d/NN-*.sh`; `<phase>` is the phase id, e.g. `config`, `repos`, `setup`), with the time since the boot started; `[agentor]` outside a phase |
| `[setup:environment]`, `[setup:worker]` | Output of the environment's and the worker's setup script (also on `agentor setup run`) |
| `[dockerd]`, `[xvfb]`, `[fluxbox]`, `[x11vnc]`, `[websockify]`, `[code-server]`, `[desktop-gate]`, `[editor-gate]`, `[dnsmasq]`, `[credential-links]` | Daemons started by the boot (`svc_start`: own session, output tagged on the container log and mirrored to `/var/log/agentor/<name>.log`) |
| `[vscode-tunnel]`, `[sshd]`, `[chromium-<id>]`, `[socks5-<id>]` | App processes started through `apps/<id>/manage.sh` (docker exec entry points, mirrored with `>(… >> /proc/1/fd/1)`) |

The orchestrator logs worker-originated changes itself (e.g. `[worker-self] <container> (<name>) changed its settings: …`, `… requested a rebuild of itself`, non-GET platform-proxy calls).

The worker token never reaches a log: the boot logs the agents' MCP registration with the URL redacted (`…/api/worker-self/mcp?token=***`), the orchestrator never logs it, and a legacy container without a token is reported once (`[worker-auth] worker … has no worker token …`).

## Worker-side logs (`/var/log/agentor/`)

Kept in the container layer, so they survive restarts (but not a rebuild); `agentor status` points at them and the loading screen shows the path when a phase fails.

| File | Contents |
|------|----------|
| `boot.log` | The whole output of the current boot (the boot runner tees its stdout/stderr into it) |
| `boot.prev.log` | The previous boot's `boot.log` (rotated at every start) |
| `setup-environment.log`, `setup-worker.log` | Raw setup script output between `=== <time> start (setup-<kind>)` and `=== exit N` lines — the `[setup:<kind>]` prefix appears only on the container log (written by `run-script --log`, not through a pipe, so background processes the script starts never die of SIGPIPE); capped at 5 MiB with one previous generation (`.1`) |
| `<daemon>.log` | Each `svc_start` daemon (`dockerd.log`, `code-server.log`, `xvfb.log`, …); capped at 10 MiB with one previous generation (`.1`) |

Machine-readable state lives on the `/run/agentor` tmpfs (not a log): `boot.events` (the loading screen's event protocol) and `boot-status.json` (`agentor status`, per-phase status and timing). The VS Code tunnel and SSH apps also keep `/tmp/vscode-tunnel.log` / `/tmp/sshd.log`.

## Rex gateway logs

The gateway container (`agentor-rex`, source `rex`) logs `[rex-gateway] …` lines (start, host keys, egress rules, per-user Rex server state and restarts) and sshd's own output on stdout. Each user's Rex server log is available inside the gateway with `rex-as <user> server logs`. The orchestrator side logs `[rex-gateway] …` entries (sync failures, provisioning) to `orchestrator.log`. Gateway tokens are never logged — neither the attach URL (`?token=`) nor the `ensure-user` input.

## Web UI (LogPane)

The log pane opens via **Logs** in the System tab's Tools card (or the quick switcher). It renders as a split pane tab (type `'logs'`). Each click opens a new tab instance, so multiple Logs panes can coexist — they share the same underlying in-memory log buffer and WebSocket but each pane has its own viewport and scroll position.

**Features**:
- Live WebSocket streaming with auto-reconnect (3s); incoming entries are buffered and rendered once per animation frame
- The `/ws/logs` socket is open only while at least one Logs pane is mounted (the last one to close disconnects it; entries are kept) and closes after the page has been hidden for 60s — showing the page again refetches history and reconnects
- Filter by source — toggle buttons **Orchestrator**, **Worker**, **Traefik** (`aria-pressed`). There is no `rex` toggle yet: gateway entries show while no source filter is active and can be fetched with `GET /api/logs?sources=rex`
- Filter by level — **Debug**, **Info**, **Warn**, **Error** (`aria-pressed`)
- Text search with 300ms debounce (`aria-label="Search logs"`)
- All open Logs panes share one filtered list and one history fetch per filter change
- Auto-scroll to bottom (disables on manual scroll up, re-enables at bottom)
- Long messages wrap (`white-space: pre-wrap`, `overflow-wrap: anywhere`); at 640px pane width or narrower (container query) each row wraps with the message on its own line
- Color-coded level badges: debug (gray), info (blue), warn (amber), error (red)
- Color-coded source badges: orchestrator (purple), worker (green), traefik (orange)
- Badge and warn-row colours come from `--log-*` variables with light- and dark-theme values; error rows use `--terminal-danger`; all chrome text and badges are 12px
- Source ID display for container logs (display name or container name)
- Status bar: connection indicator (`role="status"`) + entry count
- **Clear all logs** button (confirm dialog "Clear all logs?" → **Clear logs**)
- Client-side soft cap: 50,000 entries (older ones evicted only while auto-scroll is on; scroll up to re-fetch them)
- History fetch on mount (500 most recent entries via REST API)

UI details (accessibility, layout, lifecycle) are in @docs/ui.md → Log Pane.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/logs` | Query log entries with filters (sources, levels, search, since, until, limit) — admin |
| `DELETE` | `/api/logs` | Clear all log files — admin |
| `GET` | `/api/log-sources` | List known container log sources — admin (it leaks worker container and display names) |
| `WS` | `/ws/logs` | Live log stream (read-only, JSON-encoded LogEntry per message) — admin, trusted page origin |

### Query Parameters for `GET /api/logs`

| Param | Type | Description |
|-------|------|-------------|
| `sources` | string | Comma-separated: `orchestrator,worker,traefik,rex` |
| `sourceIds` | string | Comma-separated container names |
| `levels` | string | Comma-separated: `debug,info,warn,error` |
| `since` | string | ISO 8601 timestamp — entries with `timestamp >= since` (inclusive) |
| `until` | string | ISO 8601 timestamp — entries with `timestamp < until` (**exclusive**). Pass the current oldest entry's timestamp to fetch the next older page without duplicating the boundary entry. |
| `limit` | integer | Max entries (default 500, max 5000) |
| `search` | string | Substring search in message |

The response is `{ entries, hasMore }` where `entries` is sorted newest-first and `hasMore` indicates whether more entries match beyond the page.

### Lazy-Load Pagination

The Web UI fetches the most recent page on mount and lets the user scroll back through the entire on-disk history. Scrolling within ~80px of the top triggers `GET /api/logs?until=<oldest visible timestamp>&limit=500`; the response is prepended and the scroll position is anchored to the previously-visible content (the user does not jump). A spinner shows during fetch; once the server returns an empty page (or the file boundary is reached), a "Beginning of logs" marker replaces the spinner.

Filters propagate to both the server (paginated fetches only return matching entries) and the client (live WebSocket entries are filtered immediately). Toggling a filter refetches the most recent page from scratch.

## Configuration

All via environment variables (see `.env.example`):

| Variable | Default | Description |
|----------|---------|-------------|
| `LOG_LEVEL` | `info` | Minimum severity: `debug`, `info`, `warn`, `error` |
| `LOG_MAX_SIZE` | `50m` | Max log file size before rotation (supports b, k, m, g) |
| `LOG_MAX_FILES` | `5` | Number of rotated files to keep per category |


## Lifecycle Integration

The LogCollector integrates with all container lifecycle events in `ContainerManager`:
- **create** / **import**: attach after the container starts
- **stop**: detach before stopping
- **restart**: detach before restart, re-attach after
- **remove**: detach before removal
- **archive**: detach before archiving
- **rebuild**: detach old container, attach new one
- **unarchive**: attach after new container starts

`TraefikManager` and `RexGatewayManager` call `attach()` / `detach()` when creating / adopting / removing their containers.
