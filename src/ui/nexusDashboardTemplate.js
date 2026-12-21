/**
 * 中央主看板 HTML 模板：
 * - 顶部模式切换栏（Nexus 任务看板 / Briefing 每日 AI 简报）
 * - Nexus 看板：待确认提醒条、右侧 Side Chat 联动条、多模型任务条，以及活跃卡片、常用文件、Git 改动和模型用量
 * - Briefing 简报：按栏目聚合展示全球主流 AI 实验室博客、论文与技术文章
 */
"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");

// 生成中央 Nexus 任务看板与每日 AI 情报简报双模式面板的 Webview HTML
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
  <title>Nexus Command</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-mode="nexus">
  <div class="deck-shell">
    <nav class="deck-topbar">
      <div class="deck-topbar-left">
        <div class="mode-switch" role="tablist" aria-label="Center View Mode">
          <button class="mode-btn active" id="modeNexusBtn" data-mode="nexus" role="tab" aria-selected="true">
            <span class="mode-dot"></span>
            <span>Nexus</span>
          </button>
          <button class="mode-btn" id="modeBriefingBtn" data-mode="briefing" role="tab" aria-selected="false">
            <span>Briefing</span>
          </button>
        </div>

        <div class="mission-picker-wrap" id="missionPickerWrap">
          <span class="topbar-divider" aria-hidden="true">/</span>
          <span class="mission-trigger-label" id="missionTriggerLabel">Workspace</span>
          <button class="project-action" id="openFocusedTerminalBtn" aria-label="Open project terminal" data-tip-always="1" hidden></button>
          <button class="project-action" id="openFocusedMemoryBtn" data-tip-always="1" disabled>Memory ↗</button>
          <button class="project-action nx-overview-btn" id="nexusOverviewBtn" type="button" aria-label="Overview" aria-expanded="false" title="Overview">
            <svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.4"/><path d="M5.2 5.6h5.6M5.2 8h5.6M5.2 10.4h3.6"/></svg>
          </button>
        </div>
      </div>
      <div class="nx-overview-popover" id="nexusOverviewPopover" role="dialog" aria-label="Project Overview" hidden></div>
    </nav>

    <!-- ======== MODE 1 (PRIMARY): LINEAR × LANGSMITH COMPACT BENTO FLIGHT DECK ======== -->
    <section class="bento-deck" id="nexusView">
      <!-- Approval Inbox Banner: auto-appears whenever any session across Antigravity/Codex/Claude needs user input -->
      <div class="needs-action-strip" id="needsActionStrip" hidden></div>

      <!-- Compact Right Side-Chat Live Ribbon (only appears when focused Project differs from live Side Chat) -->
      <div class="sidechat-ribbon" id="sideChatRibbon" hidden></div>

      <main class="mission-canvas" id="missionCanvas">
        <section class="squad-section studio-dag-strip" id="studioDagStrip" hidden aria-label="Current Multi-Agent Workflow"></section>
        <section class="parallel-flow-band" id="parallelFlowBand" hidden aria-label="Parallel Multi-Agent Flow"></section>
        <section class="stage-section" id="liveStageSection" aria-label="Live Agent Stage"></section>
        <section class="resume-section" id="resumeSection" aria-label="Continue and Key Files"></section>
        <section class="radar-panel" id="gitRadarPanel" aria-label="Project Git Change Radar"></section>
        <footer class="compute-footer" id="computePulsePanel" aria-label="Token usage across all projects"></footer>
      </main>
    </section>

    <!-- ======== MODE 2: GLOBAL AI INTELLIGENCE BRIEFING ======== -->
    <div class="journal" id="briefingView" hidden>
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
          <button class="nav-tab" data-cat="industry">Labs</button>
          <button class="nav-tab" data-cat="research">Research</button>
          <button class="nav-tab" data-cat="trend:agents">Agents</button>
          <button class="nav-tab" data-cat="voices">Voices</button>
        </nav>
      </header>

      <main class="editorial-body" id="editorialBody">
        <div class="loading-state">
          <div class="loading-title">Curating today’s global AI intelligence…</div>
          <div class="loading-sub">Anthropic · OpenAI · DeepMind · SemiAnalysis · Hugging Face Papers · Substack</div>
        </div>
      </main>

      <footer class="colophon">
        <span id="colophonMeta">Global high-signal AI labs, research papers &amp; independent voices</span>
        <div class="colophon-links">
          <button class="colophon-link" id="customFeedsBtn" title="Configure custom RSS/Atom feeds">Feeds</button>
          <span class="sep">·</span>
          <button class="colophon-link" id="setupBtn" title="Environment & harness setup">Setup</button>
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
