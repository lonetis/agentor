defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "Get the current user's Rex terminal gateway access",
    description: "Rex (a terminal app) shows each of the user's workers as a session and each tmux window as a tab, served by the user's own Rex server on the Agentor Rex gateway, which the user reaches over SSH and/or their own tailnet (each turned on separately, see updateAccountRex). Returns whether the gateway is available, the user's gateway account (their Agentor username), SSH access (`ssh.url` to add in Rex: `rex hosts add agentor <url>`; logins need an SSH public key saved in Account → SSH), Tailscale access (`tailscale.state` of the device; `tailscale.authUrl` is the sign-in link while it needs one, `tailscale.url` the address to add in Rex once it runs), the terminal mode of worker tabs, whether sessions created in Rex create workers (and in which environment) and the gateway's state (`off`, `starting`, `running`, `error`, with `message` explaining problems). Owner-only.",
    operationId: 'getAccountRex',
    responses: {
      200: {
        description: 'Rex gateway access of the current user',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                available: { type: 'boolean', description: 'False when the server runs without a gateway (REX_GATEWAY=off)' },
                enabled: { type: 'boolean', description: 'Any access on (the user has a gateway account)' },
                username: { type: 'string', description: 'The gateway account: the user\'s Agentor username' },
                ssh: {
                  type: 'object',
                  properties: {
                    available: { type: 'boolean', description: 'False when the server publishes no SSH port (REX_GATEWAY_SSH=off)' },
                    enabled: { type: 'boolean' },
                    host: { type: 'string' },
                    port: { type: 'integer' },
                    url: { type: 'string', description: '`ssh://<username>@<host>:<port>` (empty while off)' },
                    hasKey: { type: 'boolean', description: 'Whether an SSH public key is saved (Account → SSH)' },
                  },
                },
                tailscale: {
                  type: 'object',
                  properties: {
                    available: { type: 'boolean', description: 'False when the server does not offer it (REX_GATEWAY_TAILSCALE=off)' },
                    enabled: { type: 'boolean' },
                    hostname: { type: 'string', description: 'Tailnet device name of the user\'s Rex server' },
                    state: { type: 'string', description: 'disabled, starting, needs_login, running, ... (as Rex reports it)' },
                    authUrl: { type: 'string', description: 'Sign-in link while the device needs one' },
                    url: { type: 'string', description: 'Address to add in Rex once the device runs' },
                    owner: { type: 'string', description: 'Tailscale login that owns the device' },
                    error: { type: 'string', description: 'A problem turning Tailscale on or off' },
                  },
                },
                gatewayStatus: { type: 'string', enum: ['off', 'starting', 'running', 'error'] },
                terminalMode: { type: 'string', enum: ['native', 'tmux'], description: 'native: Rex\'s own selection, copy and scrollback in worker tabs; tmux: tmux\'s mouse mode' },
                createWorkers: { type: 'boolean', description: 'A session created in Rex creates a worker' },
                workerEnvironmentId: { type: ['string', 'null'], description: 'Environment of those workers (null = the default environment)' },
                message: { type: 'string', description: 'What is wrong or missing, if anything' },
                host: { type: 'string', description: 'Same as ssh.host' },
                port: { type: 'integer', description: 'Same as ssh.port' },
                sshUrl: { type: 'string', description: 'Same as ssh.url' },
                hasSshKey: { type: 'boolean', description: 'Same as ssh.hasKey' },
              },
            },
          },
        },
      },
      401: { description: 'Unauthorized' },
    },
  },
});

import { requireAuth } from '../../utils/auth-helpers';
import { useRexGatewayManager } from '../../utils/services';
import type { RexAccountStatus } from '../../../shared/types';

export default defineEventHandler(async (event): Promise<RexAccountStatus> => {
  const { user } = requireAuth(event);
  return useRexGatewayManager().accountStatus(user.id);
});
