# Agent Orchestrator (Agentor)

Self-hosted Docker orchestrator for AI coding agents. Every **worker** is an isolated container from one unified image (Ubuntu 24.04) with Claude Code, Codex and Antigravity pre-installed, a persistent `/workspace`, tmux, a virtual desktop, code-server and optional Docker-in-Docker, controlled from a Nuxt web dashboard (installable PWA, phone/tablet layout). Around it: **environments** (resource limits, network firewall, Docker, env vars, setup + init scripts, exposed APIs, platform access, git provider access — the default one admin-editable), **self-configuring workers** (each worker has its own setup + init script fetched at every start; an agent persists its project setup there through the `agentor` CLI, the worker-self API or the worker MCP server, so a rebuild onto a new image restores a working project), one hardcoded **platform guide** installed as the agent skill `agentor`, per-user **SSH keys** attachable to workers (git signing, ssh), a unified **Traefik** proxy for port + domain mappings, the **Rex gateway** (a Rex server per user, reached over SSH and/or the user's own tailnet: worker = Rex session, tmux window = tab, new session = new worker), **usernames** (sign-in handle and Rex account name, changeable), GitHub / GitLab (incl. self-managed via `GITLAB_INSTANCES`) integration, modular apps (Chromium/CDP, SOCKS5, VS Code tunnel, SSH), per-worker metrics, worker export/import, an OAuth-protected **MCP server** (`/mcp`) whose tools are generated from the REST API's OpenAPI spec, centralized logging and self-updates.

## Architecture

```
Browser (Vue 3/Nuxt UI)  <--HTTP/JSON--> Orchestrator (Nuxt 4/Nitro 2) <--dockerode exec--> Worker (tmux/agent)
Browser (xterm.js)       <--WebSocket--> Nitro (crossws)               <--docker stream--> Worker (tmux)
Browser (noVNC iframe)   <--HTTP/WS----> Nitro (proxy, + worker token) <--HTTP/WS-------> Worker (service gate :6080 → websockify <--> x11vnc <--> Xvfb)
Browser (code-server)    <--HTTP/WS----> Nitro (proxy, + worker token) <--HTTP/WS-------> Worker (service gate :8443 → code-server 127.0.0.1:8444)
Browser (service worker) --navigations-> Nitro (SPA)  — offline.html on network error / 502-504; API/WS/proxy traffic bypasses it
Worker (agentor CLI)     <--HTTP/JSON--> Orchestrator /api/worker-self/* (Docker source IP + worker token)
Worker (agents, MCP)     <--HTTP-------> /api/worker-self/mcp + /platform/** --loopback--> REST routes as the owner (platformAccess owner)
Orchestrator             <--docker exec-> /opt/agentor/apps/*/manage.sh, `agentor ssh-keys sync`, tmux
Orchestrator (TraefikManager)    <--dockerode--> Traefik container (port mappings + domain routing, TLS)
Rex app (Mac/iOS)        <--ssh :2222 / tailnet--> Rex gateway agentor-rex (sshd + one Rex server per user, built-in Tailscale)
Rex gateway (agentor-attach) <--WebSocket--> Nitro /ws/rex/attach <--docker exec--> Worker (one tmux window)
Orchestrator (RexGatewayManager) <--docker exec--> Rex gateway (ensure-user, rex api calls, rex events)
Local VS Code            <--tunnel-----> Microsoft Relay              <--tunnel--------> Worker (vscode app)
Local ssh client         <--TCP--------> Traefik (ext :22xxx)         <--TCP-----------> Worker (ssh app → sshd :22)
MCP client (AI agent)    <--OAuth 2.1----> better-auth (@better-auth/mcp: /api/auth/oauth2/*, /.well-known/*)
MCP client (AI agent)    <--HTTP /mcp----> MCP server (SDK v2) --loopback HTTP--> REST routes (tools generated from OpenAPI)
```

Managed containers:
- **Orchestrator** (`agentor-orchestrator` on `agentor-net` — workers reach it by that name): Nuxt 4 SPA + Nitro server; manages everything else through the Docker socket.
- **Traefik** (`agentor-traefik`): one container for TCP port mappings (one entrypoint each) and HTTP/HTTPS/TCP domain routing with Let's Encrypt or self-signed TLS; exists while any mapping or the dashboard subdomain is configured; mounts only `<DATA_DIR>/traefik/`. Misconfig-safe reconcile: an unbindable mapping is rejected (409) and rolled back, a failed recreate restores the last-good config; the dashboard / public-URL host is reserved (@docs/networking.md).
- **Rex gateway** (`agentor-rex`, worker image, own network `agentor-rex-net`): exists while any user has Rex access (SSH or Tailscale, each switched on separately) (@docs/rex.md).
- **Workers** (`agentor-worker-<id>`): booted by `/opt/agentor/bin/boot` (self-describing `boot.d/` phases with timeouts; only tmux and agent data are critical). Volumes: `/workspace`, agent data (`/home/agent/.agent-data`, symlinked to `~/.claude`, `~/.codex`, `~/.agents`, `~/.gemini`, …), optional DinD; tmpfs `/run/agentor` for secrets and runtime state. Identity is a server-minted UUID `id` (stable across rebuild/unarchive; `WORKER_ID` inside), the Docker `containerId` changes per rebuild, `displayName` is the editable label. Settings tiers: `displayName` + SSH keys live, `setupScript` / `initScript` next start, `environmentId` / `repos` / `mounts` rebuild (`pendingRebuild`; until then a worker runs the environment its container was **built** with — platform access, exposed APIs and scripts included). The persisted `WorkerRecord` holds only the worker's own settings + FKs; Docker data and environment config are resolved at runtime (@docs/architecture.md). Each container gets a fresh **worker token** (`AGENTOR_WORKER_TOKEN`): worker-self calls need it next to the source IP, and code-server / noVNC sit behind a token-checking service gate (@docs/authentication.md → Worker Token, Service Gate).

## Detailed Documentation

| Topic | File | Read when |
|-------|------|-----------|
| Architecture | @docs/architecture.md | worker identity, settings tiers, ordering, rebuild, storage modes + data layout, WorkerStore, Docker labels, export/import overview |
| Worker System | @docs/worker.md | worker image layout (`/opt/agentor`), boot phases, env loader, live settings, setup/init scripts, agents (manifest, setup, skill, MCP registration, adding one), `agentor` CLI, SSH keys, git providers, DinD, tunables |
| Environments | @docs/environments.md | environment fields, default environment, assignment / deletion, when changes apply, Docker-in-Docker and host mounts, firewall, git provider access, platform access, exposed APIs, platform guide, worker-self API, platform proxy, worker MCP, worker policy |
| Rex Gateway | @docs/rex.md | the Rex terminal gateway: official Rex modes vs. what is custom, SSH + Tailscale access, terminal modes (native / tmux), sessions → workers, container, sshd, accounts, sync, attach protocol, limitations |
| Networking | @docs/networking.md | Docker networks, Traefik (port + domain mappings), reconcile robustness, TLS, external mode |
| UI | @docs/ui.md | dashboard layout, panes, terminal & touch, sidebar, modals, theme, polling, PWA, mobile |
| Logging | @docs/logging.md | log collection, storage, rotation, WebSocket streaming, log pane |
| Production | @docs/production.md | update mechanism, CI image refresh, usage monitoring, resource metrics, worker export/import |
| Apps | @docs/apps.md | app system, `manage.sh` contract, adding an app |
| API | @docs/api.md | OpenAPI docs, adding docs to routes |
| Authentication | @docs/authentication.md | better-auth, users, roles, ownership, OAuth provider, worker-self auth (worker token, service gate, editor/desktop proxies), worker policy, multi-user hardening + residual risks |
| MCP Server | @docs/mcp.md | `/mcp`, OAuth for MCP clients, OpenAPI → tool generation, extending |
| Key Files | @docs/key-files.md | file-by-file listing |
| Testing | @docs/testing.md | running/writing tests, conventions, FEATURES.md / TESTS.md upkeep |
| Feature Inventory | @tests/FEATURES.md | canonical list of user-facing features (drives test coverage) |
| Test Suite Index | @tests/TESTS.md | test counts, structure, design decisions |

## Tech Stack

- Orchestrator: Nuxt 4.7 (SPA, `ssr: false`), Nitro 2.14 (h3 1.15, crossws 0.3.5), Vue 3.5, TypeScript 6 + vue-tsc 3, Node 26 (`node:26-alpine`)
- UI: Nuxt UI 4.13, Tailwind CSS 4, @nuxt/icon with locally served lucide icons (@iconify-json/lucide; no calls to api.iconify.design)
- PWA: hand-written manifest + service worker (`public/sw.js`, offline fallback for navigations only) — no PWA module
- Terminal: xterm.js 6 (@xterm/xterm + addon-fit + addon-web-links), loaded lazily with the first terminal pane
- Auth: better-auth 1.7 + admin, @better-auth/passkey, jwt, @better-auth/mcp (OAuth 2.1 provider), @better-auth/cimd; better-sqlite3 13
- MCP: @modelcontextprotocol/server 2 (stateless Streamable HTTP), mcp-from-openapi
- Backend: dockerode 5, nanoid 6, ws, tar-stream, node-forge (self-signed CA), SSH key encoding in TypeScript (`ssh-key-format.ts`)
- Workers: Ubuntu 24.04, Node 26, Claude Code / Codex / Antigravity CLIs, tmux, git, gh, glab, 1Password CLI (`op`), Docker CE (opt-in DinD), Xvfb, fluxbox, x11vnc, noVNC, code-server, VS Code CLI, Chromium + Playwright, microsocks, openssh-server, dnsmasq, ipset, iptables, Rex (gateway only)

## Dev Commands

The orchestrator always runs inside Docker (dev and production).

```bash
# Build the worker image locally (BuildKit — the default builder — is required for the per-agent layers)
docker build -t agentor-worker:latest ./worker

# Development (hot reload via mounted source)
docker compose -f docker-compose.dev.yml up

# Production (GHCR images via WORKER_IMAGE_PREFIX)
docker compose -f docker-compose.prod.yml up -d

# Build the orchestrator image locally
cd orchestrator && docker build -t agentor-orchestrator:latest .

# Typecheck
cd orchestrator && npm run typecheck   # nuxt prepare && vue-tsc -b --noEmit (app/server/shared/node projects)

# Inspect the worker CLI without a stack
docker run --rm --entrypoint /opt/agentor/bin/agentor agentor-worker:latest --help
```

## Testing

```bash
# Integration tests (requires running orchestrator at localhost:3000)
cd tests && npm test            # All tests (API + UI)
cd tests && npm run test:api    # API only (headless, fast)
cd tests && npm run test:ui     # UI only (Chromium)
cd tests && npm run test:headed # UI with visible browser
cd tests && npx playwright test api/health.spec.ts  # Single file

# Testing workflow: run the full suite once, save output, then fix individual files
cd tests && npm test 2>&1 | tee /tmp/test-results.txt  # Full run, save output
cd tests && npx playwright test ui/container-card.spec.ts  # Re-run single file
```

**Dockerized tests** (recommended — runs against a fresh isolated agentor stack so the developer's local instance on `localhost:3000` is never touched):

```bash
cd tests && npm run test:docker                              # All tests
cd tests && npm run test:docker:api                          # API only
cd tests && npm run test:docker:ui                           # UI only
cd tests && npm run test:docker -- api/health.spec.ts        # Single file (note the `--`)
cd tests && npm run test:docker -- --project=api -g "health" # Pass-through any playwright flags
cd tests && npm run test:docker:clean                        # Wipe cached dockerd volume
```

The runner is a single privileged container (`docker-compose.tests.yml`) that starts its own `dockerd` (DinD), builds the agentor images, boots a fresh stack on `https://dash.docker.localhost` (Traefik with self-signed certs on `docker.localhost` + `docker2.localhost`), runs playwright, and tears the stack down on exit. No host ports are exposed, so it coexists with a local agentor on `localhost:3000`. The persistent `agentor-test-runner-docker` volume caches the inner dockerd between runs (subsequent runs skip image builds); `test:docker:clean` wipes it for a fully cold rebuild. Run one runner at a time. Triple-nested DinD (host → worker → test-runner → inner orchestrator → inner workers) works because every level uses `overlay2` on a volume.

**Approach**: Do not repeatedly run the entire test suite. Run it once, save the output, then re-run only the individual failing test files to iterate on fixes.

**Requirements**:
- Every new feature or behavior change **must** include tests. Add API tests (`tests/api/`) for new endpoints and UI tests (`tests/ui/`) for new UI interactions. Follow existing patterns in the test suite.
- Always **run the affected tests** after adding or modifying them (`cd tests && npx playwright test <file>`) to verify they pass before committing.
- Always **update `tests/FEATURES.md`** whenever a feature is added, changed, or removed. This is the canonical feature inventory that drives test coverage — keep it in sync with the actual product.
- Always **update `tests/TESTS.md`** whenever tests are added, removed, or changed. Update the per-file test counts, file totals, and overview numbers to stay accurate.

See @docs/testing.md for full details (writing tests, conventions, helpers, debugging).

## Gotchas

**Platform & API**
- **Every documented REST route is an MCP tool** — `defineRouteMeta` with an `operationId` is picked up by the OpenAPI → MCP bridge automatically. Write route descriptions for an agent reader; mark admin-only routes `'x-admin-only': true` (in addition to `requireAdmin`); opt a route out with `'x-mcp': false`. Worker-self routes (tag `Worker Self`) and internal routes (tag `Internal`) are never tools. See @docs/mcp.md
- **New REST routes are reachable from workers** with platform access `owner` (platform proxy, worker MCP), as the owner with role `user`. Anything a worker must not do (secrets, account data, host access) goes into the deny list in `server/utils/worker-policy.ts` or an explicit `auth.worker` check — e.g. container create/PATCH refuse mounts and SSH keys for workers. `owner` is otherwise the owner's full power — not a sandbox
- **Docker-in-Docker and host mounts hand a worker the host** — admin decisions unless `ALLOW_USER_DOCKER` / `ALLOW_USER_HOST_MOUNTS` (`server/utils/worker-privileges.ts`); a worker's environment must be the default or its **owner's** (`environmentUsableBy`, also for admins). Keep new paths that create or edit workers / environments behind the same helpers
- **Worker-self routes need the worker token** — `requireWorkerSelf` checks source IP **and** `X-Agentor-Worker-Token` (or `Authorization: Bearer`; `?token=` only on the worker MCP endpoint). Worker-side callers send `$AGENTOR_WORKER_TOKEN` (use the `agentor` CLI or `worker_auth_header` from `lib/common.sh`); tests use the helpers in `tests/helpers/worker-exec.ts`. Never log, return or export the token (`AGENTOR_WORKER_TOKEN` is reserved; MCP URLs are redacted)
- **Worker-self gates use the environment the container was BUILT with** (`resolveWorkerEnvironment` / `ContainerManager.getBuiltEnvironmentId`): switching environments applies on rebuild, editing an environment's access / API flags at once, its scripts at the next start
- **Editor / desktop proxies must never forward dashboard credentials** — go through `service-proxy.ts` / `workerServiceAuthHeaders` (adds the worker token, strips session cookies, `authorization`, the internal-auth header and dashboard `Set-Cookie`s)
- **Worker-self routes refuse browser-shaped requests** — any `Origin` or `Sec-Fetch-Site` header, or a `Host` other than `agentor-orchestrator` / `localhost` / an IP literal, gets 403 (DNS-rebinding protection for `/ssh-keys`). The worker-side `ORCHESTRATOR_URL` and the allowlist share `worker-endpoint.ts`; test clients calling worker-self routes must not send those headers
- **A worker rebuilding itself must use the async rebuild** (`POST /api/containers/:id/rebuild?async=true` or `POST /api/worker-self/rebuild`, both 202) — a synchronous rebuild kills the very container waiting for the response
- **Internal loopback calls use `node:http` (`server/utils/loopback.ts`), not `fetch`** — Node's fetch times out after ~300 s, which broke long `exec` calls through the platform proxy / MCP
- **h3 strips non-ASCII characters from `statusMessage`** (and logs a warning) — keep error messages ASCII (no em dashes)
- **Linux caps one environment string at 128 KiB** (MAX_ARG_STRLEN) — baked `ENVIRONMENT` / `WORKER` payloads drop their scripts above 120 KiB (the worker fetches them live), Rex op batches stay ≤ 96 KiB; never pass large data through a single env var or argv
- **One orchestrator per Docker daemon** — worker discovery (`agentor.managed=true`), Traefik and the log collector act on every matching container of the daemon. Never label a non-worker `agentor.managed=true`; the Rex gateway is `agentor.managed=rex` plus an owner label so another installation never removes it
- **OAuth issuer / MCP resource = the public URL** (`config.publicBaseUrl`, resolved in `config.ts`; see `.env.example`). MCP clients must reach the orchestrator under exactly that URL; MCP turns itself off when it is plain http on a non-loopback host. Root `/.well-known/*` answers 404 for worker-self resource paths (Codex probes them when its MCP server is added)

**Worker image**
- **Agentor's worker files live in `worker/agentor/` → `/opt/agentor`, copied in the last Dockerfile layer** — editing them never re-downloads the CLIs. Adding an agent = adding `agents/<id>/{agent.json,install.sh,setup.sh}` on the worker side plus one entry in `AGENTS` (`orchestrator/server/utils/agent-config.ts`: firewall API domains, OAuth credential file) — see @docs/worker.md → Adding an Agent; agent `setup.sh` must merge defaults under the user's values, be idempotent and never fail the boot. Never write the user's `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` — the platform guide is a skill
- **tmux window 0 is addressed by index everywhere** — `tmux.conf` forces `base-index 0` / `renumber-windows off` after the user's `~/.tmux.conf`; keep it that way
- **Reserved env var names** — `WORKER_SYSTEM_ENV_VARS` and `WORKER_BOOT_RESERVED_ENV_RE` (`user-env-store.ts`) mirror the worker's `ENV_RESERVED_RE` (`lib/common.sh`); change both together
- **tmux 3.4 does not run a session-level `pane-died` hook for a pane in a window that is not the session's current one** — init windows set the hook per window (`set-hook -w`), keyed on the window option `@agentor-init`. Window 0 must never disappear (healthcheck, attaches): the API refuses renaming/killing it
- **tmux `respawn-pane -k` without explicit command** re-runs the original pane start command — always pass `bash` (or the desired command) as the last argument
- **`docker exec` into workers with `bash -c`, not `sh -c`** — the worker environment (`/run/agentor/env.sh`) loads through `BASH_ENV`, `/etc/profile.d` and the first line of `/etc/bash.bashrc`; dash non-login shells get none of it
- **Keep worker `authorized_keys` and credential files 0644** — 0600 breaks reads across the bind mount (owner uid differs)
- **A CLI that saves its login atomically or deletes it on logout can't use a bind-mounted file** (EBUSY — Codex: `Resource busy (os error 16)`) — such a credential is `share: 'link'` (`agent-config.ts`): its own directory `credentials/<dir>/` is mounted at `/home/agent/.agent-credentials/<dir>` and `bin/credential-links` keeps the CLI's path a symlink into it (a deleted link = a logout of every worker; logged out = no file, since Codex reads even `{}` as a ChatGPT login). Workers can put anything there, so such a directory never holds a bind source (Docker resolves a planted symlink on the host) and the orchestrator never follows a symlink in it (`UserCredentialManager.read` / `write`)
- **The Rex gateway's sshd needs `AllowTcpForwarding local`** — OpenSSH applies `AllowTcpForwarding no` to Unix-socket forwards too, which breaks every Rex connection (@docs/rex.md)
- **A Rex account is the user's Agentor username** — changing the username renames the gateway account (`rename-user`); usernames follow Unix rules (`shared/username.ts`, reserved system names) because they become accounts on the gateway
- **tmux collapses bursts into redraws** — even with the native Rex terminal mode (`TERM=xterm-rex`, `smcup@:rmcup@:indn@`), output faster than a screen per tmux update never reaches the outer terminal's scrollback; tmux's own history is the complete one
- **Claude Code CLI exits immediately** (code 0) under QEMU emulation (amd64 on ARM host) — always build the worker image for native arch, never use `--platform=linux/amd64`
- **glab's `GITLAB_TOKEN` env var overrides its per-host tokens for every host** (even in `glab auth git-credential`) — worker git auth uses per-host credential helpers that read each provider's token variable, and glab gets per-host config; never rely on glab for git credentials
- **`glab config set <key>` without `-g` writes the repo-local config** and fails outside a repo; `--hostname` rejects `host:port` (in-repo lookups use the remote's `host:port` key)
- **Antigravity CLI (`agy`) stores its OAuth token in the OS keyring unless there is no D-Bus session bus** — workers have none, so it uses the file `~/.gemini/antigravity-cli/antigravity-oauth-token` (written in place, so the per-user bind mount works; `{}` = logged out). Everything `agy` keeps lives under `~/.gemini`
- **Antigravity's quota API checks the User-Agent** — `retrieveUserQuotaSummary` omits model groups for clients that don't identify as a current `antigravity/cli/<version>`; the usage checker sends one (`ANTIGRAVITY_USER_AGENT` in `usage-checker.ts`)

**Nuxt / Nitro / dependencies**
- **Stay on Nitro 2: never set `future.compatibilityVersion: 5`** — it switches to Nitro 3 / h3 2 / crossws 0.4 and breaks the WebSocket handlers. `h3` and `crossws` are direct dependencies pinned to the versions nitropack 2 uses, so the server's `Peer` type matches the runtime (@nuxt/devtools pulls crossws 0.4 too)
- **Orchestrator installs run with `--ignore-scripts`** (`npm ci` in the Dockerfile, `npm install` in `docker-compose.dev.yml`) — no dependency needs an install script (native code ships prebuilt), and without it npm compiles better-sqlite3 with node-gyp (the lockfile drops its `gypfile: false`), which needs python3/make/g++. A dependency that really needs its install script must be rebuilt explicitly (`npm rebuild <pkg>`)
- **Regenerate `package-lock.json`** after modifying `package.json` dependencies (`rm package-lock.json && npm install --ignore-scripts`) or `npm ci` in the Dockerfile will fail
- **TypeScript stays on 6** — vue-tsc 3 resolves `typescript/lib/tsc`, which TypeScript 7 no longer ships
- **crossws `peer.ctx` is undefined** in Nitro's bundled crossws — store per-connection state in a `Map<string, Context>` keyed by `peer.id`
- **crossws `close` event does not fire reliably** in Nitro's dev mode — detect disconnected peers via `peer.send()` failure instead of relying on the `close` callback
- **h3 combined HTTP+WS handlers** — use `defineEventHandler({ handler, websocket })` when both must be served on the same route (e.g., code-server proxy)
- **Nitro `[...path]` catch-all doesn't match empty path** — `/editor/{id}/` needs a separate `index.ts` handler
- **Nuxt 4 makes `app/` the source root** — pages, components, composables and assets go under `app/`; `app.config.ts` must be in `orchestrator/app/` (a root-level one is silently ignored and Nuxt UI falls back to green primary / slate neutral)
- **`useEventListener` is VueUse**, not a Nuxt built-in — use manual `addEventListener`/`removeEventListener` in lifecycle hooks
- **`<ClientOnly>` is unnecessary** in SPA mode (`ssr: false`) and can cause layout issues
- **Iframes and xterm steal mouse events** during split pane / tab drag — apply `pointer-events: none` via a body class (`body.tab-dragging iframe, body.tab-dragging .xterm`)
- **The service worker (`public/sw.js`) only handles top-level navigations to SPA pages** — any new server path prefix that must reach the server directly (proxy, OAuth, downloads) belongs in its `BYPASS` list; bump `CACHE` whenever `offline.html` changes. It only registers in production builds over HTTPS / localhost (`<html data-pwa-sw>` says why not). See @docs/ui.md → Progressive Web App
- **`@nuxt/icon` runs with `provider: 'server'` + a local lucide bundle** — use `i-lucide-*` icons (add always-visible ones to `icon.clientBundle.icons` in `nuxt.config.ts`); never enable `clientBundle.scan` (its regex reads Tailwind classes such as `ps-4` as icon collections and breaks the production build)
- **A `UModal` that renders its own heading is unnamed** — Nuxt UI only adds a `DialogTitle` for the `title` prop; use `useDialogLabel()` (`<UModal :content="content">` + `<h2 :id="titleId">`) and the `modal-sheet` / `modal-sheet-body` / `modal-sheet-footer` classes for phone sheets
- **Dark-mode overrides in scoped `<style>`: write `.dark .x`, not `:global(.dark) .x`** — Vue compiles the latter to a bare `.dark {}` rule (the `.x` part is dropped)

**Tests**
- **Reka UI tooltip hover in tests** — `locator.hover()` does not reliably trigger Reka UI tooltips; use `page.mouse.move(x, y)` with exact bounding box coordinates. `getByRole('tooltip', { name })` fails to match accessible names — check `[role="tooltip"]` text content directly
- **The Playwright `ui` project blocks service workers** (`serviceWorkers: 'block'`) so `page.route` stubs keep working; only `ui/pwa.spec.ts` opts in (with `--ignore-certificate-errors`, since Chromium refuses to register a worker from a self-signed origin)
- **Terminal tests must assert on shell-computed values**, not on the echoed command — and wait for the init window's shell (`init-window`) before typing

## Environment Variables

See @.env.example for the full list. `.env` only holds orchestrator-wide settings (runtime, logging, firewall defaults, git provider instances, Traefik / domain routing, Rex gateway, dashboard auth, ACME). Everything user-scoped lives under `<DATA_DIR>/users/<userId>/`:
- **env vars** — one uniform key/value list (`env-vars.json`, `{ envVars: [{ key, value }] }`, `PUT /api/account/env-vars` replaces it), keyed by the variable NAME, predefined (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITLAB_<NAME>_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) and custom alike; keys `[A-Z_][A-Z0-9_]*`, unique, not reserved (`ENVIRONMENT`, `WORKER`, `WORKER_ID`, `ORCHESTRATOR_URL`, `AGENTOR_WORKER_TOKEN`, the boot runner's `PHASE_*` / `BASH_ENV` / `IFS` / `TMUX*` / internal `AGENTOR_*`, …). Rendered into every worker the user owns (minus git tokens the environment withholds); an environment's own `envVars` override them
- **inbound SSH public key** — `ssh/authorized_keys` (`GET`/`PUT /api/account/ssh-key`), bind-mounted read-only into every worker for the SSH app, and the Rex gateway login key
- **SSH private keys** — `ssh-keys.json` (0600, `/api/account/ssh-keys`), attached per worker (`sshKeyIds`, `gitSigningKeyId`), delivered into `/run/agentor/ssh` by `agentor ssh-keys sync`
- **agent OAuth logins** — `credentials/claude.json`, `credentials/codex/auth.json`, `credentials/antigravity.json`, shared with every worker the user owns (log in once inside any worker; Codex's through a symlink, see Gotchas)
- **Rex** — `rex.json` (0600: SSH / Tailscale access, Tailscale device name, terminal mode, new-session settings, gateway account name, token)

Worker tunables (`AGENTOR_SETUP_TIMEOUT`, `AGENTOR_CLONE_TIMEOUT`, `AGENTOR_DOCKER_TIMEOUT`, `AGENTOR_API_TIMEOUT`, …) are set in an environment's env vars, not in `.env` (@docs/worker.md → Worker Tunables).

Multi-user deployments: `ALLOW_USER_DOCKER` and `ALLOW_USER_HOST_MOUNTS` (both default `false`) keep Docker-in-Docker (root on the host) and host bind mounts with admins, and the shipped default environment has Docker on — switch it off before giving untrusted users accounts (@docs/authentication.md → Multi-User Hardening for the residual risks).
