# VS Code in the browser: code-server on 127.0.0.1:8444 (no auth of its own),
# opening /workspace, published on 8443 through the service gate, which admits
# only requests carrying this worker's token — the dashboard's editor proxy
# adds it after checking the session and worker ownership. Without the gate any
# other worker on the shared Docker network could open a terminal here.
PHASE_ID=editor
PHASE_LABEL="Code editor"
PHASE_TIMEOUT=30

phase_run() {
    pkill -f 'service-gate 8443 ' 2>/dev/null || true
    svc_start code-server code-server --auth none --bind-addr 127.0.0.1:8444 --disable-telemetry /workspace
    svc_start editor-gate "$AGENTOR_HOME/bin/service-gate" 8443 8444
    if wait_for_port 8444 300 && wait_for_port 8443; then
        log "editor: code-server ready"
        phase_done
    else
        warn "editor: code-server not ready (code-server on 8444 / service gate on 8443 after 15s; see $AGENTOR_LOG_DIR/code-server.log, editor-gate.log)"
        phase_warn "Code editor (not ready)"
    fi
}
