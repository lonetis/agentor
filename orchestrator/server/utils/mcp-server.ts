import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { AuthInfo, McpHttpHandler } from '@modelcontextprotocol/server';
import { requireMcpAuth } from '@better-auth/mcp';
import type { JWTPayload } from 'jose';
import { useAuth, getMcpAuthConfig, MCP_REQUIRED_SCOPES } from './auth';
import type { AuthContext } from './auth-helpers';
import { loadApiTools, registerApiTools } from './mcp-tools';
import { hasAuthorizedApp } from './oauth-apps';
import { assetToText } from './platform-guide';
import { useContainerManager } from './services';

/**
 * The Agentor MCP servers. Two endpoints share one server factory and one
 * stateless Streamable HTTP handler:
 *
 * - `/mcp` — for MCP clients outside Agentor. `requireMcpAuth` verifies the
 *   OAuth access token (a JWT issued by better-auth's MCP plugin, audience-bound
 *   to the `/mcp` resource; keys read in-process) and answers unauthenticated
 *   requests with the RFC 9728 challenge that starts the client's OAuth flow.
 * - `/api/worker-self/mcp` — for agents inside a worker whose environment
 *   grants `platformAccess: 'owner'`. No OAuth: the worker is identified by its
 *   source IP and acts as its owner with role `user` (see `worker-auth.ts`);
 *   its tool list is filtered by the worker policy and the instructions start
 *   with the worker's identity. Independent of the OAuth MCP enable flag.
 *
 * Transport: the SDK's stateless `createMcpHandler` serves both the 2025-era and
 * 2026-07-28 protocol revisions, building one server per request. Tools are
 * generated from the REST API's OpenAPI spec (see `mcp-tools.ts`) and bound to
 * the calling user, so a tool can do exactly what that user can do in the
 * dashboard.
 */

const SERVER_INFO = { name: 'agentor', title: 'Agentor', version: '1.0.0' };
const GUIDE_URI = 'agentor://guide';

let instructionsPromise: Promise<string> | null = null;

function loadInstructions(): Promise<string> {
  instructionsPromise ??= useStorage('assets:mcp').getItem('instructions.md').then(assetToText).catch((err) => {
    instructionsPromise = null;
    throw err;
  });
  return instructionsPromise;
}

/** Instructions prefix for the worker MCP endpoint: who "you" are, so an agent
 * can tell its own worker apart from the others the tools can reach. */
function workerPreamble(auth: AuthContext): string {
  const worker = auth.worker!;
  const displayName = useContainerManager().get(worker.workerId)?.displayName ?? worker.containerName;
  return [
    '# You are running inside an Agentor worker',
    '',
    `This MCP server was reached from inside worker \`${worker.workerId}\` ("${displayName}", container \`${worker.containerName}\`). `
      + `Its tools act as the worker's owner (${auth.user.email}) with the role \`user\`: account, user-management and worker-self routes are not available here.`,
    '',
    `- Your own worker's id is \`${worker.workerId}\` — pass it as \`id\` to change, rebuild or inspect yourself (e.g. \`update_container_settings\`).`,
    '- Rebuilding, restarting, stopping, archiving or deleting your own worker ends this agent session. Persist your work first, and prefer the `agentor` CLI inside the worker (`agentor rebuild`, `agentor restart`), which returns before the container goes away. If you use the rebuild tool on yourself, ask for the asynchronous variant.',
    '- The skill `agentor` (also `agentor guide`) explains how to persist your project across rebuilds with the worker\'s setup and init scripts.',
    '- Not from here (403): the account tools (env vars, SSH keys, inbound SSH key, Rex, agent logins), attaching SSH keys or host mounts to a worker (`sshKeyIds`, `gitSigningKeyId`, `mounts` on `create_container` / `update_container_settings`) and worker export / import. The "SSH and signed commits" workflow below is for the user in the dashboard or an external MCP client: ask them to attach keys.',
    '- Switching your worker\'s `environmentId` takes effect on its next rebuild; until then the old environment (platform access, exposed APIs, scripts, network, Docker) stays in force.',
    '',
    '---',
    '',
  ].join('\n');
}

async function createAgentorMcpServer(auth: AuthContext): Promise<McpServer> {
  const [base, tools] = await Promise.all([loadInstructions(), loadApiTools()]);
  const instructions = auth.worker ? `${workerPreamble(auth)}${base}` : base;
  const server = new McpServer(SERVER_INFO, { instructions });
  registerApiTools(server, tools, auth);
  // The same guide as the `instructions`, for clients that surface resources
  // but not server instructions.
  server.registerResource(
    'agentor-guide',
    GUIDE_URI,
    { title: 'Agentor guide', description: 'What Agentor is and how to use its tools', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: instructions }] }),
  );
  return server;
}

let httpHandler: McpHttpHandler | null = null;

/** The shared stateless MCP handler. The authenticated user travels in
 * `authInfo.extra.agentor`, set by whichever endpoint verified the caller. */
function useMcpHttpHandler(): McpHttpHandler {
  httpHandler ??= createMcpHandler(async (ctx) => {
    const auth = ctx.authInfo?.extra?.agentor as AuthContext | undefined;
    if (!auth) throw new Error('MCP request reached the server factory without an authenticated user');
    return createAgentorMcpServer(auth);
  }, {
    onerror: (err) => useLogger().warn(`[mcp] ${err.message}`),
  });
  return httpHandler;
}

function tokenClientId(claims: JWTPayload): string {
  return String(claims.client_id ?? claims.azp ?? '');
}

/** Resolves the verified token to the Agentor user it acts for. Access tokens
 * are stateless JWTs that outlive account changes, so the user and the user's
 * authorization of the client are re-checked on every request: deleted or
 * banned users and revoked applications lose MCP access immediately. */
async function resolveTokenUser(claims: JWTPayload): Promise<AuthContext | null> {
  if (!claims.sub) return null;
  const ctx = await useAuth().$context;
  const user = await ctx.internalAdapter.findUserById(claims.sub);
  if (!user || user.banned) return null;
  if (!(await hasAuthorizedApp(user.id, tokenClientId(claims)))) return null;
  return { user: { id: user.id, email: user.email, name: user.name, role: user.role ?? null } };
}

/** RFC 6750 `invalid_token` challenge (with the RFC 9728 metadata pointer) for
 * a token that verified but no longer grants access — clients re-authorize. */
function revokedTokenResponse(resource: string): Response {
  const url = new URL(resource);
  const metadata = `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`;
  const message = 'Access revoked: the user no longer exists or no longer authorizes this application';
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'WWW-Authenticate': `Bearer error="invalid_token", error_description="${message}", resource_metadata="${metadata}"`,
    },
  });
}

function buildOAuthMcpRequestHandler(): (request: Request) => Promise<Response> {
  const mcpConfig = getMcpAuthConfig();
  return requireMcpAuth(
    useAuth(),
    async (request, claims) => {
      const auth = await resolveTokenUser(claims);
      if (!auth) return revokedTokenResponse(mcpConfig.resource!);
      const token = request.headers.get('authorization')?.replace(/^\S+\s+/, '') ?? '';
      const authInfo: AuthInfo = {
        token,
        clientId: tokenClientId(claims),
        scopes: typeof claims.scope === 'string' ? claims.scope.split(' ') : [],
        expiresAt: claims.exp,
        extra: { agentor: auth },
      };
      return useMcpHttpHandler().fetch(request, { authInfo });
    },
    // No `jwksUrl`: without it better-auth (≥ 1.7.23) reads the JWT plugin's
    // signing keys in-process instead of fetching its own `/jwks` endpoint.
    { resource: mcpConfig.resource, requiredScopes: MCP_REQUIRED_SCOPES },
  );
}

let oauthRequestHandler: ((request: Request) => Promise<Response>) | null = null;

/** The OAuth-protected `/mcp` request handler (web-standard Request → Response). */
export function useMcpRequestHandler(): (request: Request) => Promise<Response> {
  oauthRequestHandler ??= buildOAuthMcpRequestHandler();
  return oauthRequestHandler;
}

/** Serves one request of the worker MCP endpoint for an already-verified
 * worker owner context (`resolveWorkerOwnerAuth`, `auth.worker` set). */
export function handleWorkerMcpRequest(request: Request, auth: AuthContext): Promise<Response> {
  if (!auth.worker) throw new Error('handleWorkerMcpRequest needs a worker auth context');
  const authInfo: AuthInfo = {
    // There is no bearer token: the worker was identified by its source IP.
    token: '',
    clientId: `worker:${auth.worker.workerId}`,
    scopes: [...MCP_REQUIRED_SCOPES],
    extra: { agentor: auth },
  };
  return useMcpHttpHandler().fetch(request, { authInfo });
}
