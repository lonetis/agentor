#!/bin/bash
# Git provider helpers shared by the docker (registry login), git (auth) and
# repos (clone) boot phases. Source after common.sh.
#
# WORKER.gitProviders lists every provider the orchestrator knows as
# { id, type, url, tokenEnvVar, containerRegistry? }. A provider counts as
# authenticated when the environment enables it (ENVIRONMENT.enabledGitProviderIds,
# resolved by the orchestrator — never null in new payloads) AND its token
# variable holds a token (the owner's account env var or an environment
# override). A payload without gitProviders predates GitLab support and only
# knew GitHub; one without enabledGitProviderIds enables everything.

git_providers_json() {
    jq -c '.gitProviders // [{"id":"github","type":"github","url":"https://github.com","tokenEnvVar":"GITHUB_TOKEN","containerRegistry":"ghcr.io"}]' \
        <<< "${WORKER:-{\}}" 2>/dev/null || echo '[]'
}

git_provider_enabled() {
    jq -e --arg id "$1" '.enabledGitProviderIds == null or any(.enabledGitProviderIds[]; . == $id)' \
        <<< "${ENVIRONMENT:-{\}}" > /dev/null 2>&1
}

# Value of the env var named $1 (empty when unset or not a valid name).
env_value() {
    if valid_env_name "$1"; then printf '%s' "${!1:-}"; fi
}

# Field $2 of the provider with id $1 (empty when unknown).
git_provider_field() {
    git_providers_json | jq -r --arg id "$1" --arg f "$2" '.[] | select(.id == $id) | .[$f] // empty'
}

# Authenticated providers as TSV lines: id, type, url, tokenEnvVar.
git_authed_providers() {
    local id type url token_var
    while IFS=$'\t' read -r id type url token_var; do
        [ -n "$id" ] || continue
        git_provider_enabled "$id" || continue
        [ -n "$(env_value "$token_var")" ] || continue
        printf '%s\t%s\t%s\t%s\n' "$id" "$type" "$url" "$token_var"
    done < <(git_providers_json | jq -r '.[] | [.id, .type, .url, .tokenEnvVar] | @tsv')
}

git_provider_authed() {
    git_authed_providers | cut -f1 | grep -qxF -- "$1"
}

# "<scheme>://<host[:port]>" of a provider URL.
url_origin() {
    local scheme=${1%%://*} rest=${1#*://}
    printf '%s://%s' "$scheme" "${rest%%/*}"
}

# Bare host (no port) of a provider URL.
url_host() {
    local rest=${1#*://}
    rest=${rest%%/*}
    printf '%s' "${rest%%:*}"
}
