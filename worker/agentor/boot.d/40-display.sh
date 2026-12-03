# Virtual desktop: Xvfb on :99 (1920x1080) + fluxbox + x11vnc (localhost:5900)
# + websockify/noVNC on 127.0.0.1:6081, published on 6080 (the dashboard's
# Desktop pane) through the service gate, which admits only requests carrying
# this worker's token: noVNC and x11vnc have no authentication, and every
# worker shares the Docker network. The desktop screenshot / input API (maim,
# xdotool) uses the same display.
PHASE_ID=display
PHASE_LABEL="Display stack"
PHASE_TIMEOUT=30

phase_run() {
    # Stale state from the previous run (lock files survive a restart).
    sudo rm -f /tmp/.X99-lock
    sudo rm -rf /tmp/.X11-unix
    sudo mkdir -p /tmp/.X11-unix && sudo chmod 1777 /tmp/.X11-unix
    pkill -f Xvfb 2>/dev/null || true
    pkill -f x11vnc 2>/dev/null || true
    pkill -f fluxbox 2>/dev/null || true
    pkill -f websockify 2>/dev/null || true
    pkill -f 'service-gate 6080 ' 2>/dev/null || true

    svc_start xvfb Xvfb :99 -screen 0 1920x1080x24 -ac
    wait_for_file /tmp/.X11-unix/X99 || warn "display: Xvfb socket did not appear within 5s"
    xrdb -merge "$AGENT_HOME/.Xresources" 2>/dev/null || true
    svc_start fluxbox fluxbox
    svc_start x11vnc x11vnc -display :99 -localhost -nopw -shared -forever -rfbport 5900 -cursor most -xkb -noxdamage
    wait_for_port 5900 || warn "display: x11vnc (5900) not listening"
    svc_start websockify websockify --web /usr/share/novnc/ 127.0.0.1:6081 localhost:5900
    svc_start desktop-gate "$AGENTOR_HOME/bin/service-gate" 6080 6081
    # The browser talks to noVNC through the gate on 6080: only that makes the
    # Desktop pane work.
    if wait_for_port 6081 && wait_for_port 6080; then
        log "display: ready"
        phase_done
    else
        warn "display: noVNC not ready (websockify on 6081 / service gate on 6080; see $AGENTOR_LOG_DIR/websockify.log, desktop-gate.log)"
        phase_warn "Display stack (noVNC not ready)"
    fi
}
