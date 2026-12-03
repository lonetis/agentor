# shellcheck shell=bash
# Shared helpers of the Rex gateway scripts (sourced, never executed).
#
# The gateway is the `agentor-rex` container: the worker image run as root with
# /opt/agentor/rex-gateway/entrypoint.sh as entrypoint. It hosts one Unix account
# per Agentor user that enabled Rex (named after the user's Agentor username);
# each account runs its own Rex server, which the user's Rex app reaches with
# `ssh://<user>@<host>:<port>` (SSH access on) and/or over the user's own
# tailnet (Tailscale access on: the server joins it with Rex's built-in
# Tailscale as device `<hostname>`).
#
# Everything that must survive a container recreate lives in the volume mounted
# at $REXGW_DATA (/var/lib/agentor-rex): sshd host keys, user homes and the user
# registry (users.json). /etc/passwd is part of the container layer, so the
# accounts are re-created from the registry on every start.

REXGW_DIR=/opt/agentor/rex-gateway
REXGW_DATA=${AGENTOR_REX_DATA_DIR:-/var/lib/agentor-rex}
REXGW_HOME_ROOT=$REXGW_DATA/home
REXGW_REGISTRY=$REXGW_DATA/users.json
REXGW_LOCK=$REXGW_DATA/.lock
REXGW_HOSTKEY_DIR=$REXGW_DATA/ssh
# "<port> <ipv4>…" the egress rules last allowed (written by `egress`). In the
# container layer, not the volume: it survives a restart (whose fresh network
# namespace has no rules) but not a recreate (when the orchestrator pushes the
# address again).
REXGW_EGRESS_STATE=/run/agentor-rex-egress
REXGW_GROUP=agentor-rex
# Supplementary group of the accounts whose user turned SSH access on: sshd
# only admits its members (AllowGroups), so an account that is reached over
# Tailscale only has no SSH login at all.
REXGW_SSH_GROUP=agentor-rex-ssh
# Fixed ids so file ownership in the volume stays valid across recreates. They
# sit far above the image's own accounts (agent = 1000).
REXGW_GID=${AGENTOR_REX_GID:-20000}
REXGW_SSH_GID=${AGENTOR_REX_SSH_GID:-19999}
REXGW_UID_MIN=${AGENTOR_REX_UID_MIN:-20001}
REXGW_UID_MAX=${AGENTOR_REX_UID_MAX:-29999}
REXGW_SHELL=$REXGW_DIR/agentor-rex-shell
REXGW_REX=${AGENTOR_REX_BIN:-/usr/local/bin/rex}
REXGW_USERNAME_RE='^[a-z][a-z0-9_-]{0,30}$'
# Flags of every per-user Rex server. --restore=false: the gateway rebuilds all
# sessions from Agentor state, and restored tabs would come back as plain login
# shells, which agentor-rex-shell would turn into new tmux windows. The limits
# are lifted because the orchestrator, not the user, decides how many sessions
# (workers) and windows (tmux windows) exist.
REXGW_SERVER_FLAGS=(--restore=false --max-sessions 0 --max-windows 0 --max-blocks 0)
# A Tailscale device name: one DNS label (what `rex server tailscale rename`
# accepts).
REXGW_TS_HOSTNAME_RE='^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$'

rexgw_log() { printf '[rex-gateway] %s\n' "$*" >&2; }

# Prints a JSON error object on stdout (the orchestrator parses stdout) plus a
# human-readable line on stderr, then exits with $1.
rexgw_fail() {
    local code=$1; shift
    rexgw_log "error: $*"
    jq -nc --arg e "$*" '{ok:false, error:$e}'
    exit "$code"
}

rexgw_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

rexgw_valid_username() { [[ $1 =~ $REXGW_USERNAME_RE ]]; }

rexgw_home() { printf '%s/%s' "$REXGW_HOME_ROOT" "$1"; }

# The socket of a user's Rex server. Rex puts a personal server's socket in
# $REX_RUNTIME_DIR when set (verified); the gateway always sets it to Rex's own
# default for Linux machines without /run/user, so the socket is the same for
# the server, `rex-as`, ssh sessions (agentor-rex-shell) and Rex terminals.
rexgw_runtime_dir() { printf '%s/.local/state/rex/run' "$(rexgw_home "$1")"; }
rexgw_socket() { printf '%s/server.sock' "$(rexgw_runtime_dir "$1")"; }

# ---------------------------------------------------------------- registry --

# Serializes registry and account changes (ensure-user, remove-user, start-up
# restore). Usage: rexgw_with_lock <command…>
rexgw_with_lock() {
    (
        flock -w 60 9 || { rexgw_log "could not acquire $REXGW_LOCK"; exit 75; }
        "$@"
    ) 9>>"$REXGW_LOCK"
}

rexgw_registry_init() {
    if [ ! -s "$REXGW_REGISTRY" ]; then
        printf '{"version":1,"users":{}}\n' >"$REXGW_REGISTRY.tmp"
        chmod 0600 "$REXGW_REGISTRY.tmp"
        mv -f "$REXGW_REGISTRY.tmp" "$REXGW_REGISTRY"
    elif ! jq -e '.users | type == "object"' "$REXGW_REGISTRY" >/dev/null 2>&1; then
        # Never silently drop users: keep the broken file for inspection.
        local broken
        broken="$REXGW_REGISTRY.corrupt-$(date -u +%Y%m%dT%H%M%SZ)"
        mv -f "$REXGW_REGISTRY" "$broken"
        rexgw_log "users.json was unreadable — moved to $broken and started an empty registry"
        rexgw_registry_init
    fi
}

# Applies a jq filter to the registry atomically. Usage: rexgw_registry_update <filter> [jq args…]
rexgw_registry_update() {
    local filter=$1; shift
    jq "$@" "$filter" "$REXGW_REGISTRY" >"$REXGW_REGISTRY.tmp" &&
        chmod 0600 "$REXGW_REGISTRY.tmp" &&
        mv -f "$REXGW_REGISTRY.tmp" "$REXGW_REGISTRY"
}

rexgw_registry_users() { jq -r '.users | keys[]' "$REXGW_REGISTRY" 2>/dev/null; }

rexgw_registry_uid() { jq -r --arg u "$1" '.users[$u].uid // empty' "$REXGW_REGISTRY" 2>/dev/null; }

# Whether the user turned SSH access on. Entries written before the setting
# existed had SSH (the only way in back then).
rexgw_registry_ssh() { [ "$(jq -r --arg u "$1" '.users[$u].ssh // true' "$REXGW_REGISTRY" 2>/dev/null)" = true ]; }

# "<hostname> <control url>" when the user turned Tailscale access on, else
# nothing.
rexgw_registry_tailscale() {
    jq -r --arg u "$1" '.users[$u].tailscale // empty | select(.enabled == true)
        | "\(.hostname // "") \(.controlUrl // "")"' "$REXGW_REGISTRY" 2>/dev/null
}

# uids of the accounts with Tailscale access on (their Rex server needs the
# internet, see rexgw_apply_egress).
rexgw_registry_internet_uids() {
    jq -r '.users[] | select(.tailscale.enabled == true) | .uid' "$REXGW_REGISTRY" 2>/dev/null
}

# Lowest uid in the gateway range that neither the registry nor /etc/passwd uses.
rexgw_allocate_uid() {
    local uid used
    used=$(jq -r '.users[].uid' "$REXGW_REGISTRY")
    for ((uid = REXGW_UID_MIN; uid <= REXGW_UID_MAX; uid++)); do
        grep -qx "$uid" <<<"$used" && continue
        getent passwd "$uid" >/dev/null && continue
        printf '%s' "$uid"
        return 0
    done
    return 1
}

# ---------------------------------------------------------------- accounts --

rexgw_ensure_group() {
    if ! getent group "$REXGW_GROUP" >/dev/null; then
        groupadd -g "$REXGW_GID" "$REXGW_GROUP" || return 1
    fi
    if ! getent group "$REXGW_SSH_GROUP" >/dev/null; then
        groupadd -g "$REXGW_SSH_GID" "$REXGW_SSH_GROUP" || return 1
    fi
}

rexgw_register_shell() {
    grep -qxF "$REXGW_SHELL" /etc/shells 2>/dev/null || printf '%s\n' "$REXGW_SHELL" >>/etc/shells
}

# Creates or repairs the Unix account and its home. Usage: rexgw_ensure_account <user> <uid>
rexgw_ensure_account() {
    local user=$1 uid=$2 home cur
    home=$(rexgw_home "$user")
    if getent passwd "$user" >/dev/null; then
        cur=$(id -u "$user")
        if [ "$cur" != "$uid" ]; then
            rexgw_log "account $user exists with uid $cur, but the registry says $uid"
            return 1
        fi
        usermod -g "$REXGW_GROUP" -d "$home" -s "$REXGW_SHELL" -p '*' "$user" || return 1
    else
        # -l: no lastlog/faillog entry (a sparse multi-GB file with high uids).
        # Password '*' = no usable password; '!' would make sshd treat the
        # account as locked and refuse even public-key logins.
        useradd -l -M -N -u "$uid" -g "$REXGW_GROUP" -d "$home" -s "$REXGW_SHELL" \
            -p '*' -c 'Agentor Rex user' "$user" || return 1
    fi
    # SSH logins only for accounts whose user turned SSH access on.
    if rexgw_registry_ssh "$user"; then
        usermod -G "$REXGW_SSH_GROUP" "$user" || return 1
    else
        usermod -G '' "$user" || return 1
    fi
    # The home's parent is root-owned and closed to users, so the home itself
    # cannot be swapped for a symlink. Never chown -R a user-controlled tree.
    if [ ! -d "$home" ]; then
        install -d -m 0700 -o "$uid" -g "$REXGW_GID" "$home" || return 1
    else
        chown "$uid:$REXGW_GID" "$home" && chmod 0700 "$home" || return 1
    fi
}

# Replaces the current shell with a command run as a gateway user, with the
# clean environment every Rex process of that user gets (HOME, XDG_*,
# REX_RUNTIME_DIR, REX_AUTOSTART=0). Usage: rexgw_exec_as_user <user> <command…>
rexgw_exec_as_user() {
    local user=$1; shift
    local home uid
    home=$(rexgw_home "$user")
    uid=$(id -u "$user") || return 1
    cd "$home" 2>/dev/null || cd /
    # Never hand the registry lock (fd 9, see rexgw_with_lock) to user
    # processes: a detached Rex server would hold it for its whole lifetime
    # and block every later ensure-user/remove-user.
    exec 9>&-
    exec setpriv --reuid="$uid" --regid="$REXGW_GID" --init-groups -- \
        env -i \
        HOME="$home" USER="$user" LOGNAME="$user" SHELL="$REXGW_SHELL" \
        PATH=/usr/local/bin:/usr/bin:/bin \
        LANG=C.UTF-8 \
        XDG_CONFIG_HOME="$home/.config" XDG_STATE_HOME="$home/.local/state" \
        XDG_DATA_HOME="$home/.local/share" XDG_CACHE_HOME="$home/.cache" \
        REX_RUNTIME_DIR="$(rexgw_runtime_dir "$user")" REX_AUTOSTART=0 \
        ${TERM:+TERM="$TERM"} \
        "$@"
}

# Same, in a subshell (returns the command's exit code).
rexgw_as_user() { (rexgw_exec_as_user "$@"); }

# Deletes a gateway account: locks it (no new ssh logins: sshd refuses a '!'
# password even for keys), stops its Rex server, kills its processes, deletes
# the Unix account, its home and its files in the shared temp directories (a
# later account may get the same uid). Run under the lock. Returns 1 when the
# account could not be deleted — the caller keeps the registry entry, so a
# retry finds the account again.
# Usage: rexgw_delete_account <user> <uid>
rexgw_delete_account() {
    local user=$1 uid=$2 home i
    home=$(rexgw_home "$user")
    if getent passwd "$user" >/dev/null && [ "$(id -u "$user")" = "$uid" ]; then
        usermod -p '!' "$user" 2>/dev/null
        rexgw_stop_server "$user"
        pkill -TERM -U "$uid" 2>/dev/null
        for ((i = 0; i < 10; i++)); do
            pgrep -U "$uid" >/dev/null 2>&1 || break
            sleep 0.2
        done
        # userdel refuses while any process of the uid is still listed in /proc
        # (one being reaped, or an ssh session that started a moment ago), so
        # kill until none is left before deleting.
        for ((i = 0; i < 25; i++)); do
            pkill -KILL -U "$uid" 2>/dev/null
            if ! pgrep -U "$uid" >/dev/null 2>&1 && userdel "$user" 2>/dev/null; then
                break
            fi
            sleep 0.2
        done
        if getent passwd "$user" >/dev/null; then
            rexgw_log "could not delete the account $user: $(pgrep -U "$uid" -l 2>/dev/null | head -5 | tr '\n' ' ')"
            return 1
        fi
    fi
    # rm -rf never follows symlinks, and the home's parent is root-owned.
    [ -n "$home" ] && [ "$home" != "$REXGW_HOME_ROOT/" ] && rm -rf -- "$home"
    find /tmp /var/tmp /dev/shm -xdev -depth -uid "$uid" -delete 2>/dev/null
    return 0
}

# --------------------------------------------------------------- egress --

# Limits the network access of every gateway account (group agentor-rex) to
# Docker's DNS (127.0.0.11) and TCP <port> at the given orchestrator IPv4
# addresses (plus public IPv4 addresses for accounts with Tailscale access on,
# see below). Everything else is rejected: other hosts on agentor-rex-net, the
# Docker host behind the bridge gateway (and every service it publishes),
# loopback services of other accounts (all accounts share one network
# namespace). The chain is replaced in one iptables-restore transaction, so no
# packet ever meets a half-built list. Returns 1 when the rules cannot be
# changed (no CAP_NET_ADMIN, no iptables).
# Usage: rexgw_apply_egress <port> [ipv4…]
rexgw_apply_egress() {
    local port=$1 ip rules
    shift
    command -v iptables-restore >/dev/null || return 1
    rules=$'*filter\n:AGENTOR_REX_EGRESS - [0:0]\n'
    rules+=$'-A AGENTOR_REX_EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN\n'
    rules+=$'-A AGENTOR_REX_EGRESS -o lo -d 127.0.0.11/32 -j RETURN\n'
    for ip in "$@"; do
        rules+="-A AGENTOR_REX_EGRESS -d $ip/32 -p tcp --dport $port -j RETURN"$'\n'
    done
    # Accounts with Tailscale access on: their Rex server is a tailnet device
    # (Tailscale's control plane, DERP relays and direct UDP paths to peers,
    # all on public addresses), so they may reach the internet — never a
    # private, shared or reserved range (the Docker host, other containers,
    # the LAN). Their shells share the uid, so they get the same.
    rules+=$':AGENTOR_REX_PRIVATE - [0:0]\n'
    local net
    for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
        192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 \
        203.0.113.0/24 224.0.0.0/3; do
        rules+="-A AGENTOR_REX_PRIVATE -d $net -j REJECT"$'\n'
    done
    rules+=$'-A AGENTOR_REX_PRIVATE -j RETURN\n'
    local uid
    for uid in $(rexgw_registry_internet_uids); do
        [[ $uid =~ ^[0-9]+$ ]] || continue
        rules+="-A AGENTOR_REX_EGRESS -m owner --uid-owner $uid -j AGENTOR_REX_PRIVATE"$'\n'
        rules+="-A AGENTOR_REX_EGRESS -m owner --uid-owner $uid -j RETURN"$'\n'
    done
    rules+=$'-A AGENTOR_REX_EGRESS -p tcp -j REJECT --reject-with tcp-reset\n'
    rules+=$'-A AGENTOR_REX_EGRESS -j REJECT\nCOMMIT\n'
    iptables-restore --noflush <<<"$rules" || return 1
    iptables -w -C OUTPUT -m owner --gid-owner "$REXGW_GID" -j AGENTOR_REX_EGRESS 2>/dev/null ||
        iptables -w -I OUTPUT 1 -m owner --gid-owner "$REXGW_GID" -j AGENTOR_REX_EGRESS || return 1
    # IPv6: nothing but replies (Docker's DNS and the orchestrator are IPv4).
    if command -v ip6tables-restore >/dev/null &&
        ip6tables-restore --noflush <<<$'*filter\n:AGENTOR_REX_EGRESS - [0:0]\n-A AGENTOR_REX_EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN\n-A AGENTOR_REX_EGRESS -j REJECT\nCOMMIT\n' 2>/dev/null; then
        ip6tables -w -C OUTPUT -m owner --gid-owner "$REXGW_GID" -j AGENTOR_REX_EGRESS 2>/dev/null ||
            ip6tables -w -I OUTPUT 1 -m owner --gid-owner "$REXGW_GID" -j AGENTOR_REX_EGRESS
    fi
    return 0
}

# Re-applies the egress rules with the last orchestrator address (after a
# change of the accounts with Tailscale access). No-op when egress is
# unrestricted or no address was pushed yet. Run under the lock.
rexgw_reapply_egress() {
    local port ips
    [ "${AGENTOR_REX_EGRESS:-local}" = any ] && return 0
    [ -s "$REXGW_EGRESS_STATE" ] || return 0
    read -r port ips <"$REXGW_EGRESS_STATE"
    # shellcheck disable=SC2086 # one argument per address
    rexgw_apply_egress "$port" $ips
}

# ------------------------------------------------------------- rex server --

# The flags a user's Rex server starts with, one per line: the gateway's own
# (REXGW_SERVER_FLAGS) plus built-in Tailscale when the user turned Tailscale
# access on. `rex server tailscale on|off` changes a running server; these
# flags make a restarted one come back the same way.
rexgw_server_flags() {
    local hostname control
    printf '%s\n' "${REXGW_SERVER_FLAGS[@]}"
    read -r hostname control <<<"$(rexgw_registry_tailscale "$1")"
    if [ -n "$hostname" ] && [[ $hostname =~ $REXGW_TS_HOSTNAME_RE ]]; then
        printf '%s\n' --tailscale --tailscale-hostname "$hostname"
        [ -z "$control" ] || printf '%s\n' --tailscale-control-url "$control"
    fi
}

rexgw_server_running() {
    rexgw_as_user "$1" "$REXGW_REX" server status --json >/dev/null 2>&1
}

# Starts the user's persistent Rex server unless one runs. `rex server start`
# is idempotent and detaches the server (it survives the docker exec that ran
# it; its log is `rex server logs`). Prints "running" or "started"; returns 1
# when the server is still unreachable afterwards.
rexgw_start_server() {
    local user=$1 i out
    if rexgw_server_running "$user"; then
        printf 'running'
        return 0
    fi
    rexgw_as_user "$user" mkdir -p -m 0700 "$(rexgw_runtime_dir "$user")" >/dev/null 2>&1
    local flags=()
    mapfile -t flags < <(rexgw_server_flags "$user")
    if ! out=$(rexgw_as_user "$user" "$REXGW_REX" server start "${flags[@]}" 2>&1 </dev/null); then
        rexgw_log "rex server start for $user failed: $out"
    fi
    for ((i = 0; i < 50; i++)); do
        if rexgw_server_running "$user"; then
            printf 'started'
            return 0
        fi
        sleep 0.1
    done
    return 1
}

rexgw_stop_server() {
    rexgw_as_user "$1" "$REXGW_REX" server stop >/dev/null 2>&1 || true
}
