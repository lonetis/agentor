import { createError } from 'h3';
import { DEFAULT_EXPOSE_APIS, PLATFORM_ACCESS_LEVELS } from '../../shared/types';
import type { ExposeApis, NetworkMode, PlatformAccess } from '../../shared/types';
import { NETWORK_MODES, type EnvironmentPatch } from './environments';
import { parseEnabledGitProviderIds } from './git-providers';
import { isValidMemoryLimit } from './docker';
import { isReservedEnvironmentEnvVar } from './user-env-store';

export const MAX_ENVIRONMENT_NAME_LENGTH = 100;
/** Upper bound for a setup / init script (environment or worker). The scripts
 * are fetched live by the worker; the cap keeps a runaway paste from bloating
 * the stores and every worker's boot payload. */
export const MAX_SCRIPT_BYTES = 64 * 1024;
const MAX_ENV_VARS_BYTES = 64 * 1024;
const MAX_ALLOWED_DOMAINS = 1000;
/** A hostname, optionally with a leading `*.` wildcard. Anything else (spaces,
 * slashes, `#`, …) would corrupt the worker's dnsmasq allow-list. */
const DOMAIN_RE = /^(\*\.)?[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62}))*\.?$/;

function bad(message: string): never {
  throw createError({ statusCode: 400, statusMessage: message });
}

/** Validate a script field (string within `MAX_SCRIPT_BYTES`). */
export function parseScript(value: unknown, field: string): string {
  if (typeof value !== 'string') bad(`${field} must be a string`);
  if (Buffer.byteLength(value) > MAX_SCRIPT_BYTES) bad(`${field} must be at most ${MAX_SCRIPT_BYTES} bytes`);
  return value;
}

/** Parse and validate an environment create/update body — the single parser
 * behind `POST /api/environments`, `PUT /api/environments/:id` and anything
 * else that writes environments.
 *
 * Returns only the fields present in the body (`null` counts as absent, except
 * for `enabledGitProviderIds` where null means "all providers"). With
 * `partial: false` (create) `name` is required; defaults for the rest are
 * applied by `EnvironmentStore.create`. `exposeApis` may be partial — it is
 * merged onto the existing (or default) flags by the store. Read-only and
 * unknown keys (`id`, `builtIn`, `userId`, timestamps, removed fields such as
 * `enabledCapabilityIds`) are ignored, so a client may send back a fetched
 * environment as-is. Throws a 400 for every invalid field. */
export function parseEnvironmentInput(body: unknown, opts: { partial: boolean }): EnvironmentPatch {
  if (body === null || body === undefined) body = {};
  if (typeof body !== 'object' || Array.isArray(body)) bad('Request body must be a JSON object');
  const b = body as Record<string, unknown>;
  const has = (key: string) => b[key] !== undefined && b[key] !== null;
  const out: EnvironmentPatch = {};

  if (has('name')) {
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name must be a non-empty string');
    const name = b.name.trim();
    if (name.length > MAX_ENVIRONMENT_NAME_LENGTH) bad(`name must be at most ${MAX_ENVIRONMENT_NAME_LENGTH} characters`);
    out.name = name;
  } else if (!opts.partial) {
    bad('name is required');
  }

  if (has('cpuLimit')) {
    if (typeof b.cpuLimit !== 'number' || !Number.isFinite(b.cpuLimit) || b.cpuLimit < 0) {
      bad('cpuLimit must be a non-negative number (0 = unrestricted)');
    }
    out.cpuLimit = b.cpuLimit;
  }

  if (has('memoryLimit')) {
    if (typeof b.memoryLimit !== 'string') bad('memoryLimit must be a string');
    const memoryLimit = b.memoryLimit.trim();
    if (memoryLimit && !isValidMemoryLimit(memoryLimit)) {
      bad('memoryLimit must be empty (unrestricted) or a size such as 512m, 4g or 1.5gb');
    }
    out.memoryLimit = memoryLimit;
  }

  if (has('networkMode')) {
    if (!NETWORK_MODES.includes(b.networkMode as NetworkMode)) {
      bad(`Invalid networkMode (expected one of: ${NETWORK_MODES.join(', ')})`);
    }
    out.networkMode = b.networkMode as NetworkMode;
  }

  if (has('allowedDomains')) {
    if (!Array.isArray(b.allowedDomains)) bad('allowedDomains must be an array of domain names');
    const domains: string[] = [];
    for (const d of b.allowedDomains) {
      if (typeof d !== 'string') bad('allowedDomains must be an array of domain names');
      const domain = d.trim();
      if (!domain) continue;
      if (domain.length > 253 || !DOMAIN_RE.test(domain)) bad(`Invalid domain in allowedDomains: "${domain}"`);
      if (!domains.includes(domain)) domains.push(domain);
    }
    if (domains.length > MAX_ALLOWED_DOMAINS) bad(`allowedDomains may hold at most ${MAX_ALLOWED_DOMAINS} entries`);
    out.allowedDomains = domains;
  }

  for (const key of ['includePackageManagerDomains', 'dockerEnabled'] as const) {
    if (has(key)) {
      if (typeof b[key] !== 'boolean') bad(`${key} must be a boolean`);
      out[key] = b[key] as boolean;
    }
  }

  if (has('envVars')) {
    if (typeof b.envVars !== 'string') bad('envVars must be a string of KEY=VALUE lines');
    if (Buffer.byteLength(b.envVars) > MAX_ENV_VARS_BYTES) bad(`envVars must be at most ${MAX_ENV_VARS_BYTES} bytes`);
    // Same line rules as the worker boot (phase env): trimmed, blank lines and
    // #-comments ignored, KEY=VALUE. A reserved name would only be skipped
    // there with a warning nobody sees — refuse it here instead.
    for (const raw of b.envVars.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const key = line.slice(0, line.indexOf('='));
      if (isReservedEnvironmentEnvVar(key)) {
        bad(`envVars: "${key}" is reserved (set by the orchestrator or used by the worker boot) and cannot be set by an environment`);
      }
    }
    out.envVars = b.envVars;
  }

  if (has('setupScript')) out.setupScript = parseScript(b.setupScript, 'setupScript');
  if (has('initScript')) out.initScript = parseScript(b.initScript, 'initScript');

  if (has('exposeApis')) {
    if (typeof b.exposeApis !== 'object' || Array.isArray(b.exposeApis)) bad('exposeApis must be an object of booleans');
    const known = Object.keys(DEFAULT_EXPOSE_APIS);
    const exposeApis: Partial<ExposeApis> = {};
    for (const [key, value] of Object.entries(b.exposeApis as Record<string, unknown>)) {
      if (!known.includes(key)) bad(`Unknown exposeApis key "${key}" (expected: ${known.join(', ')})`);
      if (typeof value !== 'boolean') bad(`exposeApis.${key} must be a boolean`);
      exposeApis[key as keyof ExposeApis] = value;
    }
    out.exposeApis = exposeApis;
  }

  if (has('platformAccess')) {
    if (!PLATFORM_ACCESS_LEVELS.includes(b.platformAccess as PlatformAccess)) {
      bad(`Invalid platformAccess (expected one of: ${PLATFORM_ACCESS_LEVELS.join(', ')})`);
    }
    out.platformAccess = b.platformAccess as PlatformAccess;
  }

  if (b.enabledGitProviderIds !== undefined) {
    const parsed = parseEnabledGitProviderIds(b.enabledGitProviderIds);
    if ('error' in parsed) bad(parsed.error);
    out.enabledGitProviderIds = parsed.ids;
  }

  return out;
}
