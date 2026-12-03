# Clone WORKER.repos into /workspace/<repo name>, in parallel. A directory that
# already exists is left alone (the workspace volume survives rebuilds). Clones
# never prompt: GIT_TERMINAL_PROMPT=0 and ssh in batch mode make a repo that
# needs credentials the worker lacks fail instead of blocking the boot.
PHASE_ID=repos
PHASE_LABEL="Repositories"
# AGENTOR_CLONE_TIMEOUT (seconds for the whole phase; 0 = no limit).
PHASE_TIMEOUT=$(tunable_int AGENTOR_CLONE_TIMEOUT 900)

clone_repo() {
    local provider=$1 url=$2 branch=$3
    local name type base_url
    name=$(basename "$url" .git)
    type=$(git_provider_field "$provider" type)
    base_url=$(git_provider_field "$provider" url)

    if [ -d "/workspace/$name" ]; then
        log "repos: /workspace/$name already exists, skipping clone"
        return 0
    fi

    export GIT_TERMINAL_PROMPT=0
    export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
    if [ "$type" = github ] && git_provider_authed "$provider"; then
        # Only forward `-- --branch X` when a branch is set — a trailing bare
        # `--` is fragile across gh versions.
        local gh_extra=()
        [ -n "$branch" ] && gh_extra=(-- --branch "$branch")
        gh repo clone "$url" "/workspace/$name" "${gh_extra[@]}" 2>&1 | sed -u "s|^|[repos:$name] |" || {
            warn "repos: failed to clone $url via gh"
            return 1
        }
        return 0
    fi

    # Every other provider, and GitHub without a token (gh refuses to run
    # unauthenticated; public repos clone anonymously). A repo path on the
    # provider (`group/subgroup/project`) clones from the provider's URL; a full
    # clone URL is used as is.
    if [ -n "$base_url" ] && [[ $url != *://* && $url != git@* ]]; then
        url="$base_url/${url%.git}.git"
    fi
    local args=()
    [ -n "$branch" ] && args+=(--branch "$branch")
    git clone "${args[@]}" "$url" "/workspace/$name" 2>&1 | sed -u "s|^|[repos:$name] |" || {
        warn "repos: failed to clone $url"
        return 1
    }
}

phase_run() {
    . "$AGENTOR_HOME/lib/git.sh"
    local repos count
    repos=$(jq -c '.repos // [] | map(select(.url != null and .url != ""))' <<< "${WORKER:-{\}}" 2>/dev/null || echo '[]')
    count=$(jq 'length' <<< "$repos")
    if [ "${count:-0}" -eq 0 ]; then
        phase_skip
        return 0
    fi

    local pids=() urls=() repo provider url branch i
    while IFS= read -r repo; do
        provider=$(jq -r '.provider // "github"' <<< "$repo")
        url=$(jq -r '.url' <<< "$repo")
        branch=$(jq -r '.branch // empty' <<< "$repo")
        clone_repo "$provider" "$url" "$branch" &
        pids+=($!)
        urls+=("$url")
    done < <(jq -c '.[]' <<< "$repos")

    local failed=()
    for i in "${!pids[@]}"; do
        wait "${pids[$i]}" || failed+=("${urls[$i]}")
    done
    if [ ${#failed[@]} -gt 0 ]; then
        warn "repos: failed: ${failed[*]}"
        phase_warn "Cloned $count repositories (${#failed[@]} failed)"
    else
        phase_done "Cloned $count repositories"
    fi
}
