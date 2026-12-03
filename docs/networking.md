# Networking

Agentor runs a single **Traefik** container (`agentor-traefik`) that handles both
TCP port mappings (Layer 4 raw forwarding) and domain-based routing (HTTP/HTTPS
Layer 7 + TCP Layer 4 via SNI) for all managed workers. There is no separate
port-mapper container — each port mapping becomes a dedicated Traefik entrypoint
on the same container. The orchestrator manages Traefik's lifecycle via dockerode.

## Docker Networks

| Network | Members | Purpose |
|---|---|---|
| `agentor-net` (`DOCKER_NETWORK`, created by the compose file or the orchestrator) | orchestrator (container name `agentor-orchestrator`), workers, Traefik | Traefik routes to workers by container name; workers call `ORCHESTRATOR_URL=http://agentor-orchestrator:3000` (worker-self API, `agentor` CLI, worker MCP), identified by their source IP on this network plus their worker token. Every worker of every user shares this bridge — services without authentication of their own (chromium CDP, socks5) are reachable by other workers, code-server / noVNC sit behind the service gate (@docs/authentication.md → Multi-User Hardening) |
| `agentor-rex-net` (created by the orchestrator) | Rex gateway `agentor-rex`, the orchestrator (joins itself with the alias `agentor-orchestrator`) | the gateway's calls back to the orchestrator; the gateway is never on `agentor-net`, so its shell accounts can't reach workers' unauthenticated services (@docs/rex.md) |
| each worker's DinD bridge (`172.17.0.0/16`) | containers a worker starts | private range, allowed by the worker firewall |

Workers reach the orchestrator in every firewall mode (private ranges stay open, @docs/environments.md). The orchestrator only accepts worker-self calls whose `Host` is `agentor-orchestrator`, `localhost` or an IP literal, so the name in `worker-endpoint.ts` must match the orchestrator's container name.

Host ports the orchestrator publishes: the dashboard (`127.0.0.1:3000` in the compose files), Traefik's 80/443 and port-mapping entrypoints (below), and the Rex gateway's sshd on `0.0.0.0:REX_GATEWAY_PORT` (default 2222; none with `REX_GATEWAY_SSH=off`) — published by the gateway container itself, not through Traefik. Rex's Tailscale access publishes nothing: each user's Rex server is a device in the user's own tailnet (userspace, built into Rex) and dials out to Tailscale (@docs/rex.md). A taken gateway port leaves the gateway in `error` (shown in Account → Rex and System Settings) without affecting Traefik.

## Port Mappings

Port and domain mappings are created from the dashboard, the REST / MCP API, or by a worker for itself (`agentor ports add`, `agentor domains add` → the worker-self routes, gated by the environment's Expose APIs flags; @docs/environments.md). All paths share the same validation and the strict, transactional reconcile below.

Port mappings are persisted per user at `<DATA_DIR>/users/<userId>/port-mappings.json` and survive
orchestrator restarts. They also survive worker lifecycle events — stop/restart,
archive/unarchive, and rebuild all preserve the mapping. Mappings are only
removed when the worker is permanently deleted. Each mapping carries the standard
base-resource fields (`id` UUID, `userId`, `createdAt`, `updatedAt`) and is keyed
internally by the stable `containerName` (not the Docker container id), so Traefik
continues routing to the worker after it comes back under a new container id. The
`workerId` field holds the owning worker's UUID `id`, while `containerName` is the
Traefik DNS backend; on rebuild and unarchive the mapping's `containerId`/`workerId`
linkage is re-resolved automatically via `reassignWorkerMappings`.

**Architecture:**
- `PortMappingStore` (`port-mapping-store.ts`): Persists mappings per user at `<DATA_DIR>/users/<userId>/port-mappings.json`, extends `UserScopedJsonStore<string, PortMapping>` (keyed by the UUID `id`)
- `TraefikManager` (`traefik-manager.ts`): Handles both port and domain mappings on the same container. For each port mapping it emits:
  - A dedicated TCP entrypoint in `buildCmd()`: `--entrypoints.pm-<port>.address=:<port>` (static config — adding or removing a mapping triggers a container recreate via drift detection)
  - A catch-all TCP router (`HostSNI(*)`) in `traefik-config.yml` pointing at `<containerName>:<internalPort>` via Docker DNS (dynamic config — the file provider watch picks up router changes hot, though entrypoint changes still need a recreate)
  - A Docker `PortBindings` entry with the appropriate `HostIp` (`127.0.0.1` or `0.0.0.0`) matching the mapping type

**Container recreation triggers:**
- Any port mapping added/removed (entrypoint list changes → Cmd drift → recreate)
- Port type changed (`localhost` ↔ `external`) on the same external port (PortBindings drift → recreate)
- DNS provider env vars added/removed

**Port types (no fixed ranges — any port except 80/443 when domain routing is also active):**
- **localhost**: Docker publishes with `127.0.0.1` binding (host only)
- **external**: Docker publishes with `0.0.0.0` binding (accessible from network)

## Reconcile Robustness (misconfig safety)

Because a port mapping (always) and the first domain mapping/dashboard (which binds host 80/443) trigger a **Traefik container recreate**, a mapping whose host port can't be bound — already taken by another container or a host process, or 80/443 while domain routing is active — would otherwise leave the running Traefik removed and a new one unable to start. In production the dashboard is served *through* Traefik, so this used to lock the operator out with no way to revert the bad mapping. The reconcile path is therefore layered to never let a user misconfiguration wedge Traefik:

1. **Reserved ports (`assertPortAcceptable`)** — the port-mapping create handlers reject external **80/443** with **409** whenever the web entrypoints are active (`needsWebEntrypoints()` — any domain mapping or a configured dashboard subdomain). These are structurally Traefik's own, so a `pm-80`/`pm-443` entrypoint could never coexist with them.
2. **Pre-flight host-port check** — before tearing down the running Traefik, the reconcile computes the **new** host ports (those the running container does not already bind) and checks them against the published ports of all other Docker containers. A clash throws **before** any destructive action, so the working Traefik (and the dashboard) is never touched. Caught by the create handler → **409**, mapping rolled back out of the store.
3. **Transactional create + rollback (`createOrRollback`)** — `TraefikManager` keeps a `lastGoodMappings` snapshot (the mappings that last produced a *running* container). If `createTraefik()` fails to start despite the pre-flight (e.g. a non-Docker host process owns the port, or a TOCTOU race), the manager rebuilds Traefik from the last-good snapshot so the dashboard returns, then re-throws. The half-created container is force-removed before retry.
4. **Strict reconcile + store rollback (`reconcileStrict`)** — mapping-create handlers call `reconcileStrict()`, which *rejects* (unlike the fire-and-forget `reconcile()` used by lifecycle callers) when its apply failed. On rejection the handler deletes the just-persisted mapping and returns **409** — so a mapping that can't be applied never survives in the store to re-break Traefik on the next reconcile. The SSH/auto-port-mapping allocator additionally retries the next free port when its candidate can't bind.
5. **Startup self-healing (`startOrSelfHeal`)** — if a previously-persisted mapping slipped through (e.g. a port freed then re-taken), at startup a found-but-stopped Traefik that fails to start is recreated with a **reduced** config: port mappings whose host port is currently occupied are dropped (keeping the rest + domain routing + dashboard) so the dashboard always comes back. The dropped mapping is left in the store, unrouted, for the operator to inspect and remove.

Net effect: a bad port/domain mapping is rejected with a 409 (usually with **zero** disruption via layers 1–2; at worst a few-second blip via layer 3), and the dashboard is never left unreachable. The fire-and-forget `reconcile()` used by rebuild/unarchive/import/startup benefits from layers 3 and 5 automatically.

## Domain Mappings (Traefik)

Domain-based routing via a Traefik reverse proxy container. Optional — requires `BASE_DOMAINS` env var. Supports multiple base domains with per-domain TLS challenge configuration. Each domain mapping specifies which base domain it uses. Supports HTTP, HTTPS, and TCP protocols with optional HTTP basic auth per mapping. Subdomain is optional — when omitted (empty string), the bare base domain itself is mapped directly (e.g., `example.com` instead of `sub.example.com`). Each base domain can independently be mapped bare or with subdomains. Path-based routing is supported for HTTP/HTTPS — different paths on the same domain can route to different workers (e.g., `/api` to backend, `/app` to frontend). The path prefix is automatically stripped before forwarding (StripPrefix middleware).

Mappings can also be marked **wildcard**, in which case the router matches any single-label prefix of the host alongside the exact host — e.g. a wildcard mapping on `a.example.com` routes both `a.example.com` and `foo.a.example.com` to the same worker. Wildcard also works on the bare base domain (empty subdomain) to route every first-level subdomain of `example.com` at once. Wildcard matching is single-label deep, matching DNS wildcard and wildcard-certificate semantics (`*.a.example.com` does not cover `x.y.a.example.com`). Wildcard routers are assigned explicit low priority so an exact-host mapping always wins over a wildcard that would otherwise match the same name. All three protocols support wildcard: HTTP and HTTPS routers use `Host(…) || HostRegexp(…)`; TCP routers use `HostSNI(…) || HostSNIRegexp(…)` — TCP wildcard therefore requires TLS (SNI is a TLS concept), which in turn requires the base domain to use `:dns:provider` or `:selfsigned`.

**Wildcard + TLS:**
- **`none`** (plain HTTP, no TLS): router simply adds a `HostRegexp` alternate — no certificate needed.
- **`dns:provider`**: the wildcard router sets `tls.domains = [{ main: host, sans: ['*.host'] }]`, so Traefik asks Let's Encrypt for a single cert containing `host` + `*.host` via DNS-01. Only `host` appears in Certificate Transparency logs as a named leaf (plus the wildcard SAN), avoiding per-subdomain CT leakage.
- **`selfsigned`**: a per-host wildcard cert (`*.host` with SAN `host`) is generated lazily the first time a wildcard mapping targets that host, signed by the local CA, and reused for subsequent mappings. The router uses empty `tls: {}` and Traefik picks the cert by SNI from the file provider.
- **`http` (HTTP-01 ACME)**: rejected with 400 — HTTP-01 cannot issue wildcard certificates, and issuing a new cert per discovered subdomain would leak the subdomain inventory to Certificate Transparency logs.

Like port mappings, domain mappings are keyed by the stable `containerName` and persist across worker stop/restart, archive/unarchive, and rebuild — only permanent deletion removes them. Traefik routes to the worker by `containerName` via Docker DNS, so a rebuilt/unarchived worker is picked up automatically after its new container joins the network.

**Reserved hosts.** A mapping must not take over the dashboard: `DomainMappingStore.add` — which the dashboard, batch, worker-self and import paths all go through — refuses with **409** any mapping whose host is the dashboard host (`DASHBOARD_SUBDOMAIN.DASHBOARD_BASE_DOMAIN`) or the public-URL host (`BETTER_AUTH_URL`'s host), exactly or through a wildcard — including a bare-domain wildcard on the dashboard's base domain — for every protocol, with or without a path (`findReservedHostConflict`, hosts from `Config.reservedHosts`, listed in System Settings as "Reserved for the dashboard"). On top, the dashboard's HTTP router gets priority **1,000,000** (Traefik otherwise ranks routers by rule length, so `Host(dash) && PathPrefix(/x)` would win), and `writeTraefikConfig` skips (and logs) any already-stored mapping that conflicts, so a mapping saved before this check cannot hijack the dashboard either.

**Imported mappings** get the same validation as the create routes (`utils/mapping-input.ts`), the reserved-port and reserved-host checks and a strict reconcile — all at once first, then one at a time when that fails; anything invalid or unbindable is dropped and logged, so one bad bundle can never block mapping changes for everyone.

### External Mode (`TRAEFIK_MODE=external`)

For deployments where another reverse proxy already owns 80/443 (and often the dashboard's TLS). With `TRAEFIK_MODE=external`, `TraefikManager` never creates the `agentor-traefik` container: every reconcile/recreate just (re)writes `<DATA_DIR>/traefik/traefik-config.yml` — the same file-provider config the bundled Traefik reads — and records it as last-good. **The proxy must mount `<DATA_DIR>/traefik` at `/data`** (read-only is enough), so the self-signed certificate paths in the file (`/data/selfsigned-certs/…`) resolve. Before this subdirectory existed the file lived at `<DATA_DIR>/traefik-config.yml`: on startup the old file is deleted and a warning tells external-mode operators to repoint their proxy. There is no host-port pre-flight (the ports belong to the external proxy), and a Traefik left over from an earlier managed-mode run is removed so it cannot hold those ports. Domain mappings are accepted and stored exactly as in managed mode; publishing them is the external proxy's job (e.g. a Traefik with a file provider on that directory, or a bridge that translates the file/store into the proxy's own config). The update checker and Images panel leave Traefik out. Pair it with an `https://` `BETTER_AUTH_URL` to keep passkeys when the dashboard is served by that proxy.

### TLS Challenge Types

Each base domain in `BASE_DOMAINS` specifies its own TLS challenge type:

| Format | Challenge | TLS | Wildcard | Requires |
|--------|-----------|-----|----------|----------|
| `domain.com` | none | No | No | Nothing |
| `domain.com:http` | HTTP-01 | Yes | No | Port 80 publicly accessible |
| `domain.com:dns:provider` | DNS-01 | Yes | Yes (`*.domain.com`) | DNS provider credentials |
| `domain.com:selfsigned` | Self-signed CA | Yes | Yes (`*.domain.com`) | User trusts the CA cert in browser |

Example: `BASE_DOMAINS=a.com:dns:cloudflare,b.com:http,c.com,d.com:selfsigned`

**DNS provider configuration** uses `ACME_DNS_<PROVIDER>_*` env vars (provider name uppercased, hyphens → underscores):
- `ACME_DNS_<PROVIDER>_VARS` — comma-separated env var names to forward to Traefik container (required)
- `ACME_DNS_<PROVIDER>_DELAY` — seconds to wait before DNS check (optional)
- `ACME_DNS_<PROVIDER>_RESOLVERS` — comma-separated DNS resolvers for verification (optional)

**Protocol validation:** HTTPS and TCP mappings require TLS — the API rejects them for bare (no challenge) domains. HTTP protocol mappings work on all domains.

### Certificate Resolvers

Traefik certificate resolvers are created dynamically based on configured challenge types:
- `letsencrypt` — HTTP-01 (created when any `:http` domain exists)
- `letsencrypt-dns-<provider>` — DNS-01 per provider (e.g., `letsencrypt-dns-cloudflare`)

DNS-challenged domains get wildcard TLS: `{ certResolver, domains: [{ main, sans: ["*.domain"] }] }`

### Self-Signed Certificates

Domains configured with `:selfsigned` use a locally generated CA to issue wildcard certificates. No external DNS or Let's Encrypt needed — ideal for development or private networks.

**Architecture:**
- `SelfSignedCertManager` (`selfsigned-certs.ts`): Generates and stores a root CA certificate + per-domain wildcard certificates using `node-forge`
- CA cert (10-year validity) + domain certs (5-year) stored in `<DATA_DIR>/traefik/selfsigned-certs/` (moved there from `<DATA_DIR>/selfsigned-certs/` on startup, so the trusted CA survives the upgrade)
- Certs are generated on first startup and reused across restarts (persisted in data directory)
- Traefik loads certs via its file provider config (`tls.certificates` section in `traefik-config.yml`)
- Self-signed routers use `tls: {}` (empty — Traefik auto-matches the certificate by SNI from loaded certs)
- CA cert downloadable via `GET /api/domain-mapper/ca-cert` and from the dashboard UI ("CA cert" button)
- Each domain gets a wildcard cert with SANs: `domain.com` + `*.domain.com`
- Mixed configurations work: some domains can use `:selfsigned` while others use `:http` or `:dns:provider`

### Config Drift Detection

On reconcile, `TraefikManager` compares the running container's `Cmd` and DNS-related `Env` entries against expected values (from `buildCmd()`/`buildEnv()`). On drift (e.g., added/removed DNS providers, changed env vars), the container is automatically recreated.

### Traefik Container Architecture

- `DomainMappingStore` (`domain-mapping-store.ts`): Persists mappings per user at `<DATA_DIR>/users/<userId>/domain-mappings.json`, extends `UserScopedJsonStore<string, DomainMapping>` (keyed by the UUID `id`). Each mapping includes `baseDomain` and optional `path` fields. Uniqueness checked on `subdomain + baseDomain + path` per protocol (same subdomain can exist on different base domains; same domain can have different path prefixes).
- `TraefikManager` (`traefik-manager.ts`): Manages the `agentor-traefik` container lifecycle. On mapping changes, writes a Traefik file provider config (`traefik-config.yml`), then ensures the Traefik container exists. Uses `providers.file.watch=true` so config changes are picked up without container restart. Serialized via promise queue. Routes use per-mapping `baseDomain` + `getTlsConfig()` for per-domain cert resolver selection. Dashboard uses `dashboardBaseDomain` from config. The build/create path is parameterized by an explicit `Mappings` snapshot (`{ domain, port }`) — `buildCmd(m)` constructs Traefik CLI args with per-challenge-type resolvers, `buildEnv()` collects DNS provider env vars, `hasContainerConfigDrift(info, m)` detects when running container config diverges from expected — so a reconcile can be replayed against a previous snapshot for rollback/self-heal without mutating the stores. Two reconcile entry points share one queue: fire-and-forget `reconcile()` (logs + self-recovers) and `reconcileStrict()` (rejects so a create handler can roll back the offending mapping). See **Reconcile Robustness** above for the layered misconfig handling (reserved ports, pre-flight, transactional rollback, startup self-heal).
- Traefik container: publishes ports 80 and 443, receives DNS provider env vars, uses Let's Encrypt ACME with challenge-specific resolvers
- Dashboard subdomain: if `DASHBOARD_SUBDOMAIN` is set, the orchestrator dashboard is accessible at `<DASHBOARD_SUBDOMAIN>.<DASHBOARD_BASE_DOMAIN>` (defaults to first domain in `BASE_DOMAINS`). Uses the dashboard domain's challenge type for TLS (or plain HTTP if no challenge). Its router has priority 1,000,000 and its host is reserved (see **Reserved hosts**).

**Container lifecycle:**
- Created when any port mapping, domain mapping, or dashboard subdomain exists; removed when all three are empty
- Domain-mapping-only updates are hot-reloaded via the Traefik file provider (no container restart)
- Container recreated on Cmd/Env/PortBindings drift — e.g. adding a DNS provider, adding or removing a port mapping (entrypoint list changes), or switching a port mapping between `localhost`/`external`. A recreate is **pre-flighted**: the new host ports are checked for conflicts before the running container is removed, and a failed (re)create rolls Traefik back to its last-good config so the dashboard is never left down (see **Reconcile Robustness**)
- Labeled `agentor.managed=traefik`
- Mounts only `<DATA_DIR>/traefik/` read-only at `/data` (a host bind of that directory, or the data volume with `VolumeOptions.Subpath: traefik`) for `traefik-config.yml` (file provider) and the self-signed certs — never the whole data directory, so the internet-facing proxy cannot read users' SSH keys, Rex tokens or the auth database. Paths inside Traefik are unchanged; a Traefik container with the old whole-directory mount counts as drifted and is recreated
- Uses a separate named volume (`agentor-traefik-certs`) for Let's Encrypt certificate storage
- Connected to `agentor-net` for Docker DNS resolution of worker container names

**Basic auth:** SHA1 htpasswd format generated in `traefik-manager.ts` using Node.js `crypto.createHash('sha1')`. Applied as Traefik middleware per-mapping. The dashboard subdomain also supports basic auth via `DASHBOARD_AUTH_USER` and `DASHBOARD_AUTH_PASSWORD` env vars (both required to enable).
