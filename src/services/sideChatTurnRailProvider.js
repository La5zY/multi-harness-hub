/**
 * 右侧 Side Chat 左边界对话轮次微缩追踪轨控制器（Antigravity · Codex · Claude Code 各挂载一枚）：
 * - 直接挂载在三家模型的右侧 Side Chat 容器内，配合 `themes/glass.css` 隐形悬浮于聊天框左边缘；
 * - 实时追踪该家模型当前正在打开的会话，自动推送最新轮次目录，并处理圆点点击跳转与跨边栏拖拽附件。
 */
"use strict";

const vscode = require("vscode");
const { buildTurnRailHtml } = require("../ui/turnRailTemplate");
const { extractSessionTurnOutline, resolveTurnRailTitle } = require("../core/turnOutline");
const {
  readHubConfig,
  resolveEffectiveWorkspaceStateDb,
} = require("./workspaceBridge");

class SideChatTurnRailProvider {
  // 初始化单家模型的右侧悬浮轮次轨实例及状态缓存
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
    this._externalDragActive = false;
    this._externalDragSafetyTimer = null;
    this._lastTurnCount = 0;
    this._lastSig = "";
    this._lastTargetSessionId = "";
  }

  // VS Code 首次渲染该悬浮 Webview 视图时绑定 HTML、消息监听与可见性轮询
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
          this._railUiMode = this._externalDragActive ? "dropzone" : "sensor";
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

    this._applyViewTitle();
    if (!webviewView.visible) {
      try {
        webviewView.show(true);
      } catch {}
    }
    this.refresh(true);
    if (webviewView.visible) {
      this._startPolling();
    }
  }

  // 当左侧树开始或结束拖拽本地文件时，同步展开或收起右侧 Side Chat 的附件拖放接力区（内置 12s 安全超时防卡死）
  setExternalDragActive(active = false) {
    if (this._externalDragSafetyTimer) {
      clearTimeout(this._externalDragSafetyTimer);
      this._externalDragSafetyTimer = null;
    }
    const next = Boolean(active);
    this._externalDragActive = next;
    if (next) {
      this._railUiMode = "dropzone";
      this._externalDragSafetyTimer = setTimeout(() => {
        this._externalDragSafetyTimer = null;
        if (this._externalDragActive) {
          this.setExternalDragActive(false);
        }
      }, 12000);
    } else if (this._railUiMode === "dropzone") {
      this._railUiMode = "sensor";
    }
    this._applyViewTitle();
    try {
      this._view?.webview?.postMessage({ type: "externalDragState", active: next });
    } catch {}
  }

  // 通过更新视图标题（映射至 DOM `aria-label`）让 `glass.css` 实时切换悬浮层宽度档位
  _applyViewTitle() {
    if (!this._view) return;
    const desired = resolveTurnRailTitle(this._lastTurnCount, this._railUiMode);
    if (this._view.title !== desired) {
      this._view.title = desired;
    }
  }

  // 处理前端发来的准备就绪、悬浮宽度切换、拖拽附件转发以及点击节点原地跳转消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ready":
        this._railUiMode = "sensor";
        this.refresh(true);
        break;

      case "setRailUiState": {
        const m =
          msg.mode === "dropzone"
            ? "dropzone"
            : msg.mode === "preview"
              ? "preview"
              : msg.mode === "rail"
                ? "rail"
                : "sensor";
        if (m !== "dropzone" && this._externalDragActive) {
          this.setExternalDragActive(false);
        }
        this._railUiMode = m;
        this._applyViewTitle();
        break;
      }

      case "attachDroppedFiles": {
        if (this._externalDragSafetyTimer) {
          clearTimeout(this._externalDragSafetyTimer);
          this._externalDragSafetyTimer = null;
        }
        this._externalDragActive = false;
        this._railUiMode = "sensor";
        this._applyViewTitle();

        const filePaths = [];
        for (const fp of Array.isArray(msg.filePaths) ? msg.filePaths : []) {
          if (typeof fp === "string" && fp.trim()) filePaths.push(fp.trim());
        }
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

      case "jumpToSessionTurn": {
        const targetHarness = msg.harness || this._harness;
        const liveFocused =
          targetHarness === this._harness ? this._detectLiveFocusedSession() : null;
        const vp = this._getViewProvider ? this._getViewProvider() : null;
        const openKey = vp?.getOpenSessionState?.()?.openSessionKey || "";
        const alreadyOpen = Boolean(
          (liveFocused?.sessionId && liveFocused.sessionId === msg.sessionId) ||
            (!liveFocused?.isHomeScreen &&
              !liveFocused?.sessionId &&
              openKey === `${targetHarness}:${msg.sessionId}`)
        );
        const res = await this._bridge.jumpToSideChatTurn(this._registry, {
          harness: targetHarness,
          sessionId: msg.sessionId,
          sessionTitle: msg.sessionTitle || "",
          projectPath: msg.projectPath || "",
          turnIndex: Number(msg.turnIndex) || 0,
          turnNumber: Number(msg.turnNumber) || 1,
          totalTurns: Number(msg.totalTurns) || 1,
          prompt: msg.prompt || "",
          alreadyOpenInSideChat: alreadyOpen,
        });
        if (this._view?.webview && res && res.navigatedInPlace === false) {
          this._view.webview.postMessage({
            type: "turnJumpUnsupported",
            sessionId: msg.sessionId,
            jumpReqId: msg.jumpReqId || 0,
            totalTurns: Number(msg.totalTurns) || 1,
            shortcutHint: res.shortcutHint || "",
            reason: res.reason || "",
          });
        }
        break;
      }

      default:
        break;
    }
  }

  // 实时探测右侧当前模型面板里真正处于打开焦点态的会话（供点击跳转前即时校验，防止误在旧对话或回退会话上发步进命令）
  _detectLiveFocusedSession(validIds = null) {
    const effStorageDb = resolveEffectiveWorkspaceStateDb({
      storageDbPath: this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    });
    return this._registry.detectFocusedSession(this._harness, {
      storageDbPath: effStorageDb || this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
      validSessionIds: validIds,
    });
  }

  // 解析当前右侧 Side Chat 面板里实际正在展示的那条对话，并在用户在右侧切对话时反向同步左栏高亮
  _resolveTargetSession(sessions) {
    const harnessSessions = (sessions || []).filter((s) => s.harness === this._harness);
    if (harnessSessions.length === 0) return null;

    const validIds = harnessSessions.map((s) => s.id);
    const detected = this._detectLiveFocusedSession(validIds);
    const detectedHit = detected?.sessionId
      ? harnessSessions.find((s) => s.id === detected.sessionId) || null
      : null;

    const vp = this._getViewProvider ? this._getViewProvider() : null;
    const openState = vp
      ? vp.getOpenSessionState()
      : { openSessionKey: "", selectedAt: 0, launchLocked: false };
    const openKey = openState?.openSessionKey || "";
    const selectedAt = Number(openState?.selectedAt || 0);
    const launchLocked = Boolean(openState?.launchLocked);
    let openHit = null;
    if (openKey && openKey.startsWith(`${this._harness}:`)) {
      const sid = openKey.slice(this._harness.length + 1);
      openHit = harnessSessions.find((s) => s.id === sid) || null;
    }

    const withinLeftClickGrace = Boolean(
      openHit && (launchLocked || (selectedAt > 0 && Date.now() - selectedAt < 2500))
    );

    // 当右侧处于开始页、会话列表页或新建空白对话页时，除左栏刚点击打开对话的过渡窗口外一律返回 null 彻底隐藏追踪节点轨
    if (detected?.isHomeScreen) {
      if (
        withinLeftClickGrace &&
        (launchLocked || !detected.focusedAt || selectedAt >= Number(detected.focusedAt))
      ) {
        return openHit;
      }
      return null;
    }

    if (
      openHit &&
      (withinLeftClickGrace ||
        (!detectedHit && selectedAt > 0) ||
        (selectedAt > 0 && selectedAt >= Number(detected?.focusedAt || 0)))
    ) {
      return openHit;
    }
    if (detectedHit) {
      if (
        !launchLocked &&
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

    return null;
  }

  // 重新提取当前焦点会话的轮次大纲；仅当轮次数量或最新提问/回复内容发生变化时才向前端发消息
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
      const nextSid = target?.id || "";
      if (nextSid !== this._lastTargetSessionId) {
        this._lastTargetSessionId = nextSid;
        this._bridge.invalidateTurnCursor?.(this._harness);
      }

      const outline = target ? extractSessionTurnOutline(target, { maxTurns: 240 }) : null;
      const count = outline?.turns?.length || 0;
      let contentHash = 2166136261;
      if (outline && Array.isArray(outline.turns)) {
        for (const t of outline.turns) {
          const slice = `${t.turnId || ""}|${t.prompt || ""}|${(t.response || "").slice(0, 120)}`;
          for (let i = 0; i < slice.length; i++) {
            contentHash ^= slice.charCodeAt(i);
            contentHash = Math.imul(contentHash, 16777619);
          }
        }
      }
      const sig = outline
        ? `${outline.harness}:${outline.sessionId}:${outline.totalTurns}:${count}:${contentHash >>> 0}`
        : "empty";

      this._lastTurnCount = count;
      if (count <= 0 && this._railUiMode !== "dropzone" && !this._externalDragActive) {
        this._railUiMode = "sensor";
      }
      this._applyViewTitle();

      if (!force && sig === this._lastSig) return;
      this._lastSig = sig;
      this._view.webview.postMessage({ type: "turnOutlineState", outline });
    } catch {}
  }

  // 面板可见期间以 1.1s 轻量轮询焦点会话与新轮次变化（底层有 stat 缓存，无变更零磁盘读取）
  _startPolling() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      if (this._view?.visible) this.refresh(false);
    }, 1100);
  }

  // 面板隐藏或销毁时立刻停止轮询定时器
  _stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  // 清理当前 Webview 实例绑定的事件订阅
  _clearViewDisposables() {
    for (const d of this._disposables) {
      try {
        d.dispose();
      } catch {}
    }
    this._disposables = [];
  }

  // 扩展卸载时彻底释放定时器与所有监听器
  dispose() {
    if (this._externalDragSafetyTimer) {
      clearTimeout(this._externalDragSafetyTimer);
      this._externalDragSafetyTimer = null;
    }
    this._stopPolling();
    this._clearViewDisposables();
  }
}

module.exports = { SideChatTurnRailProvider };
