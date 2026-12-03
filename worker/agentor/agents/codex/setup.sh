#!/bin/bash
# OpenAI Codex setup (every boot, see agents/lib.sh). config.toml is TOML, so
# nothing is rewritten: missing tables are appended (checked with Python's
# tomllib first, a file that does not parse is left alone) and the `agentor`
# MCP server goes through `codex mcp add/remove`.
. /opt/agentor/agents/lib.sh

CODEX_DIR=$AGENT_HOME/.codex
CONFIG=$CODEX_DIR/config.toml
mkdir -p "$CODEX_DIR"
[ -e "$CONFIG" ] || : > "$CONFIG"

if ! toml_get "$CONFIG" '' > /dev/null; then
    awarn "$CONFIG is not valid TOML — left untouched"
    exit 0
fi

# Append a TOML snippet, separated from the previous content by a blank line.
toml_append() {
    local target
    target=$(readlink -f "$CONFIG") || target=$CONFIG
    { [ -s "$target" ] && [ -n "$(tail -c1 "$target")" ] && echo; [ -s "$target" ] && echo; printf '%s\n' "$1"; } >> "$target"
}

toml_str() { jq -n --arg s "$1" '$s'; }   # a JSON string is a valid TOML basic string

if [ "$(toml_get "$CONFIG" 'projects|/workspace')" = null ]; then
    toml_append '[projects."/workspace"]
trust_level = "trusted"'
    alog "trusted /workspace"
fi

if ! seeded mcp-defaults; then
    while IFS=$'\t' read -r name command args; do
        [ "$(toml_get "$CONFIG" "mcp_servers|$name")" = null ] || continue
        toml_append "[mcp_servers.$name]
command = $(toml_str "$command")
args = $args"
    done < <(jq -r 'to_entries[] | [.key, .value.command, (.value.args | tojson)] | @tsv' <<< "$DEFAULT_MCP_SERVERS_JSON")
    mark_seeded mcp-defaults
fi

# The worker MCP server `agentor` (streamable HTTP): present with platformAccess
# "owner", absent otherwise. `codex mcp add` replaces an existing entry.
current=$(toml_get "$CONFIG" "mcp_servers|$AGENTOR_MCP_NAME")
if [ -n "${AGENTOR_MCP_URL:-}" ]; then
    if [ "$(jq -r '.url // empty' <<< "$current" 2>/dev/null)" != "$AGENTOR_MCP_URL" ]; then
        if cli_quiet 30 codex mcp add "$AGENTOR_MCP_NAME" --url "$AGENTOR_MCP_URL"; then
            alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL"
        elif [ "$current" = null ]; then
            toml_append "[mcp_servers.$AGENTOR_MCP_NAME]
url = $(toml_str "$AGENTOR_MCP_URL")" && alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL (written directly)"
        fi
    fi
elif [ "$current" != null ]; then
    # Like the other agents' JSON fallback: when the CLI cannot remove it, edit
    # the file — a stale entry would make Codex call the worker MCP endpoint,
    # which answers 403 without platform access "owner", at every start.
    if cli_quiet 30 codex mcp remove "$AGENTOR_MCP_NAME"; then
        alog "MCP server $AGENTOR_MCP_NAME removed (platform access is not \"owner\")"
    elif toml_remove_table "$CONFIG" "mcp_servers|$AGENTOR_MCP_NAME"; then
        alog "MCP server $AGENTOR_MCP_NAME removed from $CONFIG directly (previous file: $CONFIG.agentor-bak) — platform access is not \"owner\""
    else
        awarn "could not remove MCP server $AGENTOR_MCP_NAME from $CONFIG — delete its [mcp_servers.$AGENTOR_MCP_NAME] table by hand"
    fi
fi
exit 0
