# UI System

The dashboard is one page (`pages/index.vue`): the sidebar, the split-pane area and every dashboard-level modal, each mounted once. Components never relay events up the tree — they share module-level composables:

| Composable | Role |
|------------|------|
| `useContainers` / `useArchivedWorkers` | One worker list and one archived list per page, each kept fresh by a shared poller (see **Polling**) |
| `useWorkerActions` | Every worker lifecycle / pane / file action, with busy tracking, confirmations and error toasts (see **Worker Actions**) |
| `useDashboardModals` | Open state of the dashboard modals (`openCreateWorker()`, `openEnvironments(focusId?, afterClosing?)`, `openAccount(section?, afterClosing?)`, `systemSettingsOpen`, `usersOpen`) |
| `useConfirm` | The app-wide confirmation dialog (see **Confirm Dialog**) |
| `useEnvironments` | One environment list per page (fetched once and after each change; the Environments modal refreshes it on open) with `defaultEnvironment`, `environmentsForOwner()`, `findEnvironment()`, `resetEnvironment()` and the auto-imported `environmentSummary()` |
| `useSshKeys` / `useRex` | The signed-in user's SSH key library and Rex gateway access |

Shared helpers: `utils/worker.ts` (`workerLabel()` — display name or short id, used by every list, tab and mapping row; `workerStatusColor()`; `isTransitionalStatus()`; `workerErrorHint()`), `utils/fetch-error.ts` (`fetchErrorMessage()` — the server's `statusMessage` for every inline error and toast), `utils/xhr-upload.ts` (`uploadWithProgress()` / `UploadError` — XHR uploads with progress and abort, used by the workspace upload and the worker import).

`useDashboardModals` passes `afterClosing: true` when a modal opens another one (e.g. Worker Settings → Environments): the next modal opens 300 ms later, after the first one's exit transition, so their backdrops never stack. The New Worker modal does the same through its `after:leave` event (with a 400 ms fallback timer in `index.vue`).

## Sidebar

`AppSidebar.vue` is an `<aside aria-label="Sidebar">` with three parts.

**Header**: the Agentor mark, the "Agentor" `<h1>` with the "Orchestrator" subtitle (a sidebar narrower than 14rem keeps only the mark; the heading stays for assistive tech), the theme toggle and the **Collapse sidebar** button (`UButton`, `title` + `aria-label` "Collapse sidebar", `aria-expanded="true"`). Below them one row with exactly two actions: **New Worker** (primary, opens the New Worker modal — which also imports bundles) and **Environments** (`aria-label="Environments"`; its text hides when the header is narrower than 15rem).

**Section tabs**: a `<nav aria-label="Sidebar sections">` with four buttons, `[data-tab-id]` = `workers`, `mappings`, `usage` and — for admins only, since every action in it calls an admin-only endpoint — `system`. Each has `aria-label` and `aria-current="true"` when active. No badges and no overflow menu; below an 18.5rem container width the labels give way to icons. Tab ids persisted by earlier versions (`stopped`, `archived` → `workers`; `ports`, `domains` → `mappings`) land on their new home.

**Footer** (pinned, outside the scroll area): the account button (`aria-label="Account settings"`, avatar + name + email + a blue `admin` badge for admins; opens the Account modal), the PWA install button (see **Progressive Web App**) and **Sign out**.

A polite, atomic live region inside the sidebar announces worker reorders — keyboard moves and drags alike ("<name> moved to position 2 of 5."; a drag reads the worker's name before the list re-renders, so it never names the wrong worker).

### Workers tab

- **Filter** (only when there are workers): a segmented `role="group"` named "Filter workers" (`data-testid="worker-filter"`) with **All**, **Running** and **Stopped** buttons (`aria-pressed`, accessible names "All (n)", "Running (n)", "Stopped (n)"; the count hides in a very narrow sidebar). "Running" counts running, creating and removing workers, "Stopped" stopped and error. The choice is persisted (`sidebar.workerFilter`).
- **List** (`data-testid="worker-list"`): one `ContainerCard` per worker in the server's order (the global `sortOrder`, then creation time — for admins the merged list of all users' workers) — the list is filtered, never re-sorted, on the client. Before the first list arrives two skeletons show (`aria-busy`, "Loading workers"); without workers an empty state ("No workers yet", **Create a worker**); a filter without matches says "No running workers." / "No stopped workers.".
- **Reorder**: only in the **All** filter with more than one worker (a filtered list hides the neighbours a drop would land between).
  - Drag: `useListReorder` (Pointer Events, so mouse, touch and pen work; no dependency). Items carry `data-reorder-id`, the handle `[data-reorder-handle]` (`aria-hidden`, `touch-action: none`) starts a drag at once; with a mouse the whole card is a grab area after a 5 px move, except on buttons, links and fields. The dragged card follows the pointer, its siblings slide aside, the scroll container auto-scrolls near its edges, Escape cancels, and so does losing the mouse release: a pending press or a drag is cancelled when a pointer move arrives with no button held, and a pending press also on `pointercancel`, `contextmenu` and window `blur` (an active drag on `blur`), so a missed `pointerup` can never leave a phantom drag that freezes the list. The DOM order is never touched — on release `useListReorder` reports the new id order plus the move (`onReorder(ids, { id, from, to })`) to `useWorkerActions().dragReorder()`. While dragging, `useContainers().holdUpdates()` drops poll results (they carry the old order); `releaseUpdates()` refreshes once.
  - Keyboard: **Alt+↑ / Alt+↓** anywhere inside a card — handled in the capture phase and stopped there, so a focused control inside the card (e.g. the More actions trigger) never also reacts — or **Move up / Move down** in its More actions menu (disabled at the ends). In a filtered list the worker swaps places with its visible neighbour. Focus stays on the moved card.
  - Persistence: optimistic and global (`sortOrder` is one number space across users, @docs/architecture.md). Only the ids of the **visible** list are sent to `PUT /api/containers/order`; the optimistic update swaps those workers among the positions they already hold, exactly like the server, so a filtered list or an admin's mixed-owner list stays put after a reload. Reorders are sent one after another; a 400 caused by a worker removed elsewhere since the last poll refetches the list, drops it locally and retries once; failures of queued moves merge into one toast "Could not save the worker order", after which the server order is reloaded.
- **Archived** (only when archived workers exist): a section at the bottom with a header button ("Archived" + count badge, `aria-expanded`, `aria-controls="archived-list"`), collapsed by default (persisted as `sidebar.archivedCollapsed`). Archived workers are listed newest first; each `ArchivedWorkerCard` is a `role="group"` named "Archived worker <name>" with a `<time>` ("Archived <date>", full timestamp as title), the environment name when it still exists, and **Unarchive** / **Delete** icon buttons (accessible names = tooltips, larger on touch screens, a "Working" spinner while busy).

### Mappings, Usage and System tabs

- **Mappings**: the Port Mappings panel, then the Domain Mappings panel (only when the domain mapper is enabled). See **Mapping Panels**.
- **Usage**: the usage panel with its **Refresh usage** icon button in the panel header; before the first poll returned anything it shows an empty state (`data-testid="usage-empty"`, "No usage data yet", **Refresh now**).
- **System** (admin): an **Images** card (`UpdateNotification`: per-image **Update <image>**, **Update all**, **Check for updates**, **Prune dangling images** with a `role="status"` result; with `TRAEFIK_MODE=external` there is no Traefik row) and a **Tools** card with **Logs**, **System Settings**, **Users** and **API Docs** (new tab).

## Worker Card

`ContainerCard.vue` is an `<article class="worker-card rounded-lg">` named after the worker (`aria-labelledby` its name) with `data-reorder-id` and `data-status`.

- **Header** (wraps, never scrolls): the drag handle (only when reorderable), the name — `h3 > button.worker-card-name` (full name as `title`, at least 8rem wide, truncated; opens Worker Settings) — and a badge group that always stays visible: a "Working" spinner (`role="img"`) while an action is in flight, an amber `rebuild pending` badge (tooltip "Settings changed — rebuild to apply"), and the status badge (`creating` / `removing` with a spinning icon; `error` with an alert icon and a tooltip from `workerErrorHint()` — "restart or rebuild", or "rebuild" when no container could be created).
- **Metrics** (running only, `data-testid="worker-metrics"`): CPU % of host, RAM used, disk used, ↓ / ↑ network rates; CPU / RAM turn amber at 50 % and red at 80 %. Wraps instead of scrolling.
- **Actions**: running → **Terminal**, **Editor**, **Desktop**, **Apps** icon buttons; stopped → a **Start** text button; error → **Restart** (or **Rebuild** when the worker has no container). Always on the right: **Settings** (`i-lucide-settings-2`) and **More actions** (`i-lucide-ellipsis`, a `UDropdownMenu`, `role="menu"`):
  - Start, or Restart + Stop; Rebuild
  - Upload to workspace / Download workspace (running)
  - Export worker (running or stopped; "Exporting…" with a spinner while it runs)
  - Move up / Move down (with the Alt+↑ / Alt+↓ hints)
  - Archive / Remove
- Every icon button's `aria-label` equals its tooltip. Stopped cards recede (muted surface, dashed border, muted name); the card of the focused pane tab is highlighted in the primary colour; failed cards get a red border. Touch screens get ≈36 px buttons and an always-visible handle.
- The Worker Settings and Upload modals mount on first open and then stay mounted. The card forwards the settings modal's `update` / `rebuild` events to `useWorkerActions()`; its **Manage** links close the modal and open Environments (on the worker's environment) or Account → SSH — the unsaved draft and the open tab are kept for the way back ("Your unsaved changes from before were kept.").

## Worker Actions

`useWorkerActions()` replaces the old chain of relayed emits. Every action runs through `runAction(id, label, fn)`:

- a reactive `busyIds` set ignores repeated actions for the same worker (the second attempt shows a warning toast "<Action> not started"); the busy check runs before any confirmation;
- destructive actions ask first through `useConfirm` (button named after the action — see the table below);
- a failure becomes an error toast "<Action> failed" with `fetchErrorMessage()` and a `console.warn`;
- panes of a worker close only **after** the action succeeded (remove, archive), so a failed action never loses the layout; after a rebuild the worker's tabs are replaced by one terminal tab (new container).

It also provides `openPane(id, type)` / `openLogs()` (registered callbacks run afterwards — `index.vue` closes the phone overlay), `updateSettings(id, patch, rebuild)` (resolves to `{ ok: true }` or `{ ok: false, error }` instead of toasting, so the settings modal can keep the draft; renames open tabs when the display name changed; with `rebuild` the rebuild starts only after the save succeeded and reports its own "Rebuild failed" toast), `workerAdded(container)` (refresh + open its terminal; used after create and import), `downloadWorkspace(id)`, `exportWorker(id)`, `reorder(ids)`, `dragReorder(ids, id, to)`, `move(id, delta, scopeIds)` and `announce(text)`. `pages/index.vue` watches the worker list and relabels open pane tabs (also in the saved layout) when a worker is renamed — by the user, an agent or another session.

**Export** streams the bundle to disk without holding it in memory: where the browser has the File System Access save dialog (and not under `navigator.webdriver`) the response body is piped into the chosen file while `exportingIds` drives the menu's "Exporting…" state, followed by an "Export saved" toast; elsewhere an `<a download>` hands the request to the browser's download manager with an "Export started" toast (the server packs the bundle before the download begins). The page cannot tell when that packing finishes, so exporting the same worker again within 10 minutes asks first ("Export <name> again?", **Export again**) instead of silently starting a second multi-GB export.

## Confirm Dialog

`useConfirm().confirm({ title, description?, confirmLabel?, cancelLabel?, color?, icon? })` resolves to `true` / `false`. One `<ConfirmDialog />` in `app.vue` renders the pending request (`data-testid="confirm-dialog"`, named by its title, the confirm button autofocused); Escape and an overlay click count as cancel; a new request supersedes an unanswered one. Its overlay and content carry `z-[60]`: modals have no z-index and stack in DOM order, and a portal stays where it was first mounted — the dialog mounted in `app.vue` at startup would otherwise sit beneath every modal mounted later (whose overlay then swallows the clicks). There are no native `confirm()` / `prompt()` / `alert()` calls left.

| Action | Title | Confirm button |
|--------|-------|----------------|
| Rebuild worker | "Rebuild <name>?" | Rebuild |
| Remove worker | "Remove <name>?" | Remove |
| Archive worker | "Archive <name>?" | Archive |
| Delete archived worker | "Delete <name> permanently?" | Delete |
| Close tmux window | "Close terminal '<name>'?" | Close tab |
| Clear logs | "Clear all logs?" | Clear logs |
| Delete environment | "Delete environment “<name>”?" (with workers using it: they are moved to the default environment, applied on their next rebuild — sent with `force`) | Delete |
| Reset default environment | "Reset the default environment?" | Reset |
| Discard unsaved worker settings / environment edits | "Discard unsaved changes?" | Discard / Keep editing |
| Rebuild now with unsaved worker settings | "Save your changes and rebuild?" | Save & Rebuild / Keep editing |
| Export the same worker again within 10 min (browser download) | "Export <name> again?" | Export again |
| Remove password / passkey | — | Remove password / Remove passkey |
| Reset agent login | — | Reset |
| Revoke MCP application | — | Revoke |
| Delete SSH key | — | Delete |
| Delete user | — | Delete |

## Quick Switcher

`QuickSwitcher.vue` (dialog named "Quick switcher", a `UCommandPalette` "Search workers and actions…") opens with **⌘K** on Apple keyboards and **Ctrl+K** elsewhere (capture-phase listener in `index.vue`; never on top of another open dialog; off Mac a focused terminal keeps Ctrl+K, the shell's kill-line). Groups:

- **Workers** — each worker (status as suffix) with its own actions: Open terminal / editor / desktop / apps (running), Start (stopped), Restart (error);
- **Actions** — New worker, Environments, Account settings, and for admins Logs and System settings.

The chosen item runs only after the switcher has closed (its `after:leave`, plus one task, with a 600 ms fallback), so the dialog's focus restore cannot steal the new terminal's focus and two dialogs never stack.

The empty pane placeholder hints at the shortcut on fine pointers.

## New Worker Modal

`CreateContainerModal.vue` (dialog named "New Worker", phone sheet) has two `UTabs` (pill, `role="tab"`): **Create** and **Import from bundle**. It performs the request itself and emits `created` / `imported`; the dashboard then opens the new worker's terminal (`useWorkerActions().workerAdded`). The modal cannot be dismissed while a create or import is running.

- **Create** shows `WorkerConfigForm` with every section stacked (compact script editors). The display name's placeholder is the suggestion from `GET /api/containers/generate-name`; a blank field sends that suggestion (a failed suggestion fetch is logged — the server then names the worker). Only filled rows and non-empty fields are sent; the worker UUID is minted by the server. A failed create keeps the form open with an inline error (`data-testid="create-error"`). The draft survives closing the modal to manage environments or SSH keys; it resets after a successful create or **Cancel**.
- **Import from bundle**: a single-file `FileDropZone` (`role="button"` "Choose an export bundle", accepts `.tar`; its file input `data-testid="import-file"` is hidden — tests set files on it directly), an optional **Display name** (`data-testid="import-name"`), **Import** (`data-testid="import-submit"`, disabled until a file is chosen). The bundle is the raw `application/x-tar` request body (streamed, never in memory) via `uploadWithProgress`: a progress bar with "Uploading… n %" (`data-testid="import-progress"`), then "restoring the worker"; **Cancel upload** aborts the upload; errors in `data-testid="import-error"`.

## Worker Configuration Form & Worker Settings

`WorkerConfigForm.vue` edits a `WorkerConfigDraft` in place and is shared by New Worker (all sections) and Worker Settings (one tab per section). Sections in order:

- **General** — **Display name** (≤ 100 characters; required in Worker Settings) and **Environment** (a select of the default environment plus the worker owner's own — an admin must not hand a worker another user's environment with its env vars and scripts; the current assignment stays selectable; the built-in one is labelled "(default)" unless its name already says so), a one-line summary of the selected environment, a warning when the assigned environment was deleted, and **Manage** (→ Environments modal).
- **Repositories** — `RepoInput` rows in a group named by its heading, **Add repository**; cloned into `/workspace/<name>` at every start when missing (list changes apply on rebuild).
- **Scripts** — **Setup script** (runs at every container start, after the environment's setup script; the environment's script is shown read-only in a `<details>`) and **Init script** (started in tmux at every container start in window 0 `main`; when the environment has its own init script that one takes window 0 and the worker's runs in window 1 `init` — the form explains which applies). Monospace textareas with placeholders showing typical content.
- **SSH keys** — `SshKeyPicker` (see below).
- **Volume mounts** — `MountInput` rows (**Host path**, **Container path**, **Read-only** checkbox), **Add mount**.

**Tiers** (badges shown in Worker Settings):

| Badge | Fields | Takes effect |
|-------|--------|--------------|
| `no rebuild needed` (green) | display name, SSH keys, git signing key | on save (SSH keys are synced into a running worker) |
| `applies on next start` (blue) | setup script, init script | the worker fetches them live at every container start — restart or rebuild |
| `requires rebuild` (amber) | environment, repositories, mounts | baked into the container; saving sets `pendingRebuild` |

**Worker Settings** (`ContainerDetailModal.vue`, dialog named "<name> — Settings", `sm:max-w-3xl`, phone sheet):

- Header badges: `Rebuild pending` (when set) and the status. A pending-rebuild banner (`data-testid="pending-rebuild-banner"`, "Settings changes are saved but not yet applied. Rebuild the worker to apply them.") offers **Rebuild now**.
- `UTabs` (link variant): **General**, **Scripts**, **Repos & mounts**, **SSH keys**, **Info**. Inactive tabs stay mounted (hidden); a tab with unsaved edits shows a dot. Content height is stable across tabs.
- **Info** (`data-testid="worker-info"`, reloaded on every open, superseded responses dropped): Worker ID (UUID), Container ID (12 chars), Image, Image ID, Imported image (if any), Environment, Created; Port Mappings (`internal` / `external` label like the Ports panel), Domain Mappings (full host with `*.` for wildcards, protocol / wildcard / auth badges) and App Instances (only while running), each with empty / loading states.
- The draft is compared with a **baseline** — the server's values, kept up to date from the polled worker: a field the user has not touched follows the server (e.g. an agent changing its own scripts while the dialog is open), a field the user edited keeps their version and shows "Changed elsewhere while you were editing: …". A server-only change never makes the form dirty. **Save** sends only the user's edits (`PATCH /api/containers/:id`); SSH key ids that are no longer in the owner's library are dropped first. **Save & Rebuild** appears only for environment, repository or mount changes. Hints in the sticky footer: "Changes require a rebuild to take effect.", "Script changes apply on the next start (restart or rebuild).", a name-length error.
- **Save waits for the server**: on failure the dialog stays open with every edit kept and the reason inline (`role="alert"`, `data-testid="worker-settings-error"`); Close and Escape are ignored while saving. **Rebuild now** with unsaved edits asks "Save your changes and rebuild?" (**Save & Rebuild** / **Keep editing**).
- With unsaved changes the modal is not dismissible: Escape, an overlay click and **Close** ask "Discard unsaved changes?" (**Discard** / **Keep editing**). All confirms inside the modal share one guard, so a confirm taking focus never triggers a second question.
- The form re-initialises from the worker on every open; it fills the default environment once the list arrives, so an untouched form never looks dirty.

**SSH key picker** (`SshKeyPicker.vue`, `data-testid="ssh-key-picker"`): checkbox cards of the owner's keys in a group named "Attached SSH keys" (name, type, a "signing" badge), a **Git signing key** select (None or one of the attached keys — used for commit and tag signing), **Manage SSH keys** (→ Account → SSH) and, without keys, an empty state with **Add an SSH key**. Keys that are attached but no longer in the account are counted. An admin editing another user's worker sees an explanation instead (the server only accepts the owner's keys). Not offered to workers themselves.

## Repository Picker (RepoInput)

`RepoInput.vue` is one repo row (provider select + repo + branch). It is provider-agnostic and self-contained: when the caller has a token for the selected provider (`GitProviderInfo.tokenConfigured` from `useGitProviders`), the URL field becomes a searchable dropdown of the provider's repositories (`fullName` — `owner/repo` on GitHub, `group/subgroup/project` on GitLab) with **Create … public/private** entries for the typed path (a bare name goes to the user's own namespace, `a/b/name` to the namespace `a/b`), and the branch field becomes a picker (placeholder `<default> (default)`) loaded after a repo is picked or created — or on open when the row already has a repo. Without a token both are plain inputs. Repo lists come from the module-level `useGitRepos` store (one list per provider, shared by every row; refetched when older than 60s, invalidated when the New Worker modal opens or the user saves env vars); branch state and create errors are local to the row; a loading row shows while a list loads; a failing provider request shows its error inline. Escape closes only the row's dropdown, not the modal. Provider/repo/branch controls carry the aria-labels `Git provider`, `Repository` / `Repository URL` and `Branch`; the remove button is `Remove repository`. Rows are keyed by a stable per-row key (not the index), so a row keeps its state when an earlier row is removed. On phones the repository field takes a full-width line of its own (`order-last basis-full`, inline from 640px). Repo, branch and path inputs turn off autocapitalize / autocorrect / spellcheck.

The Account modal's **Predefined environment variables** are `PREDEFINED_ENV_VAR_KEYS` plus every provider's `tokenEnvVar` (a configured self-managed GitLab adds a `GITLAB_<NAME>_TOKEN` input, hinted `GitLab (<name>) token`); providers are loaded before the stored env vars are split into predefined slots and custom rows.

## Environments Modal

`EnvironmentsModal.vue` (dialog named "Environments", phone sheet) refreshes the environment list on every open and can open straight into one environment's editor (`focusEnvironmentId` — the **Manage** link next to a worker's environment).

- **List** (`aria-label="Environments"`): the default first, then your own, then other users' (admins) — each by name. Rows (`data-testid="environment-row"`) show the name, a `Built-in` badge on the default, an owner badge for other users' environments (admins), a one-line summary (`environmentSummary()`), and **Edit** / **View** + **Delete**. Header: **New**, **Close**.
- **Permissions**: the default environment is editable by admins only (others get **View**, read-only) and never deletable; custom environments by their owner and admins. Admins also get **Reset to defaults** on the default (confirm "Reset" → `POST /api/environments/:id/reset`, restores the shipped values, keeps id and creation time). Delete confirms with the number of workers using the environment — those workers are moved to the default environment, which applies on their next rebuild (the request then carries `?force=true`; without workers it is a plain delete) — and delete errors become a toast.
- **Editor** (`EnvironmentEditor.vue`): an **All environments** back link replaces the header Close. A note explains who uses the default environment (or who owns another user's environment). Sections: **Name**; **Resource Limits** (CPU with decimal keypad, Memory; stacked on phones); **Docker** (Docker-in-Docker — for non-admins a new environment starts with it off, and the hint names `ALLOW_USER_DOCKER`: the server refuses it unless the operator allows it); **Network Access** (radio cards Full / Package managers / Custom / Block / Block all, with the custom allow-list and the collapsible agent-API and package-manager domain lists, `aria-expanded`); **Git Providers** (Select All + one checkbox per provider; all checked = `null`, unchecking Select All = none); **Platform Access** (radio cards: **None** — only the exposed worker APIs; **Self** — the worker may change its own scripts, name and repositories and rebuild / restart itself; **Owner** (`Full control`) — the worker acts as you through the platform API, the worker MCP server and the `agentor` CLI); **Expose APIs** (Port Mappings, Domain Mappings, Usage Monitoring — available at every access level; the help says they gate only these worker APIs, an Owner worker reaches the same data through the full API); **Environment Variables** (`KEY=VALUE` textarea; the env vars the orchestrator injects are listed in a collapsed `<details>`, from `GET /api/worker-env-vars`); **Setup Script**; **Init Script** (runs in window 0; a worker's own init script then gets window 1); **Your Agent Logins** (read-only credential status). Footer: **Create** / **Update**, **Cancel** (**Close** when read-only) and, for admins on the default, **Reset to defaults**. Save errors show inline (`data-testid="environment-error"`). The editor reports whether it is dirty (`v-model:dirty`): with unsaved edits, Escape, an outside click, **Cancel** and **All environments** ask "Discard unsaved changes?" first; the network card copy says agents reach their model APIs in every mode except Block all.

## Account Modal

`AccountModal.vue` (dialog named "Account settings", phone sheet) puts its sections in a `UTabs` — vertical from 768px, a scrollable row on phones — whose tab list is named "Account sections". Each section is a `role="tab"`; hidden panels stay in the DOM (`hidden`), so tests click the tab first. `useDashboardModals().openAccount(section)` opens a given section (`profile`, `env`, `ssh`, `agents`, `rex`, `mcp`). Close stays in the header; each form has its own save row.

- **Profile & security** (default): Profile (name, email, **username** — `account-username`, validated with `shared/username.ts` before sending, saved through better-auth's `update-user`; the hint says it also names the Rex gateway account), password (Change password / Set a password, two-step **Remove password** when a passkey exists; "Minimum 8 characters" only for users without a password), Passkeys (when enabled).
- **Environment variables**: Predefined (one masked input per predefined key and git provider token variable, eye toggles named `Show <KEY>`) and Custom (rows with `Variable name` / `Variable value` / `Show value` / `Remove variable`, **Add variable**); one sticky **Save env vars** with an "Unsaved changes" hint. A failed load shows `data-testid="env-load-error"` without blanking the other sections.
- **SSH**:
  - **Your public key (inbound)** — the `authorized_keys` of every worker you own, used by the SSH app and the Rex gateway; own **Save SSH key** button.
  - **SSH keys** (`SshKeysSection.vue`, `data-testid="ssh-keys-section"`) — the private-key library for workers: **Generate key** (Ed25519; shows the new public key with a copy button and the hint to add it to GitHub / GitLab as an authentication and/or signing key) and **Import key** (private key, optional public key; passphrase-protected keys are refused); rows (`data-testid="ssh-key-row"`, `data-ssh-key-name`) with name, type, fingerprint and date, and buttons **Copy public key of X**, **Show/Hide public key of X**, **Rename X** (inline), **Delete X** (confirm — the key is detached from every worker). Private keys never come back from the server.
- **Agent logins**: Claude, Codex, Antigravity with a "Logged in" / "Not logged in" badge and **Reset <Agent> login** (confirm "Reset").
- **Rex** (`RexAccessSection.vue`, `data-testid="account-rex"`): "Rex gateway is not available on this server" (`rex-unavailable`) when the API is missing or `REX_GATEWAY=off`; otherwise:
  - the gateway account line (`rex-username` = the username, a **Profile** link) and, with any access on, the gateway status badge (`rex-status`); errors of the switches below `role="alert"` (`rex-action-error`)
  - **SSH** card (`rex-ssh`): **SSH access** switch (`rex-ssh-enable`; disabled with `REX_GATEWAY_SSH=off`), the ssh URL (`rex-ssh-url`) and `rex hosts add agentor <url>` (`rex-hosts-command`) with copy buttons, a warning with a link to Account → SSH while no inbound public key is saved (`rex-no-ssh-key`)
  - **Tailscale** card (`rex-tailscale`): **Tailscale access** switch (`rex-tailscale-enable`), a state badge (`rex-tailscale-state`: Starting / Needs sign-in / Connected), **Device name** (`rex-tailscale-hostname`, **Rename** while on), **Sign in to Tailscale** (`rex-tailscale-signin`, Rex's `auth_url`, new tab) while it needs a sign-in, an optional **Auth key** (`rex-tailscale-authkey`, password field; sent with the switch or with **Use key**), once running the owner (`rex-tailscale-owner`), the tailnet address (`rex-tailscale-url`) and `rex hosts add agentor-tailnet <url>` (`rex-tailscale-command`), **Sign out of Tailscale** (`rex-tailscale-logout`, confirm "Sign out of Tailscale?"), the MagicDNS / HTTPS requirement
  - **Worker tabs** radio cards (`rex-terminal-mode`): **Native** (recommended) / **tmux** — saved at once, open tabs reconnect
  - **New sessions create workers** switch (`rex-create-workers`) with the environment select (`rex-worker-environment`: the default + your own)
  - a how-it-works list. The status is loaded when the tab is shown and polled every 2 s while the gateway starts or the Tailscale device is not running yet.
- **MCP access** (only when MCP is enabled): see **OAuth Consent & MCP Access**.

## Mapping Panels

`PortMappingsPanel.vue` and `DomainMappingsPanel.vue` (Mappings tab) group their mappings by owning worker: a `groupedMappings` computed buckets mappings by `workerId`, labels each group with `workerLabel()` of the live or archived worker, and sorts groups by label. Each group has a collapsible header (chevron + label + count, `aria-expanded`; default expanded, state component-local); rows show only the internal port target (`:<port>`) and a **Remove mapping** button.

- **Add**: the section header's **Add** button (`aria-label` "Add port mapping" / "Add domain mapping") opens a form named "New port mapping" / "New domain mapping" with **Add mapping** / **Cancel**. Port form: **Mapping type** and **Worker** are `USelect` comboboxes (running workers only), **External port** / **Internal port** `UInput`s with the numeric keyboard. Domain form: a **Protocol** group (http / https / tcp, `aria-pressed`; https / tcp need a TLS base domain, tcp is exclusive), **Worker**, **Subdomain (optional)**, a **Base domains** group (multi-select → one mapping per protocol × base domain via the batch API), **Path (optional)** (not for tcp), **Internal port**, **Basic auth** (username / password with `autocomplete="off"` / `new-password`; not for tcp) and **Wildcard** (with a live "matches *.<host>" preview; disabled for HTTP-01 base domains). Errors are `role="alert"`; existing `data-testid`s are kept.
- Empty states: "No port mappings. …" / "No domain mappings. …". **CA cert** (domain section header, only with a self-signed base domain) downloads `agentor-ca.crt` in place through an `<a download>`.

## Resource Metrics & Worker Export/Import UI

**Per-worker metrics** (`useWorkerMetrics`): the only resource metrics (no host card — host metrics are OS-dependent; everything goes through the Docker API). One shared 10 s poller of `GET /api/worker-metrics`, read once in `AppSidebar` and handed to each card as its `metric` prop. cpu/mem/net come from `container.stats` (3 s server cadence); disk is sampled every 60 s — the writable layer (`SizeRw`) plus a `du` of `/workspace` and agent data. `formatBytes` / `formatRate` (`app/utils/format.ts`) format the values.

**Export**: More actions → **Export worker** (see **Worker Actions**). **Import**: New Worker → **Import from bundle** (see **New Worker Modal**). There is no separate import button or modal.

## OAuth Consent & MCP Access

- **Consent page** (`pages/oauth/consent.vue`, route `/oauth/consent`, no layout): the OAuth authorize endpoint redirects here with a signed query (`client_id`, `scope`, …, `sig`). It loads the client's public info (`/api/auth/oauth2/public-client`), shows the client name, the origin of its `redirect_uri` (the tell for a look-alike client name), each requested scope with a user-facing description (`agentor` = full control of the account), and the signed-in email. **Approve** / **Deny** POST `/api/auth/oauth2/consent` and follow the returned `{ redirect, url }` back to the client. Direct visits without a signed query show an error and disabled buttons.
- **Login** (`pages/login.vue`): one **Email or username** field (`name="identifier"`, `data-testid="login-identifier"`, `autocomplete="username"`): an `@` signs in by email, anything else by username (`useAuth().signIn`).
- **Setup** (`pages/setup.vue`): Name, Email, **Username** (`setup-username`, follows the email's local part until edited, client-side rule hints) and password or passkey.
- **Login continuation** (`pages/login.vue`): with a signed OAuth query (`isOAuthAuthorizationPage()`) the page shows "Sign in to authorize an application", does not auto-redirect a signed-in user, and after email/password or passkey sign-in follows better-auth's `{ redirect, url }` (`followOAuthRedirect()`) to the consent page. The route guard sends a signed-out visitor of `/oauth/consent` to `/login` with the query preserved.
- **Account → MCP access** (`McpAccessSection.vue`, props `{ active, mcpUrl }`): the MCP server URL (`select-all`) with a copy button, a `claude mcp add` example (`data-testid="mcp-setup-command"`), and the user's authorized applications (`GET /api/account/oauth-apps`) with **Revoke** (confirm "Revoke" → `DELETE /api/account/oauth-apps/:clientId`). Copy uses `copyText()` (works on plain-http LAN origins): a check icon for 1.5 s, or a "Copy failed" toast.
- **Users modal** (`UsersModal.vue`) uses the `/api/users` REST API (the same routes as the MCP user tools).

## Split Pane Layout

VS Code-style editor groups with recursive splits. Tabs can be dragged to any edge (left/right/top/bottom) to create horizontal or vertical splits, or to the center to merge into an existing group.

**Data model** (`useSplitPanes` composable, singleton module state):
- `rootNode: PaneNode | null` — recursive tree where each node is either a **leaf** (has `tabs[]`, `activeTabId`, `sizeFraction`) or a **container** (has `direction: 'horizontal'|'vertical'`, `children: PaneNode[]`, `sizeFraction`)
- `focusedNodeId` — which leaf receives new tabs from sidebar actions
- Type guards: `isLeaf(node)` / `isContainer(node)` — exported from composable
- Tree operations: splitting a leaf wraps it in a container; closing all tabs in a leaf collapses single-child containers recursively; same-direction splits insert as siblings (avoids unnecessary nesting)
- Public API: `rootNode`, `focusedNodeId`, `tabs`, `activeTabId`, `openTab`, `closeTab`, `closeTabsForContainer`, `renameContainerTabs`, `focusGroup`, `moveTab`, `splitWithTab`, `resizeNodes`, `activateTab`

**Layout** (`SplitPaneLayout.vue` + `PaneSplitNode.vue`):
- `SplitPaneLayout` is a thin wrapper that renders a single `PaneSplitNode` rooted at `rootNode`
- `PaneSplitNode` is a recursive component: leaf nodes render `PaneGroupTabBar` + `PaneContent` + `PaneDropOverlay`; container nodes render `flex-row` (horizontal) or `flex-col` (vertical) with recursive children + `PaneSeparator` between them. A leaf takes focus on `pointerdown` (capture phase, so it still works when the terminal's touch handlers call `preventDefault`); the focused group's top border uses the theme accent (`--pane-tab-active-accent`). The container's size is measured once per separator drag (on `resizeStart`), not on every move. An `atLeadingEdge` prop marks the first-child chain, so only the top-left tab bar reserves room for the collapsed sidebar's expand button (see **Mobile & Touch Layout**)
- `PaneSeparator` accepts a `direction` prop — horizontal mode uses `cursor: col-resize`, vertical mode uses `cursor: row-resize`. It draws a 1px hairline (`--pane-tab-border`) that turns into the accent colour on hover / focus / drag, resizes with Pointer Events + pointer capture (mouse, touch, pen; `touch-action: none`, ±12px hit area on coarse pointers), emits `resizeStart` once and at most one `resize` per animation frame (the remainder is flushed on release). It is a focusable `role="separator"` (`aria-label="Resize panes"`, `aria-valuenow` = position in %) — ArrowLeft/Right (vertical separator) or ArrowUp/Down (horizontal) move it by 16px
- `PaneContent` mounts a tab on its first activation and then keeps it alive inside a `PaneTabHost` (`v-show`), so switching tabs is instant and sockets / iframes survive. `PaneTabHost` provides `PANE_ACTIVE_KEY`, which pauses the polling of hidden tabs (see **Polling**)
- `PaneDropOverlay` uses 5-zone nearest-edge detection (left/right/top/bottom at 25% threshold, center otherwise)

**Pane tab bar** (`PaneGroupTabBar.vue`): `role="tablist"` (`aria-label="Open panes"`); each `.tab-item` is a `role="tab"` with `aria-selected`, a roving `tabindex`, the full label as `title` and `aria-label`, and a truncated label (140px, 180px from 640px up). Keyboard: Enter / Space activate, ArrowLeft / ArrowRight / Home / End activate and focus a neighbour, Delete closes. `activate` carries a `focusContent` flag — true for click / Enter / Space, false for arrow-key roving — which `PaneSplitNode` turns into `PaneContent.focusTerminal()` / `cancelFocus()` (see **Activation focus**). The close button (`.pane-tab-close`, the tab's only `<button>`, `tabindex="-1"`) is named `Close <label>` with the tooltip "Close tab"; fine pointers fade it in on hover / focus, coarse pointers show a 28px close button on the active tab only and none on inactive tabs (so tapping an inactive tab always activates it). Middle-click closes a tab. The bar handles focus on `pointerdown`.

**Drag-and-drop** (`useDragTab` composable):
- HTML5 DnD API (`draggable`, `dragstart`, `dragover`, `drop`, `dragend`)
- `body.tab-dragging` class disables pointer events on iframes/xterm during drag
- `body.split-dragging` (horizontal) and `body.split-dragging-v` (vertical) during separator resize (and `split-dragging` during a sidebar drag)
- Drop zones: edge 25% → split in that direction, center → merge into leaf

**Terminal resize**: `ResizeObserver` on the terminal container element handles all resize scenarios (window resize, sidebar drag, pane separator drag) — no manual callback propagation needed.

## Tmux Tab Integration

Web-native tab bar inside the terminal pane — each tab represents a tmux window in the worker's tmux session `main`. Replaces manual tmux keyboard shortcuts with clickable tabs.

**Architecture** (`TerminalPane.vue` + `useTmuxTabs` + `TmuxTabBar`):
- `useTmuxTabs(containerId)` manages the tmux window list: fetches via API (each `TmuxWindow` carries its index, name and stable tmux id `@N`), polls every 3s for external changes (e.g. an agent or a Rex tab creating windows), provides create/close/activate/rename
- `TerminalPane` maintains a `Map<windowIndex, useTerminal()>` — one terminal per tmux window, all with live WebSocket connections
- `v-show` toggles visibility (not `v-if`) so hidden terminals keep their DOM, scrollback buffer, and WebSocket stream
- `TmuxTabBar` renders the inner tab bar (30px, terminal bar colours, visually subordinate to the outer pane tab bar)
- Active window persisted per container in `useUiState` (`tmux.activeWindows`) — survives outer tab close/reopen
- Window 0 (`main`, where the init script runs) cannot be closed or renamed — close button hidden, rename disabled; the server refuses too (403)
- New tab name input next to "+" button — type a name before creating, or leave empty for auto-generated `shell-{4char}`
- Click an already-active tab to inline-rename it (input replaces label, Enter to confirm, Escape to cancel)
- Closing a tab (X or middle-click) asks through the confirm dialog ("Close terminal '<name>'?", **Close tab**)
- 10k scrollback per terminal, Alt+scroll for fast scrolling (xterm 6 hard-wires Alt as the fast-scroll modifier)
- The bar's right edge holds pane actions (`#actions` slot) — currently the **touch keys** toggle (`aria-label` "Show/Hide touch keys")

## Terminal Input, Selection & Touch

`useTerminal` (one instance per tmux window) owns the xterm.js 6 terminal and its WebSocket; `TerminalPane` wires the active window's instance to the toolbar, composer, text view and overlays. xterm.js and its addons are imported lazily (`loadTerminalClasses()`) when the first terminal pane mounts, so pages without a terminal never download them. xterm 6 draws its own scrollbar; `DARK_THEME` / `LIGHT_THEME` set its slider colours to match `--scrollbar-*`.

**Mouse protocol (selection fix).** xterm.js clears its selection on every "user input" event and treats mouse reports as input; with tmux `mouse on` (and any app asking tmux for any-motion tracking, e.g. crossterm TUIs) every mouse move was reported, so a selection vanished as soon as the pointer moved. xterm.js also disables local selection and touch scrolling while mouse reporting is on. The terminal therefore **never lets xterm.js enable mouse reporting**: parser hooks on `CSI ? Pm h/l` (plus RIS / DECSTR) record the requested protocol / encoding in a `MouseModeState` (`utils/terminal-mouse.ts`) and swallow those modes (other modes in a combined sequence are replayed). Clicks and drags are always local text selection (clicks were never forwarded to tmux); only the **wheel** is reported, encoded by `encodeWheelReport()` (SGR, SGR-pixels, urxvt, UTF-8, default) from a capture-phase `wheel` listener that also keeps xterm.js from turning the wheel into arrow keys. Ctrl+wheel stays browser zoom. Without application mouse tracking, xterm.js scrolls its own scrollback as usual.

**Clipboard.** macOS: Cmd+C / Cmd+V (browser copy/paste events). Elsewhere: Ctrl+Shift+C or Ctrl+Insert copy, Ctrl+C copies *while text is selected* (then clears the selection, so the next Ctrl+C interrupts), Ctrl+Shift+V / Shift+Insert paste through the browser's native paste event (bracketed paste when the app enabled it). `utils/clipboard.ts` falls back to `execCommand('copy')` in insecure contexts (plain http on a LAN IP) where `navigator.clipboard` does not exist. A right-click context menu (`UContextMenu`, disabled on touch) offers Copy, Paste, Select all, Open text view, Compose text, font size and the touch keys toggle. Links in the output are clickable (`@xterm/addon-web-links`).

**Touch** (`utils/terminal-touch.ts`, capture-phase listeners on `.terminal-surface`, which has `touch-action: none`):
- one-finger swipe → scroll with momentum; becomes wheel reports to tmux (copy-mode scrollback, ~1 report per 4 rows) or local scrollback without app mouse tracking
- long-press (450 ms) → selects the word under the finger (URLs/paths stay whole), drag to extend; then a floating **Copy / Select all / More… / ×** bar (`data-testid="terminal-selection-actions"`)
- two-finger pinch → font size (persisted)
- tap → left to the browser (focuses the terminal → soft keyboard; activates links)
- emulated mouse events during and for 800 ms after a swipe / long-press / pinch (e.g. Chrome's long-press `mousedown`) are swallowed, so they can neither clear the new selection nor pop up the keyboard

**Touch key toolbar** (`TerminalToolbar.vue`, `data-testid="terminal-toolbar"`, shown automatically on coarse-pointer devices, toggled from the tmux bar on any device): keyboard show/hide, Esc, Tab, latching **Ctrl** / **Alt** (applied to the next key, incl. the next character typed on the soft keyboard), arrows (hold to repeat), ⇧↵ (CSI-u Shift+Enter → newline in agents), ^C, Home/End/PgUp/PgDn, common symbols, font size −/+; fixed actions **Compose text**, **Paste**, **Select text**. Buttons prevent `mousedown` so tapping a key never closes the soft keyboard. Cursor keys respect DECCKM (`utils/terminal-keys.ts`).

**Composer** (`TerminalComposer.vue`, `data-testid="terminal-composer"`): a native textarea (16 px, so iOS does not zoom) where autocorrect, swipe typing, dictation and long-press paste work. **Send** pastes the text and presses Enter after 50 ms (TUIs treat an Enter inside a paste as part of it); **Insert** only pastes. Ctrl/Cmd+Enter sends. It also opens as the fallback when the async clipboard is unavailable or denied.

**Text view** (`TerminalTextView.vue`, `data-testid="terminal-text-view"`): the window's text incl. 3000 lines of tmux scrollback (`GET /api/containers/:id/panes/:windowIndex/capture?history=3000`, joined lines) as a natively selectable `<pre>` — OS selection handles, magnifier and copy menu on touch, Ctrl+F on desktop — plus Copy (selection or everything) and Reload. Falls back to the visible screen when the capture fails.

**Activation focus.** Opening or restoring a terminal pane, activating its pane tab (click / Enter / Space) or a tmux window (click / Enter — `TerminalPane` emits `focusGroup`, so keyboard activation in another split group selects it) and creating a tmux window focus xterm, so typing works immediately. `TerminalPane.focusTerminal()` only acts while its tab is shown (`PANE_ACTIVE_KEY`), its group is focused (`isFocused` prop), the composer / text view are closed and the pointer is not coarse (on touch screens focus would open the soft keyboard). A window that is not connected yet is focused by `connectTerminal()` (`focusOnConnect`, also set for the first connection and for a reconnect of a terminal that had focus); `useTerminal.requestFocus()` defers it until the terminal is revealed and drops it if the user focused another control meanwhile (`cancelFocus()` on arrow-key tab roving or close).

**Connection.** `/ws/terminal/:workerId[/:window]` (window index, or tmux id `@N`) attaches a grouped tmux session (`destroy-unattached`, `TERM=xterm-256color`, `COLORTERM=truecolor`); the server refuses untrusted page origins and closes with 4400 / 4401 / 4403 / 4404 / 1011. A dropped socket shows a "Disconnected — reconnecting…" pill (`data-testid="terminal-disconnected"`) with **Reconnect now** and reconnects automatically with backoff (0.5 s → 15 s) while the page is visible, on `online`, and when the page becomes visible again (also after > 30 s in the background, since mobile browsers silently kill background sockets). tmux redraws the screen on re-attach.

**Soft keyboard / viewport.** `plugins/viewport.client.ts` mirrors `visualViewport` into `--app-height` / `--app-offset-top`; the dashboard root uses `.app-shell` (fixed, sized to the visual viewport, safe-area padded), so the on-screen keyboard shrinks the layout (→ ResizeObserver → refit → tmux resize) instead of covering the terminal. Ignored while pinch-zoomed. xterm's hidden textarea and every terminal input use 16 px (no iOS focus zoom).

**Preferences** (`useTerminalPrefs`, persisted in `useUiState` → `terminal`): `fontSize` (null = device default: 12 px on phones, 14 px otherwise; 8–28) and `toolbar` (`auto` | `show` | `hide`). Device facts come from `useDevice()` (`isTouch` = `(pointer: coarse)`, `isStandalone`, `isMac`).

## Branding

The Agentor mark (robot + containers) is used in two forms:

- **In-app mark** — `app/assets/img/agentor-symbol.png` (transparent, theme-neutral), rendered by `AppLogo.vue`: a single `<img>` (`data-testid="agentor-logo"`, `alt=""` by default because every placement sits next to an "Agentor" heading; pass `alt` when it stands alone) sized by the caller's classes. Placements: the sidebar header (`h-8`, beside the "Agentor" heading + "Orchestrator" subtitle) and above the heading on the login, setup and OAuth consent pages. The text headings are kept — they carry the name for assistive tech and are what the tests anchor on (`h1:has-text("Agentor")`).
- **Favicon & app icon set** — `orchestrator/public/` holds `favicon.ico` (16–256 px embedded), `favicon-16x16/32x32/48x48.png`, `apple-touch-icon.png` (180 px), `android-chrome-192x192/512x512.png` (`purpose: any`), `maskable-icon-192x192/512x512.png` (`purpose: maskable`) and `site.webmanifest` (name `Agentor`, `#0d1117` theme/background, `start_url` / `scope` / `id` `/`; details in **Progressive Web App**). `nuxt.config.ts` → `app.head.link` emits the `icon` / `apple-touch-icon` / `manifest` links on every page. The `theme-color` meta is a single reactive tag set in `app.vue` that follows the colour mode (`#f9fafb` light, `#0d1117` dark) — there is deliberately no static one in `nuxt.config.ts`.

The README logos (wordmark + tagline) live in `docs/assets/` and are not part of the app bundle: `agentor-logo-light.png` (dark lettering, transparent) for GitHub's light theme and `agentor-logo-dark.png` for dark, selected with a `<picture>` + `prefers-color-scheme` source.

## Theme System

Three-way color mode toggle (Default/White/Dark) in the sidebar header, powered by `@nuxtjs/color-mode` (bundled with Nuxt UI v4). Default preference is `dark`. Persisted to `localStorage` automatically.

| Mode | Behavior |
|------|----------|
| **Default** | Follows OS preference (`prefers-color-scheme`) |
| **White** | Forces light mode |
| **Dark** | Forces dark mode |

**Architecture:**
- `ThemeToggle.vue` — segmented icon button group (`i-lucide-monitor` / `sun` / `moon`) that sets `useColorMode().preference`; buttons are named `Default theme` / `White theme` / `Dark theme`, carry `aria-pressed="true"` on the active mode and get larger padding on coarse pointers (tooltips Default / White / Dark)
- **One palette** (`main.css`): Nuxt UI's semantic tokens (`--ui-bg`, `--ui-bg-muted`, `--ui-bg-elevated`, `--ui-bg-accented`, `--ui-border*`, `--ui-text-*`) are the source. In dark mode they are tuned to the terminal background — `--ui-bg: #0d1117`, `--ui-bg-muted: #161b22`, `--ui-bg-elevated: #1c2128`, `--ui-bg-accented: #262c36`, borders `#21262d` / `#30363d` — so sidebar, pane tabs, terminal and modals share one surface. Hand-written styles use only the aliases defined on top of them (`--app-sidebar-bg`, `--app-card-bg`, `--app-card-bg-muted`, `--app-card-border`, `--pane-tab-*`, `--terminal-*`, `--scrollbar-*`), never raw hex. Components use semantic utility classes (`text-highlighted`, `text-muted`, `bg-elevated`, `border-default`, …) instead of `gray-*` shades
- **App config** (`orchestrator/app/app.config.ts`): `primary: 'blue'`, `neutral: 'gray'`; the `UBadge` `xs` / `sm` sizes are overridden to `text-xs` (Nuxt UI renders them at 8 / 10 px — the dashboard's minimum text size is 12 px); the toaster stays clear of the safe-area insets. In light mode `main.css` maps `--ui-primary` to `primary-600` (white text on `primary-500` is below 4.5:1). The file must live in `app/` (Nuxt 4 ignores a root-level `app.config.ts`)
- The browser / installed-app chrome follows the mode through the reactive `theme-color` meta (see **Branding**)
- xterm.js theme defined as `DARK_THEME` / `LIGHT_THEME` constants in `useTerminal.ts`, reactively switched via `watch(colorMode.value)`

## VS Code Editor (code-server)

Browser-based VS Code editor integrated into each worker container via [code-server](https://github.com/coder/code-server). Runs on `127.0.0.1:8444` inside the worker without authentication of its own (`--auth none`), published on 8443 by the token-checking service gate (@docs/authentication.md → Service Gate), and accessible through the orchestrator's HTTP/WebSocket proxy, which adds the worker token and strips the dashboard's credentials.

**Architecture:**
- `ServicePane.vue`: unified iframe-based pane for both desktop (noVNC) and editor (code-server), parameterized by endpoint, label, icon, and URL. Starting state: large icon + spinner + "<Label> is starting..." on the terminal background. Running state: a 30px header in the terminal bar colours (green status "<Label> running" with a pulse that honours reduced motion, and an **Open in tab** ghost button with an external-link icon — hidden in an iOS home-screen app, where the new tab would open signed out) over the iframe, which is titled "<Label> for this worker" and allows `clipboard-read; clipboard-write; fullscreen`
- `useContainerServiceStatus.ts`: polls service status endpoint for a container (5s, paused while the pane tab is hidden). It keeps the last status on request errors and only reports `running: false` after 3 consecutive failures (or when the server says so), so a phone waking up does not tear down and reload the noVNC / code-server iframe
- `editor/[containerId]/index.ts`: Combined HTTP+WS handler for bare editor path (h3 `defineEventHandler({ handler, websocket })`)
- `editor/[containerId]/[...path].ts`: Combined HTTP+WS handler for sub-paths (same pattern, strips `/editor/{id}` prefix for WS relay)
- The editor and desktop WebSocket relays check the page origin like the terminal socket
- Worker boot phase `45-editor` starts code-server; default workspace folder: `/workspace`

## UI State Persistence

All client-side UI state is consolidated into a single localStorage key (`agentor-ui-state`) managed by the `useUiState` composable (`orchestrator/app/composables/useUiState.ts`). Color mode is the only exception — it stays with `@nuxtjs/color-mode`.

**State shape** (`UiState`):
- `sidebar.width` — sidebar pixel width (200-3000, default 320); a narrower viewport clamps only the rendered width to 90% of the viewport, the stored width is kept
- `sidebar.collapsed` — sidebar collapsed toggle (default false)
- `sidebar.activeTab` — `workers` | `mappings` | `usage` | `system` (legacy ids are mapped by the sidebar)
- `sidebar.workerFilter` — `all` | `running` | `stopped` (default `all`)
- `sidebar.archivedCollapsed` — the Archived section (default true)
- `panes.rootNode` — serialized `PaneNode` tree (split pane layout + open tabs)
- `panes.focusedNodeId` — which leaf pane group is focused
- `tmux.activeWindows` — `Record<containerId, windowIndex>` for restoring active tmux tab per terminal
- `terminal.fontSize` — terminal font size in px (`null` = device default), `terminal.toolbar` — touch key toolbar mode (`auto` | `show` | `hide`)

The per-panel collapse states (`sidebar.panels`) of earlier versions are gone.

**Architecture:**
- Module-level singleton ref, loaded from localStorage on first access
- 500ms debounced writes via `scheduleWrite()`, flushed on `pagehide` and when the page becomes hidden (`visibilitychange`) — iOS Safari and backgrounded / killed PWAs never fire `beforeunload`
- Defensively merges stored JSON into defaults (handles partial/corrupt data)
- `useSidebarResize` reads initial width/collapsed from `useUiState().state` and writes back via `setSidebarWidth()`/`setSidebarCollapsed()`; the sidebar uses `setActiveTab()`, `setWorkerFilter()`, `setArchivedCollapsed()`
- `useSplitPanes` initializes `rootNode`/`focusedNodeId` from stored state, rehydrates `_nextNodeId` from the restored tree, and deep-watches for changes
- `useTmuxTabs` uses `getTmuxActiveWindow()`/`setTmuxActiveWindow()`. It pre-selects the saved window before its first fetch (falling back to the first window when the saved one is gone), so reopening a terminal tab restores the last active tmux window; polls persist the active window only when it changed, explicit create / close / activate always persist
- `_resetUiState()` export for testing (clears singleton + timers)

## Apps pane row dispatch

`AppsPane.vue` iterates the app-type list and renders a row component per `appType`:
- `chromium` / `socks5` → `AppInstanceRow.vue` (status dot, port label, Stop button)
- `vscode` → `VsCodeAppRow.vue` (stopped / auth_required / running states; shows the GitHub device-code URL + code during auth, and the machine name once the tunnel connects; prompts the user to open **Remote - Tunnels** in their local VS Code)
- `ssh` → `SshAppRow.vue` (stopped / running states; shows the `ssh agent@<host> -p <externalPort>` connect string with a copy-to-clipboard button; warns when the user has not saved an inbound SSH public key in the Account modal's SSH section)

For singleton apps (`appType.singleton`) the header row shows a **Start** button (soft, `i-lucide-play`) when no instance is running, and hides it once one exists (Stop lives on the row itself). Multi-instance apps show **+ New Instance** (soft). A failed start other than 409 (already running) shows the error toast "Could not start app".

The pane uses the terminal theme surfaces (`--terminal-bg`, cards in `--terminal-bar-bg` / `--terminal-bar-border`) and less padding on phones. Status dots are `role="img"` named by their status; Stop buttons are larger on coarse pointers. **Copy SSH command** / **Copy code …** use `copyText()` (works on plain-http LAN origins): a check icon for 1.5s, or the toast "Copy failed — select the text and copy it manually"; the SSH command is `select-all`. `useApps` fetches `/api/app-types` once per page load (cached promise, reset on error); instance polling (5s) pauses while the Apps tab is hidden and drops responses for a previous worker.

VS Code tunnel auth persists per worker in the agent-data volume (`~/.vscode` symlinked to `.agent-data/.vscode`) — survives restarts, rebuilds, and archive/unarchive. Stopping and re-starting the app from the UI does not re-require auth.

## Log Pane

Centralized log viewer opened via **Logs** in the System tab's Tools card (or the quick switcher). Each click opens a new independent Logs tab (type `logs`) — multiple log panes can coexist and be arranged side-by-side. All instances share the same underlying module-level log state (one WebSocket, one in-memory entry buffer), so the panes stay in lock-step but each has its own viewport, scroll position, and tab identity.

**Architecture** (`LogPane.vue` + `useLogs` composable):
- `useLogs()` manages module-level singleton state: log entries (a `shallowRef` array), filter state, WebSocket connection, lazy-load state (`loadingMore`, `loadingInitial`, `hasMoreOlder`, `liveTick`). Every ingested entry is stamped once with a stable key `_k` (monotonic counter) and a preformatted `_t` timestamp (`HH:MM:SS.mmm`, one shared `Intl.DateTimeFormat`); rows render with `:key="entry._k"` + `v-memo`.
- The filter watcher, the page-visibility watcher and `filteredEntries` live in one detached `effectScope`, so all Logs tabs share one filtered list (returned as-is when no filter is active) and one history fetch per filter change.
- **Socket lifecycle**: a subscriber count (mount / unmount of Logs panes) drives the `/ws/logs` connection — the first pane fetches history and connects, the last one closes the socket (entries are kept). After the page has been hidden for 60s the socket closes too; when the page is shown again with a Logs pane open it refetches history and reconnects. Auto-reconnect after 3s on an unexpected disconnect.
- **Live ingest**: WebSocket entries are buffered and appended once per animation frame as a new array (one render and one `liveTick` bump per frame, however fast lines arrive).
- On first mount, fetches 500 most recent entries via `GET /api/logs`, then switches to WebSocket for live updates
- **Lazy load**: scrolling within ~80px of the top calls `loadMore()`, which fetches the next older page via `GET /api/logs?until=<oldest>&limit=500` and prepends the result. Scroll position is anchored to the same content via a `scrollHeight` delta. A spinner ("Loading older entries…") shows during fetch; a "Beginning of logs" marker shows once no more pages are available.
- **Auto-scroll**: a `liveTick` ref bumped only when the WebSocket pushes a new entry triggers scroll-to-bottom (so pagination prepends never trigger an unwanted jump). On first paint, the pane snaps to the bottom once entries arrive.
- **Soft cap (50,000 entries)** with conditional eviction: only culls from the front when the user is at the bottom (`autoScroll === true`). Evicted entries are still on disk and can be re-fetched via scroll-up.
- Filters propagate to both the server (paginated fetches use them) and the client (live entries are gated client-side). Changing a filter refetches the most recent page from scratch via an internal `filterEpoch`.
- Filter bar: source toggles **Orchestrator**, **Worker**, **Traefik**, level toggles **Debug**, **Info**, **Warn**, **Error**, text search (300ms debounce). There is no toggle for the `rex` source yet — gateway entries show while no source filter is active. Filter buttons and the auto-scroll button expose `aria-pressed`; icon buttons are named "Auto-scroll to bottom" / "Clear all logs" (the latter asks "Clear all logs?" → **Clear logs**); the search field is "Search logs"; `.log-status-text` (Connected / Disconnected) is `role="status"`
- Color-coded badges: level (debug=gray, info=blue, warn=amber, error=red), source (orchestrator=purple, worker=green, traefik=orange) — from `--log-*` variables defined for light (`.log-pane`) and dark (`.dark .log-pane`) themes; all chrome text and badges are 12 px
- **Wrapping**: messages wrap (`.log-message`: `white-space: pre-wrap`, `overflow-wrap: anywhere`); badges, timestamp and source id stay on one line. The pane is an inline-size container: at 640px or narrower each row wraps with the message on its own line, the source id is capped at 40% and the search field takes a full line. Coarse pointers get ≥32px filter buttons
- Uses terminal CSS variables (`--terminal-*`) for seamless theme integration

## Polling

Every client-side poller goes through `composables/usePolling.ts`:

- `createPoller(fn, intervalMs, enabled, { immediate? })` — self-rescheduling `setTimeout` loop (`start` / `stop` / `trigger` / `dispose`). Runs never overlap; `trigger()` during a run queues exactly one rerun. It only runs while `enabled()` is true; when that turns true again after a pause, the next run is due one interval after the last one, so data that went stale meanwhile refreshes at once while quick flips cause no bursts. Callback errors are logged with `console.warn`.
- `usePolling(cb, ms, { enabled? })` — component-scoped (starts on mount, disposes on unmount, first run one interval after setup like `setInterval`). Pauses while the page is hidden or offline (`isPageActive()`: `visibilitychange` + `online` / `offline`) **and** while the hosting pane tab is not shown (`PANE_ACTIVE_KEY`, provided by `PaneTabHost`).
- `createSharedPoller(fn, ms)` → `{ use, trigger }` — one module-level poll for data many components read: it runs while at least one subscriber (`use()` during setup) is mounted and the page is active, fetching at once for the first subscriber. Used for the worker list (`useContainers`, 10s; `refresh()` applies only the newest response, and nothing while a reorder holds updates), the archived list (`useArchivedWorkers`, 10s; `index.vue` subscribes to both for the whole dashboard), port mappings and domain mappings (10s), worker metrics (10s) and usage (5 min). Mutations call `trigger()` instead of waiting for the next tick.
- `utils/assign-if-changed.ts` — `assignIfChanged(ref, next)` assigns only when the JSON differs, so an unchanged poll result does not re-render its readers. A failed poll keeps the last data.
- Pane-scoped polls pause while their tab is hidden behind another tab of the group and refresh at once when it is shown again (if stale): Apps instances (5s), Desktop / Editor service status (5s), tmux windows (`useTmuxTabs`, 3s, `createPoller` enabled by `paneActive && isPageActive()`; `windows` is only reassigned when the `index:name:active` signature changes). Hidden terminal tabs keep their WebSockets.
- Not polled: environments (`useEnvironments` fetches once per page, after each change and when the Environments modal opens), SSH keys and Rex status (loaded when their Account section is shown), `useDomainMappings().status` (once on first use, retried after a failure), `/api/app-types` (once per page load). The usage panel's "Nm ago" clock (30s) uses `usePolling`, so it pauses while the page is hidden.

## Progressive Web App

The dashboard is an installable PWA, built from plain files in `orchestrator/public/` plus a client plugin — no PWA module.

**Manifest** (`public/site.webmanifest`): `id` / `scope` / `start_url` `/`, `display: standalone`, `orientation: any`, `background_color` / `theme_color` `#0d1117` (the dark page background), `lang: en`, `categories`, `launch_handler.client_mode: ["focus-existing", "auto"]`, and two icon sets — `purpose: any` (`android-chrome-192x192/512x512.png`) and `purpose: maskable` (`maskable-icon-192x192/512x512.png`). The maskable icons put the artwork inside the 40% safe circle on a `#0b111e` fill (the tile colour, so Android adaptive icons show no white frame). Regenerate them from `orchestrator/` with ImageMagick:

```bash
magick public/android-chrome-512x512.png -background '#0b111e' -flatten -resize 72% -gravity center -extent 512x512 -alpha off -depth 8 -strip public/maskable-icon-512x512.png
magick public/maskable-icon-512x512.png -resize 192x192 -alpha off -depth 8 -strip public/maskable-icon-192x192.png
```

**Head** (`nuxt.config.ts` → `app.head`): `<html lang="en">`; viewport `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content` (`viewport-fit=cover` enables the safe-area padding, `resizes-content` makes Android shrink the layout for the soft keyboard; pinch-zoom is never disabled); `application-name`, `mobile-web-app-capable`, `apple-mobile-web-app-capable`, `apple-mobile-web-app-title` (`Agentor`), `apple-mobile-web-app-status-bar-style` (`default`), `format-detection: telephone=no`. The manifest link has `crossorigin="use-credentials"`, so it still loads (and the app stays installable) behind the dashboard's Traefik basic auth. `theme-color` is the single reactive meta in `app.vue` (see **Branding**). `routeRules` serve `/sw.js`, `/offline.html` and `/site.webmanifest` with `cache-control: no-cache`.

**Service worker** (`public/sw.js`) — an offline / server-unreachable fallback for page navigations, nothing else:
- Handles only top-level same-origin `GET` document navigations, network-first: a network error or a `502` / `503` / `504` (what Traefik answers while the orchestrator restarts) gets the cached `offline.html`, everything else the network response.
- Never answers anything under the `BYPASS` prefixes: `/api/`, `/_nuxt/`, `/_nuxt_icon`, `/ws/`, `/editor/`, `/desktop/`, `/mcp`, `/.well-known/`. On Chromium they are also registered as static routes (`event.addRoutes`, source `network`, called from the install handler), so the editor / desktop iframes' subresource requests never even start the worker. **Every new server path prefix that is navigated to directly (proxies, OAuth, downloads) belongs in `BYPASS`.**
- Caches only `offline.html` (cache `agentor-offline-v2` — bumped when the dark colour changed to `#0d1117`) — no app HTML or assets (Nitro serves `/_nuxt/` immutable). `skipWaiting()` + `clients.claim()`; `activate` deletes older `agentor-*` caches. **Bump `CACHE` whenever `offline.html` changes.** Kill switch: ship a `sw.js` whose install / activate handler calls `self.registration.unregister()` — browsers re-check the file on every navigation.

**Unreachable ≠ signed out** (`middleware/auth.global.ts`): when the session check fails without an HTTP answer (network error) or with a 5xx, the route guard does not send the user to `/login`; with the service worker controlling the page it opens `/offline.html` (which returns to the dashboard once the server answers). A real 401 / no session still goes to `/login`, and without a worker (dev, plain-http LAN) the behaviour is unchanged.

**Offline page** (`public/offline.html`): self-contained (inline CSS / JS, the mark as a `data:` URI — nothing may load from the unreachable server), follows the colour mode from `localStorage['nuxt-color-mode']` (default dark `#0d1117`, light `#f9fafb`, OS scheme for `system`), safe-area padded. It shows "Agentor is unreachable", "You are offline, or the server is restarting. This page reconnects automatically.", a **Retry** button and an `aria-live` status ("Checking again in N s."). It polls `/api/health` every 5s and checks at once on the `online` event (browsers report a network before it carries traffic, so a bare `online` never reloads straight back into the offline page), and once the server answers it reloads (or goes to `/` when opened directly as `/offline.html`; **Retry** does the same). Reloads within 60s of each other count as consecutive (`sessionStorage['agentor-offline-reloads']`); after 3 the interval backs off to 30s.

**Registration** (`app/plugins/pwa.client.ts`): calls `initPwa()` first, then registers `/sw.js` (scope `/`, `updateViaCache: 'none'`) after `window` load — only in production builds and secure contexts (HTTPS or localhost). The outcome is exposed as `<html data-pwa-sw="unsupported|dev|insecure|registered|failed">`. The dev server unregisters our root-scope worker (a leftover from a production build would keep answering navigations) and leaves code-server's own worker under `/editor/<id>/` alone. Plain-http LAN addresses get neither a worker nor installation; the dashboard works as before.

**Install UX** (`composables/usePwa.ts` + `components/PwaInstallButton.vue`, in the sidebar footer between the account button and Sign out): `initPwa()` (module-level, idempotent) captures `beforeinstallprompt` (with `preventDefault`, so no mini-infobar), clears it on `appinstalled` and sets the `launchQueue` consumer. `usePwa()` returns `canInstall` (a prompt is available and the app is not standalone) → an icon-only **Install app** button (`i-lucide-monitor-down`) that opens the browser's prompt once and then disappears; and `showIosHint` (iPhone / iPad / iPadOS, not standalone, not dismissed — iOS has no install prompt) → an **Add to Home Screen** share button whose popover says "Tap Share, then Add to Home Screen." with **Dismiss** (persisted in `localStorage['agentor-ios-install-hint-dismissed']`). Nothing renders once the app runs installed (`useDevice().isStandalone`).

**Launches**: with `launch_handler: focus-existing` an app launch is routed into the open window. The consumer ignores plain `/` launches and the document's own load (also after the route guard redirected it), and navigates the window to a deep link — e.g. an MCP OAuth authorize URL opened from another app.

**After an orchestrator self-update** `useUpdates.pollHealth()` keeps the "Reconnecting..." overlay up until the replacement answers — a healthy probe only counts after an observed outage or after ~30s (15 probes) — and then reloads the page, so every client (incl. an installed app without a reload button) runs the new build.

**Launch screen** (`app/spa-loading-template.html`): a fixed full-viewport `#0d1117` screen (`#f9fafb` under `html.light`) with the 192px app icon bridges the installed app's splash screen and the first render; Nuxt removes it after mount. An inline script reloads the page when a `/_nuxt/` asset fails to load while it is still up (prefetch hints excepted — the app mounts without them; e.g. `net::ERR_NETWORK_CHANGED` on a phone switching networks — otherwise the screen would never go away), at most 3 times a minute (`sessionStorage['agentor-boot-reloads']`).

**Icons are served locally** (`nuxt.config.ts` → `icon`): `@nuxt/icon` with `provider: 'server'`, `localApiEndpoint: '/_nuxt_icon'` (outside `/api/`, which the auth middleware would 401 on the login page), the `lucide` collection (`@iconify-json/lucide`) in the server bundle, and an explicit `clientBundle.icons` list (Nuxt UI internals + always-visible chrome such as the sidebar header, worker cards and the archived section, 56 icons) that renders without any request. The browser never calls `api.iconify.design`. Use `i-lucide-*` for new icons and add one to `clientBundle.icons` when it is visible on first paint. `clientBundle.scan` stays off: its regex treats Tailwind classes such as `ps-4` as icon collections, and a collection that is not installed fails the production build.

**iOS home-screen apps** keep their own cookie jar (sign in again inside the app) and open new tabs in Safari, where the user is signed out — so `ServicePane` hides **Open in tab** when `navigator.standalone` is true.

## Mobile & Touch Layout

Phones, tablets and short landscape screens get the same dashboard; the terminal-specific parts are in **Terminal Input, Selection & Touch**.

- **Shell**: the `index.vue` root is `.app-shell isolate` — fixed, sized to the visual viewport (`--app-height` / `--app-offset-top` from `plugins/viewport.client.ts`), safe-area padded. `isolate` makes it a stacking context, so the overlay, backdrop and expand button stay below the body-level portals of modals, menus, tooltips and toasts (a modal opened from the phone overlay is painted on top of it).
- **Mobile mode** (`useSidebarResize`: `matchMedia('(max-width: 767px), (pointer: coarse) and (max-height: 500px)')`, evaluated during setup so phones never paint the inline sidebar): the sidebar starts collapsed (transient, never persisted — leaving mobile mode, e.g. when docked DevTools close, restores the persisted collapse state) and opens as an overlay `min(320px, 100vw − 56px)` wide (+ the left inset), sized to the visual viewport (it follows the soft keyboard), safe-area padded, with a shadow, contained overscroll and a strip of tappable backdrop. It closes on a backdrop tap, on Escape (unless a dialog or menu is open — that closes first) and whenever a pane opens (the `onWorkerPaneOpened` callback of `useWorkerActions`, so also after create, import, rebuild and Logs). While it is open `<main>` is `inert`. Only the opening slide animates. Landscape phones (`max-height: 500px`) get a compact sidebar header (no subtitle, smaller mark).
- **Focus & inertness**: a collapsed sidebar is `inert`. Collapsing focuses the expand button, expanding focuses the **Collapse sidebar** button (not the first sidebar button — the theme buttons sit in tooltips, which open on programmatic focus). When the overlay closes because a pane opened, focus moves to the expand button only if it was lost or still inside the overlay. A **Skip to panes** link (visible on keyboard focus) jumps to `<main id="main-content">`.
- **Expand button** (`.sidebar-expand-fab`, `title="Expand sidebar"`, `aria-expanded="false"`, 32px) sits at the top-left inside the first pane tab bar. While the sidebar is collapsed `<main>` sets `--pane-leading-inset: 40px`, and the top-left leaf's `PaneGroupTabBar` pads its left edge by it, so the button never covers a tab.
- **Sidebar handle** (desktop layout only): a focusable `role="separator"` (`aria-label="Resize sidebar"`, `aria-valuenow` / `aria-valuemin` / `aria-valuemax`); ArrowLeft / ArrowRight resize by 16px and persist. Dragging uses Pointer Events with pointer capture (mouse, touch, pen; primary button only), is delta-based and rAF-coalesced, and keeps the 120px collapse threshold; `touch-action: none` and a ±12px hit area on coarse pointers. Pane separators work the same way (see **Split Pane Layout**).
- **Phone modal sheets** (CSS contract in `main.css`): add `modal-sheet` to the UModal `content` slot, `modal-sheet-body` to its scrolling body and `modal-sheet-footer` to its action row. Below 640px the dialog fills the visual viewport (it follows the soft keyboard) and the footer is sticky with safe-area padding — also when it is a direct child of `.modal-sheet-body` and the content is short; wider screens keep the centred dialog. Every dashboard modal follows it (see **Modals & Forms**).
- **Touch polish** (global rules in `main.css`): larger targets on coarse pointers (`pointer-coarse:` variants; sidebar tabs, filter, card and footer buttons, drag handles); `touch-action: manipulation` and no tap highlight on buttons, links, labels, selects and tabs; no iOS long-press callout or text selection on tabs and drag handles; on iOS touch devices `input` / `select` / `textarea` are forced to 16px so focusing them does not zoom the page; inset keyboard focus rings on sidebar tabs, the filter, system links, the expand button and pane tabs; `prefers-reduced-motion` turns off the sidebar slide and spinner / pulse animations.
- **Auth pages** (login, setup, OAuth consent): one `<main>` landmark each with `min-h-dvh` and safe-area padding; errors are `role="alert"`; setup's Password / Passkey toggle is a `role="group"` "Sign-in method" with `aria-pressed` buttons; the email fields turn off autocapitalize / autocorrect / spellcheck.
- **Empty pane area** (`TerminalPlaceholder`): on the terminal background. Without workers: "Create a worker from the sidebar to get started" plus **Create worker**. With workers: "Open a worker" and a list (`aria-label="Workers"`, sidebar order, at most 6 + "and N more in the sidebar") with **Open terminal** (`aria-label` "Open terminal of <name>") for running workers, **Start** ("Start <name>") for stopped ones and a status badge otherwise, plus **New worker**. Both open the New Worker modal through `useDashboardModals()` (state key `create-worker-modal-open`).

## Modals & Forms

- **Dialog names**: without its `title` prop Nuxt UI's `UModal` renders only an empty, visually hidden `DialogTitle`, so a modal that draws its own heading would point `aria-labelledby` at an empty element (`main.css` hides that empty `<h2>` from assistive tech, so each dialog has exactly one level-2 heading). `useDialogLabel()` returns `{ titleId, content }`; use `<UModal :content="content">` + `<h2 :id="titleId">`. Every dashboard modal is named by its heading (New Worker, `<name> — Settings`, Environments, Account settings, System Settings, Users, Upload to Workspace, Quick switcher, and the confirm dialog by its title), so tests find them with `getByRole('dialog', { name })`.
- **DevTools (dev server only)**: `plugins/devtools-overlays.client.ts` cancels Reka UI's `dismissableLayer.pointerDownOutside` / `focusOutside` events coming from `nuxt-devtools-frame` / `nuxt-devtools-inspect-panel` and re-enables pointer events on the inspector panel, so the Component Inspector can be used on an open modal without dismissing it.
- **Sheets**: all modals use the `modal-sheet*` contract (full-screen on phones, sticky action rows: New Worker Create / Import / Cancel, Worker Settings Save / Save & Rebuild / Close, the environment editor's Create / Update / Cancel (Close when read-only) and Reset to defaults, Upload / Cancel upload, System Settings Close).
- **Busy and dirty modals**: New Worker is not dismissible while creating or importing; Worker Settings asks before discarding unsaved changes; the Upload and Import flows show progress and offer **Cancel upload**.
- **System Settings** (`SettingsModal.vue`): `/api/settings` is fetched each time the modal opens (not at dashboard load, where non-admins got a 403). Sections render generically (also unknown sections and object / list values) with an icon per section (incl. the **Rex Gateway** section), a **Filter settings** search, **Expand all** / **Collapse all** buttons, `data-settings-section="<id>"` and `aria-expanded` on each section; a failed load shows an error with **Retry**; Close sits in the footer; on phones each setting stacks its label above its value.
- **Users** (`UsersModal.vue`): **New user** form (name, email, optional **Username** — `new-user-username`, placeholder = the suggestion from the email — password, role), rows show `@username` (`user-username`) before the email, rows (`data-user-row`) with avatar and role / you / banned badges, **Make admin** / **Demote**, **Reset password** (inline form "New password" + **Set password** → "Password updated for <email>"), **Delete** (confirm); per-row busy states; errors are `role="alert"`; on phones a row's actions wrap onto their own line.
- **Upload** (`UploadModal.vue` + `FileDropZone.vue`): the drop zone (`role="button"`, `aria-label="Choose files to upload"`, Enter / Space, focus ring) opens a plain multi-file picker ("or click to choose files", on touch devices "Tap to choose files"); a separate **Choose a folder** button opens the folder picker where the browser supports `webkitdirectory`. The upload runs through `uploadWithProgress` with a progress bar (`data-testid="upload-progress"`) and **Cancel upload**. Per-file remove buttons are named `Remove <name>`; errors are `role="alert"`. The same `FileDropZone` (single-file mode, `inputTestId`, custom `label` / `title` / `accept`) serves the bundle import.
- **Text sizes**: nothing below `text-xs` (12px) — no `text-[8–11px]` classes, and `UBadge` `sm` / `xs` are overridden in `app.config.ts`.

## Removed

The overhaul removed, with no replacement UI: the Capabilities, Instructions and Init Scripts modals (and `ListEditorModal`, `useCapabilities`, `useInstructions`, `useInitScripts`, `useInitScriptSync`, `useCrudResource`), every init-script preset dropdown, the Import Worker modal and its sidebar button (now New Worker → Import from bundle), the separate Stopped / Archived / Ports / Domains sidebar tabs, the tab badges and the "More tabs" overflow menu, the per-panel collapse states, the card's scrolling icon-button strip with its wheel handling and the image id, the inline two-step confirm buttons ("Confirm remove" / "Confirm reset" / "Confirm revoke") and every native `confirm()` / `prompt()`.
