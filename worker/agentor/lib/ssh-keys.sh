#!/bin/bash
# SSH private keys the user attached to this worker (Account → SSH keys +
# Worker Settings → SSH keys). Source after common.sh.
#
# `ssh_keys_sync` fetches GET /api/worker-self/ssh-keys
#   → { keys: [{ id, name, publicKey, privateKey }], gitSigningKeyId }
# and makes the worker match it:
#   - /run/agentor/ssh/<name> (0600) + <name>.pub — tmpfs, never on disk, never
#     in a `docker export`; files of keys that were detached are deleted
#   - a marked block at the END of ~/.ssh/config (so the user's own Host blocks
#     win): `Host *` + one IdentityFile per key + StrictHostKeyChecking accept-new
#     (~/.ssh/known_hosts lives in the agent-data volume, boot phase agent-data,
#     so a host key accepted once stays pinned across rebuilds). ssh offers the
#     keys in this order on every connection, and servers drop the connection
#     after MaxAuthTries failed keys (OpenSSH default 6): with many keys, a
#     user's own `Host <server>` block above the managed one listing
#     `IdentityFile /run/agentor/ssh/<name>` makes ssh offer that key first.
#     (No `IdentitiesOnly yes` here: the managed keys would still all be offered,
#     and it would hide ssh-agent keys, e.g. a forwarded agent.)
#   - git commit/tag signing with the signing key (gpg.format ssh), with
#     ~/.ssh/allowed_signers so `git log --show-signature` verifies
# It runs at boot (before git/repos) and whenever the orchestrator changes the
# attachment (`docker exec <worker> agentor ssh-keys sync`).

SSH_KEYS_DIR=$AGENTOR_RUN/ssh
SSH_CONFIG=$AGENT_HOME/.ssh/config
SSH_ALLOWED_SIGNERS=$AGENT_HOME/.ssh/allowed_signers
SSH_BLOCK_BEGIN='# >>> agentor ssh-keys (managed by `agentor ssh-keys sync` — edits inside this block are overwritten) >>>'
SSH_BLOCK_END='# <<< agentor ssh-keys <<<'

ssh_key_name_ok() { [[ $1 =~ ^[A-Za-z0-9._-]{1,64}$ && $1 != . && $1 != .. ]]; }

# Replace (or remove, when <content> is empty) the managed block in <file>.
# Usage: ssh_write_block <file> <mode> <content>
ssh_write_block() {
    local file=$1 mode=$2 content=$3 tmp rc
    mkdir -p "$(dirname "$file")"
    tmp=$(mktemp "$file.XXXXXX") || return 1
    if [ -f "$file" ]; then
        # Lines after a BEGIN marker are held back until its END marker. When the
        # END marker is missing (a hand edit removed it, the file was cut short),
        # they may be the user's own lines — they are printed back and only the
        # stray BEGIN line goes (exit 3 tells the caller). Never drop user content.
        awk -v b="$SSH_BLOCK_BEGIN" -v e="$SSH_BLOCK_END" '
            function flush(   i) { for (i = 1; i <= n; i++) print held[i]; n = 0 }
            $0 == b { if (skip) { flush(); stray = 1 } skip = 1; next }
            $0 == e { if (skip) { skip = 0; n = 0 } next }
            skip { held[++n] = $0; next }
            { print }
            END { if (skip) { flush(); stray = 1 } exit (stray ? 3 : 0) }
        ' "$file" > "$tmp"
        rc=$?
        if [ "$rc" -eq 3 ]; then
            echo "warning: $file had an agentor block without its end marker — kept the lines after it" >&2
        elif [ "$rc" -ne 0 ]; then
            rm -f "$tmp"
            return 1
        fi
    fi
    # Drop trailing blank lines left behind by an earlier block.
    sed -i -e :a -e '/^\n*$/{$d;N;ba' -e '}' "$tmp"
    if [ -n "$content" ]; then
        [ -s "$tmp" ] && printf '\n' >> "$tmp"
        printf '%s\n%s\n%s\n' "$SSH_BLOCK_BEGIN" "$content" "$SSH_BLOCK_END" >> "$tmp"
    fi
    chmod "$mode" "$tmp"
    if [ ! -s "$tmp" ] && [ ! -e "$file" ]; then
        rm -f "$tmp"
        return 0
    fi
    mv -f "$tmp" "$file"
}

# True when git's signing key points into the Agentor key dir (i.e. Agentor set
# up signing and may change or remove it).
ssh_signing_is_ours() {
    local cur
    cur=$(git config --global --get user.signingkey 2>/dev/null) || return 1
    [[ $cur == "$SSH_KEYS_DIR"/* ]]
}

ssh_unset_signing() {
    ssh_signing_is_ours || return 0
    local k
    for k in user.signingkey gpg.format commit.gpgsign tag.gpgsign gpg.ssh.allowedSignersFile; do
        git config --global --unset-all "$k" 2>/dev/null || true
    done
    ssh_write_block "$SSH_ALLOWED_SIGNERS" 0644 ""
}

# The fetch failed: keep what is there, but never leave git pointing at a key
# file that does not exist (after a container restart the tmpfs is empty) —
# commits would fail with a signing error instead of just being unsigned.
ssh_keys_reconcile_offline() {
    if ssh_signing_is_ours; then
        local cur
        cur=$(git config --global --get user.signingkey)
        [ -f "$cur" ] || ssh_unset_signing
    fi
}

# Usage: ssh_keys_sync  → prints a summary; exit status 0 on success.
# Sets SSH_KEYS_COUNT.
ssh_keys_sync() {
    SSH_KEYS_COUNT=0
    local resp
    # The response carries every attached PRIVATE key: keep it on the tmpfs,
    # never in /tmp — the container layer survives restarts and is part of a
    # worker export, and a kill (phase timeout) would leave the file behind.
    resp=$(mktemp -p "$AGENTOR_RUN" .ssh-keys.XXXXXX 2>/dev/null) || {
        echo "cannot create a temporary file in $AGENTOR_RUN" >&2
        return 1
    }
    if ! api_get_to /ssh-keys "$resp" 15 || ! jq -e '(.keys | type) == "array"' "$resp" > /dev/null 2>&1; then
        rm -f "$resp"
        ssh_keys_reconcile_offline
        echo "could not fetch the worker's SSH keys from $AGENTOR_API/ssh-keys — existing keys left as they are" >&2
        return 1
    fi

    # Private keys must not be readable by anyone else, ssh refuses them otherwise.
    local old_umask
    old_umask=$(umask)
    umask 077
    if [ ! -d "$SSH_KEYS_DIR" ]; then
        mkdir -p "$SSH_KEYS_DIR" 2>/dev/null || sudo install -d -o "$AGENT_USER" -g "$AGENT_USER" -m 0700 "$SSH_KEYS_DIR"
    fi
    chmod 0700 "$SSH_KEYS_DIR"

    local signing_id signing_name="" signing_pub="" names=() n=0 id name
    signing_id=$(jq -r '.gitSigningKeyId // empty' "$resp")
    while IFS=$'\t' read -r id name; do
        if ! ssh_key_name_ok "$name"; then
            echo "skipping SSH key with an unusable name: $name" >&2
            continue
        fi
        # `jq -r` ends the value with exactly one newline — OpenSSH needs it on private keys.
        jq -r --arg id "$id" '.keys[] | select(.id == $id) | .privateKey | rtrimstr("\n")' "$resp" \
            > "$SSH_KEYS_DIR/.$name.tmp" && mv -f "$SSH_KEYS_DIR/.$name.tmp" "$SSH_KEYS_DIR/$name"
        jq -r --arg id "$id" '.keys[] | select(.id == $id) | .publicKey | rtrimstr("\n")' "$resp" \
            > "$SSH_KEYS_DIR/.$name.pub.tmp" && mv -f "$SSH_KEYS_DIR/.$name.pub.tmp" "$SSH_KEYS_DIR/$name.pub"
        chmod 0600 "$SSH_KEYS_DIR/$name"
        chmod 0644 "$SSH_KEYS_DIR/$name.pub"
        names+=("$name")
        n=$((n + 1))
        if [ "$id" = "$signing_id" ]; then
            signing_name=$name
            signing_pub=$(head -n1 "$SSH_KEYS_DIR/$name.pub")
        fi
    done < <(jq -r '.keys[] | [.id, .name] | @tsv' "$resp")
    rm -f "$resp"
    umask "$old_umask"

    # Delete keys that are no longer attached.
    local f base keep
    for f in "$SSH_KEYS_DIR"/* "$SSH_KEYS_DIR"/.*.tmp; do
        [ -e "$f" ] || continue
        base=$(basename "$f")
        base=${base%.pub}
        keep=false
        for name in "${names[@]}"; do [ "$base" = "$name" ] && keep=true; done
        $keep || rm -f "$f"
    done

    # ~/.ssh/config block. ~/.ssh is created by the image (0700); recreate if gone.
    install -d -m 0700 "$AGENT_HOME/.ssh" 2>/dev/null || true
    local block=""
    if [ "$n" -gt 0 ]; then
        block="Host *"
        for name in "${names[@]}"; do
            block+=$'\n'"    IdentityFile $SSH_KEYS_DIR/$name"
        done
        block+=$'\n'"    StrictHostKeyChecking accept-new"
    fi
    ssh_write_block "$SSH_CONFIG" 0600 "$block"

    # Git signing.
    if [ -n "$signing_name" ]; then
        local email
        email=$(git config --global --get user.email 2>/dev/null)
        [ -n "$email" ] || email=$(jq -r '.gitEmail // empty' <<< "${WORKER:-{\}}" 2>/dev/null)
        [ -n "$email" ] || email='*'
        git config --global gpg.format ssh
        git config --global user.signingkey "$SSH_KEYS_DIR/$signing_name"
        git config --global commit.gpgsign true
        git config --global tag.gpgsign true
        git config --global gpg.ssh.allowedSignersFile "$SSH_ALLOWED_SIGNERS"
        # allowed_signers: "<principal> <keytype> <base64>" (the comment is dropped).
        ssh_write_block "$SSH_ALLOWED_SIGNERS" 0644 "$email $(awk '{print $1, $2}' <<< "$signing_pub")"
    else
        ssh_unset_signing
    fi

    SSH_KEYS_COUNT=$n
    if [ "$n" -eq 0 ]; then
        echo "no SSH keys attached to this worker"
    else
        echo "synced $n SSH key(s) to $SSH_KEYS_DIR: ${names[*]}${signing_name:+ (git signing: $signing_name)}"
    fi
}
