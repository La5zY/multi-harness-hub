/**
 * 右侧 Side Chat（Antigravity · Codex · Claude Code）左边界移入自动悬浮对话轮次目录辅助条 HTML 模板。
 * 平时隐藏于 Side Chat 左侧边界内侧透明感应带，鼠标移至 Side Chat 左边界时自动丝滑悬浮滑出（`• | • | ... ⦿`）。
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

function buildTurnRailHtml(webview, extensionUri, harnessId) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "turnRail.css"));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "turnRail.js"));
  const safeHarness = String(harnessId || "codex").replace(/[^a-z]/gi, "");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Turn Rail</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-harness="${safeHarness}">
  <div class="rail-stage" id="railStage">
    <nav class="turn-dir-rail" id="turnRailNav" hidden aria-label="Conversation Turn Directory"></nav>
    <div class="turn-dir-popover" id="turnRailPopover" hidden></div>
  </div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

module.exports = { buildTurnRailHtml };
