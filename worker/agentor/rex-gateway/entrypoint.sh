#!/bin/bash
# Entrypoint of the Agentor Rex gateway (container agentor-rex: worker image,
# User root, this script as entrypoint, volume agentor-rex-data at
# /var/lib/agentor-rex). Prepares sshd, re-creates the gateway accounts listed
# in the registry (/etc/passwd does not survive a recreate), restarts their Rex
# servers, starts a watchdog that restarts crashed servers, then runs sshd in
# the foreground with its log on stderr (container log).
#
# Environment:
#   AGENTOR_REX_WATCHDOG_INTERVAL  seconds between Rex server checks (default 15, 0 = off)
#   AGENTOR_REX_SSHD_PORT          sshd port inside the container (default 22)
#   AGENTOR_REX_EGRESS             local (default): gateway accounts may only reach
#                                  Docker's DNS and the orchestrator (needs
#                                  CAP_NET_ADMIN, else a warning); any: no limit
#   AGENTOR_REX_ORCHESTRATOR_PORT  the orchestrator's HTTP port for the egress
#                                  rules until it pushes its address (default 3000)
set -uo pipefail

# shellcheck source=lib.sh
. /opt/agentor/rex-gateway/lib.sh

[ "$(id -u)" = 0 ] || { rexgw_log "the gateway must run as root (User: root)"; exit 1; }

# One stream for the container log: sshd (-e) and these scripts log to stderr,
# and Agentor's log collector would tag every stderr line of a non-TTY
# container as an error.
exec 2>&1

# Users never inherit the worker image's environment (PATH with agent's
# ~/.local/bin, DISPLAY, …): every user process is started with env -i.
umask 022
cd /

rexgw_log "starting — $({ "$REXGW_REX" version 2>/dev/null || echo 'rex missing'; } | head -1), $(/usr/sbin/sshd -V 2>&1 | head -1)"

install -d -m 0755 -o root -g root "$REXGW_DATA"
install -d -m 0711 -o root -g root "$REXGW_HOME_ROOT"
install -d -m 0700 -o root -g root "$REXGW_HOSTKEY_DIR"
install -d -m 0755 /run/sshd   # sshd privilege separation directory
touch "$REXGW_LOCK" && chmod 0600 "$REXGW_LOCK"

# Host keys are generated once and kept in the volume, so a recreated gateway
# (image update) keeps its identity and Rex clients never see a host key change.
for type in ed25519 ecdsa rsa; do
    key="$REXGW_HOSTKEY_DIR/ssh_host_${type}_key"
    if [ ! -s "$key" ]; then
        rm -f "$key" "$key.pub"
        if ssh-keygen -q -t "$type" -N '' -C "agentor-rex" -f "$key"; then
            rexgw_log "generated $type host key: $(ssh-keygen -lf "$key.pub" | awk '{print $2}')"
        else
            rexgw_log "could not generate the $type host key"
        fi
    fi
    [ -f "$key" ] && chmod 0600 "$key"
done

rexgw_ensure_group
rexgw_register_shell

# Gateway accounts are full shells (and Rex clients can dial host:port through
# their server's tunnel blocks), so limit where their traffic may go: Docker's
# DNS and the orchestrator's HTTP port — not the rest of agentor-rex-net, not
# the Docker host behind the bridge gateway, not another account's loopback
# services (see rexgw_apply_egress). The orchestrator pushes its address with
# `egress` (it changes when the orchestrator container is recreated); until
# then, the addresses `agentor-orchestrator` resolves to. A restart re-applies
# the last pushed address. Needs CAP_NET_ADMIN; without it the gateway still
# works, unrestricted.
restrict_egress() {
    local mode=${AGENTOR_REX_EGRESS:-local} port ips
    if [ "$mode" = any ]; then
        rexgw_log "egress of gateway accounts is unrestricted (AGENTOR_REX_EGRESS=any)"
        return 0
    fi
    if [ -s "$REXGW_EGRESS_STATE" ]; then
        read -r port ips <"$REXGW_EGRESS_STATE"
    else
        port=${AGENTOR_REX_ORCHESTRATOR_PORT:-3000}
        ips=$(getent ahostsv4 agentor-orchestrator 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
        ips=${ips% }
    fi
    # shellcheck disable=SC2086 # one argument per address
    if ! rexgw_apply_egress "$port" $ips; then
        rexgw_log "warning: cannot change iptables (no CAP_NET_ADMIN?) — egress of gateway accounts is NOT restricted"
        return 0
    fi
    rexgw_log "egress of gateway accounts limited to Docker's DNS and ${ips:-no orchestrator address yet} (port $port)"
}
rexgw_with_lock restrict_egress

# Re-create every registered account (a restart keeps /etc/passwd, a recreate
# does not — rexgw_ensure_account handles both).
restore_accounts() {
    rexgw_registry_init
    local user uid
    for user in $(rexgw_registry_users); do
        uid=$(rexgw_registry_uid "$user")
        if ! rexgw_valid_username "$user" || [ -z "$uid" ]; then
            rexgw_log "skipping invalid registry entry '$user'"
            continue
        fi
        rexgw_ensure_account "$user" "$uid" || rexgw_log "could not restore account $user"
    done
}
rexgw_with_lock restore_accounts

# Servers start outside the lock: they need no registry changes, and a slow
# start must not hold up ensure-user calls from the orchestrator.
for user in $(rexgw_registry_users); do
    getent passwd "$user" >/dev/null || continue
    if state=$(rexgw_start_server "$user"); then
        rexgw_log "rex server for $user: $state"
    else
        rexgw_log "rex server for $user did not come up"
    fi
done

# Watchdog: `rex server start` detaches its server, so nothing restarts it
# when it dies. The check runs under the shared lock so it never races a
# remove-user that is deleting the account.
watchdog() {
    local interval=$1 user
    while sleep "$interval"; do
        for user in $(rexgw_registry_users); do
            (
                flock -s -w 30 9 || exit 0
                [ -n "$(rexgw_registry_uid "$user")" ] || exit 0
                getent passwd "$user" >/dev/null || exit 0
                rexgw_server_running "$user" && exit 0
                rexgw_log "rex server for $user is not running — restarting"
                rexgw_start_server "$user" >/dev/null || rexgw_log "rex server for $user did not come up"
            ) 9>>"$REXGW_LOCK"
        done
    done
}
interval=${AGENTOR_REX_WATCHDOG_INTERVAL:-15}
if [[ $interval =~ ^[0-9]+$ ]] && [ "$interval" -gt 0 ]; then
    watchdog "$interval" &
fi

# sshd re-executes itself per connection and insists on an absolute path.
SSHD=/usr/sbin/sshd
sshd_args=(-D -e -f "$REXGW_DIR/sshd_config")
if [ -n "${AGENTOR_REX_SSHD_PORT:-}" ]; then
    sshd_args+=(-p "$AGENTOR_REX_SSHD_PORT")
fi
if ! "$SSHD" -t "${sshd_args[@]:2}"; then
    rexgw_log "sshd rejected its configuration"
    exit 1
fi
rexgw_log "sshd listening on port ${AGENTOR_REX_SSHD_PORT:-22}"

if [ "$$" = 1 ]; then
    # No init process (the container was created without Init: true): stay
    # PID 1 so orphaned processes (detached Rex servers, ended ssh sessions)
    # are reaped, and forward stop signals to sshd.
    "$SSHD" "${sshd_args[@]}" &
    sshd_pid=$!
    trap 'kill -TERM "$sshd_pid" 2>/dev/null' TERM INT HUP
    while kill -0 "$sshd_pid" 2>/dev/null; do
        wait "$sshd_pid"
    done
    wait "$sshd_pid"
    exit $?
fi
exec "$SSHD" "${sshd_args[@]}"
