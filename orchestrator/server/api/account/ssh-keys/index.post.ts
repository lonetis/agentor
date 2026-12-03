defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: 'Create (generate or import) an SSH key',
    description: "Adds an SSH key pair to the authenticated user's account. Without `privateKey`, a new Ed25519 key is generated — then add the returned `publicKey` wherever the worker should authenticate (GitHub/GitLab SSH or signing keys, a server's authorized_keys). With `privateKey`, an existing unencrypted key is imported: OpenSSH format (`BEGIN OPENSSH PRIVATE KEY`, any key type) or PEM (`BEGIN RSA PRIVATE KEY`, `BEGIN EC PRIVATE KEY`, `BEGIN PRIVATE KEY` — RSA, ECDSA P-256/384/521, Ed25519). Passphrase-protected keys are rejected (workers cannot unlock them). The private key is never returned. Attach the key to workers with `update_container_settings` (`sshKeyIds`, optionally `gitSigningKeyId`).",
    operationId: 'createAccountSshKey',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Key name: 1-64 characters from A-Z, a-z, 0-9, ".", "_", "-"; unique per user (case-insensitive); becomes the key file name in workers; must not start with "." or end with ".pub".' },
              privateKey: { type: 'string', description: 'Private key to import (unencrypted OpenSSH or PEM). Omit to generate a new Ed25519 key.' },
              publicKey: { type: 'string', description: 'Optional OpenSSH public key line; when given it must be the public half of `privateKey` (a safety check). Only valid together with `privateKey`.' },
            },
            required: ['name'],
          },
        },
      },
    },
    responses: {
      201: { description: 'The created key', content: { 'application/json': { schema: { $ref: '#/components/schemas/SshKey' } } } },
      400: { description: 'Invalid name, unsupported/encrypted/corrupt private key, or publicKey mismatch', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      401: { description: 'Unauthorized' },
      409: { description: 'A key with this name already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { requireAuth } from '../../../utils/auth-helpers';
import { useSshKeyStore } from '../../../utils/services';
import type { CreateSshKeyRequest, SshKeyInfo } from '../../../../shared/types';

export default defineEventHandler(async (event): Promise<SshKeyInfo> => {
  const { user } = requireAuth(event);
  const body = await readBody<CreateSshKeyRequest>(event);
  const store = useSshKeyStore();
  const record = await store.create(user.id, body);
  setResponseStatus(event, 201);
  return store.toInfo(record);
});
