#!/bin/bash
# Google Antigravity CLI (`agy`) — official installer into ~/.local/bin (image
# build, user agent). Self-updates at runtime.
set -euo pipefail
curl -fsSL https://antigravity.google/cli/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
agy --version
