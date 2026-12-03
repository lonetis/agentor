defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "Turn the current user's Rex terminal gateway access on or off",
    description: "Turning Rex on creates the user's account on the Rex gateway (starting the gateway container if it is not running yet) and mirrors every worker as a Rex session; the response then carries the `sshUrl` to add in Rex. Logins need an SSH public key saved in Account → SSH. Turning it on again after turning it off keeps the username but issues a new internal token. Turning it off deletes the gateway account and ends all of the user's Rex sessions (workers and their tmux windows are not touched). 409 when the server runs without a gateway. Owner-only.",
    operationId: 'updateAccountRex',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['enabled'],
            properties: { enabled: { type: 'boolean' } },
          },
        },
      },
    },
    responses: {
      200: { description: 'The updated Rex gateway access (same shape as getAccountRex)' },
      400: { description: 'Invalid request body' },
      401: { description: 'Unauthorized' },
      409: { description: 'The Rex gateway is turned off on this server (REX_GATEWAY=off)' },
    },
  },
});

import { requireAuth } from '../../utils/auth-helpers';
import { useConfig, useRexGatewayManager } from '../../utils/services';
import type { RexAccountStatus } from '../../../shared/types';

export default defineEventHandler(async (event): Promise<RexAccountStatus> => {
  const { user } = requireAuth(event);
  const body = await readBody<{ enabled?: unknown }>(event).catch(() => null);
  if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
    throw createError({ statusCode: 400, statusMessage: 'Body must be {"enabled": true|false}' });
  }
  if (body.enabled && useConfig().rexGatewayMode === 'off') {
    throw createError({ statusCode: 409, statusMessage: 'The Rex gateway is turned off on this server (REX_GATEWAY=off)' });
  }
  const gateway = useRexGatewayManager();
  await gateway.setEnabled(user.id, user.email, body.enabled);
  return gateway.accountStatus(user.id);
});
