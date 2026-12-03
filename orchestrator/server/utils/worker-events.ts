/**
 * Lightweight in-process notifications about worker changes, emitted by
 * `ContainerManager` (lifecycle, settings, order, tmux windows). Listeners —
 * today only the Rex gateway sync — use them to react at once instead of
 * waiting for their next poll. Fire-and-forget: a listener must never throw
 * into the caller, and nothing may depend on an event being delivered (the
 * listeners poll as well).
 *
 * No imports, so `container.ts` can use it without an import cycle.
 */

export type WorkerEventKind =
  | 'create'
  | 'stop'
  | 'restart'
  | 'rebuild'
  | 'archive'
  | 'unarchive'
  | 'remove'
  | 'settings'
  | 'reorder'
  | 'tmux';

export interface WorkerEvent {
  /** Owner of the worker. */
  userId: string;
  /** The worker's UUID `id` (empty for `reorder`, which concerns a whole list). */
  workerId: string;
  kind: WorkerEventKind;
}

type Listener = (event: WorkerEvent) => void;

const listeners = new Set<Listener>();

/** Subscribe; returns the unsubscribe function. */
export function onWorkerEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitWorkerEvent(userId: string | undefined, workerId: string, kind: WorkerEventKind): void {
  if (!userId) return;
  for (const listener of listeners) {
    try {
      listener({ userId, workerId, kind });
    } catch {
      // A broken listener must not break a worker operation.
    }
  }
}
