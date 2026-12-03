defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Get the Agentor platform guide',
    description: 'Returns the Agentor platform guide as Markdown with YAML frontmatter (`name: agentor`) — the document every worker installs as the agent skill `agentor` at boot. It explains the worker environment, what survives a rebuild, how to persist the project in the worker\'s setup and init scripts, self-reconfiguration (`agentor` CLI, platform access levels, worker MCP), port and domain mappings, SSH keys and apps. A few values (worker id, display name, environment, platform access, exposed APIs) are filled in for the calling worker. Caller is identified by source IP.',
    operationId: 'workerSelfPlatformGuide',
    responses: {
      200: { description: 'The guide', content: { 'text/markdown': { schema: { type: 'string' } } } },
      401: { description: 'Caller IP did not resolve to a managed worker' },
      409: { description: 'The calling worker is not running' },
    },
  },
});

import { requireWorkerSelf } from '../../utils/worker-auth';
import { buildPlatformGuide } from '../../utils/platform-guide';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);
  const guide = await buildPlatformGuide(ctx);
  setResponseHeader(event, 'content-type', 'text/markdown; charset=utf-8');
  setResponseHeader(event, 'cache-control', 'no-store');
  return guide;
});
