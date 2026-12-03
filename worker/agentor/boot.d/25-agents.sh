# Agent CLIs (one directory per agent in /opt/agentor/agents, see
# agents/lib.sh for the contract). For every agent whose CLI is installed:
#   1. the Agentor platform guide as the skill <skillsDir>/agentor/SKILL.md,
#      refreshed from GET /api/worker-self/platform-guide on every boot (the
#      previous copy stays when the orchestrator is unreachable)
#   2. one-time cleanup of the content older images generated: the skill dirs
#      of the four built-in capabilities (<skillsDir>/agentor-tmux, …; skills
#      generated from the user's own capabilities stay) and instruction files
#      whose first lines are the old "platform-guide" + "====" header (renamed
#      to <file>.agentor-legacy, never deleted); any other user content is left
#      alone
#   3. its setup.sh (agent config, merged under the user's values, plus the
#      `agentor` MCP server when the environment's platformAccess is "owner"),
#      killed after the manifest's setupTimeout — a failing agent never stops
#      the boot or the other agents
PHASE_ID=agents
PHASE_LABEL="Agent setup"
PHASE_TIMEOUT=300

LEGACY_CLEANUP_MARKER=legacy-platform-content-v1

fetch_guide() {
    local tmp="$AGENTOR_GUIDE_FILE.tmp"
    if api_get_to /platform-guide "$tmp" 15 && [ -s "$tmp" ]; then
        mv -f "$tmp" "$AGENTOR_GUIDE_FILE"
        return 0
    fi
    rm -f "$tmp"
    return 1
}

install_skill() {
    local skills_dir=$1 dest
    dest="$skills_dir/agentor"
    [ -s "$AGENTOR_GUIDE_FILE" ] || return 0
    mkdir -p "$dest" || return 1
    cp -f "$AGENTOR_GUIDE_FILE" "$dest/.SKILL.md.tmp" && mv -f "$dest/.SKILL.md.tmp" "$dest/SKILL.md"
}

# "platform-guide" on line 1, a line of "=" on line 2: the format the old
# per-agent instruction writer generated.
is_legacy_instructions() {
    [ -f "$1" ] || return 1
    [ "$(sed -n 1p "$1")" = platform-guide ] && [[ $(sed -n 2p "$1") =~ ^=+$ ]]
}

# The capability skills older images generated from the BUILT-IN capabilities
# (agentor-<name>/SKILL.md). Their content now lives in the platform guide.
# Other agentor-* dirs were generated from capabilities the user wrote — maybe
# edited in the worker since — and are often the only copy the user can still
# reach (the capability store is gone): they stay, as ordinary skills.
LEGACY_BUILTIN_SKILLS=(agentor-port-mapping agentor-domain-mapping agentor-usage agentor-tmux)

legacy_cleanup() {
    local manifest=$1 skills_dir=$2 d f
    [ -n "$skills_dir" ] && for d in "${LEGACY_BUILTIN_SKILLS[@]}"; do
        [ -d "$skills_dir/$d" ] || continue
        rm -rf "${skills_dir:?}/$d" && log "removed legacy built-in skill $skills_dir/$d"
    done
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        f=$(expand_home "$f")
        if is_legacy_instructions "$f"; then
            mv -f "$f" "$f.agentor-legacy" && log "moved generated $f to $f.agentor-legacy"
        fi
    done < <(jq -r '.legacyInstructionFiles // [] | .[]' "$manifest")
}

phase_run() {
    local guide_ok=true
    if fetch_guide; then
        log "agents: platform guide fetched"
    else
        guide_ok=false
        warn "agents: could not fetch $AGENTOR_API/platform-guide — keeping the installed skill copies"
    fi

    # The worker-scoped MCP endpoint is only open with platformAccess "owner";
    # with any other level the server entry is removed again. The URL carries
    # the worker token (`?token=`): not every agent CLI can send headers. It
    # changes with every container, so a rebuilt worker re-registers it here.
    export AGENTOR_MCP_NAME=agentor
    export AGENTOR_MCP_URL=
    [ "${AGENTOR_PLATFORM_ACCESS:-}" = owner ] && AGENTOR_MCP_URL=$(worker_mcp_url)

    local cleanup=false
    [ -f "$AGENTOR_STATE_DIR/$LEGACY_CLEANUP_MARKER" ] || cleanup=true

    local m id cmd skills_dir setup_timeout ok=() failed=() missing=()
    for m in $(agent_manifests); do
        id=$(jq -r '.id // empty' "$m" 2>/dev/null)
        cmd=$(jq -r '.command // empty' "$m" 2>/dev/null)
        if [ -z "$id" ] || [ -z "$cmd" ]; then
            warn "agents: skipping unreadable manifest $m"
            continue
        fi
        skills_dir=$(expand_home "$(jq -r '.skillsDir // empty' "$m")")
        # File-based, so it runs whether or not the CLI is installed (the marker
        # below makes it one-time for every agent).
        $cleanup && legacy_cleanup "$m" "$skills_dir"
        if ! command -v "$cmd" > /dev/null 2>&1; then
            log "agents: $id — '$cmd' is not installed, skipping"
            missing+=("$id")
            continue
        fi
        if [ -n "$skills_dir" ]; then
            install_skill "$skills_dir" || warn "agents: $id — could not install the platform skill in $skills_dir"
        fi

        local setup
        setup="$(dirname "$m")/setup.sh"
        if [ -x "$setup" ]; then
            setup_timeout=$(jq -r '.setupTimeout // 60' "$m")
            # The output goes to the container log: the token in the MCP URL
            # (logged by the setup scripts and by failing CLIs) is redacted.
            if AGENT_ID=$id AGENT_DIR=$(dirname "$m") timeout -k 5 "$setup_timeout" "$setup" < /dev/null 2>&1 \
                | redact_worker_token | sed -u "s/^/[agent:$id] /"; then
                ok+=("$id")
            else
                warn "agents: $id setup failed or timed out (limit ${setup_timeout}s), continuing"
                failed+=("$id")
            fi
        else
            ok+=("$id")
        fi
    done

    $cleanup && mkdir -p "$AGENTOR_STATE_DIR" && date -u +%FT%TZ > "$AGENTOR_STATE_DIR/$LEGACY_CLEANUP_MARKER"

    log "agents: ok=${ok[*]:-none} failed=${failed[*]:-none} not-installed=${missing[*]:-none}"
    if [ ${#failed[@]} -gt 0 ]; then
        phase_warn "Agent setup (failed: ${failed[*]})"
    elif ! $guide_ok; then
        phase_warn "Agent setup (platform guide not refreshed)"
    else
        phase_done "Agent setup (${ok[*]:-no agents})"
    fi
}
