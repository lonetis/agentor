import type { WorkerSelfContext } from './worker-auth';
import { resolveWorkerEnvironment, workerPlatformAccess } from './worker-auth';
import { WORKER_ORCHESTRATOR_URL } from './worker-endpoint';
import { DEFAULT_EXPOSE_APIS } from '../../shared/types';
import type { ExposeApis, PlatformAccess } from '../../shared/types';

/**
 * The Agentor platform guide — one hardcoded document (`server/platform/
 * agentor-skill.md`, served as the `platform` server asset) that every worker
 * installs as the agent skill `agentor` at boot via
 * `GET /api/worker-self/platform-guide`. It is mostly static; a few
 * `{{PLACEHOLDER}}`s are filled per worker at request time:
 *
 *   {{WORKER_ID}}         the worker's UUID
 *   {{DISPLAY_NAME}}      its display name (at the time of the boot)
 *   {{ENVIRONMENT_NAME}}  its environment's name
 *   {{ORCHESTRATOR_URL}}  `ORCHESTRATOR_URL` as the worker sees it
 *   {{PLATFORM_ACCESS}}   `none` | `self` | `owner`
 *   {{EXPOSE_APIS}}       which worker-self APIs the environment exposes
 *
 * Placeholders belong in the body only (never in the YAML frontmatter). Unknown
 * placeholders are left as they are.
 */

const ASSET_BASE = 'assets:platform';
const ASSET_KEY = 'agentor-skill.md';

/** Server assets come back as a string, a Buffer / Uint8Array, or (for some
 * storage drivers) an ArrayBuffer — normalize to text. */
export function assetToText(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return String(raw);
}

let templatePromise: Promise<string> | null = null;

/** The raw guide. Cached per process in production; re-read in development so
 * edits to the asset show up without a restart. */
export function loadPlatformGuideTemplate(): Promise<string> {
  if (import.meta.dev) return readTemplate();
  templatePromise ??= readTemplate().catch((err) => {
    templatePromise = null;
    throw err;
  });
  return templatePromise;
}

async function readTemplate(): Promise<string> {
  const text = assetToText(await useStorage(ASSET_BASE).getItem(ASSET_KEY));
  if (!text.trim()) throw new Error(`platform guide asset ${ASSET_BASE}/${ASSET_KEY} is missing or empty`);
  return text;
}

export interface PlatformGuideVars {
  workerId: string;
  displayName: string;
  environmentName: string;
  orchestratorUrl: string;
  platformAccess: PlatformAccess;
  exposeApis: ExposeApis;
}

const EXPOSE_API_LABELS: Record<keyof ExposeApis, string> = {
  portMappings: 'port mappings',
  domainMappings: 'domain mappings',
  usage: 'usage',
};

function describeExposeApis(apis: ExposeApis): string {
  const keys = Object.keys(EXPOSE_API_LABELS) as (keyof ExposeApis)[];
  const on = keys.filter((k) => apis[k] !== false).map((k) => EXPOSE_API_LABELS[k]);
  const off = keys.filter((k) => apis[k] === false).map((k) => EXPOSE_API_LABELS[k]);
  if (off.length === 0) return `all exposed (${on.join(', ')})`;
  if (on.length === 0) return `none exposed (${off.join(', ')} disabled)`;
  return `${on.join(', ')} exposed; ${off.join(', ')} disabled`;
}

/** Fills the placeholders. Values are inserted verbatim (the guide is markdown
 * read by agents, not HTML), but line breaks are flattened so a display name
 * can't inject structure. */
export function renderPlatformGuide(template: string, vars: PlatformGuideVars): string {
  const flat = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const values: Record<string, string> = {
    WORKER_ID: vars.workerId,
    DISPLAY_NAME: flat(vars.displayName),
    ENVIRONMENT_NAME: flat(vars.environmentName),
    ORCHESTRATOR_URL: vars.orchestratorUrl,
    PLATFORM_ACCESS: vars.platformAccess,
    EXPOSE_APIS: describeExposeApis(vars.exposeApis),
  };
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => values[key] ?? match);
}

/** The guide as the calling worker should see it. */
export async function buildPlatformGuide(ctx: WorkerSelfContext): Promise<string> {
  const template = await loadPlatformGuideTemplate();
  const resolved = resolveWorkerEnvironment(ctx);
  return renderPlatformGuide(template, {
    workerId: ctx.workerId,
    displayName: ctx.container.displayName,
    environmentName: resolved.assignedMissing ? '(deleted environment)' : (resolved.environment?.name ?? 'default'),
    orchestratorUrl: WORKER_ORCHESTRATOR_URL,
    platformAccess: workerPlatformAccess(ctx, resolved),
    exposeApis: { ...DEFAULT_EXPOSE_APIS, ...resolved.environment?.exposeApis },
  });
}
