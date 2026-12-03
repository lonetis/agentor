# Testing

## Overview

- **API tests**: headless, no browser needed, fast execution
- **UI tests**: Desktop Chrome (1920x1080), real browser interactions; phone specs (`mobile-layout`, `mobile-modals`, `terminal-touch`) switch to a 390x844 `hasTouch` / `isMobile` context with `test.use`
- **Terminal tests**: WebSocket-based command execution and agent CLI prompting
- **In-worker tests**: commands run inside a worker through the exec route (worker-self routes, the `agentor` CLI, boot phases, setup / init scripts, SSH keys, the worker MCP endpoint)
- Parallel execution with up to 8 workers (`TEST_WORKERS` env var overrides; CI forces 1)
- All tests independent and self-cleaning

Per-file test counts are tracked in [`tests/TESTS.md`](../tests/TESTS.md).

Unit tests (vitest) are planned but not yet implemented.

## Prerequisites

- Node.js 22+ (the native `WebSocket` is required; the runner image ships a newer Node)
- For host runs: Agentor dev environment running (`docker compose -f docker-compose.dev.yml up`), orchestrator accessible at `http://localhost:3000`
- For dockerized runs: only Docker

## Setup

```bash
cd tests
npm install
npx playwright install chromium
```

## Running Tests

### Dockerized runner (recommended)

```bash
cd tests && npm run test:docker                              # All tests
cd tests && npm run test:docker:api                          # API only
cd tests && npm run test:docker:ui                           # UI only
cd tests && npm run test:docker -- api/health.spec.ts        # Single file (note the `--`)
cd tests && npm run test:docker -- --project=api -g "health" # Pass-through any playwright flags
TEST_WORKERS=1 npm run test:docker -- api/x.spec.ts          # Serial
TEST_STACK_VARIANT=external npm run test:docker -- --project=api api/traefik-external.spec.ts
cd tests && npm run test:docker:clean                        # Wipe cached dockerd volume
```

The runner (`docker-compose.tests.yml`, one privileged container named `agentor-test-runner` — **one run at a time**) starts its own `dockerd`, builds `agentor-worker:latest` and `agentor-orchestrator:latest` from the mounted sources (incremental — the BuildKit cache lives on the persistent `agentor-test-runner-docker` volume), boots a fresh stack on `https://dash.docker.localhost` (Traefik with self-signed certs on `docker.localhost` + `docker2.localhost`, the GitLab mock), runs playwright and tears the stack down. Every run starts with an empty data volume. No host ports are exposed, so it coexists with a local agentor on `localhost:3000`. Only the two images are built — the Rex gateway runs the worker image, so it needs no extra build. Specs can drive the inner dockerd directly through the runner's `docker` CLI (e.g. to restart the orchestrator or inspect `agentor-rex`).

Things to know:
- Files under `tests/docker/` (`Dockerfile`, `stack.yml`, `test-entrypoint.sh`, `variants/`, `gitlab-mock/`) are baked into the runner image — after editing them run `docker compose -f docker-compose.tests.yml build test-runner` (or `run --build`).
- The runner's base image tag (`mcr.microsoft.com/playwright:vX.Y.Z-noble` in `tests/docker/Dockerfile`) must match `@playwright/test` in `tests/package.json` — bump both together.
- The host's `tests/node_modules` is reused inside the runner; reinstall on the host after changing test dependencies.
- A **stack variant** (`TEST_STACK_VARIANT=<name>`) layers `tests/docker/variants/<name>.yml` over the stack and sources `<name>.sh`; specs that need one skip themselves without it (`external`, `registry`, `restart`).
- `DEBUG_KEEP_ALIVE=1` keeps the stack up after the run.

### Host runs

```bash
# All tests (API + UI)
npm test

# API tests only (no browser needed)
npm run test:api

# UI tests only
npm run test:ui

# UI tests with visible browser
npm run test:headed

# UI debug mode (headed, slow motion, single worker)
npm run test:debug

# Specific test file
npx playwright test api/health.spec.ts

# View HTML report after run
npm run test:report
```

Run the whole suite once, save the output, then re-run only the failing files.

## Default Failure Artifacts

Failed tests automatically produce all debug artifacts — no flags needed:

| Artifact | Default | Kept for |
|----------|---------|----------|
| Traces | `retain-on-failure` | Failed tests (DOM snapshots, network, console, actions) |
| Video | `retain-on-failure` | Failed tests (full browser session recording) |
| Screenshots | `only-on-failure` | Failed tests (final page state) |
| Retries | 2 | All tests get up to 2 automatic retries (both locally and in CI) |

All artifacts are saved in `test-results/<test-folder>/` and linked from the HTML report (`npm run test:report`).

## Debugging & Dev Output

### Viewing Failure Artifacts

After a test fails, open the HTML report to inspect all captured artifacts:

```bash
npm run test:report
```

Click a failed test to see its traces, video, and screenshots inline. Or open a trace file directly:

```bash
npx playwright show-trace test-results/<test-folder>/trace.zip
```

### Recording Everything (Including Passing Tests)

By default, artifacts are only kept for failures. To capture everything:

```bash
# Traces for all tests
npm run test:trace

# Video for all tests
npx playwright test --video on

# All artifacts for all tests
npx playwright test --trace on --video on --screenshot on
```

### Headed Mode & Slow Motion

```bash
# Headed (visible browser)
npm run test:headed

# Debug mode (headed + slow motion 200ms + single worker)
npm run test:debug

# Custom slow motion
npx playwright test --project=ui --headed --slowmo 500
```

### Playwright Inspector (Step-Through Debugging)

```bash
# Open inspector for a specific test
npx playwright test ui/dashboard.spec.ts --debug

# Or add page.pause() in test code for a breakpoint
```

### Useful CLI Flags

```bash
# Run only tests matching a regex
npx playwright test -g "should create worker"

# Run with verbose output (each test name + status)
npx playwright test --reporter=list

# Run single worker (no parallelism, easier to debug)
npx playwright test --workers=1

# Combine multiple flags for a full debug session
npx playwright test ui/sidebar.spec.ts --headed --slowmo 200 --trace on --video on --workers=1
```

### Output Locations

All artifacts are written to `test-results/` (gitignored):

| Artifact | Flag | Location |
|----------|------|----------|
| HTML report | always | `playwright-report/` |
| Traces | `--trace` | `test-results/<test>/trace.zip` |
| Videos | `--video` | `test-results/<test>/*.webm` |
| Screenshots | `--screenshot` | `test-results/<test>/*.png` |

The dockerized runner wipes `tests/.auth`, `tests/test-results` and `tests/playwright-report` at the start of each run (so `--last-failed` does not work there).

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `BASE_URL` | `http://localhost:3000` | Orchestrator URL |
| `TEST_WORKERS` | 8 | Parallel Playwright workers |
| `CI` | - | Set to reduce workers to 1 |
| `TEST_STACK_VARIANT` | - | Dockerized runner: stack variant to layer over the default stack |

## Typecheck

```bash
cd orchestrator && npm run typecheck   # nuxt prepare && vue-tsc -b --noEmit
```

## Writing New Tests

### API Tests

1. Create `tests/api/<feature>.spec.ts`
2. Import `ApiClient` from `../helpers/api-client`
3. Use `createWorker()` / `cleanupWorker()` for tests that need a container
4. Return `{ status, body }` tuples and assert on both

### UI Tests

1. Create `tests/ui/<feature>.spec.ts`
2. Import helpers from `../helpers/ui-helpers`
3. Use Playwright's `page` fixture for browser interactions
4. Target elements by role and accessible name or the helpers (`workerCard(page, name)`, `openSidebarTab(page, 'workers')`, `confirmDialog(page, 'Remove')`, …)

### Tests Needing a Container

Use `createWorker()` in `beforeAll`/`beforeEach` with `cleanupWorker()` in matching teardown. Worker creation has a 90s timeout. `createWorker()` only waits for the container to run; when a test depends on the boot inside the container (setup scripts ran, init windows started, the `agentor` skill and MCP server installed), wait for `waitForWorkerBooted()` / `waitForWorkerReady()` — they read `/run/agentor/boot-status.json`.

Workers on the default environment run Docker-in-Docker (privileged, with a `-docker` volume). Unless a test needs Docker inside the worker, create it on a light environment (`createTestEnvironment()` / `createLightEnvironment()`: `dockerEnabled: false`) and delete that environment after the worker.

### Tests Acting From Inside a Worker

`tests/helpers/worker-exec.ts` runs commands inside a worker through `POST /api/containers/:id/exec` (bash as `agent`, the worker's environment loaded). Exec runs in the worker's network namespace, so a `curl` it starts reaches the orchestrator from the worker's own address — what the worker-self routes authenticate, together with the worker token (the helpers add `X-Agentor-Worker-Token: $AGENTOR_WORKER_TOKEN`; pass `workerToken: false` or another token to test the refusal). Use it instead of typing into a tmux WebSocket: stdout comes back separately from the command.

- `execInWorker(request, id, command, opts)` → `{ exitCode, stdout, stderr, … }` (throws only when the exec route fails); `execOk()` throws unless the command exits 0 and returns stdout; `shq()` single-quotes for bash
- `workerCurl()` / `workerSelf(request, id, method, path, body?)` — HTTP from inside the worker, e.g. against `/api/worker-self/*` (also `ApiClient.workerSelfRequest()`)
- `readBootStatus()`, `waitForWorkerReady()`, `bootPhase()` — the boot's machine-readable state

Assert on values the shell or the server computed (an echoed literal proves nothing).

### Serial Tests

Use `test.describe.serial` when tests share state (e.g., stop then restart a container).

## Conventions

### Parallel Safety
- Tests use unique display names with `Date.now()` to avoid collisions
- No `cleanupAllWorkers` in `afterEach` (causes race conditions in parallel runs)
- Each test cleans up only resources it created
- **The default environment is shared by nearly every spec.** A test that edits it must be serial, touch only inert fields, restore it in `finally` (or call `POST /api/environments/:id/reset` as admin) and never rename it — or run in a stack variant
- **A worker that rebuilds or restarts itself** (worker-self, `agentor rebuild`, the worker MCP endpoint) kills the call that triggered it: poll its state from the outside (`waitForWorkerRunning`)

### Selectors
- Worker cards are `<article class="worker-card rounded-lg">` named after the worker (`workerCard(page, name)` = `getByRole('article', { name, exact: true })` in the sidebar; the old `.rounded-lg` + `.filter({ hasText })` still matches), with `data-status` for the status; lifecycle actions live in the card's **More actions** menu (`openWorkerMenu()`, `chooseWorkerMenuItem()`)
- Sidebar tabs are `[data-tab-id="workers|mappings|usage|system"]`; `selectSidebarTab()` maps the old labels (Stopped → Workers + Stopped filter, Archived → Workers + archived section, Ports / Domains → Mappings)
- Destructive actions open the app's confirm dialog (`[data-testid="confirm-dialog"]`), not a native `confirm()` — answer it with `confirmDialog(page, '<button name>')`; `page.on('dialog')` no longer fires
- Account modal sections are tabs — click the section tab before using its fields (hidden panels stay in the DOM)
- `getByText('Text', { exact: true })` to avoid case-insensitive substring matches
- `h1:has-text("Agentor")` instead of `text=Agentor` (avoids matching container names)
- Role queries with accessible names work for the dashboard chrome: dialogs are named by their heading (`getByRole('dialog', { name: 'New Worker' })`), icon buttons by their tooltip text, pane tabs are `role="tab"` in the `Open panes` tablist. Use `exact: true` for short names — e.g. `Close` also matches `Close <tab label>`, `Close composer` and `Close text view`
- A hidden file input (the bundle import's `import-file`) accepts `setInputFiles` but is not `toBeVisible`

### Service Workers & Mobile Emulation
- The `ui` project sets `serviceWorkers: 'block'`, so a production build's PWA worker never intercepts navigations and `page.route` stubs keep working. Only `ui/pwa.spec.ts` opts in (`serviceWorkers: 'allow'` + Chromium `--ignore-certificate-errors`, because Chromium refuses to register a worker whose script comes from a self-signed origin even with `ignoreHTTPSErrors`; the launch option makes that file use its own Playwright worker)
- Phone specs use `test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })`. In that context the sidebar starts collapsed (open it via `button[title="Expand sidebar"]`) and modals are full-screen sheets
- An emulated iPhone / iPad user agent (or a macOS host with `maxTouchPoints > 1`) renders an extra footer button **Add to Home Screen** between the account button and Sign out; set `localStorage['agentor-ios-install-hint-dismissed'] = '1'` via `addInitScript` if a test counts footer buttons

### Timeouts
- Container creation: 90s (workers take time to start Docker containers)
- Running status: 60s (waiting for container start)
- Boot finished inside the container: up to 120s
- UI assertions: 5-15s default
- Global test timeout: 120s
- WebSocket connect: 10s
- Shell prompt after connect: 15s (wait until the pane runs the init shell — its start command contains `init-window` — and shows a `$` prompt before typing)
- Simple command output: 10-30s
- Agent CLI readiness: 120s
- Agent LLM response: 120s
- Per-test (agent prompting): 300s

### Conditional Skips
- **Traefik integration tests**: Skipped when `BASE_DOMAINS` is not configured
- **Agent prompting tests**: Skipped when the admin user has no agent credentials configured (`/api/account/env-vars` API keys, `/api/account/agent-credentials` OAuth file status)
- **Domain mappings UI**: Some tests skipped when `BASE_DOMAINS` is not set
- **PWA service-worker tests** (`ui/pwa.spec.ts`): skipped when `<html data-pwa-sw>` is `dev`, `insecure`, `unsupported` or `failed`. They run against the dockerized stack (production build on `https://dash.docker.localhost`)
- **GitLab specs** (`api/gitlab*.spec.ts`, `ui/gitlab-repo-input.spec.ts`): skipped unless the `gitlab-mock` provider exists — the dockerized stack provides it
- **Stack-variant specs** (`traefik-external`, `registry-credentials`, `startup-worker-owner`): skipped unless their `TEST_STACK_VARIANT` is active

### Terminal WebSocket Tests
- Uses Node.js native `WebSocket` via `TerminalWsClient` helper
- ANSI escape codes stripped for clean pattern matching
- Serial tests sharing one worker container for efficiency
- Named tmux windows created/cleaned up per test (window 0 `main` can be neither renamed nor killed)

## Test Helpers

### `api-client.ts`
Typed wrapper for the API endpoints. Every method returns `{ status, body }` tuples. Covers containers (incl. reorder and async rebuild), tmux, apps, port/domain mappings, environments (incl. reset), archived workers, account (env vars, inbound SSH key, SSH key library, Rex, agent credentials, OAuth apps), users, updates, usage, git providers, settings, logs, metrics, export/import, and a `workerSelfRequest()` that calls a worker-self route from inside a worker.

### `worker-lifecycle.ts`
`createWorker(request, overrides?)` creates a worker (unique display name) and waits for it to be running (90s). `waitForWorkerRunning()`, `waitForWorkerBooted()` (boot finished inside the container), `cleanupWorker(request, id)` (idempotent stop + remove with retries), `uniquePort()`, and `createTestEnvironment()` / `cleanupEnvironment()` for a light environment without Docker-in-Docker.

### `worker-exec.ts`
Acting from inside a worker through the exec route — see **Tests Acting From Inside a Worker**.

### `terminal-ws.ts`
WebSocket terminal client with ANSI stripping for pattern matching. `TerminalWsClient` connects to the terminal WebSocket, sends commands, and waits for output patterns; `runInFreshWindow()` reads computed output from a fresh tmux window. Also provides credential detection for agent prompting tests.

### `ui-helpers.ts`
Page helpers for the current dashboard markup: `goToDashboard`, sidebar tabs (`sidebarTab`, `openSidebarTab`, `selectSidebarTab` with legacy labels), the worker filter (`setWorkerFilter`), worker cards (`workerCard`, `expectWorkerCardStatus`, `openWorkerPane`, `openWorkerMenu`, `chooseWorkerMenuItem`, `menuItem`), the archived section (`expandArchived`, `archivedCard`), the confirm dialog (`confirmDialog`), modals (`openCreateWorkerModal`, `createWorkerViaUI`, `openEnvironmentsModal`), sidebar collapse / expand, `findButtonByTooltip`, and `fakeWorker()` / `stubWorkerList()` for stubbed worker lists.

### `test-users.ts`
Create / sign in / delete regular (non-admin) test users through `/api/users`: `createTestUser()`, `signInBrowserAsUser(context, …)` for UI tests, `signedInContext(email, password)` for an API request context acting as that user, `deleteTestUser()` (also sweeps the user's data).

### `mcp.ts`
MCP test client. `connectMcp(session)` connects an MCP SDK client through the real OAuth flow (RFC 9728 discovery, dynamic client registration, PKCE, token exchange) with the signed-in `session` approving on the consent screen; `connectMcpWithToken(token)` skips OAuth. `registerPublicClient` / `authorizationRequest` / `approveAuthorization` / `requestTokens` / `obtainTokens` drive individual OAuth steps; `callJson` / `callError` / `resultText` unwrap tool results. MCP tools are generated from the OpenAPI spec, so a route's tool name is `snake_case(operationId)`.

### `webauthn.ts`
Installs Chrome DevTools Protocol's virtual WebAuthn authenticator for passkey tests.

## Maintaining FEATURES.md

`tests/FEATURES.md` is the canonical feature inventory — every user-facing feature must be listed there. It drives test coverage decisions.

### When to Update
- **Adding a new feature**: Add a new section or subsection to FEATURES.md describing all user-facing behaviors
- **Modifying an existing feature**: Update the relevant section to reflect changed behavior
- **Removing a feature**: Remove the section from FEATURES.md

### Structure
- Organized by UI area / feature category (numbered sections)
- Each feature lists all observable behaviors, states, and interactions
- API endpoints listed with their methods, paths, and validation rules
- Sections separated by `---` horizontal rules

### Guidelines
- Be exhaustive: list every button, state, validation, edge case
- Use imperative descriptions: "Page loads with..." not "The page should load with..."
- Include conditional behaviors (e.g., "only shown when X is configured")
- Document both happy paths and error states

## Maintaining TESTS.md

`tests/TESTS.md` documents the test suite — counts, structure, and design decisions.

### When to Update
- **Adding new test files**: Add the file to the appropriate table (API or UI) with test count and coverage description
- **Adding tests to existing files**: Update the test count for that file
- **Adding new helpers**: Update the Test Structure and helper sections
- **Changing test patterns**: Update the Design Decisions section

### Test Count Accuracy
Count with Playwright's listing (exact: it expands looped tests and ignores conditional `test.skip(...)` calls inside test bodies, which a grep over `test(` would count):
```bash
cd tests
npx playwright test --list ui | grep -oE "› ui/[a-z0-9-]+\.spec\.ts" | sort | uniq -c
npx playwright test --list api | grep -oE "› api/[a-z0-9-]+\.spec\.ts" | sort | uniq -c
```

Update the overview totals (~N tests), per-category totals, and per-file counts in the tables.
