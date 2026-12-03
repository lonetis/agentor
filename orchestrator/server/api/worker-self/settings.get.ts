defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Get the calling worker\'s live settings',
    description: 'Returns the calling worker\'s own settings (display name, setup script, init script, repositories, attached SSH key ids, git signing key, pending rebuild) and the parts of its environment it acts on (name, setup / init scripts, platform access, exposed APIs, network mode, Docker-in-Docker). The worker\'s boot fetches this at every container start to run the current setup and init scripts — the copies baked into the container are only a fallback. Caller is identified by source IP.',
    operationId: 'workerSelfGetSettings',
    responses: {
      200: { description: 'Worker and environment settings', content: { 'application/json': { schema: { $ref: '#/components/schemas/WorkerSelfSettings' } } } },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      409: { description: 'The calling worker is not running' },
    },
    $global: {
      components: {
        schemas: {
          WorkerSelfSettings: {
            type: 'object',
            properties: {
              worker: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  displayName: { type: 'string' },
                  environmentId: { type: 'string', description: 'The assigned environment (the default environment when none is set)' },
                  environmentMissing: { type: 'boolean', description: 'Present (true) when the assigned environment was deleted' },
                  setupScript: { type: 'string', description: 'Runs at every container start after the environment\'s setup script' },
                  initScript: { type: 'string', description: 'Started in tmux after setup (window 0, or window 1 "init" when the environment has its own init script)' },
                  repos: { type: 'array', items: { $ref: '#/components/schemas/RepoConfig' } },
                  sshKeyIds: { type: 'array', items: { type: 'string' } },
                  gitSigningKeyId: { type: ['string', 'null'] },
                  pendingRebuild: { type: 'boolean' },
                },
              },
              environment: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  builtIn: { type: 'boolean' },
                  setupScript: { type: 'string' },
                  initScript: { type: 'string' },
                  platformAccess: { type: 'string', enum: ['none', 'self', 'owner'] },
                  exposeApis: {
                    type: 'object',
                    properties: { portMappings: { type: 'boolean' }, domainMappings: { type: 'boolean' }, usage: { type: 'boolean' } },
                  },
                  networkMode: { type: 'string' },
                  dockerEnabled: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
  },
});

import { requireWorkerSelf, workerSelfSettings } from '../../utils/worker-auth';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  setResponseHeader(event, 'cache-control', 'no-store');
  return workerSelfSettings(ctx.container);
});
