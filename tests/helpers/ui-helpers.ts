import { Page, Locator, expect } from '@playwright/test';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

// ─── Sidebar tabs ──────────────────────────────────────────────────────────

/** The four sidebar sections (`[data-tab-id]` on the tab buttons). System is admin-only. */
export type SidebarTabId = 'workers' | 'mappings' | 'usage' | 'system';

/**
 * Tab labels of earlier versions, mapped to the tab that now holds their
 * content: Stopped / Archived live in the Workers tab (filter + archived
 * section), Ports / Domains in the Mappings tab.
 */
const TAB_BY_LABEL: Record<string, SidebarTabId> = {
  workers: 'workers',
  stopped: 'workers',
  archived: 'workers',
  mappings: 'mappings',
  ports: 'mappings',
  domains: 'mappings',
  usage: 'usage',
  system: 'system',
};

/** The sidebar tab id for a (current or legacy) tab label. */
export function sidebarTabId(label: string): SidebarTabId {
  const id = TAB_BY_LABEL[label.trim().toLowerCase()];
  if (!id) throw new Error(`Unknown sidebar tab "${label}" (tabs: workers, mappings, usage, system)`);
  return id;
}

/** The tab button of a sidebar section. */
export function sidebarTab(page: Page, id: SidebarTabId): Locator {
  return page.locator(`aside nav[aria-label="Sidebar sections"] [data-tab-id="${id}"]`);
}

/** Switch the sidebar to a section and wait until it is the current tab. */
export async function openSidebarTab(page: Page, id: SidebarTabId): Promise<void> {
  const tab = sidebarTab(page, id);
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-current', 'true');
}

/**
 * Click a sidebar tab by its label. Accepts the current labels (Workers,
 * Mappings, Usage, System) and the legacy ones: "Stopped" opens the Workers tab
 * with the Stopped filter, "Archived" opens the Workers tab with the archived
 * section expanded, "Ports" / "Domains" open the Mappings tab.
 */
export async function selectSidebarTab(page: Page, tabLabel: string): Promise<void> {
  await openSidebarTab(page, sidebarTabId(tabLabel));
  const key = tabLabel.trim().toLowerCase();
  if (key === 'stopped') await setWorkerFilter(page, 'Stopped');
  if (key === 'archived') await expandArchived(page);
}

/** Assert that the sidebar tab holding a (current or legacy) label's content exists. */
export async function expectSidebarTabExists(page: Page, tabLabel: string): Promise<void> {
  await expect(sidebarTab(page, sidebarTabId(tabLabel))).toBeVisible({ timeout: 15_000 });
}

// ─── Workers tab: filter, cards, card menu, archived section ───────────────

export type WorkerFilterLabel = 'All' | 'Running' | 'Stopped';

/** A button of the "Filter workers" group (names read "All (3)", "Running (2)", …). */
export function workerFilterButton(page: Page, filter: WorkerFilterLabel): Locator {
  return page.getByTestId('worker-filter').getByRole('button', { name: new RegExp(`^${filter} \\(\\d+\\)$`) });
}

/** Select a worker filter in the Workers tab (the tab must be open). */
export async function setWorkerFilter(page: Page, filter: WorkerFilterLabel): Promise<void> {
  const button = workerFilterButton(page, filter);
  await expect(button).toBeVisible({ timeout: 15_000 });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** A worker card in the sidebar, by its exact display name (the article is named after it). */
export function workerCard(page: Page, name: string): Locator {
  return page.locator('aside').getByRole('article', { name, exact: true });
}

/** Wait until a worker card shows the given status (`data-status`). */
export async function expectWorkerCardStatus(page: Page, name: string, status: string, timeout = 60_000): Promise<void> {
  await expect(workerCard(page, name)).toHaveAttribute('data-status', status, { timeout });
}

export type WorkerPaneButton = 'Terminal' | 'Editor' | 'Desktop' | 'Apps';

/** Wait for a worker to be running and click one of its view buttons (opens a pane). */
export async function openWorkerPane(page: Page, name: string, pane: WorkerPaneButton): Promise<void> {
  const card = workerCard(page, name);
  await expect(card).toHaveAttribute('data-status', 'running', { timeout: 60_000 });
  await card.getByRole('button', { name: pane, exact: true }).click();
}

/** Open a worker card's "More actions" menu and return the menu. */
export async function openWorkerMenu(page: Page, name: string): Promise<Locator> {
  const card = workerCard(page, name);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible({ timeout: 10_000 });
  return menu;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A menu item by its label. Matches the start of the accessible name, so items
 * with keyboard hints ("Move up ⌥ ↑") are found by their label alone, while
 * "Start" never matches "Restart".
 */
export function menuItem(menu: Locator, label: string): Locator {
  return menu.getByRole('menuitem', { name: new RegExp(`^${escapeRegExp(label)}(\\s|$)`) });
}

/** Open a worker card's "More actions" menu and choose an item. */
export async function chooseWorkerMenuItem(page: Page, name: string, label: string): Promise<void> {
  const menu = await openWorkerMenu(page, name);
  await menuItem(menu, label).click();
}

/** The archived section's header button in the Workers tab (rendered while archived workers exist). */
export function archivedToggle(page: Page): Locator {
  return page.locator('aside button[aria-controls="archived-list"]');
}

/** Expand the Archived section of the Workers tab (collapsed by default). */
export async function expandArchived(page: Page): Promise<void> {
  const toggle = archivedToggle(page);
  await expect(toggle).toBeVisible({ timeout: 15_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

/** An archived worker card (a group named "Archived worker <name>"). */
export function archivedCard(page: Page, name: string): Locator {
  return page.locator('aside').getByRole('group', { name: `Archived worker ${name}`, exact: true });
}

// ─── Confirm dialog (replaces the native confirm()) ────────────────────────

/** The app-wide confirm dialog. */
export function confirmDialogLocator(page: Page): Locator {
  return page.getByTestId('confirm-dialog');
}

/**
 * Answer the confirm dialog that a destructive action opened: click its button
 * named `buttonName` ("Remove", "Archive", "Rebuild", "Delete", "Close tab",
 * "Clear logs", … or "Cancel") and wait for the dialog to close.
 */
export async function confirmDialog(page: Page, buttonName: string): Promise<void> {
  const dialog = confirmDialogLocator(page);
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: buttonName, exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
}

// ─── Buttons with tooltips ─────────────────────────────────────────────────

/**
 * Find a button inside a container by its tooltip text. Every icon button's
 * accessible name equals its tooltip, so the role lookup answers first; the
 * slow path hovers each button and reads the Reka UI tooltip (page.mouse.move —
 * locator.hover does not reliably open Reka tooltips).
 */
export async function findButtonByTooltip(
  card: Locator,
  page: Page,
  tooltipText: string,
): Promise<Locator> {
  const byName = card.getByRole('button', { name: tooltipText, exact: true });
  if (await byName.count() > 0 && await byName.first().isVisible()) return byName.first();

  const buttons = card.locator('button');
  const count = await buttons.count();
  for (let i = count - 1; i >= 0; i--) {
    const btn = buttons.nth(i);
    await btn.scrollIntoViewIfNeeded();
    const box = await btn.boundingBox();
    if (!box) continue;
    await page.mouse.move(0, 0);
    await page.locator('[role="tooltip"]').first().waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    try {
      const tooltip = page.locator('[role="tooltip"]');
      await tooltip.first().waitFor({ state: 'visible', timeout: 5000 });
      const text = await tooltip.first().textContent();
      if (text?.trim() === tooltipText) return btn;
    } catch {
      // tooltip didn't appear in time, try next button
    }
  }
  throw new Error(`No button with tooltip "${tooltipText}" found in card`);
}

/**
 * Check whether a button with the given tooltip text exists in the card.
 */
export async function hasButtonWithTooltip(
  card: Locator,
  page: Page,
  tooltipText: string,
): Promise<boolean> {
  try {
    await findButtonByTooltip(card, page, tooltipText);
    return true;
  } catch {
    return false;
  }
}

// ─── Navigation & modals ───────────────────────────────────────────────────

/**
 * Navigate to the dashboard and wait for it to fully load.
 *
 * Retries on `NETWORK_CHANGED` — chromium can spuriously throw this on
 * inner-DinD when a netlink event arrives mid-navigation (Docker adding or
 * removing a veth). Real network problems still surface (after the retry
 * budget is exhausted). A build asset failing the same way is handled by the
 * app's launch screen, which reloads the page.
 *
 * `url` defaults to `BASE_URL`; passkey specs pass the Traefik origin.
 */
export async function goToDashboard(page: Page, url: string = BASE_URL): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      lastErr = undefined;
      break;
    } catch (e) {
      lastErr = e;
      if (!String(e).includes('NETWORK_CHANGED')) throw e;
    }
  }
  if (lastErr) throw lastErr;
  // Wait for the sidebar to render
  await page.waitForSelector('text=Agentor', { timeout: 15_000 });
}

/** The sidebar's "New Worker" button. */
export function newWorkerButton(page: Page): Locator {
  return page.locator('aside').getByRole('button', { name: 'New Worker', exact: true });
}

/**
 * Click the sidebar's "New Worker" button to open the create modal.
 */
export async function openCreateWorkerModal(page: Page): Promise<void> {
  await newWorkerButton(page).click();
  await expect(page.getByRole('dialog', { name: 'New Worker' })).toBeVisible({ timeout: 10_000 });
}

/**
 * Create a worker via the New Worker modal and wait for the modal to close.
 * Returns the display name that was used (the typed one, or the suggestion).
 */
export async function createWorkerViaUI(page: Page, options?: { displayName?: string }): Promise<string> {
  await openCreateWorkerModal(page);
  const dialog = page.getByRole('dialog', { name: 'New Worker' });
  const nameInput = dialog.getByLabel('Display name');
  if (options?.displayName) await nameInput.fill(options.displayName);
  const name = (await nameInput.inputValue()) || (await nameInput.getAttribute('placeholder')) || '';
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  return name;
}

/**
 * Wait for a worker card to show the given status.
 */
export async function waitForContainerStatus(
  page: Page,
  nameOrDisplay: string,
  status: string,
  timeoutMs = 90_000,
): Promise<void> {
  await page.waitForFunction(
    ({ name, expectedStatus }) => {
      for (const card of document.querySelectorAll<HTMLElement>('aside article.worker-card')) {
        const nameEl = card.querySelector('.worker-card-name');
        if (nameEl?.textContent?.includes(name) && card.dataset.status === expectedStatus.toLowerCase()) return true;
      }
      return false;
    },
    { name: nameOrDisplay, expectedStatus: status },
    { timeout: timeoutMs },
  );
}

/**
 * Click the "Environments" button in the sidebar to open the environments modal.
 */
export async function openEnvironmentsModal(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Environments', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Environments' })).toBeVisible({ timeout: 10_000 });
}

/**
 * Click the collapse sidebar button.
 */
export async function collapseSidebar(page: Page): Promise<void> {
  await page.click('button[title="Collapse sidebar"]');
  await page.waitForTimeout(300);
}

/**
 * Click the expand sidebar button.
 */
export async function expandSidebar(page: Page): Promise<void> {
  await page.click('button[title="Expand sidebar"]');
  await page.waitForTimeout(300);
}

/**
 * The display names of the worker cards in the sidebar, in list order.
 */
export async function getVisibleContainers(page: Page): Promise<string[]> {
  const names = await page.locator('aside article.worker-card .worker-card-name').allTextContents();
  return names.map((n) => n.trim()).filter(Boolean);
}

// ─── Stubbed worker lists ──────────────────────────────────────────────────

/** A minimal ContainerInfo for stubbed `/api/containers` responses. */
export function fakeWorker(overrides: Record<string, unknown> & { id: string; displayName: string }): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    containerId: '0123456789ab0123456789ab0123456789ab0123456789ab0123456789ab0123',
    containerName: `agentor-worker-${overrides.id}`,
    imageName: 'agentor-worker:latest',
    imageId: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'running',
    userId: 'fake-user',
    createdAt: now,
    updatedAt: now,
    repos: [],
    mounts: [],
    ...overrides,
  };
}

/**
 * Serve `workers` for every `GET /api/containers` of this page (the worker list
 * poll), so a test sees exactly these workers whatever other tests created.
 */
export async function stubWorkerList(page: Page, workers: Record<string, unknown>[]): Promise<void> {
  await page.route(
    (url) => url.pathname === '/api/containers',
    (route) => route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workers) })
      : route.continue(),
  );
}

// ─── Native dialogs (legacy) ───────────────────────────────────────────────

/**
 * Accept the next native browser dialog. The dashboard no longer uses native
 * confirm() / prompt() — destructive actions open the confirm dialog, answered
 * with `confirmDialog(page, '<action>')`.
 */
export function acceptNextConfirm(page: Page): void {
  page.once('dialog', dialog => dialog.accept());
}

/** Dismiss the next native browser dialog (see `acceptNextConfirm`). */
export function dismissNextConfirm(page: Page): void {
  page.once('dialog', dialog => dialog.dismiss());
}
