# Network firewall (ENVIRONMENT.networkMode / allowedDomains; the orchestrator
# adds NET_ADMIN for every mode but `full`). Activates after everything that
# needs the network (clones, installs) and before the setup scripts.
#   full       no restrictions
#   block-all  OUTPUT DROP — only loopback and the private ranges
#   block      OUTPUT DROP + the allowed domains (the agents' API domains)
#   package-managers / custom   dnsmasq resolves the allowed domains into an
#              ipset that iptables accepts
# The private ranges stay reachable in every mode: the orchestrator (worker-self
# API, `agentor` CLI, worker MCP) and Docker's DNS live there.
PHASE_ID=firewall
PHASE_LABEL="Network firewall"
PHASE_TIMEOUT=30

phase_run() {
    local env_json=${ENVIRONMENT:-'{}'} mode domains count
    mode=$(jq -r '.networkMode // "full"' <<< "$env_json" 2>/dev/null || echo full)
    if [ "$mode" = full ]; then
        phase_skip
        return 0
    fi
    log "firewall: start ($mode)"

    sudo iptables -P OUTPUT DROP \
        && sudo iptables -A OUTPUT -o lo -j ACCEPT \
        && sudo iptables -A OUTPUT -d 172.16.0.0/12 -j ACCEPT \
        && sudo iptables -A OUTPUT -d 10.0.0.0/8 -j ACCEPT \
        && sudo iptables -A OUTPUT -d 192.168.0.0/16 -j ACCEPT \
        && sudo iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT \
        || { err "firewall: iptables failed (does the container have NET_ADMIN?)"; return 1; }

    domains=$(jq -c '.allowedDomains // [] | map(select(type == "string" and . != ""))' <<< "$env_json" 2>/dev/null || echo '[]')
    count=$(jq 'length' <<< "$domains")

    if [ "$mode" = block-all ]; then
        log "firewall: block-all — all outbound blocked"
        phase_done "Network firewall (block-all)"
        return 0
    fi
    if [ "$mode" = block ] && [ "$count" -eq 0 ]; then
        log "firewall: block — all outbound blocked"
        phase_done "Network firewall (block)"
        return 0
    fi

    sudo ipset create allowed_ips hash:ip timeout 0 2>/dev/null || true
    local conf=/etc/dnsmasq.d/firewall.conf domain
    sudo mkdir -p /etc/dnsmasq.d
    {
        echo "# Agentor network firewall — DNS-based filtering"
        echo "no-resolv"
        echo "listen-address=127.0.0.53"
        echo "bind-interfaces"
        echo "# Forward all DNS to Docker's internal DNS resolver"
        echo "server=127.0.0.11"
        while IFS= read -r domain; do
            echo "ipset=/${domain#\*.}/allowed_ips"
        done < <(jq -r '.[]' <<< "$domains")
    } | sudo tee "$conf" > /dev/null

    sudo pkill -x dnsmasq 2>/dev/null || true
    svc_start dnsmasq sudo dnsmasq --conf-dir=/etc/dnsmasq.d --no-daemon --log-facility=/dev/null

    # Only point resolv.conf at dnsmasq once it has bound :53 — a dead resolver
    # would blackhole ALL DNS in the container.
    if wait_for_port 53; then
        echo "nameserver 127.0.0.53" | sudo tee /etc/resolv.conf > /dev/null
        sudo iptables -A OUTPUT -m set --match-set allowed_ips dst -j ACCEPT
        log "firewall: dnsmasq + ipset active — $count domains"
        phase_done "Network firewall ($count domains)"
    else
        warn "firewall: dnsmasq failed to bind :53; DNS left intact (allowed domains are NOT reachable)"
        phase_warn "Network firewall (dnsmasq failed — DNS left intact)"
    fi
}
