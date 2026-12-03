# Setup scripts (lib/setup.sh): the environment's, then the worker's, from the
# live settings. A failing or timed-out script marks the step `warn`; the
# worker's script still runs after a failed environment script.
PHASE_ID=setup
PHASE_LABEL="Setup scripts"
# Both scripts at their limit, plus margin — run-script enforces the per-script
# limit. AGENTOR_SETUP_TIMEOUT=0 means no limit (run-script's own meaning of 0),
# so the phase gets none either: a phase limit would kill run-script and leave
# the script running unsupervised.
SETUP_TIMEOUT=$(tunable_int AGENTOR_SETUP_TIMEOUT 1800)
if [ "$SETUP_TIMEOUT" -eq 0 ]; then
    PHASE_TIMEOUT=0
else
    PHASE_TIMEOUT=$(( SETUP_TIMEOUT * 2 + 60 ))
fi

phase_run() {
    . "$AGENTOR_HOME/lib/setup.sh"
    local kind rc ran=() failed=()
    for kind in "${SETUP_KINDS[@]}"; do
        has_content "$(setup_script_for "$kind")" || continue
        log "setup: running the $kind setup script (log: $AGENTOR_LOG_DIR/setup-$kind.log)"
        run_setup_script "$kind"
        rc=$?
        ran+=("$kind")
        if [ "$rc" -eq 0 ]; then
            log "setup: $kind setup script finished"
        elif [ "$rc" -eq 124 ]; then
            warn "setup: $kind setup script timed out after ${SETUP_TIMEOUT}s"
            failed+=("$kind timed out")
        else
            warn "setup: $kind setup script exited with $rc"
            failed+=("$kind exit $rc")
        fi
    done

    if [ ${#ran[@]} -eq 0 ]; then
        phase_skip
    elif [ ${#failed[@]} -gt 0 ]; then
        local IFS=,
        phase_warn "Setup scripts (failed: ${failed[*]})"
    else
        phase_done "Setup scripts (${ran[*]})"
    fi
}
