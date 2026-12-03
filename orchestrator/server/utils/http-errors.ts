import { createError } from 'h3';

/**
 * Re-throws an error that already carries an HTTP status code (i.e. it came
 * from `createError`), otherwise wraps it in a 500 Internal Server Error.
 *
 * Used by route handlers that guard a mutation with domain-level validation
 * (which throws 4xx `createError`s) but also want to translate unexpected
 * Docker/library errors into a useful 500 response.
 *
 * The `never` return type lets TypeScript treat this as a terminating call.
 */
export function rethrowAsHttpError(err: unknown, fallbackMessage = 'Operation failed'): never {
  const maybe = err as { statusCode?: unknown } | null;
  // Only preserve genuine HTTP error codes (4xx/5xx) from `createError`. A
  // library error carrying a non-error status — e.g. dockerode's 304 "container
  // already stopped" — must not surface as a bodyless HTTP 304; wrap it in a 500.
  if (maybe && typeof maybe.statusCode === 'number' && maybe.statusCode >= 400) throw err;
  const message = err instanceof Error ? err.message : fallbackMessage;
  throw createError({ statusCode: 500, statusMessage: message });
}

/** tmux's answer while a worker that just started has no tmux server or
 * session `main` yet (the boot creates both in its first phase). */
export const TMUX_NOT_READY_RE = /no server running|error connecting to|can't find session:? *main\b/i;

/** `rethrowAsHttpError` for tmux commands: a worker whose tmux session does
 * not exist yet (still starting) becomes a 409 and tmux's "can't find
 * window/pane" a 404 instead of a 500. */
export function rethrowTmuxError(err: unknown): never {
  if (err instanceof Error && TMUX_NOT_READY_RE.test(err.message)) {
    throw createError({ statusCode: 409, statusMessage: 'The worker\'s terminal session is not ready yet (the worker is still starting) — try again shortly' });
  }
  if (err instanceof Error && /can't find (window|pane|session)/i.test(err.message)) {
    throw createError({ statusCode: 404, statusMessage: 'tmux window not found' });
  }
  rethrowAsHttpError(err);
}
