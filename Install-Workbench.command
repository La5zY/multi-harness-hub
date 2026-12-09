#!/usr/bin/env bash
# macOS 访达双击一键部署入口（面向非程序员用户）
# Double-click Finder launcher for macOS users (no terminal knowledge required).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
echo "========================================================="
echo "  Multi-Harness Hub · 新时代 AI 工作台一键安装向导"
echo "  (Antigravity · Codex · Claude Code)"
echo "========================================================="
echo ""
bash "$SCRIPT_DIR/install.sh"
echo ""
read -r -n 1 -p "按任意键关闭此窗口 / Press any key to close..."
echo ""
