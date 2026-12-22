/**
 * 持久化无损指令队列与并行需求编排存储（VS Code ⇄ Orca 双端共享账本）
 * Durable Disk-Backed Prompt Queue & Parallel Demand Orchestrator Store.
 *
 * 设计保证 / Design Guarantees:
 * 1. 先落盘后清输入框（Write-Ahead Persistence）：用户连续提交的第 2、3…N 条需求在清空输入框前原子落盘到 `~/.multi-harness-hub/prompt-queues.json`，重载/崩溃 0 丢失。
 * 2. 有序状态机（`queued` -> `dispatching` -> 完成移除 / 失败留存可重试）：支持自动顺延接续（Queue Next）、多条一键合并（Coalesce）、立即转向（Steer Now）与并行分叉新会话（Fork Parallel）。
 */
"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { HOME } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync, readJsonStore, isJsonObject } = require("./fileStore");

const MAX_QUEUE_ITEMS_PER_SESSION = 32;
const STALE_DISPATCHING_MS = 10 * 60 * 1000;

function resolvePromptQueueStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "prompt-queues.json");
}

function normalizeAttachmentList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((it) => it && typeof it === "object" && typeof it.path === "string" && it.path.trim())
    .slice(0, 32)
    .map((it) => ({
      path: String(it.path).trim(),
      name: String(it.name || path.basename(it.path)).trim(),
      isDirectory: Boolean(it.isDirectory),
      size: Number(it.size) || 0,
      mimeType: String(it.mimeType || ""),
    }));
}

function normalizeQueueEntry(raw) {
  if (!isJsonObject(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const prompt = String(raw.prompt || "").trim();
  const attachments = normalizeAttachmentList(raw.attachments);
  if (!prompt && attachments.length === 0) return null;
  const status = ["queued", "dispatching", "failed"].includes(raw.status) ? raw.status : "queued";
  return {
    id: raw.id.trim(),
    sessionKey: String(raw.sessionKey || "").trim(),
    harness: String(raw.harness || "").trim(),
    sessionId: String(raw.sessionId || "").trim(),
    projectPath: String(raw.projectPath || "").trim(),
    projectName: String(raw.projectName || "").trim(),
    prompt,
    displayPrompt: String(raw.displayPrompt || prompt).trim(),
    attachments,
    targetHarness: String(raw.targetHarness || raw.harness || "antigravity").trim(),
    modelId: String(raw.modelId || "").trim(),
    thinkingEffort: String(raw.thinkingEffort || "high").trim(),
    fastMode: Boolean(raw.fastMode),
    status,
    requestId: String(raw.requestId || ""),
    error: String(raw.error || ""),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    mergedCount: Math.max(1, Number(raw.mergedCount) || 1),
  };
}

function readPromptQueueDoc(baseHome = HOME) {
  const storePath = resolvePromptQueueStorePath(baseHome);
  const raw = readJsonStore(storePath, { version: 1, queues: {} });
  const queues = {};
  if (isJsonObject(raw?.queues)) {
    for (const [sessKey, arr] of Object.entries(raw.queues)) {
      if (!sessKey || !Array.isArray(arr)) continue;
      const clean = arr.map(normalizeQueueEntry).filter(Boolean);
      if (clean.length > 0) queues[sessKey] = clean;
    }
  }
  return { version: 1, queues };
}

function mutatePromptQueueDoc(baseHome = HOME, mutator) {
  const storePath = resolvePromptQueueStorePath(baseHome);
  return withFileLockSync(storePath, () => {
    const doc = readPromptQueueDoc(baseHome);
    const res = mutator(doc);
    for (const [k, arr] of Object.entries(doc.queues)) {
      if (!Array.isArray(arr) || arr.length === 0) delete doc.queues[k];
    }
    atomicWriteTextSync(storePath, JSON.stringify(doc, null, 2) + "\n");
    return res;
  });
}

function listSessionPromptQueue(sessionKey, optsOrBaseHome = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return [];
  const baseHome =
    typeof optsOrBaseHome === "string"
      ? optsOrBaseHome || HOME
      : optsOrBaseHome?.baseHome || HOME;
  const doc = readPromptQueueDoc(baseHome);
  return Array.isArray(doc.queues[key]) ? doc.queues[key] : [];
}

function clearSessionPromptQueue({ sessionKey, baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return { ok: false, cleared: 0 };
  const storePath = resolvePromptQueueStorePath(baseHome);
  const existing = readPromptQueueDoc(baseHome);
  if (!Array.isArray(existing.queues[key]) || existing.queues[key].length === 0) {
    return { ok: true, cleared: 0 };
  }
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const prevLen = Array.isArray(doc.queues[key]) ? doc.queues[key].length : 0;
    delete doc.queues[key];
    return { ok: true, cleared: prevLen };
  });
}

function listAllPromptQueues({ baseHome = HOME } = {}) {
  return readPromptQueueDoc(baseHome).queues;
}

function enqueueSessionPrompt({
  sessionKey,
  harness = "",
  sessionId = "",
  projectPath = "",
  projectName = "",
  prompt = "",
  displayPrompt = "",
  attachments = [],
  targetHarness = "",
  modelId = "",
  thinkingEffort = "high",
  fastMode = false,
  baseHome = HOME,
} = {}) {
  const key = String(sessionKey || (harness && sessionId ? `${harness}:${sessionId}` : "")).trim();
  const cleanPrompt = String(prompt || "").trim();
  const cleanAtts = normalizeAttachmentList(attachments);
  if (!key || (!cleanPrompt && cleanAtts.length === 0)) {
    return { ok: false, error: "Empty prompt or missing sessionKey", queue: [] };
  }
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? doc.queues[key] : [];
    if (list.length >= MAX_QUEUE_ITEMS_PER_SESSION) {
      return { ok: false, error: `Queue limit (${MAX_QUEUE_ITEMS_PER_SESSION}) reached for this session`, queue: list };
    }
    const now = Date.now();
    const item = normalizeQueueEntry({
      id: `pq-${now}-${crypto.randomBytes(3).toString("hex")}`,
      sessionKey: key,
      harness: harness || key.split(":")[0] || "antigravity",
      sessionId: sessionId || key.split(":").slice(1).join(":"),
      projectPath,
      projectName,
      prompt: cleanPrompt,
      displayPrompt: String(displayPrompt || cleanPrompt).trim(),
      attachments: cleanAtts,
      targetHarness: targetHarness || harness || key.split(":")[0] || "antigravity",
      modelId,
      thinkingEffort,
      fastMode,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      mergedCount: 1,
    });
    const next = [...list, item];
    doc.queues[key] = next;
    return { ok: true, item, queue: next };
  });
}

function updateQueuedPrompt({
  sessionKey,
  itemId,
  prompt,
  displayPrompt,
  targetHarness,
  modelId,
  thinkingEffort,
  fastMode,
  moveDelta = 0,
  retryFailed = false,
  baseHome = HOME,
} = {}) {
  const key = String(sessionKey || "").trim();
  const id = String(itemId || "").trim();
  if (!key || !id) return { ok: false, error: "Missing sessionKey or itemId", queue: [] };
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? [...doc.queues[key]] : [];
    const idx = list.findIndex((it) => it.id === id);
    if (idx < 0) return { ok: false, error: "Queued prompt not found", queue: list };
    const cur = { ...list[idx] };
    if (cur.status === "dispatching" && !retryFailed) {
      return { ok: false, error: "Prompt is already dispatching", queue: list };
    }
    if (typeof prompt === "string" && prompt.trim()) {
      cur.prompt = prompt.trim();
      cur.displayPrompt = typeof displayPrompt === "string" && displayPrompt.trim() ? displayPrompt.trim() : cur.prompt;
    }
    if (typeof targetHarness === "string" && targetHarness.trim()) cur.targetHarness = targetHarness.trim();
    if (typeof modelId === "string") cur.modelId = modelId.trim();
    if (typeof thinkingEffort === "string" && thinkingEffort.trim()) cur.thinkingEffort = thinkingEffort.trim();
    if (typeof fastMode === "boolean") cur.fastMode = fastMode;
    if (retryFailed && cur.status !== "queued") {
      cur.status = "queued";
      cur.error = "";
      cur.requestId = "";
    }
    cur.updatedAt = Date.now();
    list[idx] = cur;

    const delta = Number(moveDelta) || 0;
    if (delta !== 0) {
      const targetIdx = Math.max(0, Math.min(list.length - 1, idx + delta));
      if (targetIdx !== idx && list[targetIdx].status !== "dispatching") {
        list.splice(idx, 1);
        list.splice(targetIdx, 0, cur);
      }
    }
    doc.queues[key] = list;
    return { ok: true, item: cur, queue: list };
  });
}

function removeQueuedPrompt({ sessionKey, itemId, baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  const id = String(itemId || "").trim();
  if (!key || !id) return { ok: false, removed: null, queue: [] };
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? [...doc.queues[key]] : [];
    const idx = list.findIndex((it) => it.id === id);
    if (idx < 0) return { ok: false, removed: null, queue: list };
    const [removed] = list.splice(idx, 1);
    doc.queues[key] = list;
    return { ok: true, removed, queue: list };
  });
}

// 将同一会话内处于 `queued` 状态的连续多条需求合并为一条结构化复合指令（不丢附件、保留先后顺序）
function coalesceQueuedPrompts({ sessionKey, baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return { ok: false, item: null, queue: [] };
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? [...doc.queues[key]] : [];
    const queuedItems = list.filter((it) => it.status === "queued" || it.status === "failed");
    if (queuedItems.length <= 1) {
      return { ok: true, item: queuedItems[0] || null, queue: list };
    }
    const lead = queuedItems[0];
    const tail = queuedItems[queuedItems.length - 1];
    const mergedAttachments = [];
    const seenPaths = new Set();
    for (const it of queuedItems) {
      for (const att of it.attachments || []) {
        if (!seenPaths.has(att.path)) {
          seenPaths.add(att.path);
          mergedAttachments.push(att);
        }
      }
    }
    const numberedLines = queuedItems
      .map((it, i) => {
        const body = it.displayPrompt || it.prompt;
        return body ? `${i + 1}. ${body}` : "";
      })
      .filter(Boolean);
    const mergedPrompt = numberedLines.join("\n\n");
    const now = Date.now();
    const coalesced = normalizeQueueEntry({
      ...lead,
      prompt: mergedPrompt,
      displayPrompt: mergedPrompt,
      attachments: mergedAttachments,
      targetHarness: tail.targetHarness || lead.targetHarness,
      modelId: tail.modelId || lead.modelId,
      thinkingEffort: tail.thinkingEffort || lead.thinkingEffort,
      fastMode: tail.fastMode,
      status: "queued",
      error: "",
      requestId: "",
      updatedAt: now,
      mergedCount: queuedItems.reduce((sum, x) => sum + (Number(x.mergedCount) || 1), 0),
    });
    const dispatchingOnly = list.filter((it) => it.status === "dispatching");
    const next = [...dispatchingOnly, coalesced];
    doc.queues[key] = next;
    return { ok: true, item: coalesced, queue: next };
  });
}

function claimNextQueuedPrompt({ sessionKey, itemId = "", requestId = "", baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return { ok: false, item: null, queue: [] };
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? [...doc.queues[key]] : [];
    const now = Date.now();
    // 若已有尚未超时的 dispatching 项且未显式指定其他 itemId，防止并发双取
    const activeDispatch = list.find(
      (it) => it.status === "dispatching" && now - (it.updatedAt || 0) < STALE_DISPATCHING_MS
    );
    if (activeDispatch && !itemId) {
      return { ok: false, busy: true, item: null, queue: list };
    }
    const idx = itemId
      ? list.findIndex((it) => it.id === itemId && it.status !== "dispatching")
      : list.findIndex((it) => it.status === "queued");
    if (idx < 0) return { ok: false, item: null, queue: list };
    const claimed = {
      ...list[idx],
      status: "dispatching",
      requestId: String(requestId || `pq-req-${now}`),
      error: "",
      updatedAt: now,
    };
    list[idx] = claimed;
    doc.queues[key] = list;
    return { ok: true, item: claimed, queue: list };
  });
}

function completeQueuedPrompt({ sessionKey, itemId = "", requestId = "", ok = true, error = "", baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return { ok: false, queue: [] };
  return mutatePromptQueueDoc(baseHome, (doc) => {
    const list = Array.isArray(doc.queues[key]) ? [...doc.queues[key]] : [];
    const idx = list.findIndex(
      (it) => (itemId && it.id === itemId) || (requestId && it.requestId === requestId)
    );
    if (idx < 0) return { ok: false, queue: list };
    if (ok) {
      list.splice(idx, 1);
    } else {
      list[idx] = {
        ...list[idx],
        status: "failed",
        error: String(error || "Dispatch failed"),
        requestId: "",
        updatedAt: Date.now(),
      };
    }
    doc.queues[key] = list;
    return { ok: true, queue: list };
  });
}

function reconcileInFlightPromptQueues({ activeRequestIds = new Set(), baseHome = HOME } = {}) {
  const liveSet = activeRequestIds instanceof Set ? activeRequestIds : new Set(activeRequestIds || []);
  return mutatePromptQueueDoc(baseHome, (doc) => {
    let recovered = 0;
    const now = Date.now();
    for (const list of Object.values(doc.queues)) {
      for (let i = 0; i < list.length; i += 1) {
        const it = list[i];
        if (it.status === "dispatching" && (!it.requestId || !liveSet.has(it.requestId))) {
          list[i] = {
            ...it,
            status: "queued",
            requestId: "",
            updatedAt: now,
          };
          recovered += 1;
        }
      }
    }
    return { ok: true, recovered, queues: doc.queues };
  });
}

module.exports = {
  resolvePromptQueueStorePath,
  listSessionPromptQueue,
  clearSessionPromptQueue,
  listAllPromptQueues,
  enqueueSessionPrompt,
  updateQueuedPrompt,
  removeQueuedPrompt,
  coalesceQueuedPrompts,
  claimNextQueuedPrompt,
  completeQueuedPrompt,
  reconcileInFlightPromptQueues,
};
