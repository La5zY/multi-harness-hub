/**
 * 右侧 Side Chat（Antigravity · Codex · Claude Code）左侧内边距微缩对话轮次追踪轨 HTML 模板。
 * 平时完全隐形；鼠标滑过节点时呈现 Apple Dock 波浪放大与无框悬浮文字摘要（零背景卡片框、零 Peek 按钮），点击圆点原地跳转。
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

// 生成右侧 Side Chat 左边界微缩对话轮次追踪轨的 Webview HTML（带随机 CSP nonce）
function buildTurnRailHtml(webview, extensionUri, harnessId) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "turnRail.css"));
  const attachmentUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "fileDragAndDrop.js"));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "turnRail.js"));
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
  <title>Side Turn Rail</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-harness="${safeHarness}">
  <div class="rail-stage" id="railStage">
    <nav class="turn-dir-rail" id="turnRailNav" hidden aria-label="Conversation Turn Rail"></nav>
    <div class="turn-hover-caption" id="turnHoverCaption" hidden aria-hidden="true">
      <span class="thc-leader"></span>
      <span class="thc-idx" id="turnHoverIdx"></span>
      <span class="thc-text" id="turnHoverText"></span>
    </div>
    <div class="turn-drop-overlay" id="turnDropOverlay" hidden aria-hidden="true">
      <div class="tdo-card">
        <span class="tdo-title">Drop to attach to ${harnessTitle}</span>
        <span class="tdo-sub">Hold Alt / Option to preview first</span>
        <span class="tdo-sub">PPTX · PDF · Images · Code · Folders</span>
      </div>
    </div>
  </div>
  <section class="turn-reader" id="turnReader" aria-label="Local transcript" hidden>
    <header>
      <button id="turnEarlier" aria-label="Previous turn">↑</button>
      <label>#<input id="turnNumber" aria-label="Go to turn" type="number" min="1" step="1"></label>
      <span id="turnTotal"></span>
      <button id="turnLater" aria-label="Next turn">↓</button>
      <button id="turnClose" aria-label="Close transcript" title="Close (Esc)">×</button>
    </header>
    <div class="turn-text" tabindex="0">
      <h3>Question</h3><div id="turnQuestion"></div>
      <h3>Latest public reply</h3><div id="turnAnswer"></div>
    </div>
    <footer><span>Local transcript</span><button id="turnNative" title="Try native navigation. Long jumps can be cancelled.">Try in chat</button></footer>
  </section>
  <script nonce="${nonce}" src="${attachmentUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

module.exports = { buildTurnRailHtml };
