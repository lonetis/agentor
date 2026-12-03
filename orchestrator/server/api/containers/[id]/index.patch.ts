defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Update worker settings',
    description:
      "Updates a worker's editable settings. Every field is optional — only the keys present are changed. Three tiers: (1) live — `displayName`, `sshKeyIds`, `gitSigningKeyId` take effect immediately (SSH keys are pushed into a running worker); (2) next start — `setupScript`, `initScript` are fetched by the worker at every container start, so restart_container (or a rebuild) applies them, no rebuild needed; (3) rebuild — `environmentId`, `repos`, `mounts` are baked into the container, so changing them flags the worker `pendingRebuild: true` until rebuild_container (setting them back to what the container was built with clears the flag). Until that rebuild the worker keeps running the environment it was built with — its firewall, Docker, env vars, platform access and exposed APIs. Settings saved while a rebuild runs are kept; the flag then stays set if the new container was built without them. The internal identity (id, container name, volumes, routing) never changes.",
    operationId: 'updateContainerSettings',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker id (UUID)' },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              displayName: { type: 'string', description: 'New user-facing display name (free-form, non-empty, ≤100 chars). Live.' },
              environmentId: { type: 'string', description: 'Reassign the worker to another environment: the default or one owned by the worker\'s owner (also when an admin edits another user\'s worker). Requires rebuild: the worker runs its current environment until then.' },
              setupScript: { type: 'string', description: 'Worker setup script, run at every container start after the environment\'s (empty string clears it). Applies on the next start. Must be idempotent and non-interactive. Max 64 KiB.' },
              initScript: { type: 'string', description: 'Worker init script started in tmux (empty string clears it). Applies on the next start. Max 64 KiB.' },
              repos: { type: 'array', items: { $ref: '#/components/schemas/RepoConfig' }, description: 'Replacement repository list: it REPLACES the stored list, so send the current entries plus your change. Requires rebuild (the boot then clones every listed repo whose /workspace/<name> directory is missing).' },
              mounts: { type: 'array', items: { $ref: '#/components/schemas/MountConfig' }, description: 'Replacement host bind-mount list. Requires rebuild. Admins only unless the server sets ALLOW_USER_HOST_MOUNTS=true (sending the current list back unchanged, or removing entries, is always allowed); never from a caller inside a worker.' },
              sshKeyIds: { type: 'array', items: { type: 'string' }, description: 'Replacement list of attached SSH key ids (keys of the worker\'s owner). Live. Detaching the signing key also clears gitSigningKeyId. Not changeable by a caller inside a worker.' },
              gitSigningKeyId: { type: 'string', nullable: true, description: 'Attached SSH key to sign git commits/tags with, or null to stop signing. Live. Not changeable by a caller inside a worker.' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'Updated container info', content: { 'application/json': { schema: { $ref: '#/components/schemas/ContainerInfo' } } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'Not the worker owner, an environment the worker\'s owner may not use, host mounts without permission, or a caller inside a worker changing mounts / SSH keys', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      404: { description: 'Container not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../utils/services';
import { requireContainerAccess } from '../../../utils/auth-helpers';
import { applyWorkerSettingsPatch } from '../../../utils/worker-settings';

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;

  // Resolve the worker and check ownership BEFORE parsing/validating the body,
  // so a non-owner probing a foreign worker id can't learn anything from
  // body-validation errors (and we do no work for unauthorized callers).
  const container = useContainerManager().get(id);
  const auth = requireContainerAccess(event, container);

  // A worker acting as its owner (platform proxy / worker MCP) must not add
  // host bind mounts (a container escape) or attach the owner's SSH keys to a
  // worker (which would hand it private keys the user never gave it — SSH keys
  // are account secrets, see worker-policy.ts).
  const fromWorker = Boolean(auth.worker);
  return applyWorkerSettingsPatch(auth, container!, await readBody(event), {
    allowMounts: !fromWorker,
    allowEnvironment: true,
    allowSshKeys: !fromWorker,
  });
});
