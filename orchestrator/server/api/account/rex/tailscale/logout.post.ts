defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "Sign the current user's Rex server out of Tailscale",
    description: "Forgets the Tailscale device of the user's Rex server (to move it to another tailnet or Tailscale account) and, with Tailscale access still on, starts a new sign-in: the account page (`getAccountRex`, `tailscale.authUrl`) then shows a new sign-in link. 409 when Tailscale access is off. Owner-only.",
    operationId: 'logoutAccountRexTailscale',
    responses: {
      200: { description: 'The Rex gateway access (same shape as getAccountRex)' },
      401: { description: 'Unauthorized' },
      409: { description: 'Tailscale access is not on' },
    },
  },
});

import { requireAuth } from '../../../../utils/auth-helpers';
import { useRexGatewayManager } from '../../../../utils/services';
import type { RexAccountStatus } from '../../../../../shared/types';

export default defineEventHandler(async (event): Promise<RexAccountStatus> => {
  const { user } = requireAuth(event);
  const gateway = useRexGatewayManager();
  try {
    await gateway.tailscaleLogout(user.id);
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    throw createError({ statusCode: status ?? 500, statusMessage: (err as Error).message.slice(0, 300) });
  }
  return gateway.accountStatus(user.id);
});
