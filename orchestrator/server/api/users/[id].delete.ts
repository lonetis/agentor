defineRouteMeta({
  openAPI: {
    tags: ['Users'],
    summary: 'Delete user',
    description: 'Permanently deletes a user account and all of their Agentor data (admin only): their workers are removed (containers stopped and deleted, workspaces and volumes erased, archived workers included), their port and domain mappings stop routing, and their custom environments, SSH keys, Rex access, env vars and credentials are deleted. Returns once that cleanup has finished. You cannot delete yourself.',
    operationId: 'deleteUser',
    'x-admin-only': true,
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'User ID' }],
    responses: {
      200: { description: 'User deleted', content: { 'application/json': { schema: { $ref: '#/components/schemas/SuccessResponse' } } } },
      400: { description: 'Cannot delete yourself', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'Admin role required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'User not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { requireAdmin } from '../../utils/auth-helpers';
import { deleteUser } from '../../utils/user-admin';
import { useOrphanSweeper } from '../../utils/services';

export default defineEventHandler(async (event) => {
  const { user: actor } = requireAdmin(event);
  await deleteUser(getRouterParam(event, 'id')!, actor.id);
  // Wait for the sweep that removes the user's workers and data, so the
  // response means "gone" (a sweep started by deleteUser is shared, not doubled).
  await useOrphanSweeper().sweep();
  return { ok: true };
});
