# Key Files

## Root
- `.env.example` - All orchestrator-wide environment variables (logging, Traefik, dashboard auth, ACME, `GITLAB_INSTANCES`, MCP, the Rex gateway `REX_GATEWAY*`). User-scoped secrets (agent API keys, git provider tokens, custom env vars, SSH keys) live in the dashboard's Account modal, not here.
- `docker-compose.prod.yml` - Production Docker Compose configuration (GHCR images)
- `docker-compose.dev.yml` - Development Docker Compose (hot reload via mounted source)
- `docker-compose.tests.yml` - The dockerized test runner (privileged DinD container, see @docs/testing.md)
- `.github/workflows/docker-image.yml` - CI: reusable single-image build (per-arch build pushed by digest + multi-arch manifest merge). Inputs: `image`, `context`, `push`, `refresh` (no-cache + re-pull base image), `tags`.
- `.github/workflows/docker-build.yml` - CI: source-change builds (push/PR) — paths-filter + two calls into `docker-image.yml`
- `.github/workflows/docker-refresh.yml` - CI: daily (04:00 UTC) + manual dependency refresh — cache-free rebuild of both images, smoke-tested on amd64 + arm64, then promoted to `latest`/`main`
- `docs/assets/` - README artwork: `agentor-logo-light.png` / `agentor-logo-dark.png` (wordmark + tagline for GitHub's light / dark theme via `<picture>`). Not part of the app bundle.

## Orchestrator — Config
- `orchestrator/package.json` - Nuxt 4, Nuxt UI 4, xterm 6, better-auth 1.7, MCP server SDK 2, dockerode 5; `npm run typecheck` = `nuxt prepare && vue-tsc -b --noEmit`
- `orchestrator/tsconfig.json` - Project references to the generated `.nuxt/tsconfig.{app,server,shared,node}.json`
- `orchestrator/Dockerfile` - Multi-stage Node 26 Alpine build (`npm ci --ignore-scripts`, no build toolchain — better-sqlite3 13 ships musl prebuilds; strips the non-musl prebuilds from `.output`)
- `orchestrator/nuxt.config.ts` - Nuxt configuration (modules, SPA mode, Nitro WebSocket + OpenAPI, server assets `mcp` / `platform` / built-in environments) incl. the PWA head (`lang`, viewport, `apple-mobile-web-app-*` / `mobile-web-app-capable` meta, manifest link with `crossorigin: use-credentials`), `routeRules` (`cache-control: no-cache` for `/sw.js`, `/offline.html`, `/site.webmanifest`) and the local `@nuxt/icon` setup (`provider: 'server'`, `localApiEndpoint: '/_nuxt_icon'`, lucide server bundle, explicit client icon bundle of 56 icons — never `scan`)
- `orchestrator/app/app.config.ts` - Nuxt UI app config: `primary: 'blue'`, `neutral: 'gray'`, `UBadge` `xs`/`sm` sizes overridden to `text-xs` (12px minimum text size), toaster viewport clear of the safe-area insets. Must stay in `app/` (Nuxt 4 ignores a root-level one)
- `orchestrator/public/` - Static files served at the site root: the favicon set (`favicon.ico`, `favicon-16x16/32x32/48x48.png`, `apple-touch-icon.png`, `android-chrome-192x192/512x512.png`), the maskable PWA icons (`maskable-icon-192x192.png` / `maskable-icon-512x512.png`) + `site.webmanifest` (installable standalone app, `#0d1117` theme/background); linked from `nuxt.config.ts` → `app.head.link`
- `orchestrator/public/sw.js` - Service worker: offline / server-unreachable fallback for top-level same-origin navigations only (network-first, `offline.html` on a network error or 502/503/504); `BYPASS` prefixes (API, assets, icons, WebSockets, editor/desktop proxies, MCP, OAuth discovery) never touched (+ Chromium static routes); caches only `offline.html` (`CACHE = 'agentor-offline-v2'` — bump it when that page changes)
- `orchestrator/public/offline.html` - Self-contained "Agentor is unreachable" page (inline CSS/JS, follows the colour mode: `#0d1117` dark / `#f9fafb` light) that polls `/api/health` every 5s (30s after repeated reloads) and reconnects on `online`

## Orchestrator — Shared
- `orchestrator/shared/types.ts` - Types shared by server and client: `BaseResource` / `UserOwnedResource`, `ContainerInfo` (incl. `setupScript`, `sshKeyIds`, `gitSigningKeyId`, `sortOrder`, `pendingRebuild`, `importedImage`), `ContainerStatus`, `CreateContainerRequest`, `UpdateContainerSettingsRequest`, `ReorderContainersRequest`, `RepoConfig`, `MountConfig`, `TmuxWindow` (with tmux id `@N`), `TmuxKeysInput`, `WorkerExecResult`, `DesktopInputAction(Type)`, `AppInstanceInfo`, `ServiceStatus`, `NetworkMode`, `EnvironmentInfo` (incl. `initScript`, `platformAccess`, `enabledGitProviderIds`), `ExposeApis` + `DEFAULT_EXPOSE_APIS`, `PlatformAccess` + `PLATFORM_ACCESS_LEVELS`, git provider types (`GitProviderType`, `GitProviderInfo`, `GitRepoInfo`, `GitBranchInfo`, `GitRepoList`, `GitBranchList`), `UserEnvVar` / `UserEnvVars` / `UserEnvVarsInput` / `PREDEFINED_ENV_VAR_KEYS`, `UserSshKey` (inbound public key), `SshKeyRecord` / `SshKeyInfo` / `CreateSshKeyRequest` / `UpdateSshKeyRequest` (SSH key library — `SshKeyInfo` never carries the private key), `RexAccountStatus` / `UpdateRexAccountRequest`, `CredentialInfo`, update types (`ImageUpdateInfo`, `UpdatableImage`, `UpdateStatus`, `ApplyResult`, `PruneResult`), usage types (`AgentAuthType`, `UsageWindow`, `AgentUsageInfo`, `AgentUsageStatus`), `WorkerMetrics` / `WorkerMetricsStatus`, `LogLevel` / `LogSource` (`orchestrator` | `worker` | `traefik` | `rex`) / `LogEntry`

## Orchestrator — Server: startup, config, auth
- `orchestrator/server/plugins/services.ts` - Nitro startup: log store/collector (self-attach first), Docker, storage, the stores (user env vars, environments — default seeded only when missing — workers, port/domain mappings, SSH keys), container reconcile, Traefik, update/usage checkers, resource monitor, Rex store + gateway manager, orphan sweeper; deletes the legacy `defaults/{capabilities,instructions,init-scripts}.json` and logs leftover per-user copies; stops everything on close
- `orchestrator/server/utils/config.ts` - Environment variable parsing (`betterAuthSecret`, the resolved `publicBaseUrl`, `mcpEnabled`, `gitlabInstances`, `rexGatewayMode` / `rexGatewayPort` / `rexGatewayHost` / `rexGatewayEgress` / `rexGatewaySsh` / `rexGatewayTailscale` / `rexTailscaleControlUrl` — invalid Rex values fail startup)
- `orchestrator/server/utils/services.ts` - Singleton getters via `singleton()` (`useConfig`, `useDockerService`, `useStorageManager`, `useContainerManager`, `usePortMappingStore`, `useDomainMappingStore`, `useSelfSignedCertManager`, `useTraefikManager`, `useEnvironmentStore`, `useWorkerStore`, `useUpdateChecker`, `useUsageChecker`, `useResourceMonitor`, `useUserCredentialManager`, `useUserEnvStore`, `useSshKeyStore`, `useOrphanSweeper`, `useLogStore`, `useLogBroadcaster`, `useLogger`, `useLogCollector`, `useRexStore`, `useRexGatewayManager`) + `cleanupWorkerMappings()`
- `orchestrator/server/utils/auth.ts` - better-auth singleton + admin, username, passkey, jwt, @better-auth/mcp and cimd plugins; `usernameTaken()`, `freeUsername()`, `backfillUsernames()` (startup: Rex account name or email local part); `useAuth()`, `migrateAuth()`, `hasAnyUsers()`, `setUserRoleDirect()`, `getCredentialSummary()`, `removeUserPassword()`, `getMcpAuthConfig()`, `MCP_PATH`, `MCP_SCOPE`; `resolveUser()` for passkey-first registration
- `orchestrator/server/utils/auth-helpers.ts` - `AuthContext` (incl. optional `worker: { workerId, containerName, access }`), `requireAuth`, `requireAdmin`, `canAccessResource`, `requireResourceAccess`, `requireContainerAccess`, `requireRunningContainerAccess`, `resolveAuthFromEvent` (also redeems internal auth capabilities), `resolveOwnedRunningContainer`, `isTrustedRequestOrigin`, `authenticateWsPeer`
- `orchestrator/server/middleware/auth.ts` - Global `/api/*` middleware: public prefixes (`/api/auth/`, `/api/health`, `/api/setup/`, `/api/docs`, `/api/worker-self/`, `/api/rex-gateway/`), session / internal-capability auth, trusted-`Origin` check for cookie-authenticated mutations, worker policy for worker-originated calls
- `orchestrator/server/middleware/passkey-guard.ts` - Refuses (409) `POST /api/auth/passkey/delete-passkey` when it would leave the user without credentials
- `orchestrator/server/utils/internal-auth.ts` - Single-use internal auth capabilities (`x-agentor-internal-auth`) for MCP tool calls and worker platform-proxy calls re-dispatched to REST routes
- `orchestrator/server/utils/worker-auth.ts` - Worker-self authentication: `requireWorkerSelf(event)` (source IP on `agentor-net` + worker token, IP cache invalidated on container starts, browser check), `getWorkerToken`, `rejectBrowserRequests`, `requirePlatformAccess`, `requireExposedApi`, `resolveWorkerOwnerAuth` (owner re-read, role forced to `user`, `worker` set), `resolveWorkerEnvironment`, `workerPlatformAccess` (fails closed), `workerSelfSettings`
- `orchestrator/server/utils/worker-token.ts` - Per-container worker token: `mintWorkerToken()`, constant-time `workerTokensMatch()`, the in-memory cache (read back from `docker inspect`), `WORKER_TOKEN_ENV` / `WORKER_TOKEN_HEADER`; dependency-free
- `orchestrator/server/utils/service-proxy.ts` + `service-proxy-headers.ts` - The editor / desktop proxies into a worker (`proxyWorkerService`, `workerServiceAuthHeaders`): add the worker token, strip the dashboard's session cookies / `authorization` / internal-auth header, drop dashboard `Set-Cookie`s; the header rules are pure functions
- `orchestrator/server/utils/worker-privileges.ts` - Who may give a worker the host: `callerMayEnableDocker` / `effectiveDockerEnabled` / `presentEnvironment` (`ALLOW_USER_DOCKER`), `callerMayUseHostMounts` / `userMayUseHostMounts` (`ALLOW_USER_HOST_MOUNTS`), `environmentUsableBy` (default or the worker owner's environment)
- `orchestrator/server/utils/worker-policy.ts` - `workerMayCall(method, path, access)` + `normalizeApiPath`: the deny list for worker-originated calls (worker-self, auth, setup, account, users, rex-gateway, export/import)
- `orchestrator/server/utils/worker-endpoint.ts` - `ORCHESTRATOR_INTERNAL_HOST` / `WORKER_ORCHESTRATOR_URL` (the baked `ORCHESTRATOR_URL` and the worker-self Host allowlist read the same value) and the worker container start counter
- `orchestrator/server/utils/loopback.ts` - `loopbackRequest()`: node:http requests to the orchestrator's own listener (no 300 s fetch timeouts, fresh connection per request, abort signal, streamed bodies) — MCP tool calls and the platform proxy
- `orchestrator/server/utils/setup-token-store.ts` - In-memory 5-minute one-shot tokens for passkey-first admin registration
- `orchestrator/server/utils/user-admin.ts` - User management on better-auth's server API / internal adapter (`/api/users`, `/api/account/me|profile`; usernames: derived free variant on create, validated + unique on change)
- `orchestrator/shared/username.ts` (+ `server/utils/username.ts` re-export) - Username rules shared by dashboard and server: `USERNAME_RE`, reserved system names, `usernameProblem`, `usernameBaseFromEmail`, `pickFreeUsername`, `requestedUsername`, `suggestUsername`
- `orchestrator/server/utils/oauth-apps.ts` - A user's authorized OAuth applications (consents), revocation (consent + tokens), consent gate for `/mcp`
- `orchestrator/server/utils/orphan-sweeper.ts` - Startup + 10-minute sweep: prunes every per-user store (incl. SSH keys and Rex records / gateway accounts) and removes `<DATA_DIR>/users/<userId>/` for users no longer in the auth DB
- `orchestrator/server/utils/http-errors.ts` - `rethrowAsHttpError()` (keeps 4xx/5xx `createError`s, wraps anything else in a 500)
- `orchestrator/server/utils/validation.ts` - Shared validation constants (`WINDOW_NAME_RE`)

## Orchestrator — Server: workers & environments
- `orchestrator/server/utils/container.ts` - `ContainerManager`: worker lifecycle (create / stop / restart / rebuild with `isRebuilding` + 409 on a concurrent rebuild / archive / unarchive / remove / delete), `sync()` + `reconcileWorkers()`, `reorder(auth, ids)` (`sortOrder`), `updateSettings` (tiers), `syncWorkerSshKeys` (`agentor ssh-keys sync` via docker exec), `removeSshKeyReferences`, export / import, tmux windows (window 0 protected), exec, desktop, apps; emits worker events
- `orchestrator/server/utils/docker.ts` - `DockerService` (dockerode wrapper): worker create (env JSON `ENVIRONMENT` / `WORKER`, `WORKER_ID`, `/run/agentor` tmpfs), tmux exec helpers (`execAttachTmuxWindow`, `execAttachTmuxWindowPinned` for Rex tabs — native mode: `TERM=xterm-rex`, main-screen override, `mouse off`, history prefill; tmux mode — `execListTmuxWindows`), app `manage.sh` exec under `/opt/agentor/apps/`, `deriveImportedImage` (imported rootfs + current `/opt/agentor` → `agentor-import-<id>:latest`)
- `orchestrator/server/utils/worker-settings.ts` - `parseWorkerConfigInput()` + `applyWorkerSettingsPatch()`: one validator for create / PATCH / worker-self PATCH (`allowMounts`, `allowEnvironment`, `allowSshKeys`; environment ownership; SSH keys must be the owner's)
- `orchestrator/server/utils/worker-store.ts` - `WorkerStore` (persistent `WorkerRecord`s per user: settings, `setupScript`, `sshKeyIds`, `gitSigningKeyId`, `sortOrder`, `pendingRebuild`, `importedImage`)
- `orchestrator/server/utils/worker-events.ts` - In-process worker change notifications (lifecycle, settings, order, tmux windows) — consumed by the Rex gateway sync
- `orchestrator/server/utils/worker-export.ts` - Worker export/import helpers (manifest type, tar bundle pack/extract, `EXPORT_SECRET_PATHS` — the one list of non-portable secrets left out of `agents.tar.gz` and the rootfs — raw-block tar filters, MCP-URL token redaction)
- `orchestrator/server/utils/mapping-input.ts` - Port / domain mapping input validation shared with worker import (same rules as the create routes)
- `orchestrator/server/utils/environments.ts` - `EnvironmentStore` (user environments + the built-in default in `DefaultsStore`; default seeded only when missing, admin-editable, `resetBuiltIn`), `DEFAULT_ENVIRONMENT_ID`, `normalizeEnvironment` (fills `initScript` / `exposeApis` / `platformAccess`, drops removed keys), `withoutEnvVarLines`
- `orchestrator/server/utils/environment-input.ts` - `parseEnvironmentInput(body, { partial })`: the single parser for environment create / update / import (memory format, hostnames, `exposeApis`, `platformAccess`, git provider ids, reserved env var names, 64 KiB script cap)
- `orchestrator/server/utils/defaults-store.ts` - `DefaultsStore`: `<DATA_DIR>/defaults/<file>` with queued atomic writes; a corrupt file is moved to `*.corrupt-<ts>`
- `orchestrator/server/utils/built-in-content.ts` - Loads the shipped default environment (`server/built-in/environments/`) and derives stable built-in ids (`builtInId()`, UUID v5)
- `orchestrator/server/built-in/environments/default.json` - The shipped default environment (re-applied only by **Reset to defaults**)
- `orchestrator/server/utils/platform-guide.ts` + `orchestrator/server/platform/agentor-skill.md` - The single platform guide, served as `GET /api/worker-self/platform-guide` with `{{WORKER_ID}}`-style placeholders filled per worker; installed in every agent as the skill `agentor`
- `orchestrator/server/utils/ssh-key-store.ts` - `SshKeyStore` (per-user SSH key pairs, `users/<id>/ssh-keys.json`, mode 0600, rollback on write failure), `validateSshKeyName`
- `orchestrator/server/utils/ssh-key-format.ts` - OpenSSH wire format in TypeScript: Ed25519 generation, import of OpenSSH / PEM / PKCS8 keys (passphrase-protected refused), public key lines, SHA256 fingerprints
- `orchestrator/server/utils/user-scoped-store.ts` - `UserScopedJsonStore<K, V>`: `users/*/<file>` loader, per-user files, optional `fileMode`
- `orchestrator/server/utils/user-env-store.ts` - `UserEnvVarStore` (`users/<id>/env-vars.json`, uniform `envVars` list) + `renderUserEnvVars` / `getUserEnvVar`; `WORKER_SYSTEM_ENV_VARS` and `WORKER_BOOT_RESERVED_ENV_RE` (reserved names — mirror of the worker's `ENV_RESERVED_RE`)
- `orchestrator/server/utils/user-credentials.ts` - `UserCredentialManager` (per-user OAuth credential files, their bind strings and the worker's `credentialLinks`, from `AGENT_CREDENTIAL_MAPPINGS` in `agent-config.ts`; `read` / `write` never follow a symlink)
- `orchestrator/server/utils/storage.ts` - `StorageManager` (volume vs directory mode, worker bind strings, cleanup, inbound SSH key at `users/<id>/ssh/authorized_keys`, empties `<DATA_DIR>/tmp` at startup)
- `orchestrator/server/utils/agent-config.ts` - `AGENTS`: the orchestrator's one registry of agent CLIs (firewall API domains, OAuth credential file → mounts, mountpoints, export exclusions)
- `orchestrator/server/utils/apps.ts` - App type registry (`APP_REGISTRY`, `manageScript` relative to `/opt/agentor/apps/`)
- `orchestrator/server/utils/git-providers.ts`, `git-hosting-client.ts`, `git-hosting.ts`, `github.ts`, `gitlab.ts` - Git provider registry, provider-neutral hosting API (GitHub, gitlab.com, self-managed GitLab)
- `orchestrator/server/utils/package-manager-domains.ts` - Package-manager domain allowlist
- `orchestrator/server/utils/port-mapping-store.ts`, `domain-mapping-store.ts`, `traefik-manager.ts`, `selfsigned-certs.ts` - Port / domain mappings and the Traefik container (`DomainMappingStore.add` / `findReservedHostConflict`: the reserved dashboard / public-URL hosts; Traefik mounts only `<DATA_DIR>/traefik/`, migrated from the old layout at startup)
- `orchestrator/server/utils/update-checker.ts`, `registry-auth.ts` - Image update checks / pulls / self-update; private registry credentials
- `orchestrator/server/utils/usage-checker.ts`, `resource-monitor.ts` - Agent usage polling; per-worker metrics via the Docker API

## Orchestrator — Server: Rex gateway
- `orchestrator/server/utils/rex-gateway.ts` - `RexGatewayManager`: the `agentor-rex` container (worker image, `agentor-rex-net`, `agentor-rex-data`, owner + config-hash labels, recreated on image/port/egress change, ssh port only with `REX_GATEWAY_SSH`, removed when no user has Rex access), per-user account provisioning (`ensure-user` with SSH / Tailscale settings and the one-time auth key, `rename-user` on a username change, `remove-user`), `updateSettings` / `accountStatus` / `tailscaleLogout`, the per-user sync of workers → Rex sessions and tmux windows → tabs (plus the server's Tailscale status from each snapshot, `parseTailscaleStatus`), sessions created in Rex → workers (`workerForSession`, adoption from `session_created`), the per-user event stream (tab close / rename, session move / rename → tmux / worker order / display name), window claims, `authenticate(token, remoteAddress)`
- `orchestrator/server/utils/rex-store.ts` - Per-user `users/<id>/rex.json` (mode 0600: `ssh`, `tailscale`, `tailscaleHostname`, `terminalMode`, `createWorkers`, `workerEnvironmentId`, `username` = the gateway account as provisioned, `token`; old `{ enabled }` files read as SSH access), `rexRecordActive`, `defaultTailscaleHostname`, token lookup
- `orchestrator/server/utils/rex-attach.ts` - The attach WebSocket handler (token + gateway source address + worker ownership, bans; the tab's size and first-connect `history` from the query, the user's terminal mode; `closeRexAttaches(userId)` reconnects a user's tabs with 1012; close codes 4400/4401/4403/4404/1011/1013)
- `orchestrator/server/routes/ws/rex/attach/[workerId]/[windowId].ts` - `/ws/rex/attach/:workerId/:windowId` (tag Internal, `x-mcp: false`)
- `orchestrator/server/api/rex-gateway/windows.post.ts` - Creates a tmux window for a tab the user opened in Rex (gateway only)
- `orchestrator/server/api/rex-gateway/sessions.post.ts` - Creates a worker for a session the user created in Rex and returns its main window (gateway only)
- `orchestrator/server/api/account/rex.get.ts` + `rex.put.ts` + `rex/tailscale/logout.post.ts` - The user's Rex access (`getAccountRex` / `updateAccountRex` / `logoutAccountRexTailscale`)

## Orchestrator — Server: MCP
- `orchestrator/server/routes/mcp.ts` - OAuth-protected MCP endpoint (Streamable HTTP); canonicalizes the request URL to the public resource URL
- `orchestrator/server/api/worker-self/mcp.ts` - Worker MCP endpoint (`platformAccess: owner`, no OAuth)
- `orchestrator/server/utils/mcp-server.ts` - Shared server factory + stateless handler for both endpoints: `useMcpRequestHandler()` (OAuth), `handleWorkerMcpRequest()` (worker, instructions prefixed with the worker preamble), `agentor://guide` resource
- `orchestrator/server/utils/mcp-tools.ts` - OpenAPI → MCP tool bridge (`mcp-from-openapi`): generation, `x-mcp` / `x-admin-only`, `isToolAvailableTo` (admin + worker policy filter), execution over `loopbackRequest`, response → MCP content (16 MiB cap)
- `orchestrator/server/routes/.well-known/[...path].ts` - Root OAuth discovery forwarded to better-auth; 404 for resources under `/api/worker-self/`
- `orchestrator/server/mcp/instructions.md` - Agent-facing Agentor guide: MCP `instructions` + `agentor://guide` (server asset `mcp`)

## Orchestrator — Server: routes
- `orchestrator/server/api/` - REST API routes (file-based, JSON; every route with an `operationId` is documented in OpenAPI and — unless tagged `Worker Self` / `Setup` / `Health` / `Internal` or `x-mcp: false` — an MCP tool)
- `orchestrator/server/api/containers/index.post.ts` / `[id]/index.patch.ts` - Create / edit a worker (`setupScript`, `sshKeyIds`, `gitSigningKeyId`; environment ownership; callers inside a worker can't set mounts or SSH keys)
- `orchestrator/server/api/containers/order.put.ts` - `reorderContainers` (`{ ids }` → `sortOrder`)
- `orchestrator/server/api/containers/[id]/rebuild.post.ts` - Rebuild (`?async=true` → 202)
- `orchestrator/server/api/containers/[id]/exec.post.ts` - Run a command in a worker (bash as `agent`, timeout, capped stdout/stderr)
- `orchestrator/server/api/containers/[id]/panes/*` - tmux windows (list with `@N` ids, create, rename / kill — window 0 refused), `keys.post.ts` + `capture.get.ts`
- `orchestrator/server/api/containers/[id]/desktop/screenshot.get.ts` + `input.post.ts` - Virtual desktop screenshot (maim) and input (xdotool)
- `orchestrator/server/api/containers/[id]/export.get.ts` + `containers/import.post.ts` - Worker export / import (`x-mcp: false`)
- `orchestrator/server/api/environments/*` - Environment CRUD (`index.get`, `index.post`, `[id].get`, `[id].put` — admins only for the default, `[id].delete` — never the default) and `[id]/reset.post.ts` (`resetEnvironment`, admin, default only)
- `orchestrator/server/api/account/ssh-keys/*` - SSH key library (`index.get` defines the `SshKey` schema, `index.post` generate / import, `[id].patch` rename + re-sync, `[id].delete` detach + delete)
- `orchestrator/server/api/account/ssh-key.get.ts` + `ssh-key.put.ts` - Inbound public key (`authorized_keys` for the SSH app and Rex; ≤ 64 KiB)
- `orchestrator/server/api/account/{env-vars,agent-credentials,credentials,me,profile,oauth-apps,set-password,remove-password}*` - Per-user env vars, agent OAuth files, credential summary, profile, authorized OAuth apps, own password (`x-mcp: false`)
- `orchestrator/server/api/users/*.ts` - Admin user management
- `orchestrator/server/api/worker-self/` - Routes called from inside workers (see @docs/environments.md) (source-IP auth, browser requests refused, tag `Worker Self`): `info.get`, `settings.get` (defines `WorkerSelfSettings`) / `settings.patch`, `rebuild.post` / `restart.post` (202), `platform-guide.get`, `ssh-keys.get`, `platform/[...path].ts` (platform proxy), `mcp.ts`, `port-mappings/*`, `port-mapper/status.get`, `domain-mappings/*`, `domain-mapper/status.get`, `usage/*`, and `[...path].ts` (JSON 404 for unknown worker-self paths)
- `orchestrator/server/api/settings.get.ts` - System settings (admin) incl. the Rex Gateway section
- `orchestrator/server/api/logs.get.ts`, `logs.delete.ts`, `log-sources.get.ts` - Log query / clear / sources (admin)
- `orchestrator/server/api/worker-metrics/*`, `containers/[id]/metrics.get.ts` - Per-worker metrics
- `orchestrator/server/api/worker-env-vars.get.ts` - The env vars a worker receives (`ENVIRONMENT`, `WORKER`, `WORKER_ID`, `ORCHESTRATOR_URL`, `WORKER_CONTAINER_NAME`, `AGENTOR_PLATFORM_ACCESS`, `EXPOSE_*`)
- `orchestrator/server/api/auth/[...all].ts` - better-auth catch-all
- `orchestrator/server/api/setup/*` - First-run setup (status, create admin, passkey token)
- `orchestrator/server/routes/desktop/`, `routes/editor/`, `routes/ws/desktop/` - noVNC / code-server proxies and relays (session + ownership + origin checks)
- `orchestrator/server/routes/ws/terminal/` - Dashboard terminal WebSocket (window index or `@N`; origin check; close codes)
- `orchestrator/server/routes/ws/logs.ts` - Live log stream (admin, origin check)
- `orchestrator/server/utils/terminal-handler.ts`, `ws-utils.ts` - Terminal WebSocket logic; `isAllowedWsOrigin`, relay handler factory
- `orchestrator/server/utils/logger.ts`, `log-store.ts`, `log-broadcaster.ts`, `log-collector.ts`, `log-levels.ts` - Logging (sources `orchestrator`, `worker`, `traefik`, `rex`)

## Orchestrator — Client (app/)
- `orchestrator/app/app.vue` - App root: `<NuxtPage />`, the single `<ConfirmDialog />`, the reactive `theme-color` meta (`#f9fafb` / `#0d1117`)
- `orchestrator/app/spa-loading-template.html` - Launch screen until the SPA mounts (`#0d1117`, `#f9fafb` under `html.light`)
- `orchestrator/app/assets/css/main.css` - Colour tokens (dark `--ui-*` tuned to `#0d1117`; `--app-*`, `--pane-tab-*`, `--terminal-*`, `--scrollbar-*` aliases), sidebar / overlay / expand button, touch & focus rules, the `.modal-sheet*` phone-sheet contract, `.app-shell`, terminal block
- `orchestrator/app/assets/img/agentor-symbol.png` - The Agentor mark
- `orchestrator/app/pages/index.vue` - Dashboard: sidebar + split panes + the dashboard modals (New Worker, Environments, Quick switcher, System Settings, Users, Account), phone overlay handling, skip link, ⌘K / Ctrl+K shortcut
- `orchestrator/app/pages/login.vue`, `setup.vue`, `oauth/consent.vue` - Sign-in (continues OAuth authorizations), first-run admin creation, OAuth consent
- `orchestrator/app/middleware/auth.global.ts` - Route guard (`/setup`, `/login`, offline page when the server is unreachable)
- `orchestrator/app/plugins/pwa.client.ts`, `viewport.client.ts`, `devtools-overlays.client.ts` - PWA registration, visual-viewport mirroring, dev-only DevTools/Reka UI fix

**Components**
- `AppSidebar.vue` - Sidebar: header (New Worker + Environments), tabs Workers / Mappings / Usage / System, worker filter, reorderable worker list, Archived section, footer (account, install, sign out), reorder live region
- `ContainerCard.vue` - Worker card: name button, badges, metrics, view buttons / Start / Restart, Settings, More actions menu; Alt+↑/↓; mounts Worker Settings + Upload modals on first open
- `ArchivedWorkerCard.vue` - Archived worker row (date, environment, Unarchive / Delete)
- `ConfirmDialog.vue` - The app-wide confirmation dialog (renders `useConfirm` requests)
- `QuickSwitcher.vue` - ⌘K command palette (workers and their actions, dashboard actions)
- `CreateContainerModal.vue` - New Worker: Create (`WorkerConfigForm`) and Import from bundle tabs
- `WorkerConfigForm.vue` - Shared worker configuration form (general, repos, scripts, SSH keys, mounts; tier badges)
- `ContainerDetailModal.vue` - Worker Settings (tabs General / Scripts / Repos & mounts / SSH keys / Info, per-tier dirty tracking, Save / Save & Rebuild, discard confirm)
- `SshKeyPicker.vue` - Attach SSH keys to a worker + git signing key select
- `RepoInput.vue`, `MountInput.vue` - Repository row (provider + searchable repo + branch picker) and bind-mount row
- `EnvironmentsModal.vue`, `EnvironmentEditor.vue` - Environment list (admin-editable default, Reset to defaults, owner badges) and editor (resources, Docker, network, git providers, platform access, expose APIs, env vars, setup / init script)
- `AccountModal.vue` - Account settings in section tabs (Profile & security, Environment variables, SSH, Agent logins, Rex, MCP access); exports `AccountSection`
- `SshKeysSection.vue` - SSH key library (generate / import / rename / delete / copy public key)
- `RexAccessSection.vue` - Rex gateway access (SSH and Tailscale cards — ssh URL, Tailscale sign-in / auth key / device name / tailnet address / sign-out —, worker tab terminal mode, new-session workers + environment, status)
- `McpAccessSection.vue` - MCP server URL + authorized applications with Revoke
- `UsersModal.vue`, `SettingsModal.vue` - Admin user management; system settings viewer (filter, expand / collapse, Rex section)
- `PortMappingsPanel.vue`, `DomainMappingsPanel.vue` - Mapping panels (grouped by worker, Add forms with `USelect`)
- `UsagePanel.vue`, `UpdateNotification.vue` - Usage panel (header refresh, empty state); image updates
- `UploadModal.vue`, `FileDropZone.vue` - Workspace upload with progress / cancel; drop zone (multi-file or single-file mode)
- `TerminalPlaceholder.vue` - Empty pane area (worker list with Open terminal / Start, or Create worker)
- `SplitPaneLayout.vue`, `PaneSplitNode.vue`, `PaneGroupTabBar.vue`, `PaneContent.vue`, `PaneTabHost.vue`, `PaneSeparator.vue`, `PaneDropOverlay.vue` - Split pane layout
- `TerminalPane.vue`, `TmuxTabBar.vue`, `TerminalToolbar.vue`, `TerminalComposer.vue`, `TerminalTextView.vue` - Terminal pane, tmux tabs (close confirm), touch toolbar, composer, text view
- `ServicePane.vue` - Desktop / editor iframe pane
- `AppsPane.vue`, `AppInstanceRow.vue`, `VsCodeAppRow.vue`, `SshAppRow.vue` - Apps pane and row types
- `LogPane.vue` - Log viewer
- `AppLogo.vue`, `ThemeToggle.vue`, `PwaInstallButton.vue` - Mark, theme toggle, install affordance

**Composables**
- `useWorkerActions.ts` - Worker lifecycle / pane / file / order actions (`runAction`, `busyIds`, `exportingIds`, confirmations, toasts, `onWorkerPaneOpened`)
- `useDashboardModals.ts` - Dashboard modal open state + `openCreateWorker` / `openEnvironments` / `openAccount`
- `useConfirm.ts` - `confirm(options)` + internal `useConfirmState()`
- `useListReorder.ts` - Pointer-event drag-to-reorder for vertical lists
- `useContainers.ts` - Worker list (shared 10s poller, `holdUpdates` / `releaseUpdates`, optimistic `reorderContainers`, CRUD)
- `useArchivedWorkers.ts` - Archived list (shared 10s poller, newest first)
- `useEnvironments.ts` - Shared environment list (`defaultEnvironment`, `environmentsForOwner`, `findEnvironment`, `resetEnvironment`, `environmentSummary()`)
- `useSshKeys.ts`, `useRex.ts`, `useUserEnvVars.ts` - SSH key library, Rex access, account env vars + agent credentials
- `useGitProviders.ts`, `useGitRepos.ts` - Git provider list; per-provider repo store
- `useSplitPanes.ts`, `useDragTab.ts`, `useSidebarResize.ts`, `useUiState.ts` - Pane tree, tab drag, sidebar resize / mobile mode, persisted UI state (`sidebar.workerFilter`, `sidebar.archivedCollapsed`, …)
- `useTerminal.ts`, `useTerminalPrefs.ts`, `useTmuxTabs.ts` - xterm.js 6 terminals, terminal preferences, tmux window list
- `usePolling.ts`, `useLogs.ts`, `useUpdates.ts`, `useUsage.ts`, `useWorkerMetrics.ts`, `usePortMappings.ts`, `useDomainMappings.ts`, `useApps.ts`, `useContainerServiceStatus.ts` - Polling primitives and the data composables
- `useAuth.ts`, `usePwa.ts`, `useDevice.ts`, `useDialogLabel.ts` - better-auth client, PWA install / launches, device facts, modal names

**Utils & types**
- `utils/worker.ts` - `workerLabel`, `workerStatusColor`, `isTransitionalStatus`, `workerErrorHint`, `BadgeColor`
- `utils/xhr-upload.ts` - `uploadWithProgress()` / `UploadError`
- `utils/fetch-error.ts` - `fetchErrorMessage()`
- `utils/container-name.ts`, `format.ts`, `assign-if-changed.ts`, `clipboard.ts` - `shortName`, byte / rate formatting, change-only assignment, clipboard with insecure-context fallback
- `utils/terminal-mouse.ts`, `terminal-keys.ts`, `terminal-touch.ts` - Terminal mouse-mode bookkeeping, key sequences, touch gestures
- `types/index.ts` - Re-exports the shared types + client types (`WorkerConfigDraft`, `WorkerConfigSection`, `WorkerSettingTier`, `AppTypeInfo`, `PortMapping`, `DomainMapping`, `DomainMapperStatus`, `ChallengeType`, `BaseDomainConfig`, `WorkerSystemEnvVar`, `ArchivedWorker`, pane / tab / drag types)

**Removed in the overhaul**: `CapabilitiesModal.vue`, `InstructionsModal.vue`, `InitScriptsModal.vue`, `ListEditorModal.vue`, `ImportWorkerModal.vue`, `useCapabilities.ts`, `useInstructions.ts`, `useInitScripts.ts`, `useInitScriptSync.ts`, `useCrudResource.ts`; server `capability-store.ts`, `instruction-store.ts`, `init-script-store.ts`, `built-in-and-user-store.ts`, the `api/{capabilities,instructions,init-scripts}/**` routes, `server/built-in/{capabilities,instructions,init-scripts}/`; `orchestrator/.npmrc`.

## Worker (`worker/` → `/opt/agentor` in the image)
- `worker/Dockerfile` - Ubuntu 24.04 worker image: system packages (Node 26, display stack, Chromium, Playwright browsers in `/opt/ms-playwright`, Docker CE, code-server, VS Code CLI, gh, glab, the 1Password CLI `op`, `iproute2`, …), the Rex binary, one layer per agent CLI (`RUN --mount=type=bind` of `agentor/agents/<id>/install.sh`), then ONE late `COPY agentor/ /opt/agentor/` + `install-agents --missing` + `install-hooks`; `HEALTHCHECK tmux has-session -t main`; `ENTRYPOINT /opt/agentor/bin/boot`
- `worker/.dockerignore` - `**/.DS_Store`, `__pycache__/`, `*.pyc`
- `worker/agentor/bin/boot` - Entrypoint: runs `boot.d/NN-*.sh` phases (own process, timeout, `warn` on failure, abort only for critical phases), writes `/run/agentor/boot.events` + `boot-status.json` and `/var/log/agentor/boot.log`
- `worker/agentor/bin/agentor` - The in-worker CLI over `/api/worker-self/*` (`info`, `status`, `guide`, `settings`, `setup`, `init`, `env`, `rebuild`, `restart`, `ssh-keys`, `ports`, `domains`, `usage`, `api`, `mcp-url`; symlinked into `/usr/local/bin`)
- `worker/agentor/bin/run-script` - Runs a script from a memfd (timeout, own session, log file + prefix, `/dev/tty` stdin for init windows)
- `worker/agentor/bin/init-window` - tmux pane command of an init window (`environment` | `worker` | `shell`)
- `worker/agentor/bin/install-agents` - Installs agent CLIs from `agents/<id>/install.sh` (`--missing`, `--clean-home`)
- `worker/agentor/bin/install-hooks` - Links `/opt/agentor` into the system (CLI symlink, `/etc/profile.d` + `/etc/bash.bashrc` env loader, Playwright path fallback); also run on imported root filesystems
- `worker/agentor/bin/agentor-attach` - Node client of `/ws/rex/attach/…` used by Rex tabs in the gateway (sends the tab size and `history=1` until the first output; exits only on 4404; slow retry on 4400/4401/4403, fast reconnect on 1011/1012/1013)
- `worker/agentor/bin/credential-links` - Keeps the shared `link` agent logins (Codex) a symlink into the mounted credential directory: `sync` at boot, `watch` as a daemon (a removed link = logout of every worker, a login saved meanwhile moves into the shared file)
- `worker/agentor/bin/service-gate` - Dependency-free Node token gate: `service-gate <listen-port> <target-port>` forwards HTTP + WebSocket to a loopback service only with the container's `X-Agentor-Worker-Token` (code-server 8443 → 8444, noVNC 6080 → 6081)
- `worker/agentor/boot.d/` - Boot phases: `00-tmux`, `05-agent-data`, `10-env`, `15-config` (live settings, baked fallback), `20-ssh-keys`, `25-agents`, `30-docker`, `40-display`, `45-editor`, `50-git`, `60-repos`, `70-firewall`, `80-setup`, `90-launch`
- `worker/agentor/lib/` - Shared bash: `common.sh` (logging, events, `svc_start` daemons, worker-self API helpers), `env-loader.sh` (`/run/agentor/env.sh` for every shell), `settings.sh`, `git.sh`, `ssh-keys.sh`, `init.sh` (init windows, respawn hook), `setup.sh` (setup scripts → `/var/log/agentor/setup-<kind>.log`)
- `worker/agentor/agents/<id>/{agent.json,install.sh,setup.sh}` + `agents/lib.sh` - Modular agents (claude, codex, antigravity): manifest (command, persisted paths, `skillsDir`, env, setup timeout), installer, merge-only setup (incl. the `agentor` MCP server and skill)
- `worker/agentor/apps/<id>/manage.sh` + `apps/lib.sh` - App managers (chromium, socks5, ssh, vscode-tunnel), NDJSON contract
- `worker/agentor/rex-gateway/` - Gateway mode of the image: `entrypoint.sh` (sshd + Rex server supervision + egress rules), `egress` (root script: allow only DNS + the orchestrator's address/port, `iptables-restore`), `sshd_config`, `ensure-user` (owner-keyed accounts, SSH group, built-in Tailscale on/off/rename at runtime, `server-flags`), `rename-user` (username change), `remove-user`, `rex-as`, `agentor-rex-shell` (account shell; turns a user-opened tab into a tmux window and a user-created session into a worker, waits for a starting orchestrator), `placeholder` (state-dependent text), `healthcheck`, `lib.sh` (`rexgw_delete_account`, `rexgw_server_flags`, egress with per-uid internet for Tailscale accounts)
- `worker/agentor/tmux.conf`, `worker/agentor/loading-screen.sh` - tmux config (truecolor, wheel → copy-mode, `base-index 0` / `renumber-windows off` forced after `~/.tmux.conf`); animated boot screen in window 0
- **Removed**: `worker/entrypoint.sh`, `init.sh`, `setup.sh`, `memfd-exec.py`, `loading-screen.sh` (moved), `agents/common.sh` + `agents/*/setup.sh` (moved), `apps/**` (moved)

## Tests
- `tests/playwright.config.ts` - Playwright config (projects `api` + `ui`, parallel workers via `TEST_WORKERS`, timeouts, retries; the ui project blocks service workers)
- `tests/global-setup.ts` - Creates / signs in the admin and saves `tests/.auth/admin-{api,ui}.json`
- `tests/helpers/api-client.ts` - Typed API wrapper (returns `{ status, body }`), incl. reorder, async rebuild, environment reset, SSH key library, Rex access and a worker-self request helper
- `tests/helpers/worker-lifecycle.ts` - `createWorker()` / `waitForWorkerRunning()` / `waitForWorkerBooted()` (boot finished inside the container) / `cleanupWorker()` / `uniquePort()`, plus `createTestEnvironment()` / `cleanupEnvironment()` (a light environment without Docker-in-Docker)
- `tests/helpers/worker-exec.ts` - Acting from INSIDE a worker through the exec route: `execInWorker()` / `execOk()`, `workerCurl()` / `workerSelf()` (curl from the worker's own address with its worker token — what the worker-self routes authenticate; `workerToken: false | <token>` to test without / with another token), boot status helpers (`readBootStatus()`, `waitForWorkerReady()`, `bootPhase()`), `shq()`
- `tests/helpers/terminal-ws.ts` - WebSocket terminal client with ANSI stripping, `runInFreshWindow`, credential checks
- `tests/helpers/ui-helpers.ts` - Page helpers for the current markup: sidebar tabs by id (legacy labels mapped), worker filter, worker cards and their More actions menu, archived section, the confirm dialog, New Worker / Environments modals, stubbed worker lists
- `tests/helpers/test-users.ts` - Create / sign in / delete regular test users (via `/api/users`)
- `tests/helpers/webauthn.ts` - Virtual WebAuthn authenticator for passkey tests
- `tests/helpers/mcp.ts` - MCP test client (OAuth flow through the MCP SDK, hand-driven OAuth steps, tool-call helpers)
- `tests/helpers/tar.ts` - Minimal tar reading / writing for specs that build or inspect worker export bundles
- `tests/api/*.spec.ts`, `tests/ui/*.spec.ts` - API and UI specs (per-file counts in `tests/TESTS.md`)
- `tests/docker/` - Dockerized runner: `Dockerfile` (Playwright base image — keep its tag in sync with `@playwright/test`), `test-entrypoint.sh`, `stack.yml` (inner stack), `daemon.json`, `variants/` (stack variants), `gitlab-mock/server.mjs` (self-managed GitLab stand-in)
- `tests/FEATURES.md` - Feature inventory driving test coverage
- `tests/TESTS.md` - Test suite documentation with counts per file
