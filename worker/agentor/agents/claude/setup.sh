#!/bin/bash
# Claude Code setup (every boot, see agents/lib.sh). Defaults are merged under
# the user's values; the playwright / chrome-devtools MCP servers are seeded once.
. /opt/agentor/agents/lib.sh

# CLAUDE_CONFIG_DIR (manifest env) moves .claude.json into the persisted
# ~/.claude dir; ~/.claude.json is a symlink to the same file for tools that
# don't know the variable.
CONFIG_DIR=${CLAUDE_CONFIG_DIR:-$AGENT_HOME/.claude}
SETTINGS=$CONFIG_DIR/settings.json
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    CLAUDE_JSON=$CLAUDE_CONFIG_DIR/.claude.json
else
    CLAUDE_JSON=$AGENT_HOME/.claude.json
fi
mkdir -p "$CONFIG_DIR"

# Skip the bypass-permissions warning, opt into the defaults Agentor workers use.
json_merge_defaults "$SETTINGS" '{
  "skipDangerousModePermissionPrompt": true,
  "alwaysThinkingEnabled": true,
  "effortLevel": "xhigh",
  "env": { "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1" },
  "permissions": { "defaultMode": "bypassPermissions" }
}'

# No onboarding wizard, /workspace trusted.
json_merge_defaults "$CLAUDE_JSON" '{
  "hasCompletedOnboarding": true,
  "effortCalloutDismissed": true,
  "projects": { "/workspace": { "hasTrustDialogAccepted": true } }
}'

if ! seeded mcp-defaults; then
    json_edit "$CLAUDE_JSON" '.mcpServers = ($d + (.mcpServers // {}))' --argjson d "$DEFAULT_MCP_SERVERS_JSON" \
        && mark_seeded mcp-defaults
fi

# The worker MCP server `agentor` (user scope): present with platformAccess
# "owner", absent otherwise. `claude mcp add` refuses an existing name, so a
# changed entry is removed first; jq edits are the fallback if the CLI fails.
current=$(jq -c --arg n "$AGENTOR_MCP_NAME" '.mcpServers[$n] // empty' "$CLAUDE_JSON" 2>/dev/null)
if [ -n "${AGENTOR_MCP_URL:-}" ]; then
    want=$(jq -cn --arg u "$AGENTOR_MCP_URL" '{type: "http", url: $u}')
    if [ "$(jq -c '{type, url}' <<< "${current:-null}" 2>/dev/null)" != "$want" ]; then
        [ -n "$current" ] && cli_quiet 30 claude mcp remove -s user "$AGENTOR_MCP_NAME"
        if cli_quiet 30 claude mcp add --transport http -s user "$AGENTOR_MCP_NAME" "$AGENTOR_MCP_URL"; then
            alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL"
        else
            json_edit "$CLAUDE_JSON" '.mcpServers[$n] = $w' --arg n "$AGENTOR_MCP_NAME" --argjson w "$want" \
                && alog "MCP server $AGENTOR_MCP_NAME → $AGENTOR_MCP_URL (written directly)"
        fi
    fi
elif [ -n "$current" ]; then
    cli_quiet 30 claude mcp remove -s user "$AGENTOR_MCP_NAME" \
        || json_edit "$CLAUDE_JSON" 'del(.mcpServers[$n])' --arg n "$AGENTOR_MCP_NAME"
    alog "MCP server $AGENTOR_MCP_NAME removed (platform access is not \"owner\")"
fi
exit 0
