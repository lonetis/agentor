# Environments, Platform Access & the Worker-Self API

## Environment System

An environment bundles the configuration its workers share. `EnvironmentStore` (`orchestrator/server/utils/environments.ts`, type `EnvironmentInfo` in `shared/types.ts`):

| Field | |
|---|---|
| `id`, `name`, `builtIn`, `userId`, `createdAt`, `updatedAt` | identity; `builtIn: true` / `userId: null` only for the default |
| `cpuLimit` (cores, 0 = unrestricted), `memoryLimit` (`512m`, `4g`, … — Docker's format, validated) | resource limits (no per-worker override) |
| `networkMode`, `allowedDomains` (hostnames, `*.` wildcards), `includePackageManagerDomains` | network firewall (below) |
| `dockerEnabled` | Docker-in-Docker (@docs/worker.md) — a privileged container, i.e. root on the host: see **Docker-in-Docker and host mounts** below |
| `envVars` | `KEY=VALUE` lines exported in every shell, after the owner's account env vars (so they override them). Names the orchestrator sets (`WORKER_SYSTEM_ENV_VARS`: `ENVIRONMENT`, `WORKER`, `ORCHESTRATOR_URL`, `AGENTOR_WORKER_TOKEN`, `EXPOSE_*`, …) or the boot runner depends on (`WORKER_BOOT_RESERVED_ENV_RE`: `PHASE_*`, `BASH_ENV`, `ENV`, `IFS`, `TMUX*`, internal `AGENTOR_*` names — mirror of the worker's `ENV_RESERVED_RE`) are refused with 400; the same names are refused in account env vars |
| `setupScript` | runs at every container start, before the worker's own setup script |
| `initScript` | runs in tmux window 0 at every start; the worker's init script then gets window `init` (@docs/worker.md → Live Settings) |
| `exposeApis: { portMappings, domainMappings, usage }` | which worker-self APIs its workers may use (below) |
| `platformAccess: 'none' \| 'self' \| 'owner'` | how much of the platform its workers may control (below) |
| `enabledGitProviderIds: string[] \| null` | which git providers' credentials its workers get (below) |

Storage: user environments at `<DATA_DIR>/users/<userId>/environments.json` (`UserScopedJsonStore`), the default at `<DATA_DIR>/defaults/environments.json` (`DefaultsStore`: queued atomic writes; a corrupt file is moved to `*.corrupt-<timestamp>` and reseeded). Every record is normalized on load and on import (`normalizeEnvironment`): missing keys get their defaults, malformed values are coerced, removed keys (`enabledCapabilityIds`, `enabledInstructionIds`) are dropped. One parser, `parseEnvironmentInput(body, { partial })` (`environment-input.ts`), validates POST and PUT; `exposeApis` on PUT merges onto the existing flags; `null` counts as "not sent" (except `enabledGitProviderIds`); unknown keys are ignored. Scripts are capped at 64 KiB each.

**The default environment** (id `builtInId('environment', 'default')` — a stable UUID every worker without an explicit environment points at) is seeded from `orchestrator/server/built-in/environments/default.json` **only when missing** (`full` network, Docker on, all APIs exposed, `platformAccess: 'owner'`, every git provider, no scripts) and then belongs to the admins: admins can edit (and rename) it, non-admins get 403, nobody can delete it (400), and `POST /api/environments/:id/reset` (`resetEnvironment`, admin-only) restores the shipped values keeping its id and `createdAt`. Clients find it by `builtIn === true` (exactly one). **Before giving untrusted users accounts, an admin should switch Docker-in-Docker off in the default environment** — every user's workers may use it.

**Assignment** (`environmentUsableBy`, `worker-privileges.ts`): a worker may use the default environment or one owned by the **worker's owner** — also when an admin creates or edits another user's worker, so nobody can hand a worker an environment whose scripts and env vars someone else controls. Anything else → 403 (an unknown id → 400), on create, PATCH, the worker-self settings PATCH and import.

**Deletion** (`DELETE /api/environments/:id`): an environment that active or archived workers still use is refused with 409 naming them. `?force=true` deletes it anyway and moves those workers to the default environment with `pendingRebuild` (response `reassignedWorkers`); the dashboard asks first and then sends `force`. Until their rebuild they keep what is baked into their containers, while the default environment's platform access and exposed APIs apply at once (their built environment no longer exists) and its scripts at their next start. A worker whose assigned environment is missing anyway (deleted before this rule) gets platform access `none` until another environment is assigned or it is rebuilt — a rebuild or unarchive then builds it with the default environment and logs an error.

**When changes apply.** One rule: *switching a worker's environment applies on rebuild; editing an environment's platform access and exposed APIs applies immediately; editing its scripts applies on the next start.* The rest of an environment (resources, network, Docker, env vars, git providers) is baked into the container and reaches a worker on its next rebuild. The orchestrator tracks which environment each container was **built** with (`ContainerManager.getBuiltEnvironmentId`: the `id` in the baked `ENVIRONMENT` JSON, recorded at creation or read back with `docker inspect`), and `resolveWorkerEnvironment()` (`worker-auth.ts`) uses that environment — with its current content — for platform access, exposed APIs, the worker-self `/settings` environment section (the boot's live scripts) and `/info`. A switched `environmentId` only sets `pendingRebuild` until then; switching back clears it.

### Docker-in-Docker and host mounts

Both hand a worker the host, so they are admin decisions (`worker-privileges.ts`):

- **`dockerEnabled`** runs the worker as a privileged container; root in it (passwordless sudo) can mount the host's disks and read every user's data, keys and the auth secret. Only admins may enable it — for the default environment and admins' own environments — unless the operator sets `ALLOW_USER_DOCKER=true`. A regular user's `POST` defaults it to `false`, and `dockerEnabled: true` on create or update is refused with 403 naming the variable. At build time a regular user's environment never gets Docker (`effectiveDockerEnabled`, logged) — this also covers environments saved before the restriction, when Docker defaulted to on — and API responses show the effective value. Imports by regular users coerce it to `false`.
- **Host bind mounts** (`mounts` on a worker) are admin-only unless `ALLOW_USER_HOST_MOUNTS=true`; regular users may still send the current list back unchanged or remove entries. `validateMounts` (`docker.ts`) normalizes paths and requires them absolute, refuses `..` segments, `:`, control characters and a `/` target, and refuses a source that is, contains or lies under the Docker / containerd sockets and state, `/proc`, `/sys`, `/dev` or the orchestrator data directory (container-internal and host path, incl. the host path of the orchestrator's own socket mount). A writable mount also lets a worker plant symlinks that a later mount follows — another reason to keep mounts with admins. Imports drop bundle mounts (logged) when the importer may not set them.

A worker acting as its owner always counts as a regular user (role `user`), and it can never attach mounts or SSH keys to a worker.

### Network Firewall

**dnsmasq + ipset + iptables** (boot phase `firewall`, after the clones, before the setup scripts; the container gets `CAP_NET_ADMIN` for every mode but `full`):

| Mode | Behavior |
|------|----------|
| `full` | No restrictions (default) |
| `block` | iptables OUTPUT DROP — only agent API domains allowed |
| `block-all` | iptables OUTPUT DROP — all outbound blocked, no exceptions |
| `package-managers` | dnsmasq + ipset allowlist of the package-registry domains (`PACKAGE_MANAGER_DOMAINS` or the built-in list) + agent API domains |
| `custom` | dnsmasq + ipset with user-defined domains (+ optional package-manager domains) + agent API domains |

The **agent API domains** (`AGENT_CONFIGS` in `agent-config.ts`) are injected into every restricted mode so any agent CLI can reach its model API, auth and telemetry endpoints. Except in `block-all`, the **git provider hosts** (`getAllGitCloneDomains()` — GitHub, gitlab.com and every self-managed GitLab) are injected the same way. dnsmasq resolves allowed domains into a kernel ipset; iptables' OUTPUT policy is DROP with exceptions for loopback, the private ranges and the ipset (all protocols). The private ranges stay reachable in every mode: the orchestrator (worker-self API, `agentor` CLI, worker MCP), Docker's DNS and the DinD bridge live there.

## Git Provider Access

`enabledGitProviderIds` decides which git providers' owner credentials workers get: `null` = every provider, including ones added to `GITLAB_INSTANCES` later (the default; also for environments saved before the field existed), `[]` = none (for running untrusted code), or a list of provider ids. The API rejects unknown ids (`parseEnabledGitProviderIds`, `git-providers.ts`); ids of providers removed from the configuration later are ignored. The Environments modal shows the providers as checkboxes with a **Select All** toggle — unchecking Select All selects none.

For every provider **not** enabled:

- **Orchestrator** (`ContainerManager.resolveUserEnvAndBinds` / `resolveEnvironmentConfig`) withholds the names in `getWithheldGitCredentialEnvVars(enabledIds)` from both the owner's account env vars and the environment's own `envVars` (`withoutEnvVarLines`), so the selection wins over a token written into the environment. That is the provider's `tokenEnvVar`, plus its type's CLI variables (`gh`: `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`; `glab`: `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`). The CLI variables are not tied to one host, so they are withheld as soon as any provider of that type is; an enabled provider's own token variable never is. **The withholding only holds together with platform access `none` or `self`**: a worker with `owner` acts as the user and could, for example, create a worker on an environment that enables the provider.
- **Worker** gets the resolved list as `ENVIRONMENT.enabledGitProviderIds` (never `null` in the payload): the provider is never authenticated (no credential helper, no glab host, no `GH_TOKEN`, no DinD registry login), and credentials an earlier boot left behind for it are scrubbed on every start (its `credential.<origin>.helper` and `insteadOf` rewrite, gh `hosts.yml` / glab `config.yml` — the enabled GitLab hosts are written back right after — and `docker logout` of its registry). A rootfs restored from an export carries the source worker's credentials, which this removes.
- **Cloning** still works for public repositories (plain `git clone`; gh refuses to run unauthenticated); private repos fail to clone unless an attached SSH key has access. The git identity is still set, and the firewall allowlist keeps the provider hosts.

Not affected: the dashboard's repo picker (it calls the provider APIs from the orchestrator with the user's token, never from the worker).

## Platform Access

`platformAccess` decides what a worker may change on the platform **as its owner** — the basis of self-configuring workers:

| Level | A worker may |
|---|---|
| `none` | read only: its identity, settings, the platform guide, its attached SSH keys; port / domain mappings and usage if exposed |
| `self` | also change its own settings (display name, setup script, init script, repos) and rebuild / restart itself |
| `owner` | also act on the whole platform as the user — through the platform proxy (`agentor api`) and the worker MCP server — and switch its own environment (to the default or one of the owner's) |

- The owner's role is always downgraded to `user` for worker-originated calls, so admin-only routes refuse even when the owner is an admin, and Docker-in-Docker / host mounts follow the regular-user rules above.
- **Migration** (`normalizeEnvironmentFields`): an environment saved without `platformAccess` gets `self` when it withheld every git provider (`enabledGitProviderIds: []`, the old "untrusted code" setup) or uses network mode `block` / `block-all`, and `owner` otherwise; the worker applies the same rule to old baked payloads.
- The level comes from the environment the worker **runs** (its built environment, see **When changes apply**), read live: editing that environment's `platformAccess` applies at once; `$AGENTOR_PLATFORM_ACCESS` / `$EXPOSE_*` and the agents' `agentor` MCP entry follow at the next start (boot phases `config` and `agents`). Switching to another environment changes nothing until the rebuild.
- **`owner` is the owner's full power** minus account settings (env vars, SSH keys, logins, Rex), user management, admin routes, worker export / import and attaching mounts / SSH keys. Such a worker can create, exec into and delete the owner's other workers, edit the owner's environments and create workers on any of them — so the environment's git provider withholding, network policy and Expose APIs flags constrain only workers at `none` / `self`. Use `none` or `self` for environments that run untrusted code; `self` and `none` workers never reach outside their own container through the platform.

## Exposed APIs

`exposeApis: { portMappings, domainMappings, usage }` (all true by default) gates the worker-self port-mapping, domain-mapping and usage routes: each handler resolves the calling worker's (built) environment (`requireExposedApi`) and returns **403** when the flag is false. The boot exports `EXPOSE_PORT_MAPPINGS` / `EXPOSE_DOMAIN_MAPPINGS` / `EXPOSE_USAGE` and the platform guide lists what is exposed. `info`, `settings`, the guide, SSH keys and the `*-mapper/status` routes are always available. The flags gate only the worker-self routes — a worker with platform access `owner` reaches the same data through the platform proxy / worker MCP regardless.

## Platform Guide (replaces Capabilities & Instructions)

Every worker gets **one** hardcoded platform guide, `orchestrator/server/platform/agentor-skill.md` (server asset `platform`), installed at every boot as the agent skill `agentor` for every agent CLI (@docs/worker.md → Agents). It is mostly static; `platform-guide.ts` fills a few placeholders per worker at request time (`{{WORKER_ID}}`, `{{DISPLAY_NAME}}`, `{{ENVIRONMENT_NAME}}`, `{{ORCHESTRATOR_URL}}`, `{{PLATFORM_ACCESS}}`, `{{EXPOSE_APIS}}`; re-read on every request in dev, cached in production). It covers what survives a rebuild and the persist-your-project workflow (setup script installs, init script starts servers, test with `agentor setup run`, prove with `agentor rebuild`), self-reconfiguration, platform access, the worker-self API, port / domain mappings, tmux, git and SSH keys, apps, Rex, env vars, firewall, DinD and usage limits.

**Migration note**: user-managed Capabilities, Instructions and Init-script presets were removed (stores, routes, MCP tools, modals). At startup the orchestrator deletes the seeded `defaults/{capabilities,instructions,init-scripts}.json`; users' own copies under `users/<id>/` are kept but unused (only reported in the log). Workers clean up the generated skill and instruction files once (@docs/worker.md → Legacy cleanup); user-owned `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` are never written. Users bring their own skills (e.g. synced from claude.ai); an agent that should start automatically goes into an init script.

## Worker-Self API

Workers call the orchestrator over the Docker network (`ORCHESTRATOR_URL=http://agentor-orchestrator:3000`) on `/api/worker-self/*`. These routes are in `PUBLIC_API_PREFIXES` (`server/middleware/auth.ts`), so they bypass the session check; each handler calls `requireWorkerSelf(event)` (`server/utils/worker-auth.ts`), which:

1. reads the source IP from the socket (stripping `::ffff:`), never from headers;
2. matches it against the managed worker containers' IPs on `agentor-net` (`agentor.managed=true`; cache 3 s, treated as stale after every worker container start so the boot's first call resolves) → 401 for anything else (the host, the Rex gateway, other containers);
3. requires the container's **worker token** (`$AGENTOR_WORKER_TOKEN`, see @docs/authentication.md → Worker Token) as `X-Agentor-Worker-Token` or `Authorization: Bearer` (the worker MCP endpoint also accepts `?token=`), compared in constant time → 401 "worker token missing or invalid". The address alone could be spoofed by another worker on the same bridge. A container created before worker tokens existed is accepted by address alone (one warning per container) until it is rebuilt;
4. resolves the container to its `ContainerInfo` → 401 when it has no worker record (owner deleted), 409 when not running;
5. refuses **browser requests**: 403 when `Origin` or `Sec-Fetch-Site` is present or the `Host` is not `agentor-orchestrator`, `localhost` or an IP literal. Over plain http a DNS-rebinding page sends neither header on a GET, so only the Host check stops a site the agents browse from reading `/ssh-keys`.

`requirePlatformAccess(ctx, 'self' | 'owner')` and `requireExposedApi(ctx, api)` gate individual routes with a 403 that names the environment setting; `resolveWorkerOwnerAuth(ctx)` builds the owner's `AuthContext` (role forced to `user`, `worker: { workerId, containerName, access }` attached; 401 when the owner was deleted or banned).

| Route | Needs | |
|---|---|---|
| `GET /info` | — | `{ workerId, containerName, userId, status, displayName, environmentId, environmentName, platformAccess, exposeApis }` — the environment the worker runs with |
| `GET /settings` | — | `{ worker: { id, displayName, environmentId (assigned), environmentMissing?, setupScript, initScript, repos, sshKeyIds, gitSigningKeyId, pendingRebuild }, environment: { id, name, builtIn, setupScript, initScript, platformAccess, exposeApis, networkMode, dockerEnabled } }` — `environment` is the one the worker runs with (differs from `worker.environmentId` while a switch waits for a rebuild); the boot's live scripts |
| `PATCH /settings` | `self` (`environmentId`: `owner`) | `displayName`, `setupScript`, `initScript`, `repos` (replaces the list), `environmentId` (default or the owner's own; applies on rebuild); same validation and tiers as the dashboard (`applyWorkerSettingsPatch`); mounts / SSH keys → 403 |
| `POST /rebuild`, `POST /restart` | `self` | 202 `{ accepted: true }`, acts ~500 ms later (the caller's own container goes away); a rebuild already running → 409 |
| `GET /platform-guide` | — | `text/markdown` |
| `GET /ssh-keys` | — | `{ keys: [{ id, name, publicKey, privateKey }], gitSigningKeyId }` for the attached keys |
| `GET/POST /port-mappings`, `DELETE /port-mappings/:port` | `portMappings` | only the caller's mappings; delete of another worker's → 403 |
| `GET /port-mapper/status` | — | counts only the caller's mappings |
| `GET/POST /domain-mappings`, `POST /domain-mappings/batch`, `DELETE /domain-mappings/:id` | `domainMappings` | same scoping; the dashboard / public-URL host is reserved (409, @docs/networking.md) |
| `GET /domain-mapper/status` | — | availability, base domains, the caller's own counts |
| `GET /usage`, `POST /usage/refresh` | `usage` | the owner's agent usage |
| `ALL /platform/**` | `owner` | platform proxy (below) |
| `ALL /mcp` | `owner` | worker MCP endpoint (below) |
| anything else | — | JSON 404 (`[...path].ts`), never the dashboard HTML |

`workerId` / `workerName` body fields are not accepted on mapping routes — the caller is the target. All routes are tagged `Worker Self`, so they are documented in the OpenAPI spec but never MCP tools. The `agentor` CLI (@docs/worker.md) is the friendly client.

### Platform Proxy

`/api/worker-self/platform/<path>` forwards to `/api/<path>` (with or without a leading `api/`) as the owner, over loopback HTTP (`loopback.ts`, `node:http` — no client timeouts, so a 600 s `exec` works) with a single-use internal auth capability whose `AuthContext.worker` is set. Only `content-type`, `accept` and `content-length` of the request are forwarded (cookies and forged internal-auth headers never reach the route); response headers pass through except `set-cookie` and hop-by-hop headers; bodies stream both ways with backpressure; the upstream call is aborted when the worker disconnects; non-GET calls are logged. The worker policy is checked before dispatch and again by the `/api` middleware.

### Worker MCP

`/api/worker-self/mcp` is a stateless Streamable HTTP MCP endpoint without OAuth (source IP + worker token are the identity; besides the headers it accepts the token as `?token=`, because some agent CLIs register an MCP server by URL alone — the boot registers `$ORCHESTRATOR_URL/api/worker-self/mcp?token=…`, redacted in logs and exports), independent of `MCP_ENABLED`. It shares the server factory and `createMcpHandler` with the OAuth `/mcp` endpoint (@docs/mcp.md): the same tools generated from the OpenAPI spec, executed as the owner (role `user`), filtered by the worker policy (no account or user tools), with instructions prefixed by a preamble naming the worker. Workers' agent CLIs get it registered as the MCP server `agentor` while platform access is `owner`. Root OAuth discovery documents for worker-self resource paths answer 404, so Codex's discovery probes don't start an OAuth flow.

### Worker Policy

`server/utils/worker-policy.ts`, `workerMayCall(method, path, access)`, enforced in one place — the `/api` auth middleware — for every call carrying `auth.worker` (proxy and worker MCP alike), and used to hide MCP tools a worker could never call. Only `owner` reaches the platform at all; methods are limited to GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS; paths are normalized (decoded, lower-cased, dot segments refused, duplicate slashes collapsed) before matching. Denied: `/api/worker-self/**` (recursion), `/api/auth/**`, `/api/setup/**`, `/api/account/**` (the owner's env vars, SSH private keys, the inbound key, OAuth apps, profile, password, agent logins, Rex), `/api/users/**`, `/api/rex-gateway/**`, worker export / import. Container create / PATCH additionally refuse host mounts and SSH keys for worker callers, Docker-in-Docker follows the regular-user rule, and the environment assignment rule applies to everything. It is not a sandbox — see `owner` under **Platform Access**.

The session-authenticated `/api/port-mappings`, `/api/domain-mappings` and `/api/usage` routes serve the dashboard; workers use the worker-self forms (or, with `owner`, the proxy).
