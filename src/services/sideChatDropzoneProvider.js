/**
 * 右侧 Side Chat 透明文件拖拽投递与面板焦点感知控制器（Antigravity · Codex · Claude Code 各挂载一枚）：
 * - 平时完全透明隐形、零视觉元素，仅在面板切换可见时通知左栏同步高亮并按需采样当前焦点会话；
 * - 用户从 Finder 或工作区拖入文件时展开全宽毛玻璃投递区，按松手顺序安全投递附件。
 */
"use strict";

const vscode = require("vscode");
const { resolveSessionFocus } = require("../core/sessionFocus");
const {
  captureAttachmentTarget,
  createPendingDropTracker,
  getSerialQueueFor,
  deliverSideChatDrop,
  showAttachmentTimeoutWarning,
} = require("./sideChatAttachments");
const { buildSideDropzoneHtml } = require("../ui/sideDropzoneTemplate");
const {
  readHubConfig,
  resolveEffectiveWorkspaceStateDb,
} = require("./workspaceBridge");

// 根据当前是否处于文件拖拽投递态返回对应的视图标题（供 themes/glass.css 切换 10px 隐形感应带与 100% 投递层）
function resolveSideDropzoneTitle(uiMode = "idle") {
  return uiMode === "dropzone" ? "Side Chat Dropzone Active" : "Side Chat Dropzone Idle";
}

class SideChatDropzoneProvider {
  // 初始化单家模型的右侧透明拖拽投递与焦点感知实例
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
    this._dropzoneMode = "idle";
    this._previewTimer = null;
    this._nativeImageUntil = 0;
    this._dropTracker = createPendingDropTracker();
    this._enqueueDelivery = getSerialQueueFor(bridge, harnessId);
    this._dragRevision = 0;
    this._externalDragActive = false;
    this._externalDragSafetyTimer = null;
  }

  // VS Code 首次挂载该透明视图时绑定 HTML、消息监听与可见性回调
  resolveWebviewView(webviewView) {
    if (this._view) this._detachView({ replacing: true });
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")],
    };
    webviewView.webview.html = buildSideDropzoneHtml(
      webviewView.webview,
      this._extensionUri,
      this._harness
    );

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
      webviewView.webview.onDidReceiveMessage((msg) => {
        if (this._view === webviewView && webviewView.visible) this._handleMessage(msg).catch(() => {});
      }),
      webviewView.onDidChangeVisibility(() => syncVisibility(true)),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) this._detachView();
      })
    );
    syncVisibility(false);
  }

  // 初次显示、恢复可见和脚本就绪时同步当前拖放状态与焦点采样
  _syncVisibleView() {
    this._dropzoneMode = this._externalDragActive ? "dropzone" : "idle";
    this._applyViewTitle();
    this.refresh();
    if (this._externalDragActive || this._dragRevision) this._postExternalDragState();
  }

  // 宿主预热扩大命中范围，省去等待前端回信的一次往返
  async previewFileDrag(active, nativeImages) {
    if (!this._view?.visible || this._externalDragActive) return;
    const now = Date.now();
    if (nativeImages) {
      if (now >= this._nativeImageUntil) {
        this._dragRevision++;
        this.setExternalDragActive(false);
      }
      this._nativeImageUntil = now + 1400;
      return;
    }
    if (nativeImages === false) this._nativeImageUntil = 0;
    if (active && now < this._nativeImageUntil) return;
    this._clearPreview();
    if (active && this._dropzoneMode !== "dropzone") {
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
    } catch {}
    if (!sent && pending && this._previewTimer === pending) {
      this._clearPreview();
      this._applyViewTitle();
    }
  }

  // 清理尚未确认的预热定时器
  _clearPreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = null;
  }

  // 当左侧树或中央看板开始/结束拖拽本地文件时，同步展开或收起右侧附件投递区（内置 12s 安全超时防卡死）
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
      this._dropzoneMode = "dropzone";
      this._externalDragSafetyTimer = setTimeout(() => {
        this._externalDragSafetyTimer = null;
        if (this._externalDragActive) {
          this.setExternalDragActive(false);
        }
      }, 12000);
    } else {
      this._dropzoneMode = "idle";
    }
    this._applyViewTitle();
    this._postExternalDragState();
  }

  // 重放当前拖拽状态以对齐新挂载或延迟消息的前端视图
  _postExternalDragState() {
    try {
      this._view?.webview?.postMessage({ type: "externalDragState", active: this._externalDragActive, revision: this._dragRevision });
    } catch {}
  }

  // 通过更新视图标题（映射至 DOM `aria-label`）让 `glass.css` 切换 10px 隐形感应带或 100% 投递区
  _applyViewTitle() {
    if (!this._view) return;
    const desired = resolveSideDropzoneTitle(this._previewTimer ? "dropzone" : this._dropzoneMode);
    if (this._view.title !== desired) {
      this._view.title = desired;
    }
  }

  // 处理前端发来的就绪、投递区状态切换及拖拽附件转发消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ready":
        this._syncVisibleView();
        break;

      case "setDropzoneState": {
        const m = msg.mode === "dropzone" ? "dropzone" : "idle";
        if (m === "idle" && msg.dropReceived) {
          if (msg.dragRevision === this._dragRevision) this.setExternalDragActive(false);
          if (Number.isSafeInteger(msg.dropId) && this._view?.visible) {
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
          this._dropzoneMode = "dropzone";
          this._applyViewTitle();
          this._postExternalDragState();
          break;
        }
        if (m === "dropzone") this._clearPreview();
        this._dropzoneMode = m;
        this._applyViewTitle();
        break;
      }

      case "attachDroppedFiles": {
        if (msg.dragRevision === undefined) {
          this.setExternalDragActive(false);
        }
        const dropMsg = { ...msg, preserveTypingFocus: true };
        const revision = this._viewRevision;
        if (msg.dropId === undefined) {
          const target = this._captureAttachmentTarget();
          const isCurrentTarget = () => this._viewRevision === revision && this._view?.visible && target?.();
          await this._enqueueDelivery(() =>
            deliverSideChatDrop(vscode, this._bridge, this._registry, this._harness, dropMsg, isCurrentTarget, undefined, this._enqueueDelivery)
          );
          break;
        }
        const consumed = this._dropTracker.consume(msg.dropId);
        if (consumed.status === "expired") {
          break;
        }
        const target = consumed.value;
        const isCurrentTarget = () => this._viewRevision === revision && this._view?.visible && target?.();
        const effectiveMsg = consumed.status === "missing" && dropMsg.previewOnly ? { ...dropMsg, previewOnly: false } : dropMsg;
        const runDelivery = () =>
          deliverSideChatDrop(vscode, this._bridge, this._registry, this._harness, effectiveMsg, isCurrentTarget, undefined, this._enqueueDelivery);
        if (consumed.slot) {
          await consumed.slot.fulfill(runDelivery);
        } else {
          await runDelivery();
        }
        break;
      }

      default:
        break;
    }
  }

  // 捕获松手瞬间的目标会话归属核验闭包
  _captureAttachmentTarget() {
    return (
      this._getViewProvider?.()?.captureSideChatAttachment?.(this._harness, true).isCurrent ??
      captureAttachmentTarget(() => this._detectLiveFocusedSession())
    );
  }

  // 解析当前窗口有效的 `state.vscdb` 路径
  _resolveStorageDb() {
    return (
      resolveEffectiveWorkspaceStateDb({
        storageDbPath: this._storageDbPath,
        globalStorageDbPath: this._globalStorageDbPath,
      }) || this._storageDbPath
    );
  }

  // 检测该家模型当前在右侧面板实时打开的原生会话焦点
  _detectLiveFocusedSession(storageDbPath = this._resolveStorageDb()) {
    return this._registry?.detectFocusedSession?.(this._harness, {
      storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    });
  }

  // 解析右侧面板实际展示的会话并同步通知左栏焦点观察器（首页或未知焦点绝不回退到历史会话）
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

  // 可见期间按提供器指纹门控采样焦点会话变化以保持左栏高亮同步，指纹未变时复用缓存会话避免每 1.4s 全量重扫
  refresh() {
    if (!this._view?.visible) return;
    try {
      const fp = this._registry?.computeFingerprint?.([this._harness]) || "";
      if (!this._cachedHarnessSessions || !fp || fp !== this._lastFocusFp) {
        const cfg = readHubConfig();
        this._cachedHarnessSessions = this._registry?.loadAll?.(cfg)?.sessions || [];
        this._lastFocusFp = fp;
      }
      this._resolveTargetSession(this._cachedHarnessSessions);
      this._applyViewTitle();
    } catch {
      this._applyViewTitle();
    }
  }

  // 面板可见期间轻量轮询原生焦点变化
  _startPolling() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => this.refresh(), 1400);
  }

  // 隐藏、重挂或销毁时中止未决拖放与焦点轮询
  _suspendView() {
    this._viewRevision++;
    this._nativeImageUntil = 0;
    this._clearPreview();
    this._dropTracker.cancelAll();
    this._dropzoneMode = "idle";
    clearInterval(this._pollTimer);
    this._pollTimer = null;
  }

  // 解绑旧面板订阅，重挂时不重启同一个 Finder 观察进程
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

  // 扩展卸载时释放定时器与所有监听器
  dispose() {
    if (this._view) this._detachView();
    clearTimeout(this._externalDragSafetyTimer);
    this._externalDragSafetyTimer = null;
  }
}

module.exports = {
  SideChatDropzoneProvider,
  resolveSideDropzoneTitle,
};
