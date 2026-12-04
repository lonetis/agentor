#!/bin/bash
# Shared helpers for every Agentor script in the worker image (boot runner,
# boot phases, the `agentor` CLI, agent setup scripts). Sourcing this file only
# defines constants and functions — it never runs anything by itself, so it is
# safe to source from `set -u` scripts too.

AGENTOR_HOME=${AGENTOR_HOME:-/opt/agentor}
# tmpfs mounted by the orchestrator (HostConfig.Tmpfs) — cleared on every
# container start, never part of `docker export`. Secrets (SSH keys) live here.
AGENTOR_RUN=${AGENTOR_RUN:-/run/agentor}
AGENTOR_LOG_DIR=${AGENTOR_LOG_DIR:-/var/log/agentor}
AGENTOR_ENV_FILE=$AGENTOR_RUN/env.sh
AGENTOR_SETTINGS_FILE=$AGENTOR_RUN/settings.json
AGENTOR_EVENTS_FILE=$AGENTOR_RUN/boot.events
AGENTOR_STATUS_FILE=$AGENTOR_RUN/boot-status.json
AGENTOR_GUIDE_FILE=$AGENTOR_RUN/platform-guide.md
AGENT_USER=agent
AGENT_HOME=/home/agent
AGENT_DATA=$AGENT_HOME/.agent-data
# Agentor-owned state that must survive rebuilds (one-time migration markers,
# seeded-defaults markers, persisted sshd host keys) — inside the agent-data volume.
AGENTOR_STATE_DIR=$AGENT_DATA/.agentor
ORCHESTRATOR_URL=${ORCHESTRATOR_URL:-http://agentor-orchestrator:3000}
AGENTOR_API=${ORCHESTRATOR_URL%/}/api/worker-self

# Milliseconds since boot. /proc/uptime has two decimals (centiseconds), so the
# fraction is padded to three digits; `10#` keeps leading zeros from being read
# as octal.
now_ms() {
    local up s f
    read -r up _ < /proc/uptime
    s=${up%.*}
    f=${up#*.}00
    echo $(( s * 1000 + 10#${f:0:3} ))
}

# Log line on stdout (the boot runner mirrors it to the container log and
# /var/log/agentor/boot.log). Tagged with the running phase and the time since
# the boot started.
log() {
    local tag=agentor
    [ -n "${PHASE_ID:-}" ] && tag="boot:$PHASE_ID"
    if [ -n "${AGENTOR_BOOT_MS:-}" ]; then
        printf '[%s +%dms] %s\n' "$tag" "$(( $(now_ms) - AGENTOR_BOOT_MS ))" "$*"
    else
        printf '[%s] %s\n' "$tag" "$*"
    fi
}
# "warning:" / "error:" let the orchestrator's log collector detect the level.
warn() { log "warning: $*"; }
err() { log "error: $*"; }

# POSIX single-quote a value so the line can be sourced by bash AND dash
# (/etc/profile.d is read by `sh -l` too, which does not understand $'…').
shell_quote() {
    local s=${1//\'/\'\\\'\'}
    printf "'%s'" "$s"
}

valid_env_name() { [[ $1 =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; }

# Names an environment's own envVars must not set (boot phase env skips them
# with a warning). The boot runner sources env.sh into its own shell after every
# phase and phase_meta reads PHASE_* defaults from the environment, so these
# would change how the boot itself behaves (PHASE_CRITICAL=yes makes every phase
# critical, IFS=, breaks word splitting, TMUX retargets tmux, …), point the
# scripts at other paths or another orchestrator than common.sh computed, or
# replace what the orchestrator injects (ENVIRONMENT / WORKER JSON, the worker
# token, the platform access). The orchestrator validates names when they are
# saved; this guard keeps an older or bypassed validation from breaking the boot.
ENV_RESERVED_RE='^(PHASE_[A-Za-z0-9_]*|AGENTOR_(ENV_LOADED|BOOT_MS|HOME|RUN|LOG_DIR|ENV_FILE|SETTINGS_FILE|EVENTS_FILE|STATUS_FILE|GUIDE_FILE|STATE_DIR|API|WORKER_TOKEN|PLATFORM_ACCESS|INIT_KIND|MCP_NAME|MCP_URL)|AGENT_(USER|HOME|DATA|ID|DIR)|ENVIRONMENT|WORKER|WORKER_ID|WORKER_CONTAINER_NAME|ORCHESTRATOR_URL|EXPOSE_(PORT_MAPPINGS|DOMAIN_MAPPINGS|USAGE)|BASH_ENV|ENV|IFS|TMUX|TMUX_PANE|TMUX_TMPDIR)$'
env_name_reserved() { [[ $1 =~ $ENV_RESERVED_RE ]]; }

# Whole-number tunable from the environment (AGENTOR_SETUP_TIMEOUT, …).
# Environment env vars are taken literally, so `X="3600"` keeps its quotes:
# surrounding blanks and one pair of matching quotes are dropped. Anything else
# that is not 0–999999999 falls back to <default> with a warning on stderr —
# a malformed tunable must never abort a phase file while it is being sourced.
# Usage: n=$(tunable_int AGENTOR_SETUP_TIMEOUT 1800)
tunable_int() {
    local name=$1 def=$2 raw="" v
    valid_env_name "$name" && raw=${!name-}
    v=${raw#"${raw%%[![:space:]]*}"}
    v=${v%"${v##*[![:space:]]}"}
    if [ ${#v} -ge 2 ] && { [[ $v == \"*\" ]] || [[ $v == \'*\' ]]; } && [ "${v:0:1}" = "${v: -1}" ]; then
        v=${v:1:${#v}-2}
    fi
    if [ -z "$v" ]; then
        echo "$def"
    elif [[ $v =~ ^[0-9]{1,9}$ ]]; then
        echo $(( 10#$v ))
    else
        warn "ignoring $name='$raw' — expected a whole number; using $def" >&2
        echo "$def"
    fi
}

# Export KEY=VALUE for this process AND every later shell: appended to
# /run/agentor/env.sh (re-sourced by the boot runner before each phase, read by
# login shells via /etc/profile.d/agentor.sh and by non-interactive bash via
# BASH_ENV — tmux windows included) and pushed into the tmux global environment
# (for commands tmux starts that are not bash).
env_export() {
    local k=$1 v=$2
    if ! valid_env_name "$k"; then
        warn "skipping invalid environment variable name: $k"
        return 1
    fi
    export "$k=$v"
    printf 'export %s=%s\n' "$k" "$(shell_quote "$v")" >> "$AGENTOR_ENV_FILE"
    # tmux rejects commands above its message size (~16 KB): such a value only
    # reaches tmux shells through env.sh. No server yet (or any more) is fine.
    if ! tmux set-environment -g "$k" "$v" 2>/dev/null && tmux has-session 2>/dev/null; then
        log "note: $k is too large for the tmux environment (${#v} bytes) — tmux shells load it from $AGENTOR_ENV_FILE"
    fi
    return 0
}

# `ss` (iproute2) replaces netstat: true once something listens on TCP <port>.
port_listening() {
    if command -v ss >/dev/null 2>&1; then
        ss -Hltn "sport = :$1" 2>/dev/null | grep -q .
        return
    fi
    # No iproute2 (e.g. the filesystem of an imported worker from an older
    # image): read the kernel's socket tables. State 0A = LISTEN, port in hex.
    local files=() f
    for f in /proc/net/tcp /proc/net/tcp6; do [ -r "$f" ] && files+=("$f"); done
    [ ${#files[@]} -gt 0 ] || return 1
    awk -v p="$(printf ':%04X' "$1")" \
        'FNR > 1 && $4 == "0A" && substr($2, length($2) - 4) == p { found = 1; exit } END { exit !found }' "${files[@]}"
}

# Wait until TCP <port> listens; <tries> × 50 ms (default 5 s).
wait_for_port() {
    local port=$1 tries=${2:-100}
    until port_listening "$port"; do
        (( tries-- > 0 )) || return 1
        sleep 0.05
    done
}

# Wait until <path> exists; <tries> × 50 ms (default 5 s).
wait_for_file() {
    local path=$1 tries=${2:-100}
    until [ -e "$path" ]; do
        (( tries-- > 0 )) || return 1
        sleep 0.05
    done
}

# Wait until the Docker API on unix socket <path> answers its ping, for at most
# <seconds> (0 = no limit). dockerd creates its socket long before it serves
# requests: restoring the containers of a full Docker data volume and
# initializing BuildKit can take minutes, and until then every call blocks.
wait_for_docker_api() {
    local sock=$1 secs=${2:-180} start=$SECONDS
    until [ "$(curl -s -m 3 --unix-socket "$sock" http://localhost/_ping 2>/dev/null)" = OK ]; do
        (( secs == 0 || SECONDS - start < secs )) || return 1
        sleep 0.5
    done
}

# Logs under /var/log/agentor live in the container layer and survive restarts:
# keep one previous generation once a log passes <max bytes> (default 10 MiB).
rotate_log() {
    local f=$1 max=${2:-10485760} size
    [ -f "$f" ] || return 0
    size=$(stat -c %s "$f" 2>/dev/null) || return 0
    [ "$size" -gt "$max" ] && mv -f "$f" "$f.1"
    return 0
}

# Where daemons write their tagged output: the container log (PID 1's stdout),
# or nowhere when that is not writable (e.g. a manual `docker exec` test).
container_log_target() {
    if [ -w /proc/1/fd/1 ]; then echo /proc/1/fd/1; else echo /dev/null; fi
}

# Start a long-running daemon detached from the caller: its own session (a boot
# phase timeout never kills it and it never holds the phase's output pipe open),
# stdin from /dev/null, output tagged "[<name>] " on the container log and
# mirrored to /var/log/agentor/<name>.log. Usage: svc_start <name> <cmd> [args…]
# The daemon never inherits the boot runner's internals (PHASE_*, the load
# guard AGENTOR_ENV_LOADED): shells it starts later — code-server terminals,
# programs launched on the desktop — then load /run/agentor/env.sh themselves
# and see everything the later phases export (e.g. GH_TOKEN).
svc_start() {
    local name=$1
    shift
    local logfile="$AGENTOR_LOG_DIR/$name.log" out
    rotate_log "$logfile"
    out=$(container_log_target)
    setsid -f env -u PHASE_ID -u PHASE_LABEL -u PHASE_RESULT_FILE -u AGENTOR_BOOT_MS -u AGENTOR_ENV_LOADED \
        bash -c '
        # BASH_ENV loaded env.sh into this shell and set the guard — drop it again.
        unset AGENTOR_ENV_LOADED
        name=$1 logfile=$2 out=$3
        shift 3
        "$@" < /dev/null 2>&1 | stdbuf -oL tee -a "$logfile" | stdbuf -oL sed -u "s/^/[$name] /" >> "$out"
    ' svc "$name" "$logfile" "$out" "$@"
}

# --- Boot phase results -----------------------------------------------------
# A phase reports how it ended by writing "<status>|<label>" to the file the
# runner passes in $PHASE_RESULT_FILE. Without a result, exit 0 counts as done
# and anything else as warn — a phase can never be shown as done after failing.
phase_result() { [ -n "${PHASE_RESULT_FILE:-}" ] && printf '%s|%s\n' "$1" "${2:-${PHASE_LABEL:-}}" > "$PHASE_RESULT_FILE"; return 0; }
phase_done() { phase_result done "$@"; }
phase_warn() { phase_result warn "$@"; }
phase_skip() { phase_result skip "$@"; }

# --- Settings (live from the orchestrator, or the baked fallback) -----------

# Field of /run/agentor/settings.json (empty when unset). Usage: settings_get '.worker.initScript'
settings_get() { jq -r "($1) // empty" "$AGENTOR_SETTINGS_FILE" 2>/dev/null; }

# True when the text contains anything but whitespace (empty scripts are no-ops).
has_content() { [[ $1 =~ [^[:space:]] ]]; }

# --- Orchestrator API (worker-self routes) -----------------------------------
# The orchestrator identifies the worker by its address on the Docker network
# AND its worker token (an address alone can be spoofed by another worker on
# the same bridge): every worker-self call sends the token as the
# X-Agentor-Worker-Token header, or gets 401.

# The worker token. Read from PID 1's environment — the container's own env,
# which variables exported later (an environment's envVars) cannot shadow —
# falling back to this process's AGENTOR_WORKER_TOKEN. Empty for a container
# the orchestrator created before worker tokens existed.
worker_token() {
    local t=
    [ -r /proc/1/environ ] && t=$(tr '\0' '\n' < /proc/1/environ 2>/dev/null | sed -n 's/^AGENTOR_WORKER_TOKEN=//p' | head -n 1)
    printf '%s' "${t:-${AGENTOR_WORKER_TOKEN:-}}"
}

# The header that authenticates a worker-self call: curl -H "$(worker_auth_header)"
worker_auth_header() { printf 'X-Agentor-Worker-Token: %s' "$(worker_token)"; }

# The worker MCP endpoint with the token as `token` query parameter — the form
# the agent CLIs are registered with (not all of them can send headers).
worker_mcp_url() {
    local t
    t=$(worker_token)
    printf '%s/mcp%s\n' "$AGENTOR_API" "${t:+?token=$t}"
}

# Filter: replaces the value of every `token=` URL parameter with ***, for
# output that ends up in logs (the container log is readable by admins).
redact_worker_token() { sed -u 's/\([?&]token=\)[A-Za-z0-9_-]*/\1***/g'; }

# GET a worker-self route into a file. Returns curl's success (2xx only).
# Usage: api_get_to <path> <outfile> [max-time]
api_get_to() {
    curl -fsS --connect-timeout 3 --max-time "${3:-10}" -H 'Accept: application/json' \
        -H "$(worker_auth_header)" -o "$2" "$AGENTOR_API$1" 2>/dev/null
}

# --- Agent manifests (/opt/agentor/agents/<id>/agent.json) ------------------

agent_manifests() {
    local m
    for m in "$AGENTOR_HOME"/agents/*/agent.json; do
        [ -f "$m" ] && echo "$m"
    done
}

# Expand a leading "~/" against the agent's home.
expand_home() {
    case $1 in
        "~") echo "$AGENT_HOME" ;;
        "~/"*) echo "$AGENT_HOME/${1#\~/}" ;;
        *) echo "$1" ;;
    esac
}
