defineRouteMeta({
  openAPI: {
    tags: ['Environments'],
    summary: 'Update environment',
    description: 'Updates an environment. Only the fields sent are changed (`exposeApis` flags are merged onto the existing ones). The built-in default environment (`builtIn: true`) can be updated by admins only; it applies to every worker without an explicit environment. When changes apply to the workers running it (a worker switched to or from it follows the switch only at its rebuild): platformAccess and exposeApis immediately (they gate the worker-self API live); setupScript and initScript at the next container start (fetched live); resources, network, Docker-in-Docker, env vars and git providers at the next rebuild (they are baked into the container). Docker-in-Docker makes workers privileged containers (root on the host): `dockerEnabled: true` is refused with 403 unless the caller is an admin and the environment is the default or an admin\'s, or the server sets ALLOW_USER_DOCKER=true.',
    operationId: 'updateEnvironment',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Environment ID' }],
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/EnvironmentInput' } } },
    },
    responses: {
      200: { description: 'Updated environment', content: { 'application/json': { schema: { $ref: '#/components/schemas/Environment' } } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'Not the owner, a non-admin editing the default environment, or dockerEnabled true without permission', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'Environment not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useEnvironmentStore } from '../../utils/services';
import { requireAuth, canAccessResource } from '../../utils/auth-helpers';
import { parseEnvironmentInput } from '../../utils/environment-input';
import { callerMayEnableDocker, presentEnvironment, DOCKER_NOT_ALLOWED_MESSAGE } from '../../utils/worker-privileges';

export default defineEventHandler(async (event) => {
  const ctx = requireAuth(event);
  const id = getRouterParam(event, 'id')!;
  const store = useEnvironmentStore();

  // Resolve + authorize before validating the body, so a caller probing an
  // environment they cannot edit learns nothing from validation errors.
  const existing = store.getById(id);
  if (!existing) {
    throw createError({ statusCode: 404, statusMessage: 'Environment not found' });
  }
  if (existing.builtIn && ctx.user.role !== 'admin') {
    throw createError({ statusCode: 403, statusMessage: 'Only admins can modify the default environment' });
  }
  if (!canAccessResource(ctx, existing, { allowGlobal: existing.builtIn })) {
    throw createError({ statusCode: 403, statusMessage: 'Forbidden: you do not own this environment' });
  }

  const patch = parseEnvironmentInput(await readBody(event), { partial: true });
  if (patch.dockerEnabled === true && !callerMayEnableDocker(ctx, existing.userId)) {
    throw createError({ statusCode: 403, statusMessage: DOCKER_NOT_ALLOWED_MESSAGE });
  }
  try {
    return presentEnvironment(await store.update(id, patch));
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('not found')) {
      throw createError({ statusCode: 404, statusMessage: 'Environment not found' });
    }
    throw err;
  }
});
