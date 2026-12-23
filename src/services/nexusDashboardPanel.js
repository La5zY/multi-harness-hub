/**
 * [ZH] 全球 AI 情报简报与 Papers with Code 闭环导读面板控制器（已彻底移除旧 Nexus SaaS 看板与 1s 后台轮询）
 * [EN] Pure Global AI Intelligence Briefing & Papers with Code Guided Study Panel Controller
 */
"use strict";

const vscode = require("vscode");
const { buildNexusDashboardHtml } = require("../ui/nexusDashboardTemplate");
const {
  NewsBriefingService,
  fetchArticleExcerpt,
  addSubstackSeed,
  removeSubstackSeed,
} = require("../core/newsFeed");
const { projectTaskBoardForNexus } = require("../core/taskBoardProjection");
const { readHubConfig } = require("./workspaceBridge");
const { DEEP_READ_SESSION_TITLE, createPersistentSessionCoordinator } = require("../core/dedicatedChatSessions");
const {
  extractArxivId,
  isAcademicPaperItem,
  buildPwcNativeChatPrompt,
  buildPapersWithCodeUrl,
  queryPapersWithCodeDossier,
  buildPaperGuidedStudyPrompt,
  buildArticleGuidedSummaryPrompt,
} = require("../core/papersWithCodeLoop");

class NexusDashboardController {
  constructor(
    extensionUri,
    registry,
    bridge,
    getActiveHarness = null,
    onSessionsChanged = null,
    deepReadCoordOrStore = null,
    getViewProvider = null
  ) {
    this._extensionUri = extensionUri;
    this._registry = registry;
    this._bridge = bridge;
    this._getActiveHarness = getActiveHarness;
    this._onSessionsChanged = onSessionsChanged;
    this._getViewProvider = getViewProvider;
    this._news = new NewsBriefingService();

    this._panel = null;
    this._pendingReady = false;
    this._refreshSequence = 0;
    this._briefingTimer = null;
    this._hadRealCodeTabSinceManualClose = true;
    this._onInternalFileDragState = null;
    this._deepReadCoord =
      deepReadCoordOrStore && typeof deepReadCoordOrStore.enqueue === "function"
        ? deepReadCoordOrStore
        : bridge && typeof bridge.getDeepReadCoordinator === "function" && !deepReadCoordOrStore
          ? bridge.getDeepReadCoordinator()
          : createPersistentSessionCoordinator(deepReadCoordOrStore, DEEP_READ_SESSION_TITLE);
  }

  setOnInternalFileDragState(fn) {
    this._onInternalFileDragState = typeof fn === "function" ? fn : null;
  }

  // [ZH] 旧 Nexus 看板已退役；保留空方法签名以兼容外部零开销钩子
  // [EN] Legacy Nexus board retired; keep zero-cost no-op signature for hook compatibility
  pushNexusState() {}

  _countRealCodeTabs() {
    const allTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs || []);
    let count = 0;
    for (const t of allTabs) {
      if (!t.input) continue;
      const vt = String(t.input?.viewType || "");
      if (vt.includes("harnessHub.welcomeHome")) continue;
      const label = String(t.label || "").toLowerCase();
      if (
        label === "welcome" ||
        label === "\u6b22\u8fce" ||
        label === "get started" ||
        label === "ai briefing" ||
        label === "ai briefing & papers with code" ||
        label === "nexus command"
      ) {
        continue;
      }
      count++;
    }
    return count;
  }

  async showIfEmpty(preserveFocus = true) {
    const cfg = readHubConfig();
    if (!cfg.showWelcomeOnStartup) return;

    const realCount = this._countRealCodeTabs();
    if (realCount > 0) {
      this._hadRealCodeTabSinceManualClose = true;
      return;
    }
    if (this._panel || !this._hadRealCodeTabSinceManualClose) return;
    this.show(preserveFocus);
  }

  onTabsChanged() {
    return this.showIfEmpty().catch((error) => vscode.window.showErrorMessage(`Harness Hub: ${error.message}`));
  }

  show(preserveFocus = false) {
    this._hadRealCodeTabSinceManualClose = true;
    const targetColumn = vscode.ViewColumn.Beside || vscode.ViewColumn.One;
    if (this._panel) {
      this._panel.reveal(targetColumn, preserveFocus);
      if (!this._pendingReady) {
        this.refresh(false);
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "harnessHub.welcomeHome",
      "Still waters run deep.",
      { viewColumn: targetColumn, preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(this._extensionUri, "media", "hub-icon.svg");
    panel.onDidDispose(() => {
      if (panel !== this._panel) return;
      this._panel = null;
      this._pendingReady = false;
      this._stopTimers();
      if (this._countRealCodeTabs() === 0) {
        this._hadRealCodeTabSinceManualClose = false;
      }
    });

    panel.onDidChangeViewState((e) => {
      if (panel === this._panel && !this._pendingReady && e.webviewPanel.visible) {
        this.refresh(false);
      }
    });

    panel.webview.onDidReceiveMessage((msg) => {
      if (panel !== this._panel) return;
      return this._handleMessage(msg).catch((error) => {
        vscode.window.showErrorMessage(`Harness Hub: ${error.message || error}`);
      });
    });

    this._panel = panel;
    this._pendingReady = true;
    panel.webview.html = buildNexusDashboardHtml(panel.webview, this._extensionUri);
  }

  _startTimers() {
    if (!this._briefingTimer) {
      this._briefingTimer = setInterval(() => {
        if (this._panel?.visible) this.refresh(false);
      }, 30 * 60 * 1000);
    }
  }

  _stopTimers() {
    if (this._briefingTimer) {
      clearInterval(this._briefingTimer);
      this._briefingTimer = null;
    }
  }

  async _handleAskAiReadMessage(msg, cfg) {
    const title = String(msg.title || msg.query || "").trim();
    const url = String(msg.url || msg.sourceUrl || "").trim();
    const arxivUrl = String(msg.arxivUrl || "").trim();
    const githubRepo = String(msg.githubRepo || "").trim();
    const source = String(msg.sourceName || "").trim();
    const summary = String(msg.summary || "").trim();
    const itemId = String(msg.itemId || "");
    const isPaper =
      msg.type === "launchPaperDeepRead" ||
      isAcademicPaperItem({
        url,
        arxivUrl,
        title,
        category: msg.category,
        sourceId: msg.sourceId,
        sourceName: source,
      });

    const targetHarness = (this._getActiveHarness && this._getActiveHarness()) || "antigravity";
    const harnessName = this._registry.getLabel(targetHarness);
    const isQueued = this._deepReadCoord.isBusy(targetHarness);

    this._panel?.webview.postMessage({
      type: "aiReadStarted",
      itemId,
      harnessName,
      queued: isQueued,
    });

    let res;
    try {
      res = await this._deepReadCoord.enqueue(targetHarness, () => {
        if (isQueued) {
          this._panel?.webview.postMessage({
            type: "aiReadStarted",
            itemId,
            harnessName,
            queued: false,
          });
        }
        return vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `${harnessName} ${isPaper ? "querying Papers with Code & reading" : "summarizing"} "${title.slice(0, 34)}${title.length > 34 ? "…" : ""}"`,
            cancellable: false,
          },
          async () => {
            const persistentSessionId = this._deepReadCoord.resolveSessionId(this._registry, targetHarness);
            const allKnownSessions =
              (typeof this._registry.loadAll === "function" && this._registry.loadAll(cfg)?.sessions) || [];
            const existingDeepRead = persistentSessionId
              ? allKnownSessions.find((s) => s.harness === targetHarness && s.id === persistentSessionId)
              : null;
            const deepReadProjectPath = existingDeepRead?.belongsToRealProject
              ? existingDeepRead.projectPath || ""
              : "";

            const [excerpt, dossier] = await Promise.all([
              fetchArticleExcerpt(url, 6500),
              isPaper
                ? queryPapersWithCodeDossier({
                    title,
                    query: String(msg.query || title),
                    sourceUrl: url,
                    arxivUrl,
                    githubRepo,
                  })
                : Promise.resolve(null),
            ]);
            const prompt = isPaper
              ? buildPaperGuidedStudyPrompt({
                  title,
                  query: String(msg.query || title),
                  sourceUrl: url,
                  githubRepo,
                  sourceName: source,
                  summary,
                  excerpt: excerpt && excerpt.length > Math.max(120, summary.length) ? excerpt : "",
                  dossier,
                  preferZh: Boolean(msg.preferZh),
                })
              : buildArticleGuidedSummaryPrompt({
                  title,
                  sourceUrl: url,
                  sourceName: source,
                  summary,
                  excerpt: excerpt && excerpt.length > Math.max(120, summary.length) ? excerpt : "",
                  preferZh: Boolean(msg.preferZh),
                });

            if (isPaper && this._bridge && typeof this._bridge.openPapersWithCodeInCenter === "function") {
              const effTitle = String(dossier?.officialTitle || title).trim();
              const resolvedArxiv = String(dossier?.arxivId || extractArxivId(arxivUrl) || extractArxivId(url) || "").trim();
              const pwcChatPrompt = buildPwcNativeChatPrompt({
                title: effTitle,
                query: String(msg.query || title),
                arxivId: resolvedArxiv,
                sourceUrl: url,
                githubRepo: dossier?.githubRepo || githubRepo,
                preferZh: Boolean(msg.preferZh),
              });
              const pwcChatUrl = buildPapersWithCodeUrl({
                query: String(msg.query || title),
                title: effTitle,
                arxivId: resolvedArxiv,
                mode: "chat",
                pwcChatPrompt,
              });
              void this._bridge.openPapersWithCodeInCenter(pwcChatUrl, { preserveFocus: true, beside: true }).catch(() => {});
            }

            return this._registry.sendPrompt(targetHarness, vscode, this._bridge, {
              prompt,
              title,
              sessionId: persistentSessionId,
              deepReadTitle: DEEP_READ_SESSION_TITLE,
              mode: cfg.launchMode,
              projectPath: deepReadProjectPath,
              onSessionCreated: (createdId) => {
                if (createdId) {
                  this._deepReadCoord.saveSessionId(targetHarness, createdId);
                  if (!deepReadProjectPath && typeof this._registry.moveSessionToProject === "function") {
                    Promise.resolve(
                      this._registry.moveSessionToProject(vscode, {
                        harness: targetHarness,
                        sessionId: createdId,
                        projectPath: "",
                        projectName: "",
                      })
                    ).catch(() => {});
                  }
                }
                if (this._onSessionsChanged) this._onSessionsChanged();
              },
            });
          }
        );
      });

      if (res?.ok && res.via === "clipboard-fallback") {
        vscode.window.setStatusBarMessage(`Deep Read prompt copied. Paste it into ${harnessName} to send.`, 4500);
      } else if (res?.ok) {
        const activeId = res.sessionId || this._deepReadCoord.resolveSessionId(this._registry, targetHarness);
        if (activeId) {
          this._deepReadCoord.saveSessionId(targetHarness, activeId);
        }
        if (this._onSessionsChanged) this._onSessionsChanged();
        vscode.window.setStatusBarMessage(`Sent Deep Read to ${harnessName} (${DEEP_READ_SESSION_TITLE})`, 4500);
      } else {
        vscode.window.showWarningMessage(res?.error || `Failed to send to ${harnessName}`);
      }
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
      vscode.window.showWarningMessage(`Failed to send to ${harnessName}: ${res.error}`);
    } finally {
      this._panel?.webview.postMessage({
        type: "aiReadResult",
        itemId,
        ok: Boolean(res?.ok),
        copied: res?.via === "clipboard-fallback",
        harnessName,
      });
    }
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const cfg = readHubConfig();

    switch (msg.type) {
      case "ready":
        this._pendingReady = false;
        this._startTimers();
        this.refresh(false);
        break;

      case "openOmniSearch":
        await vscode.commands.executeCommand("harnessHub.omniSearch");
        break;

      case "previewFileDrag":
        this._onInternalFileDragState?.(Boolean(msg.active), true);
        break;

      case "refreshBriefing":
        this.refresh(true);
        break;

      case "openExternal": {
        if (typeof msg.url !== "string" || !/^https?:\/\//i.test(msg.url)) break;
        let url;
        try {
          url = new URL(msg.url);
        } catch {
          break;
        }
        if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
          await vscode.env.openExternal(vscode.Uri.parse(url.href));
        }
        break;
      }

      case "askAiRead":
      case "launchPaperDeepRead":
        await this._handleAskAiReadMessage(msg, cfg);
        break;

      case "addSubstackSeed":
        if (msg.seed) {
          addSubstackSeed(msg.seed);
          this.refresh(true);
        }
        break;

      case "removeSubstackSeed":
        if (msg.seed) {
          removeSubstackSeed(msg.seed);
          this.refresh(true);
        }
        break;

      case "openFeedSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "harnessHub.customFeeds");
        break;

      case "openSetup":
        await this._bridge.showSetupWizard(this._registry);
        break;

      default:
        break;
    }
  }

  refresh(force = false) {
    const panel = this._panel;
    if (!panel || this._pendingReady) return;
    const request = ++this._refreshSequence;
    const { customFeeds, substackFeeds } = readHubConfig();
    const cached = this._news.getCachedEdition(customFeeds, substackFeeds);
    const loading = force || !this._news.isFresh(cached, customFeeds, substackFeeds);
    panel.webview.postMessage({ type: "briefingState", edition: cached, loading });
    if (!loading) return;
    this._news
      .getEdition({ force, customFeeds, substackFeeds })
      .catch(() => cached)
      .then((edition) => {
        if (this._panel === panel && request === this._refreshSequence) {
          panel.webview.postMessage({ type: "briefingState", edition, loading: false });
        }
      });
  }

  dispose() {
    this._stopTimers();
    if (this._panel) {
      try {
        this._panel.dispose();
      } catch {}
      this._panel = null;
    }
  }
}

module.exports = { NexusDashboardController, projectTaskBoardForNexus };
