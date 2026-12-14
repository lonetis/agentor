import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker,
  cleanupWorker,
  createTestEnvironment,
  cleanupEnvironment,
  waitForWorkerRunning,
  waitForWorkerBooted,
} from '../helpers/worker-lifecycle';

/** Runs a command in the worker (exec as `agent`, no tmux echo) and returns
 * its stdout. Every shell gets the worker environment (e.g. CLAUDE_CONFIG_DIR)
 * through BASH_ENV. */
async function sh(request: APIRequestContext, id: string, command: string): Promise<string> {
  const { status, body } = await new ApiClient(request).execCommand(id, { command, timeoutSeconds: 60 });
  expect(status, JSON.stringify(body)).toBe(200);
  return String(body.stdout);
}

/** Where each agent loads user skills from (worker/agentor/agents/<id>/agent.json `skillsDir`). */
const SKILL_DIRS = {
  claude: '~/.claude/skills',
  codex: '~/.agents/skills',
  antigravity: '~/.gemini/config/skills',
};

/** The `agentor` MCP server URL each agent CLI reports, one line per agent. */
const MCP_URLS_CMD = [
  `jq -r '.mcpServers.agentor.url // "none"' ~/.claude/.claude.json`,
  `python3 -c 'import tomllib; d = tomllib.load(open("/home/agent/.codex/config.toml", "rb")); print(d.get("mcp_servers", {}).get("agentor", {}).get("url", "none"))'`,
  `jq -r '.mcpServers.agentor | if . == null then "none" else (.serverUrl // .url) end' ~/.gemini/config/mcp_config.json`,
].join('; ');

// -- Layout, generated config and the platform skill (single worker, serial) --

test.describe.serial('Agent data persistence — layout & generated config', () => {
  test.setTimeout(240_000);

  let worker: { id: string; [k: string]: unknown };
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request, { platformAccess: 'owner' })).id;
    worker = await createWorker(request, { environmentId: envId, displayName: `AgentData-${Date.now()}` });
    // Agent setup runs during the boot, after the container is up.
    await waitForWorkerBooted(request, worker.id);
  });

  test.afterAll(async ({ request }) => {
    if (worker) await cleanupWorker(request, worker.id);
    await cleanupEnvironment(request, envId);
  });

  test('agent config dirs are symlinked to the .agent-data volume', async ({ request }) => {
    const out = await sh(request, worker.id, 'readlink ~/.claude ~/.gemini ~/.codex ~/.agents');
    expect(out.trim().split('\n')).toEqual([
      '/home/agent/.agent-data/.claude',
      '/home/agent/.agent-data/.gemini',
      '/home/agent/.agent-data/.codex',
      '/home/agent/.agent-data/.agents',
    ]);
  });

  test('.claude.json lives inside the persisted ~/.claude dir (CLAUDE_CONFIG_DIR)', async ({ request }) => {
    // ~/.claude.json → .agent-data/.claude.json → .claude/.claude.json, so tools
    // that save it atomically never replace a symlink and lose the file.
    const out = await sh(request, worker.id, 'echo "$CLAUDE_CONFIG_DIR"; readlink ~/.claude.json; readlink -f ~/.claude.json; test -f ~/.claude/.claude.json && echo regular');
    expect(out.trim().split('\n')).toEqual([
      '/home/agent/.claude',
      '/home/agent/.agent-data/.claude.json',
      '/home/agent/.agent-data/.claude/.claude.json',
      'regular',
    ]);
  });

  test('credential files are shared per user: Claude and Antigravity bind-mounted, Codex linked', async ({ request }) => {
    // Claude's and Antigravity's files are bind-mounted from
    // <DATA_DIR>/users/<userId>/credentials/ at the CLI's path; Codex replaces
    // and deletes its file, so its directory is mounted instead and the boot
    // keeps ~/.codex/auth.json a symlink into it.
    const out = await sh(
      request,
      worker.id,
      'stat -c "%F" ~/.claude/.credentials.json ~/.gemini/antigravity-cli/antigravity-oauth-token; readlink ~/.codex/auth.json; findmnt -no TARGET /home/agent/.agent-credentials/codex',
    );
    expect(out.trim().split('\n')).toEqual([
      'regular file',
      'regular file',
      '/home/agent/.agent-credentials/codex/auth.json',
      '/home/agent/.agent-credentials/codex',
    ]);
  });

  test('claude settings.json and .claude.json carry the merged defaults', async ({ request }) => {
    const settings = JSON.parse(await sh(request, worker.id, 'cat ~/.claude/settings.json'));
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect(settings.permissions?.defaultMode).toBe('bypassPermissions');

    const claudeJson = JSON.parse(await sh(request, worker.id, 'cat ~/.claude.json'));
    expect(claudeJson.hasCompletedOnboarding).toBe(true);
    expect(claudeJson.projects?.['/workspace']?.hasTrustDialogAccepted).toBe(true);
    expect(claudeJson.mcpServers?.playwright?.args).toContain('@playwright/mcp@latest');
    expect(claudeJson.mcpServers?.['chrome-devtools']?.args).toContain('chrome-devtools-mcp@latest');
  });

  test('codex config.toml trusts /workspace and has the default MCP servers', async ({ request }) => {
    const out = await sh(
      request,
      worker.id,
      `python3 -c 'import json, tomllib; print(json.dumps(tomllib.load(open("/home/agent/.codex/config.toml", "rb"))))'`,
    );
    const config = JSON.parse(out);
    expect(config.projects?.['/workspace']?.trust_level).toBe('trusted');
    expect(JSON.stringify(config.mcp_servers?.playwright)).toContain('@playwright/mcp@latest');
    expect(JSON.stringify(config.mcp_servers?.['chrome-devtools'])).toContain('chrome-devtools-mcp@latest');
  });

  test('antigravity trusts /workspace and has the default MCP servers', async ({ request }) => {
    const trusted = JSON.parse(await sh(request, worker.id, 'jq -c .trustedWorkspaces ~/.gemini/antigravity-cli/settings.json'));
    expect(trusted).toContain('/workspace');
    const mcp = await sh(request, worker.id, 'cat ~/.gemini/config/mcp_config.json');
    expect(mcp).toContain('@playwright/mcp@latest');
    expect(mcp).toContain('chrome-devtools-mcp@latest');
  });

  test('with platform access "owner" every agent has the worker MCP server `agentor`', async ({ request }) => {
    const out = await sh(request, worker.id, MCP_URLS_CMD);
    // Registered with the worker token as query parameter (not every agent
    // CLI can send headers).
    const expected = (await sh(request, worker.id, 'echo "${ORCHESTRATOR_URL%/}/api/worker-self/mcp?token=$AGENTOR_WORKER_TOKEN"')).trim();
    expect(expected).toMatch(/\/api\/worker-self\/mcp\?token=[A-Za-z0-9_-]{43}$/);
    expect(out.trim().split('\n')).toEqual([expected, expected, expected]);
  });

  test('every agent gets the platform guide as the skill `agentor`', async ({ request }) => {
    for (const [agent, dir] of Object.entries(SKILL_DIRS)) {
      const skill = `${dir}/agentor/SKILL.md`;
      const out = await sh(
        request,
        worker.id,
        `echo "BYTES=$(wc -c < ${skill})"; sed -n 2p ${skill}; echo "ID=$(grep -c "$WORKER_ID" ${skill})"`,
      );
      const [bytes, nameLine, idLine] = out.trim().split('\n');
      expect(Number(bytes.replace('BYTES=', '')), agent).toBeGreaterThan(1000);
      expect(nameLine, agent).toBe('name: agentor');
      // The guide is rendered for this worker (its id is filled in).
      expect(Number(idLine.replace('ID=', '')), agent).toBeGreaterThan(0);
    }
  });

  test('no legacy capability skills or generated instruction files on a fresh volume', async ({ request }) => {
    const out = await sh(
      request,
      worker.id,
      'echo "SKILLS=$(ls -d ~/.claude/skills/agentor-* ~/.agents/skills/agentor-* ~/.gemini/config/skills/agentor-* 2>/dev/null | wc -l)";' +
      ' echo "FILES=$(ls ~/.claude/CLAUDE.md ~/.codex/AGENTS.md ~/.gemini/GEMINI.md 2>/dev/null | wc -l)";' +
      ' echo "MARKER=$(ls ~/.agent-data/.agentor/legacy-platform-content-v1 2>/dev/null | wc -l)"',
    );
    expect(out).toBe('SKILLS=0\nFILES=0\nMARKER=1\n');
  });

  test('restart: legacy content is cleaned up once and the MCP entry follows platform access', async ({ request }) => {
    const api = new ApiClient(request);
    // Plant what older images generated (old-format skill dirs + instruction
    // files with the "platform-guide" / "====" header) next to user content,
    // and forget that the one-time cleanup already ran.
    const legacy = 'platform-guide\\n==============\\n\\nold generated instructions\\n';
    await sh(request, worker.id, [
      'mkdir -p ~/.claude/skills/agentor-tmux ~/.agents/skills/agentor-usage ~/.gemini/config/skills/agentor-port-mapping ~/.claude/skills/my-skill',
      'echo legacy > ~/.claude/skills/agentor-tmux/SKILL.md',
      'echo legacy > ~/.agents/skills/agentor-usage/SKILL.md',
      'echo legacy > ~/.gemini/config/skills/agentor-port-mapping/SKILL.md',
      'echo "my own skill" > ~/.claude/skills/my-skill/SKILL.md',
      // Old images also wrote the user's OWN capabilities as agentor-<name>
      // (maybe edited in the worker since): those must survive the cleanup.
      'mkdir -p ~/.claude/skills/agentor-deploy-runbook ~/.agents/skills/agentor-deploy-runbook',
      'echo "runbook v$((1+1))" > ~/.claude/skills/agentor-deploy-runbook/SKILL.md',
      'echo "runbook v$((1+1))" > ~/.agents/skills/agentor-deploy-runbook/SKILL.md',
      `printf '${legacy}' > ~/.claude/CLAUDE.md`,
      `printf '${legacy}' > ~/.gemini/GEMINI.md`,
      'printf "# my own codex rules\\n" > ~/.codex/AGENTS.md',
      'rm -f ~/.agent-data/.agentor/legacy-platform-content-v1',
    ].join(' && '));

    // Platform access is fetched live at boot: dropping it to "self" removes
    // the worker MCP server from every agent on the next start.
    expect((await api.updateEnvironment(envId!, { platformAccess: 'self' })).status).toBe(200);
    expect((await api.restartContainer(worker.id)).status).toBe(200);
    await waitForWorkerRunning(request, worker.id);
    await waitForWorkerBooted(request, worker.id);

    const out = await sh(
      request,
      worker.id,
      'echo "LEGACY_SKILLS=$(ls -d ~/.claude/skills/agentor-tmux ~/.agents/skills/agentor-usage ~/.gemini/config/skills/agentor-port-mapping 2>/dev/null | wc -l)";' +
      ' echo "USER_SKILL=$(cat ~/.claude/skills/my-skill/SKILL.md)";' +
      ' echo "CUSTOM_CAPABILITY_SKILLS=$(cat ~/.claude/skills/agentor-deploy-runbook/SKILL.md ~/.agents/skills/agentor-deploy-runbook/SKILL.md | tr "\\n" " ")";' +
      ' echo "CLAUDE_MD=$(ls ~/.claude/CLAUDE.md 2>/dev/null | wc -l) $(head -1 ~/.claude/CLAUDE.md.agentor-legacy)";' +
      ' echo "GEMINI_MD=$(ls ~/.gemini/GEMINI.md 2>/dev/null | wc -l) $(head -1 ~/.gemini/GEMINI.md.agentor-legacy)";' +
      ' echo "AGENTS_MD=$(cat ~/.codex/AGENTS.md)";' +
      ' echo "MARKER=$(ls ~/.agent-data/.agentor/legacy-platform-content-v1 2>/dev/null | wc -l)";' +
      ' echo "SKILL=$(sed -n 2p ~/.claude/skills/agentor/SKILL.md)"',
    );
    expect(out.trim().split('\n')).toEqual([
      'LEGACY_SKILLS=0',                      // the built-in capability skill dirs removed
      'USER_SKILL=my own skill',              // user skill untouched
      'CUSTOM_CAPABILITY_SKILLS=runbook v2 runbook v2 ', // skills from the user's own capabilities kept
      'CLAUDE_MD=0 platform-guide',           // generated file renamed, not deleted
      'GEMINI_MD=0 platform-guide',
      'AGENTS_MD=# my own codex rules',       // user's own instructions untouched
      'MARKER=1',                             // one-time cleanup recorded again
      'SKILL=name: agentor',                  // the new skill is still installed
    ]);

    expect((await sh(request, worker.id, MCP_URLS_CMD)).trim().split('\n')).toEqual(['none', 'none', 'none']);
    // The default MCP servers stay.
    expect(await sh(request, worker.id, `jq -r '.mcpServers | has("playwright")' ~/.claude.json`)).toBe('true\n');
  });
});

// -- Persistence + no-overwrite across restart, rebuild and archive (one worker) --

test.describe.serial('Agent data persistence — lifecycle', () => {
  test.setTimeout(300_000);

  let worker: { id: string; [k: string]: unknown };
  let envId: string | undefined;
  const MARKER = `persist-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request)).id;
    worker = await createWorker(request, { environmentId: envId, displayName: `Persist-${Date.now()}` });
    await waitForWorkerBooted(request, worker.id);
  });

  test.afterAll(async ({ request }) => {
    if (worker) await cleanupWorker(request, worker.id);
    await cleanupEnvironment(request, envId);
  });

  test('write markers and user-owned agent config', async ({ request }) => {
    await sh(request, worker.id, [
      `echo "${MARKER}-claude" > ~/.claude/test-marker.txt`,
      `echo "${MARKER}-gemini" > ~/.gemini/test-marker.txt`,
      `echo "${MARKER}-codex" > ~/.codex/test-marker.txt`,
      // The user's own values (written through the symlinks).
      `echo '{"custom":"user-owned","skipDangerousModePermissionPrompt":false}' > ~/.claude/settings.json`,
      `echo '{"mcpServers":{"my-server":{"command":"test"}}}' > ~/.claude.json`,
      // A host key accepted on first use (ssh appends through the symlink).
      `echo "${MARKER}.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK$((40+2))" >> ~/.ssh/known_hosts`,
    ].join(' && '));
    expect(await sh(request, worker.id, 'cat ~/.claude/test-marker.txt')).toBe(`${MARKER}-claude\n`);
  });

  test('restart keeps data; defaults are merged UNDER the user\'s values', async ({ request }) => {
    const api = new ApiClient(request);
    await api.stopContainer(worker.id);
    await api.restartContainer(worker.id);
    await waitForWorkerRunning(request, worker.id);
    await waitForWorkerBooted(request, worker.id);

    expect(await sh(request, worker.id, 'cat ~/.claude/test-marker.txt')).toBe(`${MARKER}-claude\n`);

    const settings = JSON.parse(await sh(request, worker.id, 'cat ~/.claude/settings.json'));
    expect(settings.custom).toBe('user-owned');                       // user key kept
    expect(settings.skipDangerousModePermissionPrompt).toBe(false);   // user value wins
    expect(settings.permissions?.defaultMode).toBe('bypassPermissions'); // missing default filled in

    const claudeJson = JSON.parse(await sh(request, worker.id, 'cat ~/.claude.json'));
    expect(claudeJson.mcpServers?.['my-server']).toEqual({ command: 'test' });
    expect(claudeJson.hasCompletedOnboarding).toBe(true);
    // The default MCP servers are seeded only once — a user who removed them
    // does not get them back.
    expect(claudeJson.mcpServers?.playwright).toBeUndefined();
  });

  test('rebuild keeps agent data and the user\'s values', async ({ request }) => {
    const api = new ApiClient(request);
    await sh(request, worker.id, `jq '.rebuilt = "still-here"' ~/.claude/settings.json > /tmp/s.json && cat /tmp/s.json > ~/.claude/settings.json`);
    const { status, body } = await api.rebuildContainer(worker.id);
    expect(status).toBe(200);
    expect(body.id).toBe(worker.id);
    await waitForWorkerRunning(request, worker.id, 120_000);
    await waitForWorkerBooted(request, worker.id);

    expect(await sh(request, worker.id, 'cat ~/.gemini/test-marker.txt')).toBe(`${MARKER}-gemini\n`);
    const settings = JSON.parse(await sh(request, worker.id, 'cat ~/.claude/settings.json'));
    expect(settings.rebuilt).toBe('still-here');
    expect(settings.skipDangerousModePermissionPrompt).toBe(false);
    expect(await sh(request, worker.id, `jq -r '.mcpServers["my-server"].command' ~/.claude.json`)).toBe('test\n');
    // ~/.ssh/known_hosts lives in the agent-data volume: the key stays pinned.
    expect((await sh(request, worker.id, 'readlink ~/.ssh/known_hosts')).trim()).toBe('/home/agent/.agent-data/.ssh/known_hosts');
    expect(await sh(request, worker.id, `grep -c '^${MARKER}.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK42$' ~/.ssh/known_hosts`)).toBe('1\n');
  });

  test('archive / unarchive keeps agent data', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await api.archiveContainer(worker.id)).status).toBe(200);
    const { status, body } = await api.unarchiveWorker(worker.id);
    expect(status).toBe(200);
    expect(body.id).toBe(worker.id);
    await waitForWorkerRunning(request, worker.id, 120_000);
    // ~/.codex etc. become symlinks into the agent-data volume during the boot
    // (agent-data phase), a moment after the container is `running`.
    await waitForWorkerBooted(request, worker.id);

    expect(await sh(request, worker.id, 'cat ~/.codex/test-marker.txt')).toBe(`${MARKER}-codex\n`);
  });
});
