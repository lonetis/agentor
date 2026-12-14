# Persistent agent state: the orchestrator mounts a volume (or host directory)
# at ~/.agent-data that survives restarts, rebuilds and archive/unarchive. Every
# path an agent manifest lists under `persist` (plus ~/.vscode for the VS Code
# tunnel login and ~/.ssh/known_hosts, so host keys accepted on first use stay
# trusted after a rebuild) is symlinked from the home directory into it, so
# history, MCP servers, memory, plugins and logins stay.
#
# Manifest `persist` entries: "<path>" (a directory; "*.json/.toml/.yaml" names
# are files; nested paths such as ".config/tool" are fine) or
# { "path", "type": "dir"|"file", "default", "storeAt" }. A file with `storeAt`
# lives at that path inside the volume (e.g. inside a persisted directory, so
# tools that save atomically — write a temp file, rename it over the target —
# never replace a symlink); ~/.agent-data/<path> then becomes a symlink to it,
# migrating a regular file left by an older layout. A file without a volume
# copy yet takes over the home file (if any), else `default` ("" = empty file).
#
# Shared agent logins a CLI replaces or deletes (Codex: the WORKER JSON's
# `credentialLinks`) become symlinks into the owner's mounted credential
# directory, kept by the credential-links daemon (bin/credential-links).
#
# Critical only when the volume itself is unusable: an entry that cannot be
# linked (a type clash in the volume, …) is a warning — a restart loop of every
# worker would not fix it.
PHASE_ID=agent-data
PHASE_LABEL="Agent data"
PHASE_TIMEOUT=180
PHASE_CRITICAL=yes

# TSV lines: type, path, storeAt, default
persist_entries() {
    local m
    for m in $(agent_manifests); do
        jq -r '.persist // [] | .[] |
            if type == "string" then
                { path: ., type: (if test("\\.(json|toml|ya?ml)$") then "file" else "dir" end) }
            else . end
            | [(.type // "dir"), .path, (.storeAt // .path), (.default // "{}")] | @tsv' "$m" 2>/dev/null \
            || warn "unreadable manifest $m"
    done
    printf 'dir\t.vscode\t.vscode\t\n'
    # ssh's known_hosts (appended to in place on accept-new): without it every
    # rebuild would trust whatever host key a server presents next.
    printf 'file\t.ssh/known_hosts\t.ssh/known_hosts\t\n'
}

# Relative paths only, no "..": a manifest must never point outside the volume.
safe_rel() { [[ -n $1 && $1 != /* && $1 != *..* ]]; }

phase_run() {
    if [ ! -d "$AGENT_DATA" ]; then
        phase_skip "Agent data (no volume mounted)"
        return 0
    fi

    # Docker creates mountpoints (credential file binds) and directory-mode host
    # directories as root. Only touch what is not ours yet — a full `chown -R`
    # on every boot is O(size of the volume).
    local result=done
    if [ -n "$(find "$AGENT_DATA" ! -user "$AGENT_USER" -print -quit 2>/dev/null)" ]; then
        sudo find "$AGENT_DATA" ! -user "$AGENT_USER" -exec chown -h "$AGENT_USER:$AGENT_USER" {} + \
            || { warn "could not take ownership of every file in $AGENT_DATA"; result=warn; }
    fi
    # The one failure that stays critical: nothing can be written to the volume.
    if ! mkdir -p "$AGENTOR_STATE_DIR"; then
        err "agent data: cannot write to $AGENT_DATA"
        return 1
    fi

    local entries type path store def failed=()
    entries=$(persist_entries | sort -u -t $'\t' -k2,2)
    # Directories first: a file's storeAt may live inside one of them.
    while IFS=$'\t' read -r type path store def; do
        [ "$type" = dir ] || continue
        safe_rel "$path" || { warn "ignoring unsafe persist path: $path"; continue; }
        persist_dir "$path" || { warn "agent data: could not persist ~/$path"; failed+=("$path"); }
    done <<< "$entries"

    while IFS=$'\t' read -r type path store def; do
        [ "$type" = file ] || continue
        safe_rel "$path" && safe_rel "$store" || { warn "ignoring unsafe persist path: $path"; continue; }
        persist_file "$path" "$store" "$def" || { warn "agent data: could not persist ~/$path"; failed+=("$path"); }
    done <<< "$entries"

    local links=ok
    if jq -e '(.credentialLinks // []) | length > 0' <<< "${WORKER:-null}" > /dev/null 2>&1; then
        "$AGENTOR_HOME/bin/credential-links" sync || { warn "agent data: could not link every shared login"; links=warn; }
        svc_start credential-links "$AGENTOR_HOME/bin/credential-links" watch
    fi

    if [ ${#failed[@]} -gt 0 ]; then
        phase_warn "Agent data (not persisted: ${failed[*]})"
    elif [ "$result" = warn ]; then
        phase_warn "Agent data (some files keep their owner)"
    elif [ "$links" = warn ]; then
        phase_warn "Agent data (shared logins not linked)"
    else
        log "agent data: symlinks in place"
    fi
    return 0
}

# ~/<path> → ~/.agent-data/<path> (a directory).
persist_dir() {
    local path=$1
    mkdir -p "$AGENT_DATA/$path" || return 1
    # Nested paths (".config/tool"): the home-side parent may not exist yet.
    mkdir -p "$(dirname "$AGENT_HOME/$path")" || return 1
    if [ -e "$AGENT_HOME/$path" ] && [ ! -L "$AGENT_HOME/$path" ]; then
        rm -rf "${AGENT_HOME:?}/$path"
    fi
    ln -sfn "$AGENT_DATA/$path" "$AGENT_HOME/$path"
}

# ~/<path> → ~/.agent-data/<path> [→ ~/.agent-data/<store>] (a file).
persist_file() {
    local path=$1 store=$2 def=$3 home real link
    home="$AGENT_HOME/$path"
    real="$AGENT_DATA/$store"
    link="$AGENT_DATA/$path"
    mkdir -p "$(dirname "$real")" "$(dirname "$link")" "$(dirname "$home")" || return 1
    if [ "$store" != "$path" ]; then
        if [ -f "$link" ] && [ ! -L "$link" ]; then
            if [ ! -e "$real" ]; then
                mv -f "$link" "$real"
                log "moved $path to $store inside the agent data volume"
            else
                mv -f "$link" "$link.migrated-$(date +%Y%m%d%H%M%S)"
            fi
        fi
        ln -sfn "$store" "$link" || return 1
    fi
    # A regular file at ~/<path> was written in this container's layer (the
    # image ships without these files): by a tool that saved atomically over the
    # home symlink, or before the path was persisted at all. Keep it when the
    # volume has no copy yet or an older one — it would be lost on a rebuild.
    if [ -f "$home" ] && [ ! -L "$home" ] && [ -s "$home" ] \
        && { [ ! -e "$real" ] || { [ -f "$real" ] && [ "$home" -nt "$real" ]; }; }; then
        cp -f "$home" "$real" && log "copied $path written outside the volume into it"
    fi
    if [ ! -e "$real" ]; then
        if [ -n "$def" ]; then printf '%s\n' "$def" > "$real"; else : > "$real"; fi || return 1
    fi
    if [ -e "$home" ] && [ ! -L "$home" ]; then
        rm -f "$home" || return 1
    fi
    ln -sfn "$link" "$home"
}
