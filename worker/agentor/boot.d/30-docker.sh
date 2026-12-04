# Docker-in-Docker (opt-in per environment: ENVIRONMENT.dockerEnabled; the
# orchestrator then runs the container privileged with a volume at
# /var/lib/docker). Starts dockerd (overlay2 on that volume), waits until its
# API answers — AGENTOR_DOCKER_TIMEOUT seconds at most (default 180, 0 = no
# limit): with many containers to restore that takes minutes, and the setup and
# init scripts that follow usually need Docker — and logs in to the container
# registry of every authenticated git provider (ghcr.io, registry.gitlab.com).
PHASE_ID=docker
PHASE_LABEL="Docker daemon"
DOCKER_TIMEOUT=$(tunable_int AGENTOR_DOCKER_TIMEOUT 180)
# The wait plus the registry logins (20 s each, at most two registries).
PHASE_TIMEOUT=$(( DOCKER_TIMEOUT ? DOCKER_TIMEOUT + 60 : 0 ))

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

    local started=$SECONDS
    if ! wait_for_docker_api /var/run/docker.sock "$DOCKER_TIMEOUT"; then
        warn "dind: dockerd did not answer within ${DOCKER_TIMEOUT}s (see $AGENTOR_LOG_DIR/dockerd.log; AGENTOR_DOCKER_TIMEOUT raises the limit)"
        phase_warn "Docker daemon (not ready)"
        return 0
    fi
    log "dind: dockerd answers after $(( SECONDS - started ))s"

    local id token_var registry
    while IFS=$'\t' read -r id _ _ token_var; do
        registry=$(git_provider_field "$id" containerRegistry)
        [ -n "$registry" ] || continue
        if env_value "$token_var" | timeout 20 docker login "$registry" -u oauth2 --password-stdin > /dev/null 2>&1; then
            log "dind: logged in to $registry"
        else
            warn "dind: $registry login failed, continuing"
        fi
    done < <(git_authed_providers)
    log "dind: dockerd ready"
    phase_done
}
