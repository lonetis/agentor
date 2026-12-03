defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: 'Delete an SSH key',
    description: "Permanently deletes one of the authenticated user's SSH keys. It is first detached from every worker of the user that uses it (`sshKeyIds`, and `gitSigningKeyId` if it was the signing key — including archived workers); running workers remove the key files immediately. Remember to also remove its public key from GitHub/GitLab or servers where it was added.",
    operationId: 'deleteAccountSshKey',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'SSH key UUID' }],
    responses: {
      200: { description: 'Deleted', content: { 'application/json': { schema: { $ref: '#/components/schemas/SuccessResponse' } } } },
      401: { description: 'Unauthorized' },
      404: { description: 'No SSH key with this id for the current user', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { requireAuth } from '../../../utils/auth-helpers';
import { useContainerManager, useSshKeyStore } from '../../../utils/services';
import { rethrowAsHttpError } from '../../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const { user } = requireAuth(event);
  const id = getRouterParam(event, 'id', { decode: true })!;
  const store = useSshKeyStore();
  if (!store.getForUser(user.id, id)) {
    throw createError({ statusCode: 404, statusMessage: 'SSH key not found' });
  }
  // Detach first, delete second: if detaching fails the key still exists and
  // the request can simply be retried — deleting first could leave workers
  // pointing at a key id that no longer exists.
  try {
    await useContainerManager().removeSshKeyReferences(user.id, id);
  } catch (err) {
    rethrowAsHttpError(err, 'Failed to detach the SSH key from workers');
  }
  await store.delete(user.id, id);
  return { ok: true };
});
