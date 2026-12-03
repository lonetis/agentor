#!/bin/bash
# Worker settings: the live copy from GET /api/worker-self/settings, normalized
# into /run/agentor/settings.json, with the ENVIRONMENT / WORKER JSON baked into
# the container at create/rebuild time as the fallback when the orchestrator
# cannot be reached. Source after common.sh.
#
# Normalized shape (both sources):
#   { source: "live"|"baked", fetchedAt,
#     worker:      { id, displayName, environmentId, setupScript, initScript, repos,
#                    sshKeyIds, gitSigningKeyId, pendingRebuild },
#     environment: { id, name, builtIn, setupScript, initScript, platformAccess,
#                    exposeApis: { portMappings, domainMappings, usage },
#                    networkMode, dockerEnabled } }

# platformAccess for payloads that predate the field — the orchestrator's own
# normalization rule: an environment that gives no git provider credentials was
# the "untrusted code" setup, so it gets 'self'; everything else 'owner'.
SETTINGS_JQ_COMMON='
  def expose_apis: {portMappings: true, domainMappings: true, usage: true}
    + ((. // {}) | with_entries(select(.value != null)));
  def platform_access($e): $e.platformAccess
    // (if ($e.enabledGitProviderIds | type) == "array" and ($e.enabledGitProviderIds | length) == 0
        then "self" else "owner" end);
'

# Normalize a GET /settings response (stdin) into the settings shape.
settings_normalize_live() {
    jq --arg now "$(date -u +%FT%TZ)" "$SETTINGS_JQ_COMMON"'
      (.worker // {}) as $w | (.environment // {}) as $e |
      { source: "live", fetchedAt: $now,
        worker: { id: $w.id, displayName: $w.displayName, environmentId: $w.environmentId,
                  setupScript: ($w.setupScript // ""), initScript: ($w.initScript // ""),
                  repos: ($w.repos // []), sshKeyIds: ($w.sshKeyIds // []),
                  gitSigningKeyId: $w.gitSigningKeyId, pendingRebuild: ($w.pendingRebuild // false) },
        environment: { id: $e.id, name: $e.name, builtIn: ($e.builtIn // false),
                       setupScript: ($e.setupScript // ""), initScript: ($e.initScript // ""),
                       platformAccess: platform_access($e), exposeApis: ($e.exposeApis | expose_apis),
                       networkMode: ($e.networkMode // "full"), dockerEnabled: ($e.dockerEnabled // false) } }'
}

# Build the settings shape from the baked ENVIRONMENT / WORKER env JSON.
settings_from_baked() {
    jq -n --arg now "$(date -u +%FT%TZ)" --arg wid "${WORKER_ID:-}" \
        --argjson e "${ENVIRONMENT:-{\}}" --argjson w "${WORKER:-{\}}" "$SETTINGS_JQ_COMMON"'
      { source: "baked", fetchedAt: $now,
        worker: { id: ($w.id // (if $wid == "" then null else $wid end)), displayName: $w.displayName,
                  environmentId: $e.id,
                  setupScript: ($w.setupScript // ""), initScript: ($w.initScript // ""),
                  repos: ($w.repos // []), sshKeyIds: [], gitSigningKeyId: null, pendingRebuild: false },
        environment: { id: $e.id, name: $e.name, builtIn: false,
                       setupScript: ($e.setupScript // ""), initScript: ($e.initScript // ""),
                       platformAccess: platform_access($e), exposeApis: ($e.exposeApis | expose_apis),
                       networkMode: ($e.networkMode // "full"), dockerEnabled: ($e.dockerEnabled // false) } }'
}

# One GET /settings attempt → normalized JSON on stdout. Non-zero on any
# failure (unreachable, non-2xx, not the expected shape).
settings_fetch_once() {
    local tmp rc=1
    tmp=$(mktemp) || return 1
    if api_get_to /settings "$tmp" "$(tunable_int AGENTOR_SETTINGS_TIMEOUT 8 2>/dev/null)" \
        && jq -e 'type == "object" and (.worker | type) == "object"' "$tmp" > /dev/null 2>&1; then
        settings_normalize_live < "$tmp" && rc=0
    fi
    rm -f "$tmp"
    return $rc
}

# Refresh /run/agentor/settings.json from the orchestrator.
# Usage: settings_refresh [attempts]   (default 1; the boot uses more, because
# the orchestrator may still be registering a just-started container)
# Returns 0 when the live copy was stored. On failure the existing file is kept
# — or, when there is none yet, the baked fallback is written — and 1 returned.
settings_refresh() {
    local attempts=${1:-1} i delay=1 out
    [[ $attempts =~ ^[0-9]{1,9}$ ]] || attempts=1   # a bad count must not break the loop
    for (( i = 1; i <= attempts; i++ )); do
        if out=$(settings_fetch_once); then
            settings_store "$out"
            return 0
        fi
        (( i < attempts )) || break
        sleep "$delay"
        (( delay < 5 )) && delay=$(( delay + 1 ))
    done
    if [ ! -s "$AGENTOR_SETTINGS_FILE" ]; then
        out=$(settings_from_baked) && settings_store "$out"
    fi
    return 1
}

settings_store() {
    local tmp="$AGENTOR_SETTINGS_FILE.tmp.$$"
    jq -e 'type == "object"' <<< "$1" > /dev/null 2>&1 || return 1
    printf '%s\n' "$1" > "$tmp" && chmod 0600 "$tmp" && mv -f "$tmp" "$AGENTOR_SETTINGS_FILE"
}
