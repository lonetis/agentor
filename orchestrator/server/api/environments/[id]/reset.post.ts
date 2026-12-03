defineRouteMeta({
  openAPI: {
    tags: ['Environments'],
    summary: 'Reset default environment',
    description: 'Admin only. Restores the built-in default environment (`builtIn: true`) to the values shipped with Agentor, discarding admin edits (its id and creation time are kept). Workers pick up the change on their next rebuild (scripts on their next start). Only works for the built-in environment.',
    operationId: 'resetEnvironment',
    'x-admin-only': true,
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Id of the built-in default environment' }],
    responses: {
      200: { description: 'The reset environment', content: { 'application/json': { schema: { $ref: '#/components/schemas/Environment' } } } },
      400: { description: 'Not a built-in environment', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'Admin role required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'Environment not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useEnvironmentStore } from '../../../utils/services';
import { requireAdmin } from '../../../utils/auth-helpers';
import { loadBuiltInEnvironments } from '../../../utils/built-in-content';

export default defineEventHandler(async (event) => {
  requireAdmin(event);
  const id = getRouterParam(event, 'id')!;
  const store = useEnvironmentStore();

  const existing = store.getById(id);
  if (!existing) {
    throw createError({ statusCode: 404, statusMessage: 'Environment not found' });
  }
  if (!existing.builtIn) {
    throw createError({ statusCode: 400, statusMessage: 'Only the built-in default environment can be reset' });
  }
  const source = (await loadBuiltInEnvironments()).find((s) => s.id === id);
  if (!source) {
    throw createError({ statusCode: 500, statusMessage: 'The shipped definition of this built-in environment is missing' });
  }
  return store.resetBuiltIn(id, source);
});
