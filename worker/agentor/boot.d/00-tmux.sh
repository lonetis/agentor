# tmux session `main` with window 0 `main` showing the animated loading screen
# until the launch phase replaces it with the init window.
PHASE_ID=tmux
PHASE_LABEL="Terminal session"
PHASE_TIMEOUT=15
PHASE_CRITICAL=yes
PHASE_KIND=hidden

phase_run() {
    if tmux has-session -t main 2>/dev/null; then
        log "tmux session main already exists"
        return 0
    fi
    # The tmux server keeps the environment it starts with as its global
    # environment (every window inherits it) — keep the runner's internals out.
    # Without the load guard AGENTOR_ENV_LOADED, every shell a window starts
    # (login shells, init windows via BASH_ENV) loads /run/agentor/env.sh, so
    # values tmux cannot hold (over ~16 KB) and everything later phases export
    # reach tmux shells too.
    env -u PHASE_ID -u PHASE_LABEL -u PHASE_RESULT_FILE -u AGENTOR_BOOT_MS -u AGENTOR_ENV_LOADED \
        tmux -f "$AGENTOR_HOME/tmux.conf" new-session -d -s main -n main -c /workspace \
        "bash $AGENTOR_HOME/loading-screen.sh" || return 1
    # tmux.conf forces base-index 0, so the session's first window is 0 — the
    # index the boot, `agentor init`, the dashboard and Rex address it by. Should
    # a user's ~/.tmux.conf still move it (e.g. with a hook), move it back.
    local first
    first=$(tmux list-windows -t main: -F '#{window_index}' 2>/dev/null | head -n 1)
    if [ -n "$first" ] && [ "$first" != 0 ]; then
        warn "tmux created the main window as index $first (~/.tmux.conf?) — moving it to 0"
        tmux move-window -s "main:$first" -t main:0 || return 1
    fi
    # Window 0 must never disappear: keep the pane if the loading screen dies
    # (the launch phase respawns it) and never rename it automatically.
    tmux set-option -w -t main:0 automatic-rename off
    tmux set-option -w -t main:0 remain-on-exit on
    log "tmux session main ready"
}
