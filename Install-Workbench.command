#!/usr/bin/env bash
# macOS 访达双击一键部署入口（零终端门槛：自动解除下载隔离、预检权限并开启全套毛玻璃与三端协同）
# Double-click Finder 1-click launcher for macOS users (auto-clears quarantine, checks permissions & enables full Liquid Glass workbench).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$SCRIPT_DIR" 2>/dev/null || true
fi
echo "========================================================="
echo "  Multi-Harness Hub · AI 多模型协同工作台一键部署"
echo "  (Antigravity · Codex · Claude Code · Liquid Glass)"
echo "========================================================="
echo ""
bash "$SCRIPT_DIR/install.sh" --yes --with-glass --sync-mcp
echo ""
read -r -n 1 -p "部署完成，按任意键关闭此窗口 / Done! Press any key to close..."
echo ""
