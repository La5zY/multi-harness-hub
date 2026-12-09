/**
 * 右侧 Side Chat 左边界移入自动悬浮对话轮次目录辅助条控制器（Antigravity · Codex · Claude Code 各挂载一枚）：
 * - 直接挂载在三家模型的右侧 Side Chat 视图容器内，通过 `themes/glass.css` + VS Code 原生 CSS Anchor Positioning 贴合于 Side Chat 左侧边界内侧；
 * - 平时保持 `12px` 完全隐形的左边界感应带（`Turn Rail Sensor`），鼠标移至 Side Chat 左边界时丝滑悬浮滑出目录胶囊（`Turn Rail Active`）与右侧轮次预览卡（`Turn Rail Preview`），移开即自动收回隐藏。
 */
"use strict";

const vscode = require("vscode");
const { buildTurnRailHtml } = require("../ui/turnRailTemplate");
const { extractSessionTurnOutline } = require("../core/turnOutline");
const {
  readHubConfig,
  resolveEffectiveWorkspaceStateDb,
} = require("./workspaceBridge");

function resolveTurnRailTitle(turnCount, uiMode = "sensor") {
  if (turnCount <= 0) return "Turn Rail Empty";
  if (uiMode === "preview") return "Turn Rail Preview";
  if (uiMode === "rail") return "Turn Rail Active";
  return "Turn Rail Sensor";
}

class SideChatTurnRailProvider {
  constructor({
    harnessId,
    extensionUri,
    registry,
    bridge,
    getViewProvider = null,
    storageDbPath = "",
    globalStorageDbPath = "",
  }) {
    this._harness = harnessId;
    this._extensionUri = extensionUri;
    this._registry = registry;
    this._bridge = bridge;
    this._getViewProvider = getViewProvider;
    this._storageDbPath = storageDbPath;
    this._globalStorageDbPath = globalStorageDbPath;

    this._view = null;
    this._disposables = [];
    this._pollTimer = null;
    this._railUiMode = "sensor";
    this._lastTurnCount = 0;
    this._lastSig = "";
  }

  resolveWebviewView(webviewView) {
    this._clearViewDisposables();
    this._view = webviewView;
    this._railUiMode = "sensor";
    this._lastSig = "";

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")],
    };
    webviewView.webview.html = buildTurnRailHtml(
      webviewView.webview,
      this._extensionUri,
      this._harness
    );

    this._disposables.push(
      webviewView.webview.onDidReceiveMessage((msg) => {
        Promise.resolve(this._handleMessage(msg)).catch(() => {});
      }),
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          this._railUiMode = "sensor";
          this.refresh(true);
          this._startPolling();
        } else {
          this._railUiMode = "sensor";
          this._applyViewTitle();
          this._stopPolling();
        }
      }),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = null;
          this._stopPolling();
        }
        this._clearViewDisposables();
      })
    );

    if (webviewView.visible) {
      this._startPolling();
    }
  }

  _applyViewTitle() {
    if (!this._view) return;
    const desired = resolveTurnRailTitle(this._lastTurnCount, this._railUiMode);
    if (this._view.title !== desired) {
      this._view.title = desired;
    }
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ready":
        this._railUiMode = "sensor";
        this.refresh(true);
        break;

      case "setRailUiState": {
        const m = msg.mode === "preview" ? "preview" : msg.mode === "rail" ? "rail" : "sensor";
        this._railUiMode = m;
        this._applyViewTitle();
        break;
      }

      case "setPreviewExpanded":
        this._railUiMode = msg.expanded ? "preview" : "sensor";
        this._applyViewTitle();
        break;

      case "openFile":
        if (msg.filePath) {
          await this._bridge.openCodeFile(msg.filePath);
        }
        break;

      case "attachDroppedFiles": {
        const filePaths = [];
        for (const raw of Array.isArray(msg.uris) ? msg.uris : []) {
          try {
            const parsed = vscode.Uri.parse(String(raw));
            if (parsed.scheme === "file" && parsed.fsPath) {
              filePaths.push(parsed.fsPath);
            }
          } catch {}
        }
        await this._bridge.attachFilesToSideChat({
          filePaths,
          uploadedEntries: Array.isArray(msg.entries) ? msg.entries : [],
          targetHarness: this._harness,
          registry: this._registry,
        });
        break;
      }

      case "jumpToSessionTurn":
        this._railUiMode = "sensor";
        this._applyViewTitle();
        await this._bridge.jumpToSideChatTurn(this._registry, {
          harness: msg.harness || this._harness,
          sessionId: msg.sessionId,
          sessionTitle: msg.sessionTitle || "",
          projectPath: msg.projectPath || "",
          turnIndex: Number(msg.turnIndex) || 0,
          turnNumber: Number(msg.turnNumber) || 1,
          totalTurns: Number(msg.totalTurns) || 1,
          prompt: msg.prompt || "",
          response: msg.response || "",
          files: Array.isArray(msg.files) ? msg.files : [],
          peekSnapshot: Boolean(msg.peekSnapshot),
        });
        break;

      default:
        break;
    }
  }

  _resolveTargetSession(sessions) {
    const harnessSessions = (sessions || []).filter((s) => s.harness === this._harness);
    if (harnessSessions.length === 0) return null;

    const validIds = harnessSessions.map((s) => s.id);
    const effStorageDb = resolveEffectiveWorkspaceStateDb({
      storageDbPath: this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    });
    const detected = this._registry.detectFocusedSession(this._harness, {
      storageDbPath: effStorageDb || this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
      validSessionIds: validIds,
    });
    const detectedHit = detected?.sessionId
      ? harnessSessions.find((s) => s.id === detected.sessionId) || null
      : null;

    const vp = this._getViewProvider ? this._getViewProvider() : null;
    const openState = vp ? vp.getOpenSessionState() : { openSessionKey: "", selectedAt: 0 };
    const openKey = openState?.openSessionKey || "";
    const selectedAt = Number(openState?.selectedAt || 0);
    let openHit = null;
    if (openKey && openKey.startsWith(`${this._harness}:`)) {
      const sid = openKey.slice(this._harness.length + 1);
      openHit = harnessSessions.find((s) => s.id === sid) || null;
    }

    // 1) 用户刚在左侧栏/搜索框点击了该家模型的某条对话（或点击时间晚于 Side Chat 本地记录的切换时间）：优先使用该点击会话；
    // 2) 用户直接在右侧 Side Chat 内部切换了对话（即使左侧栏被 Cmd+B 折叠隐藏）：实时跟随 detectFocusedSession，并反向同步左栏高亮。
    if (
      openHit &&
      (!detectedHit ||
        Date.now() - selectedAt < 2500 ||
        (selectedAt > 0 && selectedAt >= Number(detected?.focusedAt || 0)))
    ) {
      return openHit;
    }
    if (detectedHit) {
      if (
        vp &&
        typeof vp.syncHighlightSession === "function" &&
        Date.now() - selectedAt >= 2500 &&
        openKey !== `${this._harness}:${detectedHit.id}`
      ) {
        const activeH = vp.getActiveHarnessState?.().harness || "";
        if (!activeH || activeH === this._harness) {
          vp.syncHighlightSession(this._harness, detectedHit.id, { notifyFocusChanged: true });
        }
      }
      return detectedHit;
    }
    if (openHit) {
      return openHit;
    }

    return (
      harnessSessions.find((s) => s.activityState === "running") ||
      harnessSessions.find((s) => s.activityState === "needs_you") ||
      harnessSessions[0] ||
      null
    );
  }

  refresh(force = false) {
    if (!this._view || (!this._view.visible && !force)) return;
    try {
      const cfg = readHubConfig();
      if (cfg.sideChatTurnRail === false) {
        this._lastTurnCount = 0;
        this._railUiMode = "sensor";
        this._applyViewTitle();
        this._view.webview.postMessage({ type: "turnOutlineState", outline: null });
        return;
      }

      const snap = this._registry.loadAll(cfg);
      const target = this._resolveTargetSession(snap.sessions);
      const outline = target ? extractSessionTurnOutline(target, { maxTurns: 48 }) : null;
      const count = outline?.turns?.length || 0;
      const lastRespLen = count > 0 ? (outline.turns[count - 1]?.response?.length || 0) : 0;
      const sig = outline
        ? `${outline.harness}:${outline.sessionId}:${outline.totalTurns}:${count}:${lastRespLen}`
        : "empty";

      this._lastTurnCount = count;
      if (count <= 0) {
        this._railUiMode = "sensor";
      }
      this._applyViewTitle();

      if (!force && sig === this._lastSig) return;
      this._lastSig = sig;
      this._view.webview.postMessage({ type: "turnOutlineState", outline });
    } catch {}
  }

  _startPolling() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      if (this._view?.visible) this.refresh(false);
    }, 1100);
  }

  _stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _clearViewDisposables() {
    for (const d of this._disposables) {
      try {
        d.dispose();
      } catch {}
    }
    this._disposables = [];
  }

  dispose() {
    this._stopPolling();
    this._clearViewDisposables();
  }
}

module.exports = { SideChatTurnRailProvider, resolveTurnRailTitle };
