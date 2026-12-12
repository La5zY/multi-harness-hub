// 校验合并记忆面板的读取、保存、复制与刷新请求
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { buildMergedMemory } = require("./mergedMemoryFusion");
const { amendMemory, materializeMemory, memoryContext } = require("../core/mergedMemory");
const { saveGroupMemory, readSessionGroups, sameGroupMembers } = require("../core/sessionGroups");

// 已关闭、移走或被重写的日志不能继续作为剪贴板内容的证据。
function sourceFingerprint(native) {
  return JSON.stringify(native.map(({ key, projectId, projectPath, nativeProjectPath, filePath }) => {
    const file = filePath && fs.statSync(filePath, { throwIfNoEntry: false });
    return [key, projectId, projectPath, nativeProjectPath, filePath, file?.dev, file?.ino, file?.mtimeMs, file?.size];
  }));
}

// Webview 只加载扩展自带的两个静态文件。正文仅经 postMessage 传递。
function showMergedMemory(vscode, { group, resolveSources, baseHome, onHistory, onRemove }) {
  const root = vscode.Uri.file(path.resolve(__dirname, "../../media"));
  const panel = vscode.window.createWebviewPanel("harnessHub.mergedMemory", "Merged Memory",
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root] });
  const { webview } = panel;
  const resource = name => webview.asWebviewUri(vscode.Uri.joinPath(root, name));
  const nonce = crypto.randomBytes(20).toString("hex");
  const abort = new AbortController();
  let revision = crypto.randomUUID();
  let busy = false;
  let sources = [];
  let fingerprint;
  let generated = [];
  let warnings = [];
  let items = [];

  function send(error = "") {
    if (abort.signal.aborted) return;
    items = materializeMemory(generated, group.memory);
    const messages = [...warnings];
    if (items.some(item => item.edited && !item.refs.length)) {
      messages.push("Some edits have no current source excerpt. Check them against the original history.");
    }
    void webview.postMessage({ type: "state", sources, items, warnings: messages, revision, busy, error });
  }

  // 任务切换或另一窗口改变成员后，旧页面不能读写新组。
  function currentGroup() {
    const current = readSessionGroups(baseHome).find(entry => entry.targetKey === group.targetKey);
    if (!sameGroupMembers(current, group)) {
      panel.dispose();
      throw Error("Group membership changed. Reopen Merged Memory.");
    }
    return current;
  }

  async function reload() {
    const current = currentGroup();
    const native = resolveSources(current);
    fingerprint = sourceFingerprint(native);
    sources = native.map(({ key, title, harness, projectPath, projectId, projectName, belongsToRealProject, filePath }) => {
      const standalone = belongsToRealProject === false;
      const projectKey = standalone ? "standalone" :
        projectId ? "project:" + projectId : projectPath ? "path:" + projectPath : "standalone";
      return { key, title, harness, projectKey, projectName: standalone ? "" : projectName,
        projectPath: standalone ? "" : projectPath || "", available: !!filePath };
    });
    panel.title = "Memory · " + sources[0].title;
    generated = [];
    warnings = [];
    group = current;
    send();
    const result = await buildMergedMemory(native, { signal: abort.signal });
    if (abort.signal.aborted) return;
    group = currentGroup();
    generated = result.items;
    warnings = result.warnings;
  }

  async function handle(message) {
    if (message.type === "ready" || message.type === "refresh") {
      await reload();
      return true;
    }
    if (JSON.stringify(currentGroup()) !== JSON.stringify(group)) {
      throw Error("Memory changed in another window. Refresh to see the latest version.");
    }
    switch (message.type) {
      case "history": await onHistory(); return false;
      case "copy": {
        if (sourceFingerprint(resolveSources(group)) !== fingerprint) {
          throw Error("Source conversations changed. Refresh before copying.");
        }
        const text = memoryContext(items);
        if (!text) throw Error("No visible entries to copy.");
        await vscode.env.clipboard.writeText(text);
        vscode.window.setStatusBarMessage("Copied merged memory to the clipboard", 3000);
        return false;
      }
      case "dissolve":
      case "removeSource": {
        const key = message.type === "dissolve" ? group.targetKey : message.key;
        if (message.type === "removeSource" && !group.sourceKeys.includes(key)) throw Error("Unknown source.");
        await onRemove(group, key);
        return false;
      }
      case "delete": {
        if (!items.some(item => item.id === message.id && item.custom)) throw Error("Unknown note.");
        const answer = await vscode.window.showWarningMessage("Delete this note from merged memory?", { modal: true }, "Delete");
        if (answer !== "Delete" || abort.signal.aborted) return false;
        break;
      }
    }
    const entries = amendMemory(group.memory, items, message);
    const groups = saveGroupMemory(group, entries, baseHome);
    group = groups.find(entry => entry.targetKey === group.targetKey);
    return true;
  }

  // 更新只允许来自当前页面。本地锁确保另一窗口不能在确认期间覆盖编辑。
  const subscription = webview.onDidReceiveMessage(async message => {
    if (!message || typeof message.type !== "string" || abort.signal.aborted) return;
    if (busy) { send("Another action is still running."); return; }
    if (message.type !== "ready" && message.revision !== revision) { send("The view changed. Try again."); return; }
    busy = true;
    let error = "";
    try {
      if (await handle(message)) revision = crypto.randomUUID();
    } catch (err) {
      error = err.message || String(err);
    } finally {
      busy = false;
      send(error);
    }
  });
  panel.onDidDispose(() => { abort.abort(); subscription.dispose(); });
  webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${resource("mergedMemory.css")}"></head>
<body><main id="app"></main><script nonce="${nonce}" src="${resource("mergedMemory.js")}"></script></body></html>`;
  return panel;
}

module.exports = { showMergedMemory };
