#!/bin/bash
# Claude Code — native installer into ~/.local (image build, user agent).
# Self-updates at runtime; the binary lives in the image layer, not the volume.
set -euo pipefail
curl -fsSL https://claude.ai/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
claude --version
