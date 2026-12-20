/**
 * Orca 会话真实历史消息与关联文件提取引擎（纯 Node · 零外部依赖）
 *
 * 作用：
 * 1. 当用户在左栏 Agent Sessions 点击任意历史会话（Antigravity / Codex / Claude）时：
 *    - 精准识别该会话是否可由 Orca 原生 `resumeInChatLaunch` 直接还原完整气泡历史
 *      （Codex、Claude、Antigravity CLI 与 Orca 原生会话均可直接原生还原；
 *       VS Code Antigravity IDE `~/.gemini/antigravity/brain/<uuid>` 则提取完整真实多轮对话与关联文件在中栏原生呈现，并提供一键接续到 Orca 实时聊天）；
 * 2. 提取该会话触碰过的全部真实磁盘文件（含相对路径、扩展名与存在性校验），实现「点对话见真实历史与关联文件，点文件直开 Orca 原生编辑器」。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  normalizeHistoryEntry,
  resolvePublicHistoryPath,
} = require("../../src/core/nativePublicHistory");
const { cleanUserPrompt } = require("../../src/core/sessionMonitor");
const { readFileTailUtf8 } = require("../../src/core/fileChangeCache");
const { HOME, normalizePath, isStrictSubpath } = require("../../src/core/workspacePaths");

const MAX_TAIL_BYTES = 4 * 1024 * 1024;

// 解析某条会话最适合快速提取人类可读对话的本地 JSONL 路径（Antigravity 优先使用紧凑的 transcript.jsonl，避免被数十 MB 工具标准输出淹没）
function resolveBestTranscriptPath(session, baseHome = HOME) {
  if (!session) return "";
  const direct = typeof session.filePath === "string" ? session.filePath.trim() : "";
  if (session.harness === "antigravity") {
    if (direct && fs.existsSync(direct)) {
      const dir = path.dirname(direct);
      const compactCandidate = path.join(dir, "transcript.jsonl");
      if (fs.existsSync(compactCandidate)) return compactCandidate;
      return direct;
    }
    const pub = resolvePublicHistoryPath(session, baseHome);
    if (pub && fs.existsSync(pub)) {
      const compactCandidate = path.join(path.dirname(pub), "transcript.jsonl");
      return fs.existsSync(compactCandidate) ? compactCandidate : pub;
    }
    return "";
  }
  if (direct && fs.existsSync(direct)) return direct;
  const pub = resolvePublicHistoryPath(session, baseHome);
  return pub && fs.existsSync(pub) ? pub : "";
}

// 判断该会话是否属于 VS Code Antigravity IDE 专属 brain 存储（Orca 的 agy CLI 无法直接回放其历史气泡，仅能新建引用对话）
function isVsCodeAntigravityIdeTranscript(session, resolvedFilePath = "", baseHome = HOME) {
  if (!session || session.harness !== "antigravity") return false;
  const fp = normalizePath(resolvedFilePath || session.filePath || "");
  if (!fp) return true;
  const ideBrainRoot = normalizePath(path.join(baseHome, ".gemini", "antigravity", "brain"));
  return fp === ideBrainRoot || isStrictSubpath(ideBrainRoot, fp);
}

// 从本地 JSONL 尾部快速提取干净的 User ⇄ Assistant 真实人类对话轮次（严格剔除内部工具 JSON、GENERIC 工具回显与 SYSTEM_MESSAGE 噪音）
function extractRecentConversationTurns(session, resolvedFilePath = "", maxTurns = 80) {
  const fp = resolvedFilePath || (session?.filePath ? String(session.filePath) : "");
  if (!fp || !fs.existsSync(fp)) return { turns: [], truncated: false };

  let rawText = "";
  let truncated = false;
  try {
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size <= 0) return { turns: [], truncated: false };
    truncated = st.size > MAX_TAIL_BYTES;
    rawText = readFileTailUtf8(fp, MAX_TAIL_BYTES) || "";
  } catch {
    return { turns: [], truncated: false };
  }

  const lines = rawText.split(/\r?\n/);
  if (truncated && lines.length > 1) {
    // 丢弃尾部截断可能切碎的首行半截 JSON
    lines.shift();
  }

  const sourceMeta = {
    id: `${session.harness}:${session.id}`,
    harness: session.harness,
    nativeId: session.id,
    filePath: fp,
  };

  const turns = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }

    let role = "";
    let body = "";
    let timestamp = "";

    // Antigravity Cortex transcript.jsonl 专用精准分流：只保留真实用户输入与面向用户的助手正文，彻底过滤 GENERIC 工具输出与无正文 tool_calls
    if (
      session.harness === "antigravity" &&
      typeof record.type === "string" &&
      typeof record.source === "string"
    ) {
      const stepType = record.type.toUpperCase();
      const stepSrc = record.source.toUpperCase();
      if (stepType === "USER_INPUT" || stepSrc.startsWith("USER")) {
        if (typeof record.content === "string" && record.content.trim()) {
          role = "user";
          body = cleanUserPrompt(record.content) || record.content.trim();
          timestamp = record.created_at || record.timestamp || "";
        }
      } else if (stepType === "PLANNER_RESPONSE") {
        if (typeof record.content === "string" && record.content.trim()) {
          role = "assistant";
          body = record.content.trim();
          timestamp = record.created_at || record.timestamp || "";
        }
      }
      // 显式跳过 GENERIC（工具执行 stdout）、SYSTEM_MESSAGE、CHECKPOINT 与无 content 的纯 tool_calls 步骤
    } else {
      const norm = normalizeHistoryEntry(sourceMeta, record);
      if (norm && norm.body) {
        if (/tool|system/i.test(norm.label || "")) continue;
        role = /user/i.test(norm.label) ? "user" : /attachment/i.test(norm.label) ? "attachment" : "assistant";
        body = role === "user" ? cleanUserPrompt(norm.body) || norm.body.trim() : norm.body.trim();
        timestamp = norm.timestamp || "";
      }
    }

    if (!role || !body || role === "attachment") continue;

    // 合并紧邻且正文完全一致的镜像记录
    const prev = turns.at(-1);
    if (prev && prev.role === role && prev.body === body) continue;
    turns.push({
      role,
      body: body.length > 16000 ? `${body.slice(0, 16000)}\n…[truncated]` : body,
      timestamp,
    });
  }

  const sliced = turns.length > maxTurns ? turns.slice(-maxTurns) : turns;
  return {
    turns: sliced,
    totalExtracted: turns.length,
    truncated: truncated || turns.length > maxTurns,
  };
}

// 整理会话关联的真实存在磁盘文件清单（同名不同目录文件自动附加父目录前缀消歧）
function collectVerifiedSessionFiles(session, projectPath = "") {
  const rawFiles = Array.isArray(session?.files) ? session.files : [];
  const seen = new Set();
  const out = [];
  const normProj = projectPath ? normalizePath(projectPath) : "";

  for (const f of rawFiles) {
    const absPath = typeof f === "string" ? f : f?.path ? String(f.path) : "";
    if (!absPath || !path.isAbsolute(absPath)) continue;
    const norm = normalizePath(absPath);
    if (seen.has(norm)) continue;
    try {
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
    } catch {
      continue;
    }
    seen.add(norm);
    const rel =
      normProj && isStrictSubpath(normProj, norm)
        ? path.relative(projectPath, absPath).split(path.sep).join("/")
        : path.basename(absPath);
    out.push({
      baseName: path.basename(absPath),
      name: path.basename(absPath),
      path: absPath,
      relativePath: rel,
      ext: path.extname(absPath).replace(/^\./, "").toLowerCase(),
    });
    if (out.length >= 24) break;
  }

  const nameCounts = new Map();
  for (const item of out) {
    nameCounts.set(item.baseName, (nameCounts.get(item.baseName) || 0) + 1);
  }
  for (const item of out) {
    if ((nameCounts.get(item.baseName) || 0) > 1) {
      const parentName = path.basename(path.dirname(item.path));
      if (parentName) item.name = `${parentName}/${item.baseName}`;
    }
    delete item.baseName;
  }
  return out;
}

// 生成交由 Orca 主窗口渲染器执行的完整会话打开载荷
function buildOrcaConversationOpenPayload(session, { projectPath = "", workspaceId = "", baseHome = HOME } = {}) {
  if (!session) return null;
  const effectiveProjectPath = projectPath || session.projectPath || "";
  const resolvedFilePath = resolveBestTranscriptPath(session, baseHome);
  const isIdeAntigravity = isVsCodeAntigravityIdeTranscript(session, resolvedFilePath, baseHome);
  const canDirectOrcaChatResume =
    Boolean(resolvedFilePath) &&
    (session.harness === "codex" || session.harness === "claude" || !isIdeAntigravity);

  const history = extractRecentConversationTurns(session, resolvedFilePath, 80);
  const files = collectVerifiedSessionFiles(session, effectiveProjectPath);

  return {
    kind: "openConversationInOrca",
    harness: session.harness,
    sessionId: session.id,
    title: session.title || `${session.harness} (${String(session.id).slice(0, 8)})`,
    meta: session.meta || "",
    summary: session.summary || "",
    filePath: resolvedFilePath,
    projectPath: effectiveProjectPath,
    projectName: session.projectName || (effectiveProjectPath ? path.basename(effectiveProjectPath) : "Standalone"),
    workspaceId: workspaceId || "",
    isIdeAntigravity,
    canDirectOrcaChatResume,
    turns: history.turns,
    turnsTruncated: history.truncated,
    files,
  };
}

module.exports = {
  resolveBestTranscriptPath,
  isVsCodeAntigravityIdeTranscript,
  extractRecentConversationTurns,
  collectVerifiedSessionFiles,
  buildOrcaConversationOpenPayload,
};
