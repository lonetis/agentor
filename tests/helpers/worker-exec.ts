import type { APIRequestContext } from '@playwright/test';

/**
 * Helpers that act from INSIDE a worker through `POST /api/containers/:id/exec`
 * (bash as the `agent` user, cwd /workspace, the worker's environment loaded).
 *
 * Exec runs in the worker's network namespace, so a `curl` it starts reaches
 * the orchestrator from the worker's own address on the Docker network — the
 * address the worker-self routes identify the caller by (together with the
 * worker token, which `workerCurl` sends from `$AGENTOR_WORKER_TOKEN`). That makes these
 * helpers a fast, terminal-free replacement for typing commands into a tmux
 * WebSocket: stdout comes back separately from the command, so assertions read
 * exactly what the command printed (no echoed input to filter out).
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  /** Server-side limit for the command (default 60, max 600). */
  timeoutSeconds?: number;
  /** Absolute working directory (default /workspace). */
  cwd?: string;
}

/** Single-quote a string for bash. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `command` with `bash -c` inside the worker. Throws when the exec route
 * itself fails (non-200: worker unknown, not running, …); a failing command is
 * NOT an error — check `exitCode`.
 */
export async function execInWorker(
  request: APIRequestContext,
  workerId: string,
  command: string,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutSeconds = opts.timeoutSeconds ?? 60;
  const res = await request.post(`${BASE_URL}/api/containers/${workerId}/exec`, {
    data: { command, timeoutSeconds, ...(opts.cwd ? { cwd: opts.cwd } : {}) },
    // The route answers once the command finished (or was killed at its limit).
    timeout: (timeoutSeconds + 45) * 1000,
  });
  const text = await res.text();
  if (res.status() !== 200) {
    throw new Error(`exec in worker ${workerId} failed: HTTP ${res.status()} ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as ExecResult;
}

/** Like `execInWorker`, but throws unless the command exits 0; returns stdout. */
export async function execOk(
  request: APIRequestContext,
  workerId: string,
  command: string,
  opts: ExecOptions = {},
): Promise<string> {
  const r = await execInWorker(request, workerId, command, opts);
  if (r.exitCode !== 0) {
    throw new Error(`command exited ${r.exitCode}: ${command}\nstdout: ${r.stdout.slice(-1000)}\nstderr: ${r.stderr.slice(-1000)}`);
  }
  return r.stdout;
}

export interface WorkerHttpResponse<T = any> {
  status: number;
  /** Response headers of the final response, names lower-cased. */
  headers: Record<string, string>;
  /** Raw response body. */
  text: string;
  /** The body parsed as JSON, or the raw text when it is not JSON. */
  body: T;
}

export interface WorkerCurlOptions {
  /** JSON request body (sets `Content-Type: application/json`). */
  json?: unknown;
  /** Raw request body (no content type added). */
  data?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** curl `--max-time` in seconds (default 60). */
  timeoutSeconds?: number;
  /**
   * The `X-Agentor-Worker-Token` header worker-self routes require: `true`
   * (default) sends the worker's own token, read inside the worker from
   * `$AGENTOR_WORKER_TOKEN`; `false` sends none; a string sends that value
   * (e.g. a forged or another worker's token).
   */
  workerToken?: boolean | string;
}

function parseHeaderBlock(raw: string): Record<string, string> {
  // `-D` writes every response of the exchange (e.g. a 100 Continue first);
  // the last block is the final response.
  const blocks = raw.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
  const last = blocks[blocks.length - 1] ?? '';
  const headers: Record<string, string> = {};
  for (const line of last.split(/\r?\n/).slice(1)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return headers;
}

/**
 * Make an HTTP request with curl from inside the worker to
 * `$ORCHESTRATOR_URL<urlPath>` (`urlPath` starts with `/`). The path is sent
 * as given (`--path-as-is`), so dot-segment / percent-encoding tricks reach the
 * server unchanged. Bodies travel base64-encoded through the command, so any
 * content is safe.
 */
export async function workerCurl<T = any>(
  request: APIRequestContext,
  workerId: string,
  method: string,
  urlPath: string,
  opts: WorkerCurlOptions = {},
): Promise<WorkerHttpResponse<T>> {
  if (!urlPath.startsWith('/')) throw new Error(`workerCurl: urlPath must start with "/" (got ${urlPath})`);
  const maxTime = opts.timeoutSeconds ?? 60;
  const payload = opts.json !== undefined ? JSON.stringify(opts.json) : opts.data;
  const headers: Record<string, string> = {
    ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...opts.headers,
  };
  const lines = ['t=$(mktemp -d)'];
  let dataArg = '';
  if (payload !== undefined) {
    lines.push(`printf %s ${shq(Buffer.from(payload, 'utf8').toString('base64'))} | base64 -d > "$t/req"`);
    dataArg = '--data-binary @"$t/req"';
  }
  let headerArgs = Object.entries(headers).map(([k, v]) => `-H ${shq(`${k}: ${v}`)}`).join(' ');
  const token = opts.workerToken ?? true;
  if (token === true) headerArgs += ' -H "X-Agentor-Worker-Token: $AGENTOR_WORKER_TOKEN"';
  else if (typeof token === 'string') headerArgs += ` -H ${shq(`X-Agentor-Worker-Token: ${token}`)}`;
  lines.push(
    `code=$(curl -sS --path-as-is --max-time ${maxTime} -X ${shq(method.toUpperCase())} ${headerArgs} ${dataArg} `
      + `-D "$t/hdr" -o "$t/body" -w '%{http_code}' "\${ORCHESTRATOR_URL%/}"${shq(urlPath)}) `
      + `|| { rc=$?; rm -rf "$t"; echo "curl failed (exit $rc)" >&2; exit 97; }`,
  );
  lines.push(`printf '%s\\n%s\\n%s\\n' "$code" "$(base64 -w0 < "$t/hdr")" "$(base64 -w0 < "$t/body")"`);
  lines.push('rm -rf "$t"');

  const r = await execInWorker(request, workerId, lines.join('\n'), { timeoutSeconds: maxTime + 15 });
  if (r.exitCode !== 0) {
    throw new Error(`curl ${method} ${urlPath} inside worker ${workerId} failed (exit ${r.exitCode}): ${r.stderr.slice(-500)}`);
  }
  if (r.truncated) throw new Error(`curl ${method} ${urlPath}: response too large for the exec output cap`);
  // The last three lines are code, headers and body (each base64, so without
  // newlines); strip only printf's final newline — an empty body (202 / 204)
  // is an empty last line.
  const out = r.stdout.replace(/\n$/, '').split('\n');
  if (out.length < 3) throw new Error(`curl ${method} ${urlPath}: unexpected output ${JSON.stringify(r.stdout.slice(0, 300))}`);
  const [code, hdrB64, bodyB64] = out.slice(-3);
  const text = Buffer.from(bodyB64 ?? '', 'base64').toString('utf8');
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON — keep the text
  }
  return {
    status: Number(code),
    headers: parseHeaderBlock(Buffer.from(hdrB64 ?? '', 'base64').toString('utf8')),
    text,
    body: body as T,
  };
}

/**
 * Call a worker-self route from inside the worker:
 * `$ORCHESTRATOR_URL/api/worker-self/<path>` (`path` with or without a leading
 * slash; a path starting with `/api/` is used as is).
 */
export async function workerSelf<T = any>(
  request: APIRequestContext,
  workerId: string,
  method: string,
  path: string,
  jsonBody?: unknown,
  opts: Omit<WorkerCurlOptions, 'json'> = {},
): Promise<WorkerHttpResponse<T>> {
  const rel = path.startsWith('/') ? path : `/${path}`;
  const urlPath = rel.startsWith('/api/') ? rel : `/api/worker-self${rel}`;
  return workerCurl<T>(request, workerId, method, urlPath, { ...opts, ...(jsonBody !== undefined ? { json: jsonBody } : {}) });
}

export interface BootPhase {
  id: string;
  label: string;
  status: string;
  kind: string;
  critical: boolean;
  exitCode: number | null;
  durationMs: number | null;
}

export interface BootStatus {
  state: 'booting' | 'ready' | 'failed' | string;
  startedAt: string;
  readyAt: string | null;
  settingsSource: string | null;
  log: string;
  phases: BootPhase[];
}

/** The worker's `/run/agentor/boot-status.json`, or null when it has none yet. */
export async function readBootStatus(request: APIRequestContext, workerId: string): Promise<BootStatus | null> {
  const r = await execInWorker(request, workerId, 'cat /run/agentor/boot-status.json 2>/dev/null || true', { timeoutSeconds: 20 });
  const text = r.stdout.trim();
  if (!text) return null;
  return JSON.parse(text) as BootStatus;
}

class BootFailedError extends Error {}

/**
 * Poll the worker's boot status (through exec) until its boot reached `ready`.
 * Pass `previousStartedAt` (the `startedAt` of an earlier boot) after a restart
 * or rebuild, so the status of the boot that is being replaced does not count.
 * Throws when the boot failed or did not finish in time; returns the status.
 */
export async function waitForWorkerReady(
  request: APIRequestContext,
  workerId: string,
  opts: { timeoutMs?: number; previousStartedAt?: string } = {},
): Promise<BootStatus> {
  const timeoutMs = opts.timeoutMs ?? 150_000;
  const deadline = Date.now() + timeoutMs;
  let last = 'no boot status yet';
  while (Date.now() < deadline) {
    try {
      const status = await readBootStatus(request, workerId);
      if (status) {
        last = `state ${status.state} (started ${status.startedAt})`;
        if (status.startedAt !== opts.previousStartedAt) {
          if (status.state === 'failed') {
            throw new BootFailedError(`worker ${workerId} boot failed: ${JSON.stringify(status.phases.filter((p) => p.status !== 'done'))}`);
          }
          if (status.state === 'ready') return status;
        }
      }
    } catch (err) {
      if (err instanceof BootFailedError) throw err;
      // Not running yet (409), mid-rebuild (404/500), torn read — poll again.
      last = err instanceof Error ? err.message.slice(0, 200) : String(err);
    }
    await sleep(1500);
  }
  throw new Error(`worker ${workerId} did not finish booting within ${timeoutMs} ms (${last})`);
}

/** A boot phase by id. */
export function bootPhase(status: BootStatus, id: string): BootPhase | undefined {
  return status.phases.find((p) => p.id === id);
}

/**
 * Create an environment owned by the caller that keeps test workers cheap:
 * no Docker-in-Docker (so no privileged container and no `-docker` volume),
 * full network access. `overrides` win. Returns the created environment.
 */
export async function createLightEnvironment(
  request: APIRequestContext,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; name: string; [key: string]: unknown }> {
  const res = await request.post(`${BASE_URL}/api/environments`, {
    data: {
      name: `t2-env-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      networkMode: 'full',
      dockerEnabled: false,
      ...overrides,
    },
  });
  const text = await res.text();
  if (res.status() !== 201) throw new Error(`creating an environment failed: HTTP ${res.status()} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Delete an environment, ignoring errors (cleanup). */
export async function deleteEnvironmentQuietly(request: APIRequestContext, id: string | undefined): Promise<void> {
  if (!id) return;
  // Forced: also when a worker still uses it (it moves to the default environment).
  await request.delete(`${BASE_URL}/api/environments/${id}?force=true`).catch(() => undefined);
}
