# Live worker settings: GET $ORCHESTRATOR_URL/api/worker-self/settings →
# /run/agentor/settings.json. The setup and init scripts (environment and
# worker) are read from there, so a plain restart applies script edits. Retries
# for a while — right after `docker start` the orchestrator may not have
# registered the container as running yet (409) — then falls back to the
# ENVIRONMENT / WORKER JSON baked into the container. Also refreshes
# AGENTOR_PLATFORM_ACCESS and EXPOSE_* from the live environment.
PHASE_ID=config
PHASE_LABEL="Worker settings"
# AGENTOR_SETTINGS_ATTEMPTS fetches of at most AGENTOR_SETTINGS_TIMEOUT seconds
# each (settings.sh), with up to 5 s between them, plus margin — so raising
# either tunable is not cut short by the phase limit.
SETTINGS_ATTEMPTS=$(tunable_int AGENTOR_SETTINGS_ATTEMPTS 6)
[ "$SETTINGS_ATTEMPTS" -ge 1 ] || SETTINGS_ATTEMPTS=1
SETTINGS_FETCH_TIMEOUT=$(tunable_int AGENTOR_SETTINGS_TIMEOUT 8)
[ "$SETTINGS_FETCH_TIMEOUT" -ge 1 ] || SETTINGS_FETCH_TIMEOUT=8
PHASE_TIMEOUT=$(( SETTINGS_ATTEMPTS * (SETTINGS_FETCH_TIMEOUT + 5) + 15 ))

phase_run() {
    . "$AGENTOR_HOME/lib/settings.sh"
    # Baked values first, so later phases have settings even if this phase is
    # killed by its timeout while still retrying.
    settings_store "$(settings_from_baked)" || warn "could not build settings from the baked ENVIRONMENT / WORKER JSON"
    local live=true
    settings_refresh "$SETTINGS_ATTEMPTS" || live=false
    if [ ! -s "$AGENTOR_SETTINGS_FILE" ]; then
        err "no worker settings available (neither live nor baked)"
        return 1
    fi

    env_export AGENTOR_PLATFORM_ACCESS "$(settings_get .environment.platformAccess)"
    env_export EXPOSE_PORT_MAPPINGS "$(jq -r '.environment.exposeApis.portMappings' "$AGENTOR_SETTINGS_FILE")"
    env_export EXPOSE_DOMAIN_MAPPINGS "$(jq -r '.environment.exposeApis.domainMappings' "$AGENTOR_SETTINGS_FILE")"
    env_export EXPOSE_USAGE "$(jq -r '.environment.exposeApis.usage' "$AGENTOR_SETTINGS_FILE")"

    if $live; then
        log "settings: live from $AGENTOR_API/settings (platform access: $AGENTOR_PLATFORM_ACCESS)"
        phase_done
    else
        warn "settings: orchestrator unreachable at $AGENTOR_API/settings — using the values baked into the container"
        phase_warn "Worker settings (offline — baked fallback)"
    fi
}
