// 统一三家会话的标题、时间和项目记录格式
"use strict";

const { normalizePath, projectNameFromPath, isOpenableFolder } = require("./workspacePaths");
const { deriveSessionFilesLabel } = require("./sessionFiles");
const { formatTokenCount, normalizeTelemetry } = require("./tokenTelemetry");

// 兼容秒级/毫秒级时间戳与 ISO 字符串，统一输出毫秒整数
// Parse epoch seconds, epoch milliseconds, or ISO date strings into epoch ms
function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  const str = String(raw).trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
  }
  const ts = Date.parse(str);
  return Number.isFinite(ts) ? ts : 0;
}

// 清洗会话标题：自动剥离旧版系统提示词外壳，压缩多余空白并按最大长度截断
function cleanTitle(raw, fallback, maxLen = 90) {
  if (typeof raw !== "string") return fallback;
  let text = raw.trim();
  if (/^You are working in a Tutti Project\b/i.test(text)) {
    const parts = text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(
        (p) =>
          p &&
          !/^You are working in a Tutti Project\b/i.test(p) &&
          !/^(?:Project context|Workspace root|Shared instructions)\s*:/i.test(p)
      );
    text = parts.length > 0 ? parts[parts.length - 1] : "";
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return fallback;
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

// 构造标准化项目对象 / Canonical Project entity factory
function createProject({
  harness,
  rawId,
  name,
  path: folderPath = "",
  isVirtual = false,
  updatedAt = 0,
}) {
  const norm = normalizePath(folderPath);
  return {
    id: `${harness}:${rawId}`,
    rawId,
    harness,
    name: name || projectNameFromPath(norm) || rawId,
    path: norm,
    canOpenFolder: isOpenableFolder(norm),
    isVirtual: Boolean(isVirtual),
    updatedAt: Number(updatedAt) || 0,
    sessions: [],
  };
}

// 构造标准化会话对象 / Canonical Session entity factory
function createSession({
  id,
  harness,
  title,
  project,
  folderPath = "",
  updatedAt = 0,
  meta = "",
  tokensUsed = 0,
  telemetry = null,
  activityState = "",
  pinned = false,
  starred = false,
  canPin = false,
  canArchive = false,
  filePath = "",
  files = [],
}) {
  const proj = project || {};
  const safeFiles = Array.isArray(files) ? files : [];
  const effectiveProjectPath = proj.path || normalizePath(folderPath);
  const { label: filesLabel, rootPath: filesRootPath } = deriveSessionFilesLabel(
    safeFiles,
    effectiveProjectPath
  );
  const cleanTokens = Math.max(0, Math.floor(Number(tokensUsed) || 0));
  return {
    id,
    harness,
    title,
    projectId: proj.id || "",
    projectPath: effectiveProjectPath,
    projectName: proj.name || "",
    belongsToRealProject: Boolean(proj.id && !proj.isVirtual),
    pinned: Boolean(pinned),
    starred: Boolean(starred),
    canPin: Boolean(canPin),
    canArchive: Boolean(canArchive),
    filePath: normalizePath(filePath),
    files: safeFiles,
    filesLabel,
    filesRootPath,
    updatedAt: Number(updatedAt) || 0,
    meta: meta || "",
    tokensUsed: cleanTokens,
    tokensLabel: formatTokenCount(cleanTokens),
    telemetry: normalizeTelemetry(telemetry),
    activityState: String(activityState || ""),
  };
}

// 对会话列表排序：已置顶会话排在最前，其余按最后更新时间倒序排列
function sortSessionsPinnedFirst(list) {
  return list.sort((a, b) => {
    const ap = a.pinned ? 1 : 0;
    const bp = b.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

// 从 VS Code 右侧边栏 activepanelid 解析当前正在展示的 AI Harness ID
// Map VS Code auxiliary-bar panel ID to our canonical harness identifier
function parseAuxiliaryPanelHarness(panelId) {
  const s = String(panelId || "").toLowerCase();
  if (!s) return "";
  if (s.includes("antigravity")) return "antigravity";
  if (s.includes("codex") || s.includes("chatgpt")) return "codex";
  if (s.includes("claude")) return "claude";
  return "";
}

// 将可选的 ID 集合（Set 或 Array）归一化为 Set 或 null，供三端焦点探测共用
// Normalize optional allow-list (`Set | Array | null`) into `Set | null`
function toIdAllowSet(validIds) {
  if (validIds instanceof Set) return validIds;
  if (Array.isArray(validIds)) return new Set(validIds);
  return null;
}

module.exports = {
  parseTimestampMs,
  cleanTitle,
  createProject,
  createSession,
  sortSessionsPinnedFirst,
  parseAuxiliaryPanelHarness,
  toIdAllowSet,
};
