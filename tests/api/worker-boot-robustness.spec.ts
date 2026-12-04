import { test, expect, type APIRequestContext } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import {
  bootPhase,
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execInWorker,
  execOk,
  readBootStatus,
  shq,
  waitForWorkerReady,
  type BootStatus,
} from '../helpers/worker-exec';

/**
 * The worker boot keeps going — and keeps its layout — when users customise the
 * worker in ways that used to break it:
 *   - malformed tunables (`AGENTOR_SETUP_TIMEOUT="3600"` keeps its quotes, `15m`)
 *     never stop the boot before the setup and launch phases; a phase file that
 *     cannot be sourced is reported `warn` instead of aborting the phase loop;
 *   - environment variables the boot depends on (PHASE_*, IFS, ENVIRONMENT, …)
 *     are skipped; a value too large for tmux still reaches tmux shells;
 *   - a user's ~/.tmux.conf with `base-index 1` keeps the main window at index 0
 *     (the orchestrator's main-window protection holds);
 *   - `gh auth setup-git`-style multi-valued git config keys do not fail the git
 *     phase; `agentor init restart` never kills a busy window 0;
 *   - run-script stops the script it supervises when it is itself signalled;
 *   - one agent-data entry that cannot be linked does not abort the boot;
 *   - Codex loses the `agentor` MCP server even when `codex mcp remove` fails;
 *   - the docker phase waits for a Docker API that answers, not for a socket
 *     that merely exists (dockerd restoring many containers takes minutes).
 * One worker; assertions read values the shell computed, never echoed literals.
 */

const BIG_LEN = 20_000;
const SETUP_SCRIPT = 'echo "RB_SETUP_$((20+22))" > /tmp/rb-setup';
const WORKER_INIT = 'echo "RB_INIT_$((6*7))"; sleep 86400';

const ENV_VARS = [
  'AGENTOR_SETUP_TIMEOUT="3600"', // dotenv-style quotes are kept verbatim
  'AGENTOR_CLONE_TIMEOUT=15m', // not a number at all
  'AGENTOR_SETTINGS_ATTEMPTS="6"',
  `RB_BIG_VALUE=${'a'.repeat(BIG_LEN)}`, // over tmux's ~16 KB command limit
  'GITHUB_TOKEN=agentor-test-not-a-real-token', // GitHub counts as authenticated
].join('\n');

test.describe.serial('Worker boot robustness', () => {
  test.describe.configure({ timeout: 180_000 });

  let workerId: string;
  let envId: string;
  let bootStatus: BootStatus;

  /** A tmux format evaluated for <target> inside the worker. */
  async function paneInfo(request: APIRequestContext, target: string, format: string): Promise<string> {
    return (await execOk(request, workerId, `tmux display -p -t ${target} ${shq(format)}`)).trim();
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    envId = (await createLightEnvironment(request, {
      name: `boot-robust-${Date.now()}`,
      platformAccess: 'self',
      setupScript: SETUP_SCRIPT,
      envVars: ENV_VARS,
    })).id;
    const worker = await createWorker(request, { environmentId: envId });
    workerId = worker.id;
    bootStatus = await waitForWorkerReady(request, workerId);
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await deleteEnvironmentQuietly(request, envId);
  });

  test('malformed tunables never stop the boot: the setup and launch phases run', async ({ request }) => {
    expect(bootStatus.state).toBe('ready');
    expect(bootPhase(bootStatus, 'setup')?.status).toBe('done');
    expect(bootPhase(bootStatus, 'launch')?.status).toBe('done');
    expect((await execOk(request, workerId, 'cat /tmp/rb-setup')).trim()).toBe('RB_SETUP_42');
    // The bad value is named in the boot log, its default used.
    expect(await execOk(request, workerId, 'cat /var/log/agentor/boot.log'))
      .toContain("ignoring AGENTOR_CLONE_TIMEOUT='15m'");

    // The limits the phase files derive (shell-computed): quotes stripped,
    // garbage → default, 0 → no limit (the phase runs run-script without one).
    const limit = (value: string, file: string) => execOk(request, workerId,
      `AGENTOR_SETUP_TIMEOUT=${shq(value)} AGENTOR_CLONE_TIMEOUT=${shq(value)} bash -c `
      + shq(`. /opt/agentor/lib/common.sh; . /opt/agentor/boot.d/${file} 2>/dev/null; echo "$PHASE_TIMEOUT"`));
    expect((await limit('"3600"', '80-setup.sh')).trim()).toBe(String(3600 * 2 + 60));
    expect((await limit('1h', '80-setup.sh')).trim()).toBe(String(1800 * 2 + 60));
    expect((await limit('0', '80-setup.sh')).trim()).toBe('0');
    expect((await limit("'600'", '60-repos.sh')).trim()).toBe('600');

    // `agentor setup run` hands run-script the cleaned-up limit too.
    const run = await execInWorker(request, workerId, 'agentor setup run environment', { timeoutSeconds: 120 });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toContain('environment setup script: ok');
  });

  test('a phase file that cannot be sourced is reported warn; the phases after it still run', async ({ request }) => {
    // A private copy of the boot runner with stub phases (the real boot is untouched).
    const out = await execOk(request, workerId, [
      'set -e',
      't=$(mktemp -d); mkdir -p "$t/a/boot.d" "$t/run" "$t/log"; cp -r /opt/agentor/lib "$t/a/"',
      `printf 'PHASE_ID=one\\nphase_run() { :; }\\n' > "$t/a/boot.d/10-one.sh"`,
      `printf 'PHASE_ID=broken\\nPHASE_TIMEOUT=$(( $RB_NOT_A_NUMBER * 2 ))\\nphase_run() { :; }\\n' > "$t/a/boot.d/20-broken.sh"`,
      `printf 'PHASE_ID=three\\nphase_run() { echo "THREE_$((1+2))" > "$AGENTOR_RUN/three"; }\\n' > "$t/a/boot.d/30-three.sh"`,
      `sed 's/^exec sleep infinity$/exit 0/' /opt/agentor/bin/boot > "$t/boot"`,
      'RB_NOT_A_NUMBER=\'"3"\' PHASE_CRITICAL=yes AGENTOR_HOME="$t/a" AGENTOR_RUN="$t/run" AGENTOR_LOG_DIR="$t/log" timeout 60 bash "$t/boot" > /dev/null 2>&1',
      `jq -c '{state, phases: [.phases[] | {id, status, critical}]}' "$t/run/boot-status.json"`,
      'cat "$t/run/three"',
      'rm -rf "$t"',
    ].join('\n'));
    const [statusLine, three] = out.trim().split('\n');
    expect(JSON.parse(statusLine)).toEqual({
      state: 'ready',
      phases: [
        { id: 'one', status: 'done', critical: false },
        // The file name stands in for the id it never got to set.
        { id: '20-broken', status: 'warn', critical: false },
        // PHASE_CRITICAL from the environment does not make phases critical.
        { id: 'three', status: 'done', critical: false },
      ],
    });
    expect(three).toBe('THREE_3');
  });

  test('environment variables the boot depends on are skipped with a warning', async ({ request }) => {
    // Phase env run on its own against a scratch env file (and no tmux server).
    const out = await execOk(request, workerId, [
      't=$(mktemp -d)',
      'export TMUX_TMPDIR="$t" AGENTOR_RUN="$t" PHASE_RESULT_FILE="$t/result"',
      '. /opt/agentor/lib/common.sh; . /opt/agentor/boot.d/10-env.sh',
      `export ENVIRONMENT=${shq(JSON.stringify({ envVars: 'PHASE_CRITICAL=yes\nIFS=,\nENVIRONMENT=prod\nAGENTOR_HOME=/tmp\nRB_OK=fine' }))}`,
      'phase_run > "$t/log" 2>&1',
      'echo "RESULT=$(cat "$t/result")"',
      'echo "EXPORTED=$(grep -cE "^export (PHASE_CRITICAL|IFS|AGENTOR_HOME)=" "$t/env.sh")"',
      'echo "OK=$(grep -c "^export RB_OK=" "$t/env.sh")"',
      'echo "WARNED=$(grep -c "is reserved" "$t/log")"',
      'rm -rf "$t"',
    ].join('\n'));
    expect(out.trim().split('\n')).toEqual([
      'RESULT=warn|Environment (1 custom variables, 4 reserved skipped)',
      'EXPORTED=0',
      'OK=1',
      'WARNED=4',
    ]);
  });

  test('tmux shells load env.sh: a value too large for tmux arrives, runner internals never leak', async ({ request }) => {
    const api = new ApiClient(request);
    // Not in the tmux server's environment …
    expect((await execInWorker(request, workerId, 'tmux show-environment -g RB_BIG_VALUE')).exitCode).not.toBe(0);
    for (const name of ['AGENTOR_ENV_LOADED', 'PHASE_ID', 'AGENTOR_BOOT_MS']) {
      expect((await execInWorker(request, workerId, `tmux show-environment -g ${name}`)).exitCode, name).not.toBe(0);
    }
    // … but a new window's shell loads it from env.sh.
    const created = await api.createPane(workerId, 'rbenv');
    expect(created.status).toBe(201);
    const index = created.body.index as number;
    try {
      expect((await api.sendTmuxKeys(workerId, index, { text: 'echo "RB_LEN=${#RB_BIG_VALUE}"', enter: true })).status).toBe(200);
      await expect.poll(async () => (await api.captureTmuxWindow(workerId, index)).body.content ?? '', { timeout: 20_000 })
        .toContain(`RB_LEN=${BIG_LEN}`);
    } finally {
      await api.deletePane(workerId, index);
    }
    // Daemons started by the boot (svc_start) do not carry the runner's internals either.
    const leaked = await execOk(request, workerId,
      `tr '\\0' '\\n' < /proc/$(pgrep -u agent -x Xvfb | head -n 1)/environ | grep -cE '^(PHASE_ID|PHASE_RESULT_FILE|AGENTOR_ENV_LOADED|AGENTOR_BOOT_MS)=' || true`);
    expect(leaked.trim()).toBe('0');
  });

  test('agentor init restart opens a new window instead of killing a busy window 0', async ({ request }) => {
    const api = new ApiClient(request);
    expect((await execOk(request, workerId, 'tmux show -wv -t main:0 @agentor-init')).trim()).toBe('shell');
    // Something the user started by hand runs in window 0.
    await api.sendTmuxKeys(workerId, 0, { text: 'sleep 3000', enter: true });
    await expect.poll(() => paneInfo(request, 'main:0', '#{pane_current_command}'), { timeout: 15_000 }).toBe('sleep');

    await execOk(request, workerId, `printf '%s' ${shq(WORKER_INIT)} | agentor init set -`);
    const restart = await execInWorker(request, workerId, 'agentor init restart');
    expect(restart.exitCode, restart.stderr).toBe(0);
    expect(restart.stderr).toContain("new window 'init'");
    // Window 0 untouched; the init script runs in its own window.
    expect(await paneInfo(request, 'main:0', '#{pane_current_command} #{@agentor-init}')).toBe('sleep shell');
    const init = ((await api.listPanes(workerId)).body as Array<{ index: number; name: string }>).find((w) => w.name === 'init');
    expect(init).toBeTruthy();
    await expect.poll(async () => (await api.captureTmuxWindow(workerId, init!.index)).body.content ?? '', { timeout: 20_000 })
      .toContain('RB_INIT_42');

    // From inside window 0 (TMUX_PANE) a restart that would take it over is
    // refused BEFORE anything changes: window 0 keeps its `shell` tag.
    await api.sendTmuxKeys(workerId, 0, { keys: ['C-c'] });
    await expect.poll(() => paneInfo(request, 'main:0', '#{pane_current_command}'), { timeout: 15_000 }).toBe('bash');
    expect((await api.deletePane(workerId, init!.index)).status).toBe(200);
    const pane0 = await paneInfo(request, 'main:0', '#{pane_id}');
    const refused = await execInWorker(request, workerId, `TMUX_PANE=${shq(pane0)} agentor init restart`);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('refusing to restart');
    expect((await execOk(request, workerId, 'tmux show -wv -t main:0 @agentor-init')).trim()).toBe('shell');

    await execOk(request, workerId, 'agentor init clear');
  });

  test('restart with a user ~/.tmux.conf (base-index 1) and multi-valued git keys: same layout, git phase done', async ({ request }) => {
    const api = new ApiClient(request);
    await execOk(request, workerId, [
      "printf 'set -g base-index 1\\nsetw -g pane-base-index 1\\nset -g renumber-windows on\\n' > ~/.tmux.conf",
      // What `gh auth setup-git` and a user's extra rewrite leave behind.
      "git config --global --add credential.https://github.com.helper '!/usr/bin/gh auth git-credential'",
      'git config --global --add url.https://github.com/.insteadOf git@github.com:',
      'git config --global --add url.https://github.com/.insteadOf ssh://git@github.com/',
    ].join(' && '));
    // A single-value set on these keys is what used to fail the git phase.
    expect((await execInWorker(request, workerId, "git config --global credential.https://github.com.helper '!x'")).exitCode).toBe(5);

    const prev = await readBootStatus(request, workerId);
    expect((await api.restartContainer(workerId)).status).toBe(200);
    const status = await waitForWorkerReady(request, workerId, { previousStartedAt: prev?.startedAt });

    // git: done, our helper and rewrite present, the user's values kept.
    expect(bootPhase(status, 'git')?.status).toBe('done');
    expect((await execOk(request, workerId, 'git config --global --get-all credential.https://github.com.helper')).trim().split('\n'))
      .toEqual(['!gh auth git-credential', '!/usr/bin/gh auth git-credential']);
    expect((await execOk(request, workerId, 'git config --global --get-all url.https://github.com/.insteadOf')).trim().split('\n'))
      .toEqual(['git@github.com:', 'ssh://git@github.com/']);

    // tmux: the main window is still window 0, the launch phase ran on it.
    expect(bootPhase(status, 'launch')?.status).toBe('done');
    expect((await execOk(request, workerId, 'tmux show -gv base-index; tmux show -gv renumber-windows')).trim()).toBe('0\noff');
    const windows = (await api.listPanes(workerId)).body as Array<{ index: number; name: string }>;
    expect(windows.find((w) => w.index === 0)?.name).toBe('main');
    expect((await execOk(request, workerId, 'tmux show -wv -t main:0 @agentor-init')).trim()).toBe('shell');
    // The orchestrator's main-window protection therefore still protects it.
    expect((await api.deletePane(workerId, 0)).status).toBe(403);
    expect((await api.renamePane(workerId, 0, 'renamed')).status).toBe(403);
    const extra = await api.createPane(workerId, 'rbextra');
    expect(extra.status).toBe(201);
    expect(extra.body.index).toBe(1);
    await api.deletePane(workerId, extra.body.index);
  });

  test('run-script stops the supervised script when it is itself interrupted', async ({ request }) => {
    const out = await execOk(request, workerId, [
      't=$(mktemp -d)',
      // The script and a background child record their pids, then wait.
      `printf '%s\\n' 'echo $$ > "$T/script.pid"; sleep 300 & echo $! > "$T/child.pid"; wait' > "$t/s.sh"`,
      `printf '%s\\n' 'trap "" TERM; echo $$ > "$T/script.pid"; while :; do sleep 1; done' > "$t/stubborn.sh"`,
      'check() { local sig=$1 script=$2 rc; rm -f "$t"/*.pid',
      '  T=$t /opt/agentor/bin/run-script --no-tty --timeout 0 --log "$t/log" --prefix "[rb] " < "$t/$script" > /dev/null &',
      '  local rs=$!; for _ in $(seq 50); do [ -s "$t/script.pid" ] && break; sleep 0.1; done; sleep 0.3',
      '  kill -s "$sig" "$rs"; wait "$rs"; rc=$?; sleep 0.3',
      '  local alive=0 p; for p in "$t"/*.pid; do kill -0 "$(cat "$p")" 2>/dev/null && alive=$((alive + 1)); done',
      '  echo "$sig rc=$rc alive=$alive"; }',
      'check INT s.sh; check TERM s.sh; check HUP stubborn.sh',
      'tail -n 1 "$t/log"',
      'rm -rf "$t"',
    ].join('\n'), { timeoutSeconds: 90 });
    const lines = out.trim().split('\n');
    expect(lines.slice(0, 3)).toEqual([
      'INT rc=130 alive=0',
      'TERM rc=143 alive=0',
      'HUP rc=129 alive=0', // a script that ignores SIGTERM is SIGKILLed after the grace period
    ]);
    expect(lines[3]).toMatch(/^=== exit 129 after \d+s \(run-script got SIGHUP — script stopped\)$/);
  });

  test('agent data: a nested persist path is linked, an entry that cannot be is a warning', async ({ request }) => {
    // Phase agent-data run on its own against a scratch home with a test manifest.
    const out = await execOk(request, workerId, [
      't=$(mktemp -d); mkdir -p "$t/home/.agent-data" "$t/m/x"',
      'export PHASE_RESULT_FILE="$t/result"',
      '. /opt/agentor/lib/common.sh; . /opt/agentor/boot.d/05-agent-data.sh',
      'AGENT_HOME="$t/home"; AGENT_DATA="$t/home/.agent-data"; AGENTOR_STATE_DIR="$AGENT_DATA/.agentor"',
      `echo '{"id":"x","persist":[".config/rb-tool",{"path":".rb-clash","type":"dir"}]}' > "$t/m/x/agent.json"`,
      'agent_manifests() { echo "$t/m/x/agent.json"; }',
      'echo "a file where a directory belongs" > "$AGENT_DATA/.rb-clash"',
      'phase_run > /dev/null 2>&1; echo "RC=$?"',
      'echo "RESULT=$(cat "$t/result")"',
      'echo "NESTED=$(readlink "$t/home/.config/rb-tool" | sed "s|^$t||")"',
      'rm -rf "$t"',
    ].join('\n'));
    expect(out.trim().split('\n')).toEqual([
      'RC=0',
      'RESULT=warn|Agent data (not persisted: .rb-clash)',
      'NESTED=/home/.agent-data/.config/rb-tool',
    ]);
  });

  test('codex: the agentor MCP server is removed from config.toml even when `codex mcp remove` fails', async ({ request }) => {
    const out = await execOk(request, workerId, [
      'set -e',
      "printf '\\n[mcp_servers.agentor]\\nurl = \"http://agentor-orchestrator:3000/api/worker-self/mcp\"\\n' >> ~/.codex/config.toml",
      // A codex CLI whose `mcp remove` fails.
      'mkdir -p /tmp/rb-fakebin && printf "#!/bin/sh\\nexit 1\\n" > /tmp/rb-fakebin/codex && chmod +x /tmp/rb-fakebin/codex',
      'PATH=/tmp/rb-fakebin:$PATH AGENTOR_MCP_NAME=agentor AGENTOR_MCP_URL= /opt/agentor/agents/codex/setup.sh',
      `python3 -c 'import tomllib; d = tomllib.load(open("/home/agent/.codex/config.toml", "rb")); s = d.get("mcp_servers", {}); print("AGENTOR=" + str("agentor" in s), "PLAYWRIGHT=" + str("playwright" in s))'`,
      'grep -c "mcp_servers.agentor" ~/.codex/config.toml.agentor-bak',
    ].join('\n'));
    expect(out).toContain('removed from /home/agent/.codex/config.toml directly');
    const lines = out.trim().split('\n');
    expect(lines.slice(-2)).toEqual(['AGENTOR=False PLAYWRIGHT=True', '1']);
  });

  test('the docker phase waits for a Docker API that answers, not just for its socket', async ({ request }) => {
    // dockerd creates its socket long before it serves requests. A socket that
    // accepts connections but never answers must not count as ready; one that
    // answers the ping with OK must. Fake sockets, so no Docker is needed.
    const silent = [
      'import socket, sys',
      's = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(8)',
      'held = []',
      'while True: held.append(s.accept()[0])',
    ].join('\n');
    const answering = [
      'import socket, sys',
      's = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(8)',
      'while True:',
      '    c = s.accept()[0]; c.recv(65536)',
      '    c.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nOK"); c.close()',
    ].join('\n');
    const out = await execOk(request, workerId, [
      'source /opt/agentor/lib/common.sh',
      'd=$(mktemp -d)',
      `python3 -I -c ${shq(silent)} "$d/silent.sock" > /dev/null 2>&1 & sp=$!`,
      `python3 -I -c ${shq(answering)} "$d/ok.sock" > /dev/null 2>&1 & op=$!`,
      'for i in $(seq 50); do [ -S "$d/silent.sock" ] && [ -S "$d/ok.sock" ] && break; sleep 0.1; done',
      's=$SECONDS; if wait_for_docker_api "$d/silent.sock" 2; then echo SILENT=ready; else echo "SILENT=gave up after $((SECONDS - s))s"; fi',
      'if wait_for_docker_api "$d/ok.sock" 5; then echo OK=ready; else echo OK=gave-up; fi',
      'kill $sp $op; rm -rf "$d"',
      // The phase's own limit follows the tunable: the wait plus 60 s for the logins.
      'for v in 10 0 "\\"300\\"" 3m; do (AGENTOR_DOCKER_TIMEOUT=$v; source /opt/agentor/boot.d/30-docker.sh 2> /dev/null; echo "PHASE_TIMEOUT[$v]=$PHASE_TIMEOUT"); done',
    ].join('\n'));
    const lines = out.trim().split('\n');
    expect(lines[0]).toMatch(/^SILENT=gave up after [2-7]s$/);
    expect(lines.slice(1)).toEqual([
      'OK=ready',
      'PHASE_TIMEOUT[10]=70',
      'PHASE_TIMEOUT[0]=0',
      'PHASE_TIMEOUT["300"]=360',
      'PHASE_TIMEOUT[3m]=240',
    ]);
  });
});
