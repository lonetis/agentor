# MCP Server

Agentor exposes two [Model Context Protocol](https://modelcontextprotocol.io) endpoints (stateless Streamable HTTP) built from one server factory:

- **`<public URL>/mcp`** — for MCP clients outside Agentor (e.g. Claude Code on a laptop), OAuth 2.1-protected. An agent connected to it can do everything the authorizing user can do in the dashboard: manage workers and their whole lifecycle and settings (incl. setup / init scripts, SSH key attachments and order), run commands, drive tmux windows and the virtual desktop, move files, manage environments, port and domain mappings, apps, account settings (profile incl. username, env vars, SSH keys, Rex access incl. Tailscale), usage — and, for admins, users, logs, settings and image updates.
- **`/api/worker-self/mcp`** — for agents **inside** a worker whose environment grants `platformAccess: 'owner'`. No OAuth: the worker is identified by its source IP plus its worker token (header, or `?token=` in the registered URL — some agent CLIs cannot send headers) and acts as its owner with the role `user`. Every worker registers it as MCP server `agentor` in each agent CLI at boot (and removes it when the access level is below `owner`), so the agent can reconfigure its own worker and the rest of the owner's platform.

The design goal is **zero duplication**: MCP tools are *generated from the REST API's OpenAPI spec* and *executed by the REST routes themselves*. A new route documented with `defineRouteMeta` is an MCP tool automatically.

```
MCP client ──OAuth 2.1──► better-auth (@better-auth/mcp: /api/auth/oauth2/*, /.well-known/*)
MCP client ──Bearer JWT─► /mcp  (server/routes/mcp.ts)
                            └─ requireMcpAuth (JWT verify: iss, aud=/mcp, scope=agentor; keys read in-process)
                               └─ resolveTokenUser (user exists, not banned, live consent for the client)
Agent in a worker ──────► /api/worker-self/mcp  (server/api/worker-self/mcp.ts)
                            └─ requireWorkerSelf (source IP on agentor-net + worker token, no browser requests)
                               └─ requirePlatformAccess('owner') + resolveWorkerOwnerAuth (owner, role user, auth.worker set)
both ─► createMcpHandler (SDK v2, stateless, 2025 + 2026-07-28 eras)
          └─ McpServer per request: tools from OpenAPI, bound to the caller, filtered (admin-only / worker policy)
             └─ tool call → buildHttpRequest → loopbackRequest(http://127.0.0.1:$PORT/api/...)
                  + x-agentor-internal-auth (single-use capability carrying the caller's AuthContext)
                └─ REST route: same validation, ownership checks, worker policy, side effects
```

## Files

| File | Role |
|------|------|
| `server/routes/mcp.ts` | The OAuth endpoint. Canonicalizes the request URL to the public resource URL (Traefik forwards plain http on an internal host; DPoP proofs / token audience use the public URL) and hands it to the handler. 404 when MCP is disabled. |
| `server/api/worker-self/mcp.ts` | The worker endpoint (tag `Worker Self`, `x-mcp: false`): `requireWorkerSelf` → `requirePlatformAccess(ctx, 'owner')` → `resolveWorkerOwnerAuth` → `handleWorkerMcpRequest`. Independent of `MCP_ENABLED`. GET / DELETE → 405. |
| `server/utils/mcp-server.ts` | The shared part: one server factory (`createAgentorMcpServer(auth)` — instructions, `agentor://guide` resource, tools bound to `auth`) and one stateless `createMcpHandler`; `useMcpRequestHandler()` (OAuth: `requireMcpAuth` + token → user + consent) and `handleWorkerMcpRequest(request, auth)` (worker: instructions prefixed with the worker preamble). |
| `server/utils/mcp-tools.ts` | OpenAPI → MCP bridge: loads `/api/docs/openapi.json` in-process, generates tools with `mcp-from-openapi`, registers the ones the caller may use (`isToolAvailableTo`), executes calls over loopback, maps responses to MCP content. |
| `server/utils/loopback.ts` | `loopbackRequest()`: node:http requests to the orchestrator's own listener — used by tool calls and by the worker platform proxy. |
| `server/utils/internal-auth.ts` | Single-use, 60 s internal auth capabilities (`x-agentor-internal-auth`) that the `/api` auth middleware redeems for the caller's `AuthContext` (incl. `worker`). |
| `server/utils/worker-policy.ts` | `workerMayCall(method, path, access)` — what a worker acting as its owner may call; enforced by the `/api` middleware, used here to filter the worker's tool list. |
| `server/utils/oauth-apps.ts` | Authorized applications per user (better-auth `oauthConsent`), revocation (consent + refresh/access tokens), the consent gate used by the OAuth endpoint. |
| `server/routes/.well-known/[...path].ts` | Forwards root-level OAuth discovery (`oauth-protected-resource[/mcp]`, `oauth-authorization-server/api/auth`) to `auth.handler`. Discovery for a resource under `/api/worker-self/` answers 404 (the worker endpoint has no OAuth; Codex probes it on `codex mcp add --url …` during the worker boot and would otherwise try an OAuth login), as does every unknown path below `/api/worker-self/` (`server/api/worker-self/[...path].ts`, instead of the SPA fallback's HTML 200 — e.g. `/api/worker-self/mcp/.well-known/openid-configuration`). |
| `server/mcp/instructions.md` | The agent-facing guide (what Agentor is, core concepts — workers with setup / init scripts, environments with platform access, SSH keys, order, port / domain mappings, apps, Rex — typical workflows such as "make a project survive rebuilds", rules of thumb). Sent as MCP `instructions` and served as the `agentor://guide` resource. Loaded as the `mcp` server asset. Every tool it names must exist (checked by the test suite). |
| `app/pages/oauth/consent.vue` | Consent screen (client name, redirect origin, scopes, Approve / Deny). |
| `app/pages/login.vue` | Resumes an OAuth authorization after sign-in (signed `sig` query → `{ redirect, url }`). |
| `app/components/McpAccessSection.vue` | Account modal → MCP access: MCP URL + setup command, authorized applications with Revoke. |

The **platform guide** for agents inside workers (`server/platform/agentor-skill.md`, installed in every agent as the skill `agentor` from `GET /api/worker-self/platform-guide`) is a separate document: it explains the worker itself — the `agentor` CLI, the worker-self routes, persisting a project across rebuilds with setup / init scripts — and points at this MCP server for platform-wide work.

## Authentication (OAuth 2.1, `/mcp` only)

better-auth is the authorization server; the only OAuth logic Agentor adds is one registration hook (below).

- **Plugins** (`server/utils/auth.ts`, only when `resolveMcpConfig()` enables MCP):
  - `jwt()` — signs access tokens and serves `/api/auth/jwks`. Its session→JWT `/token` endpoint is disabled (`disabledPaths`) so tokens only come from `/oauth2/token`.
  - `mcp()` from `@better-auth/mcp` — the OAuth 2.1 provider with MCP defaults: authorization code + PKCE (S256), refresh tokens (`offline_access`), consent, RFC 8414 AS metadata, RFC 9728 protected-resource metadata, tokens audience-bound to the resource `<public URL>/mcp`. `loginPage: /login`, `consentPage: /oauth/consent`.
  - Dynamic Client Registration (`allowDynamicClientRegistration` + `allowUnauthenticatedClientRegistration`) — how most MCP clients onboard today. Clients registering with `token_endpoint_auth_method: none` (what MCP clients do) are public and use PKCE; clients omitting it get a client secret. A `hooks.before` on `/oauth2/register` classifies clients whose redirect URIs are all `http` loopback URIs as `application_type: native` (RFC 8252) when they don't say — OIDC registration would default them to `web`, which forbids loopback redirects and rejects most MCP clients.
  - `cimd()` from `@better-auth/cimd` — Client ID Metadata Documents (MCP 2026-07-28 profile), fetched through the SSRF-hardened `@better-auth/cimd/node` transport.
- **Scopes**: `openid profile email offline_access agentor`. `agentor` is the single resource scope = full access as the user (the same rights as in the dashboard; admin-only routes still require the admin role). `requireMcpAuth` enforces it (`MCP_REQUIRED_SCOPES`) and advertises it in challenges; the PRM lists it in `scopes_supported`.
- **Public URL**: the OAuth issuer is `<publicBaseUrl>/api/auth` and the resource `<publicBaseUrl>/mcp`, where `config.publicBaseUrl` is resolved in `config.ts` (see `BETTER_AUTH_URL` in `.env.example`). MCP requires the resource to be HTTPS except on loopback hosts, so an http dashboard domain disables the OAuth endpoint (reason shown in System Settings → Authentication → MCP Server) instead of failing auth init. `MCP_ENABLED` (`.env.example`) turns it off entirely. Neither affects the worker endpoint.
- **Flow**: client → `POST /mcp` → 401 `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` → PRM → AS metadata → register (DCR/CIMD) → browser to `/api/auth/oauth2/authorize` → not signed in: `/login?<signed query>` → sign-in continues the authorization → `/oauth/consent` → Approve → client redirect URI with `code` → `/api/auth/oauth2/token` → `Authorization: Bearer <jwt>` on `/mcp`.
- **Verification**: `requireMcpAuth` checks signature, issuer, audience, expiry, scope and DPoP binding. The signing keys are read in-process (better-auth takes an in-process key read over a `jwksUrl` when none is passed), so verification never depends on the public URL being routable from inside the container.
- **Per-request re-check** (`resolveTokenUser`): access tokens are stateless JWTs (1 h), so every MCP request re-reads the user (deleted / banned → 401) and requires a live consent for the token's client. Revoking an application (Account → MCP access, or `DELETE /api/account/oauth-apps/:clientId`) deletes the consent and the client's refresh / access tokens and takes effect immediately.

## Worker endpoint (`/api/worker-self/mcp`)

- **Caller**: `requireWorkerSelf` resolves the worker from its source IP on `agentor-net` and refuses browser requests (`Origin` / `Sec-Fetch-Site`, foreign `Host`) — a page open in the worker's Chromium must not drive it. The environment must grant `platformAccess: 'owner'` (403 otherwise; the level follows the worker's current environment assignment). `resolveWorkerOwnerAuth` re-reads the owner (deleted / banned → 401), forces the role to `user` and sets `auth.worker = { workerId, containerName, access }`. See @docs/authentication.md → Worker Policy.
- **Instructions**: the shared guide prefixed with a worker preamble — "You are running inside an Agentor worker", the worker's id, display name and container name, that tools act as the owner with role `user` (no account, user-management or worker-self routes), that rebuilding / restarting / stopping / archiving / deleting the own worker ends the session (persist first; prefer `agentor rebuild` / `agentor restart`, or the asynchronous rebuild), a pointer to the `agentor` skill, what is not available from a worker (account tools, attaching SSH keys or host mounts, export / import — the guide's "SSH and signed commits" workflow is for the user) and that an environment switch applies only on the next rebuild.
- **Tools**: the same generated set, filtered by `isToolAvailableTo(tool, auth)` — admin-only tools are gone (role `user`) and so is every tool whose method + path the worker policy denies (`/api/account/**` — env vars, SSH keys, Rex, OAuth apps, profile —, `/api/users/**`, export / import, …). About 60 tools remain. The routes enforce the same policy again when called.
- **Registration in the worker**: each agent's `setup.sh` adds `agentor` → `$ORCHESTRATOR_URL/api/worker-self/mcp` (streamable HTTP) with the CLI's own command (`claude mcp add --transport http -s user`, `codex mcp add --url`, `agy mcp add --type http`) when `platformAccess` is `owner`, and removes it otherwise (see @docs/worker.md).

## Tool generation

`loadApiTools()` fetches the OpenAPI document Nitro builds from all `defineRouteMeta` blocks (`/api/docs/openapi.json`, in-process) and converts it with **`mcp-from-openapi`**:

- **Inclusion**: every `/api/**` operation with an `operationId`, except tags `Worker Self` (source IP + worker token authenticated, worker-internal — this also keeps the platform proxy and the worker MCP endpoint from becoming tools), `Setup` (first run), `Health` and `Internal` (browser proxy / WebSocket routes, the Rex gateway's channel, the worker-self 404), and operations marked `'x-mcp': false`.
- **Names**: `snake_case(operationId)` — `createContainer` → `create_container`. An `'x-mcp': { name }` override is honoured.
- **Descriptions**: summary + description (`descriptionStrategy: 'combined'`) plus a `Returns: …` line summarizing the response schema. Write route descriptions for an agent reader: what it does, when to use it, what the fields mean.
- **Input schema**: path, query and JSON body parameters merged into one object schema (`$ref`s inlined, `target: 'strict'`); name conflicts are resolved by the library's mapper. When a route accepts several body types, JSON is used (e.g. workspace upload accepts JSON besides multipart for this reason).
- **Annotations**: inferred from the HTTP method (GET → read-only/idempotent, DELETE/PUT → destructive/idempotent, POST/PATCH → destructive), overridable via `'x-mcp': { annotations }`.
- **No `outputSchema`**: route response schemas are documentation; advertising them would oblige every result to carry conforming `structuredContent`.
- **Per-caller tool list** (`isToolAvailableTo`): operations marked `'x-admin-only': true` are hidden from non-admins (the route must still call `requireAdmin`); for a worker caller additionally every operation `workerMayCall(method, path, access)` refuses. Both only keep the list honest — the routes enforce them regardless.

About 90 tools for an admin. The generated set is cached per process (the spec is static per build; a dev-server restart regenerates it).

**Removed with the capability / instruction / init-script features**: `list_capabilities`, `get_capability`, `create_capability`, `update_capability`, `delete_capability`, the same five for instructions (`…_instruction(s)`) and init scripts (`…_init_script(s)`). **Added by the overhaul**: `reorder_containers`, `reset_environment` (admin), `list_account_ssh_keys`, `create_account_ssh_key`, `rename_account_ssh_key`, `delete_account_ssh_key`, `get_account_rex`, `update_account_rex`, `logout_account_rex_tailscale` (Tailscale sign-out of the user's Rex server); `create_user` / `update_user` / `update_account_profile` take a `username`; `create_container` / `update_container_settings` gained `setupScript`, `sshKeyIds`, `gitSigningKeyId`, and `rebuild_container` an `async` flag (202 at once).

## Tool execution

`callApiTool()` builds the HTTP request with `mcp-from-openapi`'s `buildHttpRequest()` and sends it to the orchestrator's own listener (`LOCAL_ORIGIN`, `http://127.0.0.1:$PORT`) with **`loopbackRequest()`** (`server/utils/loopback.ts`), carrying a freshly minted **internal auth capability** (`issueInternalAuthToken(auth)` → `x-agentor-internal-auth`). The global `/api` auth middleware (`resolveAuthFromEvent`) redeems it once and sets `event.context.auth` to the caller's `AuthContext` (`session` is absent for MCP callers; `worker` is set for worker callers, so the worker policy applies). Everything else — validation, ownership checks (`requireContainerAccess`, …), logging, side effects — is the route's own code.

`loopbackRequest()` uses node:http rather than `fetch`: Node's fetch (undici) gives up when response headers take longer than 300 s or the body stalls for 300 s, which broke long calls such as `exec_command` with `timeoutSeconds: 600` or a slow workspace download. node:http has neither timeout (the routes bound their own work), opens a fresh connection per request (reusing an idle keep-alive socket races the server closing it), pipes request bodies with backpressure, and takes an abort `signal` — the MCP request's cancellation aborts the route call. Nitro's `localFetch` is not used either: its mock response buffers the whole body with a copy per chunk. The worker platform proxy uses the same helper.

The client's OAuth token is deliberately **not** forwarded: it is bound to the `/mcp` resource (and possibly DPoP-bound to the `/mcp` URL), and the REST API only accepts browser sessions or internal capabilities.

**Response mapping**: non-2xx → `isError` with `HTTP <status>: <statusMessage>`; JSON → pretty-printed text; `text/*` / PEM → text; `image/*` → image content (desktop screenshot); any other binary → embedded blob resource (e.g. `download_workspace`'s `.tar.gz`). Bodies are read as a stream and abandoned beyond 16 MiB (the connection is closed, so the route stops streaming), so an oversized download fails fast without being buffered.

## Routes that exist for MCP parity

Dashboard interactions that used to be WebSocket- or browser-only have request/response REST routes (and therefore tools):

| Route | Tool | What a human does instead |
|-------|------|---------------------------|
| `POST /api/containers/:id/exec` | `exec_command` | types a command in the terminal |
| `POST /api/containers/:id/panes/:windowIndex/keys` | `send_tmux_keys` | types into a terminal tab |
| `GET /api/containers/:id/panes/:windowIndex/capture` | `capture_tmux_window` | reads a terminal tab |
| `GET /api/containers/:id/desktop/screenshot` | `get_desktop_screenshot` | looks at the Desktop pane (worker `maim`) |
| `POST /api/containers/:id/desktop/input` | `send_desktop_input` | clicks / types in the Desktop pane (worker `xdotool`) |
| `POST /api/containers/:id/workspace` (JSON body) | `upload_to_workspace` | drops files on the upload modal |
| `GET /api/containers/:id/workspace?path=` | `download_workspace` | downloads the workspace |
| `PUT /api/containers/order` | `reorder_containers` | drags worker cards |
| `/api/users`, `/api/users/:id`, `/api/users/:id/password` | `list_users`, `create_user`, `update_user`, `set_user_password`, `delete_user` | Users modal (which uses these routes too) |
| `GET /api/account/me`, `PATCH /api/account/profile` | `get_current_user`, `update_account_profile` | Account modal profile |
| `GET /api/account/oauth-apps`, `DELETE /api/account/oauth-apps/:clientId` | `list_authorized_apps`, `revoke_authorized_app` | Account modal → MCP access |

Deliberately **not** exposed (`'x-mcp': false`): `setOwnPassword` / `removeOwnPassword` (credential management stays with the human — lockout risk), worker `export` / `import` (multi-GB binary bundles do not fit through MCP), and the internal / worker-self routes listed above (they are also excluded by tag).

## Extending

- **New feature** → add the REST route with a complete `defineRouteMeta` (`operationId`, `summary`, agent-readable `description`, parameters, request body schema). It becomes an MCP tool on the next start — nothing else to do.
- **Hide** a route from MCP: `'x-mcp': false` (add a comment why).
- **Admin-only** route: call `requireAdmin(event)` and add `'x-admin-only': true`.
- **Keep it from workers**: add a deny rule to `server/utils/worker-policy.ts` when the route exposes the owner's secrets or account; the worker MCP tool list and the platform proxy follow automatically.
- **Rename / re-describe** a tool without touching the REST docs: `'x-mcp': { name, description, annotations }`.
- **Binary results**: return `image/*` for images the agent should see; other binaries become blob resources — prefer JSON/text when an agent needs to read the content.
- **Agent guidance** that spans several tools (workflows, gotchas) belongs in `server/mcp/instructions.md`; keep tool names there in sync (the test suite checks the referenced tools exist). Guidance about the worker itself belongs in `server/platform/agentor-skill.md`.
- **Finer-grained access** (future): add scopes to `OAUTH_SCOPES`, then filter / challenge per tool in `registerApiTools` (the SDK supports per-tool `scopeChallenge`).

## Testing

`tests/helpers/mcp.ts` drives the real protocol: `connectMcp(session)` runs the MCP SDK client's own OAuth machinery (discovery, DCR, PKCE, token exchange) with a signed-in request context playing the user on the consent screen; `obtainTokens()` / `authorizationRequest()` / `requestTokens()` drive individual OAuth steps. Specs: `api/mcp-oauth.spec.ts` (authorization server + resource server behaviour), `api/mcp-tools.spec.ts` (catalog, schemas, annotations, admin filtering, instructions), `api/mcp-platform.spec.ts` (end-to-end platform control through MCP), `ui/mcp-oauth.spec.ts` (consent page, login continuation, account modal revoke). The worker endpoint is exercised from inside a worker through the exec route (`tests/helpers/worker-exec.ts`), so its calls come from the worker's own address.
