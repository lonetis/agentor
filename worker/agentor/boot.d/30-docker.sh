# Docker-in-Docker (opt-in per environment: ENVIRONMENT.dockerEnabled; the
# orchestrator then runs the container privileged with a volume at
# /var/lib/docker). Starts dockerd (overlay2 on that volume), waits up to 30 s
# for its socket and logs in to the container registry of every authenticated
# git provider (ghcr.io, registry.gitlab.com).
PHASE_ID=docker
PHASE_LABEL="Docker daemon"
PHASE_TIMEOUT=60

phase_run() {
    if [ "$(jq -r '.dockerEnabled // false' <<< "${ENVIRONMENT:-{\}}" 2>/dev/null)" != true ]; then
        phase_skip
        return 0
    fi
    . "$AGENTOR_HOME/lib/git.sh"

    log "dind: starting dockerd"
    sudo find /run /var/run -iname 'docker*.pid' -delete 2>/dev/null || true
    sudo find /run /var/run -path '*/containerd*' -delete 2>/dev/null || true
    sudo rm -rf /var/run/docker /var/run/docker.sock 2>/dev/null || true
    sudo mkdir -p /var/lib/docker /etc/docker
    sudo tee /etc/docker/daemon.json > /dev/null <<'DOCKERCONF'
{
    "storage-driver": "overlay2",
    "iptables": true,
    "ip-forward": true,
    "log-driver": "json-file",
    "log-opts": { "max-size": "10m", "max-file": "3" }
}
DOCKERCONF
    svc_start dockerd sudo dockerd

    if ! wait_for_file /var/run/docker.sock 600; then
        warn "dind: dockerd did not create its socket within 30s (see $AGENTOR_LOG_DIR/dockerd.log)"
        phase_warn "Docker daemon (failed to start)"
        return 0
    fi

    local id token_var registry
    while IFS=$'\t' read -r id _ _ token_var; do
        registry=$(git_provider_field "$id" containerRegistry)
        [ -n "$registry" ] || continue
        if env_value "$token_var" | docker login "$registry" -u oauth2 --password-stdin > /dev/null 2>&1; then
            log "dind: logged in to $registry"
        else
            warn "dind: $registry login failed, continuing"
        fi
    done < <(git_authed_providers)
    log "dind: dockerd ready"
    phase_done
}
