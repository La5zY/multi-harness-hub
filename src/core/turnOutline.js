/**
 * 三大模型（Antigravity · Codex · Claude Code）统一对话轮次目录解析器（Turn Outline Engine）：
 * - 基于 `StatCache` 指纹增量缓存（未发生文件变更时 0 I/O 开销）
 * - 自动将当前活跃 Side Chat 会话拆解为有序轮次（Turn #1 .. #N：用户提问摘要、AI 回复摘要、涉及文件与时间戳）
 * - 供右侧目录辅助条（`• | • | ... ⦿`）与 `⌥⌘T` 轮次速跳面板实时驱动三端对话定位。
 */
"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const {
  antigravityReplyText, normalizeAntigravityPublicRecord, belongsToHistory,
  claudePromptText, isClaudeHelperPrompt, isClaudeServiceRecord,
  isPublicHistoryPart, extractTextFromContentBlocks, publicPromptText, resolvePublicHistoryPath, redactHistoryText,
} = require("./nativePublicHistory");
const path = require("node:path");
const { HOME, normalizePath } = require("./workspacePaths");
const { parseTimestampMs } = require("./sessionRecords");
const { StatCache, IncrementalJsonlIndex, statToken, withRegularFile, readUtf8Range } = require("./fileChangeCache");
const { querySqliteRows } = require("./sqlite");

const turnCache = new StatCache(160);
const codexLogs = new IncrementalJsonlIndex(32);
const antigravityLogs = new IncrementalJsonlIndex(16);
const claudeLogs = new IncrementalJsonlIndex(16);

// 原文定位信息仅由宿主持有。跨进程传输摘要时不会泄漏文件路径、SQLite 键或未选中的全文。
const sources = new WeakMap();
const digest = text => createHash("sha256").update(text).digest("hex");
function turnView(turn, index, source, extra) {
  const view = {
    index, turnNumber: index + 1, turnId: turn.turnId, timestamp: turn.timestamp,
    prompt: turn.prompt, response: turn.response, files: turn.filesSet ? [...turn.filesSet] : [], ...extra,
  };
  // 相同前缀的长问题，即使原生日志没有时间戳和消息 ID，也要识别重写。
  if (turn.prompt.endsWith("…")) view.promptKey = turn.question[0].hash;
  if (turn.answer) view.answerKey = turn.answer.hash;
  sources.set(view, { ...source, question: turn.question, answer: turn.answer });
  return view;
}

// 只取被点击的提问和与它关联的公开答复。文件轮换或 WAL 行变更后，旧偏移不能指向另一条消息。
function readTurnContent(turn) {
  const source = sources.get(turn);
  if (!source) return null;
  const { file, db, sid, harness } = source;
  const load = (ref, isQuestion) => {
    let line;
    if (ref.ordinal != null) {
      const rows = querySqliteRows(db, "SELECT item_json FROM thread_items WHERE thread_id = ? AND rollout_ordinal = CAST(? AS INTEGER) LIMIT 2", [sid, String(ref.ordinal)]);
      if (rows.length === 1) line = rows[0].item_json;
    } else {
      line = withRegularFile(file, (fd, st) => ref.offset + ref.length <= st.size &&
        readUtf8Range(fd, ref.offset, ref.length).trim(), fs.constants.O_NOFOLLOW);
    }
    if (!line || digest(line) !== ref.hash) throw new Error("History changed");
    const record = JSON.parse(line);
    if (harness === "claude") return isQuestion ? claudePromptText(record.message.content) : extractTextFromContentBlocks(record.message.content);
    if (harness === "antigravity") {
      if (isQuestion) return normalizeAntigravityPublicRecord(record)?.body;
      const truncated = Array.isArray(record.truncated_fields) && record.truncated_fields.some(k => ["response", "content", "text"].includes(k));
      return antigravityReplyText(record) + (truncated ? "\n[Truncated in native transcript]" : "");
    }
    if (ref.ordinal != null) return isQuestion ? publicPromptText(record.content || record.input || record.text, record)
      : record.text || extractTextFromContentBlocks(record.content);
    const p = record.payload;
    const event = record.type === "event_msg";
    if (isQuestion) return publicPromptText(event ? p.message : p.content, p);
    return event ? p.message : extractTextFromContentBlocks(p.content);
  };
  try {
    const question = source.question.map(ref => load(ref, true)).join("\n")
      .replace(/<(system-reminder|environment_context|ADDITIONAL_METADATA|CONTEXT_SUMMARY)>[\s\S]*?<\/\1>/gi, "")
      .trim();
    const answer = source.answer ? load(source.answer, false) : "";
    return { question: redactHistoryText(question), answer: redactHistoryText(answer) };
  } catch { return null; }
}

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

// Claude 和 Antigravity 共用按行增量读取，按各自原生格式识别用户轮次和关联文件。
function readTranscriptTurns(file, harness, sessionId, index, accept) {
  const key = harness + ":" + sessionId + ":" + file;
  const sig = statToken(file, true);
  const hit = turnCache.get(key, sig);
  if (hit) return hit;
  const state = index.scan(file, () => ({ turns: [], lastPromptId: "" }), (line, state, offset, length) => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record && belongsToHistory(record, sessionId)) accept(record, state, () => ({ offset, length, hash: digest(line.trim()) }));
  }, sessionId);
  return turnCache.set(key, sig, state.turns.map((t, i) => turnView(t, i, { file, harness, sid: sessionId })));
}

/* ---- 1. Antigravity 对话轮次提取 (`transcript.jsonl`) ---- */

// 从 Antigravity 本地的 `transcript.jsonl` 解析每一轮真实用户提问、AI 回复摘要与写入文件
function parseAntigravityTurns(session, baseHome) {
  const sid = String(session?.id || "").trim();
  if (!sid) return [];
  const hint = session.filePath;
  const transcriptPath = typeof hint === "string" && hint.endsWith(".jsonl") && fs.existsSync(hint)
    ? hint : resolvePublicHistoryPath(session, baseHome);
  if (!transcriptPath) return [];

  return readTranscriptTurns(transcriptPath, "antigravity", sid, antigravityLogs, (obj, state, locate) => {
    if (!isPublicHistoryPart(obj)) return;
    const current = state.turns.at(-1);
    if (obj.type === "USER_INPUT") {
      const input = normalizeAntigravityPublicRecord(obj);
      const prompt = cleanPromptText(input?.body);
      if (!prompt) return;
      state.turns.push({
        turnId: `step-${obj.step_index ?? state.turns.length}`,
        timestamp: parseTimestampMs(obj.created_at) || 0,
        question: [locate()],
        prompt,
        response: "",
        filesSet: new Set(),
      });
    } else if (current && obj.type === "PLANNER_RESPONSE") {
      const resp = cleanResponseText(antigravityReplyText(obj));
      if (resp) { current.response = resp; current.answer = locate(); }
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
  });
}

/* ---- 2. Codex 结构化历史与正在追加的 rollout ---- */

// 识别并过滤掉 Codex 会话开头的环境上下文、AGENTS.md 注入与权限指令等系统预置块
function isCodexSystemPreamble(text) {
  const t = String(text || "").trim();
  return (
    !t ||
    t.startsWith("<environment_context>") ||
    t.startsWith("# AGENTS.md instructions") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<subagent_notification>") ||
    t.startsWith("<collaboration_mode>")
  );
}

// 每行只解析一次。原生事件和响应记录可镜像同一输入；两个真实输入即使文字相同也分别计数。
function parseRolloutTurn(line, state, offset, length) {
  let record;
  try { record = JSON.parse(line); } catch { return; }
  const payload = record?.payload;
  if (!payload || !isPublicHistoryPart(record) || !isPublicHistoryPart(payload) ||
      !belongsToHistory(record, state.expectedId) || !belongsToHistory(payload, state.expectedId)) return;
  if (record.type === "session_meta") {
    state.sessionId = payload.id || "";
    return;
  }
  if (record.type === "turn_context") {
    if (payload.turn_id && payload.turn_id !== state.turnId) state.mirror = null;
    state.turnId = payload.turn_id || state.turnId;
    return;
  }
  const event = record.type === "event_msg";
  if (event && payload.type === "thread_rolled_back" && Number.isSafeInteger(payload.num_turns) && payload.num_turns > 0) {
    // 原生撤回按模型轮次计数；引导输入可以与同轮的首条问题共用 turn_id。
    const withdrawn = state.withdrawn ??= { turns: new Set(), messages: new Set(), unmatched: [] };
    const rollbackAt = parseTimestampMs(record.timestamp);
    let count = payload.num_turns;
    while (count-- > 0 && state.turns.length) {
      const id = state.turns.at(-1).nativeTurnId;
      if (id) {
        withdrawn.turns.add(id);
        state.byTurnId.delete(id);
      }
      do {
        const removed = state.turns.pop();
        if (removed.messageId) withdrawn.messages.add(removed.messageId);
        // 旧日志可能只给轮次 ID，而 WAL 只给消息 ID，或反之。优先使用撤回前已核对过的身份。
        if (removed.walIdentity) {
          rememberWithdrawnRow(withdrawn, removed.walIdentity);
        } else if (!id || !removed.messageId) {
          withdrawn.unmatched.push({ index: state.turns.length, key: removed.key, nativeTurnId: id,
            messageId: removed.messageId, timestamp: removed.timestamp, rollbackAt });
        }
      } while (id && state.turns.at(-1)?.nativeTurnId === id);
    }
    state.mirror = null;
    state.turnId = "";
    return;
  }
  const item = record.type === "response_item" && payload.type === "message";
  const isUser = (event && payload.type === "user_message") || (item && payload.role === "user");
  const timestamp = parseTimestampMs(record.timestamp) || 0;
  if (isUser) {
    const text = publicPromptText(event ? payload.message : payload.content, payload);
    if (isCodexSystemPreamble(text)) return;
    const prompt = cleanPromptText(text);
    if (!prompt) return;
    const key = createHash("sha256").update(text.trim()).digest("hex");
    const id = payload.turn_id || state.turnId;
    if (state.mirror && state.mirror.key === key && state.mirror.id === id && state.mirror.event !== event &&
        (!timestamp || !state.mirror.timestamp || Math.abs(timestamp - state.mirror.timestamp) <= 2000)) {
      if (item && payload.id) state.turns.at(-1).messageId = payload.id;
      state.mirror = null;
      return;
    }
    state.mirror = { key, id, event, timestamp };
    const turn = { turnId: id || payload.id || `turn-${state.turns.length}`,
      nativeTurnId: id, messageId: payload.id || "", key, timestamp, prompt, response: "", responseAt: 0,
      question: [{ offset, length, hash: digest(line.trim()) }] };
    state.turns.push(turn);
    if (id) state.byTurnId.set(id, turn);
    return;
  }
  const current = payload.turn_id ? state.byTurnId.get(payload.turn_id) : state.turns.at(-1);
  if (current && ((event && payload.type === "agent_message") || (item && payload.role === "assistant"))) {
    state.mirror = null;
    const response = cleanResponseText(event ? payload.message : extractTextFromContentBlocks(payload.content));
    if (response) {
      current.response = response;
      current.responseAt = timestamp;
      current.answer = { offset, length, hash: digest(line.trim()) };
    }
  }
}

// 仅在识别旧数据时借助顺序与原文。不能把索引下标或相同提示词永久视作撤回凭证。
function matchesWalRow(local, row) {
  if (!local || !row || local.key !== row.key) return false;
  if (local.nativeTurnId && row.nativeTurnId && local.nativeTurnId !== row.nativeTurnId) return false;
  if (local.messageId && row.messageId && local.messageId !== row.messageId) return false;
  if (local.rollbackAt && row.timestamp > local.rollbackAt) return false;
  return !local.timestamp || !row.timestamp || row.timestamp <= local.timestamp + 2000;
}

// 同轮引导消息可能共享 turn_id，能定位到单条消息时优先使用 item_id。
function rememberWithdrawnRow(withdrawn, row) {
  if (row.messageId) withdrawn.messages.add(row.messageId);
  else if (row.nativeTurnId) withdrawn.turns.add(row.nativeTurnId);
}

// 结构化历史和原生追加日志可能暂时相差数轮。只在同一轮次的原文匹配后接续日志。
function reconcileCodexTurns(indexed, recorded) {
  if (!indexed.length) return recorded;
  if (!recorded.length) return indexed;
  const last = indexed.at(-1);
  let anchor = last.messageId ? recorded.findIndex(t => t.messageId === last.messageId && t.key === last.key) : -1;
  if (anchor < 0) {
    for (let i = 0; i < recorded.length; i++) {
      const t = recorded[i];
      if (t.nativeTurnId && t.nativeTurnId === last.nativeTurnId && t.key === last.key) {
        if (anchor !== -1) { anchor = -1; break; }
        anchor = i;
      }
    }
  }
  // 旧版导出没有原生轮次 ID，只接纳与数据库完整前缀一致的追加记录。
  if (anchor < 0 && indexed.length <= recorded.length && indexed.every((t, i) =>
    t.key === recorded[i].key && (!t.nativeTurnId || !recorded[i].nativeTurnId || t.nativeTurnId === recorded[i].nativeTurnId))) {
    anchor = indexed.length - 1;
  }
  if (anchor < 0) return indexed;
  const first = anchor + 1 - indexed.length;
  const synced = indexed.map((turn, i) => {
    const local = recorded[first + i];
    if (local && !local.walIdentity && (!local.nativeTurnId || !local.messageId) &&
        (turn.nativeTurnId || turn.messageId) && matchesWalRow(local, turn)) {
      local.walIdentity = { nativeTurnId: turn.nativeTurnId, messageId: turn.messageId };
    }
    if (!local?.response || local.key !== turn.key ||
        (local.nativeTurnId && turn.nativeTurnId && local.nativeTurnId !== turn.nativeTurnId) ||
        (local.messageId && turn.messageId && local.messageId !== turn.messageId) ||
        (turn.response && local.responseAt <= turn.responseAt)) return turn;
    return { ...turn, response: local.response, responseAt: local.responseAt, answer: local.answer };
  });
  return synced.concat(recorded.slice(anchor + 1));
}

// SQLite/WAL 和 JSONL 各自缓存：追加一次日志不会触发整库重读，其他线程写 WAL 也不会重新解析原始日志。
function parseCodexTurns(session, baseHome) {
  const sid = String(session?.id || "").trim();
  if (!sid) return [];
  const histDb = path.join(baseHome, ".codex", "thread_history_1.sqlite");
  const rolloutPath = session.filePath || "";
  const dbSig = statToken(histDb, true) + ":" + statToken(histDb + "-wal", true);
  const sig = dbSig + ":" + statToken(rolloutPath, true);
  const cacheKey = "codex:" + histDb + ":" + sid + ":" + rolloutPath;
  const hit = turnCache.get(cacheKey, sig);
  if (hit !== undefined) return hit;
  const dbKey = "codex-index:" + histDb + ":" + sid;
  let indexed = turnCache.get(dbKey, dbSig);
  let transient = false;
  if (!indexed) {
    indexed = [];
    if (dbSig !== "0:0") {
      const rows = querySqliteRows(histDb,
        "SELECT turn_id, item_id, item_type, item_json, created_at_ms, rollout_ordinal FROM thread_items WHERE thread_id = ? AND item_type IN ('userMessage','steeringUserMessage','agentMessage') ORDER BY rollout_ordinal",
        [sid]);
      transient = Boolean(rows._hadTransientError);
      const byId = new Map();
      for (const r of rows) {
        let item;
        try { item = JSON.parse(r.item_json); } catch { continue; }
        if (!item || !isPublicHistoryPart(item)) continue;
        if (r.item_type === "agentMessage") {
          const turn = r.turn_id ? byId.get(r.turn_id) : indexed.at(-1);
          const response = cleanResponseText(item.text || extractTextFromContentBlocks(item.content));
          if (turn && response) {
            turn.response = response;
            turn.responseAt = Number(r.created_at_ms) || 0;
            turn.answer = { ordinal: r.rollout_ordinal, hash: digest(r.item_json) };
          }
          continue;
        }
        const text = publicPromptText(item.content || item.input || item.text, item);
        if (isCodexSystemPreamble(text)) continue;
        const prompt = cleanPromptText(text);
        if (!prompt) continue;
        const turn = { turnId: String(r.turn_id || r.item_id || `turn-${indexed.length}`),
          nativeTurnId: r.turn_id, messageId: r.item_id || "", key: createHash("sha256").update(text.trim()).digest("hex"),
          timestamp: Number(r.created_at_ms) || 0, prompt, response: "", responseAt: 0,
          question: [{ ordinal: r.rollout_ordinal, hash: digest(r.item_json) }] };
        indexed.push(turn);
        if (r.turn_id) byId.set(r.turn_id, turn);
      }
    }
    if (!transient) turnCache.set(dbKey, dbSig, indexed);
  }
  const log = rolloutPath ? codexLogs.scan(rolloutPath,
    () => ({ expectedId: sid, sessionId: "", turnId: "", turns: [], byTurnId: new Map(), mirror: null }), parseRolloutTurn, sid) : null;
  const validLog = log && (!log.sessionId || log.sessionId === sid);
  // WAL 与日志先后落盘。只屏蔽已撤回的旧记录，让新的数据库轮次和回复继续即时进入目录。
  const withdrawn = validLog ? log.withdrawn : null;
  // 首次打开时日志中可能已有撤回。只在首次成功的索引快照中认领候选，后续同位置的新输入不再参与匹配。
  if (withdrawn?.unmatched.length && !transient) {
    for (const removed of withdrawn.unmatched) {
      const row = indexed[removed.index];
      if (matchesWalRow(removed, row)) rememberWithdrawnRow(withdrawn, row);
    }
    withdrawn.unmatched.length = 0;
  }
  const current = withdrawn ? indexed.filter(turn =>
    !withdrawn.turns.has(turn.nativeTurnId) && !withdrawn.messages.has(turn.messageId)) : indexed;
  const turns = reconcileCodexTurns(current, validLog ? log.turns : []);
  const counts = new Map();
  const promptKey = prompt => prompt.replace(/…$/, "").trimEnd();
  for (const t of turns) {
    const key = promptKey(t.prompt);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const finalized = turns.map((t, index) => turnView(t, index, { harness: "codex", sid, file: rolloutPath, db: histDb }, {
    messageId: t.messageId, uniquePrompt: counts.get(promptKey(t.prompt)) === 1,
  }));
  return transient ? finalized : turnCache.set(cacheKey, sig, finalized);
}

/* ---- 3. Claude Code 对话轮次提取 (`~/.claude/projects/<slug>/<id>.jsonl`) ---- */

// 从 Claude Code 的会话 JSONL 文件中提取真实人类提问轮次（合并同一 promptId、跳过纯工具回传块）
function parseClaudeTurns(session) {
  const sid = String(session?.id || "").trim();
  const fp = session?.filePath && fs.existsSync(session.filePath) ? session.filePath : "";
  if (!sid || !fp) return [];

  return readTranscriptTurns(fp, "claude", sid, claudeLogs, (obj, state, locate) => {
    const current = state.turns.at(-1);
    if (isClaudeServiceRecord(obj)) return;

    if (obj.type === "user") {
      const rawTxt = claudePromptText(obj.message?.content).trim();
      if (!rawTxt || isClaudeHelperPrompt(rawTxt)) return;
      const prompt = cleanPromptText(rawTxt);
      if (!prompt) return;

      const pid = typeof obj.promptId === "string" ? obj.promptId : "";
      if (pid && pid === state.lastPromptId && current) {
        current.question = [...current.question, locate()];
        // 同一 promptId 下的补充命令块合并到当前轮次，保证轮次序号与 Claude `previousPrompt` 1:1 严格对齐
        if (!current.prompt.includes(prompt) && current.prompt.length < 140) {
          current.prompt = cleanPromptText(`${current.prompt} · ${prompt}`);
        }
        return;
      }
      state.lastPromptId = pid;

      state.turns.push({
        turnId: String(obj.uuid || pid || `turn-${state.turns.length}`),
        question: [locate()],
        timestamp: parseTimestampMs(obj.timestamp) || 0,
        prompt,
        response: "",
        filesSet: new Set(),
      });
    } else if (obj.type === "assistant" && current) {
      const content = obj.message?.content;
      const blocks = typeof content === "string" ? [{ type:"text", text:content }] : Array.isArray(content) ? content : [];
      for (const b of blocks) {
        if (!b || !isPublicHistoryPart(b)) continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          const resp = cleanResponseText(b.text);
          if (resp) { current.response = resp; current.answer = locate(); }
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
  });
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
    const rows = querySqliteRows(path.join(baseHome, ".codex", "state_5.sqlite"),
      "SELECT rollout_path FROM threads WHERE id = ?", [id]);
    if (rows._hadTransientError) return [];
    const turns = parseCodexTurns({ id, filePath: rows[0]?.rollout_path }, baseHome);
    if (!turns.length) return [];
    for (const t of turns) otherKeys.add(keyOf(t.prompt));
  }
  return outline.turns.filter(t => t.uniquePrompt && t.prompt.length >= 12 &&
    !otherKeys.has(keyOf(t.prompt))).map(t => t.prompt);
}

// 等待焦点切换或目录重绘后，仅相同位置的同一条原生用户记录可继续导航。
function matchOutlineTurn(outline, wanted) {
  const rows = outline?.turns;
  const current = rows?.[wanted.index]?.index === wanted.index ? rows[wanted.index] : rows?.find(t => t.index === wanted.index);
  return current && current.turnId === wanted.turnId && current.messageId === wanted.messageId &&
    current.promptKey === wanted.promptKey && current.prompt === wanted.prompt && current.timestamp === wanted.timestamp ? current : null;
}

// 圆点和快捷面板共用同一批会话证据。候选集合发生变化时，正在进行的查找须重新验证。
function turnNavigationContext(outline, native, readFocus, storageDbPath = "", instant = false) {
  if (outline.harness !== "codex") {
    // 两家原生侧聊把焦点写入本窗口的 SQLite。步进间检查库及 WAL 是否改变，避免每步重开库或派生 CLI。
    let previousStamp = "";
    let observed;
    return { readNativeSessionId() {
      if (!storageDbPath) return readFocus();
      const stamp = statToken(storageDbPath, true) + "|" + statToken(storageDbPath + "-wal", true);
      if (stamp !== previousStamp || !observed?.sessionId) {
        observed = readFocus();
        previousStamp = stamp;
      }
      return observed;
    } };
  }
  const candidates = native?.mountedSessionIds?.join("|");
  return {
    referenceTurns: instant ? [] : outline.turns.filter(t => t.uniquePrompt).map(({ index, prompt }) => ({ index, prompt })),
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
function extractSessionTurnOutline(session, { baseHome = HOME, maxTurns = 240, spreadHistory = false, preserveTurn = null } = {}) {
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

  return projectTurnOutline({
    harness: session.harness,
    sessionId: session.id,
    sessionTitle: session.title || "",
    projectPath: session.projectPath || "",
    totalTurns: turns.length, turns,
  }, { maxTurns, spreadHistory, preserveTurn });
}

// 宿主保留完整的可随机访问索引，界面只接收当前一屏。滚动或按编号选中时发送连续区间。
function projectTurnOutline(outline, { maxTurns = 22, spreadHistory = true, preserveTurn, center } = {}) {
  const { turns, totalTurns } = outline;
  if (Number.isSafeInteger(center) && center >= 0 && center < totalTurns && totalTurns > 22) {
    const start = Math.max(0, Math.min(totalTurns - 22, center - 11));
    return { ...outline, start, turns: turns.slice(start, start + 22) };
  }
  let sliced = turns;
  if (totalTurns > maxTurns) {
    if (spreadHistory && maxTurns >= 4) {
      // 默认轨道只做一次采样。早期均匀选七个节点，最近十五轮连续保留。
      const recent = maxTurns === 22 ? 15 : Math.floor(maxTurns / 2);
      const markers = maxTurns - recent;
      const lastEarly = totalTurns - recent - 1;
      sliced = Array.from({ length: markers }, (_, i) => turns[Math.round(i * lastEarly / (markers - 1))]);
      sliced.push(...turns.slice(-recent));
      const selected = preserveTurn && matchOutlineTurn(outline, preserveTurn);
      if (selected && !sliced.includes(selected)) {
        sliced.push(selected);
        sliced.sort((a, b) => a.index - b.index);
      }
    } else {
      sliced = maxTurns > 0 ? turns.slice(-maxTurns) : [];
    }
  }

  return sliced === turns ? outline : { ...outline, turns: sliced };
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
  projectTurnOutline,
  readTurnContent,
  codexSessionEvidence,
  turnNavigationContext,
  matchOutlineTurn,
  extractSessionTurnOutline,
  resolveTurnRailTitle,
};
