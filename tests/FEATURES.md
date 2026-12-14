# Agentor — Comprehensive Feature List

Every user-facing feature of Agentor — the web dashboard, the REST / MCP API, the worker runtime and the Rex terminal gateway — organized by category. This document drives the Playwright test suite — every item below must have test coverage.

Section numbers are stable: §8–§10 (Capabilities, Instructions, Init Script presets) were removed and are kept as placeholders so references to other sections stay valid. New areas are §30–§34.

---

## 0. Authentication & Authorization

### 0.1 First-run Setup
- `/api/setup/status` is public and returns `{ needsSetup, passkeysEnabled, mcpUrl }` (`mcpUrl` = the OAuth-protected MCP server URL, or `null` when MCP is disabled)
- When no users exist, navigating to any dashboard URL redirects to `/setup`
- Setup page shows the Agentor mark above the "Welcome to Agentor" heading and asks for name, email, username (`setup-username`, follows the email's local part until edited, rule hints), password, confirm password
- Password must be at least 8 characters; passwords must match
- `/api/setup/create-admin` creates the first user with role = `admin` (optional `username`, default the email local part; invalid → 400), auto-signs them in, and redirects to `/`
- Once any user exists, `/api/setup/create-admin` returns 409
- **No self-registration**: better-auth's `POST /api/auth/sign-up/email` is disabled (an error even from a trusted origin, no account created); accounts come only from the setup and from admins (`/api/users`, the admin plugin's create-user)
- Setup page redirects to `/login` when setup is already complete

### 0.2 Login
- Navigating to any protected URL while unauthenticated redirects to `/login`
- Login page renders the Agentor mark above the "Agentor" / "Orchestrator" heading, an **Email or username** field (`name="identifier"`) + password field and a Sign in button; input with an `@` signs in by email, anything else by username
- `/login` is public (bypasses the auth middleware)
- Incorrect credentials show an error message, no redirect
- Correct credentials redirect to `/` (dashboard) via full page reload
- Authenticated users navigating to `/login` are redirected to `/`

### 0.3 Sign Out
- A Sign out icon button (`aria-label` / title "Sign out") sits in the sidebar footer, visible on every sidebar tab
- Clicking it calls `POST /api/auth/sign-out` and redirects to `/login`
- Sessions are invalidated server-side; subsequent `get-session` returns no user

### 0.4 Roles
- Two roles: `admin` and `user`
- Admin role sees every user's resources; user role sees only their own + the built-in default environment
- `/api/auth/admin/*` endpoints (create, list, setRole, remove, ban/unban) are restricted to admins
- Callers acting from inside a worker (platform proxy, worker MCP — §31) always act with the role `user`, even when the worker's owner is an admin

### 0.4a Usernames
- Every user has a unique **username** (better-auth `username` plugin): lower case, 2–31 characters, a letter first, then letters, digits, `-`, `_`; names of system accounts (`root`, `agent`, `sshd`, `docker`, …) and `rex` / `agentor` are reserved; input is lower-cased
- Signs in like the email (`POST /api/auth/sign-in/username`, the login page's identifier field)
- Created with an optional `username` (`POST /api/users`, setup); without one the email's local part (folded to the rules) or its first free numbered variant (`name2`, …) is used; a requested invalid name → 400, a taken one → 409
- Changed by the user (Account → Profile, `PATCH /api/account/profile`, better-auth `update-user` with the same rules) and by admins (`PATCH /api/users/:id`); taken → 409, invalid → 400
- Returned by `/api/account/me`, `/api/users` and the session
- Names the user's Rex gateway account; a change renames it (§33.2)
- Users created before usernames existed get one at startup: their Rex gateway account's name if they had one, else the email's local part (free variant when taken)

### 0.5 Resource Ownership
- Every resource shares a consistent, extensible base shape — `id` (UUID v4), `createdAt`, `updatedAt` — and user-owned resources additionally carry `userId` (a shared `BaseResource` / `UserOwnedResource` in `orchestrator/shared/types.ts`). New optional fields can be added later without breaking the base.
- Workers, port mappings, domain mappings, environments and SSH keys carry a `userId`
- The single built-in default environment has `userId: null` (`builtIn: true`) and is visible to all users. Its `id` is a stable UUID **deterministically derived from the slug `default`** (RFC 4122 v5), so references such as a worker's `environmentId` survive restarts. User-created environments get random UUIDs.
- better-auth is configured with `advanced.database.generateId: 'uuid'`, so user/session/account ids minted for NEW records are UUIDs (existing rows keep their original ids)
- Regular users cannot see or modify another user's resources (403 on mutations, filtered out of list responses)
- Admins can see and modify everything, but SSH keys and account data (env vars, SSH public key, agent logins, Rex access, OAuth apps) are strictly per user — admins see only their own
- Port/domain mappings inherit the `userId` of the target worker
- A worker may only use the default environment or one of its **owner's** environments — also when an admin creates or edits another user's worker, and on import (create / PATCH / worker-self PATCH → 403 for any other environment, 400 for an unknown one) — and only its owner's SSH keys (400 for an unknown key)
- Docker-in-Docker (privileged = root on the host) and host bind mounts are admin decisions: regular users may enable `dockerEnabled` only with `ALLOW_USER_DOCKER=true` and set host mounts only with `ALLOW_USER_HOST_MOUNTS=true` (both default `false`, §7.2, §24.2, §24.7); a worker acting as its owner always counts as a regular user
- Deleting a user removes their workers (active and archived: containers, volumes, imported images, port / domain mappings — Traefik reconciled), their Rex account and all their data before `DELETE /api/users/:id` answers; the periodic orphan sweep does the same for users removed otherwise, never overlaps, and sweeps nothing while the auth database has no users
- The seeded legacy files `defaults/{capabilities,instructions,init-scripts}.json` are deleted at startup; users' own legacy copies under `users/<id>/` are left on disk and only reported in the log

### 0.6 Admin-only Endpoints
- `GET /api/settings` — 403 for non-admin
- `GET /api/logs`, `DELETE /api/logs`, `GET /api/log-sources`, `WS /ws/logs` — admin-only (log sources expose worker container names)
- `POST /api/updates/apply`, `/check`, `/prune` — admin-only
- `PUT /api/environments/:id` on the built-in default environment and `POST /api/environments/:id/reset` — admin-only (403 "Only admins can modify the default environment")
- `/api/users/**` — admin-only

### 0.7 System Tab (Admin Only)
- The sidebar System tab (Images card, Tools card with Logs, System Settings, Users and API Docs) is only shown to admin users — every action inside it hits an admin-only endpoint. Regular users do not see the System tab at all (a persisted `system` tab falls back to Workers).

### 0.8 Users Modal (Admin Only)
- "Users" in the System tab's Tools card opens the modal (dialog named "Users"); Close in the header
- Lists all users: avatar, name, role badge (`admin` / `user`), `banned` badge, `you` badge for the current user, `@username` (`user-username`) and email; each row carries `data-user-row="<email>"`
- **New user** button opens an inline form ("New user": Name, Email, optional Username (`new-user-username`, placeholder = the suggestion from the email), Password with hint "Minimum 8 characters", Role) with **Create** / Cancel; errors inline (`role="alert"`)
- Row actions (not on your own row): **Make admin** / **Demote**, **Reset password** (toggles an inline form with a "New password" field and **Set password**, `aria-expanded`), **Delete** (confirm dialog "Delete <email>?" → **Delete**; the account, its sessions and all of its workers, environments, keys and settings are removed)
- Success notices (`role="status"`): "Created <email>", "Deleted <email>", "Password updated for <email>"; per-row busy states
- Backed by the `/api/users` REST API (§24.19) — the same routes the MCP user tools use; errors (e.g. duplicate email, demoting yourself) are shown in the modal (`role="alert"`)
- On phones each row's actions wrap onto their own right-aligned line

### 0.9 Account Card
- Sidebar footer (pinned to bottom, always visible across tabs) shows the current user's avatar, name, a blue `admin` badge for admins, email, the PWA install button (when installable, §1.7) and the Sign out icon button
- The user info area is a button named "Account settings" that opens the Account modal

### 0.9b Account Modal (self-service)
- Dialog named "Account settings" with Close in the header; full-screen sheet on phones
- Sections are tabs (`role="tab"`) in a tab list named "Account sections": **Profile & security** (default), **Environment variables**, **SSH**, **Agent logins**, **Rex**, **MCP access** (only when MCP is enabled). Vertical side nav from 768px, a horizontally scrollable tab row on phones. Hidden panels stay in the DOM with `hidden` — click the tab first. Other dialogs can open the modal on a given section (e.g. "Manage SSH keys" → SSH)
- **Profile & security**
  - **Profile**: Name, Email, Username (`account-username`; "Also the name of your Rex gateway account: changing it changes your Rex SSH address."; invalid names are refused before sending), **Save profile**. Email changes apply immediately (no verification email).
  - **Password**: heading "Change password" (Current password + New password + Confirm new password) or "Set a password" when the user has none (no current password; hint "Minimum 8 characters" shown only then). Server rejects a wrong current password. **Remove password** (only when a passkey exists) → confirm "Remove your password?" → **Remove password**
  - **Passkeys** (when enabled, §0.12)
- **Environment variables** — stored per user as one uniform list of `{key, value}` pairs keyed by the env var NAME (no hardcoded fields); a failed load shows `env-load-error` with Retry
  - **Predefined environment variables** (`data-testid="account-api-keys"`): one masked input (eye toggle "Show <KEY>", `aria-pressed`) per key in `PREDEFINED_ENV_VAR_KEYS` (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) **plus every git provider's token variable** from `/api/git-providers` (each self-managed GitLab in `GITLAB_INSTANCES` adds `GITLAB_<NAME>_TOKEN`, hinted "GitLab (<name>) token"); inputs are labelled by the env var NAME (`data-testid="env-<KEY>"`). Providers load before the stored list is split, so a saved provider token always lands in its predefined slot.
  - **Custom environment variables** (`data-testid="account-custom-env-vars"`): **Add variable**, rows (`custom-env-row`) with KEY (`custom-env-key`, "Variable name") and value (`custom-env-value`, "Variable value") inputs, "Show value" (`aria-pressed`) and "Remove variable" buttons; a new row's KEY gets focus. Keys validated `[A-Z_][A-Z0-9_]*`; reserved names (every worker system env var — `ENVIRONMENT`, `WORKER`, `WORKER_ID`, `ORCHESTRATOR_URL`, `AGENTOR_PLATFORM_ACCESS`, … — plus `HOME`, `PATH`, `USER`) and duplicates are rejected with an inline error. On phones a row stacks.
  - One sticky save row: **Save env vars** (`env-save`, `PUT /api/account/env-vars` replaces the whole list), "Unsaved changes" hint, `env-error` / `env-success`
  - KEY / value inputs have autocapitalize / autocorrect / spellcheck off
- **SSH**
  - **Your public key (inbound)** (`data-testid="account-ssh"`): textarea (`env-sshPublicKey`, hint "ssh-ed25519 / ssh-rsa / ecdsa-sha2-*") + **Save SSH key** (`env-save-ssh`, `PUT /api/account/ssh-key`), "Unsaved changes", `ssh-error` / `ssh-success`. The key is written only to `<DATA_DIR>/users/<userId>/ssh/authorized_keys` (bind-mounted read-only into every worker for the SSH app) and is the key the Rex gateway accepts (§33). Max 64 KiB.
  - **SSH keys** library (outbound key pairs, §32.1)
- **Agent logins** (`data-testid="account-agent-credentials"`): rows (`agent-cred-<agentId>`) for Claude, Codex and Antigravity with a "Logged in" / "Not logged in" badge and a **Reset <Agent> login** button → confirm "Reset the <Agent> login?" → **Reset** (overwrites the per-user OAuth file with `{}`; Codex's is deleted); load errors with Retry. Login itself happens by running the agent CLI inside one of the user's workers — credentials live at `<DATA_DIR>/users/<userId>/credentials/` and are shared with all of the user's workers (§24.15a).
- **Rex** — Rex terminal gateway access (§33.5)
- **MCP access** (`data-testid="account-mcp"`): "MCP server" with the Server URL (`mcp-url`, selected on tap, "Copy MCP URL") and the Claude Code command `claude mcp add --transport http agentor <url>` (`mcp-setup-command`, "Copy Claude Code command"); copy shows a check mark for 1.5s or the toast "Copy failed — select the URL and copy it manually" (works on plain-http LAN origins). "Authorized applications": rows (`mcp-app`: name, authorization date, scopes) with **Revoke** (`mcp-app-revoke`) → confirm "Revoke access for <app>?" → **Revoke** (consent + tokens removed); empty state `mcp-apps-empty` "No applications authorized."
- Success (`role="status"`) and error (`role="alert"`) messages per form; no text below 12px
- Backed by `/api/auth/update-user`, `/api/auth/change-email`, `/api/auth/change-password` (better-auth) and Agentor's `/api/account/env-vars`, `/api/account/ssh-key`, `/api/account/ssh-keys`, `/api/account/agent-credentials`, `/api/account/rex` and `/api/account/oauth-apps`

### 0.9c Admin Password Reset
- In the Users modal each row except your own has **Reset password**, which opens an inline "New password" form and calls `PUT /api/users/:id/password` with **Set password** (no browser prompt)
- No current password required — only admins can invoke this endpoint

### 0.10 WebSocket Authentication
- All `/ws/terminal/:id[/:window]` connections require a valid session cookie and container ownership
- `/ws/desktop/:id`, the editor proxy, and the log stream WebSocket reject unauthenticated peers
- **Origin check** (cross-site WebSocket hijacking guard) on the terminal, editor, desktop and logs WebSockets: an upgrade carrying an `Origin` must come from a trusted origin (the CSRF list, §0.11a) or the requested host itself; an upgrade without `Origin` (non-browser client) is allowed
- The terminal WebSocket closes with explicit codes: 4400 bad URL, 4401 not signed in, 4403 forbidden (another user's worker or an untrusted page origin), 4404 worker not found, 1011 attach failed
- `/ws/rex/attach/...` authenticates differently (Rex gateway token + gateway source address, §33.4)

### 0.11 Layered Auth
- Traefik dashboard basic auth (`DASHBOARD_AUTH_USER`/`PASSWORD`) still works as an additional layer in front of the orchestrator; user auth is independent

### 0.11a CSRF / Origin enforcement
- better-auth's `/api/auth/*` endpoints reject mutating requests without a trusted `Origin`
- Every other `/api/*` request that changes state (anything but GET / HEAD / OPTIONS) and is authenticated by the session cookie must carry an `Origin` from the trusted-origins list; otherwise 403 `Forbidden: untrusted request origin`. This stops same-site pages (e.g. a worker's domain mapping on the dashboard's base domain) from submitting forms to the API with the SameSite=Lax cookie. Worker-self routes (no cookie), MCP tool calls and platform-proxy calls (internal capability) are unaffected

### 0.12 Passkey (WebAuthn) Authentication
- **Conditional enablement**: Passkeys are only available when the dashboard is served over Traefik with both `DASHBOARD_SUBDOMAIN` and `DASHBOARD_BASE_DOMAIN` set. When disabled, the passkey plugin is not registered at all and every passkey UI element is hidden via the `passkeysEnabled` flag on `GET /api/setup/status`. WebAuthn config (when enabled): `rpID = <subdomain>.<base>` (override with `BETTER_AUTH_RP_ID`), `origin = https://<subdomain>.<base>`, `rpName = 'Agentor'`. Users must access the dashboard via the Traefik URL for passkey flows to work. Without a Traefik dashboard, passkeys are also enabled when `BETTER_AUTH_URL` is an `https://` URL (the dashboard sits behind an existing reverse proxy at a stable HTTPS origin): `rpID = <its host>` (or `BETTER_AUTH_RP_ID`), `origin = <its origin>`.
- **Setup page** has a Password / Passkey toggle (a `role="group"` named "Sign-in method", only shown when passkeys are enabled; the buttons expose `aria-pressed`). The Passkey path creates the initial admin via `POST /api/setup/create-admin-passkey-token` and `client.passkey.addPasskey({ context: token })` — no password required.
- **Login page** shows a "Sign in with passkey" button under the password form (only when passkeys are enabled). Conditional UI auto-fill is enabled but disabled when `navigator.webdriver` is set (avoids races in automation).
- **Account modal — Passkeys** (Profile & security tab): lists registered passkeys (name, "Added <date>", Remove button; "No passkeys registered." when empty), an Add passkey form with an optional "Name (optional)" field; removal asks "Remove passkey "<name>"?" → **Remove passkey**.
- **Account modal — Password**: heading switches between "Change password" and "Set a password". "Remove password" (confirm dialog) only when the user also has a passkey. "Set password" uses `POST /api/account/set-password` (no current password).
- **Credential balance invariant**: a user must always have at least one credential. Server enforces:
  - `POST /api/account/remove-password` returns 409 when no passkey is registered.
  - `server/middleware/passkey-guard.ts` intercepts `POST /api/auth/passkey/delete-passkey` and returns 409 when deleting the last passkey would leave the user with no credentials.
- **Custom endpoints**:
  - `GET /api/account/credentials` returns `{ hasPassword, passkeyCount }` for the current user.
  - `POST /api/account/set-password` sets a new password without requiring the current one (used by passwordless users).
  - `POST /api/account/remove-password` removes the password credential.
  - `POST /api/setup/create-admin-passkey-token` issues a one-shot 5-minute token for first-run passkey-only admin creation.
- **Better-auth passkey endpoints** (mounted under `/api/auth/passkey/*` when enabled): `generate-register-options`, `verify-registration`, `list-user-passkeys`, `delete-passkey`, `update-passkey`, plus `/api/auth/sign-in/passkey`.

### 0.13 OAuth 2.1 for MCP clients (consent + login continuation)
- better-auth acts as an OAuth 2.1 authorization server for MCP clients (details in §29): authorization code + PKCE (S256), refresh tokens, Dynamic Client Registration and Client ID Metadata Documents
- **Consent page** `/oauth/consent`: reached from `/api/auth/oauth2/authorize` with a signed query; shows the Agentor mark above the "Agentor" heading, "Authorize <client name>", the signed-in email, the origin approval redirects to (so look-alike client names can be spotted), and each requested scope with a description (`agentor` = "Full control of your Agentor account: create, run and delete workers, execute commands and read their screens, and manage environments, SSH keys, port and domain mappings, account settings and usage. Admins additionally grant user management and system administration."). **Approve** redirects back to the client's redirect URI with `code` + `state`; **Deny** redirects with `error=access_denied`. Visiting the page without a signed query shows an error and disabled buttons
- **Login continuation**: a signed-out user starting an authorization is sent to `/login?<signed query>`, which shows "Sign in to authorize an application to access your Agentor account."; after email/password or passkey sign-in the authorization continues to the consent page (not the dashboard). With a signed query the login page does not auto-redirect a signed-in user to `/`; a signed-out visit to the consent page is redirected to `/login` with the signed query preserved, so signing in resumes the authorization
- Apps a user authorized are listed / revocable in the Account modal (§0.9b)

---

## 1. Dashboard Layout

### 1.1 Page Structure
- Page loads with the Agentor mark, "Agentor" title and "Orchestrator" subtitle; browser title contains "Agentor"
- Left sidebar + main content area layout
- **Empty pane area** (`TerminalPlaceholder`, on the terminal background):
  - With workers: heading "Open a worker", "Pick a worker to open its terminal, or create a new one.", a list named "Workers" of the first 6 workers in sidebar order — running ones with **Open terminal** (`aria-label` "Open terminal of <name>"), stopped ones with **Start** ("Start <name>"), others with their status badge — "and N more in the sidebar" when there are more, a **New worker** button, and (fine pointers only) the hint "⌘ K opens the quick switcher"
  - Without workers: "Create a worker from the sidebar to get started" plus a **Create worker** button (both open the New Worker modal, shared state with the sidebar's "New Worker")
- Floating expand button appears when the sidebar is collapsed (see §2.2)
- A "Skip to panes" link (visible on keyboard focus) jumps to the pane area (`<main id="main-content">`)
- Landmarks: `<aside aria-label="Sidebar">`, `<nav aria-label="Sidebar sections">`, `<main>`; login, setup and OAuth consent pages also use one `<main>` landmark (with `min-h-dvh` and safe-area padding)
- Primary colour is blue and neutrals are gray (Nuxt UI app config); dark mode uses one palette shared with the terminal (`#0d1117` page, `#161b22` surfaces); in light mode solid primary elements use the 600 shade for contrast
- Worker lifecycle actions (start, stop, restart, rebuild, remove, archive, save settings, unarchive, delete archived) run through one action helper: while an action for a worker runs, another action for it shows the toast "<Action> not started — Another action for this worker is still running …" instead of running; failures become an error toast ("<Action> failed" + the server message); the card shows a busy spinner (§4.1)
- Panes of a worker are closed only **after** a destructive action (remove, archive) succeeded; after a rebuild the worker's tabs are closed and a fresh terminal tab opens
- Development server only: activating the Nuxt DevTools Component Inspector, selecting a component and closing its panel leave an open modal (and its unsaved fields) open; Close, Escape and a backdrop click still dismiss it

### 1.2 Sidebar Header
- Agentor mark (`AppLogo`, `data-testid="agentor-logo"`, decorative `alt=""`) beside the "Agentor" heading (`<h1>`) with "Orchestrator" subtitle; in a very narrow sidebar (≤ 224px) only the mark is visible (the name stays for assistive tech)
- ThemeToggle component (3 buttons)
- Collapse sidebar button (UButton, double-chevron icon, `title` and `aria-label` "Collapse sidebar", `aria-expanded="true"`)
- Landscape phones (height ≤ 500px): compact header — less padding, no "Orchestrator" subtitle, smaller mark

### 1.3 Sidebar Action Buttons
- Exactly two actions below the brand row:
  - **New Worker** (primary, plus icon, no leading "+" in the text) opens the New Worker modal (§6) — which also holds "Import from bundle" (§28.2)
  - **Environments** (outline, layers icon, `aria-label` / title "Environments"; its text hides when the header is ≤ 240px wide) opens the Environments modal (§7)
- There are no Import, Capabilities, Instructions or Init Scripts buttons

### 1.4 Sidebar Tabs
- **Workers** — the worker list (§4) with a filter, drag/keyboard/menu reorder and a collapsible **Archived** section at the bottom (§21)
  - Filter: a segmented `role="group"` named "Filter workers" (`data-testid="worker-filter"`, only when workers exist) with buttons "All (n)", "Running (n)", "Stopped (n)" (`aria-pressed`; the counts hide when the sidebar is ≤ 240px). "Running" lists running, creating and removing workers; "Stopped" lists stopped and error workers. The filter is persisted.
  - List: `data-testid="worker-list"`, server order (the user's `sortOrder`, never re-sorted on the client); stopped workers stay in place and are dimmed (dashed, muted card)
  - Loading: two skeleton cards (`aria-busy`, "Loading workers") until the first list arrives
  - Empty: "No workers yet", "A worker is an isolated container with Claude Code, Codex and Antigravity ready to go." and a **Create a worker** button; an empty filter shows "No running workers." / "No stopped workers."
  - A polite live region announces reorders ("<name> moved to position N of M.")
- **Mappings** — "Port mappings" section (§12) and, when the domain mapper is enabled (`BASE_DOMAINS`), "Domain mappings" section (§13), stacked
- **Usage** — the "Agent usage" panel (§14)
- **System** (admins only) — "Images" card (§15) and "Tools" card: **Logs** (opens a Logs pane), **System Settings**, **Users**, **API Docs** (`/api/docs` in a new tab, external-link icon, "(opens in a new tab)" for assistive tech)
- Footer: account card (opens Account settings), the PWA install button (§1.7, only when installable) and Sign out
- Touch screens get larger targets for the tabs, filter, card and footer buttons; keyboard focus shows an inset focus ring on tabs and tool links

### 1.5 Sidebar Tab Bar
- Four tabs at most (`[data-tab-id]` = `workers`, `mappings`, `usage`, `system`), each a button with `aria-label` / title = its label and `aria-current="true"` when active; labels show by default and are replaced by icons when the sidebar is ≤ 296px wide
- No count badges on the tabs (counts live in the filter and section headers) and no overflow / "More" dropdown
- Tab ids stored by earlier versions map to their new home (`stopped`/`archived` → `workers`, `ports`/`domains` → `mappings`); an unknown or inaccessible tab falls back to `workers`

### 1.6 Branding & Favicon
- Every page links the favicon set from `<head>`: `favicon.ico` (16–256 px embedded sizes), `favicon-16x16.png` / `favicon-32x32.png` / `favicon-48x48.png`, `apple-touch-icon.png` (180×180) and the web manifest `site.webmanifest`
- The icon files, `android-chrome-192x192.png` / `android-chrome-512x512.png`, `maskable-icon-192x192.png` / `maskable-icon-512x512.png` and the manifest are served from the site root (`orchestrator/public/`); the manifest names the app `Agentor`, uses `#0d1117` as theme/background colour, `id` / `scope` / `start_url: /`, and lists four icons: the two android-chrome icons (`purpose: any`) and the two maskable icons (`purpose: maskable`); every icon is a PNG whose pixel size matches its `sizes`
- Exactly one `theme-color` meta tag, which follows the colour mode: `#f9fafb` in light mode, `#0d1117` in dark mode (§1.7)
- The README shows the full wordmark logo (`docs/assets/agentor-logo-light.png`, dark variant via `<picture>`); it is not part of the app

### 1.7 Progressive Web App
- **Installable**: `site.webmanifest` describes a standalone app (`id` / `scope` / `start_url` `/`, `display: standalone`, `orientation: any`, `#0d1117` background / theme, `launch_handler` `focus-existing`) with `any` and `maskable` icons (no white frame on Android adaptive icons). The manifest link is sent with credentials (`crossorigin="use-credentials"`), so installing works behind the dashboard's basic auth
- **Head metadata**: `<html lang="en">`; one viewport meta `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content` (pinch-zoom allowed — no `maximum-scale` / `user-scalable`); `application-name`, `mobile-web-app-capable` and `apple-mobile-web-app-capable` (`yes`), `apple-mobile-web-app-title` `Agentor`, `apple-mobile-web-app-status-bar-style`, `format-detection` `telephone=no`
- **Theme colour**: exactly one `theme-color` meta that switches with the colour mode (`#f9fafb` light / `#0d1117` dark)
- **Service worker** (`/sw.js`): registered at scope `/` only in production builds on a secure context (HTTPS or localhost); `<html data-pwa-sw>` reports `registered`, `dev` (dev server — our worker is unregistered), `insecure` (plain http on a LAN address — no worker, no install), `unsupported` or `failed`. It caches only `offline.html` (cache `agentor-offline-v2`) and answers only top-level page navigations (network-first); API, WebSocket, editor / desktop proxy, MCP, OAuth discovery, icon and asset requests never go through it
- **Offline / unreachable fallback**: when a page navigation fails (offline) or the proxy answers 502 / 503 / 504 (orchestrator restarting), the worker serves a self-contained page: heading "Agentor is unreachable", "You are offline, or the server is restarting. This page reconnects automatically.", a **Retry** button and the status "Checking again in N s.". It checks `/api/health` every 5s (30s after 3 consecutive reloads within 60s) and at once on the browser's `online` event, and returns to the dashboard on its own with a single reload once the server answers (an `online` event alone never reloads it back into itself). It follows the colour mode (dark background `#0d1117`) and loads nothing from the server
- `/sw.js`, `/offline.html` and `/site.webmanifest` are served with `cache-control: no-cache` and without a session
- A session check that fails because the server is unreachable (network error / 5xx) shows the offline page instead of redirecting to `/login` (when the worker controls the page); a real signed-out state still goes to `/login`. The offline page's **Retry** returns to the dashboard
- **Install button**: once the browser offers installation (`beforeinstallprompt`), an icon-only **Install app** button appears in the sidebar footer between Account settings and Sign out; clicking it opens the browser's install prompt, after which the button disappears. On iPhone / iPad (not installed) the footer instead shows an **Add to Home Screen** button whose popover says "Tap Share, then Add to Home Screen." with **Dismiss** (hides it for good, `localStorage` `agentor-ios-install-hint-dismissed`). Neither shows when the app runs installed
- **Launches**: launching the installed app focuses the open window; a deep link (e.g. an OAuth authorize URL) navigates that window
- **After an orchestrator self-update** the "Reconnecting..." overlay stays up until the new server answers (after an observed outage, or after ~30s) and the page then reloads itself to load the new client build
- **Launch screen**: until the app has mounted, a full-screen `#0d1117` (`#f9fafb` in light mode) background with the app icon is shown instead of a blank page. If one of the app's build assets (`/_nuxt/…`, not counting `<link rel="prefetch">` hints) fails to load before the app has mounted (e.g. a load interrupted by a network change), the page reloads itself — at most 3 times a minute (`sessionStorage` `agentor-boot-reloads`), after which the launch screen stays up
- **Local icons**: lucide icons are served by the orchestrator (`/_nuxt_icon`) and the always-visible chrome icons ship in the client bundle; the login page and dashboard never request `api.iconify.design`
- **iOS home-screen app**: keeps its own cookies (sign in again inside the app); the Desktop / Editor panes hide "Open in tab" there (§18)

### 1.8 Phones, touch & keyboard
- The whole dashboard is sized to the visible viewport (follows the soft keyboard) and padded for the notch / home indicator
- **Modal sheets**: below 640px every modal (New Worker, Worker Settings, Upload, Account settings, Environments, System Settings, Users, Quick switcher) fills the visible viewport; action rows (Create / Import / Cancel, Save / Save & Rebuild / Close, Upload, Update / Create / Cancel, Close …) are sticky at the bottom and always on screen. Desktop modals are unchanged
- **Dialog names**: every modal is named by its heading (`getByRole('dialog', { name: 'New Worker' | 'Account settings' | 'Environments' | 'System Settings' | 'Users' | 'Upload to Workspace' | 'Quick switcher' | '<name> — Settings' })`); confirm dialogs are named by their title (§1.11)
- No double-tap-zoom delay or grey tap flash on controls, no iOS long-press callout on tabs, and iOS does not zoom the page when focusing a form field (fields are 16px on iOS touch devices); pinch-zoom stays available
- Larger touch targets on coarse pointers (sidebar tabs, filter, links, card / footer / app-row / mapping buttons, filter buttons, drag handles)
- Technical inputs (repo URL, branch, paths, env vars, scripts, SSH keys, domains, ports, CPU / memory) do not autocapitalise, autocorrect or spellcheck; port inputs show a numeric keyboard
- Reduced motion: the sidebar slide, update / status pulses, spinners and progress-bar transitions respect `prefers-reduced-motion`
- Errors in forms and panels are announced (`role="alert"`), success messages with `role="status"`
- Minimum text size is 12px everywhere (badges included)

### 1.9 Background polling
- Polls pause while the browser tab is hidden or the device is offline; when the page is shown again (or back online), data older than one interval refreshes immediately
- A pane tab hidden behind another tab of its group stops polling (Apps instances 5s, Desktop / Editor status 5s, tmux windows 3s) and refreshes at once when shown again; pane contents stay mounted, so sockets and iframes survive
- The worker list (10s), the archived list, port mappings (10s), domain mappings (10s), worker metrics (10s) and usage (5 min) each run on one shared poller however many components use them; an unchanged result is not re-rendered, and a failed port / domain mapping poll keeps the last list. Polls never overlap; the app type list is fetched once per page load; the environment list is one shared list fetched once per page and after each change
- Worker-list poll results are held back while a card is being dragged (the list never jumps back mid-drag)
- The Rex account status polls every 2s while the gateway is `starting` or the Tailscale device is not running yet, as long as the Rex section is shown (§33.5)

### 1.10 Quick switcher
- ⌘K on Apple keyboards, Ctrl+K elsewhere, toggles a dialog named "Quick switcher" (search field "Search workers and actions…"); it does not open on top of another open dialog, and off Apple keyboards a focused terminal keeps Ctrl+K (the shell's kill-line)
- **Workers** group: every worker with its status as suffix; choosing one shows its actions — running: Open terminal / Open editor / Open desktop / Open apps; stopped: Start; error: Restart; other states are disabled
- **Actions** group: New worker, Environments, Account settings, and for admins Logs and System settings
- Choosing an item closes the switcher and runs it once the switcher has finished closing, so the new terminal keeps focus and a dialog it opens (e.g. New worker) never stacks on the closing switcher

### 1.11 Confirm dialog
- One app-wide confirmation dialog (`data-testid="confirm-dialog"`, named by its title) replaces the browser's `confirm()` / `prompt()` / `alert()` everywhere; Escape or an overlay click cancels
- It always stacks above the dialog it was asked from (e.g. discarding Worker Settings changes, removing the password in Account settings): its buttons are clickable and Escape closes only the confirm dialog
- The confirm button is named after the action, cancel defaults to "Cancel" (destructive actions in red, warnings in amber):

  | Action | Title | Confirm button |
  |---|---|---|
  | Rebuild worker | "Rebuild <name>?" | Rebuild |
  | Remove worker | "Remove <name>?" | Remove |
  | Archive worker | "Archive <name>?" | Archive |
  | Delete archived worker | "Delete <name> permanently?" | Delete |
  | Discard unsaved worker settings / environment edits | "Discard unsaved changes?" | Discard (cancel: "Keep editing") |
  | Rebuild now with unsaved worker settings | "Save your changes and rebuild?" | Save & Rebuild (cancel: "Keep editing") |
  | Export a worker again within 10 minutes (browser download) | "Export <name> again?" | Export again |
  | Close tmux window | "Close terminal '<name>'?" | Close tab |
  | Clear logs | "Clear all logs?" | Clear logs |
  | Delete environment | "Delete environment “<name>”?" (with workers using it: "… They are moved to the default environment, which applies on their next rebuild.") | Delete |
  | Reset default environment | "Reset the default environment?" | Reset |
  | Remove password / passkey | "Remove your password?" / "Remove passkey "<name>"?" | Remove password / Remove passkey |
  | Reset agent login | "Reset the <Agent> login?" | Reset |
  | Revoke MCP app | "Revoke access for <app>?" | Revoke |
  | Delete SSH key | "Delete SSH key "<name>"?" | Delete |
  | Delete user | "Delete <email>?" | Delete |

- A new request supersedes an unanswered one (treated as cancel); the busy check runs before asking, so a second click while the action runs does not ask again

---

## 2. Sidebar Resize & Collapse

### 2.1 Resize
- Drag handle at right edge of sidebar
- Width range: 200px minimum to 90% of the current viewport width maximum
- Dragging below the 120px collapse threshold snaps the sidebar closed on release (VS Code-style) while preserving the last valid width for re-expand
- Width persisted to localStorage (persistence clamp 200–3000). A narrower viewport (window resize, docked DevTools) clamps only the rendered width to 90% of the viewport; the stored width is kept, so the sidebar grows back to it when the viewport widens again
- No width transition while actively dragging — the sidebar tracks the cursor instantly
- Works with mouse, touch and pen (Pointer Events with pointer capture); larger hit area on touch screens
- The handle is a focusable separator (`role="separator"`, `aria-label="Resize sidebar"`, `aria-valuenow` = width, `aria-valuemin`, `aria-valuemax`, `aria-valuetext` "<n> pixels"); ArrowLeft / ArrowRight shrink / grow the sidebar by 16px and persist the width
- Not shown in the mobile layout (§2.2)

### 2.2 Collapse/Expand
- Collapse button (double-chevron) hides sidebar
- Expand button (`title="Expand sidebar"`, `aria-expanded="false"`, 32px) restores sidebar. It sits at the top-left inside the first pane tab bar; while the sidebar is collapsed that tab bar is padded 40px on the left (`--pane-leading-inset`), so the button never covers the first tab
- Collapse state persisted to localStorage across reloads
- A collapsed sidebar is `inert` (not in the tab order). Collapsing moves focus to the Expand button, expanding to the Collapse button
- **Mobile layout** — viewport narrower than 768px, or a touch screen at most 500px high (landscape phones): the sidebar starts collapsed (transient, not persisted; leaving the mobile layout — e.g. when docked DevTools close — restores the desktop collapse state) and opens as an overlay `min(320px, 100vw − 56px)` wide, sized to the visible viewport (follows the soft keyboard, clears the notch / home indicator), with a shadow and a strip of backdrop
  - Closes on a backdrop tap, on Escape (unless a dialog or menu is open — it closes first and the overlay stays) and whenever a pane opens (Terminal / Desktop / Editor / Apps / Logs, also after create, import and rebuild)
  - While it is open the pane area is `inert`; when it closes because a pane opened, focus moves to the Expand button only if it was inside the overlay
  - A modal opened from the overlay is painted on top of the overlay

### 2.3 Worker filter & archived section state
- The Workers tab's filter (All / Running / Stopped) and the Archived section's collapse state (collapsed by default) are persisted and survive reloads
- The legacy per-panel collapse states (`sidebar.panels`) no longer exist; stored values are ignored

---

## 3. Theme System

### 3.1 Toggle
- Three-way toggle: Default (system), White (light), Dark (dark)
- Icons (lucide): monitor (default), sun (light), moon (dark)
- Active button highlighted with shadow
- Buttons are named "Default theme", "White theme", "Dark theme" (tooltips Default / White / Dark); only the active one has `aria-pressed="true"`; larger touch targets on touch screens
- Default preference: dark
- The browser / installed-app title bar colour (`theme-color`) follows the mode (§1.7)

### 3.2 Persistence
- Theme preference persisted across reloads via @nuxtjs/color-mode
- Terminal themes switch reactively (DARK_THEME / LIGHT_THEME)
- Nuxt UI colour tokens drive the pane tab bar, terminal area and scrollbar CSS variables, so the dark dashboard and the terminal share one palette

---

## 4. Worker Cards (Sidebar)

### 4.1 Card Content
- Root is an `<article class="worker-card rounded-lg">` named after the worker (`aria-labelledby` the name button), with `data-reorder-id="<id>"` and `data-status="<status>"`
- Name: `<h3>` holding a `<button class="worker-card-name">` with the display name (`displayName`, falling back to `shortName(id)`), truncated with an ellipsis and the full name as `title`; clicking it opens the Worker Settings modal (§5). The name keeps at least 8rem; the badges wrap below it instead of truncating it to nothing. The display name is free-form and NOT the worker's internal identity — the internal `id` is an immutable UUID v4.
- Badges (always visible on the right): status badge — running (green), stopped (neutral), creating / removing (amber, with a spinning loader icon); an **error** badge (red, alert icon, focusable) whose tooltip explains the cause: "Docker reports the container in an error state. Restart or rebuild the worker; System → Logs has the details." or, when no container exists, "The container could not be created. Rebuild the worker to try again; System → Logs has the details."
- `rebuild pending` amber badge (focusable, tooltip "Settings changed — rebuild to apply") while rebuild-tier edits are unapplied
- While a lifecycle action for the worker is in flight (§1.1), a spinner (`role="img"`, `aria-label="Working"`) appears next to the badges
- States: the card of the focused pane's worker is highlighted (primary-tinted border/background); stopped workers are dimmed (muted surface, dashed border, muted name); error workers get a red border
- The image id is no longer shown on the card (it is in Worker Settings → Info)

### 4.1b Per-worker live metrics
- All per-worker metrics are derived **entirely through the Docker API** (no host `/proc`/`statfs`), so they behave identically across OSes and runtimes (Docker Desktop, Linux, etc.).
- When the worker is running, a compact metrics row (`data-testid="worker-metrics"`) shows live **CPU %** (of total host, from `docker stats`), **RAM** used bytes (limit in the tooltip — no percentage), **Disk** used bytes (the container's writable filesystem layer + its `/workspace` + agent data), and network throughput (↓ down / ↑ up). CPU/RAM colorize green/amber/red by threshold (<50 / 50-79 / ≥80). The row wraps instead of scrolling when narrow.
- Sampled once in the sidebar via `useWorkerMetrics()` (one 10s poll → `GET /api/worker-metrics`) and passed to each card as a `metric` prop (no per-card polling). cpu/mem/net come from `container.stats` on a 3s server cadence. Disk is sampled server-side on a slower (60s) cadence — the container's writable-layer size (Docker `SizeRw`, which excludes the base image) plus a `du` of its `/workspace` + agent-data volumes (so it works in both volume and directory storage modes; the DinD image store is excluded). 0 until first sampled; `POST /api/worker-metrics/refresh` forces an immediate sample.
- Hidden when the worker is not running or has not been sampled yet.

### 4.2 Visible actions
- Running: icon buttons **Terminal**, **Editor**, **Desktop**, **Apps** (tooltips = accessible names) — each click opens a new pane tab of that type
- Stopped: a **Start** text button (loading while busy)
- Error: **Restart** (the worker still has a container) or **Rebuild** (no container could be created)
- Always, on the right: **Settings** (icon `i-lucide-settings-2`, tooltip "Settings") opens Worker Settings; **More actions** (ellipsis, `aria-label` / title "More actions") opens the card menu (§4.3)
- On touch screens the buttons get ≈36px targets; the row wraps, it never scrolls (no wheel hijacking)

### 4.3 More actions menu
- A `role="menu"` dropdown with groups:
  - **Lifecycle**: Start (stopped) — or Restart (running / error) and Stop (running); Rebuild (always)
  - **Files**: Upload to workspace / Download workspace (running only); Export worker (running or stopped; reads "Exporting…" with a spinner and is disabled while an export runs; on the browser-download path — no save dialog — exporting the same worker again within 10 minutes asks "Export <name> again?" first)
  - **Order**: Move up / Move down with Alt+↑ / Alt+↓ shortcut hints, disabled at the ends of the visible list
  - **Danger**: Archive (amber), Remove (red)
- Start / Restart / Stop run immediately; Rebuild, Archive and Remove ask first (§1.11)
- The Worker Settings and Upload modals are created on first open per card and stay mounted afterwards

### 4.4 Reordering
- **Drag**: a grip handle (`[data-reorder-handle]`, `aria-hidden`, title "Drag to reorder (or Alt+↑ / Alt+↓)") appears only in the "All" filter with more than one worker; touch and pen drag from the handle at once, a mouse can also grab the card body after a 5px move (not on buttons / links / inputs). The card follows the pointer, siblings slide aside, the list auto-scrolls near its edges, Escape cancels
- **Keyboard**: Alt+↑ / Alt+↓ anywhere inside a card moves it one place (within the visible, possibly filtered list); focus stays on the moved card
- **Menu**: More actions → Move up / Move down
- Every reorder is optimistic and persisted with `PUT /api/containers/order` with **only the ids of the visible list**; positions are global (`sortOrder`, §24.2), so the optimistic update swaps the listed workers among the places they already hold, exactly like the server — a filtered list or an admin's merged list of several users' workers keeps its order after a reload. A 400 caused by a worker removed elsewhere refetches the list, drops it and retries once; failures of queued moves merge into one toast "Could not save the worker order" and the server order is restored; screen readers hear "<name> moved to position N of M." for keyboard moves and drags alike (a drag names the moved worker, read before the list re-renders)
- A press or drag whose mouse release is lost is cancelled (a pointer move with no button held, `pointercancel`, `contextmenu`, window `blur`), so no phantom drag freezes the list
- Alt+↑ / Alt+↓ is handled in the capture phase and stopped there: on the focused More actions button it moves the card without also opening the menu
- The order is shared with the API (`sortOrder`), the quick switcher, the empty-pane list and the Rex sessions (§33)

### 4.5 State Transitions
- Running → stopped: Stop (menu)
- Stopped → running: Start (card button or menu); the restart route also starts a stopped container
- Running / error → restarted: Restart (menu, or the error card's button)
- Any → rebuilt: Rebuild (confirm) — destroys and recreates the container with the latest image (preserves workspace, agents and DinD volumes + port/domain mappings), then opens a fresh terminal tab
- Running/stopped → archived: Archive (confirm); the card moves to the Archived section
- Any → removed: Remove (confirm)
- View buttons are hidden unless running

---

## 5. Worker Settings Modal

The editable worker settings, opened from the card name or the Settings button. Environment-specific settings (CPU/memory, network, Docker, platform access, env vars, exposed APIs, environment scripts) live in the Environments modal.

### 5.1 Header & tabs
- Dialog named "<displayName> — Settings" (truncated, full name as title); header badges: `Rebuild pending` (amber, hammer icon) when rebuild-tier edits are unapplied, plus the status badge
- Pending-rebuild banner (`data-testid="pending-rebuild-banner"`, only when `pendingRebuild`): "Settings changes are saved but not yet applied. Rebuild the worker to apply them." + **Rebuild now**
- Tabs (`role="tab"`): **General**, **Scripts**, **Repos & mounts**, **SSH keys**, **Info**; a tab with unsaved edits shows a dot ("(unsaved changes)" for assistive tech). Fields on inactive tabs stay mounted (hidden). The content height is stable across tabs
- Below 640px the modal is a full-screen sheet with a sticky footer

### 5.2 Tabs content (shared worker config form, §6.2)
- **General**: Display name (`no rebuild needed`) and Environment (`requires rebuild`, select + **Manage** button that closes the modal and opens the Environments modal on that environment; a one-line environment summary; a warning when the assigned environment no longer exists: "The assigned environment no longer exists — until you pick another one or rebuild, the worker has platform access none; a rebuild builds it with the default environment.")
- **Scripts**: Setup script and Init script (both `applies on next start`); the assigned environment's own setup script ("Runs first: setup script of environment “<name>”", collapsible) and init script (info box explaining window placement) are shown read-only for context
- **Repos & mounts**: Repositories and Volume mounts (both `requires rebuild`)
- **SSH keys** (`no rebuild needed`): the SSH key picker (§32.2); an admin viewing another user's worker sees "SSH keys come from the worker owner's account, so only the owner can attach them." plus the number of attached keys instead of the picker
- **Info** (`data-testid="worker-info"`, read-only, reloaded on every open; superseded responses dropped; load failures shown as "Could not load …"):
  - Worker: Worker ID (the worker UUID, monospace), Container ID (first 12 chars), Image, Image ID (first 12 chars), Imported image (only for workers restored from a bundle with a filesystem), Environment, Created
  - Port Mappings: `:<external>` → `:<internal>` with an `internal` (blue) / `external` (amber) badge and the app type badge (e.g. `ssh`); "No port mappings."
  - Domain Mappings: full host (`*.` prefix for wildcard mappings, a bare base domain without a leading dot, plus the path) → `:<port>`, protocol badge, `wildcard` and `auth` badges; "No domain mappings."
  - App Instances: app type, port, status badge; "Start the worker to see its apps." when not running, "No apps running." when empty
- The form re-initialises from the worker each time the modal opens (starting on General); an unchanged form never looks dirty (the default environment is filled in once the list arrives)
- **Changes made elsewhere while the dialog is open** (an agent editing its own scripts, another session): fields the user has not touched follow the polled worker; a field the user edited keeps their value and shows "Changed elsewhere while you were editing: …"; a change made only on the server never makes the form dirty, and Save sends only the user's own edits
- The **Manage** links (environment, SSH keys) keep the unsaved draft and the open tab for the way back ("Your unsaved changes from before were kept.")

### 5.3 Settings tiers
- **Live** (`no rebuild needed`) — `displayName`, `sshKeyIds`, `gitSigningKeyId`: saved and applied to the running worker at once (SSH keys are re-synced inside it, §32.3); no recreation
- **Next start** (`applies on next start`) — `setupScript`, `initScript`: fetched by the worker at every container start, so a restart or rebuild applies them; they do **not** set `pendingRebuild`
- **Rebuild** (`requires rebuild`) — `environmentId`, `repos`, `mounts`: baked into the container; saving stores the desired config and flags the worker `pendingRebuild: true` while it differs from what the container was built with (setting a value back clears the flag); until the rebuild the worker keeps running its built environment entirely (platform access, exposed APIs, scripts)

### 5.4 Save actions
- **Save** — `PATCH /api/containers/:id` with **only the changed fields** (SSH key ids no longer in the owner's library are dropped first); disabled until something changed and while the display name is empty or over 100 characters. The dialog waits for the server: a rejected save keeps it open with every edit and shows the reason inline (`role="alert"`, `data-testid="worker-settings-error"`); Close and Escape are ignored while saving
- **Save & Rebuild** (amber) — shown only when an environment, repo or mount change is pending; persists the edits, then (only after the save succeeded) rebuilds without an extra confirmation and opens a fresh terminal tab; a failed rebuild shows a "Rebuild failed" toast
- Footer hints (`aria-live`): "Changes require a rebuild to take effect." (rebuild tier), "Script changes apply on the next start (restart or rebuild)." (scripts), "The display name must be 1–100 characters."
- Detaching the signing key also sends `gitSigningKeyId: null`
- **Rebuild now** (banner) rebuilds to apply already-saved pending edits; with unsaved edits it first asks "Save your changes and rebuild?" (**Save & Rebuild** / **Keep editing**)
- **Close** — closes; with unsaved changes Close, Escape or an overlay click ask "Discard unsaved changes?" (**Discard** resets the form and closes, **Keep editing** stays); all confirms inside the modal share one guard, so a confirm taking focus never triggers a second question

---

## 6. New Worker Modal

### 6.1 Structure
- Dialog named "New Worker", subtitle "Configure a new worker, or restore one from an export bundle."; full-screen sheet with a sticky footer on phones
- Two tabs (`role="tab"`): **Create** and **Import from bundle** (§28.2); switching tabs and dismissing the modal are disabled while a create or import runs
- Footer: **Create** (Create tab, disabled while the display name is over 100 characters) or **Import** (Import tab, `data-testid="import-submit"`, disabled until a bundle is chosen), plus **Cancel** (reads **Cancel upload** while an import uploads)
- On open: repo lists are invalidated (refetched on first use), the environment list refreshes and a display-name suggestion is fetched from `GET /api/containers/generate-name` (a failure is logged, the server then generates the name)
- The modal performs the request itself: on success it closes, the worker list refreshes and the new worker's terminal tab opens; on failure it stays open with an inline error (`data-testid="create-error"`, `role="alert"`) and keeps the form
- Cancel resets the form; closing via a "Manage" link keeps the unsent draft (the next modal opens after this one's exit transition); the modal reopens on the Create tab

### 6.2 Worker config form (Create tab; shared with Worker Settings)
- **Display name** — free-form text input labelled "Display name" (no keystroke sanitization), placeholder = the suggestion; over 100 characters → "Use at most 100 characters."
- **Environment** — select of the default environment plus the worker owner's own environments (the current assignment always stays selectable); the built-in one is labelled "<name> (default)" unless its name already contains "default"; **Manage** opens the Environments modal; a one-line summary of the selected environment; "Resources, network policy, Docker, env vars and platform access come from the environment."
- **Repositories** — a `role="group"` named "Repositories" of RepoInput rows (§6.3) + **Add repository**; "Cloned into /workspace/<name> at every start when missing; changes to the list apply on rebuild."
- **Setup script** — monospace textarea named "Setup script" (autoresizing, autocorrect / autocapitalize / spellcheck off) with the explanation: runs as `agent` at every container start after the environment's setup script, must be idempotent and non-interactive, only `/workspace` and agent data survive a rebuild
- **Init script** — monospace textarea named "Init script" with the explanation: started in tmux once setup finished at every start; window 0 (`main`), or window 1 (`init`) when the environment has its own init script; when it exits a plain shell takes over; placeholder lists `claude --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`, `agy --dangerously-skip-permissions`
- **SSH keys** — the SSH key picker (§32.2) with "Attached keys are written to /run/agentor/ssh/ inside the worker …"
- **Volume mounts** — a `role="group"` named "Volume mounts" of MountInput rows (inputs "Host path" / "Container path", a **Read-only** checkbox whose label toggles its own row, remove "Remove mount") + **Add mount**; rows wrap on narrow screens; saving mounts as a non-admin is refused (403) unless the server sets `ALLOW_USER_HOST_MOUNTS=true`
- There is no init-script preset dropdown any more (presets were removed, §10)
- Empty optional fields are not sent; the client sends only `{ displayName, environmentId?, repos?, mounts?, setupScript?, initScript?, sshKeyIds?, gitSigningKeyId? }` — never an `id`

### 6.3 Repository Input Features
- Git provider dropdown (`aria-label="Git provider"`): GitHub, GitLab (gitlab.com), and one `GitLab (<name>)` entry per self-managed GitLab server in `GITLAB_INSTANCES`
- Provider-agnostic: when the user has a token for the selected provider (its `tokenEnvVar`, e.g. `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITLAB_<NAME>_TOKEN`), the URL field becomes a searchable dropdown (`aria-label="Repository"`) of the provider's repositories — `owner/repo` on GitHub, nested `group/subgroup/project` paths on GitLab — with lock/book icons for private/public, a loading row, keyboard navigation (ArrowUp/Down/Enter/Escape; Escape closes only the dropdown, not the modal)
- Create new repo from dropdown (public or private): a bare name goes to the user's own namespace, a path to the namespace before its last segment (`group/sub/name` → GitLab group `group/sub`); a failed create shows the provider's error in the dropdown
- Branch selector (`aria-label="Branch"`), loaded after picking or creating a repo (or when a settings row opens with a repo already set), shows `<default branch> (default)` as placeholder and accepts any typed branch
- Without token: plain text URL input (`aria-label="Repository URL"`, provider-specific placeholder) + plain branch input; a repo path or a full clone URL both work
- Self-contained per row: both the New Worker and the Worker Settings modals get the full picker; repo lists are shared per provider (refetched after 60s, when the New Worker modal opens, or after saving env vars), branch state stays with its row (rows have stable keys, so removing an earlier row never mixes up state)
- The searchable dropdown lights up **immediately** after a token is saved in the Account modal — `useGitProviders()` is a refreshable singleton refreshed on a successful env-vars save
- When a token is set but the provider request fails (bad token, missing scopes, rate limit, unreachable instance), the dropdown surfaces the error inline (red row with an alert icon), instead of showing a silently-empty list
- On phones a row wraps: provider, branch and remove stay on the first line and the repository field takes a full-width line of its own; repo and branch inputs have autocapitalize / autocorrect / spellcheck off; remove button "Remove repository"

### 6.4 Display name & worker identity handling
- The client sends the value the user typed or, when the field is left blank, the suggestion it showed. It NEVER sends an `id`.
- The orchestrator mints the worker's internal identity itself: an immutable **UUID v4** (`crypto.randomUUID`) stored as `id`. It is stable across rebuild/unarchive.
- `containerName = agentor-worker-<id>`. There is NO `userId` segment.
- No custom `Hostname` is set on the container, so the in-container `hostname` command (and the shell prompt) returns the Docker short container id — NOT the worker UUID and NOT a friendly label.
- `displayName` is always populated in the API response (a friendly adjective-animal slug when omitted), free-form, capped at 100 chars, NOT required to be unique, renameable post-creation (§5).
- New workers are appended to the end of the worker list (`sortOrder` = global max + 1).

### 6.5 Internal identity vs editable label (end to end)
- **Internal identity (`id`)** — server-minted UUID v4, immutable and stable across rebuild/unarchive. It is the WorkerStore key, the `agentor.id` label, the directory-mode storage leaf, the `WORKER_ID` env var inside the worker and the basis for `containerName`. Worker volumes (`<containerName>-workspace`, `-agents`, `-docker`) and the directory-mode dirs (`workspaces/<id>/`, `agents/<id>/`) are keyed by this UUID. The Docker container id (`containerId`) changes on every rebuild. Clients never choose `id` — it is only displayed read-only as "Worker ID" in Worker Settings → Info.
- **Editable label (`displayName`)** — the only user-facing, mutable name. A rename touches ONLY `displayName`: the `id`, `containerName`, volumes and mappings are unchanged, the container is not recreated, open pane tabs are relabelled in place and the worker's Rex session is renamed (§33).

---

## 7. Environments Modal

### 7.1 List View
- Dialog named "Environments", subtitle "Reusable worker configurations: resources, network, Docker, platform access, env vars and scripts.", **New** and **Close** buttons; full-screen sheet on phones
- List (`aria-label="Environments"`) refreshed on every open; rows (`data-testid="environment-row"`): name, `Built-in` badge for the default environment, an owner badge for other users' environments (admins; names from `/api/users`), and a one-line summary (resources, network, Docker, platform access, …)
- Sort order: the default environment first, then your own, then other users' (admins), each by name
- Row buttons: **Edit** (pencil) when you may edit it, else **View** (eye); **Delete** for deletable environments (custom ones you own, or any custom one for admins — never the default)
- Delete asks "Delete environment “<name>”?" with how many workers use it ("N workers use it. They are moved to the default environment: its platform access and exposed APIs apply at once, the rest on their next rebuild." / "No worker uses it. This cannot be undone.") → **Delete** (sent with `?force=true` when workers use it, §24.7); a failure shows the toast "Delete failed"
- Opening the modal from a worker's **Manage** button opens that worker's environment straight in the editor

### 7.2 Editor View (EnvironmentEditor)
- Header breadcrumb: an **All environments** back link + the editor title ("New environment", "Edit <name>", or "<name>" when read-only)
- **Default environment**: admins can edit (and rename) it — note "The default environment is used by every user's workers that have no environment of their own. Platform access and exposed APIs apply at once, scripts on the workers' next start, everything else on their next rebuild." — and get **Reset to defaults**; non-admins get View only with "… Only admins can change it."
- Other users' environments (admins) show "Owned by <name>"
- **Name** — required (Update / Create disabled while empty)
- **Resource Limits** — CPU ("Cores; 0 = unrestricted", decimal keypad) and Memory ("e.g. 4g or 512m; empty = unrestricted"); side by side from 640px, stacked on phones
- **Docker** — "Enable Docker-in-Docker" checkbox: "Runs a Docker daemon inside the worker (the container runs privileged)."; for non-admins a new environment starts with it off and the hint adds "Needs an admin to allow Docker for users (ALLOW_USER_DOCKER)." (the server refuses it otherwise, §24.7)
- **Network Access** — "Enforced by a firewall inside the worker; agents can reach their model APIs in every mode except Block all." — radio cards (focus ring from the keyboard, selected card has `border-primary`):
  - Full ("No restrictions."), Package managers ("Package registries, git hosts and agent APIs."), Custom ("Your allow-list, git hosts and agent APIs."), Block ("Git hosts and agent APIs only."), Block all ("No outbound network at all.")
  - Custom: "Allowed domains" textarea (one per line, `*` wildcards) + "Also include package manager domains"
  - Collapsible package manager domain list (with count) and agent API domain list (`aria-expanded`) in restricted modes
- **Git Providers** — "Select All" toggle + one checkbox per git provider (display name + host, indented under Select All), all checked by default (= `enabledGitProviderIds: null`, which also covers providers configured later). Unchecking a provider keeps its credentials out of the environment's workers (§27.3); unchecking Select All deselects every provider (`[]`); checking every provider again stores `null`. On save, ids of providers no longer configured are dropped
- **Platform Access** — "How much of Agentor the agents in a worker may control on your behalf (through the agentor CLI and the worker API)." — three radio cards (§31.1):
  - **None** — "Only the worker APIs enabled under Expose APIs (port mappings, domain mappings, usage). The worker cannot change its own settings."
  - **Self** — "The worker may change its own scripts, display name and repositories, and rebuild or restart itself — nothing beyond that."
  - **Owner** (badge "Full control") — "Full control as you: manage your workers, environments and mappings through the platform API, the worker MCP server and the agentor CLI. Turn off for untrusted code."
- **Expose APIs** — "Worker APIs available at every platform access level. They gate only these worker APIs — with platform access Owner the worker reaches the same data through the full API anyway." — Port Mappings, Domain Mappings, Usage Monitoring checkboxes with descriptions
- **Environment Variables** — "Added to every worker using this environment, after your account's env vars (so they win on conflicts)." — "Custom" KEY=VALUE textarea + a collapsed `<details>` "Provided to the worker by the orchestrator (N, read-only)" listing (lock icon, name + description, from `GET /api/worker-env-vars`) exactly the env vars a worker receives from the orchestrator (§24.15)
- **Setup Script** — monospace textarea: "Runs as the agent user at every container start, under the network policy and before each worker's own setup script. Must be idempotent and non-interactive."
- **Init Script** — monospace textarea: "Started in tmux window 0 (main) at every container start of every worker using this environment. A worker's own init script then runs in window 1 (init). Leave empty to let each worker decide."
- **Your Agent Logins** — badges "<agent> — logged in / not logged in" for the signed-in user (logins are per user, shared by all of their workers)
- Save errors are shown inline (`data-testid="environment-error"`, `role="alert"`) with the server's message and the editor stays open
- Sticky footer: **Create** / **Update** (hidden when read-only), **Cancel** / **Close** (read-only), and for admins on the default environment **Reset to defaults** → confirm → toast "Default environment reset"
- Section legends: Resource Limits, Docker, Network Access, Git Providers, Platform Access, Expose APIs, Environment Variables; headings Setup Script, Init Script, Your Agent Logins
- Editing never mutates the shared list until saved (exposeApis are copied)
- With unsaved edits, Escape, an outside click, **Cancel** and **All environments** ask "Discard unsaved changes?" (**Discard** / **Keep editing**); reset and delete confirms share the same guard

### 7.3 Validations
- Name cannot be empty (client + server); the server validates every field (§24.7), incl. env var lines with reserved names
- The built-in default environment is never deletable; only admins can edit or reset it

---

## 8. Capabilities — removed

Capabilities (user-managed skill documents, their modal, store, API routes, MCP tools, environment selection and the `CAPABILITIES` worker env var) no longer exist. Agents get one hardcoded platform guide installed as the skill `agentor` (§30.6); users bring their own skills themselves.

---

## 9. Instructions — removed

Instructions (user-managed AGENTS.md documents, their modal, store, API routes, MCP tools, environment selection and the `INSTRUCTIONS` worker env var) no longer exist. User-owned `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` files are never written by Agentor; files generated by older versions are moved aside once (§30.6).

---

## 10. Init Script presets — removed

The init-script preset library (built-in `claude` / `codex` / `antigravity` presets, custom presets, the Init Scripts modal, store, API routes, MCP tools and preset dropdowns) no longer exists. Init scripts themselves remain: on workers (§6.2) and on environments (§7.2); the agent commands are suggested in the textarea placeholder.

---

## 11. System Settings Modal

### 11.1 Content
- Dialog named "System Settings"; "Read-only view of all system configuration. Values are set via environment variables in …"; **Expand all** / **Collapse all** buttons; a "Filter settings" search input
- `/api/settings` is fetched each time the modal opens — never at dashboard load (non-admins would get a 403) and not when it closes; the filter resets on open
- Loading state: "Loading settings..."; a failed load shows the error (`role="alert"`) with **Retry**
- Collapsible sections (`data-settings-section="<id>"`, header `aria-expanded`, all expanded by default, icon per section): Docker & Infrastructure, Worker Defaults, Git Providers (`GITLAB_INSTANCES` + clone domains per provider; tokens are per-user), Domain Mapping (Traefik), Network, Logging, Authentication, **Rex Gateway**, App Types. There is no Init Scripts section any more.
- Worker Defaults section: `DEFAULT_CPU_LIMIT` / `DEFAULT_MEMORY_LIMIT` (fallbacks for environments that set none — CPU 0 / memory empty; a malformed memory value is logged once and ignored), `ALLOW_USER_DOCKER` ("Users may enable Docker-in-Docker") and `ALLOW_USER_HOST_MOUNTS` ("Users may set host bind mounts"), both default disabled
- Domain Mapping section: "Reserved for the dashboard (no mappings)" lists the dashboard host and the public-URL host (§13.7)
- Logging section exposes `LOG_LEVEL`, `LOG_MAX_SIZE`, `LOG_MAX_FILES`
- Authentication section: `BETTER_AUTH_SECRET` (status badge — value never returned), `BETTER_AUTH_URL` (public URL / OAuth issuer; `(auto)` when derived), `MCP_ENABLED` (the MCP URL, or `disabled — <reason>`), `BETTER_AUTH_TRUSTED_ORIGINS`, `BETTER_AUTH_RP_ID` (auto-derived values or "passkeys disabled")
- Rex Gateway section: `REX_GATEWAY` (mode), `REX_GATEWAY_PORT`, `REX_GATEWAY_HOST` (host shown to users), `REX_GATEWAY_EGRESS`, `REX_GATEWAY_SSH`, `REX_GATEWAY_TAILSCALE`, `REX_TAILSCALE_CONTROL_URL`, gateway status, users with Rex access
- Sections and item types render generically (new server sections appear without client changes); per item: label + env var key (monospace) + value
  - Status type: coloured badge (configured / running = success, starting = warning, error = error)
  - Boolean type: badge (enabled/disabled)
  - List type: wrapped tags (objects shown compactly)
  - String/Number type: monospace text (or em-dash for null)

### 11.2 Interactions
- Section headers expand/collapse; while a filter is typed every matching section is shown open; "No settings match "<filter>"." when nothing matches (a section label match keeps all its items)
- **Close** in a footer outside the scroll area (sticky on phones)
- On phones each setting stacks its label above its value

---

## 12. Port Mappings (Mappings tab)

> Port mappings and domain mappings both run on the same **Traefik** container (`agentor-traefik`). Each port mapping becomes a dedicated TCP entrypoint on Traefik (`pm-<port>`) with a `HostSNI(*)` catch-all router that forwards to `containerName:internalPort`. Adding or removing a port mapping triggers a Traefik container recreate because entrypoints are part of Traefik's static config.

### 12.1 Section & Empty State
- Section heading "Port mappings" (plug icon) with a count badge when mappings exist and an **Add** button (`aria-label="Add port mapping"`)
- Empty: "No port mappings. Expose a worker port on the host with Add."

### 12.2 Create Form (opened with Add)
- A form named "New port mapping":
  - "Mapping type" select (USelect combobox): **internal** ("Host only (127.0.0.1)", stored as `localhost`) / **external** ("Reachable from the network")
  - "Worker" select (running workers only; placeholder "Worker", or "No running worker")
  - "External port" (placeholder "Ext port") → "Internal port" (placeholder "Int port"); numeric keyboard on phones
- **Cancel** and **Add mapping**; form errors are announced (`role="alert"`)

### 12.3 Mapping List
- Mappings are **grouped by their owning worker**: each group is a collapsible header button (chevron + worker label + count badge, `aria-expanded`) followed by its rows. The label is the worker's display name (live or archived), fallback `shortName(workerId)`; groups default to expanded, collapse state is component-local, groups are sorted by label.
- Row: type badge (blue "internal" / amber "external") + `:<external>` → `:<internal>` (monospace) + remove (X) button named "Remove mapping" (larger on touch screens)
- Delete removes the mapping immediately

---

## 13. Domain Mappings (Mappings tab)

### 13.1 Conditional Visibility
- Only shown when the domain mapper is enabled (`BASE_DOMAINS` configured)

### 13.2 Section & Empty State
- Section heading "Domain mappings" (globe icon) with a count badge, a **CA cert** button (when a self-signed base domain exists, §13.6) and an **Add** button (`aria-label="Add domain mapping"`)
- Empty: "No domain mappings. Route a (sub)domain to a worker port with Add."

### 13.3 Create Form (opened with Add)
- A form named "New domain mapping":
  - "Protocol" group of toggle buttons http / https / tcp (`aria-pressed`); https/tcp disabled when no selected base domain has TLS; TCP is exclusive (deselects http/https), http and https combine
  - "Worker" select (running workers only)
  - "Subdomain (optional)" input — empty maps the bare base domain
  - "Base domains" group (multi-select toggles, `aria-pressed`) when several base domains exist
  - Several protocols and/or base domains create the cartesian product via the batch API
  - "Path (optional)" input (hidden for TCP — e.g. /api; prefix stripped before forwarding)
  - "Internal port" input (numeric keyboard)
  - Wildcard checkbox (`data-testid="wildcard-checkbox"`): enabled only when all selected base domains use challenge type `none`, `dns` or `selfsigned` (disabled with a tooltip for HTTP-01); shows a live preview `matches *.<sub>.<baseDomain>`; auto-unchecks when an incompatible base domain is selected
  - Basic auth checkbox (`data-testid="basic-auth-checkbox"`, hidden for TCP — replaced by an explanatory hint `data-testid="tcp-no-auth-hint"`); when enabled, "Username" / "Password" inputs (no browser autofill of the dashboard login)
- **Cancel** and **Add mapping**; the error message (`data-testid="domain-mapping-error"`) is announced (`role="alert"`)
- Subdomain / path / username have autocapitalize / autocorrect / spellcheck off

### 13.4 Mapping List
- Grouped by owning worker exactly like §12.3
- Row: protocol badge (blue=http, green=https, purple=tcp) + challenge type badge + optional `wildcard` badge + full domain with path + lock icon (`role="img"`, "Basic auth enabled") + arrow + `:<port>` + "Remove mapping"
- Wildcard mappings display the host with a `*.` prefix
- Challenge type badges: none (gray), http (emerald), dns (cyan), selfsigned/self (amber)

### 13.5 Protocol Interactions
- Switching to TCP hides Basic auth and path input; switching back restores them
- Checking Basic auth reveals username/password fields

### 13.6 Self-Signed CA Certificate
- "CA cert" download button in the section header when any base domain uses `selfsigned`
- Downloads PEM file (`agentor-ca.crt`) via `GET /api/domain-mapper/ca-cert` in place — no popup window or new tab (also works in the installed app)
- Self-signed domains use wildcard certificates signed by this CA; per-wildcard-host certs (`sub.domain.com` with SAN `*.sub.domain.com`) are generated on demand and reused

### 13.7 Wildcard routing
- A mapping with `wildcard: true` matches both the exact host (`sub.domain.com`) and any single-label prefix (`anything.sub.domain.com`); deeper nesting is not matched
- HTTP: `Host(\`h\`) || HostRegexp(\`^[^.]+\.h$\`)`; HTTPS: the same plus the wildcard cert config; TCP: `HostSNI(\`h\`) || HostSNIRegexp(\`^[^.]+\.h$\`)` (needs TLS: `:dns:provider` or `:selfsigned`)
- Wildcard is a modifier on the routing key `(subdomain, baseDomain, path, protocol)`; two mappings cannot share a key regardless of the flag
- Exact-host mappings win over wildcards (wildcard routers get low priority)
- Allowed for challenge types `none`, `dns` (one cert `{ main: host, sans: ['*.host'] }`) and `selfsigned`; rejected with 400 for `http` (HTTP-01 cannot issue wildcards and per-subdomain certs would leak subdomains to CT logs)
- Works on the bare base domain too (`*.domain.com`)
- **Reserved hosts**: a mapping (any protocol, with or without path; dashboard, batch, worker-self and import alike) whose host is the dashboard host (`DASHBOARD_SUBDOMAIN.DASHBOARD_BASE_DOMAIN`) or the public-URL host — exactly or through a wildcard, incl. a bare-domain wildcard on the dashboard's base domain — is refused with 409; the dashboard router has priority 1,000,000, and an already-stored conflicting mapping is skipped (and logged) when the Traefik config is written

---

## 14. Usage Panel (Usage tab)

> Per-user. The panel shows only the signed-in user's usage. `/api/usage` and `/api/usage/refresh` require a session (401 otherwise) and are scoped to the caller. Workers fetch the same data via `/api/worker-self/usage` (§31.3).

### 14.1 Content
- Section heading "Agent usage" with a **Refresh usage** icon button (tooltip, spinning + disabled while refreshing); there is no separate Actions card
- Loading state (spinner, "Loading..." for assistive tech); if the first load fails, a red `role="alert"` row "Couldn't load usage" (error text as its tooltip) with **Retry**; a failed poll after a successful one keeps the last data
- Empty state (`data-testid="usage-empty"`, before anything was polled for the user): "No usage data yet", "Log in to an agent inside one of your workers (or add its API key in Account settings), then refresh." and **Refresh now**
- Per-agent card: name (Claude, Codex, Antigravity) + "Fetched Xm ago" + plan type badge + auth badge (OAuth=green, API key=blue, not configured=gray)
- Usage windows: progress bars (`role="progressbar"` with `aria-valuenow` / `aria-valuemin` / `aria-valuemax`, named "<Agent> <Window> usage"; the fill animation honours reduced motion)
  - Label (Session, Weekly, Sonnet, etc.; Antigravity: one per model group — full label on hover when truncated)
  - Color-coded: green (<50%), amber (50-79%), red (>=80%)
  - Percentage value (monospace) and relative reset time with an ISO tooltip
- Error display: red text; fallbacks "No usage data for API key auth", "Not configured"

### 14.2 Interactions
- Refresh triggers `POST /api/usage/refresh`
- "Fetched Xm ago" updates every 30 seconds (paused while the page is hidden)

> There is no whole-host/system metrics card — only per-worker metrics (§4.1b), computed through the Docker API.

---

## 15. Images / Update Notification (System tab)

### 15.1 Content
- Per-image row: image name (orchestrator, worker, traefik)
- Production mode indicators: digest values, update available (amber pulsing dot — no pulse with reduced motion — + old→new digest), error badge (detail on hover; apply errors announced with `role="alert"`), up to date (green check, `role="img"` "Up to date"), not found
- Per-image **Update** button named "Update <image>" (production mode, when an update is available)
- **Update all** (production mode, when any updates are available)
- **Check for updates** (the separate "Re-check" button is gone)
- **Prune dangling images** with the result ("N removed") as `role="status"`
- With `TRAEFIK_MODE=external` there is no Traefik row: the orchestrator neither runs nor updates Traefik
- Private registries: the orchestrator authenticates its own pulls (worker image, orchestrator self-update, Traefik) and update checks with `REGISTRY_CREDENTIALS` (`host=user:password,...`) or a mounted docker `config.json` (inline `auths`); registries other than GHCR/Docker Hub get their token from the realm in their own `WWW-Authenticate` challenge (Bearer) or are queried with Basic auth. A fully qualified `ORCHESTRATOR_IMAGE` is used without `WORKER_IMAGE_PREFIX`
- A worker image update reaches existing workers on their next rebuild (the Rex gateway, which runs the worker image, is recreated automatically, §33.1)

### 15.2 Restarting State
- Blue overlay (`role="status"`) with spinner + "Reconnecting..." + "Orchestrator is restarting with the new image." when the orchestrator restarts. It stays up until the new server answers — after an observed outage, or after ~30s — and then the page reloads itself

---

## 16. Split Pane Layout

### 16.1 Pane Types
- Terminal (xterm.js), Desktop (noVNC iframe), Editor (code-server iframe), Apps (app instance management — includes VS Code Tunnel and SSH server as singleton app types), Logs (centralized log viewer)

Every pane type supports **multiple simultaneous instances**. The Terminal, Desktop, Editor, Apps and Logs buttons (card, quick switcher, System tab) open a brand-new tab each time; each tab has its own id and independent terminal / iframe / component state. Closing one tab does not affect sibling tabs of the same type.

### 16.2 Tab Bar (PaneGroupTabBar)
- Per-tab: type icon + "[Worker] - [Type]" label (truncated at 140px, 180px from 640px wide; the full label as tooltip) + close button (visible on hover / focus, middle-click also closes)
- Active tab: highlighted background + accent bottom border
- ARIA tabs: the bar is a `tablist` named "Open panes"; each tab is a `tab` with `aria-selected`, its label as accessible name and a roving `tabindex`
- Keyboard: ArrowLeft / ArrowRight / Home / End activate and focus a neighbouring tab, Enter / Space activate, Delete closes
- Activating a terminal tab with a click or Enter / Space moves keyboard focus into its terminal (§17.1); arrow-key navigation keeps focus on the tabs
- Close button: named "Close <label>", tooltip "Close tab", not in the tab order. On touch screens only the active tab shows a larger (28px) close button
- Draggable tabs (HTML5 DnD) with a drop insert indicator
- Renaming a worker relabels its open tabs in place
- While the sidebar is collapsed, the top-left tab bar leaves 40px on its left for the expand button (§2.2)

### 16.3 Pane Splitting
- Drag tab to edge (left/right/top/bottom, 25% threshold) to split; to the center to merge
- 5-zone drop overlay with visual indicators
- Minimum split size: 15%; same-direction splits insert as siblings

### 16.4 Pane Separator Resize
- 4px separator (12px hit area, ±12px more on touch screens) with a 1px hairline
- Drag to resize with mouse, touch or pen (Pointer Events with pointer capture); at most one resize per animation frame
- Accent-colour highlight on hover / focus / drag; cursor col-resize / row-resize
- Pointer events disabled on iframes/xterm during drag
- Keyboard: focusable `separator` named "Resize panes" (`aria-valuenow` = position in %); arrow keys move it by 16px

### 16.5 Focus
- Accent top border on the focused pane group (when multiple panes exist)
- `pointerdown` on a pane focuses it; new tabs open in the focused group

### 16.5a Hidden tabs
- A tab is created on its first activation and stays mounted while other tabs of its group are shown (sockets, iframes and scrollback survive); its polling pauses while hidden (§1.9)

### 16.6 Persistence
- Entire pane layout (tree structure, tabs, focused node) persisted to localStorage and restored on reload
- Removing or archiving a worker closes its tabs (after success); rebuilding closes them and opens a fresh terminal
- Node IDs rehydrated correctly after restore (no collisions)

---

## 17. Terminal Pane

### 17.1 Terminal
- xterm.js 6 with a WebSocket connection to a `docker exec` attached to the worker's tmux session `main`
- 10,000 line scrollback; Alt+scroll for fast scrolling
- Font: Menlo / SF Mono / Cascadia Code / Fira Code / JetBrains Mono / Roboto Mono; size from the terminal preferences (default 14px, 12px on phones; 8–28px)
- 256 colours and truecolor: the exec runs with `TERM=xterm-256color` and `COLORTERM=truecolor` and tmux advertises RGB
- Auto-resize on container element resize (ResizeObserver), incl. the soft keyboard opening
- Theme-reactive (dark/light mode switching); clickable URLs (web-links addon)
- Activation focus (not on touch devices): opening or restoring a terminal pane, activating its pane tab or a tmux window (click or Enter, also in another split group, which then becomes the focused group) and creating a tmux window focus the terminal. Only the focused group's shown tab takes focus; focus waits until the terminal has connected and is skipped if the user focused another control meanwhile, or while the composer / text view is open
- Automatic reconnect: a dropped connection shows a "Disconnected — reconnecting…" pill (`data-testid="terminal-disconnected"`) with **Reconnect now**; reconnects with backoff while the page is visible, when the network comes back, and when the page becomes visible again (also after >30s in the background)
- Each terminal connection uses its own grouped tmux session (`ws-*`) that is destroyed when the client detaches or dies (`destroy-unattached`), so no stale sessions pile up
- The WebSocket URL's window segment accepts an index or a tmux window id (`@N`, also `%40N`); failures close with 4400 / 4401 / 4403 / 4404 / 1011 (§0.10); upgrades from untrusted page origins are refused

### 17.1a Selection & clipboard
- Click-drag selects text locally — always (clicks/drags are never forwarded to tmux)
- **The selection survives mouse movement**, also while an application requests any-motion mouse tracking (`CSI ?1003h`): xterm.js is never put into mouse-reporting mode; only the wheel is reported to the application
- Mouse wheel: reported to tmux when it tracks the mouse (first wheel-up enters copy-mode, further ticks scroll); Ctrl+wheel stays browser zoom; without mouse tracking the local scrollback scrolls
- Copy: Cmd+C (macOS); Ctrl+Shift+C / Ctrl+Insert, or Ctrl+C while text is selected (selection then cleared) elsewhere; Ctrl+C without a selection sends the interrupt
- Paste: Cmd+V (macOS); Ctrl+Shift+V / Shift+Insert elsewhere (bracketed paste when the app enabled it)
- Right-click context menu (not on touch devices): Copy (disabled without a selection), Paste, Select all, Open text view, Compose text, Larger / Smaller font, Reset font size, Show/Hide touch keys
- Copy works on plain-http LAN origins too; when clipboard reading is unavailable or denied, Paste opens the composer with a hint

### 17.1b Touch & mobile input
- Touch key toolbar (`data-testid="terminal-toolbar"`, `role="toolbar"`) — shown automatically on touch devices, toggled on any device from the keyboard button at the right of the tmux tab bar (`aria-label` "Show touch keys" / "Hide touch keys", `aria-pressed`); persisted (`terminal.toolbar`: auto / show / hide)
  - Show/Hide keyboard, Esc, Tab, **Ctrl** and **Alt** latches (`data-key="ctrl"` / `"alt"`, `aria-pressed`), arrows (`data-key="up"` …; hold to repeat; application-cursor aware), ⇧↵, ^C, Home, End, PgUp, PgDn, `/ - | ~ _`, smaller / larger font
  - Fixed actions: **Compose text**, **Paste**, **Select text**
  - Toolbar buttons never take focus
- Composer (`data-testid="terminal-composer"`): native multi-line text field with **Send** (paste + Enter), **Insert without Enter**, **Close composer**; Ctrl/Cmd+Enter sends, Escape closes
- Text view (`data-testid="terminal-text-view"`): the window's text with 3000 lines of scrollback as natively selectable text, Copy, Reload, Close (Escape); falls back to the visible screen when the capture fails
- Touch gestures: swipe to scroll (momentum; scrollback through tmux), long-press to select a word and drag to extend → floating **Copy / Select all / More… / ×** actions (`data-testid="terminal-selection-actions"`), two-finger pinch for the font size, tap to focus or open a link
- No iOS zoom-on-focus, no pull-to-refresh / overscroll bounce

### 17.2 Tmux Tab Bar (inner tab bar)
- Per-window tab: name (max 120px, truncated) + close button (hidden for window 0)
- Active tab: highlighted with accent bottom border
- Click tab: switch window; click the active tab (not window 0): inline rename (Enter commits, Escape cancels, blur commits; sanitized to letters, digits, `_`, `-`)
- Close tab: click X (`Close terminal <name>`) or middle-click → confirm "Close terminal '<name>'?" → **Close tab**
- **Window 0** (named `main`, runs the init script) cannot be closed or renamed — in the UI and on the server (403); window 1 `init` exists when both the environment and the worker have an init script (§30.4)
- New tab: name input (`aria-label` "New terminal tab name", placeholder `shell-xxxx`) + "+" button (`aria-label` "New terminal tab"); empty input uses the placeholder, collisions get a random name
- Right edge: pane actions (touch keys toggle); larger targets on touch devices
- Polls for external changes every 3 seconds (windows created by agents, the Rex gateway or other clients appear)

---

## 18. Service Panes (Desktop & Editor)

### 18.1 Desktop (noVNC)
- Starting state: large icon + spinner + "Desktop is starting..." text on the terminal background
- Running state: a 30px header with a green pulsing dot (no pulse with reduced motion) + "Desktop running" + an "Open in tab" button over the full iframe
- The iframe is titled "Desktop for this worker" and may go fullscreen
- "Open in tab" is hidden in an iOS home-screen app
- Service status polled every 5 seconds while the tab is shown; the iframe is torn down only after 3 failures in a row or when the server reports the service stopped

### 18.2 Editor (code-server)
- Same pattern as Desktop: "Editor is starting..." → "Editor running" + iframe (titled "Editor for this worker")
- "Open in tab" opens in a new browser tab
- Clipboard permissions (`clipboard-read; clipboard-write`) and fullscreen enabled on the iframe
- The editor / desktop proxies check the session, worker ownership and (for WebSockets) the page origin; towards the worker they add its worker token (the in-worker service gate refuses requests without it, §30.2) and never forward the dashboard's credentials: session cookies (`agentor.*` / `better-auth.*`, also `__Secure-` / `__Host-`), `authorization`, `proxy-authorization`, `x-agentor-internal-auth` and a client-supplied `x-agentor-worker-token` are stripped from requests (other cookies stay), and `Set-Cookie` headers that would set a dashboard session cookie are dropped from responses

---

## 19. Apps Pane

### 19.1 Content
- "Apps" heading; terminal theme surfaces; less padding on phones
- Empty state: "No app types available"
- Per app type: name, description, and either:
  - **Multi-instance** (chromium, socks5): "+ New Instance" button (up to `maxInstances`)
  - **Singleton** (vscode, ssh): "Start" button shown only when no instance is running
- A failed start (other than 409 "already running") shows the error toast "Could not start app"
- Status dots are named by their status (`role="img"`); Stop buttons are larger on touch screens
- Empty-state label per app type: "No running instances" (multi-instance) or "Not running" (singleton)
- Per instance (chromium/socks5): status dot, instance ID (monospace), port label with tooltip, "Stop"
- Per instance (vscode — `VsCodeAppRow`): status dot (green=running, amber=auth_required), instance ID `vscode`, status label (`Stopped` / `Waiting for GitHub authentication` / `Connected as <machineName>`), "Stop". In `auth_required` the row shows the `https://github.com/login/device` URL plus the device code with a copy button ("Copy code <code>"); in `running` an instruction to connect with **Remote - Tunnels**
- Per instance (ssh — `SshAppRow`): status dot, instance ID `ssh`, port label `:22 → host :<externalPort>`, "Stop". When running with a public key configured the row shows `ssh agent@<host> -p <externalPort>` (selected on tap) with "Copy SSH command". When the user's inbound public key is empty the row shows an amber warning "Public key not configured — add one in Account → SSH (Your public key) so sshd will accept logins."
- Copy buttons work on plain-http LAN origins too: a check mark for 1.5s, or the toast "Copy failed — select the text and copy it manually"

### 19.2 App Types
- **Chromium** — CDP, ports 9222–9322, `maxInstances: 10`
- **SOCKS5 proxy** — microsocks, ports 1080–1180, `maxInstances: 10`
- Chromium's CDP port and microsocks listen on `0.0.0.0` without authentication (port mappings target the worker's address), so other workers on the shared Docker network can reach them — a documented residual risk (docs/apps.md), unlike code-server / noVNC, which sit behind the token gate
- **VS Code Tunnel** — singleton, no container port, launches `code tunnel --accept-server-license-terms --name <userId-prefixed-name>`. Auth persists per worker in the agent-data volume (`~/.vscode`) — survives restarts, rebuilds, archive/unarchive.
- **SSH Server** — singleton, OpenSSH on fixed internal port `22`, `PubkeyAuthentication yes` + `PasswordAuthentication no` + `StrictModes no`; only the `agent` user. `authorized_keys` is bind-mounted read-only from `<DATA_DIR>/users/<userId>/ssh/authorized_keys`. Each worker has its **own sshd host keys**, generated on first start and kept in the agent-data volume (`~/.agent-data/.agentor/ssh-host-keys`), so the host key stays the same across restarts and rebuilds (the image ships no shared host keys)
- Logins over the SSH app get the full worker environment (same env vars as tmux and `docker exec` shells, §30.5)
- App scripts live at `/opt/agentor/apps/<id>/manage.sh` (NDJSON `start` / `stop` / `list` contract)

### 19.3 SSH auto port mapping
- Starting the SSH app creates a port mapping `type: external`, `internalPort: 22`, `externalPort` from the unused ports in `[22000, 22999]`, stamped with `appType: 'ssh'`, `instanceId: 'ssh'`
- The port is applied with a strict Traefik reconcile; if it is occupied on the host, the candidate is dropped and the next free port is tried (bounded)
- An existing mapping for `(containerName, appType='ssh', instanceId='ssh')` is reused — the external port stays stable across stop/start, restart, archive/unarchive and rebuild
- Stopping the SSH app does **not** remove the port mapping; only permanent worker deletion (or a manual delete in the Mappings tab) does

---

## 20. Workspace Upload/Download

### 20.1 Upload Modal
- Opens from the card's More actions → **Upload to workspace** (running workers)
- Dialog named "Upload to Workspace" + target path description; full-screen sheet with a sticky row on phones; not dismissible while uploading
- FileDropZone (§22) for files and folders
- "Upload (N files)" button (disabled when empty, loading during upload)
- Upload progress (`data-testid="upload-progress"`): progress bar ("Upload progress") + "Uploading… N% (x of y)" (`role="status"`); the Cancel button reads **Cancel upload** and aborts it ("Upload cancelled.")
- Upload errors are announced (`role="alert"`); auto-closes on success

### 20.2 Download
- More actions → **Download workspace** (running workers) triggers a `.tar.gz` download of `/workspace`

---

## 21. Archived Workers

### 21.1 Section
- At the bottom of the Workers tab, only when archived workers exist: a header button "Archived" (archive icon + count badge, `aria-expanded`, `aria-controls="archived-list"`), collapsed by default; the collapse state is persisted
- Archived workers are listed newest-archived first

### 21.2 Archived Worker Card
- A `role="group"` named "Archived worker <name>" (muted surface)
- Display name (truncated with tooltip), "Archived <date>" (`<time>` with the full timestamp as title) and the environment name (when it still exists)
- **Unarchive** (primary soft) and **Delete** (red ghost) icon buttons with those accessible names and tooltips; larger touch targets; a "Working" spinner while busy

### 21.3 Interactions
- Unarchive: recreates the container from the stored settings (restores its old place in the worker order), preserves workspace, agent data and mappings
- Delete: confirm "Delete <name> permanently?" → **Delete**; removes workspace + agent data + DinD volumes and mappings

---

## 22. File Drop Zone

### 22.1 Drop Zone
- Dashed-border area with cloud-upload icon; a `role="button"` (Enter / Space, focus ring) named "Choose files to upload" (upload) or "Choose an export bundle" (import, §28.2)
- Title "Drop files or folders here" (upload) / "Drop an export bundle (.tar) here" (import) + "or click to choose files" ("Tap to choose files" on touch devices)
- Clicking / tapping the zone opens a plain file picker (multi-file for upload, single `.tar` for import; the import input `data-testid="import-file"` is hidden inside the zone)
- A "Choose a folder" button below the zone opens the folder picker — upload only, and only where the browser supports `webkitdirectory`
- Blue highlight on dragover; recursive folder processing via the FileSystemEntry API (dropped folders)
- Disabled while an upload / import runs

### 22.2 File List
- Count + total size summary
- "Clear all" ("Clear" in single-file mode)
- Scrollable list: filename + remove button (named "Remove <file>"; visible on hover, on keyboard focus and always on touch screens)

---

## 23. Log Pane

### 23.1 Opening
- **Logs** in the System tab's Tools card (or the quick switcher, admins) opens a split pane tab (type "logs"); each click opens an additional independent Logs tab sharing the underlying log stream
- Tab shows "Logs" label with scroll-text icon

### 23.2 Filter Bar
- Source filter buttons: **Orchestrator**, **Worker**, **Traefik**, **Rex** (toggle each source on/off)
- Level filter buttons: **Debug**, **Info**, **Warn**, **Error**
- When no filters are active, all entries are shown
- Active filter buttons show the accent / source colour; `aria-pressed="true"` marks explicitly selected filters
- Search input "Search logs..." with 300ms debounce (`aria-label="Search logs"`; no autocorrect / autocapitalize / spellcheck)
- Icon buttons "Auto-scroll to bottom" (`aria-pressed`) and "Clear all logs"
- Filter buttons are at least 32px tall on touch screens; at pane widths of 640px or less the search field takes a full line

### 23.3 Log Entries
- Each entry shows: timestamp (HH:MM:SS.mmm) + level badge + source badge + source ID (for container logs) + message
- Long messages wrap (no ellipsis, no horizontal overflow); at pane widths of 640px or less each row wraps with the message on its own line and the source ID capped at 40%
- Level badges: debug (gray), info (blue), warn (amber), error (red)
- Source badges: orchestrator (purple), worker (green), traefik (orange), rex (pink)
- Badge and row colours have light-theme and dark-theme variants; all chrome text and badges are 12px
- Source ID shows display name or container name (hidden for orchestrator entries)
- Error-level entries: red text; warn-level entries: amber text
- Empty state: "No log entries." / "No log entries matching filters."

### 23.4 Auto-scroll
- Auto-scrolls to bottom when new entries arrive (driven by an explicit live tick — pagination prepends never jump to the bottom)
- Manual scroll up disables auto-scroll; scrolling back to the bottom re-enables it; toggle button in the filter bar
- On first paint the pane snaps to the bottom once entries arrive

### 23.5 Lazy load (scroll-up history)
- Scrolling within ~80px of the top fetches the next older page via `GET /api/logs?until=<oldest visible timestamp>&limit=500`, debounced by a `loadingMore` flag
- Scroll position stays anchored to the same content after prepending
- Spinner "Loading older entries…" while a page loads; dashed "Beginning of logs" marker when no further history exists
- Filters apply server-side (paginated fetches) and client-side (live entries); changing filters refetches the most recent matching page

### 23.6 Actions
- Clear: confirm "Clear all logs?" → **Clear logs** (deletes all log files)
- Status bar: green/red connection dot + "Connected"/"Disconnected" (`role="status"`) + entry count

### 23.7 Live Streaming
- WebSocket `/ws/logs` (admin-only, origin-checked) for real-time entries; bursts render once per animation frame
- Auto-reconnect on disconnect (3s delay)
- The socket is open only while at least one Logs pane is mounted and closes after the page has been hidden for 60s; showing the page again refetches history and reconnects
- History loaded from the REST API on mount (500 most recent entries); all Logs tabs share one filtered list
- Client-side soft cap of 50,000 entries — evicted only while auto-scroll is on

---

## 24. API Endpoints (Server-Side Features)

### 24.0 Unknown API paths
- Any `/api/**` path that no route serves answers **404 with a JSON error body** instead of the dashboard's HTML page with status 200 (so API clients, MCP probes and the platform proxy see a real "not found")
- Unknown paths below `/api/worker-self/` answer 404 JSON as well (`workerSelfNotFound`, §31.3)

### 24.1 Health
- `GET /api/health` — returns `{ status: 'ok', containers: N }`

### 24.2 Containers
- Every `ContainerInfo` carries the standard base-resource fields: `id` (immutable worker UUID v4), `createdAt`, `updatedAt`, plus `userId` (owner). `containerId` is the Docker container id (changes on every rebuild/unarchive); `containerName = agentor-worker-<id>`; `imageName` (+ `imageId`); `displayName` is the editable label and is always populated. There is NO `name` field.
- Worker settings fields: `environmentId`, `repos`, `mounts`, `setupScript`, `initScript`, `sshKeyIds`, `gitSigningKeyId`, `sortOrder`, `pendingRebuild`, optional `importedImage`
- **Normalized — references, not copies.** Workers store ONLY their own settings plus foreign keys (`userId`, `environmentId`). The environment's config (limits, network, Docker, env vars, scripts, exposed APIs, platform access, git providers) and the git identity (name/email) are resolved live at build time and never exposed on the worker (those fields are `undefined` in every response). There is no per-worker resource-limit override.
- **Persisted record vs runtime view.** The persisted `WorkerRecord` omits everything Docker can re-discover (`containerId`, `containerName`, `imageName`, `imageId`); those are merged onto the runtime `ContainerInfo` returned by `GET /api/containers`, but not onto `GET /api/archived` items.
- On orchestrator startup, running workers are synced only after the worker store has loaded, so each keeps its owner from the first request on; workers without a `sortOrder` are appended once, by creation time; `<DATA_DIR>/tmp` (export / import scratch space) is emptied
- What each container was **built** with (environment id, repos, mounts — the baked `ENVIRONMENT` / `WORKER` JSON) is recorded at creation and read back with `docker inspect` after a restart; it decides `pendingRebuild` and which environment applies to the worker (§24.7)
- A container removed outside Agentor (e.g. `docker container prune`) leaves the worker listed as `error` with no container (instead of dropping out of the lists); remove / archive treat the missing container as already gone and a rebuild recreates it; a container without an `agentor.id` label falls back to its Docker id
- `GET /api/containers` — the caller's active workers (admins: everyone's) **ordered by `sortOrder`** (then creation time)
- `PUT /api/containers/order` (`reorderContainers`) — body `{ ids: string[] }` (active worker ids in the desired order). `sortOrder` is **one global number space**: the current positions of exactly the listed workers are sorted and handed out again in the requested order, so they trade places while every unlisted worker (another user's, or one the caller did not list) keeps its position — a single id moves nothing, so clients send the list they show. A user's list and an admin's merged list stay consistent; admins may include any user's workers; another user's id → 403, unknown / archived / duplicate id or bad body → 400, missing Origin → 403 (CSRF); returns the caller's list (admins: all) in the new order
- `POST /api/containers` — create a worker. Body: optional `displayName` (trimmed, ≤100 chars else 400), `environmentId` (the default or one of the caller's own — another user's → 403, unknown → 400), `repos`, `mounts`, `setupScript`, `initScript` (each ≤ 64 KiB), `sshKeyIds` (keys of the caller — unknown → 400), `gitSigningKeyId` (one of `sshKeyIds` or null). No `id` / `name` / `cpuLimit` / `memoryLimit`. Returns 201 once the container runs (boot continues inside: clone, setup scripts, init); new workers get the global max `sortOrder` + 1. Callers **inside a worker** (platform proxy / worker MCP) cannot set `mounts` or `sshKeyIds` (403; empty values are ignored). **Host bind mounts**: non-admins → 403 unless `ALLOW_USER_HOST_MOUNTS=true`; paths are normalized and must be absolute, without `..` segments, `:` or control characters, target not `/`, and the source must not be, contain or lie under the Docker / containerd socket or state, `/proc`, `/sys`, `/dev` or the orchestrator data directory (also by host path) → 400; stored normalized. Repos: `{ provider?, url?, branch? }` strings, missing provider = `github`, unknown provider → 400 `Unknown git provider "<id>" (available: …)`. No container is created when validation fails.
- Containers are created **stopped**, registered, then started — so the worker-self API recognises the worker from its very first boot call; a failed start removes the container again (create, rebuild, unarchive, import)
- `PATCH /api/containers/:id` (`updateContainerSettings`) — partial `{ displayName?, environmentId?, setupScript?, initScript?, repos?, mounts?, sshKeyIds?, gitSigningKeyId? }`, only present keys change, never recreates the container, returns the updated `ContainerInfo` (`updatedAt` bumped):
  - **Live**: `displayName`, `sshKeyIds`, `gitSigningKeyId` (running workers re-sync their keys via `docker exec … agentor ssh-keys sync`; failures are logged, not fatal). Detaching the signing key in `sshKeyIds` clears `gitSigningKeyId`.
  - **Next start**: `setupScript`, `initScript` — no `pendingRebuild`
  - **Rebuild**: `environmentId` (the default or one of the **worker owner's** — also for admins), `repos` (a replacement list), `mounts` → `pendingRebuild: true` while they differ from what the container was built with (sending the built value back clears it); until the rebuild the worker keeps its built environment (platform access, exposed APIs, scripts)
  - Validation: empty / >100-char `displayName` → 400; unknown environment / malformed repos / mounts / unknown SSH key / signing key not attached → 400; an environment the owner may not use → 403; host mounts by a non-admin without `ALLOW_USER_HOST_MOUNTS` → 403 (sending the current list back unchanged or removing entries is allowed); another user's worker → 403; unknown worker → 404; callers inside a worker changing mounts / SSH keys → 403
  - `pendingRebuild` survives a restart; create / rebuild / unarchive clear it (settings saved while a rebuild runs are kept and keep it set when the new container was built without them)
- `GET /api/containers/generate-name` — `{ displayName: "<adjective-animal>" }` (rare fallback `worker-<6 alnum>`)
- `POST /api/containers/:id/stop` / `restart` — the restart route also starts a stopped worker; stop is idempotent (200 for an already stopped container). Status is written on the live entry, so a concurrent list poll cannot reset it, and a just-started worker never stays `creating`
- `DELETE /api/containers/:id` — remove worker (mappings, volumes, store entry, its imported images, its Rex session)
- `POST /api/containers/:id/rebuild` (`rebuildContainer`) — destroys and recreates the container with the current worker image and environment (preserves workspace, agent data, DinD data, mappings and metadata incl. mounts), applies pending edits and clears `pendingRebuild`. The image is pulled and the environment resolved **before** the old container is removed. `?async=true` (or body `{ async: true }`) answers **202** at once and rebuilds in the background. A rebuild already in progress → **409**. If the new container cannot be created the worker stays listed with **`status: 'error'` and an empty `containerId`** (stop / restart / tmux calls then answer 409; rebuild again, archive or delete it). The rebuild works from one snapshot of the settings and re-reads the live entry after each slow step: settings saved during the rebuild are kept. An imported worker falls back to the standard image only when its per-worker images are gone; any other image failure aborts the rebuild with the old container intact. A deleted environment → the default environment (logged)
- `POST /api/containers/:id/archive` — archive (mappings preserved, reattach on unarchive)
- `GET /api/containers/:id/logs` — logs with optional `?tail=N` (default 200, max 10000)
- `GET /api/containers/:id/workspace` — download `/workspace` as `.tar.gz`; optional `?path=` (file or sub-directory; filename `<displayName>-<basename>.tar.gz`); escaping `/workspace` → 400, missing → 404; an abandoned download ends Docker's archive stream
- `POST /api/containers/:id/workspace` — multipart or JSON `{ files: [{ path, content, encoding: 'utf8' | 'base64' }] }`; paths inside `/workspace`, parent dirs created, files owned by `agent`; traversal → 400
- `POST /api/containers/:id/exec` — bash as `agent` (agent CLIs on PATH, worker env loaded): `{ command, cwd?, timeoutSeconds? }` (default cwd `/workspace`, 60 s, max 600 s) → `{ exitCode, stdout, stderr, truncated, timedOut, durationMs }`; output capped at 1 MiB each; 400 / 404 / 403 / 409 (not running)
- `GET /api/containers/:id/desktop/screenshot` — PNG of the virtual display (maim); 409 when not running
- `POST /api/containers/:id/desktop/input` — `{ action, x?, y?, toX?, toY?, text?, keys?, direction?, amount? }` with actions `click` / `double_click` / `right_click` / `middle_click` / `move` / `drag` / `scroll` / `type` / `key`; validation → 400
- `GET /api/containers/:id/metrics` — single worker's live metrics (401 / 403 / 404)
- `GET /api/containers/:id/export` and `POST /api/containers/import` — §28
- `GET /api/containers/:id/desktop/status`, `/editor/status` — service status
- Worker containers get the env vars `ENVIRONMENT`, `WORKER` (JSON, incl. `mounts`), `WORKER_ID`, `ORCHESTRATOR_URL`, `WORKER_CONTAINER_NAME`, `AGENTOR_WORKER_TOKEN` (new at every container creation, §31.3) plus the owner's account env vars — no `CAPABILITIES` / `INSTRUCTIONS` — and a `tmpfs` at `/run/agentor` (memory-only secrets such as attached SSH keys; never part of `docker export`). If the baked JSON would exceed 120 KiB it is baked without the scripts (the worker fetches them live anyway) and a warning is logged
- VS Code tunnel and SSH are managed through the generic apps endpoints (§24.4)

### 24.3 Tmux Windows
- The worker's tmux session is `main`; `TmuxWindow` = `{ id: '@N', index, name, active }` — `id` is stable while the window exists, `index` is reused by tmux after a window closes
- `GET /api/containers/:id/panes` — list windows (empty while booting)
- `POST /api/containers/:id/panes` — create a window (shell in `/workspace`; optional name, default `shell-xxxx`) → 201 with the new window incl. its `id`; right after a worker started it waits (up to 20s) for the tmux session, then 409 "terminal session is not ready yet"
- `PUT /api/containers/:id/panes/:windowIndex` — rename (letters, digits, `-`, `_`); **window 0 → 403**
- `DELETE /api/containers/:id/panes/:windowIndex` — close; **window 0 → 403**; unknown window → 404; strict index parsing
- `POST /api/containers/:id/panes/:windowIndex/keys` — `{ keys?, text?, enter? }` applied in order keys → text → Enter (short pause before Enter); a window in copy mode (scrolled back) leaves it first, so the keys reach the program; unknown window → 404; invalid body → 400
- `GET /api/containers/:id/panes/:windowIndex/capture?history=N` — visible screen + N lines of scrollback (0–10000) as `{ content }`
- Window changes notify the Rex gateway sync (§33.3)

### 24.4 Apps
- `GET /api/containers/:id/apps` — all app instances `{ id, appType, port, status }` (+ `externalPort` for ssh, `machineName` / `authUrl` / `authCode` for vscode); `status` ∈ `running | stopped | auth_required`
- `GET /api/containers/:id/apps/:appType` — list by type
- `POST /api/containers/:id/apps/:appType` — start → `{ id, port, externalPort? }`; 409 for a running singleton; ssh allocates/reuses its external port mapping
- `DELETE /api/containers/:id/apps/:appType/:instanceId` — stop (idempotent; keeps auto-created port mappings)
- `GET /api/app-types` — definitions `{ id, displayName, description, ports, maxInstances, singleton, fixedInternalPort?, autoPortMapping? }`

### 24.5 Port Mappings
- Every `PortMapping` carries `id`, `userId`, `createdAt`, `updatedAt`, `workerId`, `containerName`, `externalPort`, `internalPort`, `type` (+ `appType` / `instanceId` for app mappings)
- `GET /api/port-mappings`, `POST /api/port-mappings` (`externalPort`, `internalPort`, `type`, `workerId` = UUID or containerName), `DELETE /api/port-mappings/:port`, `GET /api/port-mapper/status`
- Validations: port range 1-65535, type localhost/external, worker must exist and run, duplicate port 409
- **Misconfig safety**: external 80/443 rejected with 409 while domain routing / the dashboard is active; strict transactional Traefik reconcile — an unbindable host port rolls Traefik back to its last-good config and the mapping out of the store (409). Same for worker-self and the SSH allocator
- **External mode (`TRAEFIK_MODE=external`)**: applies only (re)write `<DATA_DIR>/traefik/traefik-config.yml` (the external proxy mounts `<DATA_DIR>/traefik` at `/data`; the old `<DATA_DIR>/traefik-config.yml` is deleted at startup with a warning); no Traefik container, no host-port pre-flight, a leftover `agentor-traefik` is removed; the update checker reports `traefik: null`
- The managed Traefik container mounts only `<DATA_DIR>/traefik/` (config + self-signed certs, read-only, at `/data`), never the whole data directory; self-signed certificates from `<DATA_DIR>/selfsigned-certs/` are moved there at startup, and a Traefik container with the old mount is recreated

### 24.6 Domain Mappings
- Every `DomainMapping` carries `id`, `userId`, `createdAt`, `updatedAt`, `workerId`, `containerName` and the routing fields
- `GET /api/domain-mappings`, `POST /api/domain-mappings`, `POST /api/domain-mappings/batch` (single reconcile, `wildcard` per item), `DELETE /api/domain-mappings/:id` (idempotent), `GET /api/domain-mapper/status`, `GET /api/domain-mapper/ca-cert` (404 without selfsigned domains)
- Validations: protocol http/https/tcp, HTTPS/TCP require TLS, subdomain format, path format (leading `/`, not for TCP), port range, duplicate 409, protocol conflict 409, wildcard rejected 400 for HTTP-01, the dashboard / public-URL host (exact or through a wildcard) 409 (§13.7)
- **Misconfig safety**: strict, transactional reconcile with store rollback (409) like port mappings

### 24.7 Environments
- `Environment` = `{ id, name, builtIn, userId, createdAt, updatedAt, cpuLimit, memoryLimit, networkMode, allowedDomains, includePackageManagerDomains, dockerEnabled, envVars, setupScript, initScript, exposeApis, platformAccess, enabledGitProviderIds }` — `enabledCapabilityIds` / `enabledInstructionIds` are gone (stripped from stored files and old export bundles)
- `GET /api/environments` — the default environment (`builtIn: true`, `userId: null`) + the caller's own (admins: everyone's)
- `GET /api/environments/:id`
- `POST /api/environments` — only `name` required; defaults: no limits, `full` network, Docker on for admins (off for regular users), all exposeApis true, `platformAccess: 'owner'`, every git provider (`null`), empty scripts / env vars → 201
- **Docker-in-Docker** (privileged = root on the host): `dockerEnabled: true` on create or update → 403 (message names `ALLOW_USER_DOCKER`) unless the caller is an admin and the environment is the default or an admin's own, or the server sets `ALLOW_USER_DOCKER=true`. A regular user's environment is never built with Docker (also ones saved before the restriction), and responses show the effective value
- `PUT /api/environments/:id` — only sent fields change, `exposeApis` merged onto the existing flags; the **default environment is editable (and renameable) by admins** — non-admins get **403 "Only admins can modify the default environment"**; another user's environment → 403
- `DELETE /api/environments/:id` — the default → 400 "The built-in default environment cannot be deleted"; an environment active or archived workers use → **409** naming them; `?force=true` deletes it anyway, moves those workers to the default environment with `pendingRebuild` and returns `{ ok, reassignedWorkers }` (until their rebuild they keep the baked parts; the default's platform access and exposed APIs apply at once, its scripts at the next start)
- `POST /api/environments/:id/reset` (`resetEnvironment`, admin-only, `x-admin-only`) — restores the default environment to the shipped values (keeps id and `createdAt`); non-built-in → 400 "Only the built-in default environment can be reset"; non-admin → 403
- One parser validates POST and PUT (400 with a clear message): body must be an object; `name` non-empty, ≤100 chars (required on POST); `cpuLimit` a non-negative number; `memoryLimit` empty or a Docker size (`512m`, `4g`, `1.5gb`); `networkMode` ∈ `full | block | block-all | package-managers | custom`; `allowedDomains` an array of hostnames (optional `*.` prefix, ≤ 1000, deduplicated); booleans for `dockerEnabled` / `includePackageManagerDomains`; `envVars` a string ≤ 64 KiB whose `KEY=VALUE` lines must not set reserved names (orchestrator-provided variables such as `ORCHESTRATOR_URL` / `AGENTOR_WORKER_TOKEN`, or names the worker boot depends on: `PHASE_*`, `BASH_ENV`, `ENV`, `IFS`, `TMUX*`, internal `AGENTOR_*`; tunables like `AGENTOR_SETUP_TIMEOUT` are fine); `setupScript` / `initScript` strings ≤ 64 KiB; `exposeApis` an object of booleans with only known keys; `platformAccess` ∈ `none | self | owner`; `enabledGitProviderIds` null or an array of known provider ids (unknown → 400 `Unknown git provider "<id>" (available: …)`). `null` counts as "not sent" (except `enabledGitProviderIds`); unknown / read-only keys are ignored
- The default environment is stored at `<DATA_DIR>/defaults/environments.json`, seeded **only when missing** (admin edits survive restarts); a corrupt file is moved to `*.corrupt-<timestamp>` and reseeded; exactly one built-in environment exists. Shipped default: `full` network, Docker on, all exposeApis, git providers `null`, empty scripts, `platformAccess: 'owner'`
- Stored environments are normalized on load: missing `initScript` = `''`, exposeApis defaults merged, missing `platformAccess` = `self` when `enabledGitProviderIds` is `[]` or `networkMode` is `block` / `block-all` (an "untrusted code" environment) else `owner` (the worker applies the same rule to old baked payloads)
- **When changes apply** — switching a worker's environment applies on its rebuild; editing an environment's platform access and exposed APIs applies immediately (enforced live by the worker-self API for the workers **running** it, §31.1); editing its scripts on the next start; resources, network, Docker, env vars and git providers on the next rebuild. Worker-self gates, `/settings` and `/info` use the environment the container was built with (the default when that one was deleted)

### 24.8 Capabilities — removed
- `/api/capabilities/**` no longer exists (unknown path → 404, §24.0)

### 24.9 Instructions — removed
- `/api/instructions/**` no longer exists

### 24.10 Init Scripts — removed
- `/api/init-scripts/**` no longer exists

### 24.11 Archived Workers
- `GET /api/archived` — the raw persisted `WorkerRecord`s (`id`, `displayName`, `status: archived`, `createdAt` / `updatedAt` / `archivedAt`, `environmentId`, `repos`, `mounts`, `setupScript`, `initScript`, `sshKeyIds`, `gitSigningKeyId`, `sortOrder`), **sorted by `archivedAt` descending**, without Docker-derived fields
- `POST /api/archived/:id/unarchive` — restore (same `id`, new `containerId`, `displayName` preserved, old order position restored, `pendingRebuild: false` persisted); admins may unarchive any user's worker, users only their own (403)
- `DELETE /api/archived/:id` — permanently delete (same ownership check)

### 24.12 Updates
- `GET /api/updates` — status for orchestrator / worker / traefik
- `POST /api/updates/check`, `POST /api/updates/apply` (optional `{ images }`), `POST /api/updates/prune`

### 24.13 Usage
- `GET /api/usage`, `POST /api/usage/refresh` — per-user

### 24.13a Resource Metrics (per-worker, via the Docker API)
- No host metrics endpoints
- `GET /api/worker-metrics` — `{ workers: WorkerMetrics[] }` for the caller's running workers (admins: all); auth-gated
- `POST /api/worker-metrics/refresh` — force a sample
- `GET /api/containers/:id/metrics` — one worker (`WorkerMetrics` = `{ workerId, containerName, displayName, status, cpuUtilization, memoryUsedBytes, memoryLimitBytes, memoryUtilization, diskUsedBytes, netRx/TxBytesPerSec, blkRead/WriteBytesPerSec, lastChecked, error? }`)

### 24.14 Git providers (GitHub, gitlab.com, self-managed GitLab)
- Providers: `github` and `gitlab` built in; `GITLAB_INSTANCES=<name>=<url>,…` adds `gitlab-<name>` per self-managed server. Routes use the **caller's** token (`tokenEnvVar`); unknown provider → 404; unauthenticated → 401
- `GET /api/git-providers/:providerId/repos` — `{ repos: [{ fullName, private, defaultBranch }], tokenConfigured, username, namespaces, error? }` (GitLab: keyset pagination on the configured URL, `internal` = private, sorted)
- `POST /api/git-providers/:providerId/repos` — create `{ owner, name, private? }` → `{ repo }`; no token / bad body / provider validation → 400; unknown namespace → 404
- `GET /api/git-providers/:providerId/branches?repo=<fullName>` — `{ branches, defaultBranch }`; 400 / 404 as appropriate
- Upstream errors: provider 401 / 5xx / unreachable → 502, timeout (30s) → 504, 422 → 400; 60s response cache per provider + token

### 24.15 Configuration
- `GET /api/settings` — orchestrator-wide settings by section (§11.1), admin-only
- `GET /api/worker-env-vars` — the system env vars every worker receives: `ENVIRONMENT`, `WORKER` (JSON payloads), `WORKER_ID`, `ORCHESTRATOR_URL`, `WORKER_CONTAINER_NAME`, `AGENTOR_WORKER_TOKEN`, `AGENTOR_PLATFORM_ACCESS`, `EXPOSE_PORT_MAPPINGS`, `EXPOSE_DOMAIN_MAPPINGS`, `EXPOSE_USAGE` — each `{ name, description }`. Never `CAPABILITIES` / `INSTRUCTIONS`, orchestrator-wide settings or per-user secrets
- `GET /api/git-providers` — `[{ id, type, displayName, url, placeholder, tokenEnvVar, tokenConfigured }]` (per-user `tokenConfigured`)
- `GET /api/agent-api-domains`, `GET /api/package-manager-domains`

### 24.15a Per-user Account
- `GET /api/account/me`, `PATCH /api/account/profile` (name / email / username; taken email or username → 409, invalid username → 400; role ignored)
- `GET /api/account/oauth-apps`, `DELETE /api/account/oauth-apps/:clientId` (404 when not authorized)
- `GET` / `PUT /api/account/env-vars` — uniform `{ envVars: [{ key, value }] }` list, PUT replaces it; keys `[A-Z_][A-Z0-9_]*`, unique, and not reserved (400 otherwise) — reserved are the orchestrator-provided names (`/api/worker-env-vars`, incl. `AGENTOR_WORKER_TOKEN`), `HOME` / `PATH` / `USER`, and the names the worker boot depends on (`PHASE_*`, `BASH_ENV`, `ENV`, `IFS`, `TMUX*`, internal `AGENTOR_*`; tunables such as `AGENTOR_SETUP_TIMEOUT` are allowed); owner-only
- `GET` / `PUT /api/account/ssh-key` — inbound public key `{ sshPublicKey }` in `<DATA_DIR>/users/<userId>/ssh/authorized_keys` (empty → empty file; > 64 KiB → 400); read live by workers (SSH app) and the Rex gateway
- `/api/account/ssh-keys/**` — outbound SSH key library (§32.1)
- `GET` / `PUT /api/account/rex`, `POST /api/account/rex/tailscale/logout` — Rex gateway access (§33.5)
- `GET /api/account/agent-credentials`, `DELETE /api/account/agent-credentials/:agentId` (unknown agent → 400)
- `GET /api/account/credentials`, `POST /api/account/set-password`, `POST /api/account/remove-password` (§0.12)
- **Scoping**: strictly per user; a worker inherits only its owner's env vars and credentials. Account routes are never available from inside a worker (§31.2)
- **Worker provisioning**: the owner's env vars are rendered into the container env; the Claude and Antigravity credential files are bind-mounted at `/home/agent/.agent-data/.claude/.credentials.json` and `.gemini/antigravity-cli/antigravity-oauth-token` (directory mode pre-creates the mountpoints); writes from any worker update the shared host file immediately
- **Codex login** (`credentials/codex/auth.json`): Codex saves its login atomically and deletes it on logout, which a bind-mounted file refused (`codex login` / `codex logout` failed with `Resource busy (os error 16)`). The directory is mounted at `/home/agent/.agent-credentials/codex` and `~/.codex/auth.json` is a symlink into it (`WORKER.credentialLinks`), kept by the `credential-links` daemon:
  - `codex login` (OAuth or `--with-api-key`) and token refreshes in one worker apply to every worker of the user at once
  - `codex logout` succeeds and logs out every worker of the user within a few seconds (the shared file is deleted — Codex reads even `{}` as a ChatGPT login, so logged out = no file; it is never seeded); the link comes back
  - logging in again right after a logout reaches every worker too
  - the account's Reset Codex login deletes the file and logs out every worker
  - the orchestrator never follows a symlink a worker plants in that directory (status reads, resets and the usage checker's token write-back)
  - a Codex login from before (`credentials/codex.json`) is taken over once; workers built before need a rebuild
- **Precedence inside the worker**: the environment's `envVars` are exported after the account env vars, so an environment can override any per-user var (except git tokens withheld by §27.3)
- **User deletion cleanup**: the orphan sweeper (startup + every 10 min, and right after `DELETE /api/users/:id`, which waits for it) first removes a deleted user's workers (active and archived: containers, volumes / directory-mode data, imported images, port / domain mappings, then a Traefik reconcile), then prunes their data, SSH keys, Rex record and gateway account. Sweeps never overlap; nothing is swept while the auth database has no users. A container whose owner is gone gets 401 from every worker-self route

### 24.16 Logs
- `GET /api/logs` — filters `sources` (`orchestrator,worker,traefik,rex`), `sourceIds`, `levels`, `since` (inclusive), `until` (exclusive), `limit` (default 500, max 5000), `search` → `{ entries, hasMore }` newest first
- `DELETE /api/logs`, `GET /api/log-sources` (admin-only), `WS /ws/logs`
- Sources: the orchestrator's own stdout (`sourceId` = its container name) and `useLogger()` entries; worker containers (`worker`, incl. `[dockerd]`, `[code-server]`, `[vscode-tunnel]`, `[chromium-…]`, `[socks5-…]`, `[sshd]`, `[setup:environment]`, `[setup:worker]`, `[repos:<name>]` and boot output); Traefik; the **Rex gateway** container (`rex`)
- Container messages never keep a leading Docker timestamp; non-TTY stdout/stderr are demuxed (stderr tagged `error`)
- Tmux pane output is intentionally not captured

### 24.17 WebSocket/Proxy
- `WS /ws/terminal/:containerId` and `/ws/terminal/:containerId/:window` (index or `@N`) — terminal (§17.1)
- `WS /ws/desktop/:containerId` — VNC relay
- HTTP+WS `/editor/:containerId/**` — code-server proxy
- HTTP `/desktop/:containerId/**` — noVNC proxy
- The editor / desktop proxies and relays add the worker token and strip the dashboard's credentials both ways (§18.2)
- `WS /ws/rex/attach/:workerId/:windowId` — Rex gateway tab attach (§33.4)
- All cookie-authenticated WebSockets enforce the origin check (§0.10)

### 24.18 Worker-self routes
- See §31.3 (routes, gates, browser rejection, platform proxy, worker MCP)

### 24.19 Users (admin)
- `GET /api/users`; `POST /api/users` `{ name, email, username?, password?, role? }` (email lowercased, username per §0.4a, password ≥ 8, role `admin | user`; duplicate email / username → 409); `PATCH /api/users/:id` (name, email (409), username (409 / 400), role; demoting yourself → 400); `PUT /api/users/:id/password` `{ newPassword }` (yours → 400); `DELETE /api/users/:id` (deletes sessions, then removes their workers, volumes and mappings and sweeps all their data incl. SSH keys and the Rex account before answering; yourself → 400)
- Every route: 401 unauthenticated, 403 for non-admins, 404 unknown user

### 24.20 Rex gateway internal route
- `POST /api/rex-gateway/windows` (`rexGatewayCreateWindow`, tag Internal, `x-mcp: false`) — called only by the Rex gateway container (§33.3); not reachable from workers (§31.2)

---

## 25. UI State Persistence

### 25.1 localStorage Key
- Single key: `agentor-ui-state`
- 500ms debounced writes, flushed on `pagehide` and when the page becomes hidden

### 25.2 Persisted State
- `sidebar.width` (persistence clamp 200–3000, runtime-clamped to 90% of viewport), `sidebar.collapsed`
- `sidebar.activeTab` (`workers` | `mappings` | `usage` | `system`; legacy ids mapped, §1.5)
- `sidebar.workerFilter` (`all` | `running` | `stopped`, default `all`) and `sidebar.archivedCollapsed` (default true) — they replace the old `sidebar.panels`
- Split pane tree (`panes.rootNode` + `panes.focusedNodeId`)
- Tmux active windows per worker — reopening a terminal tab restores the last active window (falls back to the first window when it is gone)
- `terminal.fontSize` (null = device default) and `terminal.toolbar` (`auto` | `show` | `hide`)

### 25.3 Graceful Degradation
- Corrupt localStorage falls back to defaults; partial state is filled with defaults; invalid filter / toolbar values are ignored
- Width clamping: below 200 → 200, above 3000 → 3000 (persistence); above 90% of viewport → rendered width clamped (stored width kept)

---

## 26. Agent Setup (inside workers)

### 26.1 Agents
- Claude Code (`claude`), OpenAI Codex (`codex`) and Google Antigravity (`agy`) are installed in the worker image; each agent is a directory `/opt/agentor/agents/<id>/` with a manifest `agent.json` (`id`, `displayName`, `command`, `versionCommand`, `persist`, `skillsDir`, `legacyInstructionFiles`, `env`, `setupTimeout`), `install.sh` and `setup.sh` — on the worker side adding an agent means adding a directory; the orchestrator needs one entry in `AGENTS` (`agent-config.ts`: API domains for the firewall, the OAuth credential file — credential mounts, mountpoints and export exclusions derive from it)
- Each agent's installer runs in its own image layer, so one broken upstream installer cannot break the others
- Agent state persists in the agent-data volume: every manifest `persist` path (`~/.claude`, `~/.claude.json` stored as `~/.claude/.claude.json`, `~/.codex`, `~/.agents`, `~/.gemini`) plus `~/.vscode` and `~/.ssh/known_hosts` is symlinked into `~/.agent-data` (home-side parent directories are created, so nested paths work; one entry that fails is a warning, the phase is critical only when the volume itself is not writable); an older `~/.claude.json` layout is migrated automatically with the user's keys kept; `CLAUDE_CONFIG_DIR=~/.claude`
- Every boot runs each installed agent's `setup.sh` with its own timeout (60 s; claude 90 s); a failure or a missing CLI never aborts the boot; a repeat boot changes nothing (idempotent)
- **Merge semantics**: agent config defaults are merged **under** the user's values (claude settings / onboarding), codex `config.toml` is never rewritten (missing tables are appended), agy keeps its existing settings — user changes always win
- **Legacy cleanup** (once per agent-data volume) removes only the four built-in capability skills (`agentor-port-mapping`, `agentor-domain-mapping`, `agentor-usage`, `agentor-tmux`); skills generated from users' own capabilities stay
- Antigravity: `/workspace` is added to `trustedWorkspaces`; `modelProvider: "gemini"` is set when the user has a `GEMINI_API_KEY` but no OAuth login and dropped again when the key goes away; onboarding is left to the user

### 26.2 Default MCP servers
- Playwright MCP (`@playwright/mcp@latest`) and Chrome DevTools MCP (`chrome-devtools-mcp@latest`) are seeded **once** per agent (a marker in `~/.agent-data/.agentor/seeded/`), so a server the user deleted does not come back; the user's own entries are kept
- Claude: `~/.claude.json` `mcpServers` (user scope); Codex: `~/.codex/config.toml` `[mcp_servers.*]`; Antigravity: `~/.gemini/config/mcp_config.json`
- Playwright browsers live at `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`), visible to the agent user

### 26.3 Agentor MCP server registration (by platform access)
- At every boot the MCP server `agentor` → `$ORCHESTRATOR_URL/api/worker-self/mcp?token=<worker token>` (streamable HTTP, no OAuth; the token is in the URL because some CLIs cannot send headers — redacted as `?token=***` in logs and exports, re-registered after a rebuild mints a new token) is **added** to every agent when the environment's platform access is `owner`, and **removed** otherwise — via each CLI's own command (`claude mcp add --transport http -s user agentor …`, `codex mcp add agentor --url …`, `agy mcp add --type http agentor …`), only when the entry differs; when `codex mcp remove` fails, the table is removed from `config.toml` directly (a `.agentor-bak` copy kept, written only when the result parses and equals the original minus that table)
- `claude mcp list` reports it connected; `codex mcp list` shows `Auth: Unsupported`; codex's OAuth discovery probes for it get 404 (§31.3)

### 26.4 Platform skill
- Every boot installs / refreshes `<skillsDir>/agentor/SKILL.md` (claude `~/.claude/skills`, codex `~/.agents/skills`, antigravity `~/.gemini/config/skills`) from `GET /api/worker-self/platform-guide` (§30.6); on fetch failure the previous copy is kept

---

## 27. Git Identity, Credentials & SSH

### 27.1 Per-User Git Config
- A worker's `git config --global user.name` / `user.email` are the **owning user's** profile, resolved live at build time from `userId` and passed in the `WORKER` JSON (`gitName`, `gitEmail`) — NOT stored on the worker and never exposed by the API
- Survives rebuild and archive/unarchive (re-resolved), always reflects the current profile
- No git wrapper — `git` is `/usr/bin/git`; agents add `Co-authored-by` trailers themselves

### 27.2 Git Provider Auth in Workers
- `WORKER.gitProviders: [{ id, type, url, tokenEnvVar, containerRegistry? }]` lists every configured provider
- For each enabled provider whose token variable is set, the boot configures HTTPS credentials: GitHub via `gh auth git-credential` (+ `GH_TOKEN`); GitLab via a credential helper answering `username=oauth2` + `password=$<TOKEN_VAR>` at use time — **the token is never written to `~/.gitconfig`**. Clone, pull and push work; for these token-authenticated providers `git@<host>:` remotes are rewritten to HTTPS (`url.<url>/.insteadOf`)
- Providers **without** a token this boot get no rewrite (an earlier boot's rewrite is removed; a user's own `insteadOf` entries are kept), so their `git@<host>:` remotes use the worker's attached SSH keys (§32.3)
- `glab` is configured per GitLab host (token, API protocol, HTTPS git protocol, `api_host` for ports / relative roots, a bare-host alias for hosts with a port); `env -u GITLAB_TOKEN glab …` for self-managed hosts when a gitlab.com token is also set
- Repo cloning (at **every** start into `/workspace/<name>` when that directory is missing; the list itself comes from the baked `WORKER` JSON, so list changes apply on rebuild): `gh repo clone` for GitHub with a token, `git clone` otherwise (public repos clone anonymously); full clone URLs used as-is; optional branch checked out; `GIT_TERMINAL_PROMPT=0` and batch-mode ssh, so a repo that needs missing credentials fails (logged with `[repos:<name>]`, marked on the loading screen) instead of blocking the boot; clones time out after `AGENTOR_CLONE_TIMEOUT` (default 900 s)
- With Docker-in-Docker the inner daemon logs into each enabled provider's registry the user has a token for
- Restricted network modes (all but `full` / `block-all`) allowlist every provider's hosts

### 27.3 Git Provider Access per Environment
- An environment's `enabledGitProviderIds` decides which providers' credentials its workers get; for every provider it does not enable:
  - its token variable (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITLAB_<NAME>_TOKEN`) is withheld from the account env vars **and** dropped from the environment's own env vars; so are the CLI variables of its type (`GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`; `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`) as soon as one provider of the type is withheld; an enabled provider's own token variable never is
  - git has no credential helper for its host, gh / glab are not signed in, DinD does not log into its registry
  - credentials an earlier boot left behind (helper, gh `hosts.yml` / glab `config.yml`, registry login, our insteadOf rewrite — e.g. from a restored rootfs) are removed on every start; enabled GitLab hosts are configured again right after
  - public repositories still clone; private ones fail; the git identity is still set
- `ENVIRONMENT.enabledGitProviderIds` inside the worker is the resolved list (never null)
- Applies on create / rebuild / unarchive / import
- The withholding only holds together with platform access `none` or `self`: an `owner` worker cannot read the account routes (§31.2), but it acts as the user and could, e.g., create a worker on an environment that enables the provider (documented in the environment schema and docs/environments.md)

### 27.4 Git commit signing with SSH keys
- When a worker has a signing key (§32), every commit and tag made in it is signed: `gpg.format ssh`, `user.signingkey /run/agentor/ssh/<name>`, `commit.gpgsign true`, `tag.gpgsign true`, `gpg.ssh.allowedSignersFile ~/.ssh/allowed_signers` (managed block `<email> <pubkey>`), so `git log --show-signature` verifies ("Good signature")
- Without a signing key (or when the key file is missing, e.g. the key fetch failed at boot) those settings are unset — but only when they point into `/run/agentor/ssh` (a user's own signing setup stays); unsigned commits then work

---

## 28. Worker Export / Import

### 28.1 Export
- More actions → **Export worker** (running or stopped workers) downloads `<displayName>-worker-export.tar` via `GET /api/containers/:id/export`. Where the browser has a save dialog the response streams straight into the chosen file (spinner + "Exporting…" on the card, then the toast "Export saved"); elsewhere the browser's download manager streams it after the toast "Export started" (bundles are never held in memory); failures show "Export failed"
- Bundle: `manifest.json` + `workspace.tar.gz` + `agents.tar.gz`, and with `includeRootfs` (default `true`) `rootfs.tar.gz` (a `docker export`, gzipped)
- The manifest embeds the worker's own config (displayName, repos, mounts, setupScript, initScript), the **full environment definition** (incl. initScript and platformAccess) and the worker's port + domain mappings. Not exported (not portable): `sshKeyIds`, `gitSigningKeyId`, `sortOrder`
- Secrets that are not portable are left out (one list, `EXPORT_SECRET_PATHS`): from `agents.tar.gz` every agent's OAuth credential file, `.vscode/cli` (the VS Code tunnel login) and `.agentor/ssh-host-keys` (the SSH app's host keys); the agents' MCP configs are redacted (the worker token in the `agentor` URL becomes `***`); the rootfs omits `run/agentor` (memory-only secrets such as SSH keys), `opt/agentor` (the image's own scripts), `tmp`, `home/agent/.agent-credentials` (the shared-login mountpoint), and the gh / glab / Docker credential stores of `agent` and `root` (`.config/gh`, `.config/glab-cli`, `.docker/config.json`); file capabilities (e.g. `ping`'s `cap_net_raw`) survive
- A client that disconnects aborts the export (incl. the `docker export`); temp files never pile up
- Validation: 401 / 403 / 404; the worker must be running or stopped
- `x-mcp: false` — not an MCP tool; not available to workers (§31.2)

### 28.2 Import
- New Worker modal → **Import from bundle** tab (§6.1): description, an "Export bundle" drop zone (`role="button"` "Choose an export bundle", hidden input `data-testid="import-file"` — use `setInputFiles`, it is not visible), an optional "Display name" (`data-testid="import-name"`, placeholder "Defaults to the exported worker's name"), and **Import** (`data-testid="import-submit"`, disabled until a file is chosen)
- Progress (`data-testid="import-progress"`): an upload bar with "Uploading… N% (x of y)", then "Upload complete — restoring the worker. This can take a few minutes for large bundles."; **Cancel upload** aborts ("Import cancelled."); errors `data-testid="import-error"` (`role="alert"`); the modal cannot be dismissed while importing
- The bundle streams as the raw request body to `POST /api/containers/import` (`?displayName=` overrides the label) and becomes a **brand-new worker** (fresh UUID, appended to the order); on success the modal closes and the worker's terminal opens
- The bundle is validated before anything is created: settings, mounts, scripts and the embedded environment go through the create routes' parsers (an invalid memory limit, a `#` in `allowedDomains`, a reserved env var name, … → 400); repos on git providers this server lacks are dropped (logged); bundle mounts are dropped (logged) unless the importer may set host mounts; Docker-in-Docker is coerced off for a regular user unless `ALLOW_USER_DOCKER=true`
- Restore: resolve/create the environment (built-in reused; a same-named own environment reused; otherwise recreated, with legacy fields stripped and `platformAccess` normalized) → derive the image → create the container stopped → restore workspace + agent data → start → recreate mappings with the create routes' validation, the reserved-port / reserved-host checks and a strict Traefik apply (all at once, then one at a time; invalid, conflicting, unbindable or unknown-base-domain mappings are skipped and logged), so a bad bundle mapping never blocks mapping changes for anyone
- A failed import removes everything it created (environment, images, container, volumes, record)
- **Rootfs import derivation**: `rootfs.tar.gz` is imported as `agentor-import-<id>:base`; the worker runs `agentor-import-<id>:latest`, derived from it by copying in the current `/opt/agentor` and running its install hooks, with the worker image's config (entrypoint, env, user, workdir, healthcheck) — so even old exports boot with today's scripts. Rebuild / unarchive re-derive whenever the worker image changed (reuse otherwise); workers imported before this change get their raw image re-tagged as `:base` first; permanent delete removes both tags; a failed import falls back to the standard worker image. Each re-derive leaves the previous derived image dangling until "Prune dangling images". Tools missing from a very old rootfs stay missing (the boot tolerates a missing `ss`)
- `importedImage` on the worker record keeps the link across rebuild/unarchive
- Errors: 400 for an invalid bundle; disk, Docker and store failures keep their status or become 500; 401 unauthenticated; `x-mcp: false`; not available to workers

---

## 29. MCP Server

### 29.1 Endpoint & protocol
- MCP server at `<public URL>/mcp` (Streamable HTTP; stateless, 2025-era and 2026-07-28 revisions; GET/DELETE → 405); enabled unless `MCP_ENABLED=false`, disabled automatically (404, reason in System Settings) when the public URL is plain http on a non-loopback host
- Server info `agentor`; the initialize result carries **instructions** (also the resource `agentor://guide`, `text/markdown`) explaining workers and their settings tiers (live / next start / rebuild), worker order (`reorder_containers`), setup and init scripts, environments (incl. platform access and git provider access), SSH keys, mappings, apps, archive vs delete, git providers, account and Rex — referencing only tools that exist. There are no capabilities, instructions or init-script presets

### 29.2 Authorization (OAuth 2.1)
- Unauthenticated requests → 401 with `WWW-Authenticate: Bearer resource_metadata="<public URL>/.well-known/oauth-protected-resource/mcp", scope="agentor"`
- Protected-resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource`; authorization-server metadata (RFC 8414) at `/.well-known/oauth-authorization-server/api/auth` (and `/api/auth/.well-known/…`)
- Discovery documents for resources under `/api/worker-self/` answer **404** (the worker MCP endpoint has no OAuth)
- Clients register via DCR (`POST /api/auth/oauth2/register`; loopback-only redirect URIs → native app) or CIMD
- Users sign in on `/login` and approve on `/oauth/consent` (§0.13); access tokens are JWTs bound to the MCP resource with scope `agentor`; `offline_access` adds refresh tokens
- Every MCP request re-checks the user (deleted / banned → 401) and the consent (revoked → 401)

### 29.3 Tools
- Generated at runtime from the REST API's OpenAPI spec: one tool per documented route (`snake_case(operationId)`) — ~90 tools for an admin, e.g. `create_container`, `update_container_settings`, `reorder_containers`, `rebuild_container` (with `async`), `exec_command`, `send_tmux_keys`, `capture_tmux_window`, `get_desktop_screenshot`, `send_desktop_input`, `upload_to_workspace`, `download_workspace`, `list_environments`, `update_environment`, `reset_environment` (admin), `list_account_ssh_keys`, `create_account_ssh_key`, `rename_account_ssh_key`, `delete_account_ssh_key`, `get_account_rex`, `update_account_rex`, `list_git_repos`, `list_users`, …
- No capability / instruction / init-script tools
- Excluded: worker-self, setup, health and internal routes (proxies, WebSockets, `/api/rex-gateway/windows`), and `x-mcp: false` routes (own-password set/remove, worker export/import)
- Admin-only routes (`x-admin-only`) are hidden from regular users' tool lists
- Input schemas from path + query + JSON body; descriptions = summary + description; annotations from the HTTP method; schema violations rejected before the route runs
- Execution: re-dispatched over loopback HTTP (`node:http`, no client-side timeout — calls longer than 300 s, e.g. a 600 s `exec_command`, complete) to the REST route as the calling user (single-use internal capability); the MCP request's cancellation aborts the route call
- Results: JSON → text; `text/*` → text; images → image content; other binaries → blob resource; bodies over 16 MiB are abandoned while streaming and reported as an error; route errors → `HTTP <status>: <message>`
- The worker-scoped MCP endpoint for agents inside workers is §31.4

---

## 30. Worker Boot & Runtime

### 30.1 Image layout
- Ubuntu 24.04 worker image with Node 26 LTS; everything Agentor-owned lives in `/opt/agentor` (`bin/`, `lib/`, `boot.d/`, `agents/`, `apps/`, `rex-gateway/`, `tmux.conf`, loading screen), copied as the last image layers; `agentor` is on PATH (`/usr/local/bin/agentor`)
- `ENTRYPOINT /opt/agentor/bin/boot`; `HEALTHCHECK tmux has-session -t main`
- Includes `iproute2` (`ss`), `psmisc`, the Rex binary (used only by the gateway), passwordless sudo for `agent` via `/etc/sudoers.d/agent`

### 30.2 Boot phases
- The boot runs `/opt/agentor/boot.d/NN-*.sh` in order, each in its own bash process under a timeout (0 = none) with stdin `/dev/null`; a failure or timeout marks the phase `warn` and the boot continues — only the critical phases (tmux, agent data when the volume is not writable) abort it; a phase file that cannot even be sourced runs as a plain step named after its file and is marked `warn` instead of stopping the loop (so a malformed tunable never skips the setup and launch phases while the boot still reports ready)
- Tunables (`AGENTOR_SETUP_TIMEOUT`, `AGENTOR_CLONE_TIMEOUT`, `AGENTOR_DOCKER_TIMEOUT`, `AGENTOR_SETTINGS_ATTEMPTS`, `AGENTOR_SETTINGS_TIMEOUT`, `AGENTOR_API_TIMEOUT`) accept surrounding blanks and one pair of quotes; any other non-number falls back to the default with a warning; `0` means no limit for the setup, clone and docker timeouts

  | Phase | Label | Timeout |
  |---|---|---|
  | tmux | Terminal session (hidden, critical) | 15 s |
  | agent-data | Agent data (critical) | 180 s |
  | env | Environment | 15 s |
  | config | Worker settings | attempts × (timeout + 5) + 15 s (93 s by default) |
  | ssh-keys | SSH keys | 30 s |
  | agents | Agent setup | 300 s |
  | docker | Docker daemon (waits until the Docker API answers, not just until its socket exists — a Docker data volume with many containers takes minutes; registry logins 20 s each) | `AGENTOR_DOCKER_TIMEOUT` (180 s) + 60 s |
  | display | Display stack (websockify on 127.0.0.1:6081 + service gate on 6080, x11vnc localhost only) | 30 s |
  | editor | Code editor (code-server on 127.0.0.1:8444 + service gate on 8443) | 30 s |
  | git | Git configuration | 60 s |
  | repos | Repositories | `AGENTOR_CLONE_TIMEOUT` (900 s) |
  | firewall | Network firewall | 30 s |
  | setup | Setup scripts | 2 × `AGENTOR_SETUP_TIMEOUT` + 60 s |
  | launch | Launch (after READY) | 30 s |

- The animated loading screen in tmux window 0 shows 12 phases (`TOTAL|12`) with millisecond timings, then is replaced by the init window
- `/run/agentor/boot-status.json`: `{ state: booting | ready | failed, startedAt, readyAt, settingsSource: live | baked, log, phases: [{ id, label, status, kind, critical, exitCode, durationMs }] }`; `agentor status [--json]` prints it
- Logs: `/var/log/agentor/boot.log` (previous boot `boot.prev.log`), `setup-environment.log`, `setup-worker.log`, daemon logs (size-capped); boot output also goes to the container log
- `docker stop` ends a worker quickly (no stuck PID 1)
- **Service gate** (`/opt/agentor/bin/service-gate`, dependency-free Node, supervised daemons `editor-gate` / `desktop-gate`): code-server and noVNC listen on loopback only; the gate on 8443 / 6080 forwards HTTP and WebSocket upgrades (streamed) only with the container's worker token in `X-Agentor-Worker-Token` (stripped before forwarding) and answers 403 otherwise — so other workers on the shared Docker network cannot open this worker's editor or desktop; without a token it refuses everything
- tmux forces `base-index 0`, `pane-base-index 0` and `renumber-windows off` after the user's `~/.tmux.conf`, and the tmux phase moves the first window back to index 0, so window 0 (`main`) and its protection (§24.3) survive a user's `base-index 1`

### 30.3 Live settings & fallback
- The config phase fetches `GET /api/worker-self/settings` (up to 6 attempts, ~15 s) and uses the **live** setup / init scripts, exposed APIs and platform access; if the orchestrator is unreachable it falls back to the scripts baked into the `ENVIRONMENT` / `WORKER` JSON, marks the phase `warn` and records `settingsSource: baked`
- Thanks to the stopped-create-then-start sequence (§24.2) the first fetch succeeds right after create, restart, rebuild, unarchive and import
- `environment` in the live settings is the environment the worker **runs** (its built one; a switched `environmentId` waits for the rebuild)
- Repos are cloned from the baked `WORKER` JSON (list changes apply on rebuild; a missing repo directory is cloned again at every start)

### 30.4 Setup scripts & init windows
- **Setup** (after the firewall, so under the network policy): the environment's `setupScript`, then the worker's; each runs as `agent` (passwordless sudo) in `/workspace` via `run-script` (memfd, no temp file), with stdin `/dev/null`, killed after `AGENTOR_SETUP_TIMEOUT` (default 1800 s; exit 124 "timed out"; 0 = no limit); output goes prefixed `[setup:environment]` / `[setup:worker]` to the container log and raw (between `=== … start` / `=== exit N` lines) to `/var/log/agentor/setup-<kind>.log`; when the supervisor is interrupted or killed (SIGINT / SIGTERM / SIGHUP) the script's process group is ended too (SIGKILL after 5 s); a failing script marks the phase `warn` and the next script still runs; background processes a script starts survive it
- **Init**: tmux session `main`; window 0 is named `main` and runs the environment's `initScript` if set, else the worker's, else a plain shell; when both are set the worker's runs in window 1 named `init`
- Init windows carry the tmux option `@agentor-init` = `environment` | `worker` | `shell` and their own pane-died hook: when the script exits a clean `bash` replaces it (the script is not re-run until the next start); ordinary windows close when their process exits
- Window 0 can never be renamed or closed through the API (§24.3)
- Scripts apply at every container start: a restart or rebuild picks up edited scripts without `pendingRebuild`

### 30.5 Environment in every shell
- Phases export `WORKER_ID`, `EXPOSE_*`, `AGENTOR_PLATFORM_ACCESS`, the agent manifests' env (e.g. `CLAUDE_CONFIG_DIR`), the environment's `envVars` (values literal) and `GH_TOKEN` (when GitHub is authenticated) into `/run/agentor/env.sh` (0600)
- Loaded by `/etc/profile.d/agentor.sh`, `BASH_ENV`, the first line of `/etc/bash.bashrc` and the tmux global environment — so tmux windows, `docker exec … bash -c`, `sh -lc`, interactive bash and SSH-app logins / commands all see the same variables (plain `sh -c` under `docker exec` does not). tmux shells and init windows load `env.sh` themselves too, so variables too large for tmux's environment (≈16 KB) still arrive; daemons never inherit the boot runner's internals
- Environment `envVars` lines with names the boot depends on (`PHASE_*`, internal `AGENTOR_*`, `AGENT_*`, `ENVIRONMENT`, `WORKER`, `ORCHESTRATOR_URL`, `EXPOSE_*`, `BASH_ENV`, `ENV`, `IFS`, `TMUX*`, …) are skipped with a warning and the env phase shows `warn` (the API already refuses them, §24.7)

### 30.6 Platform guide (skill `agentor`)
- One hardcoded guide (`orchestrator/server/platform/agentor-skill.md`, YAML frontmatter `name: agentor` with broad trigger text), served by `GET /api/worker-self/platform-guide` with the calling worker's display name, id, environment, platform access, exposed APIs and orchestrator URL filled in; `agentor guide` prints it
- Sections: what Agentor is; this worker; what survives what — persist your project (only `/workspace` and agent data survive a rebuild → install everything else in the worker's setup script, start servers in its init script, idempotent and non-interactive, test with `agentor setup run`, prove with `agentor rebuild`); reconfigure this worker (platform access levels); the platform as the user (`owner`: `agentor api`, worker MCP); worker-self API; port mappings; domain mappings; tmux; git, credentials, SSH keys; apps, remote access, Rex; env vars, firewall, Docker; usage limits; troubleshooting
- Installed as `<skillsDir>/agentor/SKILL.md` for every agent at every boot (§26.4)
- **One-time legacy cleanup** per agent-data volume (marker `legacy-platform-content-v1`): the four built-in capability skill directories (`<skillsDir>/agentor-{port-mapping,domain-mapping,usage,tmux}`) are deleted — skills generated from users' own capabilities stay; generated instruction files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`) whose first line is `platform-guide` followed by a `====` line are renamed to `<file>.agentor-legacy`; any other user content (own skills, own instruction files) is left untouched

### 30.7 `agentor` CLI
- A thin client over `/api/worker-self/*` (no login — the orchestrator identifies the worker by its address plus the worker token, which the CLI sends as `X-Agentor-Worker-Token` on every call); `agentor --help` and `agentor <command> --help`
- Commands: `info`, `status [--json]`, `settings [get]`, `settings patch JSON|@FILE|-`, `rebuild`, `restart`, `setup show|set|edit|clear|run [worker|environment|all]`, `init show|set|edit|clear|restart [worker|environment] [--force]`, `guide`, `env show|list|use ID`, `ssh-keys sync|list`, `ports list|add|rm` (`--type localhost|external`), `domains list|add|rm|status` (`--base-domain`, `--protocol`, `--path`, `--wildcard`, `--auth USER:PASSWORD`), `usage [refresh]`, `api METHOD PATH [JSON|@FILE|-]`, `mcp-url`
- Help ends with the current platform access and what each level allows (none: read-only; self: + own settings and scripts, rebuild, restart; owner: + the whole platform as the user)
- `setup run` runs the setup scripts now like a start does; `init restart` (re)starts an init script in its window — without an init window it takes over window 0 only while that is an idle shell, otherwise it opens a new `init` window — and refuses to restart the window it runs in (checked before anything is changed) unless `--force`; `setup|init show` fall back to this boot's settings copy (with a note) when the orchestrator is unreachable
- `env use` = `PATCH /settings {environmentId}` (applies on the next rebuild; until then the old environment stays in force); `env show` shows the environment the worker runs; `settings patch` with `repos` replaces the whole list (help says to send the current entries back with the change); `api` goes through the platform proxy (path with or without `/api`; gives up after 900 s, `AGENTOR_API_TIMEOUT` changes it)
- 403 errors explain which environment setting is missing (expose flag, `self`, `owner`, or a deleted environment); exit codes: 1 on errors, 2 on usage errors (unknown commands, an option without its value such as `agentor ports add --type`)

---

## 31. Platform Access & Worker Self-Control

### 31.1 Platform access levels
- Set per environment (`platformAccess`, §7.2 / §24.7) and enforced **live** on every worker-self call from the environment the worker **runs** — the one its container was built with: editing that environment's level applies at once (the baked env vars and agent MCP config follow on the next start), while switching the worker to another environment applies only on its rebuild:
  - **`none`** — read-only: `/info`, `/settings`, `/platform-guide`, `/ssh-keys`, status routes, and the port / domain / usage routes its environment exposes
  - **`self`** — + change its own `displayName`, `setupScript`, `initScript`, `repos` (`PATCH /settings`), `POST /rebuild`, `POST /restart`
  - **`owner`** — + `environmentId` changes (the default or the owner's own) and the whole platform as the owner (role `user`) through the platform proxy and the worker MCP endpoint; the agents get the `agentor` MCP server. `owner` is the owner's full power minus §31.2 — it can create workers on any of the owner's environments, so git provider withholding, the network policy and the Expose APIs flags constrain only `none` / `self` workers
- A worker whose built environment was deleted (force delete, §24.7) runs the default environment until its rebuild; a worker whose **assigned** environment is missing without running an existing one gets `none` (fail closed); its `/settings` reports `worker.environmentMissing: true` and scripts / exposed APIs come from the default environment
- Old environments without `platformAccess` migrate to `self` when they withhold every git provider or block the network (`block` / `block-all`), else `owner` (§24.7)
- Exposed APIs (`exposeApis`) gate the worker-self port-mapping, domain-mapping and usage routes at every level (403 naming the environment and flag when disabled); an `owner` worker reaches the same data through the platform proxy regardless
- 403 messages name the environment setting: "… needs platform access 'self', but this worker's environment "<name>" grants 'none'. The user can change it in the dashboard: Environments > <name> > Platform access."

### 31.2 Worker policy (what workers may call)
- Calls from inside a worker (platform proxy, worker MCP tools) act as the owner with the role `user` and are checked centrally in the `/api` auth middleware; denied (403 "not available to workers"): `/api/worker-self/**`, `/api/auth/**`, `/api/setup/**`, `/api/account/**`, `/api/users/**`, `/api/rex-gateway/**`, `/api/containers/import`, `/api/containers/:id/export`, and methods other than GET / HEAD / POST / PUT / PATCH / DELETE / OPTIONS
- Paths are normalized before matching (percent-decoded, lower-cased, dot segments refused, duplicate / trailing slashes removed), so tricks like `%61ccount`, `%2e%2e`, `..%2f`, `//` or upper case cannot slip past
- Workers cannot set host bind mounts or attach SSH keys through any route (§24.2), so a worker cannot escape via mounts or read keys it was not given; Docker-in-Docker follows the regular-user rule (`ALLOW_USER_DOCKER`), also for an admin's worker
- Admin-only routes refuse (role `user`)

### 31.3 Worker-self routes (`/api/worker-self/*`)
- Public to the session middleware; each route identifies the calling worker by its **source IP** on the Docker network **and its worker token** (`requireWorkerSelf`): unknown IP (e.g. from the host) → 401; the container's token (`AGENTOR_WORKER_TOKEN`, 32 random bytes minted at every container creation — create, rebuild, unarchive, import — never persisted, logged or returned by any API) is required as `X-Agentor-Worker-Token` or `Authorization: Bearer` (the worker MCP endpoint also accepts `?token=`; elsewhere a query token is ignored) — missing / wrong / another worker's token → 401 "worker token missing or invalid"; a container created before worker tokens is accepted by address alone (one warning) until rebuilt; a container without a worker record (owner deleted) → 401; worker not running → 409; the IP cache is refreshed after every container start
- The `agentor` CLI, the boot's settings / guide / SSH-key fetches and the agents' MCP registration send the token automatically; `AGENTOR_WORKER_TOKEN` is a reserved env var name
- **Browser requests are refused** on every route (403): any `Origin` or `Sec-Fetch-Site` header, or a `Host` other than `agentor-orchestrator`, `localhost` or an IP literal (defeats CSRF and DNS rebinding from pages open in the worker's browser); the agentor CLI, curl and MCP clients are unaffected
- Never MCP tools (tag `Worker Self`)

  | Route | Gate | Behaviour |
  |---|---|---|
  | `GET /info` | — | `{ workerId, containerName, userId, status, displayName, environmentId, environmentName, platformAccess, exposeApis }` — the environment the worker runs |
  | `GET /settings` | — | `{ worker: { id, displayName, environmentId (assigned), environmentMissing?, setupScript, initScript, repos, sshKeyIds, gitSigningKeyId, pendingRebuild }, environment: { id, name, builtIn, setupScript, initScript, platformAccess, exposeApis, networkMode, dockerEnabled } }` — `environment` is the one the worker runs (it differs from `worker.environmentId` while a switch waits for the rebuild) |
  | `PATCH /settings` | `self` | `displayName` (live), `setupScript` / `initScript` (next start), `repos` (rebuild; replaces the list); `environmentId` needs `owner` + the default or an owner's environment (applies on rebuild; switching back clears `pendingRebuild`); mounts / SSH keys → 403; same validation as the dashboard; returns the GET shape |
  | `POST /rebuild` | `self` | 202 `{ accepted, action, workerId }`, rebuild starts ~0.5 s later (the response reaches the worker first); 409 when a rebuild is already running |
  | `POST /restart` | `self` | 202, restart ~0.5 s later |
  | `GET /platform-guide` | — | `text/markdown` guide with placeholders filled (§30.6) |
  | `GET /ssh-keys` | — | `{ keys: [{ id, name, publicKey, privateKey }], gitSigningKeyId }` for the keys attached to the calling worker (unresolvable ids skipped) |
  | `ALL /platform/**` | `owner` | platform proxy (below) |
  | `POST /mcp` | `owner` | worker MCP endpoint (§31.4); GET / DELETE → 405 |
  | `GET /port-mapper/status`, `GET /domain-mapper/status` | — | counts of the **caller's own** mappings only (+ base domain config for domains) |
  | `GET/POST /port-mappings`, `DELETE /port-mappings/:port` | `exposeApis.portMappings` | caller-scoped CRUD; `workerId` body fields ignored; deleting another worker's mapping → 403; duplicate port → 409; garbage port → 400; reserved 80/443 and unbindable ports → 409 (transactional) |
  | `GET/POST /domain-mappings`, `POST /domain-mappings/batch`, `DELETE /domain-mappings/:id` | `exposeApis.domainMappings` | caller-scoped CRUD, same validation as `/api/domain-mappings` |
  | `GET /usage`, `POST /usage/refresh` | `exposeApis.usage` | the owner's usage |
  | any other path | — | 404 JSON (`workerSelfNotFound`) |

- **Platform proxy** (`/api/worker-self/platform/<path>` → `/api/<path>`, a leading `api/` accepted): executed as the owner (role `user`) via loopback with a single-use internal capability; only `Content-Type`, `Accept` and `Content-Length` request headers are forwarded (forged cookies / internal-auth headers are dropped); bodies stream both ways with backpressure; status, content-length and content-encoding pass through; `set-cookie` and hop-by-hop headers are stripped; the upstream call is aborted when the client disconnects; no client-side timeout (calls longer than 300 s work); the worker policy (§31.2) is checked before dispatch; non-GET calls are logged
- `/.well-known/<document>/api/worker-self/**` → 404 (no OAuth discovery for worker endpoints; prevents MCP clients from attempting OAuth)

### 31.4 Worker MCP endpoint
- `POST /api/worker-self/mcp` — stateless Streamable HTTP, no OAuth (source IP + worker token — header or `?token=`), requires `owner`, independent of `MCP_ENABLED`
- Same tool generation as `/mcp`, bound to the owner with role `user` and filtered by the worker policy (~60 tools: no account, user, auth, setup, worker-self or export/import tools)
- Instructions are prefixed with "# You are running inside an Agentor worker" naming the worker id, display name, container and owner, warning that rebuilding / stopping / deleting its own worker ends the session (prefer `agentor rebuild` or the async rebuild), pointing at the `agentor` skill, listing what is not available from inside a worker (account tools, attaching SSH keys or host mounts, export / import — the "SSH and signed commits" workflow is the user's) and that an environment switch applies on rebuild
- Tool calls run like OAuth MCP calls (loopback, 16 MiB cap, no 300 s timeout) with the worker policy enforced again in the middleware
- Registered automatically as MCP server `agentor` in every agent while access is `owner` (§26.3)

---

## 32. SSH Keys

### 32.1 Account SSH key library
- Per-user outbound key pairs, stored in `<DATA_DIR>/users/<userId>/ssh-keys.json` (mode 0600, never bind-mounted); private keys are never returned by any account route; admins see only their own keys
- **Account → SSH → SSH keys** (`data-testid="ssh-keys-section"`): "Key pairs your workers use to sign git commits and to connect to other servers over SSH. …"
  - **Generate key** (`ssh-key-generate`) → form (`ssh-key-form`) "Generate an Ed25519 key" with Name (`ssh-key-name-input`; help "Letters, digits, '.', '_' and '-'. Workers see the key as /run/agentor/ssh/<name>.") → **Generate** (`ssh-key-submit`) → a success panel (`ssh-key-generated`, `role="status"`) 'Key "<name>" generated' with the public key (`ssh-key-new-public`, select-all) + **Copy**, the hint to add it to GitHub / GitLab (authentication and/or signing key) or a server's `authorized_keys`, and Dismiss
  - **Import key** (`ssh-key-import`) → "Import an existing key" with Name, Private key (`ssh-key-private-input`; "Unencrypted OpenSSH or PEM key (Ed25519, ECDSA or RSA). Passphrase-protected keys are not supported.") and optional Public key (`ssh-key-public-input`; must belong to the private key) → **Import**
  - Form errors `ssh-key-error` (`role="alert"`); Cancel closes the form
  - Empty state `ssh-keys-empty` "No SSH keys yet"; load errors with Retry
  - Rows (`ssh-key-row`, `data-ssh-key-name`): name, type, fingerprint (`ssh-key-fingerprint`, `SHA256:…`), creation date; buttons "Copy public key of <name>", "Show/Hide public key of <name>" (reveals `ssh-key-public`), "Rename <name>" (inline input `ssh-key-rename-input` "New name for <name>" + Save / Cancel, inline error), "Delete <name>" → confirm 'Delete SSH key "<name>"?' ("It is detached from every worker that uses it and removed from running workers right away. …") → **Delete**; notices (`role="status"`) such as 'Deleted "<name>"'
  - Copy falls back to the toast "Copy failed — select the key and copy it manually"
- API (tag Account; MCP tools):
  - `GET /api/account/ssh-keys` (`listAccountSshKeys`) → `SshKey[]` oldest first: `{ id, userId, name, publicKey, fingerprint, keyType, createdAt, updatedAt }`
  - `POST /api/account/ssh-keys` (`createAccountSshKey`) `{ name, privateKey?, publicKey? }` → 201. Without `privateKey`: a new **Ed25519** key (OpenSSH `openssh-key-v1`, verifiable with `ssh-keygen -y` / `-l` / `-Y sign`). With `privateKey`: import of unencrypted OpenSSH keys (any type; RSA / ECDSA / Ed25519 checked for consistency) and PEM / PKCS#8 RSA, ECDSA (P-256/384/521) and Ed25519 keys (stored as OpenSSH; fingerprints match `ssh-keygen`); CRLF accepted
  - 400: invalid name (1–64 of `A-Za-z0-9._-`, not starting with `.`, not ending in `.pub`), passphrase-protected key ("passphrase-protected keys are not supported"), a `.pub` pasted as private key, corrupt / truncated / unsupported key (x25519, PEM DSA, RSA < 1024 bits), `publicKey` mismatch or `publicKey` without `privateKey`; 409: duplicate name (case-insensitive)
  - Public key line format: `<type> <base64> agentor:<name>`
  - `PATCH /api/account/ssh-keys/:id` (`renameAccountSshKey`) `{ name }` → key material and fingerprint unchanged, comment follows the name; running workers with the key are re-synced (file renamed to `/run/agentor/ssh/<new name>`); 400 / 404 / 409
  - `DELETE /api/account/ssh-keys/:id` (`deleteAccountSshKey`) → first detached from every worker of the user (`sshKeyIds`, `gitSigningKeyId`, incl. archived workers; running workers remove the files immediately), then deleted; 404 for another user's / unknown key
  - Not available from inside workers (§31.2)
- The inbound public key (`/api/account/ssh-key`, §24.15a) is separate

### 32.2 Attaching keys to workers
- New Worker / Worker Settings → SSH keys: the picker (`data-testid="ssh-key-picker"`) lists the user's keys as checkbox cards in a group named "Attached SSH keys" (name, key type, fingerprint, a "signs commits" badge on the signing key); "N attached keys are not in your account (deleted, or owned by another user)." when applicable
- **Git signing key** select ("None" + the attached keys; disabled until a key is attached): "Signs every commit and tag made in the worker (gpg.format ssh). Add the key's public half to GitHub or GitLab as a signing key so commits show as verified."; unchecking the signing key also clears the selection
- No keys yet: "You have no SSH keys yet." + **Add an SSH key**; otherwise a **Manage SSH keys** link — both close the worker modal and open Account → SSH
- Loading / error states ("Couldn't load your SSH keys" with Retry)
- Saved as `sshKeyIds` / `gitSigningKeyId` (live tier, §5.3); the server accepts only the worker owner's keys and a signing key that is attached

### 32.3 Keys inside the worker
- `agentor ssh-keys sync` (boot phase `ssh-keys`, before git and repos; and via `docker exec` by the orchestrator whenever the attachment or a key name changes) fetches `/api/worker-self/ssh-keys` (the response is staged on the `/run/agentor` tmpfs, never in `/tmp`; `list` keeps only the public fields and deletes it at once) and writes `/run/agentor/ssh/<name>` (0600, owner `agent`, memory-only tmpfs) + `<name>.pub`, removing stale files
- A managed block at the end of `~/.ssh/config`: `Host *` with one `IdentityFile` per key and `StrictHostKeyChecking accept-new`; removed when no key is attached. `~/.ssh/known_hosts` is persisted in the agent data, so host keys accepted once survive rebuilds. A block whose END marker went missing loses only its stray BEGIN line (with a warning) — the rest of the file is kept
- ssh offers every key in turn, so servers with a low `MaxAuthTries` may refuse users with six or more keys; the documented workaround (guide, `agentor ssh-keys --help`) is a `Host <server>` block with `IdentityFile /run/agentor/ssh/<name>` above the managed block (`IdentitiesOnly` is deliberately not set: it would hide ssh-agent keys)
- Signing configured / unset as in §27.4; `agentor ssh-keys list` shows the attached keys (never private keys)
- `git@<host>:` remotes of providers without a token, and `ssh` to other servers, use these keys
- Keys never appear in exports (the tmpfs is excluded) and are not readable by web pages in the worker's browser (§31.3)

---

## 33. Rex Terminal Gateway

### 33.1 Gateway container
- Optional Rex server **per user** for the Rex terminal app: each of a user's workers becomes a Rex session, each tmux window a tab; users reach their server over **SSH** (one endpoint for everyone) and/or **Tailscale** (their server joins their own tailnet with Rex's built-in Tailscale) — each switched on separately
- Config (`.env.example`): `REX_GATEWAY` = `auto` (default — the container exists while at least one user has Rex access) | `off`; `REX_GATEWAY_PORT` (default `2222`, published on all interfaces); `REX_GATEWAY_HOST` (host shown to users; default: the public URL's host); `REX_GATEWAY_EGRESS` = `local` (default) | `any`; `REX_GATEWAY_SSH` = `on` (default) | `off` (no published port, no SSH access); `REX_GATEWAY_TAILSCALE` = `auto` (default) | `off`; `REX_TAILSCALE_CONTROL_URL` (empty = Tailscale, e.g. Headscale). Invalid values fail orchestrator startup
- Container `agentor-rex` (label `agentor.managed=rex` — never treated as a worker, nor routed by Traefik), image = the worker image, run as root with the gateway entrypoint and its own health check, `Init`, `no-new-privileges`, `NET_ADMIN` when egress is `local`; volume `agentor-rex-data` at `/var/lib/agentor-rex` (host keys, user homes incl. each Rex server's Tailscale login, registry); only on the network `agentor-rex-net`, which the orchestrator joins with the alias `agentor-orchestrator` (the gateway is NOT on `agentor-net`)
- Recreated when the worker image, the published port, egress mode or container spec version changes; removed when no (unbanned) user has Rex access or `REX_GATEWAY=off`; adopted (not recreated) after an orchestrator restart; the orchestrator leaves `agentor-rex-net` again when no gateway is wanted
- An orchestrator self-update creates the replacement on its primary network and connects `agentor-rex-net` afterwards, so the update works on Docker < 25 too
- Each orchestrator labels its gateway with an owner id and never touches another installation's gateway (it reports an error naming `docker rm -f agentor-rex` instead)
- Gateway logs are collected with source `rex` (§23)
- Uses Rex's official pieces where they fit: per-account **personal servers** reached over SSH, Rex's **built-in Tailscale** (`rex server tailscale on|off|rename|logout`); Rex's login server and shared server are not used (documented in docs/rex.md)

### 33.2 Accounts, SSH and Tailscale
- The gateway account is named after the user's **username** (§0.4a); the account records its owning user, so an account registered to another owner is wiped (home, processes, temp files) and created fresh instead of being inherited
- A **username change** renames the account (`rename-user`: uid, home and the Rex server's Tailscale login move along; the server restarts and the sessions are recreated); the new name logs in, the old one no longer does; a name that is an image account is reported (choose another username)
- **SSH access**: the account joins `agentor-rex-ssh`, the only group sshd admits; its `authorized_keys` is the user's inbound SSH public key (Account → SSH), kept in sync when it changes (old key refused); key-only, local forwarding only (needed for Rex's Unix-socket forward; remote forwards, X11, agent forwarding and tunnels off), `REX_AUTOSTART=0`. With SSH access off the account refuses SSH logins (empty `authorized_keys`, not in the group) — also while Tailscale keeps it alive
- **Tailscale access**: the account's Rex server starts its built-in Tailscale as device `tailscaleHostname` (default `agentor-<username>`, one DNS label) — at runtime, without a restart; Rex's state (`starting`, `needs_login` with a sign-in link, `running` with the device's address and owner) is shown in Account → Rex; a one-time auth key enrolls the device without the browser (used once, never stored); renaming changes the device name; signing out forgets the device and starts a new sign-in; only the Tailscale login that signed the device in may connect. Restarts of the server (watchdog, entrypoint, the account shell's repair) keep Tailscale on through the start flags
- Each account runs its own Rex server (restarted by a watchdog); turning the last kind of access off deletes the account and its sessions (workers and tmux windows are untouched) — locked first, its processes killed until none are left, then `userdel`, home and temp files removed; the registry entry is dropped only after that (a failure is retried); turning access on again keeps the name and issues a new internal token (the old token stops working)
- **Bans**: a banned user's Rex access counts as off — attach and gateway routes refuse (4403 / 403), the account is removed within one sync tick (15 s), and unbanning restores it while access is still on
- Egress `local`: gateway accounts can reach only Docker's DNS and the orchestrator's own address on its port — not workers, not the Docker host behind the bridge gateway, not other accounts' loopback services, not the internet (IPv6 blocked too); accounts with Tailscale access on may additionally reach public IPv4 addresses (never private, shared or reserved ranges); the orchestrator pushes its current address to the gateway, which re-applies it after a restart; worker-self routes refuse the gateway (401)
- `users/<id>/rex.json` (0600) holds `{ ssh, tailscale, tailscaleHostname, terminalMode, createWorkers, workerEnvironmentId, username, token }` (older `{ enabled }` files read as SSH access); tokens and auth keys never appear in logs; deleting a user removes their record and gateway account

### 33.3 Session / tab sync
- Agentor → Rex (every 5 s per user with Rex access plus on worker events, debounced; backoff up to 60 s on errors; a restarted Rex server triggers a full resync):
  - every non-archived worker → one session labelled with its display name, **in worker order**; reorder and rename follow within ~1 s
  - every tmux window of a running worker → one tab (block label `agentor:<workerId>:@N`, tab label = window name) attached through `agentor-attach`; new / closed windows appear / disappear within ~1–2 s
  - a stopped worker → one placeholder tab whose text follows the worker's state (stopped, starting, error, removing); restart restores the real tabs; sessions are created together with this tab, so no empty, unlabelled session is ever left behind
  - archived or deleted worker → session destroyed; unarchive brings it back; rebuild remaps the tabs to the new container
- Rex → Agentor:
  - **a session the user creates in Rex becomes a worker** (`createWorkers`, default on): named after the session's label, in the chosen environment (`workerEnvironmentId`: the default or one of the user's own), created once per session; its first tab's shell calls `POST /api/rex-gateway/sessions` and attaches to the new worker's main window (no second tab for it); another tab of the session gets a new window; a session created without tabs is adopted from its `session_created` event; sessions that existed before are never touched; with the setting off a new session stays a plain gateway shell
  - **renaming a session renames its worker** (display name; the manager's own label changes are ignored); closing a session keeps the worker (the session comes back)
  - closing a mapped tab (or a split pane) kills its tmux window (after 750 ms) — never window 0, whose tab reopens; destroying a whole session leaves the windows alone
  - a tab whose attach program **exited** (Rex reports `child_exited` first) is not a user close: its tmux window stays and the tab is reopened (backing off 2 s → 60 s if it keeps exiting); dead tabs are found and replaced, also after a restart or an event-stream gap
  - when a worker's windows cannot be listed (exec error, timeout) its tabs are left alone and kills / renames are retried, instead of treating it as "no windows"
  - renaming a tab renames the tmux window (sanitized to `[A-Za-z0-9_-]`)
  - moving a session reorders the workers (the user's sessions trade global positions, §24.2); a move the user makes right after a dashboard reorder is kept (the manager's own moves are recognised by their session + target pair)
  - **user-opened tabs / splits** in a worker's session: the account shell calls `POST /api/rex-gateway/windows` `{ workerId, blockId }` (Bearer token, gateway source address; 401 bad token, 403 not the gateway, 400 bad body, 404 unknown / foreign worker, 409 not running) → a new tmux window is created and claimed, the tab relabels itself and attaches — no duplicate tab is added by the sync
- `POST /api/rex-gateway/sessions` `{ sessionId, blockId, label }` (same authentication; 400 bad body, 409 turned off / sync not running) → `201 { workerId, id: '@N', index, name, created }` once the worker's main window exists (≤ ~150 s)
- The gateway ignores workers that do not belong to the account's user (ownership checked on every kill / rename / reorder)

### 33.4 Attach and terminal modes
- `agentor-attach <workerId> <@N>` (in the gateway) connects to `WS /ws/rex/attach/:workerId/:windowId?token=…&cols=…&rows=…[&history=1]` (`@N` or `%40N`): requires a valid Rex token **and** the gateway's address on `agentor-rex-net` **and** ownership of the worker; `history=1` only until the tab first showed output
- The server attaches a per-tab tmux session that links the window (`status off`, `prefix None`, `destroy-unattached on`, `COLORTERM=truecolor`), created at the tab's size, so the tab shows exactly the worker's window, resizes it, and ends when the window is killed
- **Terminal modes** (`terminalMode`, Account → Rex → Worker tabs; open tabs reconnect when it changes):
  - **native** (default): the tmux client runs with `TERM=xterm-rex` (Rex's terminfo, shipped in the worker image; installed from the Rex binary on older images, else tmux mode) and the worker-wide override `xterm-rex:smcup@:rmcup@:indn@` — no alternate screen, scrolling with newlines, so lines reach Rex's scrollback; the tab's tmux session has `mouse off` (Rex selects, copies and scrolls natively; programs that ask for the mouse still get it); a new tab first prints the window's tmux history (≤ 5000 lines) into Rex's scrollback. Documented limit: bursts faster than a screen per tmux update reach Rex's scrollback only partly
  - **tmux**: `TERM=xterm-256color` and tmux's mouse mode (wheel → copy mode, drag selects in tmux)
- Close codes: 4400 bad URL, 4401 bad / revoked token (or deleted user), 4403 not from the gateway (host or worker), not the user's worker, or a banned user, 4404 window or worker gone, 1011 attach failed or the windows could not be listed, 1012 terminal mode changed, 1013 the orchestrator is still starting; the client exits only on 4404 (Rex closes the tab); on 4400 / 4401 / 4403 (and missing config files) it keeps the message on screen and retries every 30–60 s, re-reading the token; on 1011 / 1012 / 1013 / network errors it reconnects quickly with backoff; input typed before the first output is sent once connected
- After an orchestrator restart the attach and gateway routes answer 503 / close 1013 until the Rex store and worker list are loaded (then wait up to 10 s for the first sync), and the account shell waits up to 45 s for the orchestrator, so reconnecting tabs survive the restart

### 33.5 Account → Rex section & API
- Section `data-testid="account-rex"`, heading "Rex terminal gateway"
  - Loading "Loading Rex access…"; load error `rex-error` with Retry
  - Unavailable (`REX_GATEWAY=off`, or no Rex API): `rex-unavailable` "Rex gateway is not available on this server" + "An administrator can turn it on with the REX_GATEWAY setting."
  - Gateway account line: `rex-username` (the username) with a **Profile** link; with any access on a status badge `rex-status` (Gateway running / starting / error); the section polls every 2 s while the gateway is `starting` or the Tailscale device is not running yet; errors of the switches `rex-action-error` (`role="alert"`); the server's `message` (`rex-message`)
  - **SSH** card (`rex-ssh`): switch `rex-ssh-enable` "SSH access" (disabled with `REX_GATEWAY_SSH=off` and a note); without a saved public key a warning `rex-no-ssh-key` with **Add a public key** → Account → SSH; when on: `rex-ssh-url` (`ssh://<username>@<host>:<port>`, "Copy SSH address") and `rex-hosts-command` (`rex hosts add agentor <url>`, "Copy Rex command")
  - **Tailscale** card (`rex-tailscale`): switch `rex-tailscale-enable` "Tailscale access" (disabled with `REX_GATEWAY_TAILSCALE=off`); state badge `rex-tailscale-state` (Starting / Needs sign-in / Connected); **Device name** `rex-tailscale-hostname` (Rename while on); **Sign in to Tailscale** `rex-tailscale-signin` while a sign-in link exists; optional **Auth key** `rex-tailscale-authkey` (with the switch or **Use key**); when connected: owner `rex-tailscale-owner`, tailnet address `rex-tailscale-url` and `rex-tailscale-command` (`rex hosts add agentor-tailnet <url>`) with copy buttons; **Sign out of Tailscale** `rex-tailscale-logout` (confirm "Sign out of Tailscale?"); the MagicDNS / HTTPS requirement; errors `rex-tailscale-error`
  - **Worker tabs** radio cards `rex-terminal-mode`: Native (recommended) / tmux — saved at once
  - **New sessions create workers** switch `rex-create-workers` + environment select `rex-worker-environment` (the default + own environments)
  - How it works list (sessions in worker order, renaming a session renames its worker, tabs = tmux windows, a new tab creates a window and a new session a worker, closing a tab ends its window, closing a session keeps the worker)
- `GET /api/account/rex` (`getAccountRex`) → `{ available, enabled, username, ssh: { available, enabled, host, port, url, hasKey }, tailscale: { available, enabled, hostname, state, authUrl?, url?, owner?, error? }, gatewayStatus: off | starting | running | error, terminalMode, createWorkers, workerEnvironmentId, message?, host, port, sshUrl, hasSshKey }` (the last four mirror `ssh.*`)
- `PUT /api/account/rex` (`updateAccountRex`) with any of `{ ssh, tailscale, tailscaleHostname, tailscaleAuthKey, terminalMode, createWorkers, workerEnvironmentId }` (`enabled` = alias of `ssh`) → the same shape (waits, bounded, for the gateway and the first sync); 400 bad body (types, DNS-label hostname, auth key format, unknown environment, nothing to change); 403 another user's environment; 409 for access the server does not offer
- `POST /api/account/rex/tailscale/logout` (`logoutAccountRexTailscale`) → the same shape; 409 while Tailscale access is off
- Owner-only; denied to workers; the System Settings modal shows the gateway section incl. `REX_GATEWAY_SSH`, `REX_GATEWAY_TAILSCALE`, `REX_TAILSCALE_CONTROL_URL` (§11.1)

## 34. Runtime & Dependencies (user-visible)

- Orchestrator image: Node 26 (Alpine); Nuxt 4, Nuxt UI 4, Vue 3, xterm.js 6, better-auth 1.7, MCP SDK 2, dockerode 5, TypeScript 6
- Worker image: Ubuntu 24.04, Node 26 LTS (NodeSource), self-updating Claude Code and Antigravity CLIs, Codex CLI, Playwright browsers at `/opt/ms-playwright` (no duplicate Firefox), gh, glab, the 1Password CLI (`op`, latest at build time), code-server, VS Code CLI, Docker CE (DinD), Chromium, the Rex binary
- The daily image refresh smoke-tests the agent CLIs and tools in both images before promoting `latest` — incl. `rex version`, `agentor --help`, the install-hook links, a syntax check of every worker script and a root re-run of `install-hooks`
- One orchestrator per Docker daemon is assumed for worker discovery, Traefik and the log collector (the Rex gateway is owner-labelled, §33.1)
