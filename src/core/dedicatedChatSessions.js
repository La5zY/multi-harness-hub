// 为精读和代码审查选择可复用的专用会话
"use strict";

// 每家 AI Harness 专属的“持续精读”与“交叉代码审查”固定对话标题
// Canonical persistent conversation titles used per harness for AI Briefing deep-reads and Git Diff code reviews
const DEEP_READ_SESSION_TITLE = "AI Briefing Deep Read";

const CODE_REVIEW_SESSION_TITLE = "AI Code Review";

const LEGACY_DEEP_READ_SESSION_TITLE = "AI \u60c5\u62a5\u7cbe\u8bfb";

const LEGACY_CODE_REVIEW_SESSION_TITLE = "AI \u4ee3\u7801\u5ba1\u67e5";

// 解析某家 Harness 当前仍存活的“固定精读会话 ID”：
// 1. 优先复用已持久化的会话 ID（只要仍在活跃列表中）；
// 2. 其次按固定标题（含英文标准名与历史遗留标题）精准认领最新一条；
// 3. 若为论文/情报精读场景且尚无标准命名会话，自动收编尚未完成改名或旧版遗留的精读/读论文会话，彻底杜绝重复新开对话框
// Resolve an existing active deep-read thread ID: validate persisted ID first, then exact title, then legacy/unrenamed paper-read threads
function resolveDeepReadSessionId(sessions, savedId = "", title = DEEP_READ_SESSION_TITLE) {
  const list = Array.isArray(sessions) ? sessions : [];
  const cleanSaved = typeof savedId === "string" ? savedId.trim() : "";
  if (cleanSaved && list.some((s) => s && s.id === cleanSaved)) {
    return cleanSaved;
  }
  const targetTitle = typeof title === "string" ? title.trim() : "";
  if (!targetTitle) return "";
  const acceptedTitles = new Set([targetTitle]);
  if (targetTitle === DEEP_READ_SESSION_TITLE) acceptedTitles.add(LEGACY_DEEP_READ_SESSION_TITLE);
  if (targetTitle === CODE_REVIEW_SESSION_TITLE) acceptedTitles.add(LEGACY_CODE_REVIEW_SESSION_TITLE);

  let best = null;
  for (const s of list) {
    if (!s || !s.id) continue;
    if (acceptedTitles.has(String(s.title || "").trim())) {
      if (!best || (s.updatedAt || 0) > (best.updatedAt || 0)) best = s;
    }
  }
  if (best) return best.id;

  if (targetTitle === DEEP_READ_SESSION_TITLE || targetTitle === LEGACY_DEEP_READ_SESSION_TITLE) {
    for (const s of list) {
      if (!s || !s.id) continue;
      const t = String(s.title || "").trim();
      const isLegacyPaperRead =
        /^(?:\u7cbe\u8bfb|Deep\s*Read)[：:]/i.test(t) ||
        /^Provide a high-signal, no-fluff deep read/i.test(t) ||
        /^\u8bf7\u7528\u4e2d\u6587\u7cbe\u8bfb\u8fd9\u7bc7\u6700\u65b0\u7684\s*AI\s*\u6587\u7ae0\/\u8bba\u6587/.test(t) ||
        /^\u8bf7\u7528\u4e2d\u6587\u7cbe\u8bfb\u8fd9\u7bc7\u8bba\u6587/.test(t) ||
        t === "\u5e26\u6211\u8bfb\u61c2\u8fd9\u7bc7\u8bba\u6587";
      if (isLegacyPaperRead && (!best || (s.updatedAt || 0) > (best.updatedAt || 0))) {
        best = s;
      }
    }
  }
  return best ? best.id : "";
}

// 统一管理每家模型专属长驻对话（如「AI 情报精读」「AI 代码审查」）的串行队列与会话 ID 复用：
// 1. 维护同步内存缓存 `memIds`，确保快速连续点击时零延迟读到上一轮刚创建的会话 ID；
// 2. 若已保存的 `savedId` 暂时未出现在快照前 N 条（如深度思考摘要尚未刷盘），通过 `provider.hasSessionOnDisk(savedId)` 二次确认存活，绝不误丢弃有效 ID 另开新框
// Shared per-harness sequential task queue and persistent session ID resolver with synchronous memory cache & disk liveness fallback
function createPersistentSessionCoordinator(store, targetTitle = DEEP_READ_SESSION_TITLE) {
  const queues = new Map();
  const memIds = new Map();
  const getSaved = harness => memIds.get(harness)?.id ?? String(store?.get?.(harness) || "").trim();

  // Retain a local value only while an asynchronous write is pending, or when no store exists.
  function persist(harness, id, write) {
    const pending = { id };
    memIds.set(harness, pending);
    if (!write) return;
    Promise.resolve(write()).catch(() => {}).finally(() => {
      if (memIds.get(harness) === pending) memIds.delete(harness);
    });
  }

  const saveSessionId = (harness, sessionId) => {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (id && id !== getSaved(harness)) persist(harness, id, store?.set && (() => store.set(harness, id)));
  };
  const clearIfMatch = (harness, sessionId) => {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id || getSaved(harness) !== id) return;
    const clear = store?.clearIfMatch ? () => store.clearIfMatch(harness, id)
      : store?.set && (() => store.set(harness, ""));
    persist(harness, "", clear);
  };
  return {
    // 检查指定模型当前是否已有正在排队执行的持久会话任务
    isBusy: (harnessId) => queues.has(harnessId),
    // 将任务排入指定模型的串行队列，避免多篇精读或多次审查并发抢占同一对话框
    enqueue(harnessId, taskFn) {
      const prev = queues.get(harnessId) || Promise.resolve();
      const run = prev.catch(() => {}).then(taskFn).finally(() => {
        if (queues.get(harnessId) === run) queues.delete(harnessId);
      });
      queues.set(harnessId, run);
      return run;
    },
    saveSessionId,
    clearIfMatch,
    // 解析并验证指定模型当前仍存活的持久会话 ID（含磁盘存活二次兜底）
    resolveSessionId(registry, harnessId) {
      const provider = registry.get(harnessId);
      const savedId = getSaved(harnessId);
      if (!provider) return savedId;
      provider.invalidateCache();
      const snap = provider.getSnapshot({ maxSessionsPerHarness: 200, hideAutomatedReviews: true });
      let resolved = resolveDeepReadSessionId(snap.sessions, savedId, targetTitle);
      if (
        savedId &&
        resolved !== savedId &&
        typeof provider.hasSessionOnDisk === "function" &&
        provider.hasSessionOnDisk(savedId)
      ) {
        resolved = savedId;
      }
      if (resolved) {
        saveSessionId(harnessId, resolved);
      } else if (savedId) {
        memIds.delete(harnessId);
      }
      return resolved;
    },
  };
}

module.exports = {
  DEEP_READ_SESSION_TITLE,
  CODE_REVIEW_SESSION_TITLE,
  resolveDeepReadSessionId,
  createPersistentSessionCoordinator,
};
