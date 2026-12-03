defineRouteMeta({
  openAPI: {
    tags: ['Environments'],
    summary: 'List environments',
    description: 'Returns the built-in default environment (`builtIn: true`) plus the caller\'s own environments (admins see every user\'s). A worker can use the default environment or one owned by the worker\'s owner: use its `id` as `environmentId` when creating a worker or in update_container_settings.',
    operationId: 'listEnvironments',
    responses: {
      200: {
        description: 'Array of environments (built-in default first, then by name)',
        content: {
          'application/json': {
            schema: {
              type: 'array',
              items: { $ref: '#/components/schemas/Environment' },
            },
          },
        },
      },
    },
    $global: {
      components: {
        schemas: {
          EnvironmentInput: {
            type: 'object',
            description: 'Reusable worker configuration: resources, network policy, Docker-in-Docker, env vars, setup + init script, which worker-self APIs are exposed, how much of the platform workers may control (platformAccess) and which git providers\' credentials they get. Edits apply to the workers using the environment as follows: platformAccess and exposeApis immediately; setupScript and initScript at the next container start; resources, network, Docker-in-Docker, env vars and git providers at the next rebuild. Switching a worker to another environment applies at its next rebuild.',
            properties: {
              name: { type: 'string', description: 'Display name (1-100 characters)' },
              cpuLimit: { type: 'number', minimum: 0, description: 'CPU cores per worker (0 = unrestricted)' },
              memoryLimit: { type: 'string', description: 'Memory per worker, e.g. 4g, 512m or 1.5gb (empty = unrestricted)' },
              networkMode: {
                type: 'string',
                enum: ['full', 'block', 'block-all', 'package-managers', 'custom'],
                description: 'Outbound network policy: full (no restrictions), package-managers (package registries only), custom (allowedDomains, optionally plus package registries), block (agent API domains only), block-all (nothing). Agent API domains and git provider hosts stay reachable in every mode except block-all.',
              },
              allowedDomains: { type: 'array', items: { type: 'string' }, description: 'Allowed domains for networkMode custom (hostnames; a leading *. wildcard is allowed, e.g. *.example.com)' },
              includePackageManagerDomains: { type: 'boolean', description: 'In custom mode, also allow the package-registry domains' },
              dockerEnabled: { type: 'boolean', description: 'Run a Docker daemon inside the worker (Docker-in-Docker). The worker then runs as a privileged container, which gives code in it root on the host, so only admins can enable it: for the default environment and admins\' own environments. Regular users\' environments refuse true (and are built without Docker) unless the server sets ALLOW_USER_DOCKER=true. Responses show the effective value.' },
              envVars: { type: 'string', description: 'Extra environment variables as KEY=VALUE lines (override per-user account env vars; blank lines and #-comments are ignored). Names the orchestrator sets (ENVIRONMENT, WORKER, ORCHESTRATOR_URL, AGENTOR_WORKER_TOKEN, EXPOSE_*, ...) or the worker boot depends on (PHASE_*, BASH_ENV, ENV, IFS, TMUX*, internal AGENTOR_* names) are refused with 400.' },
              setupScript: { type: 'string', description: 'Bash script run (as the agent user, sudo available, no stdin) at every container start after the network firewall is set up, BEFORE the worker\'s own setup script. Use it for installs every worker of this environment needs; it must be idempotent and non-interactive. Max 64 KiB.' },
              initScript: { type: 'string', description: 'Bash command started in tmux window 0 (`main`) at every container start once setup finished, e.g. `claude --dangerously-skip-permissions` or `npm run dev`. When the worker has its own init script too, the worker\'s runs in window 1 (`init`); when this is empty, the worker\'s runs in window 0. Empty everywhere = a plain shell. Max 64 KiB.' },
              exposeApis: {
                type: 'object',
                description: 'Which worker-self APIs (port mappings, domain mappings, usage) workers may call from inside. The flags gate only those worker-self routes: a worker with platformAccess owner reaches the same data through the full API regardless. On update, only the flags sent are changed.',
                properties: {
                  portMappings: { type: 'boolean' },
                  domainMappings: { type: 'boolean' },
                  usage: { type: 'boolean' },
                },
              },
              platformAccess: {
                type: 'string',
                enum: ['none', 'self', 'owner'],
                description: 'How much of the platform workers may control on the owner\'s behalf: none (read-only self info plus the exposeApis APIs), self (additionally change their own display name, scripts and repos and rebuild / restart themselves), owner (additionally switch their environment and use the whole Agentor API / MCP tools as the owner). owner is the owner\'s full power except account settings (env vars, SSH keys, logins), user management, admin routes and enabling Docker-in-Docker / host mounts: such a worker can create and delete workers, run commands in the owner\'s other workers and edit the owner\'s environments, so it can also lift this environment\'s other restrictions (git providers, network) for its next rebuild. Default owner. Use none or self for untrusted code.',
              },
              enabledGitProviderIds: {
                type: 'array',
                items: { type: 'string' },
                nullable: true,
                description: "Git provider ids (see list_git_providers) whose credentials workers get (null = all, also providers configured later; [] = none; default null). For every other provider the owner's token env var (GITHUB_TOKEN, GITLAB_TOKEN, GITLAB_<NAME>_TOKEN) is withheld — also from this environment's own envVars — together with the provider CLI's own variables (GH_TOKEN, … / GITLAB_ACCESS_TOKEN, OAUTH_TOKEN), and git, gh / glab and the Docker registry login are not authenticated for it, so code running in the worker cannot reach the owner's repositories there. Public repositories still clone. Use [] to run untrusted code, together with platformAccess none or self: with owner access a worker can re-enable providers in its environment or read tokens from the owner's other workers.",
              },
            },
          },
          Environment: {
            type: 'object',
            allOf: [
              { $ref: '#/components/schemas/EnvironmentInput' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  builtIn: { type: 'boolean', description: 'True for the single platform-wide default environment (used by workers without an environmentId). Admins can edit it (update_environment) and restore it (reset_environment); nobody can delete it.' },
                  userId: { type: 'string', nullable: true, description: 'Owner (null for the built-in default)' },
                  createdAt: { type: 'string', format: 'date-time' },
                  updatedAt: { type: 'string', format: 'date-time' },
                },
              },
            ],
          },
        },
      },
    },
  },
});

import { useEnvironmentStore } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';
import { presentEnvironment } from '../../utils/worker-privileges';

export default defineEventHandler((event) => {
  const { user } = requireAuth(event);
  const all = useEnvironmentStore().list();
  const visible = user.role === 'admin' ? all : all.filter((e) => e.userId === null || e.userId === user.id);
  return visible.map(presentEnvironment);
});
