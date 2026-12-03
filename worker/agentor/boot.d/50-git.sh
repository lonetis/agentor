# Git identity + per-host credentials (lib/git.sh explains the provider model).
#   - user.name / user.email from WORKER.gitName / gitEmail (the owner's profile)
#   - every authenticated provider: a credential helper for its origin (tokens
#     are never written to git config — the helpers read the token variable when
#     git asks), glab host config for GitLab, and `url.<url>/.insteadOf
#     git@<host>:` so SSH-style remotes use the token over HTTPS
#   - every provider that is not authenticated this boot: credentials and the
#     insteadOf rewrite an earlier boot left behind are removed (a rootfs
#     restored from an export carries the source worker's) — its SSH remotes
#     then use the worker's SSH keys (boot phase ssh-keys)
PHASE_ID=git
PHASE_LABEL="Git configuration"
PHASE_TIMEOUT=60

# glab problems must not fail the phase; never log the arguments (tokens).
glab_config() {
    glab config set "$@" > /dev/null 2>&1 || warn "git: glab config update failed"
}

# Regex matching <string> literally (for git config value patterns).
regex_escape() { sed 's/[][\\.*^$()+?{}|]/\\&/g' <<< "$1"; }

# Set OUR value of a git config key that may hold several values — e.g. after
# `gh auth setup-git` (an empty reset plus gh's own helper) or a user's extra
# `--add url.….insteadOf`. A plain `git config <key> <value>` refuses such keys
# ("cannot overwrite multiple values"); this replaces only the values matching
# <pattern> (an earlier boot's) and appends ours when there is none, leaving
# everybody else's values alone. Usage: git_config_ours <key> <value> <pattern>
git_config_ours() {
    git config --global --replace-all "$1" "$2" "$3"
}

configure_git_provider() {
    local id=$1 type=$2 url=$3 token_var=$4
    local scheme=${url%%://*} rest=${url#*://}
    local host_port=${rest%%/*}
    local host=${host_port%%:*}
    local origin="$scheme://$host_port"
    case $type in
        github)
            env_export GH_TOKEN "$(env_value "$token_var")"
            git_config_ours "credential.$origin.helper" '!gh auth git-credential' '^!gh auth git-credential$' || return 1
            ;;
        gitlab)
            git_config_ours "credential.$origin.helper" \
                "!f() { test \"\$1\" = get || exit 0; echo username=oauth2; echo \"password=\$$token_var\"; }; f" \
                '^!f\(\) \{ test ' || return 1
            # glab keeps per-host tokens in its config (HTTPS for git, so the
            # helper above authenticates its clones and pushes). Inside a repo
            # glab looks the remote's host[:port] up; `--hostname` only takes a
            # bare host, so a port also gets a bare-host entry whose API points
            # at host:port.
            local glab_hosts=("$host_port") h
            [ "$host" != "$host_port" ] && glab_hosts+=("$host")
            for h in "${glab_hosts[@]}"; do
                glab_config --host "$h" token "$(env_value "$token_var")"
                glab_config --host "$h" api_protocol "$scheme"
                glab_config --host "$h" git_protocol https
                [ "$rest" != "$h" ] && glab_config --host "$h" api_host "$rest"
            done
            GLAB_CONFIGURED=true
            ;;
    esac
    git_config_ours "url.$url/.insteadOf" "git@$host:" "^$(regex_escape "git@$host:")\$" || return 1
    log "git: $id credentials configured ($origin)"
}

# Remove what an earlier boot configured for a provider this boot does not
# authenticate. $scrub_files: also drop the gh / glab config files (provider
# not enabled by the environment at all).
scrub_git_provider() {
    local id=$1 type=$2 url=$3 registry=$4 scrub_files=$5
    local origin host
    origin=$(url_origin "$url")
    host=$(url_host "$url")
    if [ "$scrub_files" = yes ]; then
        git config --global --unset-all "credential.$origin.helper" 2>/dev/null || true
    else
        # Enabled but no token: only the helpers this script writes — a login the
        # user set up by hand (`gh auth setup-git`, …) stays.
        git config --global --unset-all "credential.$origin.helper" '^!gh auth git-credential$' 2>/dev/null || true
        git config --global --unset-all "credential.$origin.helper" '^!f\(\) \{ test ' 2>/dev/null || true
    fi
    # Only our own rewrite (value git@<host>:) — a user's custom insteadOf stays.
    git config --global --unset-all "url.$url/.insteadOf" "^$(regex_escape "git@$host:")\$" 2>/dev/null || true
    if [ "$scrub_files" = yes ]; then
        case $type in
            github) rm -f "$AGENT_HOME/.config/gh/hosts.yml" ;;
            gitlab) rm -f "$AGENT_HOME/.config/glab-cli/config.yml" ;;
        esac
        if [ -n "$registry" ] && command -v docker > /dev/null && [ -S /var/run/docker.sock ]; then
            docker logout "$registry" > /dev/null 2>&1 || true
        fi
        log "git: $id not enabled by the environment — no credentials"
    fi
}

phase_run() {
    . "$AGENTOR_HOME/lib/git.sh"
    local authed id type url token_var registry failed=0
    authed=$(git_authed_providers)

    # Providers without credentials this boot: clean up first (glab keeps all
    # hosts in one file; the authenticated hosts are written back below).
    while IFS=$'\t' read -r id type url registry; do
        [ -n "$id" ] || continue
        if ! git_provider_enabled "$id"; then
            scrub_git_provider "$id" "$type" "$url" "$registry" yes
        elif ! cut -f1 <<< "$authed" | grep -qxF -- "$id"; then
            scrub_git_provider "$id" "$type" "$url" "$registry" no
        fi
    done < <(git_providers_json | jq -r '.[] | [.id, .type, .url, .containerRegistry // ""] | @tsv')

    local name email
    name=$(jq -r '.gitName // empty' <<< "${WORKER:-{\}}" 2>/dev/null)
    email=$(jq -r '.gitEmail // empty' <<< "${WORKER:-{\}}" 2>/dev/null)
    if [ -z "$name" ] && [ -z "$email" ] && [ -z "$authed" ]; then
        phase_skip
        return 0
    fi
    if [ -n "$name" ]; then
        git config --global user.name "$name" && log "git: user.name=$name" || failed=1
    fi
    if [ -n "$email" ]; then
        git config --global user.email "$email" && log "git: user.email=$email" || failed=1
    fi

    GLAB_CONFIGURED=false
    while IFS=$'\t' read -r id type url token_var; do
        [ -n "$id" ] || continue
        configure_git_provider "$id" "$type" "$url" "$token_var" || { warn "git: $id configuration failed"; failed=1; }
    done <<< "$authed"
    $GLAB_CONFIGURED && glab_config -g check_update false

    if [ "$failed" -ne 0 ]; then
        phase_warn "Git configuration (partly failed)"
    else
        phase_done
    fi
}
