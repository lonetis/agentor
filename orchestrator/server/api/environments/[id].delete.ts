defineRouteMeta({
  openAPI: {
    tags: ['Environments'],
    summary: 'Delete environment',
    description: 'Deletes one of the caller\'s environments. The built-in default environment cannot be deleted. An environment that workers (active or archived) still use is refused with 409, naming them; pass `force=true` to delete it anyway, which moves those workers to the default environment and flags them `pendingRebuild`. Until their rebuild they keep what is baked into their containers (network, Docker-in-Docker, env vars, git providers), while the default environment\'s platform access and exposed APIs apply at once and its scripts at their next start.',
    operationId: 'deleteEnvironment',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Environment ID' },
      { name: 'force', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Delete even when workers use the environment: they are moved to the default environment (pendingRebuild).' },
    ],
    responses: {
      200: {
        description: 'Environment deleted',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                reassignedWorkers: { type: 'integer', description: 'Workers moved to the default environment (force only)' },
              },
            },
          },
        },
      },
      400: { description: 'The built-in default environment cannot be deleted', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'Not the owner', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'Environment not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      409: { description: 'Workers still use the environment (retry with force=true)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useEnvironmentStore, useContainerManager, useWorkerStore } from '../../utils/services';
import { requireAuth, canAccessResource } from '../../utils/auth-helpers';
import { DEFAULT_ENVIRONMENT_ID } from '../../utils/environments';

interface WorkerRef {
  id: string;
  userId: string;
  displayName: string;
}

/** Workers (active and archived) assigned to environment `id`. */
function workersUsing(id: string): WorkerRef[] {
  const refs = new Map<string, WorkerRef>();
  for (const w of useWorkerStore().list()) {
    if (w.environmentId === id) refs.set(w.id, { id: w.id, userId: w.userId, displayName: w.displayName || w.id });
  }
  for (const c of useContainerManager().list()) {
    if (c.environmentId === id && !refs.has(c.id)) refs.set(c.id, { id: c.id, userId: c.userId, displayName: c.displayName || c.id });
  }
  return [...refs.values()];
}

export default defineEventHandler(async (event) => {
  const ctx = requireAuth(event);
  const id = getRouterParam(event, 'id')!;
  const force = ['true', '1'].includes(String(getQuery(event).force ?? '').toLowerCase());
  const store = useEnvironmentStore();

  const existing = store.getById(id);
  if (!existing) {
    throw createError({ statusCode: 404, statusMessage: 'Environment not found' });
  }
  if (existing.builtIn) {
    throw createError({ statusCode: 400, statusMessage: 'The built-in default environment cannot be deleted' });
  }
  if (!canAccessResource(ctx, existing, { allowGlobal: false })) {
    throw createError({ statusCode: 403, statusMessage: 'Forbidden: you do not own this environment' });
  }

  // Deleting an environment out from under its workers used to make their next
  // rebuild silently fall back to the default environment, whose settings
  // (Docker-in-Docker, every git token, open network) can be far broader than
  // what the user chose for them. Refuse unless the caller says so explicitly.
  const users = workersUsing(id);
  if (users.length > 0 && !force) {
    // Name only workers the caller can see; h3 drops non-ASCII from status
    // messages, so display names are reduced to ASCII.
    const visible = users.filter((w) => ctx.user.role === 'admin' || w.userId === ctx.user.id);
    const shown = visible.slice(0, 10).map((w) => `'${w.displayName.replace(/[^\x20-\x7e]/g, '?')}'`);
    const more = users.length - shown.length;
    const names = shown.join(', ');
    const others = more > 0 ? `${shown.length > 0 ? ' and ' : ''}${more} more worker${more === 1 ? '' : 's'}` : '';
    throw createError({
      statusCode: 409,
      statusMessage: `Environment is still used by ${names}${others}. Assign them another environment first, or delete with force=true to move them to the default environment (they then need a rebuild).`,
    });
  }

  // force: move every user to the default environment first, so no worker ever
  // points at a missing environment. Active workers go through updateSettings
  // (same pendingRebuild semantics as a manual switch); archived ones are
  // rewritten in the store (unarchive builds them from the new assignment).
  const containerManager = useContainerManager();
  const workerStore = useWorkerStore();
  for (const w of users) {
    if (containerManager.get(w.id)) {
      await containerManager.updateSettings(w.id, { environmentId: DEFAULT_ENVIRONMENT_ID });
      continue;
    }
    const record = workerStore.findById(w.id);
    if (record) {
      await workerStore.upsert({
        ...record,
        environmentId: DEFAULT_ENVIRONMENT_ID,
        pendingRebuild: true,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  if (users.length > 0) {
    useLogger().warn(`[environment] '${existing.name}' (${id}) deleted with force: ${users.length} worker(s) moved to the default environment (pending rebuild)`);
  }

  try {
    await store.delete(id);
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('not found')) {
      throw createError({ statusCode: 404, statusMessage: 'Environment not found' });
    }
    throw err;
  }

  return { ok: true, reassignedWorkers: users.length };
});
