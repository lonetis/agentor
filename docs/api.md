# API Reference

## API Documentation

Auto-generated OpenAPI 3.1.0 docs powered by Nitro's built-in OpenAPI support. Zero external dependencies.

**Endpoints:**
- `/api/docs` — Scalar UI (interactive API explorer, deepSpace theme)
- `/api/docs/openapi.json` — Raw OpenAPI 3.1.0 spec

**How it works:** Each route file has a top-level `defineRouteMeta()` call (auto-imported Nitro macro) that enriches the generated spec with tags, summaries, schemas, parameters, and request/response bodies. Nitro auto-discovers all file-based routes and merges the metadata into a single OpenAPI spec.

**Tag groups (18 + Internal):**

| Tag | Contents |
|-----|----------|
| Containers | Workers: list / create / settings (`PATCH`, three tiers) / reorder (`PUT /api/containers/order`) / stop / restart / rebuild (`?async=true` → 202) / archive / delete, logs, workspace upload / download, command exec, desktop screenshot / input / status, editor status, display-name suggestion, export / import (`x-mcp: false`) |
| Tmux | tmux windows (each with its stable id `@N`; window 0 cannot be renamed or killed — 403), send-keys, capture |
| Apps | App instances (chromium, socks5, vscode, ssh) |
| Archived Workers | List (newest first), unarchive, permanent delete |
| Environments | CRUD (`initScript`, `platformAccess`, `enabledGitProviderIds`, …); the built-in default is editable by admins and never deletable; `POST /api/environments/:id/reset` (admin, default only) |
| Port Mappings | Port mapping CRUD + mapper status |
| Domain Mappings | Domain mapping CRUD (single + batch), mapper status, self-signed CA cert |
| Git | Git providers (GitHub, gitlab.com, self-managed GitLab) and their repos / branches |
| Account | Current user, profile, credential summary, own password (`x-mcp: false`), env vars, agent OAuth credentials, authorized OAuth apps, the inbound SSH public key (`/api/account/ssh-key`), the **SSH key library** (`/api/account/ssh-keys` — generate / import, list, rename, delete; private keys are never returned), **Rex gateway access** (`GET` / `PUT /api/account/rex` — SSH and Tailscale access, terminal mode, new-session workers; `POST /api/account/rex/tailscale/logout`); `/api/account/me` and `PATCH /api/account/profile` carry the **username** |
| Users | Admin user management (incl. usernames: create with an optional `username`, change it with `PATCH /api/users/:id`) |
| Usage | Agent usage of the caller |
| Metrics | Per-worker resource metrics via the Docker API (no host metrics) |
| Logs | Log query / clear / sources (admin) |
| Updates | Image update status / check / apply / prune |
| Config | System settings (admin), worker env vars, agent API domains, package-manager domains, app types |
| Setup | First-run setup (public) |
| Health | Health probe (public) |
| Worker Self | Routes called from inside workers, identified by source IP + worker token (see below) |
| Internal | Browser proxy / WebSocket routes (`/editor`, `/desktop`, `/ws/terminal`, `/ws/desktop`, `/ws/logs`), the Rex gateway's own channel (`POST /api/rex-gateway/windows`, `POST /api/rex-gateway/sessions`, `/ws/rex/attach/:workerId/:windowId`) and the JSON 404 for unknown `/api/worker-self/*` paths |

The Capabilities, Instructions and Init Scripts groups are gone (removed features).

The **Worker Self** group contains the session-less routes mounted at `/api/worker-self/*` for use from inside worker containers, identified by source IP plus the container's worker token (`X-Agentor-Worker-Token`, or `Authorization: Bearer`; `?token=` on the worker MCP endpoint only — @docs/authentication.md → Worker Token). All of them refuse browser requests (`Origin` / `Sec-Fetch-Site` headers or a foreign `Host` → 403):

| Route | Requires | Purpose |
|-------|----------|---------|
| `GET /info` | — | Identity, environment, `platformAccess`, `exposeApis` |
| `GET /settings`, `PATCH /settings` | PATCH: `self` (`environmentId` needs `owner`; no mounts / SSH keys) | The worker's own settings + the relevant environment fields; the boot reads the live setup / init scripts here |
| `POST /rebuild`, `POST /restart` | `self` | 202, runs after the response (409 while a rebuild runs) |
| `GET /platform-guide` | — | The platform guide (`text/markdown`), installed as the agent skill `agentor` |
| `GET /ssh-keys` | — | The SSH key pairs attached to the calling worker (incl. private keys) |
| `ALL /platform/**` | `owner` | Platform proxy: any `/api/**` route as the owner (role `user`, worker policy applies) |
| `POST /mcp` | `owner` | Worker MCP endpoint (see @docs/mcp.md) |
| port / domain mappings, usage | the environment's `exposeApis` | As before; the `*-mapper/status` routes count only the caller's own mappings |

See @docs/environments.md and @docs/authentication.md for how `requireWorkerSelf()` resolves the calling worker and what `platformAccess` allows.

**Shared schemas** (defined via `$global.components.schemas` in the group's anchor route — usually the list endpoint — and referenced with `$ref` elsewhere):

| Schema | Anchor route |
|--------|--------------|
| `ContainerInfo`, `RepoConfig`, `MountConfig`, `ErrorResponse`, `SuccessResponse` | `api/containers/index.get.ts` |
| `TmuxWindow` | `api/containers/[id]/panes/index.get.ts` |
| `AppInstanceInfo` | `api/containers/[id]/apps/index.get.ts` |
| `ArchivedWorker` | `api/archived/index.get.ts` |
| `Environment`, `EnvironmentInput` | `api/environments/index.get.ts` |
| `PortMapping` | `api/port-mappings/index.get.ts` |
| `DomainMapping` | `api/domain-mappings/index.get.ts` |
| `GitProvider`, `GitRepo` | `api/git-providers/index.get.ts` |
| `SshKey` | `api/account/ssh-keys/index.get.ts` |
| `User` | `api/users/index.get.ts` |
| `AgentUsageInfo`, `AgentUsageStatus` | `api/usage/index.get.ts` |
| `WorkerMetrics`, `WorkerMetricsStatus` | `api/worker-metrics/index.get.ts` |
| `ImageUpdateInfo` | `api/updates/index.get.ts` |
| `WorkerSelfSettings` | `api/worker-self/settings.get.ts` |

### Adding Docs to a New Route

1. Add `defineRouteMeta({ openAPI: { ... } })` as the very first statement in the route file (before imports)
2. Include `tags`, `summary`, `operationId`, `parameters` (for path/query params), `requestBody` (for POST/PUT/PATCH), and `responses`
3. For new entity types, define the schema in `$global.components.schemas` in the "list" route and reference via `$ref` elsewhere
4. The Scalar UI at `/api/docs` updates automatically — no rebuild needed in dev
5. **The route is now also an MCP tool** (`snake_case(operationId)`) — the MCP server generates its tools from this spec (see @docs/mcp.md). Write the `description` for an agent reader (what it does, when to use it, what fields mean), add `'x-admin-only': true` next to `requireAdmin`, or `'x-mcp': false` to keep the route out of MCP. Routes tagged `Worker Self`, `Setup`, `Health` or `Internal` never become tools
6. **Workers can call it** through the platform proxy and the worker MCP endpoint unless `server/utils/worker-policy.ts` denies the path — add a deny rule when the route exposes the owner's secrets or account
7. Error messages (`statusMessage`) must be ASCII: h3 strips other characters from the status line

**Configuration** in `orchestrator/nuxt.config.ts` under `nitro.openAPI`:
- `production: 'runtime'` — spec available in production builds
- `route: '/api/docs/openapi.json'` — spec URL
- `ui.scalar.route: '/api/docs'` — Scalar UI URL
- `ui.scalar.theme: 'deepSpace'` — dark theme matching the dashboard

## All API Routes

All API routes return JSON (except downloads, the screenshot PNG and the platform guide). Full interactive reference at `/api/docs` (Scalar UI) and raw spec at `/api/docs/openapi.json`.
