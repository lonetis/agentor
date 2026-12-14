# Authentication & Authorization

Agentor uses [better-auth](https://www.better-auth.com/) with its admin and username plugins for email-or-username/password authentication and role-based access control, and as an OAuth 2.1 authorization server for MCP clients (see **OAuth 2.1 Provider (MCP clients)** below and @docs/mcp.md). All API endpoints and WebSocket connections are protected by default. Public (no session): `/api/health`, `/api/setup/**`, `/api/auth/**`, `/api/docs`, and the root OAuth discovery documents under `/.well-known/`. Self-authenticating (no session, own check): `/api/worker-self/**` (the calling worker, by source IP + worker token — see **Worker-Self Endpoints**) and `/api/rex-gateway/**` (the Rex gateway — see **Rex Gateway**). `/mcp` authenticates with OAuth access tokens.

## First-Run Setup

On a fresh install, the SQLite auth database is empty. Navigating to any page redirects to `/setup`, where the first user is created as `admin` (`create-admin` uses the admin plugin's create-user server-side). This is the only way to create the initial admin — the `create-admin` endpoint is disabled once any user exists (returns 409).

**There is no self-registration**: `emailAndPassword.disableSignUp` turns off better-auth's `/api/auth/sign-up/email` (400 even from a trusted origin), so accounts come only from the setup and from admins (`/api/users`, the admin plugin). Before, anyone who could reach the dashboard could create a regular account there.

The setup form asks for a username too (prefilled from the email's local part until edited; `create-admin` / `create-admin-passkey-token` accept `username`, default the local part).

After the initial admin, additional users (with `user` or `admin` role) can be created by an existing admin via the Users modal in the sidebar (or the `create_user` MCP tool), both backed by the `/api/users` REST API.

## Usernames

Every user has a **username** (better-auth `username` plugin, column `user.username`, unique; `displayUsername` is off). Rules (`shared/username.ts`, shared by the dashboard hints and the server; the plugin's `usernameValidator` applies the same after lower-casing, so `/api/auth/update-user` and internal-adapter writes follow them too): lower case, 2–31 characters, a letter first, then letters, digits, `-` and `_`; names of system accounts of the worker image (`root`, `agent`, `sshd`, `docker`, …) and Agentor's own (`rex`, `agentor`) are reserved. Uppercase input is lower-cased.

- **Sign-in**: the login field takes an email or a username (no `@` → `POST /api/auth/sign-in/username`).
- **Created**: `POST /api/users` takes an optional `username`; without one the email's local part (folded to the rules) or its first free numbered variant is used. A requested name that is invalid → 400, taken → 409. A better-auth `databaseHooks.user.create.before` gives users created through better-auth's own endpoints (admin `create-user`, sign-up) the same derived name.
- **Changed**: by the user (Account → Profile, `PATCH /api/account/profile { username }` or better-auth's `update-user`) and by admins (`PATCH /api/users/:id`). 409 when taken.
- **Rex**: the username is the user's Unix account on the Rex gateway; a change renames the account (@docs/rex.md → Per-user accounts).
- **Existing users** (created before usernames) get one at startup (`backfillUsernames`): the name of their Rex gateway account if they had one (so their Rex host entry keeps working), else the email's local part — a free variant when taken.
- Returned by `/api/account/me`, `/api/users` and the session (`user.username`).

## Roles

Two roles: `admin` and `user`.

- **admin** — sees and manipulates all resources across all users, manages other users, edits (and resets) the built-in default environment, and accesses admin-only endpoints (system settings, updates, logs).
- **user** — sees only their own resources plus the built-in default environment (read-only).

A **worker** acting on the platform (platform proxy, worker MCP endpoint) always acts as its owner with the role forced to `user` — even when the owner is an admin — plus the worker policy (see **Worker Policy**).

## Resource Ownership

User-owned resources carry a `userId` field populated from the authenticated session on creation. Each user's data lives in its own subtree under `<DATA_DIR>/users/<userId>/`:

| Resource | Storage | Owner |
|----------|---------|-------|
| Workers | `users/<userId>/workers.json` | `WorkerRecord.userId` |
| Port mappings | `users/<userId>/port-mappings.json` | `PortMapping.userId` (copied from the target worker) |
| Domain mappings | `users/<userId>/domain-mappings.json` | `DomainMapping.userId` (copied from the target worker) |
| Custom environments | `users/<userId>/environments.json` | `Environment.userId` |
| Env vars | `users/<userId>/env-vars.json` | file path is the owner id |
| Inbound SSH public key | `users/<userId>/ssh/authorized_keys` | file path is the owner id |
| SSH key pairs | `users/<userId>/ssh-keys.json` (mode 0600, never bind-mounted) | file path is the owner id — strictly private, no admin view |
| Rex gateway access | `users/<userId>/rex.json` (mode 0600, holds the gateway token) | file path is the owner id |
| Usage state | `users/<userId>/usage.json` | file path is the owner id |
| OAuth credentials | `users/<userId>/credentials/` (`claude.json`, `codex/auth.json`, `antigravity.json`) | file path is the owner id |
| Worker workspace (dir mode) | `users/<userId>/workspaces/<id>/` | owned by the worker |
| Worker agent data (dir mode) | `users/<userId>/agents/<id>/` | owned by the worker |

The one built-in resource, the **default environment**, lives at `<DATA_DIR>/defaults/environments.json` with `userId: null` and `builtIn: true`. It is seeded from `server/built-in/environments/default.json` only when missing (never overwritten), visible to everyone, editable by admins only (a non-admin `PUT` → 403 "Only admins can modify the default environment"), never deletable (400), and restorable by admins with `POST /api/environments/:id/reset`.

List endpoints merge the default with the caller's own rows: admins see every user's data plus the default, regular users their own rows plus `userId === null`. Single-resource endpoints (GET/PUT/DELETE) verify ownership (`user.id === resource.userId` or admin role) and return 403 for unauthorized access. Account routes (env vars, SSH keys, Rex, OAuth apps) always use the session user's own id — admins see only their own.

**Environment ownership on workers**: `POST /api/containers`, `PATCH /api/containers/:id`, the worker-self settings PATCH and import accept only the default environment or one owned by the **worker's owner** (`environmentUsableBy`) — for admins too, so an admin cannot hand someone's worker an environment whose scripts and env vars another user controls. A foreign environment → 403, an unknown one → 400; no container is created. Attached SSH keys must belong to the worker's **owner** (400 otherwise), so an admin cannot attach their own keys to someone else's worker. Docker-in-Docker and host mounts are admin decisions (see **Multi-User Hardening**).

A background orphan sweeper (`server/utils/orphan-sweeper.ts`) runs at startup and every 10 minutes: it reads the auth DB's `user` table and, for any candidate `userId` present in any per-user store (incl. SSH keys and Rex records) whose row is no longer in the auth DB, first removes all of that user's workers — active and archived: containers, volumes (or directory-mode data), imported images, port / domain mappings (Traefik is reconciled afterwards) — then drops the user from every in-memory store, removes their Rex gateway account and recursively removes `<DATA_DIR>/users/<userId>/`. Sweeps never overlap (a caller arriving mid-sweep waits for one follow-up sweep); `DELETE /api/users/:id` waits for that sweep before answering. As a safety net nothing is swept while the auth database holds no users at all. A container whose owner no longer exists gets 401 from every worker-self route.

## Architecture

### Database

better-auth stores users, sessions, accounts, verification tokens, passkeys, and the OAuth provider's tables (`oauthClient`, `oauthConsent`, `oauthAccessToken`, `oauthRefreshToken`, `jwks`, …) in `<DATA_DIR>/auth.db` (SQLite). Migrations run automatically on startup via `getMigrations()`.

Application data remains in JSON files (via the JSON stores) — SQLite is only used for auth.

### Server

| Component | File | Purpose |
|-----------|------|---------|
| Auth instance | `orchestrator/server/utils/auth.ts` | `betterAuth()` configuration with admin, passkey, jwt, mcp and cimd plugins, session config, migration runner, `resolveMcpConfig()` |
| Auth handler | `orchestrator/server/api/auth/[...all].ts` | Catch-all that forwards `/api/auth/*` to `auth.handler()` |
| Middleware | `orchestrator/server/middleware/auth.ts` | Global Nitro middleware that resolves the caller on every non-public `/api/*` request (browser session, or a single-use internal capability), enforces a trusted `Origin` on cookie-authenticated mutations (CSRF), applies the worker policy when the caller is a worker, and populates `event.context.auth` |
| Helpers | `orchestrator/server/utils/auth-helpers.ts` | `AuthContext`, `requireAuth(event)`, `requireAdmin(event)`, `canAccessResource(...)`, `requireResourceAccess(...)`, `requireContainerAccess(event, container)`, `requireRunningContainerAccess(...)`, `isTrustedRequestOrigin(origin, host)`, `authenticateWsPeer(peer)` |
| Internal auth | `orchestrator/server/utils/internal-auth.ts` | Single-use, 60 s internal capabilities (`x-agentor-internal-auth`) with which MCP tool calls and worker platform-proxy calls re-dispatch to REST routes (over loopback) as the caller |
| Worker auth | `orchestrator/server/utils/worker-auth.ts` | `requireWorkerSelf(event, { allowQueryToken })`, `getWorkerToken(target)`, `rejectBrowserRequests(event)`, `resolveWorkerEnvironment(ctx)`, `requirePlatformAccess(ctx, min)`, `requireExposedApi(ctx, api)`, `resolveWorkerOwnerAuth(ctx)` |
| Worker token | `orchestrator/server/utils/worker-token.ts` | `mintWorkerToken()`, `workerTokensMatch()` (constant time), the per-container token cache (read back from `docker inspect`) |
| Worker policy | `orchestrator/server/utils/worker-policy.ts` | `workerMayCall(method, path, access)` + `normalizeApiPath(path)` |
| Worker privileges | `orchestrator/server/utils/worker-privileges.ts` | Who may enable Docker-in-Docker / set host mounts (`ALLOW_USER_DOCKER`, `ALLOW_USER_HOST_MOUNTS`), `effectiveDockerEnabled`, `environmentUsableBy` |
| Service proxy | `orchestrator/server/utils/service-proxy.ts` + `service-proxy-headers.ts` | Editor / desktop proxies into a worker: add the worker token, strip dashboard credentials both ways |
| Rex gateway | `orchestrator/server/utils/rex-gateway.ts` + `rex-store.ts` | `RexGatewayManager.authenticate(token, remoteAddress)`; per-user gateway tokens |
| User admin | `orchestrator/server/utils/user-admin.ts` | `/api/users` + `/api/account` logic on better-auth's server API / internal adapter |
| OAuth apps | `orchestrator/server/utils/oauth-apps.ts` | A user's authorized OAuth applications (consents) and their revocation |
| Setup endpoints | `orchestrator/server/api/setup/status.get.ts` + `create-admin.post.ts` | First-run detection and initial admin creation |

### `AuthContext`

```ts
interface AuthContext {
  user: { id; email; name; role? };
  session?: { id; token; userId; expiresAt };   // absent for MCP and worker callers
  worker?: { workerId; containerName; access: 'self' | 'owner' };  // a worker acting as its owner
}
```

`worker` is set only by `resolveWorkerOwnerAuth()`: the owner is re-read from the auth database (`internalAdapter.findUserById`; deleted or banned → 401), `role` is forced to `user`, and the worker's identity and platform access are attached. The internal capability minted for a platform-proxy or worker-MCP call carries this context, so every route sees `auth.worker` and the middleware applies the worker policy.

### Secret

`BETTER_AUTH_SECRET` (env var) is used to sign session cookies. If unset, a random 32-byte secret is generated on first run and persisted to `<DATA_DIR>/auth.secret`.

### WebSocket Authentication

WebSocket upgrade requests include the browser's session cookie automatically. Two checks run before a cookie-authenticated socket opens:

1. **Origin** (`isAllowedWsOrigin(peer)` in `ws-utils.ts`) — browsers send the SameSite=Lax cookie with upgrades from same-site pages (e.g. a worker's domain mapping on the dashboard's base domain), and WebSockets are not subject to CORS, so the page origin must be a trusted origin (the CSRF list) or the origin of the requested host. A client without `Origin` is not a browser page and cannot ride on someone else's cookie, so it is allowed.
2. **Session** — `authenticateWsPeer()` reads the cookie from `peer.request.headers`, calls `auth.api.getSession({ headers })`, and returns the auth context or `null`.

Applied to:
- `server/utils/terminal-handler.ts` — terminal WS (`/ws/terminal/:id[/:window]`, window index or `@N`); closes with 4400 bad URL / 4401 not signed in / 4403 forbidden (other user's worker or untrusted origin) / 4404 worker not found / 1011 attach failed
- `server/utils/ws-utils.ts` — relay handlers used by the editor (`/editor/:id/**`) and desktop (`/ws/desktop/:id`) — origin + session + container ownership before opening the backend connection; the backend connection carries the worker token and none of the dashboard's credentials (see **Editor & Desktop Proxies**)
- `server/routes/ws/logs.ts` — log stream (origin + admin)
- `server/routes/editor/[containerId]/**` and `server/routes/desktop/[containerId]/**` — HTTP proxies (session + ownership on every request)

The Rex attach socket (`/ws/rex/attach/…`) does not use cookies — see **Rex Gateway**.

### Client

| Component | File | Purpose |
|-----------|------|---------|
| Auth composable | `orchestrator/app/composables/useAuth.ts` | Wraps `createAuthClient` from `better-auth/vue` + `adminClient()` + `passkeyClient()` + `oauthProviderClient()`; exposes `session`, `user`, `isLoggedIn`, `isAdmin`, `signIn`, `signOut`, `client`, plus `isOAuthAuthorizationPage()` / `followOAuthRedirect()` |
| Route guard | `orchestrator/app/middleware/auth.global.ts` | Global Nuxt route middleware — redirects to `/setup` on first run, `/login` when no session (offline page when the server is unreachable) |
| Login page | `orchestrator/app/pages/login.vue` | Email/password + passkey sign-in; continues OAuth authorizations |
| Consent page | `orchestrator/app/pages/oauth/consent.vue` | OAuth consent screen for MCP clients |
| Setup page | `orchestrator/app/pages/setup.vue` | Initial admin creation (password or passkey) |
| Users modal | `orchestrator/app/components/UsersModal.vue` | Admin-only user management via `/api/users` |
| Account modal | `orchestrator/app/components/AccountModal.vue` | Profile & security, env vars, SSH (inbound key + key library), agent logins, Rex, MCP access |
| Sidebar footer | `orchestrator/app/components/AppSidebar.vue` | Account button + sign out, pinned to the bottom of the sidebar |

## OAuth 2.1 Provider (MCP clients)

better-auth also acts as the OAuth 2.1 authorization server for MCP clients (AI agents such as Claude Code) — `jwt()` + `mcp()` from `@better-auth/mcp` + `cimd()` from `@better-auth/cimd`, enabled unless `MCP_ENABLED=false` or the public URL is plain http on a non-loopback host. Details in @docs/mcp.md; the essentials:

- **Endpoints**: `/api/auth/oauth2/{authorize,token,register,consent,userinfo,…}`, AS metadata at `/.well-known/oauth-authorization-server/api/auth`, protected-resource metadata at `/.well-known/oauth-protected-resource/mcp`, JWKS at `/api/auth/jwks`. Discovery for any resource under `/api/worker-self/` answers 404 (the worker MCP endpoint has no OAuth).
- **Clients** register dynamically (DCR, public + PKCE) or via Client ID Metadata Documents. Users approve them on `/oauth/consent`; signing in from an authorization redirect continues it automatically.
- **Access tokens** are JWTs bound to `<public URL>/mcp` with scope `agentor` (full access as the user). They authenticate `/mcp` only — never the REST API directly. The MCP endpoint re-checks the user (exists, not banned) and the user's consent for the client on every request.
- **Revocation**: Account modal → MCP access → Revoke, or `DELETE /api/account/oauth-apps/:clientId` — deletes the consent and the client's refresh / access tokens; the MCP endpoint rejects the client immediately.
- **REST access for MCP tool calls**: tools re-dispatch to REST routes over loopback HTTP with a single-use internal capability (`internal-auth.ts`), so `event.context.auth` is the MCP caller and all existing ownership / role checks apply unchanged. Routes needing a real browser session (better-auth's own `/api/auth/*` account endpoints, `set-password`) are excluded from MCP.

## Admin-only Endpoints

- `GET /api/settings` — system configuration
- `GET/DELETE /api/logs`, `GET /api/log-sources` — log query, clear, sources
- `POST /api/updates/apply`, `/check`, `/prune` — image updates
- `PUT /api/environments/:id` on the default environment, `POST /api/environments/:id/reset` — the default environment
- `/api/users/**` — user management (list, create, update name/email/role, set password, delete). An admin cannot demote or delete themselves.
- `POST /api/auth/admin/*` — better-auth's own admin plugin endpoints (session-only; the dashboard and MCP use `/api/users`)
- `WS /ws/logs` — live log stream

All other authenticated endpoints are accessible to both admins and regular users (subject to resource ownership).

## Worker-Self Endpoints (no session needed)

A dedicated set of endpoints under `/api/worker-self/*` is reachable from inside worker containers **without any session cookie or API key**. They are listed in `PUBLIC_API_PREFIXES` in `server/middleware/auth.ts`, so they bypass session validation; each handler authenticates the caller itself.

**`requireWorkerSelf(event)`** (`server/utils/worker-auth.ts`):

1. Reads the source IP from `event.node.req.socket.remoteAddress` (stripping any `::ffff:` IPv4-mapped prefix).
2. Lists managed Docker containers (`agentor.managed=true` — never the Traefik or Rex gateway containers, which carry other label values) and matches each container's IP on `dockerNetwork` (`agentor-net`) against the source IP. The IP→containerName map is cached for 3 seconds, refreshed on a miss (one shared in-flight refresh, short negative cache for unknown IPs) and treated as stale after any worker container start, so a just-started worker is recognised on its first call. An unknown caller → 401.
3. Requires the **worker token** of that container (see **Worker Token**): `X-Agentor-Worker-Token: <token>`, or `Authorization: Bearer <token>`, or — only on the worker MCP endpoint (`allowQueryToken`) — `?token=`. Missing or wrong → 401 "worker token missing or invalid" (checked before the state check, so a caller without the token learns nothing about the worker it pretends to be). The Docker API not answering → 503.
4. Resolves the containerName to the in-memory `ContainerInfo` (`findByContainerName()`); a container without a worker record (its owner was deleted) → 401, a worker that is not `running` → 409.
5. Runs **`rejectBrowserRequests(event)`** — after the caller check, so callers outside the Docker network still get their 401. Worker-self routes trust everything that comes from a worker's IP, which includes web pages open in the worker's Chromium (agents browse arbitrary sites). A request is refused with 403 when it carries `Origin` or `Sec-Fetch-Site` (a browser made it: CSRF), or a `Host` other than the orchestrator's internal host name (`agentor-orchestrator`, from `worker-endpoint.ts`), `localhost` or an IP literal (a DNS-rebinding page — over plain http browsers send neither `Origin` nor `Sec-Fetch-*` on same-origin GETs, so only the host gives it away; without this, any page could read `/ssh-keys`). CLIs, curl and MCP clients send none of these.
6. Returns `{ container, userId, containerName, workerId }`.

**Gates on top of the caller check:**

Both gates read the environment the worker **runs** (`resolveWorkerEnvironment`: the environment its container was built with, with that environment's current content — a switched `environmentId` applies only on rebuild, @docs/environments.md → When changes apply):

- `requireExposedApi(ctx, api)` — the environment's `exposeApis` flag for the port-mapping, domain-mapping and usage routes (403 when off; fails open when no environment resolves). The `*-mapper/status` routes are not gated.
- `requirePlatformAccess(ctx, min)` — the environment's **`platformAccess`**: `none` (only the exposed worker APIs), `self` (the worker may change its own scripts, display name and repositories and rebuild / restart itself), `owner` (additionally the platform proxy, the worker MCP endpoint and switching environments). 403 names the environment setting. A worker whose assigned environment is missing and that does not run an existing one gets `none` (fails closed — falling back to the default's usually `owner` level would hand an untrusted-code worker the whole platform). Editing the environment's level applies at once; `$AGENTOR_PLATFORM_ACCESS` / `$EXPOSE_*` and the agents' `agentor` MCP entry change on the next start.

Every mutation is scoped to the calling worker only — `workerId` / `workerName` body fields are ignored, list endpoints filter by the caller's `containerName`, delete endpoints reject (403) operations on another worker's mappings, and the `*-mapper/status` routes count only the caller's own mappings.

| Method | Path | Gate | Notes |
|--------|------|------|-------|
| `GET`  | `/api/worker-self/info` | — | `{ workerId, containerName, userId, status, displayName, environmentId, environmentName, platformAccess, exposeApis }` |
| `GET`  | `/api/worker-self/settings` | — | The worker's settings + its environment's relevant fields (`WorkerSelfSettings`) |
| `PATCH` | `/api/worker-self/settings` | `self` | `displayName`, `setupScript`, `initScript`, `repos`; `environmentId` needs `owner` (+ environment ownership); mounts and SSH keys → 403 |
| `POST` | `/api/worker-self/rebuild` | `self` | 202; runs after the response; 409 while a rebuild runs |
| `POST` | `/api/worker-self/restart` | `self` | 202; runs after the response |
| `GET`  | `/api/worker-self/platform-guide` | — | `text/markdown` |
| `GET`  | `/api/worker-self/ssh-keys` | — | The key pairs the user attached to this worker, incl. private keys (attaching is the user's explicit choice) |
| `ALL`  | `/api/worker-self/platform/**` | `owner` | Platform proxy (see **Worker Policy**) |
| `POST` | `/api/worker-self/mcp` | `owner` | Worker MCP endpoint (see @docs/mcp.md) |
| `GET`  | `/api/worker-self/port-mapper/status` | — | The caller's own counts |
| `GET` / `POST` | `/api/worker-self/port-mappings` | `exposeApis.portMappings` | Only the caller's mappings / creates for the caller |
| `DELETE` | `/api/worker-self/port-mappings/:port` | `exposeApis.portMappings` | 403 for another worker's mapping |
| `GET`  | `/api/worker-self/domain-mapper/status` | — | `enabled`, `baseDomains`, `baseDomainConfigs`, the caller's own counts |
| `GET` / `POST` | `/api/worker-self/domain-mappings`, `POST …/batch` | `exposeApis.domainMappings` | Only the caller's mappings / creates for the caller |
| `DELETE` | `/api/worker-self/domain-mappings/:id` | `exposeApis.domainMappings` | 403 for another worker's mapping |
| `GET` / `POST` | `/api/worker-self/usage`, `…/usage/refresh` | `exposeApis.usage` | Scoped to the worker's owner |
| any | any other `/api/worker-self/*` path | — | JSON 404 (instead of the SPA's HTML 200) |

The dashboard-facing `/api/port-mappings`, `/api/domain-mappings` and `/api/usage` routes still require a session cookie that workers do not have.

### Worker Token

The source address alone is not an identity: every worker of every user sits on the same `agentor-net` bridge with root (passwordless sudo) and `NET_RAW` / `NET_ADMIN`, so it can spoof another worker's address, and relays in a worker (the socks5 app, CDP) originate traffic from that worker's address. The second factor is a per-container secret (`server/utils/worker-token.ts`):

- **Minted at every container creation** — create, rebuild, unarchive, import — as 32 random bytes (base64url, 43 characters, URL-safe) and baked into the container env as `AGENTOR_WORKER_TOKEN`, the only place it is stored. The orchestrator keeps it in memory per container (keyed by container name, verified against the container id) and reads it back from `docker inspect` (`Config.Env`) after a restart. It is never persisted, logged or returned by any API, and a rebuild invalidates the old token.
- **Reserved and withheld**: `AGENTOR_WORKER_TOKEN` is listed in `WORKER_SYSTEM_ENV_VARS` (account and environment env vars cannot set it) and never leaves in an export — the agents' MCP configs, which carry the token in the worker MCP URL, are redacted in `agents.tar.gz` and in the logs (`mcp?token=***`).
- **Worker side**: every caller sends it — the `agentor` CLI and the boot's fetches (settings, platform guide, SSH keys) as `X-Agentor-Worker-Token`, and the agents' MCP registration as `$ORCHESTRATOR_URL/api/worker-self/mcp?token=…` (some agent CLIs cannot send headers to an MCP server). Scripts use `agentor` or `curl -H "X-Agentor-Worker-Token: $AGENTOR_WORKER_TOKEN" "$ORCHESTRATOR_URL/api/worker-self/…"`. The Rex attach client runs in the Rex gateway, not in workers, and is unaffected.
- **Legacy containers** created before worker tokens existed have none in their env: they stay identified by their address alone (one warning per container) until they are rebuilt.

Both factors are needed: a token is bound to its container's address (another worker presenting it is refused), and an address without the token is refused.

### Service Gate

code-server and noVNC have no authentication of their own (`--auth none`). Inside the worker they listen on loopback only — code-server on `127.0.0.1:8444`, websockify on `127.0.0.1:6081`, x11vnc on `localhost:5900` — and `/opt/agentor/bin/service-gate` (dependency-free Node, a supervised daemon started by the display and editor boot phases) listens on `0.0.0.0:8443` → `:8444` and `0.0.0.0:6080` → `:6081`. It forwards HTTP and WebSocket upgrades faithfully (streamed, nothing buffered) only when the request carries the container's token in `X-Agentor-Worker-Token` (read from PID 1's environment, so a variable exported by the boot cannot shadow it), strips that header before forwarding, and answers 403 to everything else — without a token it refuses every request. So other workers on the bridge can no longer open a terminal or the desktop in someone else's worker.

### Editor & Desktop Proxies

The dashboard's `/editor/<id>/` and `/desktop/<id>/` HTTP proxies and their WebSocket relays (`service-proxy.ts`, `ws-utils.ts`) add the worker token and never forward the dashboard's credentials (`service-proxy-headers.ts`): the `cookie` header loses the session cookies (`agentor.*` / `better-auth.*`, also with `__Secure-` / `__Host-` prefixes; other cookies such as code-server's own stay), `authorization`, `proxy-authorization`, `x-agentor-internal-auth` and any client-supplied `x-agentor-worker-token` are dropped, and `Set-Cookie` response headers that would set, overwrite or delete a dashboard session cookie are removed. A worker (root inside, possibly running untrusted code) can therefore no longer lift the viewer's session — an admin's, when an admin opens the pane.

## Worker Policy

Workers whose environment grants `platformAccess: 'owner'` can use the whole REST API **as their owner** through two entry points: the platform proxy (`/api/worker-self/platform/<path>` → `/api/<path>`) and the worker MCP endpoint. Both re-dispatch to the real routes over loopback (`server/utils/loopback.ts`) with an internal capability whose `AuthContext` has the role `user` and `worker` set. The `/api` middleware then checks `workerMayCall(method, path, access)` (`server/utils/worker-policy.ts`) for every such request — one place covers both entry points:

- Only `owner` access reaches the platform at all; `self` workers are limited to the worker-self routes.
- Allowed methods: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS.
- Denied (403 "not available to workers"), any method: `/api/worker-self/**` (recursion; those routes identify callers by source IP + worker token), `/api/auth/**`, `/api/setup/**`, `/api/account/**` (the owner's account settings and secrets: env vars, SSH private keys, the inbound key, OAuth apps, profile, password, agent logins, Rex), `/api/users/**`, `/api/rex-gateway/**`, `/api/containers/import`, `/api/containers/{id}/export`.
- Paths are normalized before matching (`normalizeApiPath`): dot segments resolved, percent-decoded (a `..` that only appears after decoding is refused), lower-cased, duplicate and trailing slashes removed — `%61ccount`, `%2e%2e`, `..%2f`, `//` and upper case cannot slip past.
- Admin-only routes already refuse because of the role downgrade.
- Routes add their own worker checks where a regular user may do something a worker must not: `POST /api/containers` and `PATCH /api/containers/:id` refuse host bind `mounts` and SSH key attachments from `auth.worker` callers (`allowMounts` / `allowSshKeys: false`); Docker-in-Docker follows the regular-user rule (`ALLOW_USER_DOCKER`).
- **This is not a sandbox.** `owner` is the owner's full power minus the denied routes: such a worker can create workers on any of the owner's environments, exec into and delete the owner's other workers and edit the owner's environments. The environment's git provider withholding, network policy and Expose APIs flags therefore constrain only workers at `none` / `self` — use those levels for untrusted code.

The proxy forwards only `Content-Type`, `Accept` and `Content-Length` request headers (cookies, authorization, origin, a caller-supplied internal auth header and forwarding headers are dropped), streams bodies in both directions, aborts the upstream call when the worker disconnects, drops `set-cookie` and hop-by-hop response headers, and logs non-GET calls. The worker MCP endpoint hides the tools the policy forbids (`isToolAvailableTo`).

## Rex Gateway

The Rex terminal gateway (`agentor-rex`, see @docs/networking.md and @docs/worker.md) authenticates its calls back to the orchestrator with **two factors**, checked by `RexGatewayManager.authenticate(token, remoteAddress)`:

1. **Source address** — the request must come from the gateway container's IP on `agentor-rex-net` (taken from the socket, never from headers; re-resolved at most once a second when unknown, e.g. right after a restart). Anything else → 403 "Only the Rex gateway may call this endpoint" — checked first, so a caller from the host or a worker learns nothing about tokens.
2. **Token** — the gateway token of a user with Rex access (SSH or Tailscale on; `users/<userId>/rex.json`, mode 0600; 32 random bytes, base64url; compared in constant time via a hash). It is rotated whenever the account comes back after all access was off. A missing, invalid or revoked token → 401.

The gateway runs only on `agentor-rex-net` (the orchestrator joins it as well), never on `agentor-net`, so gateway accounts cannot reach workers' unauthenticated services, and its `agentor.managed=rex` label keeps it out of worker discovery and worker-self IP resolution. Workers cannot call `/api/rex-gateway/**` (worker policy).

- **Bans**: a banned user (better-auth admin ban, read from the auth database; an expired ban no longer counts) is treated as having Rex off — the gateway routes refuse (403 / close 4403; a deleted user → 401 / 4401) and the gateway sync removes the account within one 15 s tick; unbanning restores it while Rex access is still on.
- **Startup**: until the Rex store and the worker list are loaded, `authenticate()` answers 503 (the attach socket closes with 1013, which the client retries); after that it waits up to 10 s for the first gateway sync.
- **`POST /api/rex-gateway/windows`** (public prefix, self-authenticating; tag Internal, `x-mcp: false`): `Authorization: Bearer <token>`; the worker must belong to the token's user (404 otherwise) and run (409); 503 while the orchestrator starts.
- **`POST /api/rex-gateway/sessions`** (same authentication): creates a worker **owned by the token's user** for a session the user created in Rex, with the same validation as `POST /api/containers` for that user (no mounts, no SSH keys; the environment must be the default or the user's own — a chosen environment that is gone falls back to the default); 409 when the user turned it off.
- **`/ws/rex/attach/:workerId/:windowId?token=…`**: the token as a query parameter (never logged) + the gateway source address + worker ownership; closes with 4400 bad URL, 4401 bad / revoked token, 4403 not from the gateway, not the user's worker or a banned user, 4404 worker not running or window gone, 1011 attach failed or the windows could not be listed, 1013 orchestrator still starting. The attach client (`agentor-attach`) exits only on 4404; on 4400 / 4401 / 4403 it keeps the message on screen and retries every 30–60 s (re-reading the token), on 1011 / 1013 it reconnects quickly.
- **Provisioning**: the token reaches the gateway account through `ensure-user` (input in a root-only exec environment variable, not argv or stdin; written as the user with mode 0600), which also records the owning Agentor user id — an account registered to a different owner is wiped and recreated. A gateway account accepts SSH logins only while the user's SSH access is on (group `agentor-rex-ssh`) and only with the user's inbound SSH public key (Account → SSH, `PUT /api/account/ssh-key`). Tailscale access makes the account's Rex server a device in the user's own tailnet, which only the Tailscale login that signed it in may reach (Rex's node-owner rule); the one-time auth key is never stored. Turning all access off, a ban or deleting the user removes the account. Gateway accounts can reach only Docker's DNS and the orchestrator's port — plus public internet addresses while Tailscale access is on (see @docs/rex.md → Egress).
- **`GET` / `PUT /api/account/rex`** and **`POST /api/account/rex/tailscale/logout`** are ordinary session routes (Account tag; denied to workers).

## Multi-User Hardening

What keeps users — and the code their workers run — apart:

- **Worker identity**: source address + per-container worker token on every worker-self call (**Worker Token**); code-server and noVNC sit behind the token-checking service gate (**Service Gate**); the dashboard's editor / desktop proxies add the token and strip the dashboard's credentials (**Editor & Desktop Proxies**).
- **Docker-in-Docker** runs a worker privileged — root on the host. Only admins may enable it (the default environment and admins' own environments) unless `ALLOW_USER_DOCKER=true` (default `false`); regular users' environments are built without it, whatever they store. **The default environment ships with Docker on: switch it off before giving untrusted users accounts**, since everyone may use it.
- **Host bind mounts** are admin-only unless `ALLOW_USER_HOST_MOUNTS=true` (default `false`), with path validation (no Docker / containerd socket or state, `/proc`, `/sys`, `/dev`, orchestrator data dir; normalized absolute paths). A writable mount also lets a worker plant symlinks that a later mount follows.
- **Environments**: a worker uses the default or one of its owner's environments; deleting one in use needs `force` (@docs/environments.md).
- **Domain mappings** cannot claim the dashboard host or the public-URL host, exactly or through a wildcard (409; `Config.reservedHosts`), and the dashboard router outranks every mapping (priority 1,000,000) — @docs/networking.md.
- **Traefik** mounts only `<DATA_DIR>/traefik/` (read-only), never the users' keys, tokens or the auth database.
- **Exports** leave out agent logins, the VS Code tunnel login, SSH host keys, the git CLIs' and Docker's credential stores, `/tmp` and the worker token (@docs/production.md).
- **Deleted users** lose their workers, volumes and routes at once; **banned users** lose Rex access and the platform proxy / worker MCP (401).
- **Rex gateway accounts** reach only Docker's DNS and the orchestrator (with Tailscale access also public internet addresses, never private ranges).

**Residual risks** (by design, or not addressed yet):

- **Docker-in-Docker where enabled** (as shipped: the default environment; admins' environments; everyone with `ALLOW_USER_DOCKER=true`): code in such a worker is root on the host and can read every user's data, SSH keys and `auth.secret`. Give Docker environments to trusted users only.
- **One shared bridge**: all workers sit on `agentor-net` with inter-container traffic allowed. Services without authentication of their own stay reachable by other workers: the chromium app's CDP port and the socks5 app (both bind `0.0.0.0` for port mappings, @docs/apps.md), and anything an agent starts on `0.0.0.0`. The SSH app accepts only the owner's key.
- **Editor / desktop content runs on the dashboard's origin** (`/editor/<id>/`, `/desktop/<id>/`). Credentials are no longer forwarded, but script a compromised worker serves there is same-origin with the dashboard: while the pane is open it can call the API with the viewer's (HttpOnly) session cookie. Open Editor / Desktop panes only for workers you trust — an admin especially; serving worker content from a separate origin would remove this.
- **Platform access `owner`** is the owner's full power (see **Worker Policy**); git provider withholding, the network policy and the Expose APIs flags constrain only `none` / `self` workers.
- **Rex gateway accounts** share one container: they can list each other's processes (`hidepid` would need `CAP_SYS_ADMIN`).
- **Legacy workers** created before worker tokens are identified by address alone until they are rebuilt — rebuild every worker after upgrading.

## Layered Auth (Basic Auth)

The Traefik dashboard basic auth (`DASHBOARD_AUTH_USER` / `DASHBOARD_AUTH_PASSWORD`) still works as an **additional** protection layer in front of the orchestrator. It operates at the reverse proxy level — if enabled, users must pass basic auth first, then sign in with their Agentor account. The two are independent and complementary.

## Testing

Tests run as admin by default via Playwright's `globalSetup`:

1. `tests/global-setup.ts` — runs once before all tests. Polls `/api/health`, creates the admin user if needed via `/api/setup/create-admin`, signs in, and saves the session cookies to `tests/.auth/admin-api.json` (for API tests) and `tests/.auth/admin-ui.json` (for UI tests).
2. `tests/playwright.config.ts` — points each project's `storageState` at the corresponding saved file, so every test's `request` / `page` fixture is pre-authenticated.

### Testing authentication flows

- `tests/api/auth.spec.ts` — sign in, sign out, session retrieval, 401 responses on protected endpoints, Origin header enforcement.
- `tests/api/setup.spec.ts` — setup status endpoint, 409 when users already exist, email validation.
- `tests/api/authorization.spec.ts` — admin vs user access, ownership filtering, admin-only endpoint rejection.
- Worker-self, worker policy and platform proxy tests run commands **inside** a worker through the exec route (`tests/helpers/worker-exec.ts`), so the calls come from the worker's own address.

### Fresh unauthenticated contexts

Tests that need to test unauthenticated behavior or a specific user session use `playwrightRequest.newContext({ storageState: { cookies: [], origins: [] }, extraHTTPHeaders: { Origin: BASE_URL } })` to bypass the project-level admin session. The Origin header is required because better-auth rejects POST requests without an Origin/Referer as CSRF protection.

### Terminal WebSocket auth

The `TerminalWsClient` helper reads cookies from `tests/.auth/admin-api.json` and passes them as a `Cookie` header on the WebSocket upgrade (without an `Origin` header, which the origin check allows), so terminal tests connect as admin without additional setup.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BETTER_AUTH_SECRET` | auto-generated | Session signing secret. If empty, a random 32-byte hex is generated and written to `<DATA_DIR>/auth.secret` on first run. |
| `BETTER_AUTH_URL` | dashboard URL, else `http://localhost:3000` | Public base URL: better-auth's `baseURL`, the OAuth issuer origin and the MCP resource origin. See `.env.example`. |
| `BETTER_AUTH_TRUSTED_ORIGINS` | — | Extra comma-separated origins to accept on mutations' and WebSocket upgrades' `Origin` header. `localhost:3000`, `127.0.0.1:3000`, `BETTER_AUTH_URL`, and the dashboard subdomain (`DASHBOARD_SUBDOMAIN.DASHBOARD_BASE_DOMAIN`, both http and https) are always trusted automatically. |
| `BETTER_AUTH_RP_ID` | `${DASHBOARD_SUBDOMAIN}.${DASHBOARD_BASE_DOMAIN}` | WebAuthn Relying Party ID for passkeys. Only relevant when passkeys are enabled. Override to use a parent domain so one passkey works across multiple subdomains. |

## Passkeys

Agentor supports passkey (WebAuthn) authentication via the [better-auth passkey plugin](https://www.better-auth.com/docs/plugins/passkey). Users can sign up with a passkey only, sign in with a passkey only, or use both alongside a password. The two credential types are fully orthogonal, with one invariant enforced server-side: **every user must always have at least one credential** — you cannot remove the last passkey if no password is set, and you cannot remove the password if no passkey is registered.

### When passkeys are enabled

WebAuthn requires a stable HTTPS origin and binds credentials to an `rpID`. Agentor registers the passkey plugin when **both** `DASHBOARD_SUBDOMAIN` and `DASHBOARD_BASE_DOMAIN` are set — i.e., the dashboard is reachable at `https://<subdomain>.<base>` via Traefik — or, without a Traefik dashboard, when `BETTER_AUTH_URL` is an `https://` URL (the dashboard behind an existing reverse proxy; `rpID` = its host). Otherwise the plugin is not registered and all passkey UI is hidden via the `passkeysEnabled` flag on `/api/setup/status`.

The auto-derived passkey config for a Traefik dashboard:

| Field | Value |
|-------|-------|
| `rpID` | `${DASHBOARD_SUBDOMAIN}.${DASHBOARD_BASE_DOMAIN}` (override with `BETTER_AUTH_RP_ID`) |
| `origin` | `https://${DASHBOARD_SUBDOMAIN}.${DASHBOARD_BASE_DOMAIN}` |
| `rpName` | `Agentor` |

Users **must** access the dashboard via that origin (not via `localhost:3000` or a raw IP) for passkey flows to work — the browser rejects any WebAuthn ceremony whose `rpID` doesn't match its current origin.

When disabled:
- Setup page hides the Password/Passkey toggle and forces password mode.
- Login page hides the "Sign in with passkey" button and skips conditional UI auto-fill.
- Account modal hides the Passkeys section and disables "Remove password".

### Where it shows up in the UI

| Surface | Behavior |
|---------|----------|
| **Setup page** | A `role="group"` "Sign-in method" toggle between **Password** and **Passkey**. The passkey path requests a one-shot setup token from `/api/setup/create-admin-passkey-token`, then calls `client.passkey.addPasskey({ context: token })` — this creates the admin user and binds the credential in a single browser ceremony. |
| **Login page** | "Sign in with passkey" button below the password form. Conditional UI auto-fill is also enabled, but disabled under `navigator.webdriver` to avoid races in tests. |
| **Account modal — Profile & security** | Passkeys card: registered passkeys with name, creation date and **Remove** (confirm dialog "Remove passkey"); **Add passkey** calls `client.passkey.addPasskey({ name })`. Password card: "Change password" or "Set a password" depending on `credentials.hasPassword`; **Remove password** (confirm dialog) only when the user also has a passkey. |
| **Users modal (admin)** | Admins can create users with or without a password and reset passwords. Passkeys are managed by the user themselves. |

### Passkey-first registration (the `resolveUser` callback)

The passkey plugin's `registration.requireSession` is `false`, which means the registration endpoint accepts an opaque `context` token instead of an existing session. The `resolveUser` callback in `auth.ts` consumes that token via `setup-token-store.ts`:

1. Client calls `POST /api/setup/create-admin-passkey-token` with `{ email, name }`. Server validates that no users exist yet, generates a 32-byte hex token, stores it with a 5-minute TTL.
2. Client calls `client.passkey.addPasskey({ name, context: token })` — better-auth runs the WebAuthn ceremony in the browser, then calls back to the server's verify endpoint with the same `context`.
3. The server's `resolveUser` callback consumes the token, creates the user (no password) directly via the better-auth adapter, and returns `{ id, name }` so the plugin can bind the new credential.
4. The client signs in with the passkey to establish the session.

### Credential balance enforcement

1. **`POST /api/account/remove-password`** refuses to remove the password unless the user has at least one passkey (409).
2. **`server/middleware/passkey-guard.ts`** intercepts `POST /api/auth/passkey/delete-passkey`; if deleting the targeted passkey would leave the user with zero credentials, the request is rejected with 409.

The Account modal also enforces this defensively: the only passkey cannot be removed without a password, and "Remove password" only appears when at least one passkey is registered.

### Custom server endpoints

| Endpoint | Purpose |
|----------|---------|
| `GET /api/account/credentials` | `{ hasPassword, passkeyCount }` for the current user |
| `POST /api/account/remove-password` | Removes the password credential; refuses without a passkey |
| `POST /api/account/set-password` | Sets a new password without requiring a current one |
| `POST /api/setup/create-admin-passkey-token` | One-shot 5-minute token for first-run passkey-only admin creation |

### Testing passkeys with virtual WebAuthn

The passkey UI tests use Chrome DevTools Protocol's virtual WebAuthn authenticator, installed via `tests/helpers/webauthn.ts`:

```ts
import { installVirtualAuthenticator } from '../helpers/webauthn';

const auth = await installVirtualAuthenticator(page);
try {
  // ... drive the passkey UI flow ...
} finally {
  await auth.dispose();
}
```

Tests live in `tests/ui/passkey-management.spec.ts` and `tests/api/passkey.spec.ts`.

## Trusted Origins & CSRF

better-auth rejects any POST to `/api/auth/*` without an `Origin` or `Referer` header, and rejects requests whose origin isn't in `trustedOrigins` — this is its CSRF protection. Agentor's global `/api` middleware applies the same rule to every other cookie-authenticated, state-changing request (not GET/HEAD/OPTIONS): the `Origin` header must be present and pass `isTrustedOrigin`, otherwise 403. The session cookie is SameSite=Lax, which does not stop same-site pages — such as a worker's domain mapping served on the dashboard's base domain — from posting forms; the same reasoning drives the WebSocket origin check above. Requests authenticated by an internal capability (MCP tool calls, worker platform-proxy calls) carry no cookie and are exempt. The trusted list is built automatically on startup:

1. `http://localhost:3000` + `http://127.0.0.1:3000` (direct dev access)
2. The public base URL (`BETTER_AUTH_URL`, else the dashboard URL)
3. `http(s)://<DASHBOARD_SUBDOMAIN>.<DASHBOARD_BASE_DOMAIN>` when configured via Traefik
4. Anything listed in `BETTER_AUTH_TRUSTED_ORIGINS` (comma-separated)

If you see `[Better Auth]: Invalid origin: https://foo.example.com` in the orchestrator logs, that origin isn't in the list — either set it via `BETTER_AUTH_URL` / `DASHBOARD_SUBDOMAIN` + `DASHBOARD_BASE_DOMAIN` or add it explicitly to `BETTER_AUTH_TRUSTED_ORIGINS`.
