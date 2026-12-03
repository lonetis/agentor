<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/agentor-logo-dark.png">
    <img src="docs/assets/agentor-logo-light.png" alt="Agentor — orchestrate AI agents" width="480">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/lonetis/agentor/actions/workflows/docker-build.yml"><img src="https://github.com/lonetis/agentor/actions/workflows/docker-build.yml/badge.svg?branch=main" alt="Build and Push Docker Images"></a>
  <a href="https://github.com/lonetis/agentor/actions/workflows/docker-refresh.yml"><img src="https://github.com/lonetis/agentor/actions/workflows/docker-refresh.yml/badge.svg" alt="Refresh Docker Images"></a>
</p>

Self-hosted alternative to Claude Code Web, Codex in the Cloud and similar managed agent environments. Agentor runs AI coding agents in isolated Docker containers — each worker with a live terminal, VS Code, a virtual desktop, port and domain mapping and GitHub / GitLab integration — managed from one web dashboard, from the Rex terminal app, or by an AI agent over MCP. Workers configure themselves: an agent stores its project's setup and start-up commands with the worker, so a rebuild onto a new image brings the project back working.

![Agentor Dashboard](docs/screenshot.png)

## Features

- **Pre-installed agents** — Claude Code, OpenAI Codex and Google Antigravity in every worker, each signed in once per user and shared across all of that user's workers
- **Live terminal** — tmux tabs in the browser with touch support, a composer for phones and a text view for copying
- **Self-configuring workers** — every worker has a setup script (installs what the project needs at every start) and an init script (starts the dev server or agent in tmux); agents change them, switch environments, rebuild and restart their own worker through the built-in `agentor` command, and learn how from a platform guide installed as an agent skill
- **Agents that control the platform** — optionally let a worker's agents manage your other workers, environments and mappings on your behalf (per environment: none, own worker only, or everything you can do)
- **Rex terminal access** — your own Rex server for the [Rex](https://www.superlogical.com/rex) app, reached over SSH or your tailnet: every worker is a Rex session, every tmux window a tab, and a new session creates a worker
- **VS Code** — code-server in the browser per worker, or a native VS Code client through a tunnel
- **Virtual desktop** — a full desktop with Chromium in the browser
- **Environments** — reusable worker settings: CPU and memory limits, network firewall (full, package managers only, custom allow-list, blocked), Docker-in-Docker (admins only, unless allowed for everyone), env vars, setup and init scripts, which git credentials workers get (none for untrusted code); admins can edit the default environment
- **GitHub & GitLab** — GitHub, gitlab.com and self-managed GitLab servers: search, pick and create repositories and branches, clone private repos with your own token, `gh` / `glab` signed in inside workers
- **SSH keys** — generate or import SSH keys in your account and attach them to workers for git commit signing and ssh to other servers; log in to workers over ssh with your public key
- **Port & domain mapping** — expose worker ports on the host, or route subdomains (HTTP, HTTPS, TCP) to workers with Let's Encrypt or self-signed TLS and optional basic auth
- **Apps** — Chromium with remote debugging, a SOCKS5 proxy, VS Code tunnel and an SSH server per worker
- **Persistent workspaces** — workspace and agent data survive restarts, rebuilds and archiving; drag workers into your own order, archive them to free resources
- **Files** — upload files and folders, download the workspace
- **Worker export & import** — move a worker, with its settings, workspace and filesystem, to another machine
- **Usage & metrics** — your agents' usage limits and live CPU / RAM / disk / network per worker
- **Users & roles** — email, password and passkey login, admins and users, every user sees only their own workers; workers prove their identity with a per-container token, and the in-browser editor and desktop are locked to the dashboard
- **MCP server** — let an AI agent (Claude Code, Codex, …) drive Agentor with your account over OAuth, revocable at any time
- **Installable app** — install the dashboard on desktop, phone or tablet; it reconnects on its own after server restarts
- **Auto-updates** — update the orchestrator, worker and Traefik images from the dashboard
- **Logs & API docs** — a live log viewer for all containers, and interactive API docs at `/api/docs`

## Getting Started

You need Docker Engine 24+ with Compose v2.

### Quick start

No need to clone the repo — all images come from GHCR:

```bash
curl -fsSL https://raw.githubusercontent.com/lonetis/agentor/main/install.sh | bash
docker compose up -d
```

Open **http://localhost:3000**, create the admin account, then click your name in the sidebar footer → **Account** to add API keys and git tokens, or sign in to the agents (see below).

### Configuration

Server-wide settings (domain routing, TLS, the Rex gateway, logging, private registries, self-managed GitLab servers, dashboard basic auth) go in `.env` — copy [`.env.example`](.env.example), which documents every variable. Everything works without changes. API keys, git tokens, SSH keys and custom env vars are set by each user in the dashboard, not in `.env`.

**Sharing an instance with other users:** Docker-in-Docker runs a worker as a privileged container (root on the host), and host bind mounts reach outside the container, so both are admin-only by default (`ALLOW_USER_DOCKER`, `ALLOW_USER_HOST_MOUNTS`). The default environment ships with Docker-in-Docker on — turn it off there before you give people you don't fully trust an account. [docs/authentication.md](docs/authentication.md#multi-user-hardening) lists what isolates users and what doesn't (yet).

### Development Setup

[`docker-compose.dev.yml`](docker-compose.dev.yml) runs the orchestrator from source with hot reload. Build the worker image first:

```bash
docker build -t agentor-worker:latest ./worker
docker compose -f docker-compose.dev.yml up
```

### Production Setup

[`docker-compose.prod.yml`](docker-compose.prod.yml) uses the pre-built images from GHCR:

```bash
docker compose -f docker-compose.prod.yml up -d
```

The `latest` images are rebuilt daily so the base OS, packages and agent CLIs stay current. Every rebuild is smoke-tested on amd64 and arm64 before `latest` moves and is kept as a dated `refresh-YYYYMMDD` tag — pin one in the compose file for a fixed build. The **Images** panel (System tab) pulls updates into a running deployment; workers pick up a new image when you rebuild them.

The orchestrator starts Traefik (`agentor-traefik`) by itself when you add the first port or domain mapping, and the Rex gateway (`agentor-rex`) when the first user turns on Rex access.

## Agent Login

Each user signs in to their own agent subscriptions and stores their own API keys; the same logins are reused across all of their workers.

| Agent | Log in inside any of your workers | Or set an API key in Account → Environment variables |
|-------|-----------------------------------|------------------------------------------------------|
| **Claude** ([Claude Code](https://github.com/anthropics/claude-code)) | `claude` → `/login` | `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` |
| **Codex** ([OpenAI Codex](https://github.com/openai/codex)) | `codex login --device-auth` | `OPENAI_API_KEY` |
| **Antigravity** ([Google Antigravity CLI](https://antigravity.google/docs/cli/reference)) | `agy` → Google OAuth (open the printed URL, paste the code back) | `GEMINI_API_KEY` |

> [!IMPORTANT]
> OAuth refresh tokens rotate on use. Always log in inside a worker — never copy tokens from your own machine, or both copies stop working.

To start an agent automatically, put its command in the worker's **Init script** (Worker Settings → Scripts), e.g. `claude --dangerously-skip-permissions`. To sign in again, use **Reset** next to the agent in **Account → Agent logins**. Antigravity replaced the Gemini CLI; on first launch `agy` asks for a colour scheme and Google's Terms of Service.

Git tokens (`GITHUB_TOKEN`, `GITLAB_TOKEN`, and `GITLAB_<NAME>_TOKEN` for each self-managed GitLab server) go in the same list. Any other `KEY=value` you add there is set in all of your workers.

## Rex

Connect over SSH, Tailscale or both — each is switched on separately in **Account → Rex**:

- **SSH** — save your SSH public key in **Account → SSH**, turn on **SSH access** and add the shown address in Rex for Mac (**Add Remote Host…**), or run `rex hosts add agentor ssh://<username>@<host>:<port>`. The gateway listens on port 2222 by default (`REX_GATEWAY_PORT`); make sure it is reachable from your Mac.
- **Tailscale** — turn on **Tailscale access** and click **Sign in to Tailscale**: your Rex server joins your own tailnet as a device (no port to open). Add the shown `https://<device>.<tailnet>.ts.net` address in Rex on any device of that tailnet (the tailnet needs MagicDNS and HTTPS certificates).

Your workers appear as Rex sessions and their tmux windows as tabs. Tabs you open in a worker's session become new tmux windows in that worker; a session you create becomes a new worker. Worker tabs use Rex's own selection, copy and scrollback by default (**Worker tabs: Native**); switch to **tmux** for tmux's mouse mode. Your Rex account is your username (**Account → Profile**).

## MCP Server

Agentor serves an MCP server at `<your dashboard URL>/mcp`. Add it to any MCP client that supports remote servers with OAuth, for example Claude Code:

```bash
claude mcp add --transport http agentor https://agentor.example.com/mcp
```

The client opens a browser window where you sign in and approve it; it then acts with exactly your permissions. **Account → MCP access** shows the URL and lets you revoke clients. The URL must be HTTPS (plain `http://localhost` works for local use); see `BETTER_AUTH_URL` and `MCP_ENABLED` in `.env.example`.

## Install as an App

- **Chrome / Edge / Android** — the **Install app** button in the sidebar footer, or the browser's install menu.
- **iPhone / iPad** — Safari → **Share → Add to Home Screen**. Home-screen apps keep their own cookies, so sign in again inside the app.

Installing needs HTTPS (the dashboard subdomain or your own reverse proxy) or `http://localhost`. Behind HTTP basic auth (`DASHBOARD_AUTH_USER`), sign in once in the browser first.

## Storage

All data lives in `./data/` on the host by default — easy to browse, back up and move. To use a Docker named volume instead, change the `/data` mount in the compose file to `agentor-data:/data`; Agentor detects the mode by itself. In directory mode a worker's workspace is at `./data/users/<userId>/workspaces/<workerId>/`.

## Ports

| Port | Binding | Purpose |
|------|---------|---------|
| `3000` | `127.0.0.1` | Web dashboard (including the desktop and editor proxies) |
| `80`, `443` | `0.0.0.0` | Domain routing through Traefik (only with `BASE_DOMAINS`) |
| your choice | `127.0.0.1` or `0.0.0.0` | Port mappings (internal or external) |
| `22000`–`22999` | `0.0.0.0` | SSH app of each worker (allocated on start) |
| `2222` | `0.0.0.0` | Rex gateway SSH (only while a user has Rex access; not with `REX_GATEWAY_SSH=off`) |

## License

MIT
