defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Change the calling worker\'s settings',
    description: 'Changes the calling worker\'s own settings; only the fields present are changed, with the same validation as the dashboard. Requires the environment\'s platform access to be `self` or `owner`. `displayName` applies immediately; `setupScript` and `initScript` apply on the next container start (restart or rebuild) — this is how an agent persists its project setup across rebuilds; `repos` applies on the next rebuild. `environmentId` needs platform access `owner` and the default environment or one of the owner\'s; it applies on the next rebuild — until then the worker keeps its current environment entirely (platform access, exposed APIs, scripts, network, Docker, env vars). Mounts and SSH keys cannot be changed from inside a worker (403). Returns the updated settings in the shape of GET /api/worker-self/settings. Caller is identified by source IP; browser requests are refused.',
    operationId: 'workerSelfUpdateSettings',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              displayName: { type: 'string', description: 'Free-form label shown in the dashboard (1-100 characters)' },
              setupScript: { type: 'string', description: 'Bash script run at every container start, after the environment\'s setup script, non-interactively (no stdin). Empty string clears it.' },
              initScript: { type: 'string', description: 'Script started in tmux after setup at every container start (e.g. a dev server or an agent CLI). Empty string clears it.' },
              repos: { type: 'array', items: { $ref: '#/components/schemas/RepoConfig' }, description: 'Replacement repository list (it REPLACES the stored list: send the current entries from GET /api/worker-self/settings plus your change); applies on the next rebuild, which clones every listed repo whose /workspace/<name> is missing' },
              environmentId: { type: 'string', description: 'Environment to assign: the default or one of the owner\'s (needs platform access `owner`; applies on the next rebuild)' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'Updated settings', content: { 'application/json': { schema: { $ref: '#/components/schemas/WorkerSelfSettings' } } } },
      400: { description: 'Validation error' },
      401: { description: 'Caller IP did not resolve to a managed worker, or its owner no longer exists' },
      403: { description: 'Platform access too low for a field, a field that cannot be changed from a worker, or a browser request' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf, requirePlatformAccess, resolveWorkerOwnerAuth, workerSelfSettings } from '../../utils/worker-auth';
import { applyWorkerSettingsPatch } from '../../utils/worker-settings';
import { rethrowAsHttpError } from '../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  const access = requirePlatformAccess(ctx, 'self');
  const auth = await resolveWorkerOwnerAuth(ctx, access);
  const body = await readBody(event);
  try {
    const updated = await applyWorkerSettingsPatch(auth, ctx.container, body, {
      // Host bind mounts reach outside the container, and SSH keys are the
      // user's choice — neither is a worker's to change. Switching environments
      // can lift the worker's own restrictions, so it needs `owner`.
      allowMounts: false,
      allowEnvironment: access === 'owner',
      allowSshKeys: false,
    });
    useLogger().info(`[worker-self] ${ctx.containerName} (${updated.displayName}) changed its settings: ${Object.keys(body ?? {}).join(', ') || 'nothing'}`);
    return workerSelfSettings(updated);
  } catch (err) {
    rethrowAsHttpError(err);
  }
});
