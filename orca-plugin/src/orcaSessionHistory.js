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
const { stripVendorInternalMarkup } = require("../../src/core/markupText");
const { cleanUserPrompt } = require("../../src/core/sessionMonitor");
const { readFileTailUtf8 } = require("../../src/core/fileChangeCache");
const { HOME, normalizePath, isStrictSubpath } = require("../../src/core/workspacePaths");

const MAX_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_FULL_HYDRATE_BYTES = 24 * 1024 * 1024;
const MAX_THOUGHT_CHARS = 3600;
const MAX_THOUGHTS_PER_TURN = 12;
const MAX_TOOLS_PER_TURN = 16;
const MAX_HISTORY_TURNS = 80;
const PAYLOAD_MEMO_LIMIT = 20;
const payloadMemoByStatKey = new Map();

function parseTurnTimestampMs(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  const s = String(val).trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 0 ? (n < 1e12 ? Math.round(n * 1000) : Math.round(n)) : 0;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function statFingerprint(filePath) {
  if (!filePath) return "0:0";
  try {
    const st = fs.statSync(filePath);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "0:0";
  }
}

function normalizeTurnDedupSignature(role, body) {
  const cleanBody = String(body || "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return `${role}::${cleanBody}`;
}

// 将原生日志轮次与 Orca 舞台伴随轮次按真实时间戳做严格单调因果归并（彻底消除昨日伴随消息钉死在今日新消息下方或滑窗错位重复的问题）
function mergeNativeAndCompanionTurns(nativeTurns = [], companionTurns = [], maxTurns = MAX_HISTORY_TURNS) {
  const natives = Array.isArray(nativeTurns) ? nativeTurns : [];
  const companions = Array.isArray(companionTurns) ? companionTurns : [];
  if (companions.length === 0) {
    return natives.length > maxTurns ? natives.slice(-maxTurns) : [...natives];
  }
  if (natives.length === 0) {
    return companions.length > maxTurns ? companions.slice(-maxTurns) : [...companions];
  }

  // 仅在同一因果时间窗（±180s）或无时间戳的紧邻尾部去重，保留用户跨时段重复输入的合法短提示（如「继续」「ok」「1」）
  const nativeEntriesForDedup = natives.map((t) => ({
    sig: normalizeTurnDedupSignature(t.role, t.body),
    ts: parseTurnTimestampMs(t.timestamp),
  }));
  const tailUntimedNativeSigs = new Set(
    nativeEntriesForDedup
      .slice(-24)
      .filter((e) => e.ts === 0)
      .map((e) => e.sig)
  );
  const uniqueCompanions = [];
  const seenCompanionSigs = new Set();
  for (const ct of companions) {
    if (!ct || (ct.role !== "user" && ct.role !== "assistant")) continue;
    const sig = normalizeTurnDedupSignature(ct.role, ct.body);
    const compTs = parseTurnTimestampMs(ct.timestamp);
    const isNativeDuplicate =
      compTs > 0
        ? nativeEntriesForDedup.some(
            (ne) => ne.sig === sig && (ne.ts === 0 ? tailUntimedNativeSigs.has(sig) : Math.abs(ne.ts - compTs) <= 180000)
          )
        : nativeEntriesForDedup.some((ne) => ne.sig === sig);
    if (isNativeDuplicate) continue;
    const compKey = `${sig}::${ct.timestamp || ""}`;
    if (seenCompanionSigs.has(compKey)) continue;
    seenCompanionSigs.add(compKey);
    uniqueCompanions.push(ct);
  }
  if (uniqueCompanions.length === 0) {
    return natives.length > maxTurns ? natives.slice(-maxTurns) : [...natives];
  }

  const parsedNativeTs = natives.map((t) => parseTurnTimestampMs(t.timestamp));
  const hasAnyNativeTs = parsedNativeTs.some((ms) => ms > 0);
  if (!hasAnyNativeTs) {
    const combined = [...natives, ...uniqueCompanions];
    return combined.length > maxTurns ? combined.slice(-maxTurns) : combined;
  }

  // 为缺失局部时间戳的轮次补齐单调因果下界时间戳，确保同一流内 [user -> assistant] 相对顺序 100% 不反转
  const firstKnownNativeTs = parsedNativeTs.find((ms) => ms > 0) || 0;
  let runningNativeTs = firstKnownNativeTs;
  const tagged = [];
  for (let i = 0; i < natives.length; i += 1) {
    const rawMs = parsedNativeTs[i];
    if (rawMs > runningNativeTs) runningNativeTs = rawMs;
    const effectiveTs = rawMs > 0 ? Math.max(rawMs, runningNativeTs) : runningNativeTs;
    tagged.push({ turn: natives[i], ts: effectiveTs, streamRank: 0, seq: i });
  }

  let runningCompTs = 0;
  for (let j = 0; j < uniqueCompanions.length; j += 1) {
    const ct = uniqueCompanions[j];
    const rawMs = parseTurnTimestampMs(ct.timestamp);
    if (rawMs > runningCompTs) runningCompTs = rawMs;
    const effectiveTs = rawMs > 0 ? Math.max(rawMs, runningCompTs) : runningCompTs || runningNativeTs;
    tagged.push({ turn: ct, ts: effectiveTs, streamRank: 1, seq: j });
  }

  tagged.sort((a, b) => a.ts - b.ts || a.streamRank - b.streamRank || a.seq - b.seq);
  const merged = tagged.map((item) => item.turn);
  return merged.length > maxTurns ? merged.slice(-maxTurns) : merged;
}

function clipThoughtText(raw = "") {
  const txt = stripVendorInternalMarkup(String(raw || "")).trim();
  if (!txt) return "";
  return txt.length > MAX_THOUGHT_CHARS ? `${txt.slice(0, MAX_THOUGHT_CHARS)}…` : txt;
}

function summarizeTranscriptToolCall(rawCall) {
  if (!rawCall || typeof rawCall !== "object") return null;
  const rawName = String(
    rawCall.name || rawCall.tool_name || (rawCall.function && rawCall.function.name) || ""
  ).trim();
  if (!rawName || rawName === "update_steps") return null;
  let args = rawCall.args ?? rawCall.input ?? rawCall.arguments ?? (rawCall.function && rawCall.function.arguments);
  if (typeof args === "string") {
    const s = args.trim();
    if (s.startsWith("{")) {
      try {
        args = JSON.parse(s);
      } catch {
        args = {};
      }
    } else {
      args = { raw: s };
    }
  }
  const obj = args && typeof args === "object" ? args : {};
  if (rawName === "update_focus") {
    const focus = typeof obj.focus === "string" ? obj.focus.trim() : "";
    return focus ? { name: "focus", detail: focus.slice(0, 72) } : null;
  }
  const candidatePath = String(
    obj.Path || obj.file_path || obj.filePath || obj.path || obj.TargetFile || ""
  ).trim();
  const absFilePath = candidatePath && path.isAbsolute(candidatePath) ? candidatePath : "";
  let detail = "";
  if (candidatePath) {
    detail = path.basename(candidatePath);
  } else if (typeof obj.toolSummary === "string" && obj.toolSummary.trim()) {
    detail = obj.toolSummary.trim();
  } else if (typeof obj.description === "string" && obj.description.trim()) {
    detail = obj.description.trim();
  } else if (typeof obj.CommandLine === "string" || typeof obj.command === "string" || typeof obj.cmd === "string") {
    const cmdLine = String(obj.CommandLine || obj.command || obj.cmd || "")
      .trim()
      .split(/\r?\n/)[0];
    detail = cmdLine.slice(0, 52);
  } else if (typeof obj.query === "string" || typeof obj.pattern === "string") {
    detail = String(obj.query || obj.pattern || "").trim().slice(0, 48);
  } else if (Array.isArray(obj.queries) && obj.queries.length > 0) {
    detail = String(obj.queries[0] || "").trim().slice(0, 48);
  }
  const entry = { name: rawName };
  if (detail) entry.detail = detail.length > 64 ? `${detail.slice(0, 64)}…` : detail;
  if (absFilePath) entry.filePath = absFilePath;
  return entry;
}

// 净化用户输入正文：保留完整多行正文（不截断 360 字），同时剥离 <USER_REQUEST> / <voice_instructions> / <oai-mem-citation> 等系统噪音
function cleanConversationUserTurn(raw = "") {
  let txt = String(raw || "");
  const reqMatch = txt.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    txt = reqMatch[1];
  }
  const stripped = stripVendorInternalMarkup(txt);
  if (stripped) return stripped;
  const cleaned = cleanUserPrompt(txt);
  return cleaned || txt.trim();
}

// 对 Antigravity 紧凑日志中被 `<truncated N bytes>` 截断的对话轮次与思维链，按 step_index 从同目录 transcript_full.jsonl 精准补全完整文本
function hydrateTruncatedAntigravitySteps(compactFilePath, turns) {
  if (!compactFilePath || !Array.isArray(turns) || !turns.length) return;
  const neededBodySteps = new Map();
  const neededThoughtSteps = new Map();
  for (const t of turns) {
    if (
      Number.isInteger(t._stepIndex) &&
      (t._wasTruncated || /<truncated\s+\d+\s+bytes>/i.test(t.body || ""))
    ) {
      neededBodySteps.set(t._stepIndex, t);
    }
    if (Array.isArray(t._thoughtMeta)) {
      for (const tm of t._thoughtMeta) {
        if (
          Number.isInteger(tm.stepIndex) &&
          (tm.wasTruncated || /<truncated\s+\d+\s+bytes>/i.test(t.thoughts?.[tm.idx] || ""))
        ) {
          neededThoughtSteps.set(tm.stepIndex, { turn: t, idx: tm.idx });
        }
      }
    }
  }
  if (neededBodySteps.size === 0 && neededThoughtSteps.size === 0) return;

  const fullCandidate = path.join(path.dirname(compactFilePath), "transcript_full.jsonl");
  if (!fs.existsSync(fullCandidate) || path.resolve(fullCandidate) === path.resolve(compactFilePath)) {
    return;
  }

  let rawFull = "";
  let fullClipped = false;
  try {
    const st = fs.statSync(fullCandidate);
    if (!st.isFile() || st.size <= 0) return;
    fullClipped = st.size > MAX_FULL_HYDRATE_BYTES;
    rawFull = readFileTailUtf8(fullCandidate, MAX_FULL_HYDRATE_BYTES) || "";
  } catch {
    return;
  }

  const lines = rawFull.split(/\r?\n/);
  if (fullClipped && lines.length > 1) lines.shift();

  for (const line of lines) {
    if (neededBodySteps.size === 0 && neededThoughtSteps.size === 0) break;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes('"step_index"')) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const bodyTarget = neededBodySteps.get(rec?.step_index);
    if (bodyTarget && typeof rec.content === "string" && rec.content.trim()) {
      bodyTarget.body =
        bodyTarget.role === "user"
          ? cleanConversationUserTurn(rec.content)
          : rec.content.trim();
      neededBodySteps.delete(rec.step_index);
    }
    const thoughtTarget = neededThoughtSteps.get(rec?.step_index);
    const fullThought =
      typeof rec?.thinking === "string" && rec.thinking.trim()
        ? rec.thinking.trim()
        : typeof rec?.thought === "string" && rec.thought.trim()
          ? rec.thought.trim()
          : "";
    if (thoughtTarget && fullThought && Array.isArray(thoughtTarget.turn.thoughts)) {
      thoughtTarget.turn.thoughts[thoughtTarget.idx] = clipThoughtText(fullThought);
      neededThoughtSteps.delete(rec.step_index);
    }
  }
}

function classifyFileBadgeAndKind(ext = "") {
  const e = String(ext || "").toLowerCase();
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp", "ico"].includes(e)) {
    return { fileKind: "image", badge: "IMG" };
  }
  if (["md", "mdx", "markdown"].includes(e)) return { fileKind: "doc", badge: "MD" };
  if (e === "pdf") return { fileKind: "doc", badge: "PDF" };
  if (["js", "mjs", "cjs", "jsx"].includes(e)) return { fileKind: "code", badge: "JS" };
  if (["ts", "tsx"].includes(e)) return { fileKind: "code", badge: "TS" };
  if (["json", "jsonc", "jsonl"].includes(e)) return { fileKind: "config", badge: "JSON" };
  if (["css", "scss", "less"].includes(e)) return { fileKind: "code", badge: "CSS" };
  if (["html", "htm"].includes(e)) return { fileKind: "code", badge: "HTML" };
  if (e === "py") return { fileKind: "code", badge: "PY" };
  if (["sh", "bash", "zsh", "command", "ps1"].includes(e)) return { fileKind: "script", badge: "SH" };
  if (["yml", "yaml", "toml"].includes(e)) return { fileKind: "config", badge: "CFG" };
  return { fileKind: "code", badge: e ? e.slice(0, 4).toUpperCase() : "FILE" };
}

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
  let pendingThoughts = [];
  let pendingThoughtMeta = [];
  let pendingTools = [];
  let pendingTimestamp = "";

  const appendPendingThought = (rawThought, stepIdx = null, thoughtTruncated = false) => {
    const clean = clipThoughtText(rawThought);
    if (!clean) return;
    if (pendingThoughts.at(-1) === clean) return;
    pendingThoughts.push(clean);
    pendingThoughtMeta.push({ stepIndex: stepIdx, wasTruncated: Boolean(thoughtTruncated) });
    if (pendingThoughts.length > MAX_THOUGHTS_PER_TURN) {
      pendingThoughts = pendingThoughts.slice(-MAX_THOUGHTS_PER_TURN);
      pendingThoughtMeta = pendingThoughtMeta.slice(-MAX_THOUGHTS_PER_TURN);
    }
  };

  const appendPendingTool = (rawCall) => {
    const summary = summarizeTranscriptToolCall(rawCall);
    if (!summary) return;
    const prevTool = pendingTools.at(-1);
    if (prevTool && prevTool.name === summary.name && (prevTool.detail || "") === (summary.detail || "")) {
      return;
    }
    pendingTools.push(summary);
    if (pendingTools.length > MAX_TOOLS_PER_TURN) {
      pendingTools = pendingTools.slice(-MAX_TOOLS_PER_TURN);
    }
  };

  const consumePendingCot = () => {
    const thoughts = pendingThoughts;
    const thoughtMeta = pendingThoughtMeta.map((m, idx) => ({ ...m, idx }));
    const tools = pendingTools;
    const ts = pendingTimestamp;
    pendingThoughts = [];
    pendingThoughtMeta = [];
    pendingTools = [];
    pendingTimestamp = "";
    return { thoughts, thoughtMeta, tools, ts };
  };

  const flushThinkingOnlyTurnIfNeeded = () => {
    if (pendingThoughts.length === 0 && pendingTools.length === 0) return;
    const { thoughts, thoughtMeta, tools, ts } = consumePendingCot();
    turns.push({
      role: "assistant",
      body: "",
      timestamp: ts,
      thoughts,
      tools,
      isThinkingOnly: true,
      _thoughtMeta: thoughtMeta,
    });
  };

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
    let stepIndex = null;
    let wasTruncated = false;

    // Antigravity Cortex transcript.jsonl 专用精准分流：同时提取真实用户输入、助手完整思维链（thinking / tool_calls）与面向用户的助手正文，彻底过滤 GENERIC 工具标准输出
    if (
      session.harness === "antigravity" &&
      typeof record.type === "string" &&
      typeof record.source === "string"
    ) {
      const stepType = record.type.toUpperCase();
      const stepSrc = record.source.toUpperCase();
      stepIndex = Number.isInteger(record.step_index) ? record.step_index : null;
      const truncList = Array.isArray(record.truncated_fields) ? record.truncated_fields : [];
      wasTruncated = truncList.includes("content");
      const thoughtTruncated = truncList.includes("thinking") || truncList.includes("thought");
      if (stepType === "USER_INPUT" || stepSrc.startsWith("USER")) {
        if (typeof record.content === "string" && record.content.trim()) {
          const cleaned = cleanConversationUserTurn(record.content);
          if (cleaned) {
            role = "user";
            body = cleaned;
            timestamp = record.created_at || record.timestamp || "";
          }
        }
      } else if (stepType === "PLANNER_RESPONSE") {
        const ts = record.created_at || record.timestamp || "";
        if (ts) pendingTimestamp = ts;
        const rawThinking =
          typeof record.thinking === "string" && record.thinking.trim()
            ? record.thinking
            : typeof record.thought === "string" && record.thought.trim()
              ? record.thought
              : "";
        if (rawThinking) {
          appendPendingThought(rawThinking, stepIndex, thoughtTruncated);
        }
        if (Array.isArray(record.tool_calls)) {
          for (const tc of record.tool_calls) appendPendingTool(tc);
        }
        if (typeof record.content === "string" && record.content.trim()) {
          role = "assistant";
          body = stripVendorInternalMarkup(record.content).trim();
          timestamp = ts;
        }
      }
      // 显式跳过 GENERIC（工具执行 stdout）、SYSTEM_MESSAGE、CHECKPOINT
    } else {
      // Codex & Claude 原生思维链与工具步骤提取（与 Orca 原生 group/reasoning 语义完全对齐）
      if (session.harness === "codex" && record && typeof record === "object") {
        const p = record.payload;
        if (record.timestamp) pendingTimestamp = record.timestamp;
        if (record.type === "response_item" && p && p.type === "reasoning") {
          if (Array.isArray(p.summary)) {
            for (const s of p.summary) {
              const st = typeof s === "string" ? s : typeof s?.text === "string" ? s.text : "";
              if (st) appendPendingThought(st);
            }
          } else if (typeof p.text === "string" && p.text.trim()) {
            appendPendingThought(p.text);
          }
        } else if (
          record.type === "event_msg" &&
          p &&
          (p.type === "agent_reasoning" || p.type === "agent_reasoning_raw_content")
        ) {
          if (typeof p.text === "string" && p.text.trim()) appendPendingThought(p.text);
        } else if (record.type === "event_msg" && p && p.type === "item_completed" && p.item && typeof p.item === "object") {
          const it = p.item;
          const itType = String(it.type || "").toLowerCase();
          if (itType === "reasoning") {
            const sumList = Array.isArray(it.summary_text)
              ? it.summary_text
              : Array.isArray(it.summary)
                ? it.summary
                : Array.isArray(it.raw_content)
                  ? it.raw_content
                  : [];
            for (const s of sumList) {
              const st = typeof s === "string" ? s : typeof s?.text === "string" ? s.text : "";
              if (st) appendPendingThought(st);
            }
            if (typeof it.text === "string" && it.text.trim()) appendPendingThought(it.text);
          } else if (itType === "commandexecution" || itType === "command_execution") {
            const cmdVal = Array.isArray(it.command)
              ? it.command[2] || it.command.join(" ")
              : it.command || "";
            if (cmdVal) appendPendingTool({ name: "shell", arguments: { command: String(cmdVal) } });
          } else if (itType === "filechange" || itType === "file_change") {
            const firstPath = Array.isArray(it.changes) ? it.changes[0]?.path || "" : it.path || "";
            appendPendingTool({ name: "file_change", arguments: { path: firstPath } });
          } else if (itType === "extension" && it.kind) {
            appendPendingTool({ name: String(it.kind), arguments: {} });
          }
        } else if (
          record.type === "event_msg" &&
          p &&
          p.type === "task_complete" &&
          p.error &&
          typeof p.error.message === "string" &&
          p.error.message.trim() &&
          !p.last_agent_message
        ) {
          const lastT = turns.at(-1);
          if (lastT && lastT.role === "user") {
            turns.push({
              role: "assistant",
              body: "",
              errorText: p.error.message.trim(),
              timestamp: record.timestamp || lastT.timestamp || "",
            });
          }
        } else if (
          record.type === "response_item" &&
          p &&
          (p.type === "function_call" || p.type === "custom_tool_call")
        ) {
          appendPendingTool({ name: p.name, arguments: p.arguments ?? p.input });
        }
      } else if (
        session.harness === "claude" &&
        record &&
        (record.type === "assistant" || record.message?.role === "assistant") &&
        Array.isArray(record.message?.content)
      ) {
        if (record.timestamp) pendingTimestamp = record.timestamp;
        for (const blk of record.message.content) {
          if (blk && blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
            appendPendingThought(blk.thinking);
          } else if (blk && blk.type === "tool_use" && blk.name) {
            appendPendingTool({ name: blk.name, input: blk.input });
          }
        }
      }

      const norm = normalizeHistoryEntry(sourceMeta, record, { messagesOnly: true });
      if (norm && norm.body) {
        if (/tool|system/i.test(norm.label || "")) continue;
        role = /user/i.test(norm.label) ? "user" : /attachment/i.test(norm.label) ? "attachment" : "assistant";
        body = role === "user" ? cleanConversationUserTurn(norm.body) : stripVendorInternalMarkup(norm.body).trim();
        timestamp = norm.timestamp || "";
      }
    }

    if (!role || !body || role === "attachment") continue;

    if (role === "user") {
      flushThinkingOnlyTurnIfNeeded();
      const prev = turns.at(-1);
      if (prev && prev.role === "user" && prev.body === body) continue;
      turns.push({
        role: "user",
        body,
        timestamp,
        _stepIndex: stepIndex,
        _wasTruncated: wasTruncated,
      });
      continue;
    }

    // 合并紧邻且正文完全一致的镜像记录（保留可能刚累积的思维链）
    const prev = turns.at(-1);
    if (prev && prev.role === "assistant" && prev.body === body) {
      if (pendingThoughts.length || pendingTools.length) {
        const extra = consumePendingCot();
        prev.thoughts = [...(prev.thoughts || []), ...extra.thoughts].slice(-MAX_THOUGHTS_PER_TURN);
        prev.tools = [...(prev.tools || []), ...extra.tools].slice(-MAX_TOOLS_PER_TURN);
      }
      continue;
    }

    const cot = consumePendingCot();
    const assistantTurn = {
      role: "assistant",
      body,
      timestamp: timestamp || cot.ts,
      _stepIndex: stepIndex,
      _wasTruncated: wasTruncated,
    };
    if (cot.thoughts.length > 0) {
      assistantTurn.thoughts = cot.thoughts;
      assistantTurn._thoughtMeta = cot.thoughtMeta;
    }
    if (cot.tools.length > 0) {
      assistantTurn.tools = cot.tools;
    }
    turns.push(assistantTurn);
  }

  // 若最新一轮正处于实时思考/工具调用途中（尚未输出最终 content），把实时思维链作为尾随助手轮次呈现于最新用户消息下方
  flushThinkingOnlyTurnIfNeeded();

  const sliced = turns.length > maxTurns ? turns.slice(-maxTurns) : turns;
  if (session.harness === "antigravity") {
    hydrateTruncatedAntigravitySteps(fp, sliced);
  }
  for (const item of sliced) {
    if (item.body.length > 32000) {
      item.body = `${item.body.slice(0, 32000)}\n\n…`;
    }
    delete item._stepIndex;
    delete item._wasTruncated;
    delete item._thoughtMeta;
  }
  return {
    turns: sliced,
    totalExtracted: turns.length,
    truncated: truncated || turns.length > maxTurns,
  };
}

// 整理会话关联的真实存在磁盘文件清单（通过 realpathSync 折叠软链与大小写差异，严格校验常规文件并附带精准文件类型徽标与相对目录层级）
function collectVerifiedSessionFiles(session, projectPath = "") {
  const rawFiles = Array.isArray(session?.files) ? session.files : [];
  const seen = new Set();
  const candidates = [];
  let canonicalProj = "";
  if (projectPath) {
    try {
      canonicalProj = normalizePath(fs.realpathSync.native(projectPath));
    } catch {
      canonicalProj = normalizePath(projectPath);
    }
  }

  for (const f of rawFiles) {
    if (f && typeof f === "object" && (f.isDir || f.isDirectory)) continue;
    const absPath = typeof f === "string" ? f : f?.path ? String(f.path) : "";
    if (!absPath || !path.isAbsolute(absPath)) continue;
    let realAbs = "";
    let st = null;
    try {
      realAbs = fs.realpathSync.native(absPath);
      st = fs.statSync(realAbs);
      if (!st.isFile() || st.isDirectory()) continue;
    } catch {
      continue;
    }
    const norm = normalizePath(realAbs);
    const dedupKey = st.ino ? `${st.dev}:${st.ino}` : norm.toLowerCase();
    if (seen.has(dedupKey)) continue;
    if (
      norm.includes("/.system_generated/") ||
      norm.includes("/.user_uploaded/") ||
      (norm.includes("/.gemini/antigravity/brain/") && norm.includes("/scratch/"))
    ) {
      continue;
    }
    seen.add(dedupKey);
    const inProject = Boolean(canonicalProj && isStrictSubpath(canonicalProj, norm));
    const rel = inProject
      ? path.relative(canonicalProj, realAbs).split(path.sep).join("/")
      : path.basename(realAbs);
    const relDir = inProject && rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const ext = path.extname(realAbs).replace(/^\./, "").toLowerCase();
    const { fileKind, badge } = classifyFileBadgeAndKind(ext);
    candidates.push({
      inProject,
      baseName: path.basename(realAbs),
      name: path.basename(realAbs),
      path: realAbs,
      relativePath: rel,
      relativeDir: relDir,
      ext,
      fileKind,
      badge,
    });
  }

  candidates.sort((a, b) => Number(b.inProject) - Number(a.inProject));
  const out = candidates.slice(0, 80);
  for (const item of out) delete item.inProject;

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

// 持久化与读取在 Orca 对话舞台内原地发送/跨厂商接续产生的伴随对话轮次（与原生日志自动去重合并）
function resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome = HOME) {
  const safeH = String(harness || "antigravity").replace(/[^a-z0-9_-]/gi, "_");
  const safeS = String(sessionId || "session").replace(/[^a-z0-9._-]/gi, "_").slice(0, 96);
  return path.join(baseHome || HOME, ".multi-harness-hub", "orca-inspector-turns", `${safeH}__${safeS}.jsonl`);
}

function appendInspectorCompanionTurn(harness, sessionId, turnObj, baseHome = HOME) {
  if (!harness || !sessionId || !turnObj || typeof turnObj !== "object") return false;
  try {
    const fp = resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome);
    fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
    fs.appendFileSync(fp, JSON.stringify(turnObj) + "\n", { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readInspectorCompanionTurns(harness, sessionId, baseHome = HOME) {
  const fp = resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome);
  if (!fs.existsSync(fp)) return [];
  try {
    const lines = fs.readFileSync(fp, "utf8").split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && (parsed.role === "user" || parsed.role === "assistant")) {
          out.push(parsed);
        }
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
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

  const companionPath = resolveInspectorCompanionTurnsPath(session.harness, session.id, baseHome);
  const rawFilesLen = Array.isArray(session?.files) ? session.files.length : 0;
  const memoKey = [
    session.harness,
    session.id,
    resolvedFilePath,
    statFingerprint(resolvedFilePath),
    statFingerprint(companionPath),
    effectiveProjectPath,
    rawFilesLen,
  ].join("::");

  let cachedCore = payloadMemoByStatKey.get(memoKey);
  if (!cachedCore) {
    const history = extractRecentConversationTurns(session, resolvedFilePath, MAX_HISTORY_TURNS);
    const companionTurns = readInspectorCompanionTurns(session.harness, session.id, baseHome);
    const mergedTurns = mergeNativeAndCompanionTurns(history.turns, companionTurns, MAX_HISTORY_TURNS);
    const files = collectVerifiedSessionFiles(session, effectiveProjectPath);
    cachedCore = {
      mergedTurns,
      turnsTruncated: history.truncated,
      files,
    };
    if (payloadMemoByStatKey.size >= PAYLOAD_MEMO_LIMIT) {
      const oldestKey = payloadMemoByStatKey.keys().next().value;
      if (oldestKey) payloadMemoByStatKey.delete(oldestKey);
    }
    payloadMemoByStatKey.set(memoKey, cachedCore);
  }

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
    turns: cachedCore.mergedTurns.map((t) => ({ ...t })),
    turnsTruncated: cachedCore.turnsTruncated,
    files: cachedCore.files,
  };
}

module.exports = {
  resolveBestTranscriptPath,
  isVsCodeAntigravityIdeTranscript,
  extractRecentConversationTurns,
  mergeNativeAndCompanionTurns,
  collectVerifiedSessionFiles,
  resolveInspectorCompanionTurnsPath,
  appendInspectorCompanionTurn,
  readInspectorCompanionTurns,
  buildOrcaConversationOpenPayload,
};
