// 验证侧聊拖放目标并汇报每批附件的投递结果
"use strict";

const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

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

async function deliverSideChatDrop(vscode, bridge, registry, harness, msg, isCurrentTarget, reviewedFiles) {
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
  try {
    if (!previewOnly && isCurrentTarget && !isCurrentTarget()) throw new Error("The chat changed or could not be identified. Open the intended chat and retry.");
    result = await bridge.attachFilesToSideChat({
      isCurrentTarget,
      previewOnly, reviewedFiles,
      onPrepared: (files, label) => { prepared = { files, label }; },
      filePaths,
      uploadedEntries,
      pathCopies: msg.pathCopies,
      targetHarness: harness,
      registry,
    });
  } catch (error) {
    result = { ok: false, status: "failed", error: error?.message || String(error) };
  }
  if (previewOnly && result?.ok && prepared) {
    const { files, label } = prepared;
    const failures = [...preparationFailures, ...result.failures];
    // 只有宿主保存可操作的绝对路径与会话凭证，页面只能确认此批，不接受页面指定的新路径。
    const confirm = () => deliverSideChatDrop(vscode, bridge, registry, harness,
      { filePaths: [...files.keys()] }, isCurrentTarget, files);
    bridge.attachmentPreviews.open({ files, label, failures, confirm });
    return { ...result, failures };
  }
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

module.exports = { captureAttachmentTarget, deliverSideChatDrop, localFilePath };
