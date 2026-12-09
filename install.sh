#!/usr/bin/env bash
# ==============================================================================
# Multi-Harness Hub 一键部署与 CLI 部署入口 (macOS / Linux)
# Zero-prerequisite 1-click & CLI installer (auto-borrows VS Code's Node if needed).
#
# 用法 / Usage:
#   ./install.sh                  # 交互式一键部署 / Interactive guided install
#   ./install.sh --yes            # 静默一键部署（自动兼容扩展与 CLI）/ Silent hybrid install
#   ./install.sh --cli            # 纯命令行开发者一键部署（终端模式）/ CLI-first install
#   ./install.sh --with-glass     # 同时配置自动明暗轻透毛玻璃主题 / Include crystal glass theme
#   ./install.sh --sync-mcp       # 同步三家 MCP Servers 与全局 AGENTS.md / Sync MCP & rules
#   ./install.sh --doctor         # 环境体检（只读不改文件）/ Read-only environment check
#   ./install.sh --uninstall      # 一键卸载 / Uninstall extension
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 自动解除 macOS 浏览器下载压缩包附带的 Gatekeeper 隔离属性并补齐脚本可执行权限
if [[ "$(uname -s)" == "Darwin" ]] && command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$SCRIPT_DIR" 2>/dev/null || true
fi
chmod +x "$SCRIPT_DIR/install.sh" "$SCRIPT_DIR/Install-Workbench.command" "$SCRIPT_DIR/scripts/deploy.js" 2>/dev/null || true

# 优先使用系统 node；若新电脑未安装 Node.js，自动借用 VS Code / Cursor 内置的 Electron Node 运行时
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

echo "[Err] 未检测到 Node.js 或 Visual Studio Code，请先安装 VS Code：https://code.visualstudio.com/" >&2
echo "[Err] Neither Node.js nor Visual Studio Code was found. Install VS Code first." >&2
exit 1
