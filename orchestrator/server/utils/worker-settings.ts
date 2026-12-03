import { createError } from 'h3';
import type { AuthContext } from './auth-helpers';
import { MAX_DISPLAY_NAME_LENGTH } from './validation';
import { validateMounts, protectedMountPaths, normalizeMountPath } from './docker';
import { callerMayUseHostMounts, environmentUsableBy, HOST_MOUNTS_NOT_ALLOWED_MESSAGE } from './worker-privileges';
import { parseRepoConfigs } from './git-providers';
import { parseScript } from './environment-input';
import { rethrowAsHttpError } from './http-errors';
import type { ContainerInfo, MountConfig, UpdateContainerSettingsRequest } from '../../shared/types';

/** Which settings fields a caller may change. The dashboard (and the REST /
 * MCP API) allows everything; the worker-self API restricts what a worker may
 * change about itself. */
export interface WorkerSettingsOptions {
  allowMounts: boolean;
  allowEnvironment: boolean;
  allowSshKeys: boolean;
}

const MAX_SSH_KEYS_PER_WORKER = 50;

const SETTINGS_FIELDS = [
  'displayName', 'environmentId', 'setupScript', 'initScript', 'repos', 'mounts', 'sshKeyIds', 'gitSigningKeyId',
] as const;

function bad(message: string): never {
  throw createError({ statusCode: 400, statusMessage: message });
}

function forbidden(message: string): never {
  throw createError({ statusCode: 403, statusMessage: message });
}

/** A field arriving as a JSON string (multipart / legacy clients) or an array. */
function parseArray(value: unknown, label: string): unknown[] {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      bad(`Invalid ${label} JSON`);
    }
  }
  if (!Array.isArray(parsed)) bad(`${label} must be an array`);
  return parsed as unknown[];
}

/** Parse and validate the worker config fields of a create or settings body.
 *
 * Shared by `POST /api/containers` and `applyWorkerSettingsPatch`. Returns only
 * the fields present in `body` (`null` counts as absent, except for
 * `gitSigningKeyId` where null clears the signing key). Unknown keys are
 * ignored. Throws an h3 error: 400 for invalid values, 403 for a field the
 * caller may not change (`opts`) or an environment the caller may not use.
 *
 * - `auth` — the caller (who may set host mounts depends on it);
 * - `ownerId` — the worker's owner (attached SSH keys and the environment must
 *   be theirs; the environment may also be the built-in default);
 * - `current` — the worker's current settings (for PATCH): SSH keys, used to
 *   check `gitSigningKeyId` when only it is sent, and mounts, so a caller who
 *   may not set mounts can still send the unchanged list back. */
export function parseWorkerConfigInput(
  auth: AuthContext,
  ownerId: string,
  body: unknown,
  opts: WorkerSettingsOptions,
  current: { sshKeyIds?: string[]; gitSigningKeyId?: string | null; mounts?: MountConfig[] } = {},
): UpdateContainerSettingsRequest {
  if (body === null || body === undefined) body = {};
  if (typeof body !== 'object' || Array.isArray(body)) bad('Request body must be a JSON object');
  const b = body as Record<string, unknown>;
  const has = (key: (typeof SETTINGS_FIELDS)[number]) =>
    key === 'gitSigningKeyId' ? b[key] !== undefined : b[key] !== undefined && b[key] !== null;

  if (!opts.allowMounts && has('mounts')) {
    forbidden('Forbidden: host bind mounts cannot be set from inside a worker - the user manages them in the dashboard (Worker settings)');
  }
  if (!opts.allowEnvironment && has('environmentId')) {
    forbidden("Forbidden: switching environments from inside a worker needs platform access 'owner' in the worker's environment");
  }
  if (!opts.allowSshKeys && (has('sshKeyIds') || has('gitSigningKeyId'))) {
    forbidden('Forbidden: SSH keys cannot be attached from inside a worker - the user attaches them in the dashboard (Worker settings)');
  }

  const patch: UpdateContainerSettingsRequest = {};

  if (has('displayName')) {
    if (typeof b.displayName !== 'string') bad('displayName must be a string');
    const trimmed = b.displayName.trim();
    if (!trimmed) bad('displayName is required');
    if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) bad(`displayName must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`);
    patch.displayName = trimmed;
  }

  if (has('environmentId')) {
    if (typeof b.environmentId !== 'string' || !b.environmentId.trim()) bad('environmentId must be a non-empty string');
    const env = useEnvironmentStore().getById(b.environmentId);
    if (!env) bad(`Environment not found: ${b.environmentId}`);
    // Checked against the worker's OWNER, for admins too: whoever owns an
    // environment controls its scripts and env vars, which run in the worker
    // next to the owner's tokens and keys.
    if (!environmentUsableBy(env, ownerId)) {
      forbidden("Forbidden: a worker can only use the default environment or one of its owner's own environments");
    }
    patch.environmentId = env.id;
  }

  if (has('setupScript')) patch.setupScript = parseScript(b.setupScript, 'setupScript');
  if (has('initScript')) patch.initScript = parseScript(b.initScript, 'initScript');

  if (has('repos')) {
    const result = parseRepoConfigs(parseArray(b.repos, 'repos'));
    if ('error' in result) bad(result.error);
    patch.repos = result.repos;
  }

  if (has('mounts')) {
    const mounts: MountConfig[] = [];
    for (const m of parseArray(b.mounts, 'mounts')) {
      if (typeof m !== 'object' || m === null) bad('each mount must be an object');
      const mount = m as Record<string, unknown>;
      if (mount.source !== undefined && typeof mount.source !== 'string') bad('mount.source must be a string');
      if (mount.target !== undefined && typeof mount.target !== 'string') bad('mount.target must be a string');
      const source = (mount.source as string) || '';
      const target = (mount.target as string) || '';
      // Incomplete rows are dropped by ContainerManager.updateSettings anyway
      // (the dashboard form sends blank rows); keep them out of validation.
      if (!source || !target) continue;
      mounts.push({ source, target, ...(mount.readOnly ? { readOnly: true } : {}) });
    }
    const mountError = validateMounts(mounts, protectedMountPaths(useConfig().dataDir, useStorageManager()));
    if (mountError) bad(mountError);
    // Stored normalized, so the bind string Docker gets is the path validated.
    const normalized = mounts.map((m) => ({ ...m, source: normalizeMountPath(m.source), target: normalizeMountPath(m.target) }));
    // Without the right to set mounts a caller may still send the current list
    // back unchanged or drop entries; anything new (incl. a writable copy of a
    // read-only mount) is refused.
    const key = (m: MountConfig) => JSON.stringify([normalizeMountPath(m.source), normalizeMountPath(m.target), !!m.readOnly]);
    const existing = new Set((current.mounts ?? []).map(key));
    if (normalized.some((m) => !existing.has(key(m))) && !callerMayUseHostMounts(auth)) {
      forbidden(HOST_MOUNTS_NOT_ALLOWED_MESSAGE);
    }
    patch.mounts = normalized;
  }

  if (has('sshKeyIds')) {
    const ids: string[] = [];
    for (const id of parseArray(b.sshKeyIds, 'sshKeyIds')) {
      if (typeof id !== 'string' || !id) bad('sshKeyIds must be an array of SSH key ids');
      if (!useSshKeyStore().getForUser(ownerId, id)) {
        bad(`SSH key not found: ${id} (attached keys must belong to the worker's owner, see the account's SSH keys)`);
      }
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > MAX_SSH_KEYS_PER_WORKER) bad(`A worker can have at most ${MAX_SSH_KEYS_PER_WORKER} SSH keys`);
    patch.sshKeyIds = ids;
  }

  if (has('gitSigningKeyId')) {
    const value = b.gitSigningKeyId;
    if (value !== null && (typeof value !== 'string' || !value)) bad('gitSigningKeyId must be an SSH key id or null');
    const attached = patch.sshKeyIds ?? current.sshKeyIds ?? [];
    if (value !== null && !attached.includes(value as string)) {
      bad("gitSigningKeyId must be one of the worker's attached sshKeyIds (or null)");
    }
    patch.gitSigningKeyId = value as string | null;
  }

  return patch;
}

/** Validate a worker-settings PATCH body and apply it (contract C1).
 *
 * Used by `PATCH /api/containers/:id` (all fields allowed) and
 * `PATCH /api/worker-self/settings` (restricted via `opts`). The caller has
 * already authorized `auth` for `container`. Tiers (see
 * `ContainerManager.updateSettings`): `displayName`, `sshKeyIds`,
 * `gitSigningKeyId` are live; `setupScript`, `initScript` apply on the next
 * container start; `environmentId`, `repos`, `mounts` set `pendingRebuild`.
 * When the SSH key settings changed on a running worker, the keys are pushed
 * into it (`syncWorkerSshKeys` — failures are logged, never thrown).
 *
 * Throws h3 errors: 400 (invalid field), 403 (field not allowed, host mounts
 * without permission, an environment the owner may not use), 404 (worker
 * vanished). */
export async function applyWorkerSettingsPatch(
  auth: AuthContext,
  container: ContainerInfo,
  body: unknown,
  opts: WorkerSettingsOptions,
): Promise<ContainerInfo> {
  const before = JSON.stringify({ k: container.sshKeyIds ?? [], s: container.gitSigningKeyId ?? null });
  const patch = parseWorkerConfigInput(auth, container.userId, body, opts, {
    sshKeyIds: container.sshKeyIds,
    gitSigningKeyId: container.gitSigningKeyId,
    mounts: container.mounts,
  });

  const containerManager = useContainerManager();
  if (!containerManager.get(container.id)) {
    throw createError({ statusCode: 404, statusMessage: 'Container not found' });
  }
  let updated: ContainerInfo;
  try {
    updated = await containerManager.updateSettings(container.id, patch);
  } catch (err) {
    rethrowAsHttpError(err, 'Failed to update worker settings');
  }

  const after = JSON.stringify({ k: updated.sshKeyIds ?? [], s: updated.gitSigningKeyId ?? null });
  if (after !== before && updated.status === 'running') {
    await containerManager.syncWorkerSshKeys(updated.id);
  }
  return updated;
}
