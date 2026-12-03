defineRouteMeta({
  openAPI: {
    tags: ['Account'],
    summary: "Change the current user's Rex terminal gateway access",
    description: "Rex (a terminal app) shows each of the user's workers as a session and each tmux window as a tab, served by the user's own Rex server on the Agentor Rex gateway. The user reaches it over SSH (`ssh: true`: `ssh://<username>@<host>:<port>`, logins with the SSH public key saved in Account → SSH) and/or over their own tailnet (`tailscale: true`: the Rex server joins it with Rex's built-in Tailscale as device `tailscaleHostname`; the account page then shows a sign-in link until the device is signed in — or send a one-time `tailscaleAuthKey` to enroll it directly — and only the Tailscale login that signed it in may connect). Each can be turned on and off on its own; turning the first one on creates the gateway account and mirrors every worker, turning the last one off deletes the account and ends the user's Rex sessions (workers and their tmux windows are not touched). `terminalMode`: `native` (default) gives worker tabs Rex's own selection, copy, find and scrollback, `tmux` keeps tmux's mouse mode; open tabs reconnect in the new mode. `createWorkers` (default true): a session the user creates in Rex creates a worker named after the session, in `workerEnvironmentId` (null = the default environment). Only the fields sent change; `enabled` is an older alias of `ssh`. 409 when the server does not offer the requested access. Owner-only.",
    operationId: 'updateAccountRex',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              ssh: { type: 'boolean', description: 'SSH access to the gateway' },
              tailscale: { type: 'boolean', description: "The user's Rex server joins their tailnet" },
              tailscaleHostname: { type: 'string', description: 'Tailnet device name: one DNS label (letters, digits, hyphens, 1-63 characters)' },
              tailscaleAuthKey: { type: 'string', description: 'One-time Tailscale auth key to enroll the device without the browser sign-in (used once, never stored)' },
              terminalMode: { type: 'string', enum: ['native', 'tmux'] },
              createWorkers: { type: 'boolean', description: 'A session created in Rex creates a worker' },
              workerEnvironmentId: { type: ['string', 'null'], description: 'Environment of workers created from Rex sessions (the default or one of your own; null = the default)' },
              enabled: { type: 'boolean', description: 'Older alias of `ssh`' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The updated Rex gateway access (same shape as getAccountRex)' },
      400: { description: 'Invalid request body' },
      401: { description: 'Unauthorized' },
      403: { description: 'The environment belongs to another user' },
      409: { description: 'The server does not offer the requested access (REX_GATEWAY / REX_GATEWAY_SSH / REX_GATEWAY_TAILSCALE)' },
    },
  },
});

import { requireAuth } from '../../utils/auth-helpers';
import { useEnvironmentStore, useRexGatewayManager } from '../../utils/services';
import { REX_TERMINAL_MODES, TAILSCALE_HOSTNAME_RE } from '../../utils/rex-store';
import type { RexSettingsPatch, RexTerminalMode } from '../../utils/rex-store';
import { environmentUsableBy } from '../../utils/worker-privileges';
import { closeRexAttaches } from '../../utils/rex-attach';
import type { RexAccountStatus } from '../../../shared/types';

const AUTH_KEY_RE = /^[A-Za-z0-9_:-]{8,512}$/;

function bad(message: string): never {
  throw createError({ statusCode: 400, statusMessage: message });
}

export default defineEventHandler(async (event): Promise<RexAccountStatus> => {
  const { user } = requireAuth(event);
  const body = await readBody<Record<string, unknown>>(event).catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Body must be a JSON object');

  const patch: RexSettingsPatch = {};
  for (const key of ['ssh', 'tailscale', 'createWorkers'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') bad(`${key} must be true or false`);
    patch[key] = body[key] as boolean;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') bad('enabled must be true or false');
    if (patch.ssh === undefined) patch.ssh = body.enabled;
  }
  if (body.tailscaleHostname !== undefined) {
    const hostname = typeof body.tailscaleHostname === 'string' ? body.tailscaleHostname.trim() : '';
    if (!TAILSCALE_HOSTNAME_RE.test(hostname)) bad('tailscaleHostname must be one DNS label: 1-63 letters, digits or hyphens, not starting or ending with a hyphen');
    patch.tailscaleHostname = hostname;
  }
  let tailscaleAuthKey: string | undefined;
  if (body.tailscaleAuthKey !== undefined && body.tailscaleAuthKey !== '') {
    const key = typeof body.tailscaleAuthKey === 'string' ? body.tailscaleAuthKey.trim() : '';
    if (!AUTH_KEY_RE.test(key)) bad('tailscaleAuthKey does not look like a Tailscale auth key');
    tailscaleAuthKey = key;
  }
  if (body.terminalMode !== undefined) {
    if (!REX_TERMINAL_MODES.includes(body.terminalMode as RexTerminalMode)) bad('terminalMode must be "native" or "tmux"');
    patch.terminalMode = body.terminalMode as RexTerminalMode;
  }
  if (body.workerEnvironmentId !== undefined) {
    if (body.workerEnvironmentId === null || body.workerEnvironmentId === '') {
      patch.workerEnvironmentId = null;
    } else if (typeof body.workerEnvironmentId !== 'string') {
      bad('workerEnvironmentId must be an environment id or null');
    } else {
      const env = useEnvironmentStore().getById(body.workerEnvironmentId);
      if (!env) bad('Unknown environment');
      if (!environmentUsableBy(env, user.id)) {
        throw createError({ statusCode: 403, statusMessage: 'Workers can only use the default environment or one of your own' });
      }
      patch.workerEnvironmentId = env.builtIn ? null : env.id;
    }
  }
  if (Object.keys(patch).length === 0 && !tailscaleAuthKey) bad('Nothing to change');

  const gateway = useRexGatewayManager();
  const before = gateway.store.get(user.id)?.terminalMode;
  try {
    await gateway.updateSettings(user.id, patch, { tailscaleAuthKey });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status) throw createError({ statusCode: status, statusMessage: (err as Error).message });
    throw err;
  }
  // Open worker tabs pick the new mode up when they reconnect.
  if (patch.terminalMode && patch.terminalMode !== (before ?? 'native')) closeRexAttaches(user.id);
  return gateway.accountStatus(user.id);
});
