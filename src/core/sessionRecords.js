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

// 从跨会话续接/并行分叉提示词信封中提取用户的真实指令标题与来源会话名
// Extract actual human instruction and parent origin title from `# Conversation Context (...)` / `# [4D Session Continuation]` envelopes
function stripAttachedFilesPreamble(raw) {
  if (typeof raw !== "string") return "";
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let inAttSection = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^##\s+Attached Files & Folders\s*$/i.test(t)) {
      inAttSection = true;
      continue;
    }
    if (inAttSection) {
      if (!t || /^-\s+@.+?\s+\((?:File|Folder)\)\s*$/i.test(t) || /^-\s+@\//.test(t)) {
        continue;
      }
      inAttSection = false;
    }
    kept.push(ln);
  }
  const joined = kept.join("\n").trim();
  if (joined) return joined;
  const firstAtt = lines.find((l) => /^-\s+@/.test(l.trim()));
  if (firstAtt) {
    const m = /@(.+?)(?:\s+\((?:File|Folder)\))?$/i.exec(firstAtt.trim());
    const base = m ? m[1].trim().split(/[\\/]/).pop() : "";
    if (base) return `Inspect ${base}`;
  }
  return raw.trim();
}

function parseContextEnvelopeMeta(raw) {
  if (typeof raw !== "string") return { prompt: "", continuedFrom: "", isContextEnvelope: false };
  const trimmed = raw.trim();
  // 新版首行优先信封：首行即人类真实请求，下方为 `<prior_conversation_context origin="...">...</prior_conversation_context>`
  const priorTagIdx = trimmed.indexOf("<prior_conversation_context");
  if (priorTagIdx >= 0) {
    const headPrompt = stripAttachedFilesPreamble(
      trimmed
        .slice(0, priorTagIdx)
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
        .trim()
    );
    const tagSlice = trimmed.slice(priorTagIdx, priorTagIdx + 320);
    const originM = /origin="([^"]*)"/i.exec(tagSlice);
    const continuedFrom = originM ? String(originM[1] || "").trim() : "";
    return {
      prompt: headPrompt || (continuedFrom ? `${continuedFrom} · Continuation` : "Continued Session"),
      continuedFrom,
      isContextEnvelope: true,
    };
  }
  const ctxHdr = /^#\s*(?:Conversation Context|Parallel Demand Context)\s*\(([^)\n]*)\)?/i.exec(trimmed);
  const fourDHdr = /^#\s*\[4D Session Continuation\]/i.exec(trimmed);
  if (!ctxHdr && !fourDHdr) {
    return { prompt: stripAttachedFilesPreamble(trimmed), continuedFrom: "", isContextEnvelope: false };
  }
  const continuedFrom = ctxHdr
    ? String(ctxHdr[1] || "")
        .replace(/(?:\.\.\.|…)+$/g, "")
        .trim()
    : "";
  const markerRe = /(?:^|\n)##?\s*(?:Current User Message|Current User Instruction|User Request|New User Instruction|New Parallel Task Instruction|Parallel Task)\s*\r?\n([\s\S]*)$/i;
  const m = markerRe.exec(trimmed);
  if (m && String(m[1] || "").trim()) {
    const cleanPrompt = stripAttachedFilesPreamble(
      String(m[1] || "")
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
        .trim()
    );
    if (cleanPrompt) {
      return {
        prompt: cleanPrompt,
        continuedFrom,
        isContextEnvelope: true,
      };
    }
  }
  return {
    prompt: continuedFrom ? `${continuedFrom} · Continuation` : "Continued Session",
    continuedFrom,
    isContextEnvelope: true,
  };
}

// 清洗会话标题：自动剥离系统提示词、附件头与跨会话续接上下文外壳，压缩多余空白并按最大长度截断
function cleanTitle(raw, fallback, maxLen = 90) {
  if (typeof raw !== "string") return fallback;
  let text = stripAttachedFilesPreamble(raw.trim());
  const envMeta = parseContextEnvelopeMeta(text);
  if (envMeta.isContextEnvelope && envMeta.prompt) {
    text = envMeta.prompt;
  } else if (/^You are working in a Tutti Project\b/i.test(text)) {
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
  subagents = [],
  continuedFrom = "",
}) {
  const proj = project || {};
  const safeFiles = Array.isArray(files) ? files : [];
  const safeSubagents = Array.isArray(subagents) ? subagents : [];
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
    subagents: safeSubagents,
    continuedFrom: String(continuedFrom || ""),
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
  parseContextEnvelopeMeta,
  cleanTitle,
  createProject,
  createSession,
  sortSessionsPinnedFirst,
  parseAuxiliaryPanelHarness,
  toIdAllowSet,
};
