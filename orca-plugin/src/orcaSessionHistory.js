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
  redactHistoryText,
} = require("../../src/core/nativePublicHistory");
const { stripVendorInternalMarkup } = require("../../src/core/markupText");
const { cleanUserPrompt } = require("../../src/core/sessionMonitor");
const { readFileTailUtf8 } = require("../../src/core/fileChangeCache");
const { querySqliteRows } = require("../../src/core/sqlite");
const { HOME, normalizePath, isStrictSubpath } = require("../../src/core/workspacePaths");

const MAX_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_FULL_HYDRATE_BYTES = 24 * 1024 * 1024;
const MAX_THOUGHT_CHARS = 3600;
const MAX_THOUGHTS_PER_TURN = 12;
const MAX_TOOLS_PER_TURN = 16;
const MAX_HISTORY_TURNS = 80;
const PAYLOAD_MEMO_LIMIT = 20;
const VERIFIED_FILES_MEMO_LIMIT = 512;
const VERIFIED_FILES_TTL_MS = 5000;
const payloadMemoByStatKey = new Map();
const verifiedFilesMemo = new Map();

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
  const cleanBody = redactHistoryText(stripVendorInternalMarkup(String(body || "")))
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

  // 仅在同一因果时间窗（默认 ±180s；原地 CLI resume 为 ±15min）或无时间戳的紧邻尾部去重，保留用户跨时段重复输入的合法短提示（如「继续」「ok」「1」）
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
    const maxDriftMs = ct.directResumed ? 900000 : 180000;
    const isNativeDuplicate =
      compTs > 0
        ? nativeEntriesForDedup.some(
            (ne) => ne.sig === sig && (ne.ts === 0 ? tailUntimedNativeSigs.has(sig) : Math.abs(ne.ts - compTs) <= maxDriftMs)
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

  // 为缺失局部时间戳的轮次补齐单调因果下界时间戳（绝不将前导无时间戳消息错误推向未来时间点），确保同一流内 [user -> assistant] 相对顺序 100% 不反转
  let runningNativeTs = 0;
  const tagged = [];
  for (let i = 0; i < natives.length; i += 1) {
    const rawMs = parsedNativeTs[i];
    if (rawMs > runningNativeTs) runningNativeTs = rawMs;
    const effectiveTs = rawMs > 0 ? Math.max(rawMs, runningNativeTs) : runningNativeTs;
    tagged.push({ turn: natives[i], ts: effectiveTs, streamRank: 0, seq: i });
  }

  const parsedCompTs = uniqueCompanions.map((ct) => parseTurnTimestampMs(ct.timestamp));
  let runningCompTs = 0;
  for (let j = 0; j < uniqueCompanions.length; j += 1) {
    const ct = uniqueCompanions[j];
    const rawMs = parsedCompTs[j];
    if (rawMs > runningCompTs) runningCompTs = rawMs;
    let effectiveTs = rawMs > 0 ? Math.max(rawMs, runningCompTs) : runningCompTs;
    if (effectiveTs === 0) {
      let nextKnown = 0;
      for (let k = j + 1; k < parsedCompTs.length; k += 1) {
        if (parsedCompTs[k] > 0) {
          nextKnown = parsedCompTs[k];
          break;
        }
      }
      effectiveTs = nextKnown > 0 ? nextKnown : runningNativeTs;
    }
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

function summarizeTranscriptToolCall(rawCall, baseDir = "") {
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
  let absFilePath = "";
  if (candidatePath) {
    if (path.isAbsolute(candidatePath)) {
      absFilePath = candidatePath;
    } else if (baseDir && path.isAbsolute(baseDir)) {
      const joined = path.resolve(baseDir, candidatePath);
      try {
        if (fs.existsSync(joined) && fs.statSync(joined).isFile()) {
          absFilePath = joined;
        }
      } catch {}
    }
  }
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

// 净化用户输入正文：保留完整多行正文（不截断 360 字），剥离 <USER_REQUEST> / <voice_instructions> / <oai-mem-citation> 与跨会话续接上下文头部，绝不将纯系统消息或 2500 字上下文信封直接泄漏为用户气泡
function cleanConversationUserTurn(raw = "") {
  let txt = String(raw || "");
  if (!txt.trim()) return "";
  const reqMatch = txt.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    txt = reqMatch[1] || "";
  } else if (/The following is a <SYSTEM_MESSAGE> not actually sent by the user/i.test(txt)) {
    return "";
  }
  const ctxHdr = /^#\s*(?:Conversation Context|Parallel Demand Context)\s*\(([^)\n]*)\)[\s\S]*?\n##\s*(?:Current User Message|User Request|New User Instruction|Parallel Task)\s*\r?\n([\s\S]*)$/i.exec(
    txt.trim()
  );
  if (ctxHdr) {
    const origin = String(ctxHdr[1] || "").trim();
    const userMsg = stripVendorInternalMarkup(ctxHdr[2] || "").trim();
    if (userMsg) {
      return origin ? `> ↳ Continued from **${origin}**\n\n${userMsg}` : userMsg;
    }
  }
  const stripped = stripVendorInternalMarkup(txt).trim();
  if (stripped) return stripped;
  // 若原文包含系统信封标签且剥离后为空，说明整条记录均为系统信封，必须返回空串予以丢弃
  if (/<[a-z_][a-z0-9_:-]*\b/i.test(raw)) return "";
  return cleanUserPrompt(txt);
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

// 解析某条会话最适合快速提取人类可读对话的本地轨迹路径（兼容 Antigravity IDE transcript.jsonl 与 Antigravity 2.0 CLI conversations/<uuid>.db SQLite 存储）
function resolveBestTranscriptPath(session, baseHome = HOME) {
  if (!session) return "";
  const direct = typeof session.filePath === "string" ? session.filePath.trim() : "";
  if (session.harness === "antigravity") {
    if (direct && fs.existsSync(direct)) {
      if (direct.endsWith(".db")) return direct;
      const dir = path.dirname(direct);
      const compactCandidate = path.join(dir, "transcript.jsonl");
      if (fs.existsSync(compactCandidate)) return compactCandidate;
      return direct;
    }
    const pub = resolvePublicHistoryPath(session, baseHome);
    if (pub && fs.existsSync(pub)) {
      if (pub.endsWith(".db")) return pub;
      const compactCandidate = path.join(path.dirname(pub), "transcript.jsonl");
      return fs.existsSync(compactCandidate) ? compactCandidate : pub;
    }
    const rawId = typeof session.id === "string" ? session.id.trim() : "";
    if (rawId && /^[a-z0-9._-]+$/i.test(rawId)) {
      const dbCandidates = [
        path.join(baseHome || HOME, ".gemini", "antigravity", "conversations", `${rawId}.db`),
        path.join(baseHome || HOME, ".gemini", "antigravity-cli", "conversations", `${rawId}.db`),
        path.join(baseHome || HOME, ".gemini", "antigravity-ide", "conversations", `${rawId}.db`),
      ];
      for (const cand of dbCandidates) {
        if (fs.existsSync(cand)) return cand;
      }
    }
    return "";
  }
  if (direct && fs.existsSync(direct)) return direct;
  const pub = resolvePublicHistoryPath(session, baseHome);
  return pub && fs.existsSync(pub) ? pub : "";
}

// 零依赖解析 Antigravity 2.0 CLI SQLite `conversations/<uuid>.db` 中的 Protobuf 轨迹步骤（提取 USER_INPUT、PLANNER_RESPONSE 完整正文、思维链与工具调用）
function readProtoVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift < 70n) {
    const byte = buf[pos];
    pos += 1;
    val |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { val, next: pos };
    shift += 7n;
  }
  return null;
}

function parseProtoWireFields(buf) {
  const fields = [];
  if (!buf || !buf.length) return fields;
  let offset = 0;
  while (offset < buf.length) {
    const tag = readProtoVarint(buf, offset);
    if (!tag || tag.val <= 0n) break;
    offset = tag.next;
    const fieldNo = Number(tag.val >> 3n);
    const wireType = Number(tag.val & 7n);
    if (fieldNo <= 0) break;
    if (wireType === 0) {
      const v = readProtoVarint(buf, offset);
      if (!v) break;
      offset = v.next;
      fields.push({ fieldNo, wireType, intVal: v.val });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      offset += 8;
    } else if (wireType === 2) {
      const lv = readProtoVarint(buf, offset);
      if (!lv) break;
      const len = Number(lv.val);
      if (!Number.isFinite(len) || len < 0 || lv.next + len > buf.length) break;
      fields.push({ fieldNo, wireType, bytes: buf.subarray(lv.next, lv.next + len) });
      offset = lv.next + len;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

function decodeAntigravityProtoTimestampIso(metaBytes) {
  if (!metaBytes || !metaBytes.length) return "";
  for (const mf of parseProtoWireFields(metaBytes)) {
    if (mf.fieldNo === 1 && mf.wireType === 2 && mf.bytes) {
      let sec = 0n;
      let nanos = 0n;
      for (const tf of parseProtoWireFields(mf.bytes)) {
        if (tf.fieldNo === 1 && tf.wireType === 0) sec = tf.intVal;
        else if (tf.fieldNo === 2 && tf.wireType === 0) nanos = tf.intVal;
      }
      if (sec > 946684800n && sec < 4102444800n) {
        const ms = Number(sec) * 1000 + Math.floor(Number(nanos) / 1e6);
        return new Date(ms).toISOString();
      }
    }
  }
  return "";
}

function extractTurnsFromAntigravitySqliteDb(dbPath, maxTurns = 80, baseDir = "") {
  if (!dbPath || !fs.existsSync(dbPath)) return { turns: [], totalExtracted: 0, truncated: false };
  const rows = querySqliteRows(
    dbPath,
    "SELECT idx, step_type, hex(step_payload) AS payload_hex FROM steps WHERE step_type IN (14, 15) ORDER BY idx ASC",
    [],
    { busyTimeoutMs: 1200 }
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    return { turns: [], totalExtracted: 0, truncated: false };
  }

  const turns = [];
  let pendingThoughts = [];
  let pendingThoughtSet = new Set();
  let pendingTools = [];
  let pendingToolSet = new Set();
  let pendingTimestamp = "";

  const appendThought = (rawThought) => {
    const clean = clipThoughtText(rawThought);
    if (!clean || pendingThoughtSet.has(clean)) return;
    pendingThoughtSet.add(clean);
    pendingThoughts.push(clean);
    if (pendingThoughts.length > MAX_THOUGHTS_PER_TURN) {
      pendingThoughts = pendingThoughts.slice(-MAX_THOUGHTS_PER_TURN);
    }
  };

  const appendTool = (rawCall) => {
    const summary = summarizeTranscriptToolCall(rawCall, baseDir);
    if (!summary) return;
    const key = `${summary.name}::${summary.detail || ""}::${summary.filePath || ""}`;
    if (pendingToolSet.has(key)) return;
    pendingToolSet.add(key);
    pendingTools.push(summary);
    if (pendingTools.length > MAX_TOOLS_PER_TURN) {
      pendingTools = pendingTools.slice(-MAX_TOOLS_PER_TURN);
    }
  };

  const consumeCot = () => {
    const thoughts = pendingThoughts;
    const tools = pendingTools;
    const ts = pendingTimestamp;
    pendingThoughts = [];
    pendingThoughtSet = new Set();
    pendingTools = [];
    pendingToolSet = new Set();
    pendingTimestamp = "";
    return { thoughts, tools, ts };
  };

  const flushThinkingOnly = () => {
    if (pendingThoughts.length === 0 && pendingTools.length === 0) return;
    const { thoughts, tools, ts } = consumeCot();
    turns.push({
      role: "assistant",
      body: "",
      timestamp: ts,
      thoughts,
      tools,
      isThinkingOnly: true,
    });
  };

  for (const row of rows) {
    const hex = typeof row?.payload_hex === "string" ? row.payload_hex.trim() : "";
    if (!hex) continue;
    const buf = Buffer.from(hex, "hex");
    const topFields = parseProtoWireFields(buf);
    let stepTs = "";
    for (const f of topFields) {
      if (f.fieldNo === 5 && f.wireType === 2 && !stepTs) {
        stepTs = decodeAntigravityProtoTimestampIso(f.bytes);
      }
    }
    const stepType = Number(row.step_type);
    if (stepType === 14) {
      let rawUser = "";
      for (const f of topFields) {
        if (f.fieldNo === 19 && f.wireType === 2 && f.bytes) {
          let fallbackChunk = "";
          for (const uf of parseProtoWireFields(f.bytes)) {
            if (uf.fieldNo === 2 && uf.wireType === 2 && uf.bytes) {
              rawUser = uf.bytes.toString("utf8");
              break;
            }
            if (uf.fieldNo === 1 && uf.wireType === 2 && uf.bytes && !fallbackChunk) {
              for (const cf of parseProtoWireFields(uf.bytes)) {
                if (cf.fieldNo === 1 && cf.wireType === 2 && cf.bytes) {
                  fallbackChunk = cf.bytes.toString("utf8");
                  break;
                }
              }
            }
          }
          if (!rawUser && fallbackChunk) rawUser = fallbackChunk;
        }
      }
      const cleaned = cleanConversationUserTurn(rawUser);
      if (cleaned) {
        flushThinkingOnly();
        const prev = turns.at(-1);
        if (!prev || prev.role !== "user" || prev.body !== cleaned) {
          turns.push({ role: "user", body: cleaned, timestamp: stepTs });
        }
      }
    } else if (stepType === 15) {
      if (stepTs) pendingTimestamp = stepTs;
      let rawReply = "";
      let fallbackReply = "";
      for (const f of topFields) {
        if (f.fieldNo === 20 && f.wireType === 2 && f.bytes) {
          for (const pf of parseProtoWireFields(f.bytes)) {
            if (pf.fieldNo === 3 && pf.wireType === 2 && pf.bytes) {
              appendThought(pf.bytes.toString("utf8"));
            } else if (pf.fieldNo === 7 && pf.wireType === 2 && pf.bytes) {
              let toolName = "";
              let toolArgs = "";
              for (const tf of parseProtoWireFields(pf.bytes)) {
                if (tf.fieldNo === 2 && tf.wireType === 2 && tf.bytes) toolName = tf.bytes.toString("utf8");
                else if (tf.fieldNo === 3 && tf.wireType === 2 && tf.bytes) toolArgs = tf.bytes.toString("utf8");
              }
              if (toolName) appendTool({ name: toolName, arguments: toolArgs });
            } else if (pf.fieldNo === 8 && pf.wireType === 2 && pf.bytes) {
              rawReply = pf.bytes.toString("utf8");
            } else if (pf.fieldNo === 1 && pf.wireType === 2 && pf.bytes && !fallbackReply) {
              fallbackReply = pf.bytes.toString("utf8");
            }
          }
        }
      }
      const replyBody = stripVendorInternalMarkup(rawReply || fallbackReply || "").trim();
      if (replyBody) {
        const prev = turns.at(-1);
        if (prev && prev.role === "assistant" && prev.body === replyBody) {
          if (pendingThoughts.length || pendingTools.length) {
            const extra = consumeCot();
            prev.thoughts = [...(prev.thoughts || []), ...extra.thoughts].slice(-MAX_THOUGHTS_PER_TURN);
            prev.tools = [...(prev.tools || []), ...extra.tools].slice(-MAX_TOOLS_PER_TURN);
          }
          continue;
        }
        const cot = consumeCot();
        const turnObj = {
          role: "assistant",
          body: replyBody,
          timestamp: stepTs || cot.ts,
        };
        if (cot.thoughts.length > 0) turnObj.thoughts = cot.thoughts;
        if (cot.tools.length > 0) turnObj.tools = cot.tools;
        turns.push(turnObj);
      }
    }
  }

  flushThinkingOnly();
  const sliced = turns.length > maxTurns ? turns.slice(-maxTurns) : turns;
  for (const item of sliced) {
    if (item.body.length > 32000) {
      item.body = `${item.body.slice(0, 32000)}\n\n…`;
    }
  }
  return {
    turns: sliced,
    totalExtracted: turns.length,
    truncated: turns.length > maxTurns,
  };
}

// 判断该会话是否属于 VS Code Antigravity IDE 专属 brain 存储（Orca 的 agy CLI 无法直接回放其历史气泡，仅能新建引用对话）
function isVsCodeAntigravityIdeTranscript(session, resolvedFilePath = "", baseHome = HOME) {
  if (!session || session.harness !== "antigravity") return false;
  const fp = normalizePath(resolvedFilePath || session.filePath || "");
  if (!fp) return true;
  const ideBrainRoot = normalizePath(path.join(baseHome, ".gemini", "antigravity", "brain"));
  return fp === ideBrainRoot || isStrictSubpath(ideBrainRoot, fp);
}

// 从本地 JSONL 或 SQLite 轨迹尾部快速提取干净的 User ⇄ Assistant 真实人类对话轮次（严格剔除内部工具 JSON、GENERIC 工具回显与 SYSTEM_MESSAGE 噪音）
function extractRecentConversationTurns(session, resolvedFilePath = "", maxTurns = 80) {
  const fp = resolvedFilePath || (session?.filePath ? String(session.filePath) : "");
  if (!fp || !fs.existsSync(fp)) return { turns: [], truncated: false };
  const baseDir = String(session?.folderPath || session?.projectPath || "");
  if (session?.harness === "antigravity" && fp.endsWith(".db")) {
    return extractTurnsFromAntigravitySqliteDb(fp, maxTurns, baseDir);
  }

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
  let pendingThoughtSet = new Set();
  let pendingThoughtMeta = [];
  let pendingTools = [];
  let pendingToolSet = new Set();
  let pendingTimestamp = "";

  const appendPendingThought = (rawThought, stepIdx = null, thoughtTruncated = false) => {
    const clean = clipThoughtText(rawThought);
    if (!clean) return;
    if (pendingThoughtSet.has(clean)) return;
    pendingThoughtSet.add(clean);
    pendingThoughts.push(clean);
    pendingThoughtMeta.push({ stepIndex: stepIdx, wasTruncated: Boolean(thoughtTruncated) });
    if (pendingThoughts.length > MAX_THOUGHTS_PER_TURN) {
      pendingThoughts = pendingThoughts.slice(-MAX_THOUGHTS_PER_TURN);
      pendingThoughtMeta = pendingThoughtMeta.slice(-MAX_THOUGHTS_PER_TURN);
    }
  };

  const appendPendingTool = (rawCall) => {
    const summary = summarizeTranscriptToolCall(rawCall, baseDir);
    if (!summary) return;
    const dedupKey = `${summary.name}::${summary.detail || ""}::${summary.filePath || ""}`;
    if (pendingToolSet.has(dedupKey)) return;
    pendingToolSet.add(dedupKey);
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
    pendingThoughtSet = new Set();
    pendingThoughtMeta = [];
    pendingTools = [];
    pendingToolSet = new Set();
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

    // 合并紧邻且正文完全一致或属于同一 Claude message.id 的多行流式记录（保留累积的思维链与工具徽标）
    const claudeMsgId =
      session.harness === "claude" && typeof record?.message?.id === "string" && record.message.id.trim()
        ? record.message.id.trim()
        : "";
    const prev = turns.at(-1);
    if (
      prev &&
      prev.role === "assistant" &&
      (prev.body === body || (claudeMsgId && prev._claudeMsgId === claudeMsgId))
    ) {
      if (claudeMsgId && prev._claudeMsgId === claudeMsgId && body && body !== prev.body) {
        prev.body = body.startsWith(prev.body) ? body : `${prev.body}\n\n${body}`;
      }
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
      ...(claudeMsgId ? { _claudeMsgId: claudeMsgId } : {}),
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
    delete item._claudeMsgId;
  }
  return {
    turns: sliced,
    totalExtracted: turns.length,
    truncated: truncated || turns.length > maxTurns,
  };
}

// 整理会话关联的真实存在磁盘文件清单（通过 realpathSync 折叠软链与大小写差异，5s TTL 内存记忆化防止高频重复 statSync）
function collectVerifiedSessionFiles(session, projectPath = "") {
  const rawFiles = Array.isArray(session?.files) ? session.files : [];
  if (rawFiles.length === 0) return [];
  const now = Date.now();
  const firstSample = typeof rawFiles[0] === "string" ? rawFiles[0] : rawFiles[0]?.path || "";
  const lastSample =
    typeof rawFiles[rawFiles.length - 1] === "string"
      ? rawFiles[rawFiles.length - 1]
      : rawFiles[rawFiles.length - 1]?.path || "";
  const memoKey = `${session?.harness || ""}:${session?.id || ""}::${rawFiles.length}::${session?.updatedAt || 0}::${projectPath || ""}::${firstSample}::${lastSample}`;
  const cached = verifiedFilesMemo.get(memoKey);
  if (cached && now - cached.at < VERIFIED_FILES_TTL_MS) {
    return cached.files;
  }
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
  if (verifiedFilesMemo.size >= VERIFIED_FILES_MEMO_LIMIT) {
    const oldestKey = verifiedFilesMemo.keys().next().value;
    if (oldestKey) verifiedFilesMemo.delete(oldestKey);
  }
  verifiedFilesMemo.set(memoKey, { at: now, files: out });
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
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size <= 0) return [];
    const clipped = st.size > MAX_TAIL_BYTES;
    const raw = readFileTailUtf8(fp, MAX_TAIL_BYTES) || "";
    const lines = raw.split(/\r?\n/);
    if (clipped && lines.length > 1) lines.shift();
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
    continuedFrom: String(session.continuedFrom || ""),
    subagents: Array.isArray(session.subagents) ? session.subagents : [],
    turns: cachedCore.mergedTurns.map((t) => ({ ...t })),
    turnsTruncated: cachedCore.turnsTruncated,
    files: cachedCore.files,
  };
}

module.exports = {
  resolveBestTranscriptPath,
  isVsCodeAntigravityIdeTranscript,
  cleanConversationUserTurn,
  extractTurnsFromAntigravitySqliteDb,
  extractRecentConversationTurns,
  mergeNativeAndCompanionTurns,
  collectVerifiedSessionFiles,
  resolveInspectorCompanionTurnsPath,
  appendInspectorCompanionTurn,
  readInspectorCompanionTurns,
  buildOrcaConversationOpenPayload,
};
