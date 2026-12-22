/**
 * [ZH] 全球 AI 情报简报与 Papers with Code 闭环导读面板 HTML 模板（已彻底移除旧 Nexus SaaS 看板）
 * [EN] Pure Global AI Intelligence Briefing & Papers with Code Guided Study Webview HTML Template
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

function buildNexusDashboardHtml(webview, extensionUri) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "nexusDashboard.css"));
  const attachmentUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "fileDragAndDrop.js"));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "nexusDashboard.js"));

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI Briefing &amp; Papers with Code</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-mode="briefing">
  <div class="deck-shell">
    <div class="journal" id="briefingView">
      <header class="masthead">
        <div class="masthead-bar" aria-hidden="true"></div>
        <div class="masthead-top">
          <div class="masthead-left">
            <div class="edition-line" id="editionLine">GLOBAL AI BRIEFING</div>
            <h1 class="masthead-title">Still waters run deep.</h1>
          </div>
          <div class="masthead-right">
            <span class="freshness" id="freshnessText">Syncing sources...</span>
            <button class="text-action" id="refreshBtn" title="Refresh Global AI Briefing" aria-label="Refresh">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.6L13.5 6"/><path d="M13.5 2.8V6h-3.2"/></svg>
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <nav class="section-nav" id="sectionNav" aria-label="Sections">
          <button class="nav-tab active" data-cat="all">Top</button>
          <button class="nav-tab" data-cat="pwc">Papers &amp; Code</button>
          <button class="nav-tab" data-cat="industry">Labs</button>
          <button class="nav-tab" data-cat="research">Research</button>
          <button class="nav-tab" data-cat="trend:agents">Agents</button>
          <button class="nav-tab" data-cat="voices">Voices</button>
        </nav>
      </header>

      <main class="editorial-body" id="editorialBody">
        <div class="loading-state">
          <div class="loading-title">Curating today’s global AI intelligence…</div>
          <div class="loading-sub">Anthropic · OpenAI · DeepMind · Papers with Code · Hugging Face Papers · Substack</div>
        </div>
      </main>

      <footer class="colophon">
        <span id="colophonMeta">Global high-signal AI labs, Papers with Code &amp; independent voices</span>
        <div class="colophon-links">
          <button class="colophon-link" id="customFeedsBtn" title="Configure custom RSS/Atom feeds">Feeds</button>
          <span class="sep">·</span>
          <button class="colophon-link" id="setupBtn" title="Environment &amp; harness setup">Setup</button>
        </div>
      </footer>
    </div>
  </div>

  <script nonce="${nonce}" src="${attachmentUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

module.exports = { buildNexusDashboardHtml };
