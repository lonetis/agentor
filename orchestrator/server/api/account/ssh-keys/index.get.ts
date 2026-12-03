defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "List the current user's SSH keys",
    description: "Returns the SSH key pairs of the authenticated user (metadata only — the private key is never returned by any account route). These are outbound keys: attach them to a worker via the worker settings (`sshKeyIds`, and `gitSigningKeyId` for git commit/tag signing) and the worker gets them as `/run/agentor/ssh/<name>`, configured for `ssh`/`git` to other servers. Distinct from the inbound SSH public key (`get_account_ssh_key`) that controls who may ssh INTO the user's workers. Keys are strictly per user — admins see only their own.",
    operationId: 'listAccountSshKeys',
    responses: {
      200: {
        description: "The user's SSH keys, oldest first",
        content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/SshKey' } } } },
      },
      401: { description: 'Unauthorized' },
    },
    $global: {
      components: {
        schemas: {
          SshKey: {
            type: 'object',
            description: "One of the user's SSH key pairs (the private key is never included).",
            properties: {
              id: { type: 'string', description: 'Key UUID — referenced by a worker\'s `sshKeyIds` / `gitSigningKeyId`.' },
              userId: { type: 'string' },
              name: { type: 'string', description: 'Unique per user; also the key file name inside workers (`/run/agentor/ssh/<name>`).' },
              publicKey: { type: 'string', description: 'OpenSSH public key line (`<type> <base64> agentor:<name>`) — add it to GitHub/GitLab (authentication or signing key) or to a server\'s `~/.ssh/authorized_keys`.' },
              fingerprint: { type: 'string', description: 'SHA256 fingerprint as printed by `ssh-keygen -l`.' },
              keyType: { type: 'string', description: 'SSH algorithm, e.g. `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`.' },
              createdAt: { type: 'string', format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
            },
            required: ['id', 'userId', 'name', 'publicKey', 'fingerprint', 'keyType', 'createdAt', 'updatedAt'],
          },
        },
      },
    },
  },
});

import { requireAuth } from '../../../utils/auth-helpers';
import { useSshKeyStore } from '../../../utils/services';
import type { SshKeyInfo } from '../../../../shared/types';

export default defineEventHandler((event): SshKeyInfo[] => {
  const { user } = requireAuth(event);
  const store = useSshKeyStore();
  return store.listForUser(user.id).map((k) => store.toInfo(k));
});
