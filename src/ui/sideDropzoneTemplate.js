/**
 * 右侧 Side Chat（Antigravity · Codex · Claude Code）透明文件拖拽投递层 HTML 模板。
 * 平时 0 透明度完全隐形、零视觉元素；仅在用户从 Finder 或工作区拖入文件期间展开毛玻璃投递提示卡。
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

// 生成右侧 Side Chat 透明文件拖拽投递层的 Webview HTML（带随机 CSP nonce）
function buildSideDropzoneHtml(webview, extensionUri, harnessId) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "sideDropzone.css"));
  const attachmentUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "fileDragAndDrop.js"));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "sideDropzone.js"));
  const safeHarness = String(harnessId || "codex").replace(/[^a-z]/gi, "");
  const harnessTitle =
    safeHarness === "claude"
      ? "Claude Code"
      : safeHarness === "antigravity"
        ? "Antigravity"
        : "Codex";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Side Chat Dropzone</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-harness="${safeHarness}">
  <div class="side-drop-overlay" id="sideDropOverlay" hidden aria-hidden="true">
    <div class="sdo-card">
      <span class="sdo-title">Drop to attach to ${harnessTitle}</span>
      <span class="sdo-sub">Hold Alt / Option to preview first</span>
      <span class="sdo-sub">PPTX · PDF · Images · Code · Folders</span>
    </div>
  </div>
  <script nonce="${nonce}" src="${attachmentUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

module.exports = { buildSideDropzoneHtml };
