import { getAuthDb } from './auth';
import type { AuthContext } from './auth-helpers';
import type { EnvironmentInfo } from '../../shared/types';

/**
 * Who may give a worker the two settings that hand it the host:
 *
 * - **Docker-in-Docker** (`dockerEnabled`) runs the worker as a privileged
 *   container. Root in the worker (passwordless sudo) can then mount the host's
 *   disks, so the worker can read every user's data, keys and the auth secret.
 * - **Host bind mounts** expose host paths directly; a writable one also lets
 *   the worker plant symlinks that a later mount follows.
 *
 * Both are admin decisions unless the operator opts regular users in with
 * `ALLOW_USER_DOCKER` / `ALLOW_USER_HOST_MOUNTS`. A worker acting as its owner
 * (platform access `owner`) always counts as a regular user — its
 * `AuthContext` role is forced to `user` — so it cannot grant itself either.
 */

/** Whether the user `userId` currently has the admin role (false for unknown
 * or deleted users). Read straight from the auth database so a promotion or
 * demotion applies on the next check. */
export function isAdminUser(userId: string | null | undefined): boolean {
  if (!userId) return false;
  try {
    const row = getAuthDb().prepare('SELECT role FROM user WHERE id = ?').get(userId) as { role?: string | null } | undefined;
    return row?.role === 'admin';
  } catch (err) {
    useLogger().warn(`[privileges] role lookup for user ${userId} failed: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/** Whether `ctx` may switch Docker-in-Docker on for an environment owned by
 * `ownerId` (`null` = the built-in default, which only admins edit anyway). An
 * admin may do it for the default and for admins' environments; a regular
 * user's environment can only enable it when `ALLOW_USER_DOCKER=true`
 * (otherwise `effectiveDockerEnabled` would ignore it at build time anyway). */
export function callerMayEnableDocker(ctx: AuthContext, ownerId: string | null): boolean {
  if (useConfig().allowUserDocker) return true;
  return ctx.user.role === 'admin' && (ownerId === null || ownerId === ctx.user.id || isAdminUser(ownerId));
}

/** The Docker-in-Docker flag a worker is actually BUILT with. Environments of
 * regular users ignore `dockerEnabled` unless `ALLOW_USER_DOCKER=true` — this
 * also covers environments saved before the restriction existed (Docker used
 * to default to on for every new environment). */
export function effectiveDockerEnabled(env: Pick<EnvironmentInfo, 'dockerEnabled' | 'userId'>): boolean {
  if (!env.dockerEnabled) return false;
  if (env.userId === null || useConfig().allowUserDocker) return true;
  return isAdminUser(env.userId);
}

/** An environment as API responses show it: `dockerEnabled` is the effective
 * value (see `effectiveDockerEnabled`), so a legacy user environment that still
 * stores `true` does not claim a Docker daemon its workers will not get. */
export function presentEnvironment<T extends EnvironmentInfo>(env: T): T {
  const dockerEnabled = effectiveDockerEnabled(env);
  return dockerEnabled === env.dockerEnabled ? env : { ...env, dockerEnabled };
}

/** Message for the 403 when a caller may not enable Docker-in-Docker. */
export const DOCKER_NOT_ALLOWED_MESSAGE =
  'Forbidden: Docker-in-Docker runs the worker as a privileged container (root on the host), so only admins can enable it for an environment. An admin can enable it in the default environment, or allow it for all users with ALLOW_USER_DOCKER=true.';

/** Whether `ctx` may set host bind mounts on a worker: admins always (workers
 * acting as an admin owner are users here), everyone else only with
 * `ALLOW_USER_HOST_MOUNTS=true`. Worker callers are refused separately by the
 * worker settings options. */
export function callerMayUseHostMounts(ctx: AuthContext): boolean {
  return useConfig().allowUserHostMounts || (ctx.user.role === 'admin' && !ctx.worker);
}

/** `callerMayUseHostMounts` for a user id (worker import, which runs with the
 * importer's id only). */
export function userMayUseHostMounts(userId: string): boolean {
  return useConfig().allowUserHostMounts || isAdminUser(userId);
}

/** Message for the 403 when a caller may not set host bind mounts. */
export const HOST_MOUNTS_NOT_ALLOWED_MESSAGE =
  'Forbidden: host bind mounts expose host paths to the worker, so only admins can set them. An admin can allow them for all users with ALLOW_USER_HOST_MOUNTS=true.';

/** Whether a worker owned by `ownerId` may use `env`: the built-in default
 * (`userId: null`) or one of the owner's own environments — for admins too, so
 * nobody can hand a worker an environment whose owner (who controls its
 * scripts and env vars) is someone else. */
export function environmentUsableBy(env: Pick<EnvironmentInfo, 'userId'>, ownerId: string): boolean {
  return env.userId === null || env.userId === ownerId;
}
