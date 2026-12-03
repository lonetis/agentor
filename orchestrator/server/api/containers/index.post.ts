defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Create container',
    description: 'Creates and starts a new worker: an isolated Ubuntu container with the Claude Code, Codex and Antigravity CLIs, a persistent /workspace, a tmux session, a virtual desktop and VS Code. Returns once the container runs — boot then continues inside: repositories are cloned, the environment\'s and then the worker\'s setup script run, and finally the init script(s) start in tmux. The returned `id` (a UUID) identifies the worker in every other worker operation. New workers are appended to the end of the owner\'s worker list.',
    operationId: 'createContainer',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              displayName: { type: 'string', description: 'Editable user-facing label (free-form, ≤100 chars; auto-generated friendly slug if omitted). The internal worker identity is a server-minted UUID.' },
              environmentId: { type: 'string', description: 'Environment id from list_environments (resources, network policy, Docker, env vars, environment scripts, platform access); the built-in default environment if omitted. Must be the default or one of your own environments.' },
              repos: { type: 'array', items: { $ref: '#/components/schemas/RepoConfig' }, description: 'Git repositories cloned into /workspace at the first boot' },
              mounts: { type: 'array', items: { $ref: '#/components/schemas/MountConfig' }, description: 'Host directories bind-mounted into the worker (admins only unless the server sets ALLOW_USER_HOST_MOUNTS=true; never from a caller inside a worker)' },
              setupScript: { type: 'string', description: 'Worker setup script: bash run as the agent user (sudo available, no stdin) at EVERY container start, after the environment\'s setup script — e.g. installing the project\'s system packages and dependencies so a rebuild restores a working project. Must be idempotent and non-interactive. Max 64 KiB.' },
              initScript: { type: 'string', description: 'Worker init script: bash started in tmux once setup finished, at every container start — e.g. `claude --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`, `agy --dangerously-skip-permissions` or `npm run dev`. Runs in window 0 (`main`), or in window 1 (`init`) when the environment has its own init script. Empty = a plain shell. Max 64 KiB.' },
              sshKeyIds: { type: 'array', items: { type: 'string' }, description: 'Ids of your SSH keys (account SSH keys) to put into the worker at /run/agentor/ssh/<name> for ssh / git over SSH (cannot be set by a caller inside a worker)' },
              gitSigningKeyId: { type: 'string', nullable: true, description: 'One of sshKeyIds to sign git commits and tags with (null = no signing)' },
            },
          },
        },
      },
    },
    responses: {
      201: { description: 'Created container info', content: { 'application/json': { schema: { $ref: '#/components/schemas/ContainerInfo' } } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'The environment belongs to another user (a worker can use the default environment or its owner\'s own), host mounts without permission, or a caller inside a worker set mounts / SSH keys', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';
import { parseWorkerConfigInput } from '../../utils/worker-settings';
import { rethrowAsHttpError } from '../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const auth = requireAuth(event);
  const body = (await readBody(event)) ?? {};

  // On create an empty string means "not set" (generated display name, default
  // environment, no repos / mounts) — on PATCH an empty displayName or
  // environmentId is an error.
  if (typeof body === 'object' && !Array.isArray(body)) {
    for (const key of ['displayName', 'environmentId', 'repos', 'mounts']) {
      if (typeof body[key] === 'string' && !body[key].trim()) delete body[key];
    }
  }
  // A worker acting as its owner (platform proxy / worker MCP) may create
  // workers, but without host bind mounts (a container escape) and without the
  // owner's SSH keys (account secrets the user attaches explicitly). Empty
  // values are no-ops, so generic clients that always send them still work.
  const fromWorker = Boolean(auth.worker);
  if (fromWorker && typeof body === 'object' && !Array.isArray(body)) {
    if (Array.isArray(body.mounts) && body.mounts.length === 0) delete body.mounts;
    if (Array.isArray(body.sshKeyIds) && body.sshKeyIds.length === 0) delete body.sshKeyIds;
    if (body.gitSigningKeyId === null) delete body.gitSigningKeyId;
  }
  // The creator is the owner, so attached SSH keys must be the caller's own.
  const input = parseWorkerConfigInput(auth, auth.user.id, body, {
    allowMounts: !fromWorker,
    allowEnvironment: true,
    allowSshKeys: !fromWorker,
  });

  // Resource limits are an environment property — no per-worker override. Git
  // identity is resolved live from the owning user, not passed in here.
  try {
    const container = await useContainerManager().create({ ...input, userId: auth.user.id });
    setResponseStatus(event, 201);
    return container;
  } catch (err) {
    rethrowAsHttpError(err, 'Failed to create worker');
  }
});
