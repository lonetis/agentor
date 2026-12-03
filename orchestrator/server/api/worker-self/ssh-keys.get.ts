defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Get the SSH keys attached to the calling worker',
    description: 'Returns the private and public keys of the owner\'s SSH keys attached to the calling worker (Worker settings → SSH keys), plus the id of the key used for git commit/tag signing. `agentor ssh-keys sync` writes them to /run/agentor/ssh/<name> (memory only) at boot and whenever the attachment changes. Attaching a key is the user\'s explicit choice, so this route is available at every platform access level. Caller is identified by source IP; browser requests are refused.',
    operationId: 'workerSelfSshKeys',
    responses: {
      200: {
        description: 'Attached keys',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                keys: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string', description: 'File name in the worker (/run/agentor/ssh/<name>)' },
                      publicKey: { type: 'string', description: 'OpenSSH public key line' },
                      privateKey: { type: 'string', description: 'Private key (OpenSSH or PEM format)' },
                    },
                  },
                },
                gitSigningKeyId: { type: ['string', 'null'], description: 'Id of the key that signs git commits and tags, or null' },
              },
            },
          },
        },
      },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf } from '../../utils/worker-auth';
import { useSshKeyStore } from '../../utils/services';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  const store = useSshKeyStore();
  // Only keys that (still) belong to the worker's owner: a stale id — the key
  // was deleted, or the record predates an ownership change — is skipped.
  const keys = (ctx.container.sshKeyIds ?? []).flatMap((id) => {
    const key = store.getForUser(ctx.userId, id);
    return key ? [{ id: key.id, name: key.name, publicKey: key.publicKey, privateKey: key.privateKey }] : [];
  });
  const signingId = ctx.container.gitSigningKeyId ?? null;
  setResponseHeader(event, 'cache-control', 'no-store');
  return {
    keys,
    gitSigningKeyId: signingId && keys.some((k) => k.id === signingId) ? signingId : null,
  };
});
