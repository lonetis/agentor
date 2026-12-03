/**
 * Open state of the dashboard-level modals (mounted once in pages/index.vue),
 * so the sidebar, worker cards, the empty-pane placeholder and other modals can
 * open them without relaying events up the tree.
 */

export type AccountSection = 'profile' | 'env' | 'ssh' | 'agents' | 'rex' | 'mcp';

/** Delay before opening a modal right after another one closed, so the closing
 * dialog's exit transition and focus restore finish first (stacked backdrops). */
const MODAL_SWITCH_DELAY_MS = 300;

export function useDashboardModals() {
  // `create-worker-modal-open` predates this composable (tests and the
  // placeholder used it directly) — keep the key.
  const createWorkerOpen = useState<boolean>('create-worker-modal-open', () => false);
  const environmentsOpen = useState<boolean>('environments-modal-open', () => false);
  const environmentsFocusId = useState<string | undefined>('environments-modal-focus', () => undefined);
  const accountOpen = useState<boolean>('account-modal-open', () => false);
  const accountSection = useState<AccountSection | undefined>('account-modal-section', () => undefined);
  const systemSettingsOpen = useState<boolean>('system-settings-modal-open', () => false);
  const usersOpen = useState<boolean>('users-modal-open', () => false);

  function openCreateWorker() {
    createWorkerOpen.value = true;
  }

  /** Opens the Environments modal, optionally on one environment. Pass
   * `afterClosing: true` when called from another modal that is closing now. */
  function openEnvironments(focusEnvironmentId?: string, afterClosing = false) {
    environmentsFocusId.value = focusEnvironmentId;
    if (afterClosing) setTimeout(() => { environmentsOpen.value = true; }, MODAL_SWITCH_DELAY_MS);
    else environmentsOpen.value = true;
  }

  /** Opens Account settings, optionally on one section (e.g. `'ssh'`). */
  function openAccount(section?: AccountSection, afterClosing = false) {
    accountSection.value = section;
    if (afterClosing) setTimeout(() => { accountOpen.value = true; }, MODAL_SWITCH_DELAY_MS);
    else accountOpen.value = true;
  }

  return {
    createWorkerOpen,
    environmentsOpen,
    environmentsFocusId,
    accountOpen,
    accountSection,
    systemSettingsOpen,
    usersOpen,
    openCreateWorker,
    openEnvironments,
    openAccount,
  };
}
