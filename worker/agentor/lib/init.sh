#!/bin/bash
# Init windows (spec: tmux session `main`, window 0 named `main`). Source after
# common.sh. Used by the launch boot phase and `agentor init restart`.
#
#   - window 0 runs the environment's initScript if it has one, else the
#     worker's initScript, else a plain shell
#   - when both are set, the worker's runs in its own window `init` (index 1)
#   - every init window carries the window option @agentor-init
#     (environment | worker, or `shell` on window 0 when there is no script)
#     and its own pane-died hook, which respawns a clean bash — the init script
#     itself is never re-run automatically, and window 0 can never disappear
#     (the healthcheck and every attach need it)
#   - the scripts are read from the live settings (/run/agentor/settings.json)
#     by bin/init-window when the window starts

INIT_SESSION=main
INIT_HOOK='respawn-pane -k -c /workspace bash'

init_script_for() { settings_get ".$1.initScript"; }

# Mark a window as an init window, keep its pane after the process exits and
# respawn a shell there. The hook is a WINDOW hook on purpose: tmux 3.4 does not
# run a session-level pane-died hook for a pane in a window that is not the
# session's current one (verified — window `init` stayed dead), and a window
# hook fires exactly once whichever session (main, the dashboard's grouped
# `ws-*` sessions, Rex's link-window sessions) tmux picks for the event.
init_tag_window() {
    local target=$1 kind=$2
    tmux set-option -w -t "$target" remain-on-exit on \
        && tmux set-option -w -t "$target" automatic-rename off \
        && tmux set-option -w -t "$target" @agentor-init "$kind" \
        && tmux set-hook -w -t "$target" pane-died "$INIT_HOOK"
}

# (Re)start an init window's process. Usage: init_respawn <target> <kind>
init_respawn() {
    tmux respawn-pane -k -t "$1" -c /workspace "$AGENTOR_HOME/bin/init-window $2"
}

# Window id (@N) of the window tagged with <kind>, empty when there is none.
init_find_window() {
    tmux list-windows -t "$INIT_SESSION:" -F '#{window_id} #{@agentor-init}' 2>/dev/null \
        | awk -v k="$1" '$2 == k { print $1; exit }'
}

# Create a detached init window. It starts on a placeholder so the options are
# set before the script runs (a script that exits at once would otherwise take
# the window with it). Prints the window id. Usage: init_new_window <name> <kind> [index]
init_new_window() {
    local name=$1 kind=$2 index=${3:-} wid
    if [ -n "$index" ]; then
        wid=$(tmux new-window -d -P -F '#{window_id}' -t "$INIT_SESSION:$index" -n "$name" -c /workspace 'sleep infinity' 2>/dev/null)
    fi
    [ -n "$wid" ] || wid=$(tmux new-window -d -P -F '#{window_id}' -t "$INIT_SESSION:" -n "$name" -c /workspace 'sleep infinity') || return 1
    init_tag_window "$wid" "$kind" && init_respawn "$wid" "$kind" || return 1
    echo "$wid"
}

# True when the window's pane is dead or a shell with nothing running in it
# (no foreground program and no child processes, background jobs included) —
# i.e. respawning it cannot kill anything the user started there.
init_window_idle() {
    local dead pid cmd
    read -r dead pid cmd < <(tmux display-message -p -t "$1" '#{pane_dead} #{pane_pid} #{pane_current_command}' 2> /dev/null) \
        || return 1
    [ "$dead" = 1 ] && return 0
    case $cmd in
        bash | sh | dash | zsh | fish) ;;
        *) return 1 ;;
    esac
    [ -n "$pid" ] && ! pgrep -P "$pid" > /dev/null 2>&1
}

# Kind window 0 runs, from the current settings.
init_window0_kind() {
    if has_content "$(init_script_for environment)"; then echo environment
    elif has_content "$(init_script_for worker)"; then echo worker
    else echo shell
    fi
}
