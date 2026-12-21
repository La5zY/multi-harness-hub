// 验证侧聊拖放目标并汇报每批附件的投递结果
"use strict";

const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const {
  cleanupStagedAttachmentBatch,
  pinStagedAttachmentPaths,
  unpinStagedAttachmentPaths,
} = require("../core/attachmentFiles");

const DEFAULT_SLOT_TIMEOUT_MS = 15000;

// 创建无重入阻塞的宿主串行投递队列：空闲时立即同步启动首批，并发重叠批次（含按松手登记占位的同页/跨入口批次、确认预览与后续直拖）
// 严格按登记/入队次序单并发执行；已失效目标、取消、视图替换/销毁或无载荷超时会自动释放阻塞防死锁，已收到载荷的后批绝不随前批超时丢弃
function createSerialQueue() {
  const entries = [];
  let running = false;

  const isBlockedByPrior = (prior) => {
    if (prior.ready) return true;
    // 先前占位对应的原生会话已经切换失效时，绝不阻塞新会话上的后续投递
    if (typeof prior.isTargetValid === "function") {
      try {
        if (!prior.isTargetValid()) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const pickNextIndex = () => {
    for (let i = 0; i < entries.length; i++) {
      const cand = entries[i];
      if (!cand.ready) continue;
      let blocked = false;
      for (let j = 0; j < i; j++) {
        if (isBlockedByPrior(entries[j])) {
          blocked = true;
          break;
        }
      }
      if (!blocked) return i;
    }
    return -1;
  };

  const drain = () => {
    if (running) return;
    const idx = pickNextIndex();
    if (idx < 0) return;
    const [entry] = entries.splice(idx, 1);
    running = true;
    const finish = (ok, val) => {
      running = false;
      if (ok) entry.resolve(val);
      else entry.reject(val);
      drain();
    };
    try {
      Promise.resolve(entry.task()).then(
        (value) => finish(true, value),
        (error) => finish(false, error)
      );
    } catch (error) {
      finish(false, error);
    }
  };

  const enqueue = function enqueue(task) {
    return new Promise((resolve, reject) => {
      entries.push({
        isTargetValid: null,
        ready: true,
        cancelled: false,
        task,
        resolve,
        reject,
      });
      drain();
    });
  };

  // 在拖放松手登记时即于共享队列占位，使同页及跨入口（左栏/右轨/Explorer/选择器）并发批次统一按松手先后排序；
  // 取消、视图替换/销毁或无载荷超时会自动释放占位，已调 fulfill 的后续批次立即清除自身超时，绝不随前批过期丢弃。
  enqueue.reserve = function reserve({
    timeoutMs = DEFAULT_SLOT_TIMEOUT_MS,
    isTargetValid = null,
    onCancel = null,
    onTimeout = null,
  } = {}) {
    let resolveEntry;
    let rejectEntry;
    const done = new Promise((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    // 防止在无外部 awaiter 的情况下因 task 抛错触发 unhandledRejection；fulfill 调用方仍会通过 return done 收到同一拒绝/结果
    done.catch(() => {});

    const entry = {
      isTargetValid: typeof isTargetValid === "function" ? isTargetValid : null,
      ready: false,
      cancelled: false,
      task: null,
      resolve: resolveEntry,
      reject: rejectEntry,
    };
    entries.push(entry);

    let settled = false;
    let timer = null;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const abortSlot = (reason) => {
      if (settled) return false;
      settled = true;
      entry.cancelled = true;
      clearTimer();
      const idx = entries.indexOf(entry);
      if (idx >= 0) entries.splice(idx, 1);
      if (reason === "timeout" && typeof onTimeout === "function") {
        try {
          onTimeout();
        } catch {}
      }
      if (typeof onCancel === "function") {
        try {
          onCancel(reason);
        } catch {}
      }
      resolveEntry(undefined);
      drain();
      return true;
    };

    const cancel = () => abortSlot("cancelled");

    const ms = Number(timeoutMs);
    if (Number.isFinite(ms) && ms > 0) {
      timer = setTimeout(() => abortSlot("timeout"), ms);
      timer.unref?.();
    }

    return {
      // 载荷到达后立即停止缺帧计时并唤醒队列；若占位已被取消或超时，则直接跳过，绝不插队或补发过时载荷
      fulfill(task) {
        if (settled) {
          return Promise.resolve({ ok: false, status: "cancelled", cancelled: true });
        }
        settled = true;
        clearTimer();
        entry.task = typeof task === "function" ? task : () => undefined;
        entry.ready = true;
        drain();
        return done;
      },
      cancel,
      isActive() {
        return !settled;
      },
      isCancelled() {
        return entry.cancelled;
      },
    };
  };

  return enqueue;
}

// 统一追踪单视图内松手登记但尚未执行完毕的拖拽占位及已超时编号，集中处理容量淘汰、取消释放与迟到旧帧拦截
function createPendingDropTracker({ maxEntries = 32, maxExpired = 64 } = {}) {
  const pending = new Map();
  const expired = new Set();

  return {
    has(dropId) {
      return pending.has(dropId);
    },
    register(dropId, { queue, value, isTargetValid = null, timeoutMs = DEFAULT_SLOT_TIMEOUT_MS, onTimeout = null }) {
      if (pending.has(dropId)) return null;
      expired.delete(dropId);
      if (pending.size >= maxEntries) {
        const oldestKey = pending.keys().next().value;
        const evicted = pending.get(oldestKey);
        pending.delete(oldestKey);
        evicted?.slot?.cancel?.();
      }
      const slot = queue.reserve({
        timeoutMs,
        isTargetValid,
        onTimeout: () => {
          if (pending.get(dropId)?.slot === slot) {
            pending.delete(dropId);
          }
          if (expired.size >= maxExpired) {
            expired.delete(expired.values().next().value);
          }
          expired.add(dropId);
          if (typeof onTimeout === "function") onTimeout();
        },
      });
      const record = { value, slot };
      pending.set(dropId, record);
      return record;
    },
    consume(dropId) {
      if (expired.delete(dropId)) {
        return { status: "expired", value: null, slot: null };
      }
      const record = pending.get(dropId);
      if (!record) {
        return { status: "missing", value: null, slot: null };
      }
      pending.delete(dropId);
      return { status: "ok", value: record.value, slot: record.slot };
    },
    cancelAll() {
      for (const record of pending.values()) {
        record?.slot?.cancel?.();
      }
      pending.clear();
      expired.clear();
    },
  };
}

// 在松手、打开选择器或等待重试确认之前固定原生目标。未知焦点不能借用旧高亮或冒充新对话。
function captureAttachmentTarget(readFocus) {
  const readKey = () => {
    try {
      const focus = readFocus();
      if (!focus || focus.navigationContextChanged) return null;
      if (focus.isHomeScreen) return "home:" + (focus.focusedAt || 0);
      return focus.sessionId ? "session:" + focus.sessionId : null;
    } catch {
      return null;
    }
  };
  const target = readKey();
  let valid = target !== null;
  return () => (valid &&= readKey() === target);
}

// 两个 Webview 的 drop 和 dragend 顺序不固定。记录最近收到的拖拽编号，不保存文件内容或路径。
const receivedDrags = new Set();
async function claimDrop(window, harness, msg) {
  const id = msg.dragId;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)) return !msg.offerRetry;
  if (receivedDrags.has(id)) return false;
  if (msg.offerRetry) {
    // 给正常接收方一个事件循环上的宽限期。确认前后都复查，迟到的 drop 优先。
    await delay(300);
    if (receivedDrags.has(id)) return false;
    const name = path.basename(String(msg.filePaths?.[0] || ""));
    const target = { codex: "Codex", antigravity: "Antigravity", claude: "Claude Code" }[harness];
    if (!name || !target) return false;
    const retry = "Attach to " + target;
    const choice = await window.showInformationMessage(
      "Hub did not receive the drop for “" + name + "”. Check the chat input before retrying.", retry
    );
    if (choice !== retry || receivedDrags.has(id)) return false;
  }
  if (receivedDrags.size >= 128) receivedDrags.delete(receivedDrags.values().next().value);
  receivedDrags.add(id);
  return true;
}

// 关联、修复引用和聊天附件共用本地 URI 边界，拒绝远端同名路径及带额外定位信息的资源。
function localFilePath(uri) {
  return uri?.scheme === "file" && !uri.authority && !uri.query && !uri.fragment && uri.fsPath ? uri.fsPath : "";
}

async function deliverSideChatDrop(vscode, bridge, registry, harness, msg, isCurrentTarget, reviewedFiles, enqueueDelivery) {
  if ((msg.dragId || msg.offerRetry) && !await claimDrop(vscode.window, harness, msg)) return;
  const invalidPaths = [];
  const filePaths = [];
  for (const fp of Array.isArray(msg.filePaths) ? msg.filePaths : []) {
    if (typeof fp === "string" && fp.trim()) filePaths.push(fp);
  }
  for (const raw of Array.isArray(msg.uris) ? msg.uris : []) {
    try {
      const parsed = typeof raw === "string" ? vscode.Uri.parse(raw, true) : raw;
      const file = localFilePath(parsed);
      if (file) {
        filePaths.push(file);
      } else {
        invalidPaths.push({ path: String(raw), error: "Expected a local file URI." });
      }
    } catch (error) {
      invalidPaths.push({ path: String(raw), error: error.message });
    }
  }
  const uploadedEntries = (Array.isArray(msg.entries) ? msg.entries : []).filter(entry =>
    entry && typeof entry.relPath === "string" && entry.relPath.trim()
  );
  const preparationFailures = (Array.isArray(msg.failures) ? msg.failures : []).filter(failure =>
    failure && typeof failure.error === "string" && failure.error.trim()
  ).map(failure => ({
    path: typeof failure.path === "string" ? failure.path : "",
    error: failure.error,
  }));
  preparationFailures.push(...invalidPaths);
  if (filePaths.length === 0 && uploadedEntries.length === 0) {
    const rejected = {
      ok: false, status: "failed", failures: preparationFailures,
      count: 0, dispatchedCount: 0, error: "No attachable local files were received.",
    };
    showAttachmentResult(vscode.window, harness, rejected);
    return rejected;
  }
  let result, prepared;
  const previewOnly = msg.previewOnly === true;
  const ownedBatchDir = String(msg.ownedBatchDir || "").trim();
  const previewPinToken = previewOnly ? "preview:" + randomUUID() : "";
  try {
    if (!previewOnly && isCurrentTarget && !isCurrentTarget()) {
      if (ownedBatchDir) await cleanupStagedAttachmentBatch(ownedBatchDir);
      throw new Error("The chat changed or could not be identified. Open the intended chat and retry.");
    }
    result = await bridge.attachFilesToSideChat({
      isCurrentTarget,
      previewOnly,
      reviewedFiles,
      ownedBatchDir,
      preserveTypingFocus: Boolean(msg.preserveTypingFocus),
      onPrepared: (files, label, stagedBatchDir = "") => {
        prepared = { files, label, stagedBatchDir };
        // 在 attachFilesToSideChat 释放 inflight 锁前即完成跨进程预览固定，消除跨窗口竞态窗口
        if (previewPinToken && files?.size) {
          pinStagedAttachmentPaths([...files.keys()], previewPinToken);
        }
      },
      filePaths,
      uploadedEntries,
      pathCopies: msg.pathCopies,
      targetHarness: harness,
      registry,
    });
  } catch (error) {
    if (previewPinToken) unpinStagedAttachmentPaths(previewPinToken);
    result = { ok: false, status: "failed", error: error?.message || String(error) };
  }
  if (previewOnly && result?.ok && prepared) {
    const { files, label } = prepared;
    const batchDir = prepared.stagedBatchDir || result.stagedBatchDir || "";
    const failures = [...preparationFailures, ...result.failures];
    if (previewPinToken && files?.size) pinStagedAttachmentPaths([...files.keys()], previewPinToken);
    // 只有宿主保存可操作的绝对路径与会话凭证，页面只能确认此批，不接受页面指定的新路径；
    // 点击确认时进入同一宿主串行队列（避免重读慢于后续直拖而逆序），等待用户审阅期间不阻塞后续直拖；未确认直接关闭时先解固定再安全清理本批暂存件。
    const runConfirm = async () => {
      try {
        return await deliverSideChatDrop(
          vscode,
          bridge,
          registry,
          harness,
          { filePaths: [...files.keys()], ownedBatchDir: batchDir },
          isCurrentTarget,
          files,
          enqueueDelivery
        );
      } finally {
        unpinStagedAttachmentPaths(previewPinToken);
      }
    };
    const confirm = typeof enqueueDelivery === "function" ? () => enqueueDelivery(runConfirm) : runConfirm;
    const onCancel = async () => {
      unpinStagedAttachmentPaths(previewPinToken);
      if (batchDir) await cleanupStagedAttachmentBatch(batchDir);
    };
    bridge.attachmentPreviews.open({ files, label, failures, confirm, onCancel });
    return { ...result, failures };
  }
  if (previewPinToken) unpinStagedAttachmentPaths(previewPinToken);
  if (preparationFailures.length > 0) {
    const bridgeFailures = Array.isArray(result?.failures) ? result.failures : [];
    const copied = result?.status === "copied" || result?.via === "clipboard";
    result = {
      ...result,
      status: !result?.ok ? "failed" : copied ? "copied" : "partial",
      dispatchedCount: copied ? 0 : result?.dispatchedCount ?? result?.count ?? 0,
      failures: [
        ...preparationFailures,
        ...bridgeFailures,
        ...(!result?.ok && bridgeFailures.length === 0
          ? [{ path: "", error: result?.error || "No attachment delivery result was received." }] : []),
      ],
    };
  }
  showAttachmentResult(vscode.window, harness, result);
  if (prepared && result?.ok) {
    bridge.attachmentPreviews.record({ ...prepared, failures: result.failures, copiedCount: result.copiedCount, isCurrentTarget });
  }
  return result;
}

function showAttachmentResult(window, harness, result) {
  const label = harness === "codex" ? "Codex" : harness === "claude" ? "Claude Code" : "Antigravity";
  const failures = Array.isArray(result?.failures) ? result.failures : [];
  const details = failures.slice(0, 3).map(failure =>
    [failure.path, failure.error].filter(Boolean).join(": ")
  ).filter(Boolean).join("; ") || result?.error || "No attachment delivery result was received.";
  if (result?.status === "partial") {
    window.showWarningMessage(
      `${label}: sent ${result.dispatchedCount || 0} attachment request(s); ${failures.length} item(s) failed. Check the chat input. ${details}`
    );
  } else if (!result?.ok || result.status === "failed") {
    window.showErrorMessage(`${label} attachment delivery failed: ${details}`);
  } else if (result.status === "copied" || result.via === "clipboard") {
    window.showWarningMessage(
      `${label}: only file paths were copied; no attachments were added. Paste the paths into the chat input to continue.` +
      (failures.length ? ` ${failures.length} item(s) failed: ${details}` : "")
    );
  }
}

// 已登记的拖拽在限定时间内未收到浏览器文件载荷时，通过既有 VS Code 警告提示用户检查并重试，避免无声失败
function showAttachmentTimeoutWarning(window, harness) {
  const label = harness === "codex" ? "Codex" : harness === "claude" ? "Claude Code" : "Antigravity";
  window?.showWarningMessage?.(
    `${label}: timed out waiting for dropped file data; the stalled drop was skipped. Check the chat input and retry if needed.`
  );
}

const _sharedQueues = new WeakMap();

// 为同一宿主桥接实例与目标模型返回唯一共享的串行投递队列，使右侧轨、左侧栏与预览确认共用同一顺序链路
function getSerialQueueFor(owner, key = "default") {
  if (!owner || (typeof owner !== "object" && typeof owner !== "function")) {
    return createSerialQueue();
  }
  let byKey = _sharedQueues.get(owner);
  if (!byKey) {
    byKey = new Map();
    _sharedQueues.set(owner, byKey);
  }
  const k = String(key || "default").toLowerCase();
  let queue = byKey.get(k);
  if (!queue) {
    queue = createSerialQueue();
    byKey.set(k, queue);
  }
  return queue;
}

module.exports = {
  DEFAULT_SLOT_TIMEOUT_MS,
  captureAttachmentTarget,
  claimDrop,
  createPendingDropTracker,
  createSerialQueue,
  getSerialQueueFor,
  deliverSideChatDrop,
  localFilePath,
  showAttachmentTimeoutWarning,
};
