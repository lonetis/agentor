defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: 'Rename an SSH key',
    description: "Renames one of the authenticated user's SSH keys. The key material and fingerprint stay the same; the comment of the stored public key line follows the new name. Running workers the key is attached to are re-synced right away, so its file inside them is renamed to `/run/agentor/ssh/<new name>` (update any `IdentityFile` paths you wrote by hand).",
    operationId: 'renameAccountSshKey',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'SSH key UUID' }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'New key name: 1-64 characters from A-Z, a-z, 0-9, ".", "_", "-"; unique per user (case-insensitive); must not start with "." or end with ".pub".' },
            },
            required: ['name'],
          },
        },
      },
    },
    responses: {
      200: { description: 'The renamed key', content: { 'application/json': { schema: { $ref: '#/components/schemas/SshKey' } } } },
      400: { description: 'Invalid name', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      401: { description: 'Unauthorized' },
      404: { description: 'No SSH key with this id for the current user', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      409: { description: 'Another key already has this name', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { requireAuth } from '../../../utils/auth-helpers';
import { useContainerManager, useSshKeyStore } from '../../../utils/services';
import type { SshKeyInfo, UpdateSshKeyRequest } from '../../../../shared/types';

export default defineEventHandler(async (event): Promise<SshKeyInfo> => {
  const { user } = requireAuth(event);
  const id = getRouterParam(event, 'id', { decode: true })!;
  const body = await readBody<UpdateSshKeyRequest>(event);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, statusMessage: 'Request body must be a JSON object' });
  }
  const store = useSshKeyStore();
  const before = store.getForUser(user.id, id)?.name;
  const record = await store.rename(user.id, id, body.name);

  // The key name is its file name inside workers — re-sync the running workers
  // that use it so the file follows the rename. Sync failures are logged by
  // syncWorkerSshKeys itself and must not fail the (already persisted) rename.
  if (before !== record.name) {
    const containerManager = useContainerManager();
    const affected = containerManager
      .list()
      .filter((c) => c.userId === user.id && c.status === 'running' && c.sshKeyIds?.includes(id));
    await Promise.allSettled(affected.map((c) => containerManager.syncWorkerSshKeys(c.id)));
  }
  return store.toInfo(record);
});
