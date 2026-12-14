/**
 * The orchestrator's single registry of agent CLIs. The worker image side of an
 * agent is its directory `worker/agentor/agents/<id>/` (manifest, install and
 * setup scripts); everything the ORCHESTRATOR needs to know about it lives here,
 * so adding an agent touches exactly one orchestrator file:
 *
 * - `apiDomains` — model API, auth and telemetry hosts that must stay
 *   reachable in restricted network modes (firewall allowlist, see
 *   `getAllAgentApiDomains`);
 * - `credential` — the OAuth login file the CLI reads and writes. Each user has
 *   one copy at `<DATA_DIR>/users/<userId>/credentials/<fileName>`, shared by
 *   every worker they own (`share`), so a login in one worker is shared by all
 *   of them. Worker exports strip these files (they are the owner's secrets,
 *   see `worker-export.ts`). Omit it for a CLI that only uses API keys.
 *
 * Env vars are NOT configured here — API keys flow through the per-user
 * uniform env-var list (`renderUserEnvVars`). Usage monitoring is optional and
 * agent-specific (`usage-checker.ts`).
 */
export interface AgentDefinition {
  /** Matches the worker manifest id (`worker/agentor/agents/<id>/agent.json`). */
  id: string;
  displayName: string;
  apiDomains: string[];
  credential?: {
    /** File name in the user's credentials directory on the host. */
    fileName: string;
    /** Where the CLI expects it inside a worker. Must lie inside the agent-data
     * volume (`/home/agent/.agent-data`): the orchestrator pre-creates the
     * mountpoint there (Docker Desktop's virtiofs needs the nested bind target
     * to exist) and the worker symlinks the agent's config dir into the volume. */
    containerPath: string;
    /** How the worker reaches the shared file (default `bind`):
     * - `bind` — the file itself is bind-mounted at `containerPath`. Only for
     *   CLIs that rewrite the file in place: a bind-mounted file can be neither
     *   replaced (rename) nor deleted (EBUSY).
     * - `link` — for CLIs that save atomically (temp file + rename) or delete
     *   the file on logout. `fileName` is `<dir>/<file>`; the directory
     *   `credentials/<dir>/` — holding nothing else, since the worker may write
     *   anything into it — is bind-mounted at `WORKER_CREDENTIALS_DIR/<dir>`,
     *   and the worker keeps `containerPath` a symlink to the file in there
     *   (`bin/credential-links`: the CLI must follow the link when it saves; a
     *   deleted link is a logout of every worker). Logged out = no file (Codex
     *   reads even `{}` as a login), so it is never seeded and a reset deletes
     *   it. The orchestrator never follows a symlink in such a directory
     *   (`UserCredentialManager`). */
    share?: 'bind' | 'link';
    /** A `link` credential's earlier `bind` file name, copied into the new
     * location once (workers built before the switch keep the old file). */
    legacyFileName?: string;
  };
}

/** Where the directories of `link` credentials are mounted inside a worker. */
export const WORKER_CREDENTIALS_DIR = '/home/agent/.agent-credentials';

export const AGENTS: readonly AgentDefinition[] = [
  {
    id: 'claude',
    displayName: 'Claude',
    apiDomains: [
      'api.anthropic.com',
      'claude.ai',
      'console.anthropic.com',
      'statsig.anthropic.com',
      'sentry.io',
      'storage.googleapis.com',
    ],
    credential: { fileName: 'claude.json', containerPath: '/home/agent/.agent-data/.claude/.credentials.json' },
  },
  {
    id: 'codex',
    displayName: 'Codex',
    apiDomains: [
      'api.openai.com',
      'chatgpt.com',
      'chat.openai.com',
      'auth.openai.com',
      'ab.chatgpt.com',
      'sentry.io',
    ],
    // Codex replaces auth.json atomically (it follows a symlink to do so) and
    // deletes it on logout, so a bind-mounted file fails with EBUSY.
    credential: {
      fileName: 'codex/auth.json',
      containerPath: '/home/agent/.agent-data/.codex/auth.json',
      share: 'link',
      legacyFileName: 'codex.json',
    },
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    apiDomains: [
      'cloudcode-pa.googleapis.com',
      'daily-cloudcode-pa.googleapis.com',
      'aicode.googleapis.com',
      'generativelanguage.googleapis.com',
      'accounts.google.com',
      'oauth2.googleapis.com',
      'www.googleapis.com',
      'play.googleapis.com',
      'lh3.googleusercontent.com',
      'antigravity.google',
      'antigravity-unleash.goog',
      // Self-update: release manifest + binary download
      'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
      'storage.googleapis.com',
    ],
    // Antigravity CLI falls back from the OS keyring to this file when there is
    // no D-Bus session bus, which is always the case in a worker.
    credential: {
      fileName: 'antigravity.json',
      containerPath: '/home/agent/.agent-data/.gemini/antigravity-cli/antigravity-oauth-token',
    },
  },
];

/** Outbound hosts of worker components that are not agent CLIs but must also
 * work in restricted network modes. `id` matches the app registry (`apps.ts`). */
const COMPONENT_API_DOMAINS: readonly { id: string; apiDomains: string[] }[] = [
  {
    id: 'vscode',
    apiDomains: [
      '*.tunnels.api.visualstudio.com',
      '*.devtunnels.ms',
      'global.rel.tunnels.api.visualstudio.com',
      'login.microsoftonline.com',
      '*.vscode-cdn.net',
      'update.code.visualstudio.com',
      'vscode.download.prss.microsoft.com',
    ],
  },
];

/** Every agent's (and worker component's) API domains, deduplicated — injected
 * into the allowlist of every restricted network mode except `block-all`. */
export function getAllAgentApiDomains(): string[] {
  const domains = new Set<string>();
  for (const source of [...AGENTS, ...COMPONENT_API_DOMAINS]) {
    for (const d of source.apiDomains) domains.add(d);
  }
  return [...domains];
}

/** A per-user OAuth credential file of one agent (see `AgentDefinition.credential`). */
export interface AgentCredentialMapping {
  agentId: string;
  fileName: string;
  containerPath: string;
  share: 'bind' | 'link';
  legacyFileName?: string;
}

/** The agents that share an OAuth login across a user's workers, derived from
 * `AGENTS`. */
export const AGENT_CREDENTIAL_MAPPINGS: readonly AgentCredentialMapping[] = AGENTS.flatMap((a) =>
  a.credential ? [{ agentId: a.id, ...a.credential, share: a.credential.share ?? 'bind' }] : [],
);
