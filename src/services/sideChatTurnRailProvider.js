/**
 * 右侧 Side Chat 左边界对话轮次微缩追踪轨控制器（Antigravity · Codex · Claude Code 各挂载一枚）：
 * - 直接挂载在三家模型的右侧 Side Chat 容器内，配合 `themes/glass.css` 隐形悬浮于聊天框左边缘；
 * - 实时追踪该家模型当前正在打开的会话，自动推送最新轮次目录，并处理圆点点击跳转与跨边栏拖拽附件。
 */
"use strict";

const { resolveSessionFocus } = require("../core/sessionFocus");

const vscode = require("vscode");
const { deliverSideChatDrop } = require("./sideChatAttachments");
const { buildTurnRailHtml } = require("../ui/turnRailTemplate");
const { turnNavigationContext, matchOutlineTurn, extractSessionTurnOutline, resolveTurnRailTitle } = require("../core/turnOutline");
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
    finderDrops = null,
    storageDbPath = "",
    globalStorageDbPath = "",
  }) {
    this._harness = harnessId;
    this._extensionUri = extensionUri;
    this._registry = registry;
    this._bridge = bridge;
    this._getViewProvider = getViewProvider;
    this._finderDrops = finderDrops;
    this._storageDbPath = storageDbPath;
    this._globalStorageDbPath = globalStorageDbPath;

    this._view = null;
    this._disposables = [];
    this._pollTimer = null;
    this._railUiMode = "sensor";
    this._previewTimer = null;
    this._pendingDrops = new Map();
    this._dragRevision = 0;
    this._externalDragActive = false;
    this._externalDragSafetyTimer = null;
    this._lastTurnCount = 0;
    this._lastSig = "";
    this._lastTargetSessionId = "";
    this._outline = null;
    this._pendingTurn = null;
    this._selectedTurn = null;
  }

  // VS Code 首次渲染该悬浮 Webview 视图时绑定 HTML、消息监听与可见性轮询
  resolveWebviewView(webviewView) {
    this._stopPolling();
    this._clearViewDisposables();
    this._pendingTurn = null;
    this._clearPreview();
    this._pendingDrops.clear();
    this._view = webviewView;
    this._outline = null;
    this._railUiMode = this._externalDragActive ? "dropzone" : "sensor";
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
        this._clearPreview();
        this._finderDrops?.setVisible(this._harness, this, webviewView.visible);
        if (!webviewView.visible) this._pendingDrops.clear();
        if (webviewView.visible) {
          this._railUiMode = this._externalDragActive ? "dropzone" : "sensor";
          this.refresh(true);
          this._startPolling();
        } else {
          this._railUiMode = "sensor";
          this._applyViewTitle();
          this._stopPolling();
          this._pendingTurn = null;
          this._bridge.invalidateTurnCursor?.(this._harness);
        }
      }),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._clearPreview();
          this._finderDrops?.setVisible(this._harness, this, false);
          this._pendingDrops.clear();
          this._view = null;
          this._stopPolling();
          this._pendingTurn = null;
          this._bridge.invalidateTurnCursor?.(this._harness);
        }
        this._clearViewDisposables();
      })
    );

    this._finderDrops?.setVisible(this._harness, this, webviewView.visible);
    this._applyViewTitle();
    if (webviewView.visible) {
      this.refresh(true);
      this._startPolling();
    }
  }

  // 宿主先扩大命中范围，省去等待前端回信的一次往返。实际拖入后由接收面板管理投递区。
  async previewFileDrag(active) {
    if (!this._view?.visible || this._externalDragActive) return;
    this._clearPreview();
    if (active && this._railUiMode !== "dropzone") {
      this._previewTimer = setTimeout(() => {
        this._previewTimer = null;
        this._applyViewTitle();
      }, 1400);
    }
    this._applyViewTitle();
    const pending = this._previewTimer;
    let sent = false;
    try {
      sent = await this._view.webview.postMessage({ type: "previewFileDrag", active, revision: this._dragRevision });
    } catch {
      // 面板可能已被销毁或换代，不能用旧请求关闭后来的拖拽。
    }
    if (!sent && pending && this._previewTimer === pending) {
      this._clearPreview();
      this._applyViewTitle();
    }
  }

  // 前端确认、面板销毁或其他来源接手时，清理尚未确认的预热。
  _clearPreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = null;
  }

  // 当左侧树开始或结束拖拽本地文件时，同步展开或收起右侧 Side Chat 的附件拖放接力区（内置 12s 安全超时防卡死）
  setExternalDragActive(active = false) {
    this._clearPreview();
    if (this._externalDragSafetyTimer) {
      clearTimeout(this._externalDragSafetyTimer);
      this._externalDragSafetyTimer = null;
    }
    const next = Boolean(active);
    if (next !== this._externalDragActive) this._dragRevision++;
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
    this._postExternalDragState();
  }

  // 重放当前拖拽状态以修复新挂载或延迟消息造成的前端偏差，不续期拖拽安全超时。
  _postExternalDragState() {
    try {
      this._view?.webview?.postMessage({ type: "externalDragState", active: this._externalDragActive, revision: this._dragRevision });
    } catch {}
  }

  // 通过更新视图标题（映射至 DOM `aria-label`）让 `glass.css` 实时切换悬浮层宽度档位
  _applyViewTitle() {
    if (!this._view) return;
    const desired = resolveTurnRailTitle(this._lastTurnCount, this._previewTimer ? "dropzone" : this._railUiMode);
    if (this._view.title !== desired) {
      this._view.title = desired;
    }
  }

  // 处理前端发来的准备就绪、悬浮宽度切换、拖拽附件转发以及点击节点原地跳转消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ready":
        this._railUiMode = this._externalDragActive ? "dropzone" : "sensor";
        this.refresh(true);
        if (this._externalDragActive || this._dragRevision) this._postExternalDragState();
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
        if (m === "sensor" && msg.dropReceived) {
          if (msg.dragRevision === this._dragRevision) this.setExternalDragActive(false);
          if (Number.isSafeInteger(msg.dropId) && this._view?.visible) {
            // 文件读取是异步的，每批独立绑定松手时的会话。读取失败时限制未完成记录数。
            if (this._pendingDrops.size >= 32) this._pendingDrops.delete(this._pendingDrops.keys().next().value);
            this._pendingDrops.set(msg.dropId, this._attachmentTarget());
          }
          break;
        }
        if (m === "dropzone" && (msg.dragRevision ?? 0) !== this._dragRevision) {
          this._postExternalDragState();
          break;
        }
        if (m !== "dropzone" && this._externalDragActive) {
          // 左栏与轮次轨属于不同 Webview，旧悬停消息不能取消仍在进行的文件拖拽。
          this._railUiMode = "dropzone";
          this._applyViewTitle();
          this._postExternalDragState();
          break;
        }
        if (m === "dropzone") this._clearPreview();
        this._railUiMode = m;
        this._applyViewTitle();
        break;
      }

      case "attachDroppedFiles": {
        if (msg.dragRevision === undefined) {
          this.setExternalDragActive(false);
        }
        const view = this._view;
        const target = this._pendingDrops.get(msg.dropId);
        this._pendingDrops.delete(msg.dropId);
        const isCurrentTarget = () => view?.visible && this._view === view &&
          (msg.dropId === undefined || (target !== undefined && target === this._attachmentTarget()));
        await deliverSideChatDrop(vscode, this._bridge, this._registry, this._harness, msg, isCurrentTarget);
        break;
      }

      case "jumpToSessionTurn":
        await this._jumpToTurn(msg);
        break;

      default:
        break;
    }
  }

  // 新对话也允许添加文件。轮次目录关闭时仍核对原生侧聊的焦点。
  _attachmentTarget() {
    try {
      const live = this._detectLiveFocusedSession();
      if (live?.isHomeScreen) return "";
      if (live?.sessionId) return live.sessionId;
    } catch {}
    return this._lastTargetSessionId;
  }

  // 点击属于发来消息的侧聊面板；左侧工作区筛选和正在运行的其他模型不决定跳转目标。
  async _jumpToTurn(msg) {
    const view = this._view;
    if (view?.visible) this.refresh();
    const outline = this._outline;
    const reply = (status, reason = "", shortcutHint = "") => {
      if (view && this._view === view) return view.webview.postMessage({
        type: "turnJumpResult", status, reason, shortcutHint,
        sessionId: msg.sessionId, jumpReqId: msg.jumpReqId, turnIndex: msg.turnIndex,
      });
    };
    if (!view?.visible || !outline || msg.harness !== this._harness ||
        msg.sessionId !== outline.sessionId) return reply("failed", "session_changed");
    const turn = matchOutlineTurn(outline, { ...msg, index: msg.turnIndex });
    if (!turn) {
      this.refresh(true);
      return reply("failed", "outline_changed");
    }
    const request = { turn, total: outline.totalTurns };
    try {
      const storageDbPath = resolveEffectiveWorkspaceStateDb({
        storageDbPath: this._storageDbPath, globalStorageDbPath: this._globalStorageDbPath,
      }) || this._storageDbPath;
      const readFocus = () => this._detectLiveFocusedSession(null, storageDbPath);
      const native = readFocus();
      const matchesSession = observed => {
        const state = this._getViewProvider?.()?.getOpenSessionState(this._harness);
        return !observed?.isHomeScreen && !observed?.navigationContextChanged &&
          (!observed?.sessionId || observed.sessionId === outline.sessionId) &&
          resolveSessionFocus(this._harness, state, observed) === this._harness + ":" + outline.sessionId;
      };
      if (!matchesSession(native)) {
        this.refresh(true);
        return reply("failed", "session_changed");
      }
      this._pendingTurn = request;
      const context = turnNavigationContext(outline, native, readFocus, storageDbPath);
      const result = await this._bridge.jumpToSideChatTurn(this._registry, {
        harness: this._harness, sessionId: outline.sessionId, sessionTitle: outline.sessionTitle,
        projectPath: outline.projectPath, turnIndex: turn.index, turnNumber: turn.turnNumber,
        totalTurns: outline.totalTurns, prompt: turn.prompt,
        promptIsUnique: turn.uniquePrompt === true,
        ...context,
      });
      if (this._pendingTurn !== request) return reply("failed", "outline_changed");
      if (result?.ok && (!view.visible || this._view !== view || !matchesSession(context.readNativeSessionId()) ||
          (result.harness != null && result.harness !== this._harness) ||
          (result.sessionId != null && result.sessionId !== outline.sessionId))) {
        this.refresh(true);
        return reply("failed", "session_changed");
      }
      if (result?.turnIndex != null && result.turnIndex !== turn.index) return reply("failed", "outline_changed");
      const status = result?.navigationStatus === "dispatched" ? "dispatched" :
        result?.ok && result.navigatedInPlace === true ? "confirmed" : "failed";
      if (status === "confirmed") this._selectedTurn = turn;
      return reply(status, result?.reason || (result?.cancelled ? "cancelled" : ""), result?.shortcutHint);
    } catch {
      return reply("failed", "navigation_error");
    } finally {
      if (this._pendingTurn === request) this._pendingTurn = null;
    }
  }

  // 实时探测右侧当前模型面板里真正处于打开焦点态的会话（供点击跳转前即时校验，防止误在旧对话或回退会话上发步进命令）
  _detectLiveFocusedSession(validIds = null, resolvedDb = "") {
    const effStorageDb = resolvedDb || resolveEffectiveWorkspaceStateDb({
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

    const detected = this._detectLiveFocusedSession();
    const vp = this._getViewProvider?.();
    const state = vp?.getOpenSessionState(this._harness);
    if (detected?.sessionId && !harnessSessions.some((s) => s.id === detected.sessionId)) return null;
    vp?.observeSideChatFocus?.(this._harness, harnessSessions, detected);
    const key = resolveSessionFocus(this._harness, state, detected);
    return harnessSessions.find((s) => this._harness + ":" + s.id === key) || null;
  }

  // 重新提取当前焦点会话的轮次大纲；仅当轮次数量或最新提问/回复内容发生变化时才向前端发消息
  refresh(force = false) {
    if (!this._view || (!this._view.visible && !force)) return;
    try {
      const cfg = readHubConfig();
      if (cfg.sideChatTurnRail === false) {
        if (!force && this._lastSig === "disabled") return;
        this._lastSig = "disabled";
        if (this._lastTargetSessionId) this._bridge.invalidateTurnCursor?.(this._harness);
        this._lastTargetSessionId = "";
        this._selectedTurn = null;
        this._pendingTurn = null;
        this._lastTurnCount = 0;
        this._outline = null;
        // 轮次目录开关不控制附件接力；即使没有轮次，也保留当前文件投递区。
        if (this._externalDragActive) this._railUiMode = "dropzone";
        else if (this._railUiMode !== "dropzone") this._railUiMode = "sensor";
        this._applyViewTitle();
        this._view.webview.postMessage({ type: "turnOutlineState", outline: null });
        return;
      }

      const snap = this._registry.loadAll(cfg);
      const target = this._resolveTargetSession(snap.sessions);
      const nextSid = target?.id || "";
      if (nextSid !== this._lastTargetSessionId) {
        this._lastTargetSessionId = nextSid;
        this._selectedTurn = null;
        this._pendingTurn = null;
        this._bridge.invalidateTurnCursor?.(this._harness);
      }

      const outline = target ? extractSessionTurnOutline(target, { maxTurns: 240, spreadHistory: true, preserveTurn: this._pendingTurn?.turn || this._selectedTurn }) : null;
      const pending = this._pendingTurn;
      if (pending && (!outline || outline.totalTurns !== pending.total || !matchOutlineTurn(outline, pending.turn))) {
        this._pendingTurn = null;
        this._bridge.invalidateTurnCursor?.(this._harness);
      }
      const previous = this._outline;
      this._outline = outline;
      const count = outline?.turns.length || 0;
      if (!force && previous && outline && previous.sessionId === outline.sessionId &&
          previous.sessionTitle === outline.sessionTitle && previous.projectPath === outline.projectPath &&
          previous.totalTurns === outline.totalTurns && previous.turns.length === count &&
          outline.turns.every((turn, index) => previous.turns[index] === turn)) return;
      // 比较实际送入 Webview 的完整公开摘要、附件和时间戳，源未改变时直接复用轮次对象。
      const sig = JSON.stringify(outline);

      this._lastTurnCount = count;
      if (count <= 0 && this._railUiMode !== "dropzone" && !this._externalDragActive) {
        this._railUiMode = "sensor";
      }
      this._applyViewTitle();

      if (!force && sig === this._lastSig) return;
      this._lastSig = sig;
      this._view.webview.postMessage({ type: "turnOutlineState", outline });
    } catch {
      this._outline = null;
      this._lastSig = "";
      this._pendingTurn = null;
      this._lastTurnCount = 0;
      this._bridge.invalidateTurnCursor?.(this._harness);
      this._applyViewTitle();
      this._view?.webview.postMessage({ type: "turnOutlineState", outline: null });
    }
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
    this._clearPreview();
    this._finderDrops?.setVisible(this._harness, this, false);
    if (this._externalDragSafetyTimer) {
      clearTimeout(this._externalDragSafetyTimer);
      this._externalDragSafetyTimer = null;
    }
    this._stopPolling();
    this._pendingTurn = null;
    this._pendingDrops.clear();
    this._view = null;
    this._bridge?.invalidateTurnCursor?.(this._harness);
    this._clearViewDisposables();
  }
}

module.exports = { SideChatTurnRailProvider };
