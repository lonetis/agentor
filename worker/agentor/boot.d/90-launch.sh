# Launch (after READY): replace the loading screen in window 0 with the init
# window and, when both the environment and the worker have an init script,
# start the worker's in window `init` (lib/init.sh describes the rules).
PHASE_ID=launch
PHASE_LABEL="Launch"
PHASE_TIMEOUT=30
PHASE_KIND=final

phase_run() {
    . "$AGENTOR_HOME/lib/init.sh"

    local kind0 env_script worker_script
    kind0=$(init_window0_kind)
    init_tag_window main:0 "$kind0" || warn "launch: could not tag window 0"
    if ! init_respawn main:0 "$kind0"; then
        warn "launch: could not start the $kind0 init window — falling back to a shell"
        tmux respawn-pane -k -t main:0 -c /workspace bash || return 1
    fi
    log "launch: window 0 runs ${kind0/shell/a shell}"

    env_script=$(init_script_for environment)
    worker_script=$(init_script_for worker)
    if has_content "$env_script" && has_content "$worker_script"; then
        if init_new_window init worker 1 > /dev/null; then
            log "launch: worker init script runs in window 'init'"
        else
            warn "launch: could not create the worker init window"
            phase_warn "Launch (worker init window failed)"
        fi
    fi
}
