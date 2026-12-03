import { readonly, shallowRef } from 'vue';

/**
 * App-wide confirmation dialog. Replaces the browser's native `confirm()`
 * (which blocks the page, can't be styled, and can't name its buttons after
 * the action). A single `<ConfirmDialog />` mounted in `app.vue` renders the
 * pending request; callers just await `confirm(...)`.
 *
 * The confirm button is labelled with `confirmLabel` (e.g. "Remove",
 * "Archive"), so tests and assistive tech can target it by name.
 */
export interface ConfirmOptions {
  title: string;
  description?: string;
  /** Label of the confirming button — name it after the action ("Remove"). */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive actions use `error` (the default), neutral ones `primary`. */
  color?: 'error' | 'warning' | 'primary' | 'neutral';
  icon?: string;
}

interface PendingConfirm extends ConfirmOptions {
  id: number;
  resolve: (confirmed: boolean) => void;
}

// Module-level singleton: the dashboard is a client-only SPA (ssr: false), so
// there is exactly one app instance and no cross-request state to leak.
const pending = shallowRef<PendingConfirm | null>(null);
let nextId = 1;

export function useConfirm() {
  function confirm(options: ConfirmOptions): Promise<boolean> {
    // A new request supersedes an unanswered one (treated as "cancel").
    pending.value?.resolve(false);
    return new Promise<boolean>((resolve) => {
      pending.value = { ...options, id: nextId++, resolve };
    });
  }
  return { confirm };
}

/** Internal: state + settle function for `ConfirmDialog.vue`. */
export function useConfirmState() {
  function settle(confirmed: boolean) {
    const current = pending.value;
    if (!current) return;
    pending.value = null;
    current.resolve(confirmed);
  }
  return { pending: readonly(pending), settle };
}
