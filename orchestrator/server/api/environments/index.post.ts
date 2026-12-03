defineRouteMeta({
  openAPI: {
    tags: ['Environments'],
    summary: 'Create environment',
    description: 'Creates a new environment owned by the caller. Only `name` is required; omitted fields get defaults (no resource limits, full network access, all worker-self APIs exposed, platformAccess owner, every git provider enabled, empty scripts / env vars; Docker-in-Docker on for admins, off for everyone else). Docker-in-Docker makes the worker a privileged container (root on the host), so `dockerEnabled: true` is refused with 403 for non-admins unless the server sets ALLOW_USER_DOCKER=true. Only the caller\'s own workers can use the environment (assign it via `environmentId`).',
    operationId: 'createEnvironment',
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { type: 'object', allOf: [{ $ref: '#/components/schemas/EnvironmentInput' }], required: ['name'] } } },
    },
    responses: {
      201: { description: 'Created environment', content: { 'application/json': { schema: { $ref: '#/components/schemas/Environment' } } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'dockerEnabled true without permission (admins only, unless ALLOW_USER_DOCKER=true)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useEnvironmentStore } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';
import { parseEnvironmentInput } from '../../utils/environment-input';
import { callerMayEnableDocker, presentEnvironment, DOCKER_NOT_ALLOWED_MESSAGE } from '../../utils/worker-privileges';

export default defineEventHandler(async (event) => {
  const ctx = requireAuth(event);
  const input = parseEnvironmentInput(await readBody(event), { partial: false });
  // The caller owns the new environment. Without the right to enable
  // Docker-in-Docker it defaults to off instead of the store's `true`.
  if (!callerMayEnableDocker(ctx, ctx.user.id)) {
    if (input.dockerEnabled === true) throw createError({ statusCode: 403, statusMessage: DOCKER_NOT_ALLOWED_MESSAGE });
    input.dockerEnabled = false;
  }
  const env = await useEnvironmentStore().create({ ...input, name: input.name!, userId: ctx.user.id });
  setResponseStatus(event, 201);
  return presentEnvironment(env);
});
