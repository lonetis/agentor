import type { ContainerStatus } from '~/types';
import { shortName } from './container-name';

/** Colours accepted by Nuxt UI's UBadge / UButton / UAlert `color` prop. */
export type BadgeColor = 'primary' | 'secondary' | 'success' | 'info' | 'warning' | 'error' | 'neutral';

/** The user-facing label of a worker (live or archived): its display name, or
 * the short id when a label was never set. One helper so every list, tab and
 * mapping row shows the same text. */
export function workerLabel(worker: { id: string; displayName?: string | null } | null | undefined): string {
  if (!worker) return '';
  return worker.displayName?.trim() || shortName(worker.id);
}

const STATUS_COLORS: Record<ContainerStatus, BadgeColor> = {
  running: 'success',
  stopped: 'neutral',
  creating: 'warning',
  removing: 'warning',
  error: 'error',
};

/** Badge colour for a worker status (running = green, error = red, …). */
export function workerStatusColor(status: ContainerStatus | string | null | undefined): BadgeColor {
  return STATUS_COLORS[status as ContainerStatus] ?? 'neutral';
}

/** True while the container is being created or removed (show a spinner). */
export function isTransitionalStatus(status: ContainerStatus | string | null | undefined): boolean {
  return status === 'creating' || status === 'removing';
}

/** Why a worker shows `error`, for the status badge tooltip. The API has no
 * error text: a worker whose container could not be (re)created keeps an empty
 * `containerId`, otherwise Docker reported the container in an error state. */
export function workerErrorHint(worker: { status: ContainerStatus | string; containerId?: string }): string | null {
  if (worker.status !== 'error') return null;
  return worker.containerId
    ? 'Docker reports the container in an error state. Restart or rebuild the worker; System → Logs has the details.'
    : 'The container could not be created. Rebuild the worker to try again; System → Logs has the details.';
}
