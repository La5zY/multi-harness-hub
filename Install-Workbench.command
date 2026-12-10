#!/usr/bin/env bash
# Double-click Finder 1-click launcher for macOS users (auto-clears quarantine, checks permissions & enables full Liquid Glass workbench).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$SCRIPT_DIR" 2>/dev/null || true
fi
echo "========================================================="
echo "  Multi-Harness Hub · 1-Click AI Workbench Deployment"
echo "  (Antigravity · Codex · Claude Code · Liquid Glass)"
echo "========================================================="
echo ""
bash "$SCRIPT_DIR/install.sh" --yes --with-glass --sync-mcp
echo ""
read -r -n 1 -p "Done! Press any key to close this window..."
echo ""
