/**
 * 左侧 Agent Sessions 侧边栏的 HTML 页面骨架。
 * 通过 CSP 随机 nonce 保护脚本安全，并加载外部的 media/agentSessionsSidebar.css 与 media/agentSessionsSidebar.js。
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

// 生成左侧 Agent Sessions 主侧栏的 Webview HTML（注入模型目录快照与随机 CSP nonce）
function buildAgentSessionsSidebarHtml(webview, extensionUri, catalog) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "agentSessionsSidebar.css"));
  const attachmentUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "fileDragAndDrop.js"));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "agentSessionsSidebar.js"));
  const catalogJson = JSON.stringify(catalog || []).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Sessions</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body>
  <div class="app">
    <div class="header-bar">
      <div class="chip-row" id="filterChips"></div>

      <div class="top-actions">
        <div class="new-menu-wrap">
          <button class="ghost-btn" id="newBtn" title="New Chat" aria-label="New Chat">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>
          </button>
          <div class="new-popover" id="newPopover" role="menu">
            <div class="popover-title">New Chat</div>
            <div id="newPopoverItems"></div>
          </div>
        </div>

        <div class="new-menu-wrap">
          <button class="ghost-btn" id="toolsBtn" title="Tools · Nexus Deck / MCP Sync / Maintenance" aria-label="Tools">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.25" fill="currentColor"/><circle cx="10.5" cy="8" r="1.25" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.25" fill="currentColor"/></svg>
          </button>
          <div class="new-popover tools-popover" id="toolsPopover" role="menu" aria-labelledby="toolsBtn">
            <div id="toolsPopoverItems"></div>
          </div>
        </div>
      </div>
    </div>

    <div class="list-container" id="listContainer">
      <div class="empty">Loading sessions...</div>
    </div>
  </div>

  <div class="ctx-menu" id="ctxMenu" role="menu"></div>

  <script nonce="${nonce}">window.__HUB_CATALOG__ = ${catalogJson};</script>
  <script nonce="${nonce}" src="${attachmentUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

module.exports = { buildAgentSessionsSidebarHtml };
