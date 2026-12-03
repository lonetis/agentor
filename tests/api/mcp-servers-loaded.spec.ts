import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerBooted,
} from '../helpers/worker-lifecycle';

/**
 * Verify MCP servers are configured correctly for each agent CLI.
 * Every agent gets the default playwright + chrome-devtools servers once, plus
 * the worker MCP server `agentor` (streamable HTTP at
 * $ORCHESTRATOR_URL/api/worker-self/mcp) while the environment's platform
 * access is `owner` (worker/agentor/agents/<id>/setup.sh).
 * - Claude: reads from ~/.claude.json (user scope); `claude mcp list` uses
 *   TUI rendering that can't be captured, so we verify via jq instead.
 * - Codex: `codex mcp list` produces plain text output — verify directly.
 * - Antigravity: `agy mcp list` reads ~/.gemini/config/mcp_config.json and
 *   prints a plain-text table — verify directly.
 */

/** exec as `agent` (no tmux, so no command echo to filter out). */
async function execInWorker(request: APIRequestContext, containerId: string, command: string): Promise<string> {
  const { status, body } = await new ApiClient(request).execCommand(containerId, { command, timeoutSeconds: 60 });
  expect(status, JSON.stringify(body)).toBe(200);
  return `${body.stdout}${body.stderr}`;
}

test.describe('MCP servers loaded by agent CLIs', () => {
  // One worker for the whole file: run in order in one Playwright worker, but
  // keep going after a failure.
  test.describe.configure({ mode: 'default' });
  test.setTimeout(180_000);
  let containerId: string;
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request, { platformAccess: 'owner' })).id;
    const container = await createWorker(request, { environmentId: envId, displayName: `MCP-verify-${Date.now()}` });
    containerId = container.id;
    // The agents' setup scripts run during the boot.
    await waitForWorkerBooted(request, containerId);
  });

  test.afterAll(async ({ request }) => {
    if (containerId) await cleanupWorker(request, containerId);
    await cleanupEnvironment(request, envId);
  });

  test('claude has playwright, chrome-devtools and agentor MCP servers in config', async ({ request }) => {
    // claude mcp list uses TUI rendering — verify the config file directly
    const output = await execInWorker(request, containerId, 'jq -r ".mcpServers | keys[]" ~/.claude.json 2>&1');
    expect(output.trim().split('\n').sort()).toEqual(['agentor', 'chrome-devtools', 'playwright']);
  });

  test('claude has the worker MCP server agentor (http)', async ({ request }) => {
    // The URL carries the worker token as query parameter.
    const output = await execInWorker(request, containerId,
      'jq -c ".mcpServers.agentor" ~/.claude.json; echo "${ORCHESTRATOR_URL%/}/api/worker-self/mcp?token=$AGENTOR_WORKER_TOKEN"');
    const [entry, expectedUrl] = output.trim().split('\n');
    expect(expectedUrl).toMatch(/\?token=[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(entry)).toMatchObject({ type: 'http', url: expectedUrl });
  });

  test('claude MCP server entries have correct commands', async ({ request }) => {
    const pw = await execInWorker(request, containerId, 'jq -r ".mcpServers.playwright.args[1]" ~/.claude.json');
    expect(pw).toContain('@playwright/mcp@latest');
    const cd = await execInWorker(request, containerId, 'jq -r ".mcpServers[\\"chrome-devtools\\"].args[1]" ~/.claude.json');
    expect(cd).toContain('chrome-devtools-mcp@latest');
  });

  test('codex mcp list shows playwright, chrome-devtools and agentor', async ({ request }) => {
    const output = await execInWorker(request, containerId, 'codex mcp list 2>&1');
    expect(output).toContain('playwright');
    expect(output).toContain('chrome-devtools');
    expect(output).toContain('agentor');
  });

  test('codex MCP servers are enabled', async ({ request }) => {
    const output = await execInWorker(request, containerId, 'codex mcp list 2>&1');
    // codex mcp list shows Status column — both should be "enabled"
    const lines = output.split('\n').filter(l => l.includes('playwright') || l.includes('chrome-devtools'));
    for (const line of lines) {
      expect(line).toContain('enabled');
    }
  });

  test('agy mcp list shows playwright, chrome-devtools and agentor', async ({ request }) => {
    const output = await execInWorker(request, containerId, 'agy mcp list 2>&1');
    expect(output).toContain('@playwright/mcp@latest');
    expect(output).toContain('chrome-devtools-mcp@latest');
    expect(output).toMatch(/^agentor\s/m);
  });

  test('antigravity MCP servers are enabled', async ({ request }) => {
    const output = await execInWorker(request, containerId, 'agy mcp list 2>&1');
    // agy mcp list shows a STATUS column — both should be "enabled"
    const lines = output.split('\n').filter(l => /^(playwright|chrome-devtools)\s/.test(l));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain('enabled');
    }
  });
});
