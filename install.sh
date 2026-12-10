#!/usr/bin/env bash
# ==============================================================================
# Multi-Harness Hub 1-Click & CLI Installer (macOS / Linux)
# Zero-prerequisite installer (automatically borrows VS Code's Node runtime if needed).
#
# Usage:
#   ./install.sh                  # One-step setup (Liquid Glass + built-in harness-hub MCP)
#   ./install.sh --yes            # Silent 1-click full install (Side Chat + CLI)
#   ./install.sh --cli            # CLI-first install (integrated terminal mode)
#   ./install.sh --with-glass     # Configure auto Sunrise/Sunset Liquid Glass themes
#   ./install.sh --sync-mcp       # Sync MCP servers & global AGENTS.md across harnesses
#   ./install.sh --doctor         # Read-only environment & OS permission preflight
#   ./install.sh --uninstall      # Cleanly uninstall extension & revert patches
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Clear macOS Gatekeeper quarantine attributes on downloaded archives and ensure executable bits
read_only=false
for arg in "$@"; do
  case "$arg" in
    --doctor|--check|--dry-run|--help|-h) read_only=true ;;
  esac
done
if [[ "$read_only" == false ]]; then
  if [[ "$(uname -s)" == "Darwin" ]] && command -v xattr >/dev/null 2>&1; then
    xattr -dr com.apple.quarantine "$SCRIPT_DIR" 2>/dev/null || true
  fi
  chmod +x "$SCRIPT_DIR/install.sh" "$SCRIPT_DIR/Install-Workbench.command" "$SCRIPT_DIR/scripts/deploy.js" 2>/dev/null || true
fi

# Use system `node` when available; otherwise borrow VS Code/Cursor's embedded Electron Node runtime
if command -v node >/dev/null 2>&1; then
  exec node "$SCRIPT_DIR/scripts/deploy.js" "$@"
fi

ELECTRON_CANDIDATES=(
  "/Applications/Visual Studio Code.app/Contents/MacOS/Code"
  "$HOME/Applications/Visual Studio Code.app/Contents/MacOS/Code"
  "/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders"
  "/Applications/Cursor.app/Contents/MacOS/Cursor"
  "/usr/share/code/code"
  "/opt/visual-studio-code/code"
  "/snap/code/current/usr/share/code/code"
)

for bin in "${ELECTRON_CANDIDATES[@]}"; do
  if [[ -x "$bin" ]]; then
    exec env ELECTRON_RUN_AS_NODE=1 "$bin" "$SCRIPT_DIR/scripts/deploy.js" "$@"
  fi
done

echo "[Err] Neither Node.js nor Visual Studio Code was found. Install VS Code first: https://code.visualstudio.com/" >&2
exit 1
