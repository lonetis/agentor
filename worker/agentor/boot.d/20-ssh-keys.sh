# SSH private keys attached to this worker → /run/agentor/ssh, ~/.ssh/config
# and git commit signing (lib/ssh-keys.sh). Runs before git and the repository
# clones so SSH remotes and signing work from the first commit.
PHASE_ID=ssh-keys
PHASE_LABEL="SSH keys"
PHASE_TIMEOUT=30

phase_run() {
    . "$AGENTOR_HOME/lib/ssh-keys.sh"
    local summary
    if ! summary=$(flock "$AGENTOR_RUN/ssh.lock" bash -c '. /opt/agentor/lib/common.sh; . /opt/agentor/lib/ssh-keys.sh; ssh_keys_sync' 2>&1); then
        warn "ssh keys: $summary"
        phase_warn "SSH keys (orchestrator unreachable)"
        return 0
    fi
    log "ssh keys: $summary"
    local n
    n=$(find "$SSH_KEYS_DIR" -maxdepth 1 -type f -name '*.pub' 2>/dev/null | wc -l)
    if [ "$n" -eq 0 ]; then
        phase_skip "SSH keys (none attached)"
    else
        phase_done "SSH keys ($n attached)"
    fi
}
