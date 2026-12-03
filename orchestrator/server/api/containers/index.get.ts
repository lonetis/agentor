defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'List containers',
    description: 'Returns the caller\'s active (non-archived) workers with their current status, in the user-defined order (`sortOrder`, see reorder_containers). Admins see every user\'s workers. Archived workers are listed by list_archived_workers.',
    operationId: 'listContainers',
    responses: {
      200: {
        description: 'Array of container info objects',
        content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/ContainerInfo' } } } },
      },
    },
    $global: {
      components: {
        schemas: {
          ContainerInfo: {
            type: 'object',
            properties: {
              id: { type: 'string', description: "Worker UUID — the stable identity used in all /api/containers/:id routes (unchanged across rebuild)." },
              userId: { type: 'string' },
              containerId: { type: 'string', description: 'Current Docker container ID (changes on every rebuild).' },
              containerName: { type: 'string', description: 'Docker container name — `<prefix>-<id>`.' },
              displayName: { type: 'string' },
              imageName: { type: 'string' },
              imageId: { type: 'string' },
              repos: { type: 'array', items: { $ref: '#/components/schemas/RepoConfig' } },
              mounts: { type: 'array', items: { $ref: '#/components/schemas/MountConfig' } },
              setupScript: { type: 'string', description: 'Worker setup script — runs at every container start after the environment\'s setup script (fetched live by the worker, so edits apply on the next start).' },
              initScript: { type: 'string', description: 'Worker init script — started in tmux at every container start (window 0, or window 1 `init` when the environment has its own init script).' },
              sshKeyIds: { type: 'array', items: { type: 'string' }, description: 'Ids of the owner\'s SSH keys attached to the worker (at /run/agentor/ssh/<name> inside).' },
              gitSigningKeyId: { type: 'string', nullable: true, description: 'Attached SSH key used to sign git commits and tags (null/absent = no signing).' },
              sortOrder: { type: 'integer', description: 'Position in the worker list (lower first). One number space across all users, so the order of an admin\'s list and of each user\'s own list agree.' },
              status: { type: 'string', enum: ['creating', 'running', 'stopped', 'removing', 'error'], description: '`error` with an empty containerId means the last rebuild failed and the worker has no container — rebuild it again (or archive / delete it).' },
              createdAt: { type: 'string', format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
              environmentId: { type: 'string', description: 'FK to the assigned environment (absent = the built-in default). The environment config (CPU/memory/network/docker/scripts/env vars/exposed APIs/platform access) is resolved live by this id and not copied onto the worker. Git identity is resolved live from `userId`.' },
              pendingRebuild: { type: 'boolean', description: 'True when rebuild-requiring settings (environment, repos, mounts) were edited but not yet applied via rebuild_container.' },
              importedImage: { type: 'string', description: 'Per-worker image of a worker restored from an export bundle with a captured filesystem.' },
            },
          },
          RepoConfig: {
            type: 'object',
            description: 'A git repository cloned into /workspace when the worker starts',
            properties: {
              provider: { type: 'string', description: 'Git provider id from list_git_providers: `github` (default), `gitlab`, or `gitlab-<name>` for a self-managed GitLab server. Private repos authenticate with the user\'s token for that provider (its `tokenEnvVar`, e.g. GITHUB_TOKEN / GITLAB_TOKEN).' },
              url: { type: 'string', description: 'Clone URL (e.g. https://gitlab.com/group/project) or the repository path on the provider (`owner/repo`, `group/subgroup/project` — a list_git_repos `fullName`)' },
              branch: { type: 'string', description: 'Branch to check out (default: the repository default branch)' },
            },
          },
          MountConfig: {
            type: 'object',
            description: 'A host directory bind-mounted into the worker. Only admins may set mounts unless the server sets ALLOW_USER_HOST_MOUNTS=true; callers inside a worker never may. Paths are normalized and must be absolute, without ".." segments, ":" or control characters.',
            properties: {
              source: { type: 'string', description: 'Absolute path on the Docker host. Refused when it is, contains or lies under the Docker / containerd socket or state, /proc, /sys, /dev or the orchestrator data directory.' },
              target: { type: 'string', description: 'Absolute path inside the worker (not /)' },
              readOnly: { type: 'boolean' },
            },
          },
          ErrorResponse: {
            type: 'object',
            properties: {
              statusCode: { type: 'integer' },
              statusMessage: { type: 'string' },
            },
          },
          SuccessResponse: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
            },
          },
        },
      },
    },
  },
});

import { useContainerManager } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';

export default defineEventHandler(async (event) => {
  const { user } = requireAuth(event);
  const containerManager = useContainerManager();
  await containerManager.sync();
  const all = containerManager.list();
  if (user.role === 'admin') return all;
  return all.filter((c) => c.userId === user.id);
});
