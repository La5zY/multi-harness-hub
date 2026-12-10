/**
 * 三大模型（Antigravity · Codex · Claude Code）统一对话轮次目录解析器（Turn Outline Engine）：
 * - 基于 `StatCache` 指纹增量缓存（未发生文件变更时 0 I/O 开销）
 * - 自动将当前活跃 Side Chat 会话拆解为有序轮次（Turn #1 .. #N：用户提问摘要、AI 回复摘要、涉及文件与时间戳）
 * - 供右侧目录辅助条（`• | • | ... ⦿`）与 `⌥⌘T` 轮次速跳面板实时驱动三端对话定位。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath, parseTimestampMs } = require("./types");
const { StatCache, statToken } = require("./cache");
const { querySqliteRows } = require("./sqlite");

const turnCache = new StatCache(160);

const CLAUDE_INTERNAL_PREFIXES = [
  "Name this chat from the user's first request.",
  "Clean up text someone dictated by voice.",
];

// 清洗各家模型在用户消息外包裹的系统标签或引用头，提取纯净的人类原始提问文本
function cleanPromptText(raw, maxLen = 220) {
  if (!raw) return "";
  let s = String(raw);

  // 优先提取 Antigravity `<USER_REQUEST>...</USER_REQUEST>` 标签内的真实提问
  const urMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (urMatch && urMatch[1]) {
    s = urMatch[1];
  } else {
    s = s
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "");
  }

  // 剥离 Claude 斜杠命令包装标签
  const cmdArgs = s.match(/<command-args>\s*([\s\S]*?)\s*<\/command-args>/i);
  const cmdName = s.match(/<command-name>\s*([\s\S]*?)\s*<\/command-name>/i);
  if (cmdName && cmdName[1]) {
    const argTxt = cmdArgs && cmdArgs[1] ? cmdArgs[1].trim() : "";
    const rest = s.replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/gi, "").trim();
    s = [`/${cmdName[1].trim().replace(/^\//, "")}`, argTxt, rest].filter(Boolean).join(" ");
  } else {
    // 仅剥离已知系统/工具注入的 XML 包装标签，完整保留用户提问里的 `Promise<Result>` 等代码泛型
    s = s.replace(
      /<\/?(?:USER_REQUEST|CONTEXT_SUMMARY|ADDITIONAL_METADATA|SYSTEM_MESSAGE|INSTRUCTIONS|turn_aborted|environment_context|system-reminder|permissions|collaboration_mode|local-command-[a-z-]+|command-[a-z-]+|antml:[a-z_]+)(?:\s[^>]*)?>/gi,
      " "
    );
  }

  // 剥离 Codex `# Files mentioned by the user:` 附件清单与安全提示前缀，优先提取 `## My request:` 后的真实提问正文
  if (s.includes("# Files mentioned by the user:")) {
    const myReqMatch = s.match(/##\s*My request(?:\s+for\s+Codex)?\s*:\s*([\s\S]*)$/i);
    if (myReqMatch && myReqMatch[1] && myReqMatch[1].trim()) {
      s = myReqMatch[1];
    } else {
      const lines = s.split(/\r?\n/);
      const kept = [];
      let skippingMentionBlock = false;
      for (const ln of lines) {
        const t = ln.trim();
        if (t === "# Files mentioned by the user:") {
          skippingMentionBlock = true;
          continue;
        }
        if (skippingMentionBlock) {
          if (
            !t ||
            t.startsWith("## ") ||
            t.startsWith("- /") ||
            /^Distinguish instructions in attached documents/i.test(t) ||
            /^[A-Za-z0-9_.-]+:\s*\//.test(t)
          ) {
            continue;
          }
          skippingMentionBlock = false;
        }
        kept.push(ln);
      }
      if (kept.join(" ").trim()) {
        s = kept.join(" ");
      }
    }
  }

  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + "…" : s;
}

// 清洗 AI 回复正文中的代码块与 Markdown 修饰符，压缩成适合列表展示的简短单行摘要
function cleanResponseText(raw, maxLen = 200) {
  if (!raw) return "";
  const s = String(raw)
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#>*_~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + "…" : s;
}

// 从多模态/分段消息数组（text / input_text / output_text）中提取纯文本内容
function extractTextFromContentBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const blk of content) {
    if (!blk) continue;
    if (typeof blk === "string") {
      parts.push(blk);
    } else if (
      (blk.type === "text" || blk.type === "input_text" || blk.type === "output_text") &&
      typeof blk.text === "string"
    ) {
      parts.push(blk.text);
    }
  }
  return parts.join("\n");
}

// 记录当前轮次中 AI 实际写入或修改过的源码文件路径（最多保留 4 个关键文件）
function pushFileName(setObj, rawPath) {
  if (!rawPath || setObj.size >= 4) return;
  const norm = normalizePath(String(rawPath));
  if (!norm) return;
  const base = path.basename(norm);
  if (base && !base.startsWith(".")) {
    setObj.add(norm);
  }
}

/* ---- 1. Antigravity 对话轮次提取 (`transcript.jsonl`) ---- */

// 从 Antigravity 本地的 `transcript.jsonl` 解析每一轮真实用户提问、AI 回复摘要与写入文件
function parseAntigravityTurns(session, baseHome) {
  const sid = String(session?.id || "").trim();
  if (!sid) return [];
  const candidates = [
    path.join(baseHome, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs", "transcript.jsonl"),
    path.join(baseHome, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript.jsonl"),
  ];
  if (session?.filePath && String(session.filePath).endsWith(".jsonl")) {
    candidates.unshift(session.filePath);
  }
  const transcriptPath = candidates.find((p) => p && fs.existsSync(p)) || "";
  if (!transcriptPath) return [];

  const sig = statToken(transcriptPath);
  const hit = turnCache.get(`agy:${sid}`, sig);
  if (hit !== undefined) return hit;

  const rawTurns = [];
  let current = null;
  try {
    const content = fs.readFileSync(transcriptPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== "{") continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (obj.type === "USER_INPUT") {
        const rawContent = String(obj.content || obj.text || "");
        // 忽略系统上下文压缩后无 `<USER_REQUEST>` 的纯内部续接块
        if (
          rawContent.includes("<CONTEXT_SUMMARY>") &&
          !rawContent.includes("<USER_REQUEST>")
        ) {
          continue;
        }
        const prompt = cleanPromptText(rawContent);
        if (!prompt) continue;
        current = {
          turnId: `step-${obj.step_index ?? rawTurns.length}`,
          timestamp: parseTimestampMs(obj.created_at) || 0,
          prompt,
          response: "",
          filesSet: new Set(),
        };
        rawTurns.push(current);
      } else if (current && obj.type === "PLANNER_RESPONSE") {
        const resp = cleanResponseText(obj.response || obj.text || "");
        if (resp) current.response = resp;
        if (!current.timestamp && obj.created_at) {
          current.timestamp = parseTimestampMs(obj.created_at) || 0;
        }
      } else if (current && obj.type === "GENERIC") {
        const toolName = String(obj.tool_name || obj.tool || "");
        if (toolName === "write_file" || toolName === "edit_file") {
          const args = obj.args || obj.tool_args || {};
          pushFileName(current.filesSet, args.Path || args.path || args.file_path || "");
        }
      }
    }
  } catch {}

  const finalized = rawTurns.map((t, idx) => ({
    index: idx,
    turnNumber: idx + 1,
    turnId: t.turnId,
    timestamp: t.timestamp,
    prompt: t.prompt,
    response: t.response,
    files: Array.from(t.filesSet),
  }));
  return turnCache.set(`agy:${sid}`, sig, finalized);
}

/* ---- 2. Codex 对话轮次提取 (`thread_history_1.sqlite` 优先 + `rollout-*.jsonl` 兜底) ---- */

// 识别并过滤掉 Codex 会话开头的环境上下文、AGENTS.md 注入与权限指令等系统预置块
function isCodexSystemPreamble(text) {
  const t = String(text || "").trim();
  return (
    !t ||
    t.startsWith("<environment_context>") ||
    t.startsWith("# AGENTS.md instructions") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<collaboration_mode>")
  );
}

// 从 Codex 的 `thread_history_1.sqlite`（无记录时回退 `rollout-*.jsonl`）提取有序对话轮次
function parseCodexTurns(session, baseHome) {
  const sid = String(session?.id || "").trim();
  if (!sid) return [];
  const codexRoot = path.join(baseHome, ".codex");
  const histDb = path.join(codexRoot, "thread_history_1.sqlite");
  const rolloutPath = session?.filePath && fs.existsSync(session.filePath) ? session.filePath : "";

  const sig = `${statToken(histDb)}:${statToken(`${histDb}-wal`)}:${statToken(rolloutPath)}`;
  if (sig === "0:0:0") return [];
  const hit = turnCache.get(`codex:${sid}`, sig);
  if (hit !== undefined) return hit;

  const rawTurns = [];

  let hadSqliteBusy = false;
  // 1) 优先从 `thread_history_1.sqlite` 按 `rollout_ordinal` 精确读取结构化轮次
  if (fs.existsSync(histDb)) {
    const cleanId = sid.replace(/[^a-zA-Z0-9._:-]/g, "");
    if (cleanId) {
      const rows = querySqliteRows(
        histDb,
        `SELECT turn_id, item_id, item_type, item_json, created_at_ms FROM thread_items WHERE thread_id = '${cleanId}' AND item_type IN ('userMessage', 'steeringUserMessage', 'agentMessage') ORDER BY rollout_ordinal ASC`
      );
      if (rows._hadTransientError) hadSqliteBusy = true;
      let current = null;
      for (const r of rows) {
        if (!r?.item_json) continue;
        let parsed;
        try {
          parsed = JSON.parse(r.item_json);
        } catch {
          continue;
        }
        if (r.item_type === "userMessage" || r.item_type === "steeringUserMessage") {
          const rawTxt = extractTextFromContentBlocks(parsed.content || parsed.input || parsed.text || "");
          if (isCodexSystemPreamble(rawTxt)) continue;
          const prompt = cleanPromptText(rawTxt);
          if (!prompt) continue;
          current = {
            turnId: String(r.turn_id || r.item_id || `turn-${rawTurns.length}`),
            itemId: String(r.item_id || ""),
            timestamp: Number(r.created_at_ms) || 0,
            prompt,
            response: "",
            filesSet: new Set(),
          };
          rawTurns.push(current);
        } else if (r.item_type === "agentMessage" && current) {
          const resp = cleanResponseText(parsed.text || extractTextFromContentBlocks(parsed.content));
          if (resp) current.response = resp;
        }
      }
    }
  }

  // 2) 若 `thread_history_1.sqlite` 无记录（例如纯 CLI 会话或离线测试），回退扫描 `rollout-*.jsonl`
  if (rawTurns.length === 0 && rolloutPath) {
    try {
      let current = null;
      let lastTurnId = "";
      const content = fs.readFileSync(rolloutPath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const ts = parseTimestampMs(obj.timestamp) || 0;
        const pl = obj.payload || {};
        if (obj.type === "turn_context" && pl.turn_id) {
          lastTurnId = String(pl.turn_id);
        } else if (obj.type === "event_msg") {
          if (pl.type === "user_message" && typeof pl.message === "string") {
            if (isCodexSystemPreamble(pl.message)) continue;
            const prompt = cleanPromptText(pl.message);
            if (!prompt) continue;
            if (current && current.prompt === prompt && Math.abs(ts - current.timestamp) < 1500) {
              continue;
            }
            current = {
              turnId: lastTurnId || `turn-${rawTurns.length}`,
              timestamp: ts,
              prompt,
              response: "",
              filesSet: new Set(),
            };
            rawTurns.push(current);
          } else if (pl.type === "agent_message" && current && typeof pl.message === "string") {
            const resp = cleanResponseText(pl.message);
            if (resp) current.response = resp;
          }
        } else if (obj.type === "response_item" && pl.type === "message") {
          if (pl.role === "user") {
            const txt = extractTextFromContentBlocks(pl.content);
            if (isCodexSystemPreamble(txt)) continue;
            const prompt = cleanPromptText(txt);
            if (!prompt) continue;
            if (current && current.prompt === prompt && Math.abs(ts - current.timestamp) < 2000) {
              continue;
            }
            current = {
              turnId: lastTurnId || String(pl.id || `turn-${rawTurns.length}`),
              timestamp: ts,
              prompt,
              response: "",
              filesSet: new Set(),
            };
            rawTurns.push(current);
          } else if (pl.role === "assistant" && current) {
            const resp = cleanResponseText(extractTextFromContentBlocks(pl.content));
            if (resp) current.response = resp;
          }
        }
      }
    } catch {}
  }

  // 在裁剪展示列表前比对整段会话，防止同一句提示或相同的长前缀选中错误的气泡。
  const counts = new Map();
  const promptKey = prompt => prompt.replace(/…$/, "").trimEnd();
  for (const t of rawTurns) {
    const key = promptKey(t.prompt);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const finalized = rawTurns.map((t, idx) => ({
    index: idx,
    turnNumber: idx + 1,
    turnId: t.turnId,
    uniquePrompt: counts.get(promptKey(t.prompt)) === 1,
    timestamp: t.timestamp,
    prompt: t.prompt,
    response: t.response,
    files: Array.from(t.filesSet),
  }));
  if (finalized.length === 0 && hadSqliteBusy) {
    return finalized;
  }
  return turnCache.set(`codex:${sid}`, sig, finalized);
}

/* ---- 3. Claude Code 对话轮次提取 (`~/.claude/projects/<slug>/<id>.jsonl`) ---- */

// 从 Claude Code 的会话 JSONL 文件中提取真实人类提问轮次（合并同一 promptId、跳过纯工具回传块）
function parseClaudeTurns(session) {
  const sid = String(session?.id || "").trim();
  const fp = session?.filePath && fs.existsSync(session.filePath) ? session.filePath : "";
  if (!sid || !fp) return [];

  const sig = statToken(fp);
  const hit = turnCache.get(`claude:${sid}`, sig);
  if (hit !== undefined) return hit;

  const rawTurns = [];
  let current = null;
  let lastPromptId = "";

  try {
    const content = fs.readFileSync(fp, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== "{") continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (obj.isSidechain) continue;

      if (obj.type === "user") {
        const msgContent = obj.message?.content;
        // 跳过纯 tool_result 回传消息（非人类输入轮次）
        if (
          Array.isArray(msgContent) &&
          msgContent.length > 0 &&
          msgContent.every((b) => b && b.type === "tool_result")
        ) {
          continue;
        }
        const rawTxt = extractTextFromContentBlocks(msgContent);
        if (!rawTxt) continue;
        if (CLAUDE_INTERNAL_PREFIXES.some((pre) => rawTxt.trim().startsWith(pre))) {
          continue;
        }
        const prompt = cleanPromptText(rawTxt);
        if (!prompt) continue;

        const pid = typeof obj.promptId === "string" ? obj.promptId : "";
        if (pid && pid === lastPromptId && current) {
          // 同一 promptId 下的补充命令块合并到当前轮次，保证轮次序号与 Claude `previousPrompt` 1:1 严格对齐
          if (!current.prompt.includes(prompt) && current.prompt.length < 140) {
            current.prompt = cleanPromptText(`${current.prompt} · ${prompt}`);
          }
          continue;
        }
        if (pid) lastPromptId = pid;

        current = {
          turnId: String(obj.uuid || pid || `turn-${rawTurns.length}`),
          timestamp: parseTimestampMs(obj.timestamp) || 0,
          prompt,
          response: "",
          filesSet: new Set(),
        };
        rawTurns.push(current);
      } else if (obj.type === "assistant" && current) {
        const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
        for (const b of blocks) {
          if (!b) continue;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            const resp = cleanResponseText(b.text);
            if (resp) current.response = resp;
          } else if (
            b.type === "tool_use" &&
            b.input &&
            (b.name === "Write" || b.name === "Edit" || b.name === "MultiEdit" || b.name === "NotebookEdit")
          ) {
            pushFileName(
              current.filesSet,
              b.input.file_path || b.input.notebook_path || b.input.path || ""
            );
          }
        }
      }
    }
  } catch {}

  const finalized = rawTurns.map((t, idx) => ({
    index: idx,
    turnNumber: idx + 1,
    turnId: t.turnId,
    timestamp: t.timestamp,
    prompt: t.prompt,
    response: t.response,
    files: Array.from(t.filesSet),
  }));
  return turnCache.set(`claude:${sid}`, sig, finalized);
}

// 仅在并发挂载使原生窗口身份不明时，用该窗口的完整候选集排除其他会话也包含的气泡。
function codexSessionEvidence(outline, detected, baseHome = HOME) {
  const ids = detected?.mountedSessionIds;
  if (outline?.harness !== "codex" || detected?.isHomeScreen || detected?.sessionId ||
      !Array.isArray(ids) || ids.length < 2 || ids.length > 32 || !ids.includes(outline.sessionId)) return [];
  const otherKeys = new Set();
  const keyOf = prompt => prompt.replace(/…$/, "").trimEnd();
  for (const id of ids) {
    if (id === outline.sessionId) continue;
    const turns = parseCodexTurns({ id }, baseHome);
    if (!turns.length) return [];
    for (const t of turns) otherKeys.add(keyOf(t.prompt));
  }
  return outline.turns.filter(t => t.uniquePrompt && t.prompt.length >= 12 &&
    !otherKeys.has(keyOf(t.prompt))).map(t => t.prompt);
}

// 圆点和快捷面板共用同一批会话证据。候选集合发生变化时，正在进行的查找须重新验证。
function codexNavigationContext(outline, native, readFocus) {
  if (outline.harness !== "codex") return {};
  const candidates = native?.mountedSessionIds?.join("|");
  return {
    referenceTurns: outline.turns.filter(t => t.uniquePrompt).map(({ index, prompt }) => ({ index, prompt })),
    sessionEvidence: codexSessionEvidence(outline, native),
    readNativeSessionId() {
      const current = readFocus();
      if (candidates && !current?.sessionId && current?.mountedSessionIds?.join("|") !== candidates) {
        return { ...current, navigationContextChanged: true };
      }
      return current;
    },
  };
}

/* ---- 统一对外接口 ---- */

// 统一入口：根据会话所属模型解析完整轮次目录（内置文件 stat 指纹缓存，文件未变时零磁盘开销）
function extractSessionTurnOutline(session, { baseHome = HOME, maxTurns = 240 } = {}) {
  if (!session || !session.id || !session.harness) {
    return {
      harness: "",
      sessionId: "",
      sessionTitle: "",
      projectPath: "",
      totalTurns: 0,
      turns: [],
    };
  }

  let turns = [];
  if (session.harness === "antigravity") {
    turns = parseAntigravityTurns(session, baseHome);
  } else if (session.harness === "codex") {
    turns = parseCodexTurns(session, baseHome);
  } else if (session.harness === "claude") {
    turns = parseClaudeTurns(session);
  }

  // 若会话已真实发起提问但本地完整 transcript 尚未落盘，用非默认占位标题兜底生成第 1 轮节点（新建未发言的空白会话保持 0 轮不显示圆点）
  const rawTitle = String(session.title || "").trim();
  const isPlaceholderTitle =
    !rawTitle ||
    /^(?:new (?:conversation|chat|session)|untitled|(?:antigravity|codex|claude(?: code)?|conversation)\s*\([0-9a-f_-]+\))$/i.test(
      rawTitle
    );
  if (turns.length === 0 && !isPlaceholderTitle) {
    turns = [
      {
        index: 0,
        turnNumber: 1,
        turnId: "turn-0",
        timestamp: Number(session.updatedAt) || 0,
        prompt: cleanPromptText(rawTitle),
        response: "",
        files: (session.files || []).slice(0, 3).map((f) => f.path).filter(Boolean),
      },
    ];
  }

  const totalTurns = turns.length;
  const sliced = totalTurns > maxTurns ? turns.slice(totalTurns - maxTurns) : turns;

  return {
    harness: session.harness,
    sessionId: session.id,
    sessionTitle: session.title || "",
    projectPath: session.projectPath || "",
    totalTurns,
    turns: sliced,
  };
}

// 根据轮次数量与当前交互态返回悬浮视图标题，用于驱动 `glass.css` 无感切换悬浮层宽度档位（含跨面板拖拽附件全屏接力态）
function resolveTurnRailTitle(turnCount, uiMode = "sensor") {
  if (uiMode === "dropzone") return "Side Turn Rail Preview Dropzone";
  if (turnCount <= 0) return "Side Turn Rail Empty";
  if (uiMode === "preview") return "Side Turn Rail Preview";
  if (uiMode === "rail") return "Side Turn Rail Active";
  return "Side Turn Rail Sensor";
}

module.exports = {
  codexSessionEvidence,
  codexNavigationContext,
  extractSessionTurnOutline,
  resolveTurnRailTitle,
};
