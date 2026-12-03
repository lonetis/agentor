#!/bin/bash
# Google Antigravity CLI (`agy`) setup (every boot, see agents/lib.sh).
# agy keeps everything under ~/.gemini: CLI settings and state in
# ~/.gemini/antigravity-cli/, the config shared with the Antigravity app (MCP
# servers, skills, plugins, hooks) in ~/.gemini/config/.
. /opt/agentor/agents/lib.sh

AGY_CLI_DIR=$AGENT_HOME/.gemini/antigravity-cli
AGY_CONFIG_DIR=$AGENT_HOME/.gemini/config
SETTINGS=$AGY_CLI_DIR/settings.json
MCP_CONFIG=$AGY_CONFIG_DIR/mcp_config.json
# Without a D-Bus session bus (containers) agy stores its OAuth token in this
# file instead of the OS keyring. The orchestrator bind-mounts the user's shared
# credential file here; `{}` means "not logged in".
AGY_TOKEN_FILE=$AGY_CLI_DIR/antigravity-oauth-token

agy_logged_in() {
    [ -f "$AGY_TOKEN_FILE" ] && [ "$(wc -c < "$AGY_TOKEN_FILE")" -gt 3 ]
}

mkdir -p "$AGY_CLI_DIR" "$AGY_CONFIG_DIR"

first_settings=false
[ -s "$SETTINGS" ] || first_settings=true
# /workspace is a trusted workspace (added to the user's list, never replacing it).
json_edit "$SETTINGS" '.trustedWorkspaces = ((.trustedWorkspaces // []) | if any(.[]; . == "/workspace") then . else . + ["/workspace"] end)'

# API-key mode only when the user has a GEMINI_API_KEY but no OAuth login, and
# only when the settings are created — a `modelProvider` of "gemini" would take
# precedence over a later OAuth login.
if $first_settings && [ -n "${GEMINI_API_KEY:-}" ] && ! agy_logged_in; then
    json_edit "$SETTINGS" '.modelProvider = "gemini"'
fi
# agy refuses to start when `modelProvider` is "gemini" but GEMINI_API_KEY is
# unset (e.g. the key was removed from the account) — fall back to OAuth.
if [ -z "${GEMINI_API_KEY:-}" ] && [ "$(jq -r '.modelProvider // ""' "$SETTINGS" 2>/dev/null)" = gemini ]; then
    json_edit "$SETTINGS" 'del(.modelProvider)' && alog "removed modelProvider=gemini (no GEMINI_API_KEY)"
fi

if ! seeded mcp-defaults; then
    json_edit "$MCP_CONFIG" '.mcpServers = ($d + (.mcpServers // {}))' --argjson d "$DEFAULT_MCP_SERVERS_JSON" \
        && mark_seeded mcp-defaults
fi

# The worker MCP server `agentor` (http): present with platformAccess "owner",
# absent otherwise. `agy mcp add` adds or updates (stored as `serverUrl`).
current_url=$(jq -r --arg n "$AGENTOR_MCP_NAME" '.mcpServers[$n] | if . == null then "" else (.serverUrl // .url // "") end' "$MCP_CONFIG" 2>/dev/null)
present=$(jq -r --arg n "$AGENTOR_MCP_NAME" '.mcpServers | has($n)' "$MCP_CONFIG" 2>/dev/null)
if [ -n "${AGENTOR_MCP_URL:-}" ]; then
    if [ "$current_url" != "$AGENTOR_MCP_URL" ]; then
        if cli_quiet 30 agy mcp add --type http "$AGENTOR_MCP_NAME" "$AGENTOR_MCP_URL"; then
            alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL"
        else
            json_edit "$MCP_CONFIG" '.mcpServers[$n] = {disabled: false, serverUrl: $u}' \
                --arg n "$AGENTOR_MCP_NAME" --arg u "$AGENTOR_MCP_URL" \
                && alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL (written directly)"
        fi
    fi
elif [ "$present" = true ]; then
    cli_quiet 30 agy mcp remove "$AGENTOR_MCP_NAME" \
        || json_edit "$MCP_CONFIG" 'del(.mcpServers[$n])' --arg n "$AGENTOR_MCP_NAME"
    alog "MCP server $AGENTOR_MCP_NAME removed (platform access is not \"owner\")"
fi
exit 0
