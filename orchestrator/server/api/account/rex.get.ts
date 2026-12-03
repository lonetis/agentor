defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "Get the current user's Rex terminal gateway access",
    description: "Rex (a terminal app) can connect to Agentor through ONE ssh endpoint, the Rex gateway: each of the user's workers shows up as a Rex session and each tmux window of a worker as a tab. Returns whether the gateway is available on this server, whether the user turned it on, the user's gateway username and the `sshUrl` to add in Rex (`rex hosts add agentor <sshUrl>`), whether an SSH public key is saved (Account → SSH; the gateway only accepts key logins) and the gateway's state (`off`, `starting`, `running`, `error`, with `message` explaining problems). Owner-only.",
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
                enabled: { type: 'boolean' },
                username: { type: 'string', description: 'Unix account on the gateway (empty until Rex was turned on once)' },
                host: { type: 'string' },
                port: { type: 'integer' },
                sshUrl: { type: 'string', description: '`ssh://<username>@<host>:<port>` (empty while disabled)' },
                hasSshKey: { type: 'boolean' },
                gatewayStatus: { type: 'string', enum: ['off', 'starting', 'running', 'error'] },
                message: { type: 'string', description: 'What is wrong or missing, if anything' },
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
