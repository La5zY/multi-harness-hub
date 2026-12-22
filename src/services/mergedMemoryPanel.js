// 校验合并记忆面板的读取、保存、复制与刷新请求
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { buildMergedMemory } = require("./mergedMemoryFusion");
const { amendMemory, materializeMemory, memoryContext } = require("../core/mergedMemory");
const { saveGroupMemory, readSessionGroups, sameGroupMembers } = require("../core/sessionGroups");
const { readProjectPinsForPreview } = require("../core/projectMemory");
const { isTrustedLocalWorkspace } = require("./workspaceProjects");

const SKYDIVE_RESULT = "OpenAI Skydive · manual · unverified\n";
const RESULT_LIMIT = 4000 - SKYDIVE_RESULT.length;
const HANDOFF_LIMIT = 12000;

function reviewedText(text, limit) {
  if (typeof text !== "string" || !text.trim() || text.length > limit || text.includes("\0")) {
    throw Error(`Enter 1–${limit} characters without null bytes.`);
  }
  return text;
}

// 已关闭、移走或被重写的日志不能继续作为剪贴板内容的证据。
function sourceFingerprint(native) {
  return JSON.stringify(native.map(({ key, title, projectId, projectPath, belongsToRealProject, nativeProjectPath, filePath }) => {
    const file = filePath && fs.statSync(filePath, { throwIfNoEntry: false });
    return [key, title, projectId, projectPath, belongsToRealProject, nativeProjectPath, filePath,
      file?.dev, file?.ino, file?.mtimeMs, file?.size];
  }));
}

// 同一组的交接摘要与复制内容来自同一份可见记忆。来源答复不能覆盖 Git 状态或人工决定。
function mergeProgress(group, items, reports) {
  const receipt = group.lastMerge;
  const incoming = new Set(receipt ? group.sourceKeys.slice(-receipt.added) : group.sourceKeys);
  const visible = new Map(items.filter(i => !i.hidden && (!i.conflictId || i.chosen)).map(i => [i.id, i]));
  const sections = [];
  const newest = reports.slice().sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  // 旧组没有合并时间，按答复时间展示，不能用组文件的修改时间代替。
  for (const report of newest) {
    // 接手后目标上出现的新答复也要保留，不能让旧会话的历史结论一直排在前面。
    const followUp = report.key === group.targetKey && receipt && Date.parse(report.timestamp) > receipt.at;
    if (!followUp && !incoming.has(report.key)) continue;
    // 仅引用该来源本轮的原文。人工修改留在记忆区，避免将人写的结论署名给助手。
    const lines = report.ids.map(id => {
      const item = visible.get(id);
      if (!item || item.edited) return;
      return item.refs.find(ref => ref.key === report.key && ref.role === "assistant" &&
        ref.timestamp === report.timestamp)?.quote.replace(/\*\*/g, "");
    }).filter(Boolean);
    if (!lines.length) continue;
    // 保留“下一步”等原始标签，优先给待办留出空间，长段答复也能看到交接动作。
    const next = lines.find(line => /^(?:[-*•]\s+|\d+[.)、]\s*)?(?:下一步|需要|仍需|请|待办|next steps?\b|todo\b)/i.test(line));
    const body = lines.filter(line => line !== next).slice(0, 3).join(" ");
    const limit = 620 - (next ? next.length + 1 : 0);
    const brief = body.length > limit ? body.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…" : body;
    const text = [brief, next].filter(Boolean).join(" ");
    sections.push({ key: report.key, timestamp: report.timestamp, text });
    if (sections.length === 3 || !receipt) break;
  }
  const pinned = [...visible.values()].filter(i => i.pinned).slice(0, 3).map(i => i.text.slice(0, 280));
  return { receipt, sections, pinned };
}

// 只复制用户看得到的来源报告与置顶内容，不另附工作区路径、Git 状态或完整日志。
function progressContext(progress, sources) {
  const lines = progress.sections.map(report => {
    const source = sources.find(s => s.key === report.key);
    return [source.harness, source.title, report.timestamp].filter(Boolean).join(" · ") + "\n" + report.text;
  });
  if (progress.pinned.length) lines.push("Pinned memory\n" + progress.pinned.join("\n"));
  return lines.length ? "Handoff notes · assistant reports are unverified\n\n" + lines.join("\n\n") : "";
}

// Webview 只加载扩展自带的两个静态文件。正文仅经 postMessage 传递。
function showMergedMemory(vscode, { group, resolveSources, baseHome, onHistory, onRemove, onReviewed }) {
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
  let reports = [];
  let warnings = [];
  let items = [];

  // 组可跨项目。只接受宿主解析的目标目录，不能通过 Webview 指定要读的文件或来源项目。
  function canAddProjectPins() {
    const target = sources[0];
    return !!(target?.projectPath && path.isAbsolute(target.projectPath) && target.available &&
      vscode.workspace && isTrustedLocalWorkspace(vscode) &&
      vscode.workspace.workspaceFolders?.some(({ uri }) => uri.scheme === "file" && uri.fsPath === target.projectPath));
  }

  function projectPins() {
    if (!canAddProjectPins()) throw Error("Open the target project in a trusted local workspace to add pins.");
    const text = readProjectPinsForPreview(sources[0].projectPath, baseHome);
    if (!text) throw Error("No saved pins in the target project's shared memory.");
    if (text.length > HANDOFF_LIMIT) throw Error("Project pins are too long. Paste a shorter selection manually.");
    return { text, digest: crypto.createHash("sha256").update(text).digest("hex") };
  }

  function send(error = "", pins) {
    if (abort.signal.aborted) return;
    items = materializeMemory(generated, group.memory);
    const messages = [...warnings];
    if (items.some(item => item.edited && !item.refs.length)) {
      messages.push("Some edits have no current source excerpt. Check them against the original history.");
    }
    const progress = mergeProgress(group, items, reports);
    const skydive = {
      context: progressContext(progress, sources), canAddProjectPins: canAddProjectPins(), pins,
      copyLimit: HANDOFF_LIMIT, resultLimit: RESULT_LIMIT,
    };
    void webview.postMessage({ type: "state", sources, items, progress, skydive, warnings: messages, revision, busy, error });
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
    sources = native.map(({ key, title, harness, projectPath, projectId, projectName, belongsToRealProject, filePath,
                            gitBranch, gitRepoRoot, gitRepoDirtyCount }) => {
      const standalone = belongsToRealProject === false;
      const projectKey = standalone ? "standalone" :
        projectId ? "project:" + projectId : projectPath ? "path:" + projectPath : "standalone";
      const git = gitRepoRoot && gitBranch && Number.isInteger(gitRepoDirtyCount)
        ? { branch: gitBranch, changes: gitRepoDirtyCount } : undefined;
      return { key, title, harness, git, projectKey, projectName: standalone ? "" : projectName,
        projectPath: standalone ? "" : projectPath || "", available: !!filePath };
    });
    panel.title = "Memory · " + sources[0].title;
    generated = [];
    reports = [];
    warnings = [];
    group = current;
    send();
    const result = await buildMergedMemory(native, { signal: abort.signal });
    if (abort.signal.aborted) return;
    group = currentGroup();
    generated = result.items;
    reports = result.reports;
    warnings = result.warnings;
    if (group.lastMerge) onReviewed?.(group.targetKey, group.lastMerge.at);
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
      case "skydiveProjectPins":
      case "copySkydive":
      case "copyProgress":
      case "copy": {
        if (sourceFingerprint(resolveSources(group)) !== fingerprint) {
          throw Error("Source conversations changed. Refresh before copying.");
        }
        if (message.type === "skydiveProjectPins") return { pins: projectPins() };
        if (message.type === "copySkydive") {
          if (message.pinsDigest !== undefined && message.pinsDigest !== projectPins().digest) {
            throw Error("Project pins changed. Reopen the handoff and review them again.");
          }
          // 只复制用户审阅后的原文，不再拼接任何元数据或指令。
          await vscode.env.clipboard.writeText(reviewedText(message.text, HANDOFF_LIMIT));
          vscode.window.setStatusBarMessage("Copied only. Paste into OpenAI Skydive and send it yourself.", 5000);
          return true;
        }
        const brief = message.type === "copyProgress";
        const text = brief ? progressContext(mergeProgress(group, items, reports), sources) : memoryContext(items);
        if (!text) throw Error("No visible entries to copy.");
        await vscode.env.clipboard.writeText(text);
        vscode.window.setStatusBarMessage(brief ? "Copied handoff notes" : "Copied merged memory to the clipboard", 3000);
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
    const returning = message.type === "saveSkydiveResult";
    const entries = amendMemory(group.memory, items, returning ? {
      type: "add", kind: "note", text: SKYDIVE_RESULT + reviewedText(message.text, RESULT_LIMIT).trim(),
    } : message);
    const groups = saveGroupMemory(group, entries, baseHome);
    group = groups.find(entry => entry.targetKey === group.targetKey);
    if (returning) vscode.window.setStatusBarMessage("Saved an unverified Skydive note in this group only.", 4000);
    return true;
  }

  // 更新只允许来自当前页面。本地锁确保另一窗口不能在确认期间覆盖编辑。
  const subscription = webview.onDidReceiveMessage(async message => {
    if (!message || typeof message.type !== "string" || abort.signal.aborted) return;
    if (busy) { send("Another action is still running."); return; }
    if (message.type !== "ready" && message.revision !== revision) { send("The view changed. Try again."); return; }
    busy = true;
    let error = "";
    let result;
    try {
      result = await handle(message);
      if (result === true) revision = crypto.randomUUID();
    } catch (err) {
      error = err.message || String(err);
    } finally {
      busy = false;
      send(error, result?.pins);
    }
  });
  panel.onDidDispose(() => { abort.abort(); subscription.dispose(); });
  webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${resource("mergedMemory.css")}"></head>
<body><main id="app"></main><script nonce="${nonce}" src="${resource("mergedMemoryWebview.js")}"></script></body></html>`;
  return panel;
}

module.exports = { showMergedMemory };
