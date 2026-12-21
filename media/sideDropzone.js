/**
 * 右侧 Side Chat 透明文件拖拽投递层前端脚本：
 * 平时完全静默无任何 DOM 渲染与鼠标悬停监听；仅响应跨面板或 Finder 拖入文件并回传投递载荷。
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const dropOverlay = document.getElementById("sideDropOverlay");

  let hostMode = "idle"; // "idle" | "dropzone"
  let dropzoneActive = false;
  let dropzoneEnteredAt = 0;
  let dragRevision = 0;
  let nextDropId = 0;
  let hostExternalDragActive = false;
  let previewingFileDrag = false;
  let dropWatchdogTimer = null;

  // 通知宿主切换投递层宽度状态（平时隐形窄感应带 / 拖拽期间全宽投递区）
  function setHostUiMode(nextMode, dropReceived = false) {
    if (hostMode === nextMode && !dropReceived) return;
    hostMode = nextMode;
    const message = { type: "setDropzoneState", mode: nextMode };
    if (nextMode === "dropzone" || dropReceived) message.dragRevision = dragRevision;
    if (dropReceived) {
      message.dropReceived = true;
      message.dropId = dropReceived;
    }
    vscode.postMessage(message);
  }

  const { hasFileDragTypes, captureDrop, readDroppedPayload } = window.hubFileDragAndDrop;

  // 刷新拖拽保活看门狗：若拖拽在窗口外取消导致未收到 dragleave，超时后自动收起投递层绝不遮挡点击
  function refreshDropWatchdog(timeoutMs = 1200) {
    if (dropWatchdogTimer) clearTimeout(dropWatchdogTimer);
    dropWatchdogTimer = setTimeout(() => {
      dropWatchdogTimer = null;
      if (!hostExternalDragActive) {
        exitDropzoneMode();
      }
    }, timeoutMs);
  }

  // 展开右侧 Side Chat 全宽毛玻璃附件投递层
  function enterDropzoneMode({ fromHost = false } = {}) {
    if (!dropzoneActive) {
      dropzoneEnteredAt = Date.now();
    }
    dropzoneActive = true;
    document.body.classList.add("is-dropzone");
    if (dropOverlay) dropOverlay.hidden = false;
    setHostUiMode("dropzone");
    if (!fromHost) {
      refreshDropWatchdog(1400);
    }
  }

  // 立即退出附件投递层并恢复透明隐形状态
  function exitDropzoneMode(dropReceived = false) {
    if (dropWatchdogTimer) {
      clearTimeout(dropWatchdogTimer);
      dropWatchdogTimer = null;
    }
    hostExternalDragActive = false;
    previewingFileDrag = false;
    if (!dropzoneActive && hostMode !== "dropzone" && !dropReceived) return;
    dropzoneActive = false;
    document.body.classList.remove("is-dropzone");
    if (dropOverlay) dropOverlay.hidden = true;
    setHostUiMode("idle", dropReceived);
  }

  // 经过窄边的外部纯图片继续交给 Codex；已展开的投递区保留到松手，避免中途切换接收窗口丢件
  function handleFileDrag(ev) {
    const dt = ev.dataTransfer;
    if (!hasFileDragTypes(dt)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    dt.dropEffect = "copy";
    if (
      !dropzoneActive &&
      !hostExternalDragActive &&
      document.body.dataset.harness === "codex" &&
      dt.items?.length &&
      Array.from(dt.items).every((item) => item.kind === "file" && /^image\/(png|jpeg|webp)$/i.test(item.type))
    ) {
      return;
    }
    previewingFileDrag = false;
    if (ev.type === "dragenter" || !dropzoneActive) enterDropzoneMode();
    else refreshDropWatchdog();
  }

  window.addEventListener("pointermove", (ev) => {
    if (dropzoneActive && ev.buttons === 0) {
      exitDropzoneMode();
    }
  });
  window.addEventListener("dragenter", handleFileDrag, true);
  window.addEventListener("dragover", handleFileDrag, true);
  window.addEventListener("dragleave", (ev) => {
    if (ev.relatedTarget === null && !hostExternalDragActive) {
      if (Date.now() - dropzoneEnteredAt < 360 || (window.innerWidth || 0) < 80) {
        refreshDropWatchdog(520);
        return;
      }
      exitDropzoneMode();
    }
  });
  window.addEventListener("drop", async (ev) => {
    const dt = ev.dataTransfer;
    if (!hasFileDragTypes(dt)) return;
    const revision = dragRevision;
    const captured = captureDrop(dt);
    if (!captured.filePaths.length && !captured.unread.length && !captured.rejected.size) {
      if (!Array.from(dt.types || []).some((type) => String(type).toLowerCase() === "files")) {
        exitDropzoneMode();
        return;
      }
      captured.unread.push({});
    }
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const dropId = ++nextDropId;
    exitDropzoneMode(dropId);
    // 立即释放透明投递层焦点，避免拖入附件后打断用户正在右侧聊天输入框中的打字或中文输入法组合
    try {
      document.activeElement?.blur?.();
      window.blur?.();
    } catch {}
    const previewOnly = Boolean(ev.altKey);
    // 宿主已在 exitDropzoneMode(dropId) 松手登记中按 (bridge, harness) 占位保序；网页并行读取并立即回传载荷
    try {
      const payload = await readDroppedPayload(captured);
      vscode.postMessage({
        type: "attachDroppedFiles",
        dropId,
        dragId: captured.internal?.dragId,
        dragRevision: revision,
        ...(previewOnly ? { previewOnly: true } : {}),
        ...payload,
      });
    } catch (err) {
      vscode.postMessage({
        type: "attachDroppedFiles",
        dropId,
        dragRevision: revision,
        filePaths: [],
        entries: [],
        failures: [{ path: "", error: String(err?.message || err || "Failed to read dropped files") }],
      });
    }
  }, true);
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      exitDropzoneMode();
    }
  });

  window.addEventListener("message", (event) => {
    if (event.origin !== window.origin || event.origin === "null" || !event.origin || !event.source) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "previewFileDrag") {
      if (msg.revision !== dragRevision || hostExternalDragActive || (dropzoneActive && !previewingFileDrag)) return;
      if (msg.active) {
        previewingFileDrag = true;
        enterDropzoneMode();
      } else if (previewingFileDrag) {
        exitDropzoneMode();
      }
    } else if (msg.type === "externalDragState") {
      if (Number.isSafeInteger(msg.revision)) {
        if (msg.revision < dragRevision) return;
        dragRevision = msg.revision;
      }
      previewingFileDrag = false;
      hostExternalDragActive = Boolean(msg.active);
      if (hostExternalDragActive) {
        enterDropzoneMode({ fromHost: true });
      } else {
        exitDropzoneMode();
      }
    }
  });

  vscode.postMessage({ type: "ready" });
})();
