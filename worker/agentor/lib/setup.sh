#!/bin/bash
# Setup scripts: the environment's setupScript, then the worker's, each run on
# every container start (boot phase "setup", after the firewall) and by
# `agentor setup run`. Source after common.sh.
#
# Each runs through bin/run-script: from memory, no stdin (a prompt can never
# hang the boot — use -y / non-interactive flags), killed after
# AGENTOR_SETUP_TIMEOUT seconds (default 1800, 0 = no limit), cwd /workspace, output
# prefixed "[setup:<kind>] " on the container log and appended to
# /var/log/agentor/setup-<kind>.log.

SETUP_KINDS=(environment worker)

setup_script_for() { settings_get ".$1.setupScript"; }

# Usage: run_setup_script <environment|worker>
# Returns the script's exit status (124 = timed out); 0 when there is no script.
run_setup_script() {
    local kind=$1 script
    script=$(setup_script_for "$kind")
    has_content "$script" || return 0
    rotate_log "$AGENTOR_LOG_DIR/setup-$kind.log" 5242880
    printf '%s' "$script" | "$AGENTOR_HOME/bin/run-script" \
        --no-tty \
        --timeout "$(tunable_int AGENTOR_SETUP_TIMEOUT 1800)" \
        --log "$AGENTOR_LOG_DIR/setup-$kind.log" \
        --prefix "[setup:$kind] " \
        --cwd /workspace \
        --name "setup-$kind"
}
