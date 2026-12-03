#!/bin/bash
# OpenAI Codex CLI — npm global install into ~/.local (image build, user agent).
# The npm prefix stays ~/.local, so `npm install -g` works for the agent at runtime.
set -euo pipefail
npm config set prefix "$HOME/.local"
npm install -g @openai/codex
export PATH="$HOME/.local/bin:$PATH"
codex --version
