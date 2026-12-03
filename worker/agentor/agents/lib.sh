#!/bin/bash
# Helpers for agent setup scripts. Adding an agent = adding a directory
# /opt/agentor/agents/<id>/ (worker/agentor/agents/<id>/ in the repo) with:
#
#   agent.json  manifest
#     id                      directory name
#     displayName             human-readable name
#     command                 CLI on PATH; the agent is skipped when it is missing
#     versionCommand          prints the version (build smoke tests)
#     persist                 paths under $HOME kept in the agent-data volume
#                             (see boot.d/05-agent-data.sh for the entry format)
#     skillsDir               where the CLI loads user skills from; the Agentor
#                             platform guide is installed as <skillsDir>/agentor/SKILL.md
#     legacyInstructionFiles  instruction files older images generated (migration only)
#     env                     variables exported to every shell (optional)
#     setupTimeout            seconds before setup.sh is killed (default 60)
#   install.sh  installs the CLI at image build time, as user `agent`; must fail
#               when the CLI did not end up on PATH. The Dockerfile runs each
#               built-in agent's installer in its own layer; any other agent
#               directory is installed by `install-agents --missing` after the
#               late COPY (add a dedicated RUN for better layer caching).
#   setup.sh    runs on every boot (boot phase "agents"), only when the CLI is
#               installed, killed after setupTimeout. Agent-specific config only:
#               idempotent, MERGES defaults under the user's values (never
#               clobbers), never fails the boot. Environment:
#                 AGENT_ID, AGENT_DIR       this agent
#                 AGENTOR_MCP_NAME          "agentor"
#                 AGENTOR_MCP_URL           worker MCP endpoint (streamable HTTP) when
#                                           the environment's platformAccess is "owner",
#                                           empty otherwise → remove the server entry.
#                                           It carries the worker token (?token=…): log
#                                           it only through alog / awarn, which redact it
#                 AGENTOR_PLATFORM_ACCESS   none | self | owner
#               plus the full worker environment.
#
# The orchestrator side of a new agent: firewall domains (agent-config.ts) and
# the credential file mapping (user-credentials.ts).

. /opt/agentor/lib/common.sh

AGENT_ID=${AGENT_ID:-$(basename "$(dirname "$(readlink -f "$0")")")}

# Both redact the worker token (e.g. in a logged AGENTOR_MCP_URL).
alog() { printf '%s\n' "$*" | redact_worker_token; }
awarn() { printf 'warning: %s\n' "$*" | redact_worker_token; }

# Keep CLIs from updating themselves or phoning home while the boot configures them.
export DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# Write stdin to <file> atomically. Symlinks are resolved first, so the volume
# copy behind ~/.claude.json is updated instead of the link being replaced.
write_file_atomic() {
    local target tmp
    target=$(readlink -f "$1") || target=$1
    mkdir -p "$(dirname "$target")" || return 1
    tmp=$(mktemp "$target.XXXXXX") || return 1
    if cat > "$tmp"; then
        [ -e "$target" ] && chmod --reference="$target" "$tmp" 2>/dev/null
        mv -f "$tmp" "$target"
    else
        rm -f "$tmp"
        return 1
    fi
}

# True when <file> holds a JSON object (a missing or empty file is "{}").
json_file_ok() {
    [ ! -s "$1" ] && return 0
    jq -e 'type == "object"' "$1" > /dev/null 2>&1
}

# Merge <defaults-json> UNDER the file's values (`$defaults * .`: objects merge
# recursively, the user's value wins wherever both have a key). A missing or
# empty file is created from the defaults; a file that is not a JSON object is
# left untouched (warned), never clobbered.
json_merge_defaults() {
    local file=$1 defaults=$2 cur
    if ! json_file_ok "$file"; then
        awarn "$file is not a JSON object — left untouched"
        return 1
    fi
    cur='{}'
    [ -s "$file" ] && cur=$(cat "$file")
    local merged
    merged=$(jq --argjson d "$defaults" '$d * .' <<< "$cur") || return 1
    [ "$merged" = "$(jq . <<< "$cur")" ] && return 0
    write_file_atomic "$file" <<< "$merged"
}

# Apply a jq filter to a JSON object file (created as {} when missing).
# Usage: json_edit <file> <filter> [jq args…]
json_edit() {
    local file=$1 filter=$2
    shift 2
    if ! json_file_ok "$file"; then
        awarn "$file is not a JSON object — left untouched"
        return 1
    fi
    local cur='{}' out
    [ -s "$file" ] && cur=$(cat "$file")
    out=$(jq "$@" "$filter" <<< "$cur") || return 1
    [ "$out" = "$(jq . <<< "$cur")" ] && return 0
    write_file_atomic "$file" <<< "$out"
}

# Query a TOML file with Python's tomllib. Prints the JSON value at the dotted
# <path> (segments separated by "|", so keys may contain dots), "null" when
# absent; exit 2 when the file is not valid TOML.
# Usage: toml_get <file> 'mcp_servers|agentor|url'
toml_get() {
    python3 - "$1" "$2" <<'PY'
import json, sys, tomllib
path, keys = sys.argv[1], [k for k in sys.argv[2].split("|") if k]
try:
    with open(path, "rb") as f:
        data = tomllib.load(f)
except FileNotFoundError:
    data = {}
except Exception:
    sys.exit(2)
for k in keys:
    data = data.get(k) if isinstance(data, dict) else None
print(json.dumps(data))
PY
}

# Remove the table at the dotted <path> ("|"-separated, like toml_get) and its
# sub-tables from a TOML file without a TOML writer: the lines of every
# `[path]` / `[path.…]` table are dropped, then the result must parse with
# tomllib and equal the original minus that key — otherwise nothing is written
# (exit 3: e.g. the key is defined inline or in dotted-key form). The previous
# content is kept as <file>.agentor-bak; symlinks are resolved first. Exit 0 also
# when the key is absent. Usage: toml_remove_table <file> 'mcp_servers|agentor'
toml_remove_table() {
    python3 - "$1" "$2" <<'PY'
import copy, os, re, sys, tomllib
path, keys = sys.argv[1], [k for k in sys.argv[2].split("|") if k]
target = os.path.realpath(path)
try:
    with open(target, "rb") as f:
        text = f.read().decode("utf-8")
    before = tomllib.loads(text)
except FileNotFoundError:
    sys.exit(0)
except Exception:
    sys.exit(3)

expected = copy.deepcopy(before)
node = expected
for k in keys[:-1]:
    node = node.get(k) if isinstance(node, dict) else None
if not isinstance(node, dict) or keys[-1] not in node:
    sys.exit(0)
del node[keys[-1]]

HEADER = re.compile(r"^\s*(\[\[?)(.*?)(\]\]?)\s*(#.*)?$")

def header_path(line):
    m = HEADER.match(line)
    if not m:
        return None
    try:
        d = tomllib.loads("[" + m.group(2) + "]\n")
    except Exception:
        return None
    out = []
    while isinstance(d, dict) and len(d) == 1:
        k = next(iter(d))
        out.append(k)
        d = d[k]
    return out

kept, skipping = [], False
for line in text.splitlines(keepends=True):
    hp = header_path(line)
    if hp is not None:
        skipping = hp[:len(keys)] == keys
    if not skipping:
        kept.append(line)
new = "".join(kept)
try:
    if tomllib.loads(new) != expected:
        sys.exit(3)
except Exception:
    sys.exit(3)

with open(target + ".agentor-bak", "w", encoding="utf-8") as f:
    f.write(text)
tmp = target + ".agentor-tmp"
with open(tmp, "w", encoding="utf-8") as f:
    f.write(new)
os.chmod(tmp, os.stat(target).st_mode & 0o7777)
os.replace(tmp, target)
PY
}

# One-time defaults: the user may delete what was seeded (e.g. an MCP server)
# and it must not come back on the next boot. Markers live in the agent-data
# volume, so they survive rebuilds.
seeded() { [ -f "$AGENTOR_STATE_DIR/seeded/$AGENT_ID.$1" ]; }
mark_seeded() { mkdir -p "$AGENTOR_STATE_DIR/seeded" && date -u +%FT%TZ > "$AGENTOR_STATE_DIR/seeded/$AGENT_ID.$1"; }

# The MCP servers every agent gets once by default (stdio via npx).
DEFAULT_MCP_SERVERS_JSON='{
  "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest"] },
  "chrome-devtools": { "command": "npx", "args": ["-y", "chrome-devtools-mcp@latest"] }
}'

# Run an agent CLI with a time limit, output only on failure.
# Usage: cli_quiet <seconds> <cmd> [args…]
cli_quiet() {
    local t=$1 out
    shift
    out=$(timeout -k 5 "$t" "$@" < /dev/null 2>&1) && return 0
    local rc=$?
    awarn "$* failed (exit $rc): $(tr '\n' ' ' <<< "$out" | cut -c1-300)"
    return $rc
}
