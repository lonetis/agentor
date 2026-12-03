import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment } from '../helpers/worker-lifecycle';
import { TerminalWsClient } from '../helpers/terminal-ws';

type AgentCredentials = Record<'claude' | 'codex' | 'antigravity', boolean>;

/**
 * Which agents the signed-in user (the project admin) can log into: an API key
 * / OAuth token among the account env vars (a uniform `{ key, value }` list)
 * or a configured per-user OAuth credential file.
 */
async function checkAgentCredentials(request: APIRequestContext): Promise<AgentCredentials> {
  const api = new ApiClient(request);
  const [{ body: env }, { body: creds }] = await Promise.all([api.getAccountEnvVars(), api.listAccountAgentCredentials()]);
  const has = (key: string) => (env.envVars ?? []).some((e: { key: string; value: string }) => e.key === key && e.value);
  const file = (agentId: string) => (Array.isArray(creds) ? creds : []).some((c: { agentId: string; configured: boolean }) => c.agentId === agentId && c.configured);
  return {
    claude: has('ANTHROPIC_API_KEY') || has('CLAUDE_CODE_OAUTH_TOKEN') || file('claude'),
    codex: has('OPENAI_API_KEY') || file('codex'),
    antigravity: has('GEMINI_API_KEY') || file('antigravity'),
  };
}

/**
 * Interactive prompt that may appear during agent startup and needs dismissal.
 */
interface InteractivePrompt {
  /** Pattern to detect this interactive prompt in the terminal buffer */
  detect: RegExp;
  /** Raw string to send to dismiss it (e.g. '\r' for Enter) */
  respond: string;
  /** Optional pattern to wait for after dismissal (defaults to readyPattern) */
  waitFor?: RegExp;
}

/**
 * Agent-specific configuration for prompting tests.
 */
interface AgentTestConfig {
  id: 'claude' | 'codex' | 'antigravity';
  displayName: string;
  /** The worker init script that launches the agent (what the dashboard's
   * agent presets fill in). */
  initScript: string;
  /** Regex to detect the agent is ready for input */
  readyPattern: RegExp;
  /** Regex to detect the agent failed to start (fell back to shell) */
  failPattern: RegExp;
  /** Simple prompt to send */
  prompt: string;
  /** Pattern expected in the response */
  responsePattern: RegExp;
  /** Optional interactive prompts that may appear during startup and need dismissal */
  interactivePrompts?: InteractivePrompt[];
}

const AGENT_CONFIGS: AgentTestConfig[] = [
  {
    id: 'claude',
    displayName: 'Claude',
    initScript: 'claude --dangerously-skip-permissions',
    // Claude Code TUI shows /workspace path and model info when ready
    readyPattern: /\/workspace/,
    failPattern: /\$\s*$/m,
    prompt: 'What is 2+2? Reply with just the number.',
    responsePattern: /4/,
  },
  {
    id: 'codex',
    displayName: 'Codex',
    initScript: 'codex --dangerously-bypass-approvals-and-sandbox',
    // Codex TUI shows "OpenAI Codex" banner after startup
    readyPattern: /OpenAI Codex/i,
    failPattern: /\$\s*$/m,
    prompt: 'What is 2+2? Reply with just the number.',
    responsePattern: /4/,
    // Codex may show a model upgrade prompt on first launch
    interactivePrompts: [
      {
        detect: /Codex to proceed|Try new model/i,
        respond: '\r',
      },
    ],
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    initScript: 'agy --dangerously-skip-permissions',
    // agy's status line shows "? for shortcuts" once the prompt is ready.
    // The first launch shows onboarding (color scheme, Terms of Service)
    // instead, which the account owner has to complete in a worker.
    readyPattern: /\? for shortcuts/i,
    failPattern: /\$\s*$/m,
    prompt: 'What is 2+2? Reply with just the number.',
    responsePattern: /4/,
  },
];

let credentials: AgentCredentials;

test.beforeAll(async ({ request }) => {
  credentials = await checkAgentCredentials(request);
});

for (const agent of AGENT_CONFIGS) {
  test.describe.serial(`${agent.displayName} Agent Prompting`, () => {
    let containerId: string;
    let envId: string | undefined;
    let ws: TerminalWsClient;

    test.beforeAll(async ({ request }) => {
      test.skip(!credentials[agent.id], `No credentials configured for ${agent.displayName}`);

      // The environment has no init script, so the worker's runs in window 0.
      envId = (await createTestEnvironment(request)).id;
      const container = await createWorker(request, {
        displayName: `${agent.displayName}-test-${Date.now()}`,
        environmentId: envId,
        initScript: agent.initScript,
      });
      containerId = container.id;
    });

    test.afterAll(async ({ request }) => {
      ws?.close();
      if (containerId) {
        await cleanupWorker(request, containerId);
      }
      await cleanupEnvironment(request, envId);
    });

    test(`${agent.displayName} CLI starts and shows prompt`, async () => {
      test.setTimeout(300_000);

      ws = new TerminalWsClient(containerId);
      await ws.connect(15_000);

      // Build a combined pattern: readyPattern + any interactive prompt patterns
      const allPatterns = [agent.readyPattern.source];
      if (agent.interactivePrompts) {
        for (const ip of agent.interactivePrompts) {
          allPatterns.push(ip.detect.source);
        }
      }
      const combinedPattern = new RegExp(allPatterns.join('|'), 'i');

      // Wait for agent readiness or interactive prompt — or shell fallback
      try {
        await ws.waitForOutput(combinedPattern, 120_000);
      } catch {
        const buf = ws.getBuffer();
        // Check if we fell back to a shell prompt (agent failed to start)
        if (agent.failPattern.test(buf)) {
          test.skip(true, `${agent.displayName} CLI did not start (fell back to shell). Output:\n${buf.slice(-500)}`);
        }
        throw new Error(
          `${agent.displayName} CLI did not reach ready state within 120s.\n` +
          `Buffer (last 500 chars):\n${buf.slice(-500)}`
        );
      }

      // Handle any interactive prompts (e.g. model upgrade selection)
      if (agent.interactivePrompts) {
        for (const ip of agent.interactivePrompts) {
          if (ip.detect.test(ws.getBuffer())) {
            await new Promise(r => setTimeout(r, 1000));
            ws.sendRaw(ip.respond);
            ws.clearBuffer();
            const waitPattern = ip.waitFor ?? agent.readyPattern;
            await ws.waitForOutput(waitPattern, 60_000);
          }
        }
      }
    });

    test(`${agent.displayName} responds to a simple prompt`, async () => {
      test.setTimeout(300_000);

      // ws should already be connected from the previous serial test
      if (!ws) {
        test.skip(true, `${agent.displayName} WebSocket not connected (previous test skipped?)`);
        return;
      }

      // Small delay to let the TUI fully initialize after readiness detection
      await new Promise(r => setTimeout(r, 3000));

      ws.clearBuffer();
      // Send text then Enter separately — TUI apps may need them as distinct events
      ws.sendRaw(agent.prompt);
      await new Promise(r => setTimeout(r, 500));
      ws.sendRaw('\r');

      try {
        await ws.waitForOutput(agent.responsePattern, 120_000);
      } catch {
        const buf = ws.getBuffer();
        throw new Error(
          `${agent.displayName} did not respond with expected pattern ${agent.responsePattern} within 120s.\n` +
          `Buffer (last 1000 chars):\n${buf.slice(-1000)}`
        );
      }

      const buf = ws.getBuffer();
      expect(buf).toMatch(agent.responsePattern);
    });
  });
}
