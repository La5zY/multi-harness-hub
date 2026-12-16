/**
 * 右侧 Side Chat 左边界对话轮次微缩追踪轨控制器（Antigravity · Codex · Claude Code 各挂载一枚）：
 * - 直接挂载在三家模型的右侧 Side Chat 容器内，配合 `themes/glass.css` 隐形悬浮于聊天框左边缘；
 * - 实时追踪该家模型当前正在打开的会话，自动推送最新轮次目录，并处理圆点点击跳转与跨边栏拖拽附件。
 */
"use strict";

const { resolveSessionFocus } = require("../core/sessionFocus");

const vscode = require("vscode");
const {
  captureAttachmentTarget,
  createPendingDropTracker,
  getSerialQueueFor,
  deliverSideChatDrop,
  showAttachmentTimeoutWarning,
} = require("./sideChatAttachments");
const { buildTurnRailHtml } = require("../ui/turnRailTemplate");
const { turnNavigationContext, matchOutlineTurn, extractSessionTurnOutline,
  readTurnContent, projectTurnOutline, resolveTurnRailTitle } = require("../core/turnOutline");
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
    this._viewRevision = 0;
    this._disposables = [];
    this._pollTimer = null;
    this._railUiMode = "sensor";
    this._previewTimer = null;
    this._nativeImageUntil = 0;
    this._dropTracker = createPendingDropTracker();
    this._enqueueDelivery = getSerialQueueFor(bridge, harnessId);
    this._dragRevision = 0;
    this._externalDragActive = false;
    this._externalDragSafetyTimer = null;
    this._lastTurnCount = 0;
    this._lastSig = "";
    this._lastTargetSessionId = "";
    this._target = null;
    this._outline = null;
    this._pendingTurn = null;
    this._selectedTurn = null;
    this._center = null;
  }

  // VS Code 首次渲染该悬浮 Webview 视图时绑定 HTML、消息监听与可见性轮询
  resolveWebviewView(webviewView) {
    if (this._view) this._detachView({ replacing: true });
    this._view = webviewView;
    this._outline = null;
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

    // 旧面板的事件可能已排进队列。它们不能写入新面板或释放新订阅。
    let wasVisible = Boolean(webviewView.visible);
    const syncVisibility = (isTransition = false) => {
      if (this._view !== webviewView) return;
      const nowVisible = Boolean(webviewView.visible);
      const becameVisible = isTransition && !wasVisible && nowVisible;
      wasVisible = nowVisible;
      this._finderDrops?.setVisible(this._harness, this, nowVisible);
      if (nowVisible) {
        if (becameVisible) {
          this._getViewProvider?.()?.handleSideChatHarnessSwitched?.(this._harness);
        }
        this._syncVisibleView();
        this._startPolling();
      } else {
        this._suspendView();
        this._applyViewTitle();
      }
    };
    this._disposables.push(
      webviewView.webview.onDidReceiveMessage(msg => {
        if (this._view === webviewView && webviewView.visible) this._handleMessage(msg).catch(() => {});
      }),
      webviewView.onDidChangeVisibility(() => syncVisibility(true)),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) this._detachView();
      })
    );
    syncVisibility(false);
  }

  // 初次显示、恢复可见和脚本就绪时都需要当前目录和拖放状态。
  _syncVisibleView() {
    this._railUiMode = this._externalDragActive ? "dropzone" : "sensor";
    this.refresh(true);
    if (this._externalDragActive || this._dragRevision) this._postExternalDragState();
  }

  // 宿主先扩大命中范围，省去等待前端回信的一次往返。实际拖入后由接收面板管理投递区。
  async previewFileDrag(active, nativeImages) {
    if (!this._view?.visible || this._externalDragActive) return;
    const now = Date.now();
    if (nativeImages) {
      // 上一批可能还在等待 drop。新图片批次立即让出输入框，并使旧投递区的延迟展开失效。
      if (now >= this._nativeImageUntil) {
        this._dragRevision++;
        this.setExternalDragActive(false);
      }
      this._nativeImageUntil = now + 1400;
      return;
    }
    // Finder 的下一批文件立即接管。仅途经左栏或 Nexus 的预热不能覆盖纯图片拖放。
    if (nativeImages === false) this._nativeImageUntil = 0;
    if (active && now < this._nativeImageUntil) return;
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
    this._nativeImageUntil = 0;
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
        this._syncVisibleView();
        break;

      case "setRailUiState": {
        const m = ["dropzone", "preview", "rail"].includes(msg.mode) ? msg.mode : "sensor";
        if (m === "sensor" && msg.dropReceived) {
          if (msg.dragRevision === this._dragRevision) this.setExternalDragActive(false);
          if (Number.isSafeInteger(msg.dropId) && this._view?.visible) {
            // 文件读取并行回传，松手登记时即在共享队列占位并绑定当下会话，超时未收到载荷时自动释放并提示重试。
            const revision = this._viewRevision;
            const target = this._captureAttachmentTarget();
            this._dropTracker.register(msg.dropId, {
              queue: this._enqueueDelivery,
              value: target,
              isTargetValid: () => this._viewRevision === revision && Boolean(this._view?.visible) && Boolean(target?.()),
              onTimeout: () => showAttachmentTimeoutWarning(vscode.window, this._harness),
            });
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
        const revision = this._viewRevision;
        if (msg.dropId === undefined) {
          const target = this._captureAttachmentTarget();
          const isCurrentTarget = () => this._viewRevision === revision && this._view?.visible && target?.();
          await this._enqueueDelivery(() =>
            deliverSideChatDrop(vscode, this._bridge, this._registry, this._harness, msg, isCurrentTarget, undefined, this._enqueueDelivery)
          );
          break;
        }
        const consumed = this._dropTracker.consume(msg.dropId);
        if (consumed.status === "expired") {
          break;
        }
        const target = consumed.value;
        const isCurrentTarget = () => this._viewRevision === revision && this._view?.visible && target?.();
        const effectiveMsg = consumed.status === "missing" && msg.previewOnly ? { ...msg, previewOnly: false } : msg;
        const runDelivery = () =>
          deliverSideChatDrop(vscode, this._bridge, this._registry, this._harness, effectiveMsg, isCurrentTarget, undefined, this._enqueueDelivery);
        if (consumed.slot) {
          await consumed.slot.fulfill(runDelivery);
        } else {
          await runDelivery();
        }
        break;
      }

      case "jumpToSessionTurn":
        await this._jumpToTurn(msg);
        break;

      case "turnRange": {
        if (!this._view?.visible || this._externalDragActive || this._railUiMode === "dropzone") break;
        this.refresh(false, true);
        if (!this._outline || msg.sessionId !== this._outline.sessionId ||
            msg.totalTurns !== this._outline.totalTurns || msg.harness !== this._harness) break;
        if (msg.refreshTurn) {
          // 只更新正在阅读的公开答复，不因日志追加重新发起一次原生跳转。
          const turn = matchOutlineTurn(this._outline, msg.refreshTurn);
          if (turn) this._view.webview.postMessage({ type: "turnTextUpdate", sessionId: msg.sessionId,
            turn, content: readTurnContent(turn) });
        } else if (msg.center == null) {
          this._center = null;
          this.refresh(true, true);
        } else if (Number.isSafeInteger(msg.center) && this._outline.turns[msg.center]) {
          this._postRange(msg.center, msg.jump === true, msg.focus === true);
        }
        break;
      }

      default:
        break;
    }
  }

  // 右侧可见面板等价于明确指定模型。单独挂载时也必须能核验原生焦点。
  _captureAttachmentTarget() {
    return this._getViewProvider?.()?.captureSideChatAttachment?.(this._harness, true).isCurrent
      ?? captureAttachmentTarget(() => this._detectLiveFocusedSession());
  }

  // 滚动、输入轮次号和命令面板共用一份完整索引。指定范围后仍要通过正常点击路径复查身份。
  _postRange(center, jump, focus = false) {
    this._center = center;
    const outline = projectTurnOutline(this._outline, { center });
    this._lastSig = JSON.stringify(outline);
    return this._view.webview.postMessage({ type: "turnOutlineState", outline, jumpIndex: jump ? center : undefined, focusIndex: focus ? center : undefined });
  }

  async selectTurn(sessionId, turn) {
    if (!this._view?.visible || this._externalDragActive || this._railUiMode === "dropzone") return false;
    this.refresh(false, true);
    if (this._outline?.sessionId !== sessionId || !matchOutlineTurn(this._outline, turn)) return false;
    return this._postRange(turn.index, true);
  }

  // 点击属于发来消息的侧聊面板；左侧工作区筛选和正在运行的其他模型不决定跳转目标。
  async _jumpToTurn(msg) {
    const view = this._view;
    const revision = this._viewRevision;
    if (view?.visible) this.refresh(false, true);
    const outline = this._outline;
    const reply = (status, reason = "", shortcutHint = "", content) => {
      if (view && this._view === view && this._viewRevision === revision && (view.visible || !content)) return view.webview.postMessage({
        type: "turnJumpResult", status, reason, shortcutHint, content,
        sessionId: msg.sessionId, jumpReqId: msg.jumpReqId, turnIndex: msg.turnIndex,
      });
    };
    if (!view?.visible || !outline || this._externalDragActive || this._railUiMode === "dropzone" || msg.harness !== this._harness ||
        msg.sessionId !== outline.sessionId) return reply("failed", "session_changed");
    const turn = matchOutlineTurn(outline, { ...msg, index: msg.turnIndex });
    if (!turn) {
      this.refresh(true);
      return reply("failed", "outline_changed");
    }
    const request = { turn, total: outline.totalTurns };
    try {
      const storageDbPath = this._resolveStorageDb();
      const readFocus = () => this._detectLiveFocusedSession(storageDbPath);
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
      const instant = msg.nativeOnly !== true;
      const content = instant && readTurnContent(turn);
      if (content) reply("transcript", "", "", content);
      const context = turnNavigationContext(outline, native, readFocus, storageDbPath, instant);
      const result = await this._bridge.jumpToSideChatTurn(this._registry, {
        harness: this._harness, sessionId: outline.sessionId, sessionTitle: outline.sessionTitle,
        projectPath: outline.projectPath, turnIndex: turn.index, turnNumber: turn.turnNumber,
        totalTurns: outline.totalTurns, prompt: turn.prompt,
        promptIsUnique: turn.uniquePrompt === true, instant,
        ...context,
      });
      if (this._pendingTurn === request && this._view === view) this.refresh(false, true);
      if (this._pendingTurn !== request) return reply("failed", "outline_changed");
      if (!view.visible || this._view !== view || !matchesSession(context.readNativeSessionId()) ||
          (result?.harness != null && result.harness !== this._harness) ||
          (result?.sessionId != null && result.sessionId !== outline.sessionId)) {
        this.refresh(true);
        return reply("failed", "session_changed");
      }
      if (result?.turnIndex != null && result.turnIndex !== turn.index) return reply("failed", "outline_changed");
      if (content && result?.reason === "use_transcript") return reply("local");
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

  // 同一次跳转固定窗口数据库，逐步复核焦点时不重新扫描所有工作区。
  _resolveStorageDb() {
    return resolveEffectiveWorkspaceStateDb({
      storageDbPath: this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    }) || this._storageDbPath;
  }

  // 原生焦点可能属于刚创建、尚未进入左侧列表的对话，不能用旧列表过滤。
  _detectLiveFocusedSession(storageDbPath = this._resolveStorageDb()) {
    return this._registry.detectFocusedSession(this._harness, {
      storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    });
  }

  // 解析右侧面板实际展示的对话。左栏高亮由用户手动选择，独立于轨道焦点。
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
  refresh(force = false, interactive = false) {
    if (!this._view?.visible) return;
    try {
      const cfg = readHubConfig();
      if (cfg.sideChatTurnRail === false) {
        if (!force && this._lastSig === "disabled") return;
        this._lastSig = "disabled";
        if (this._lastTargetSessionId) this._bridge.invalidateTurnCursor?.(this._harness);
        this._lastTargetSessionId = "";
        this._target = null;
        this._selectedTurn = null;
        this._center = null;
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

      // 滚轮与连续点击只复查前台线程及其原生记录。定时刷新、切换线程时才重建跨项目视图。
      const focus = interactive && this._target && this._detectLiveFocusedSession();
      const target = focus && !focus.isHomeScreen && focus.sessionId === this._target.id
        ? this._target : this._resolveTargetSession(this._registry.loadAll(cfg).sessions);
      this._target = target;
      const nextSid = target?.id || "";
      if (nextSid !== this._lastTargetSessionId) {
        this._lastTargetSessionId = nextSid;
        this._center = null;
        this._selectedTurn = null;
        this._pendingTurn = null;
        this._bridge.invalidateTurnCursor?.(this._harness);
      }

      const full = target ? extractSessionTurnOutline(target, { maxTurns: Infinity }) : null;
      const pending = this._pendingTurn;
      if (pending && (!full || full.totalTurns !== pending.total || !matchOutlineTurn(full, pending.turn))) {
        this._pendingTurn = null;
        this._bridge.invalidateTurnCursor?.(this._harness);
      }
      const previous = this._outline;
      this._outline = full;
      if (!force && previous && full && previous.sessionId === full.sessionId && previous.turns === full.turns &&
          previous.sessionTitle === full.sessionTitle && previous.projectPath === full.projectPath) return;
      const outline = full ? projectTurnOutline(full, {
        center: this._center,
        preserveTurn: this._pendingTurn?.turn || this._selectedTurn,
      }) : null;
      const count = outline?.turns.length || 0;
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
      this._target = null;
      this._outline = null;
      this._lastSig = "";
      this._pendingTurn = null;
      this._lastTurnCount = 0;
      this._bridge.invalidateTurnCursor?.(this._harness);
      this._applyViewTitle();
      this._view?.webview.postMessage({ type: "turnOutlineState", outline: null });
    }
  }

  // 面板可见期间每 1.1 秒检查焦点与轮次变化。
  _startPolling() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => this.refresh(), 1100);
  }

  // 隐藏、重挂、销毁都中止当前一轮交互。读取文件期间即使同一面板再次显示，也要重新拖入。
  _suspendView() {
    this._target = null;
    this._viewRevision++;
    this._nativeImageUntil = 0;
    this._clearPreview();
    this._dropTracker.cancelAll();
    this._pendingTurn = null;
    this._center = null;
    this._railUiMode = "sensor";
    clearInterval(this._pollTimer);
    this._pollTimer = null;
    this._bridge?.invalidateTurnCursor?.(this._harness);
  }

  // 重挂时由新面板直接更新可见性，避免停止后立即重启同一个 Finder 观察进程。
  _detachView({ replacing = false } = {}) {
    this._view = null;
    this._suspendView();
    if (!replacing) this._finderDrops?.setVisible(this._harness, this, false);
    for (const d of this._disposables) {
      try {
        d.dispose();
      } catch {}
    }
    this._disposables = [];
  }

  // 扩展卸载时彻底释放定时器与所有监听器
  dispose() {
    if (this._view) this._detachView();
    clearTimeout(this._externalDragSafetyTimer);
    this._externalDragSafetyTimer = null;
  }
}

module.exports = { SideChatTurnRailProvider };
