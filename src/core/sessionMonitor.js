/**
 * 实时会话智能体协同监听器（零配置 · 只读观测 · 与左侧 Workspace 及右侧 Side Chat 实时联动）
 * Real-time Live Session Agent Orchestration Monitor:
 * Automatically locks onto the actively working (or Left-Sidebar-selected) session and parses its
 * authentic internal execution stream, spawned subagents (Antigravity / Codex / Claude), live task
 * checklist phases, touched files, and same-workspace peer sessions — with zero extra chat boxes.
 */
"use strict";

const { withoutMarkupComments, stripVendorInternalMarkup } = require("./markupText");
const fs = require("node:fs");
const {
  antigravityReplyText, normalizeAntigravityPublicRecord, isClaudeServiceRecord, belongsToHistory,
  isPublicHistoryPart, extractTextFromContentBlocks, publicPromptText, claudePromptText, resolvePublicHistoryPath,
} = require("./nativePublicHistory");
const {
  resolveInspectorCompanionTurnsPath,
  readInspectorCompanionTurns,
  readInspectorLiveRuns,
} = require("./companionTurnsStore");
const path = require("node:path");
const { HOME, normalizePath, unwrapQuotedPath, projectNameFromPath } = require("./workspacePaths");
const { isNoiseFilePath } = require("./sessionFiles");
const { parseTimestampMs, cleanTitle } = require("./sessionRecords");
const { summarizeTokenTelemetry } = require("./tokenTelemetry");
const { StatCache, statToken, readFileTailUtf8, readFileHeadTailUtf8 } = require("./fileChangeCache");
const { querySqliteRows } = require("./sqlite");
const { getProjectGitRadar, resolveProjectBucketDir } = require("./gitWorkspace");
const { extractEntrySummary, isBroadUserDirectory } = require("./fileTreeSync");
const { classifyFileOpenMode } = require("./htmlPreviewServer");
const { classifyChangeFile } = require("./universalDocumentDiff");

const monitorCache = new StatCache(96);

const HARNESS_META = {
  antigravity: { name: "Antigravity", short: "AGY", defaultModel: "Gemini 4" },
  codex: { name: "Codex", short: "Codex", defaultModel: "Codex" },
  claude: { name: "Claude Code", short: "Claude", defaultModel: "Claude Fable 5.2" },
};

// 只读取 Markdown 头部前 4KB 提取记忆摘要，避免大文件阻塞扩展主线程
// Read only the first 4KB of a Markdown rule/memory file so large specs never stall the host
function _readSnippetUtf8(filePath, maxChars = 260) {
  const slice = readFileHeadTailUtf8(filePath, 4096, 0);
  if (!slice?.head) return "";
  const compact = withoutMarkupComments(slice.head)
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

// 跨平台安全判断两路径是否相同或互为父子目录（兼容 macOS/Windows 默认大小写不敏感与反斜杠）
// Cross-platform path containment check supporting macOS/Windows case-insensitivity and separators
function _isSameOrSubpath(targetPath, basePath) {
  if (!targetPath || !basePath) return false;
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const a = normalizePath(targetPath).replace(/\\/g, "/");
  const b = normalizePath(basePath).replace(/\\/g, "/");
  if (!a || !b) return false;
  const lhs = isCI ? a.toLowerCase() : a;
  const rhs = isCI ? b.toLowerCase() : b;
  return lhs === rhs || lhs.startsWith(`${rhs}/`);
}

// 剥离各家底层日志注入的系统 XML 标签（如 <USER_REQUEST>、<environment_context>），只保留用户真实输入
// Strip system/harness XML wrappers so only the human's actual Side Chat message is displayed
function cleanUserPrompt(raw) {
  let text = String(raw || "");
  if (!text.trim()) return "";

  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    text = stripVendorInternalMarkup(reqMatch[1]);
  } else {
    text = stripVendorInternalMarkup(
      text
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
        .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
        .replace(/<permissions[\s\S]*?<\/permissions[^>]*>/gi, "")
        .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, "")
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
        .replace(/<command-message>[\s\S]*?<\/command-message>/gi, "")
    );
  }

  if (text.includes("# Files mentioned by the user:")) {
    const myReqMatch = text.match(/##\s*My request(?:\s+for\s+Codex)?\s*:\s*([\s\S]*)$/i);
    if (myReqMatch && myReqMatch[1] && myReqMatch[1].trim()) {
      text = myReqMatch[1];
    }
  }

  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (/^You are Codex,/i.test(cleaned) || /^## Memory\b/i.test(cleaned)) return "";
  if (/^Name this chat from the user's first request/i.test(cleaned)) return "";
  return cleaned.length > 360 ? `${cleaned.slice(0, 359)}…` : cleaned;
}

// 清洗模型回复文本中的内部引用标签、代码块与 HTML 标签，提取可读的一句话结论摘要
function cleanAssistantSummary(raw, maxLen = 360) {
  const cleaned = stripVendorInternalMarkup(String(raw || ""))
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

// 解包并清洗工具调用中的终端命令行字符串，截断为适合时间轴展示的短标签
function cleanCommandLabel(raw) {
  const unwrapped = unwrapJsonArg(raw);
  const cleaned = String(unwrapped || "")
    .replace(/^['"`\s]+|['"`\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned === '""' || cleaned === "''" || cleaned === "{}") return "";
  return cleaned.length > 76 ? `${cleaned.slice(0, 75)}…` : cleaned;
}

// Antigravity compact transcript.jsonl 会把各工具参数值再做一层 JSON.stringify，此处统一无损解包
// Unwrap JSON-stringified tool argument values stored in Antigravity's compact `transcript.jsonl`
function unwrapJsonArg(val) {
  if (typeof val !== "string") return val;
  const t = val.trim();
  if (
    (t.startsWith("[") && t.endsWith("]")) ||
    (t.startsWith("{") && t.endsWith("}")) ||
    (t.startsWith('"') && t.endsWith('"'))
  ) {
    try {
      return JSON.parse(t);
    } catch {}
  }
  return val;
}

// 规范化并校验会话触碰的文件路径，过滤隐藏数据库、日志与系统临时噪音文件
function cleanTrackedFilePath(rawPath, projectPath = "", isWrite = false) {
  const unq = unwrapQuotedPath(rawPath).replace(/^['"`]+|['"`]+$/g, "").trim();
  if (!unq) return "";
  let candidate = unq;
  if (!path.isAbsolute(candidate) && projectPath) {
    candidate = path.join(projectPath, candidate);
  }
  const norm = normalizePath(candidate);
  if (!norm) return "";
  if (projectPath && _isSameOrSubpath(norm, projectPath)) {
    const base = path.basename(norm);
    if (!base || base.startsWith(".") || /\.(?:sqlite|db|log|lock|vsix)$/i.test(base)) return "";
    return norm;
  }
  if (isNoiseFilePath(norm, isWrite)) return "";
  return norm;
}

// 判断会话是否真正归属于某个文件夹项目（过滤仅携带启动目录 cwd 的独立散装对话，避免误套项目）
function _isRealProjectSession(session) {
  if (!session) return false;
  if (session.belongsToRealProject !== undefined) {
    return Boolean(session.belongsToRealProject);
  }
  return Boolean(
    session.projectPath &&
      !/^(?:Global|Codex|Claude)\s+Sessions$/i.test(String(session.projectName || ""))
  );
}

// 判断某条真实项目会话是否归属于当前打开的 VS Code 工作区目录（含父子目录关系）
function matchesWorkspacePath(session, workspacePath) {
  const normWs = normalizePath(workspacePath);
  if (!normWs || !session || !_isRealProjectSession(session)) return false;
  const pPath = normalizePath(session.projectPath || "");
  if (pPath) {
    return _isSameOrSubpath(pPath, normWs) || _isSameOrSubpath(normWs, pPath);
  }
  const gPath = normalizePath(session.gitRepoRoot || "");
  return Boolean(gPath && (_isSameOrSubpath(gPath, normWs) || _isSameOrSubpath(normWs, gPath)));
}

// 核心联动决策：把「左侧 Workspace 点击选中」「右侧正在运行的 Side Chat」与「当前打开的代码仓库」合成为唯一焦点会话
// Resolve which session Center Nexus Command should display so Left Workspace, Center, and Right Side Chat stay in sync
function resolveFocusedSession({
  sessions = [],
  activeHarness = "antigravity",
  openSessionKey = "",
  allowFocusFallback = true,
  manualSessionKey = "",
  workspacePath = "",
} = {}) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;

  // 按 `harness:sessionId` 复合键在当前加载的会话列表中查找对应会话
  const findByKey = (key) => {
    if (!key || !key.includes(":")) return null;
    const idx = key.indexOf(":");
    const h = key.slice(0, idx);
    const id = key.slice(idx + 1);
    return sessions.find((s) => s.harness === h && s.id === id) || null;
  };

  // 1. 用户在中央顶栏下拉菜单里显式点选的会话（若存在）
  // 1. Explicit session chosen in the center topbar picker
  const manual = findByKey(manualSessionKey);
  if (manual) return manual;

  const selected = findByKey(openSessionKey);
  if (selected || !allowFocusFallback || openSessionKey) return selected;

  const runningSessions = sessions
    .filter((s) => s.activityState === "running" || s.activityState === "needs_you")
    .sort((a, b) => {
      const aWs = matchesWorkspacePath(a, workspacePath) ? 1 : 0;
      const bWs = matchesWorkspacePath(b, workspacePath) ? 1 : 0;
      if (aWs !== bWs) return bWs - aWs;
      const aMatch = a.harness === activeHarness ? 1 : 0;
      const bMatch = b.harness === activeHarness ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

  if (runningSessions.length > 0) return runningSessions[0];

  // 3. 当前 VS Code 打开的本地工作区（如 02_AI_Decade_Mastery_Lab）里最新的对话
  // 3. Latest session belonging to the current VS Code workspace folder
  const wsSessions = sessions
    .filter((s) => matchesWorkspacePath(s, workspacePath))
    .sort((a, b) => {
      // 若两个会话更新时间相近（5 分钟内），优先展示右侧当前激活的 AI 工具对应的会话
      const timeDiff = Math.abs((a.updatedAt || 0) - (b.updatedAt || 0));
      if (timeDiff < 5 * 60 * 1000 && (a.harness === activeHarness) !== (b.harness === activeHarness)) {
        return a.harness === activeHarness ? -1 : 1;
      }
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  if (wsSessions.length > 0) return wsSessions[0];

  // 4. 回退到右侧 Side Chat 当前工具的最新对话，或全局最新对话
  // 4. Fallback to latest session of active Side Chat harness, then global latest
  const harnessLatest = sessions
    .filter((s) => s.harness === activeHarness)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  return harnessLatest || sessions[0];
}

// 统一解析三家（Antigravity / Codex / Claude Code）JSONL 日志行，供主会话与子代理共用，消除双份重复解析逻辑
// Unified 3-harness JSONL event scanner shared by both parent session timeline and subagent trace parsers
function _scanSessionJsonlLines(harness, lines, projectPath, cb, nativeId = "") {
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }

    if (!isPublicHistoryPart(obj) || (nativeId && !belongsToHistory(obj, nativeId))) continue;
    if (harness === "antigravity") {
      const ts = parseTimestampMs(obj.created_at);
      if (ts) cb.onTime?.(ts);
      if (obj.model) cb.onModel?.(String(obj.model));
      if (obj.type === "USER_INPUT") {
        const prompt = cleanUserPrompt(normalizeAntigravityPublicRecord(obj)?.body);
        if (prompt) cb.onUser?.(prompt, ts);
      } else if (obj.type === "PLANNER_RESPONSE") {
        for (const tc of Array.isArray(obj.tool_calls) ? obj.tool_calls : []) {
          if (!isPublicHistoryPart(tc)) continue;
          const nm = tc?.name || "";
          const args = tc?.args || {};
          if (nm === "update_focus") {
            const fv = unwrapJsonArg(args.focus);
            if (fv) cb.onFocus?.(String(fv).trim(), ts);
          } else if (nm === "update_steps") {
            const sv = unwrapJsonArg(args.steps);
            if (Array.isArray(sv)) {
              cb.onChecklist?.(
                sv
                  .map((s) => ({ title: String(s?.title || "").trim(), status: String(s?.status || "pending") }))
                  .filter((s) => s.title)
              );
            }
          } else if (nm === "read_file" || nm === "view_file") {
            const fp = cleanTrackedFilePath(unwrapJsonArg(args.Path || args.path || ""), projectPath, false);
            if (fp) cb.onStep?.("read", path.basename(fp), fp, ts, "");
          } else if (nm === "edit_file" || nm === "write_file" || nm === "replace_file_content") {
            const fp = cleanTrackedFilePath(
              unwrapJsonArg(args.Path || args.path || args.TargetFile || ""),
              projectPath,
              true
            );
            if (fp) cb.onStep?.("edit", path.basename(fp), fp, ts, "+modified");
          } else if (nm === "run_command") {
            const cmd = cleanCommandLabel(args.toolSummary || args.CommandLine);
            if (cmd) cb.onStep?.("cmd", cmd, "", ts, "");
          } else if (nm === "invoke_subagent") {
            const role = cleanTitle(unwrapJsonArg(args.Role || args.TypeName || "Subagent"), "Subagent", 42);
            cb.onSubagentCall?.(role, ts);
          }
        }
        const text = antigravityReplyText(obj);
        if (text) {
          const reply = cleanAssistantSummary(text, 380);
          if (reply) cb.onReply?.(reply, ts);
        }
      }
    } else if (harness === "codex") {
      const ts = parseTimestampMs(obj.timestamp);
      if (ts) cb.onTime?.(ts);
      const p = obj.payload || {};
      if (!isPublicHistoryPart(p)) continue;
      const evType = p.type || obj.type || "";
      if (evType === "thread_settings_applied" && p.thread_settings?.model) {
        cb.onModel?.(String(p.thread_settings.model));
      } else if (evType === "task_started" || evType === "item_started") {
        cb.onFinishState?.(false);
      } else if (evType === "task_complete" || evType === "turn_aborted") {
        cb.onFinishState?.(true);
        if (p.last_agent_message) {
          const cs = cleanAssistantSummary(p.last_agent_message, 360);
          if (cs) cb.onReply?.(cs, ts);
        }
      } else if (obj.type === "response_item" && p.type === "message" && p.role === "user") {
        const txt = publicPromptText(p.content, p);
        const prompt = cleanUserPrompt(txt);
        if (prompt) cb.onUser?.(prompt, ts);
      } else if (obj.type === "response_item" && p.type === "message" && p.role === "assistant") {
        const txt = extractTextFromContentBlocks(p.content);
        const sum = cleanAssistantSummary(txt, 380);
        if (sum) {
          if (p.phase === "commentary") cb.onFocus?.(sum, ts);
          else cb.onReply?.(sum, ts);
        }
      } else if (evType === "function_call" || evType === "custom_tool_call") {
        const fn = String(p.name || "");
        const argStr = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments || "");
        if (fn.includes("exec") || fn.includes("shell")) {
          try {
            const parsed = JSON.parse(argStr);
            const rawCmd = Array.isArray(parsed.cmd) ? parsed.cmd.slice(-1)[0] : parsed.command || "";
            const cmd = cleanCommandLabel(rawCmd);
            if (cmd) cb.onStep?.("cmd", cmd, "", ts, "");
          } catch {}
        } else if (fn.includes("patch") || argStr.includes("*** Update File:")) {
          for (const m of argStr.matchAll(/\*\*\*\s+(?:Update|Add)\s+File:\s+([^\n\\"]+)/g)) {
            const fp = cleanTrackedFilePath(m[1], projectPath, true);
            if (fp) cb.onStep?.("edit", path.basename(fp), fp, ts, "+modified");
          }
        }
      }
    } else if (harness === "claude") {
      if (isClaudeServiceRecord(obj)) continue;
      const ts = parseTimestampMs(obj.timestamp);
      if (ts) cb.onTime?.(ts);
      if (obj?.message?.model) cb.onModel?.(String(obj.message.model));
      if (obj.type === "user") {
        const txt = claudePromptText(obj.message?.content);
        const prompt = cleanUserPrompt(txt);
        if (prompt) cb.onUser?.(prompt, ts);
      } else if (obj.type === "assistant" && Array.isArray(obj?.message?.content)) {
        for (const b of obj.message.content) {
          if (!b || typeof b !== "object" || !isPublicHistoryPart(b)) continue;
          if (b.type === "tool_use") {
            const nm = String(b.name || "");
            const inp = b.input || {};
            if (nm === "TodoWrite" && Array.isArray(inp.todos)) {
              cb.onChecklist?.(
                inp.todos
                  .map((td) => ({
                    title: String(td?.content || td?.activeForm || "").trim(),
                    status: td?.status === "completed" ? "done" : td?.status || "pending",
                  }))
                  .filter((td) => td.title)
              );
            } else if (nm === "Read") {
              const fp = cleanTrackedFilePath(inp.file_path || inp.path || "", projectPath, false);
              if (fp) cb.onStep?.("read", path.basename(fp), fp, ts, "");
            } else if (nm === "Write" || nm === "Edit" || nm === "MultiEdit") {
              const fp = cleanTrackedFilePath(inp.file_path || inp.path || "", projectPath, true);
              if (fp) cb.onStep?.("edit", path.basename(fp), fp, ts, "+modified");
            } else if (nm === "Bash") {
              const cmd = cleanCommandLabel(inp.description || inp.command);
              if (cmd) cb.onStep?.("cmd", cmd, "", ts, "");
            }
          } else if (b.type === "text" && b.text) {
            const reply = cleanAssistantSummary(b.text, 380);
            if (reply) cb.onReply?.(reply, ts);
          }
        }
      }
    }
  }
}

// 解析单个子代理（Subagent）自身的真实日志文件，提取委派指令、耗时、读写命令步骤与最终回报结论
// Parse a spawned subagent's own transcript file (Antigravity / Codex / Claude) for real steps & report
function _parseSubagentTranscript({ harness, logPath, projectPath = "", fallbackPrompt = "" }) {
  const result = {
    prompt: fallbackPrompt,
    model: "",
    startedAt: 0,
    settledAt: 0,
    finished: false,
    steps: [],
    report: "",
  };
  if (!logPath || !fs.existsSync(logPath)) return result;

  const tail = readFileTailUtf8(logPath, 96 * 1024);
  if (!tail) return result;

  _scanSessionJsonlLines(harness, tail.split(/\r?\n/), projectPath, {
    // 记录子代理日志的首尾事件时间戳
    onTime(ts) {
      if (!result.startedAt) result.startedAt = ts;
      if (ts > result.settledAt) result.settledAt = ts;
    },
    // 记录子代理实际运行的模型名称
    onModel(m) {
      if (!result.model) result.model = m;
    },
    // 更新子代理是否已输出最终完结状态
    onFinishState(done) {
      result.finished = done;
    },
    // 捕获父代理派发给该子代理的初始任务提示词
    onUser(prompt) {
      if (!result.prompt) result.prompt = prompt;
    },
    // 捕获子代理产出的最新结论汇报摘要
    onReply(reply) {
      result.report = reply.length > 320 ? `${reply.slice(0, 319)}…` : reply;
    },
    // 聚合子代理执行过的关键读写与命令步骤（同名步骤去重合并）
    onStep(kind, label, filePath, _ts, detail) {
      const existing = result.steps.find((s) => s.kind === kind && s.label === label);
      if (existing) {
        if (detail) existing.detail = detail;
      } else {
        result.steps.push({ kind, label, filePath, detail: detail ? "modified" : "" });
      }
    },
  });

  result.steps = result.steps.slice(-8);
  return result;
}

// 扫描当前会话真实派生的全部子代理（Antigravity 子会话 · Codex thread_spawn · Claude subagents 目录）
// Discover real child subagents belonging to this exact parent session
function _loadRealSubagentsForSession(session, baseHome = HOME) {
  const subagents = [];
  const safeId = String(session?.id || "").replace(/[^A-Za-z0-9_.:-]/g, "");
  if (!safeId) return subagents;

  if (session.harness === "antigravity") {
    const agyDb = path.join(baseHome, ".gemini", "antigravity", "conversation_summaries.db");
    if (fs.existsSync(agyDb)) {
      const rows = querySqliteRows(
        agyDb,
        `SELECT conversation_id, agent_name, title, preview, status, last_modified_time
         FROM conversation_summaries
         WHERE parent_conversation_id = '${safeId}' AND killed = 0
         ORDER BY last_modified_time ASC
         LIMIT 8`
      );
      for (const r of rows) {
        const cid = String(r.conversation_id || "").trim();
        if (!cid) continue;
        const childLog = path.join(
          baseHome,
          ".gemini",
          "antigravity",
          "brain",
          cid,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        const parsed = _parseSubagentTranscript({
          harness: "antigravity",
          logPath: childLog,
          projectPath: session.projectPath,
        });
        const running = String(r.status || "").toUpperCase().includes("RUNNING");
        const endTs = parseTimestampMs(r.last_modified_time) || parsed.settledAt || session.updatedAt;
        const startTs = parsed.startedAt || Math.max(0, endTs - 15000);
        subagents.push({
          id: `sub:agy:${cid}`,
          name: cleanTitle(r.title || r.agent_name || "Subagent", "Subagent", 42),
          role: cleanTitle(r.agent_name || "Subagent", "Subagent", 28),
          harness: "antigravity",
          model: parsed.model || session.telemetry?.modelLabel || HARNESS_META.antigravity.defaultModel,
          status: running ? "running" : "succeeded",
          startedAt: startTs,
          settledAt: running ? 0 : endTs,
          workedMs: Math.max(1000, endTs - startTs),
          prompt: parsed.prompt,
          steps: parsed.steps,
          report: parsed.report || cleanAssistantSummary(r.preview || "", 260),
        });
      }
    }
  } else if (session.harness === "codex") {
    const cxDb = path.join(baseHome, ".codex", "state_5.sqlite");
    if (fs.existsSync(cxDb)) {
      const rows = querySqliteRows(
        cxDb,
        `SELECT id, name, title, first_user_message, source, rollout_path, created_at, COALESCE(updated_at_ms, updated_at * 1000) AS sort_ms
         FROM threads
         WHERE archived = 0 AND CASE WHEN json_valid(source)
           THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END = ?
         ORDER BY sort_ms ASC
         LIMIT 8`, [session.id]
      );
      for (const r of rows) {
        const spawn = JSON.parse(r.source).subagent.thread_spawn;
        const nickname = spawn.agent_nickname || "";
        const role = spawn.agent_role || (spawn.agent_path ? spawn.agent_path.replace(/^\/root\//, "") : "Subagent");
        const parsed = _parseSubagentTranscript({
          harness: "codex",
          logPath: r.rollout_path || "",
          projectPath: session.projectPath,
          fallbackPrompt: cleanUserPrompt(r.first_user_message || ""),
        });
        const endTs = parseTimestampMs(r.sort_ms) || parsed.settledAt || session.updatedAt;
        const startTs = parsed.startedAt || parseTimestampMs(r.created_at) || Math.max(0, endTs - 20000);
        const isLiveRunning =
          !parsed.finished && session.activityState === "running" && Date.now() - endTs < 60000;
        const subStatus = isLiveRunning
          ? "running"
          : parsed.finished || Boolean(parsed.report)
            ? "succeeded"
            : "idle";
        subagents.push({
          id: `sub:cx:${r.id}`,
          name: cleanTitle(nickname || r.name || r.title || role, "Subagent", 42),
          role: cleanTitle(role, "Subagent", 28),
          harness: "codex",
          model: parsed.model || session.telemetry?.modelLabel || HARNESS_META.codex.defaultModel,
          status: subStatus,
          startedAt: startTs,
          settledAt: isLiveRunning ? 0 : endTs,
          workedMs: Math.max(1000, endTs - startTs),
          prompt: parsed.prompt,
          steps: parsed.steps,
          report: parsed.report,
        });
      }
    }
  } else if (session.harness === "claude" && session.filePath) {
    const subDir = path.join(
      path.dirname(session.filePath),
      path.basename(session.filePath, ".jsonl"),
      "subagents"
    );
    if (fs.existsSync(subDir)) {
      try {
        const files = fs
          .readdirSync(subDir)
          .filter((f) => f.startsWith("agent-") && f.endsWith(".jsonl"))
          .map((f) => {
            const full = path.join(subDir, f);
            const st = fs.statSync(full);
            return { f, full, mtimeMs: st.mtimeMs };
          })
          .sort((a, b) => a.mtimeMs - b.mtimeMs)
          .slice(-8);

        for (const item of files) {
          const metaPath = item.full.replace(/\.jsonl$/, ".meta.json");
          let desc = "";
          let agentType = "subagent";
          if (fs.existsSync(metaPath)) {
            try {
              const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
              desc = meta.description || "";
              agentType = meta.agentType || "subagent";
            } catch {}
          }
          const parsed = _parseSubagentTranscript({
            harness: "claude",
            logPath: item.full,
            projectPath: session.projectPath,
          });
          const endTs = parsed.settledAt || Math.floor(item.mtimeMs);
          const startTs = parsed.startedAt || Math.max(0, endTs - 20000);
          const isRecentRunning = session.activityState === "running" && Date.now() - item.mtimeMs < 15000 && !parsed.report;
          const claudeSubStatus = isRecentRunning
            ? "running"
            : parsed.finished || Boolean(parsed.report)
              ? "succeeded"
              : "idle";
          subagents.push({
            id: `sub:cl:${path.basename(item.f, ".jsonl")}`,
            name: cleanTitle(desc || parsed.prompt || item.f, "Claude Subagent", 46),
            role: cleanTitle(agentType, "subagent", 28),
            harness: "claude",
            model: parsed.model || session.telemetry?.modelLabel || HARNESS_META.claude.defaultModel,
            status: claudeSubStatus,
            startedAt: startTs,
            settledAt: isRecentRunning ? 0 : endTs,
            workedMs: Math.max(1000, endTs - startTs),
            prompt: parsed.prompt,
            steps: parsed.steps,
            report: parsed.report,
          });
        }
      } catch {}
    }
  }

  return subagents;
}

// 清洗混入会话标题的系统提示词前缀或 XML 标签（如 `You are working in a Tutti Project conversation...`），提取对人类真正可读的任务短名
// Strip raw system-prompt boilerplate or XML wrappers from session titles so cards always display crisp human task titles
function sanitizeHumanSessionTitle(rawTitle = "", fallback = "Untitled Task") {
  let t = String(rawTitle || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return fallback;
  const sysMatch = t.match(/^You are working in (?:a |an )?(.{1,240}?)\s+conversation\b/i);
  if (sysMatch && sysMatch[1]) {
    t = `${sysMatch[1].trim()} Task`;
  }
  t = t
    .replace(/^You are an? [^.]+?\.\s*/i, "")
    .replace(/^Please help (?:me )?(?:with )?/i, "")
    .trim();
  return t || fallback;
}

// 解析当前焦点会话自身的完整实时执行流（用户输入 -> 阶段焦点 -> 派生子代理 -> 文件读写/命令 -> 子代理回报 -> 阶段结论）
// Build complete live orchestration snapshot for the focused session
function buildLiveSessionOrchestration({
  session,
  allSessions = [],
  workspacePath = "",
  baseHome = HOME,
} = {}) {
  if (!session || !session.id) return null;

  const logPath = session.harness === "antigravity" ? resolvePublicHistoryPath(session, baseHome) : session.filePath || "";

  const isRealProj = _isRealProjectSession(session);
  const subagents = _loadRealSubagentsForSession(session, baseHome);
  // 重新分配会话不会更新原生日志。同名项目也要按归属和根目录重新解析相对文件路径。
  const companionPath = resolveInspectorCompanionTurnsPath(session.harness, session.id, baseHome);
  const liveRun = readInspectorLiveRuns(baseHome)[`${session.harness}:${session.id}`] || null;
  const sig = JSON.stringify([
    logPath, logPath ? statToken(logPath) : "0",
    companionPath ? statToken(companionPath) : "0",
    liveRun ? `${liveRun.requestId}:${liveRun.updatedAtMs}:${(liveRun.checklist || []).length}` : "0",
    session.nativeId, session.activityState, session.updatedAt,
    isRealProj, session.projectId, session.projectPath, session.projectName,
    session.title, session.summary, session.gitRepoRoot, session.gitBranch, session.isWorktree,
    (session.files || []).map(f => [f.path, f.kind, f.gitStatus, f.gitRepoRoot]),
    subagents.map(s => [s.id, s.status, s.settledAt]),
  ]);
  const cacheKey = `mon:${session.harness}:${session.id}`;
  const cached = monitorCache.get(cacheKey, sig);
  if (cached) {
    return {
      ...cached,
      peerSessions: _collectSameWorkspacePeers(session, allSessions),
    };
  }

  const timeline = [];
  let focusGoal = "";
  let checklist = [];
  const readMap = new Map();
  const editMap = new Map();

  // 向会话实时时间轴推入一条去重合并后的读写文件或终端执行步骤
  const pushToolStep = (stepKind, label, filePath, ts, detail = "") => {
    const cleanLbl = String(label || "").trim();
    if (!cleanLbl) return;
    const prev = timeline[timeline.length - 1];
    if (prev && prev.kind === "tool_step" && prev.stepKind === stepKind && prev.label === cleanLbl) {
      return;
    }
    timeline.push({
      id: `st-${timeline.length}`,
      kind: "tool_step",
      stepKind,
      label: cleanLbl,
      filePath: filePath || "",
      detail,
      ts: ts || session.updatedAt,
    });
  };

  let latestNativeTs = 0;
  const tail = logPath && fs.existsSync(logPath) ? readFileTailUtf8(logPath, 128 * 1024) : "";
  if (tail) {
    _scanSessionJsonlLines(session.harness, tail.split(/\r?\n/), session.projectPath, {
      onTime(ts) {
        if (ts > latestNativeTs) latestNativeTs = ts;
      },
      // 记录用户在当前会话中发出的一条真实提问事件（若上一轮步骤清单已全部完成，则在新提问到来时清空旧轮步骤残留）
      onUser(prompt, ts) {
        if (
          checklist.length > 0 &&
          checklist.every((c) => c.status === "done" || c.status === "skipped")
        ) {
          checklist = [];
          focusGoal = "";
        }
        timeline.push({ id: `u-${timeline.length}`, kind: "user_prompt", text: prompt, ts: ts || session.updatedAt });
      },
      // 更新当前执行焦点目标并推入时间轴焦点卡片
      onFocus(text, ts) {
        focusGoal = text.slice(0, 140);
        timeline.push({ id: `f-${timeline.length}`, kind: "focus_note", text, ts: ts || session.updatedAt });
      },
      // 同步模型最新输出的任务步骤清单状态
      onChecklist(items) {
        checklist = items;
      },
      // 记录读写文件或终端命令步骤，并维护已编辑/已读取文件集合
      onStep(stepKind, label, filePath, ts, detail) {
        if (filePath) {
          if (stepKind === "edit") editMap.set(filePath, label);
          else readMap.set(filePath, label);
        }
        pushToolStep(stepKind, label, filePath, ts || session.updatedAt, detail);
      },
      // 记录主会话派发子代理的启动节点
      onSubagentCall(role, ts) {
        timeline.push({
          id: `sa-${timeline.length}`,
          kind: "subagent_started",
          name: role,
          harness: session.harness,
          ts: ts || session.updatedAt,
        });
      },
      // 记录模型的阶段性或最终回复摘要节点
      onReply(reply, ts) {
        timeline.push({ id: `r-${timeline.length}`, kind: "agent_reply", text: reply, ts: ts || session.updatedAt });
      },
    }, session.nativeId || session.id);
  }

  // 将真实派生子代理的启动与完成回报按时间戳织入主时间流（与右侧子代理卡片一一对应）
  // 织入跨端伴随轮次与 Orca 侧实时执行态（确保 VS Code 的 Session Monitor、底部状态栏与 Nexus 工作流看板实时呈现 Orca 同会话进展）
  const companionTurns = readInspectorCompanionTurns(session.harness, session.id, baseHome);
  for (const ct of companionTurns.slice(-12)) {
    const ctTs = ct.timestamp ? Date.parse(ct.timestamp) || session.updatedAt : session.updatedAt;
    const text = String(ct.body || "").trim();
    if (ct.role === "user" && text) {
      const dup = timeline.some((x) => x.kind === "user_prompt" && String(x.text || "").trim().slice(0, 80) === text.slice(0, 80));
      if (!dup) timeline.push({ id: `cu-${timeline.length}`, kind: "user_prompt", text: text.slice(0, 260), ts: ctTs });
    } else if (ct.role === "assistant") {
      for (const tl of Array.isArray(ct.tools) ? ct.tools : []) {
        if (!tl?.name) continue;
        const stepKind = tl.isEdit ? "edit" : /^(?:run_command|shell|bash|exec)$/i.test(tl.name) ? "cmd" : "read";
        const fp = tl.filePath || "";
        if (fp) {
          if (stepKind === "edit") editMap.set(fp, path.basename(fp));
          else readMap.set(fp, path.basename(fp));
        }
        pushToolStep(stepKind, tl.detail || tl.name, fp, ctTs, tl.name);
      }
      if (text) {
        const dup = timeline.some((x) => x.kind === "agent_reply" && String(x.text || "").trim().slice(0, 80) === text.slice(0, 80));
        if (!dup) timeline.push({ id: `cr-${timeline.length}`, kind: "agent_reply", text: text.slice(0, 260), ts: ctTs });
      }
    }
  }
  if (liveRun) {
    const liveRunTs = Number(liveRun.updatedAtMs || liveRun.startedAtMs) || 0;
    const isFreshOverNative = !latestNativeTs || liveRunTs >= latestNativeTs - 1500;
    if (isFreshOverNative) {
      if (liveRun.userBody) {
        const ub = String(liveRun.userBody).trim();
        if (ub && !timeline.some((x) => x.kind === "user_prompt" && String(x.text || "").trim().slice(0, 80) === ub.slice(0, 80))) {
          timeline.push({ id: `lu-${timeline.length}`, kind: "user_prompt", text: ub.slice(0, 260), ts: liveRun.startedAtMs || Date.now() });
        }
      }
      if (liveRun.focus) focusGoal = String(liveRun.focus).slice(0, 140);
      if (Array.isArray(liveRun.checklist) && liveRun.checklist.length > 0) {
        checklist = liveRun.checklist;
      }
    }
  }

  // Weave real spawned subagent dispatch & callback cards chronologically into the lead timeline
  for (const sub of subagents) {
    if (!timeline.some((x) => x.kind === "subagent_started" && x.subagentId === sub.id)) {
      timeline.push({
        id: `sub-start-${sub.id}`,
        kind: "subagent_started",
        subagentId: sub.id,
        name: sub.name,
        role: sub.role,
        harness: sub.harness,
        ts: sub.startedAt || session.updatedAt,
      });
    }
    if (sub.status === "succeeded" && sub.report) {
      timeline.push({
        id: `sub-rep-${sub.id}`,
        kind: "subagent_report",
        subagentId: sub.id,
        name: sub.name,
        harness: sub.harness,
        report: sub.report,
        ts: sub.settledAt || session.updatedAt,
      });
    }
  }

  // 关联和目录扫描只表示可访问。没有读写证据的文件不能计入活跃会话与并行编辑冲突。
  for (const f of session.files || []) {
    if (f.isDir || f.kind === "linked" || f.kind === "disk") continue;
    const norm = cleanTrackedFilePath(f.path, session.projectPath, f.kind === "edited");
    if (!norm) continue;
    if (f.kind === "edited" && !editMap.has(norm)) editMap.set(norm, path.basename(norm));
    else if (f.kind !== "edited" && !readMap.has(norm)) readMap.set(norm, path.basename(norm));
  }

  // 合并 Git 状态标记，方便在右侧文件面板一键点开 Diff
  // Attach Git status metadata from `session.files` so every edited file supports 1-click Git Diff
  const gitByPath = new Map();
  for (const f of session.files || []) {
    if (f.path) gitByPath.set(normalizePath(f.path), f);
  }

  const touchedFiles = [
    ...Array.from(editMap.entries()).map(([p, name]) => {
      const gf = gitByPath.get(p);
      return {
        path: p,
        name,
        mode: "edited",
        gitStatus: gf?.gitStatus || "M",
        gitRepoRoot: gf?.gitRepoRoot || session.gitRepoRoot || "",
      };
    }),
    ...Array.from(readMap.entries())
      .filter(([p]) => !editMap.has(p))
      .map(([p, name]) => ({
        path: p,
        name,
        mode: "read",
        gitStatus: "",
        gitRepoRoot: session.gitRepoRoot || "",
      })),
  ].slice(0, 14);

  // 按时间排序并保留最近 28 条高密度真实动作，防止超长历史会话撑爆滚屏
  // Sort chronologically (stable) and keep the latest 28 authentic events
  const indexedTimeline = timeline
    .map((it, idx) => ({ it, idx }))
    .sort((a, b) => (a.it.ts || 0) - (b.it.ts || 0) || a.idx - b.idx)
    .slice(-28)
    .map((x) => x.it);

  if (indexedTimeline.length === 0) {
    indexedTimeline.push({
      id: "fallback-summary",
      kind: "agent_reply",
      text: session.summary || session.title || "Session ready in workspace.",
      ts: session.updatedAt,
    });
  }

  const snapshot = {
    sessionId: session.id,
    harness: session.harness,
    harnessName: HARNESS_META[session.harness]?.name || session.harness,
    title: sanitizeHumanSessionTitle(session.title, "Untitled Session"),
    belongsToRealProject: isRealProj,
    projectId: session.projectId || "",
    projectName: isRealProj
      ? session.projectName ||
        path.basename(session.projectPath || session.gitRepoRoot || workspacePath || "") ||
        "Workspace"
      : "",
    projectPath: session.projectPath || "",
    gitRepoRoot: session.gitRepoRoot || "",
    gitBranch: session.gitBranch || "",
    isWorktree: Boolean(session.isWorktree),
    model: session.telemetry?.modelLabel || HARNESS_META[session.harness]?.defaultModel || session.harness,
    telemetry: session.telemetry || null,
    tokensUsed: Number(session.tokensUsed) || 0,
    stepCount: session.stepCount || 0,
    activityState: session.activityState || "",
    updatedAt: session.updatedAt || 0,
    focusGoal:
      focusGoal ||
      checklist.find((c) => c.status === "in_progress")?.title ||
      "",
    checklist,
    subagents,
    touchedFiles,
    timeline: indexedTimeline,
  };

  monitorCache.set(cacheKey, sig, snapshot);
  return {
    ...snapshot,
    peerSessions: _collectSameWorkspacePeers(session, allSessions),
  };
}

// 收集与当前焦点会话处于同一真实工程目录下的其他模型/同伴会话（用于跨模型并行感知）
function _collectSameWorkspacePeers(focusedSession, allSessions = []) {
  if (!_isRealProjectSession(focusedSession)) return [];
  const fProj = normalizePath(focusedSession.projectPath || focusedSession.gitRepoRoot || "");
  if (!fProj) return [];
  return allSessions
    .filter((s) => {
      if (!_isRealProjectSession(s)) return false;
      if (s.harness === focusedSession.harness && s.id === focusedSession.id) return false;
      if (focusedSession.projectId && s.projectId) return s.projectId === focusedSession.projectId;
      const sProj = normalizePath(s.projectPath || s.gitRepoRoot || "");
      return Boolean(sProj && sProj === fProj);
    })
    .slice(0, 5)
    .map((s) => ({
      id: s.id,
      harness: s.harness,
      title: s.title || "Untitled",
      model: s.telemetry?.modelLabel || HARNESS_META[s.harness]?.short || s.harness,
      activityState: s.activityState || "",
      updatedAt: s.updatedAt || 0,
      projectPath: s.projectPath || "",
    }));
}

// 扫描当前项目与三家工具共享的真实 Memory / Rules / Brain 记忆节点（支持点击直接打开编辑）
// Discover persistent memory, global/workspace rules, and spec artifacts feeding into active agents
function discoverMemoryNodes(workspacePath, visibleSessions = [], baseHome = HOME) {
  const memories = [];
  const seenPaths = new Set();

  // 校验磁盘文件存在且未重复后，将其加入项目共享记忆节点清单
  const addMem = ({ id, title, sub, filePath, scope, targetHarnesses }) => {
    const norm = filePath ? normalizePath(filePath) : "";
    if (!norm || seenPaths.has(norm) || !fs.existsSync(norm)) return;
    seenPaths.add(norm);
    const snippet = _readSnippetUtf8(norm, 260);
    if (!snippet) return;
    let mtime = 0;
    try {
      mtime = Math.floor(fs.statSync(norm).mtimeMs || 0);
    } catch {}
    memories.push({
      id,
      kind: "memory",
      title,
      sub,
      filePath: norm,
      scope,
      snippet,
      updatedAt: mtime,
      targetHarnesses,
    });
  };

  // 0. 项目级三端共享记忆中枢（`SHARED_MEMORY.md`）优先置顶呈现
  // 0. Surface the Project-First Shared Memory Hub (`SHARED_MEMORY.md`) first when present
  if (workspacePath) {
    try {
      const pm = resolveProjectBucketDir(workspacePath, "", baseHome);
      if (fs.existsSync(pm.memoryFile)) {
        addMem({
          id: "mem:project-shared",
          title: "SHARED_MEMORY.md",
          sub: "Project Shared Memory",
          filePath: pm.memoryFile,
          scope: "project-shared",
          targetHarnesses: ["antigravity", "codex", "claude"],
        });
      }
    } catch {}
  }

  // 1. 工作区本地规则 / Workspace-local rules (`AGENTS.md` / `CLAUDE.md`)
  if (workspacePath && fs.existsSync(workspacePath)) {
    addMem({
      id: "mem:repo-agents",
      title: "AGENTS.md",
      sub: "Workspace Rules",
      filePath: path.join(workspacePath, "AGENTS.md"),
      scope: "workspace",
      targetHarnesses: ["antigravity", "codex", "claude"],
    });
    addMem({
      id: "mem:repo-claude",
      title: "CLAUDE.md",
      sub: "Workspace Memory",
      filePath: path.join(workspacePath, "CLAUDE.md"),
      scope: "workspace",
      targetHarnesses: ["claude", "antigravity", "codex"],
    });
  }

  // 2. 三端共享主规则或各家全局规则 / 3-way synced master rules (`~/.multi-harness-hub/AGENTS.md`) or vendor rules
  const hubRules = path.join(baseHome, ".multi-harness-hub", "AGENTS.md");
  if (fs.existsSync(hubRules)) {
    addMem({
      id: "mem:shared-rules",
      title: "Shared AGENTS.md",
      sub: "3-Way Synced Rules",
      filePath: hubRules,
      scope: "global",
      targetHarnesses: ["antigravity", "codex", "claude"],
    });
  } else {
    addMem({
      id: "mem:codex-rules",
      title: "Codex AGENTS.md",
      sub: "Global Instructions",
      filePath: path.join(baseHome, ".codex", "AGENTS.md"),
      scope: "global",
      targetHarnesses: ["codex"],
    });
    addMem({
      id: "mem:claude-rules",
      title: "Claude CLAUDE.md",
      sub: "Global Instructions",
      filePath: path.join(baseHome, ".claude", "CLAUDE.md"),
      scope: "global",
      targetHarnesses: ["claude"],
    });
  }

  // 3. Codex 持久记忆库（无项目归属的全局记忆标记为 `global-memory`，防止跨项目混入其他工程的 `SHARED_MEMORY.md`）
  const codexMemDir = path.join(baseHome, ".codex", "memories");
  if (fs.existsSync(codexMemDir)) {
    try {
      const mdFiles = fs
        .readdirSync(codexMemDir)
        .filter((f) => f.endsWith(".md"))
        .map((f) => {
          const full = path.join(codexMemDir, f);
          return { f, full, m: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.m - a.m);
      if (mdFiles[0]) {
        const projBase = workspacePath ? path.basename(workspacePath).toLowerCase() : "";
        const matchesProj = Boolean(projBase && mdFiles[0].f.toLowerCase().includes(projBase));
        addMem({
          id: "mem:codex-bank",
          title: mdFiles[0].f,
          sub: "Codex Memory Bank",
          filePath: mdFiles[0].full,
          scope: matchesProj ? "memory" : "global-memory",
          targetHarnesses: ["codex"],
        });
      }
    } catch {}
  }

  // 4. Claude 项目记忆与 Antigravity Brain 规格文档 / Claude Project Memory & Antigravity Brain Specs
  for (const s of Array.isArray(visibleSessions) ? visibleSessions : []) {
    if (s?.harness === "claude" && s.filePath) {
      const memDir = path.join(path.dirname(s.filePath), "memory");
      if (fs.existsSync(memDir)) {
        try {
          // 跳过 Hub 自动回写的镜像文件 `hub-shared-project-memory.md`，避免共享记忆把自己的镜像又读回来形成循环追加
          const mds = fs
            .readdirSync(memDir)
            .filter((f) => f.endsWith(".md") && f !== "hub-shared-project-memory.md")
            .sort((a, b) => (a === "MEMORY.md" ? -1 : b === "MEMORY.md" ? 1 : a.localeCompare(b)));
          if (mds[0]) {
            addMem({
              id: `mem:claude-${String(s.id).slice(0, 6)}`,
              title: mds[0],
              sub: "Claude Project Memory",
              filePath: path.join(memDir, mds[0]),
              scope: "memory",
              targetHarnesses: ["claude"],
            });
          }
        } catch {}
      }
    }
    if (s?.harness === "antigravity" && s.id) {
      const bDir = path.join(baseHome, ".gemini", "antigravity", "brain", s.id);
      if (fs.existsSync(bDir)) {
        try {
          const specs = fs.readdirSync(bDir).filter((f) => f.endsWith(".md") && !f.startsWith("."));
          if (specs[0]) {
            addMem({
              id: `mem:agy-${String(s.id).slice(0, 6)}`,
              title: specs[0],
              sub: "Antigravity Brain Spec",
              filePath: path.join(bDir, specs[0]),
              scope: "artifact-mem",
              targetHarnesses: ["antigravity"],
            });
          }
        } catch {}
      }
    }
  }

  return memories.slice(0, 4);
}

// 将单条会话的实时编排快照转换为看板舞台卡片结构（供全局跨模型池与单项目聚焦池共用）
function _monToBoardCard(mon) {
  const replies = (mon.timeline || []).filter((t) => t.kind === "agent_reply");
  const lastReply = replies.length > 0 ? replies[replies.length - 1].text : "";
  const recentSteps = (mon.timeline || [])
    .filter((t) => t.kind === "tool_step")
    .slice(-3);

  return {
    id: `grp:${mon.harness}:${mon.sessionId}`,
    key: `${mon.harness}:${mon.sessionId}`,
    cardKind: mon.subagents && mon.subagents.length > 0 ? "agent_group" : "active_session",
    sessionId: mon.sessionId,
    harness: mon.harness,
    harnessName: mon.harnessName,
    title: mon.title,
    belongsToRealProject: Boolean(mon.belongsToRealProject),
    projectId: mon.projectId || "",
    projectName: mon.projectName,
    projectPath: mon.projectPath,
    gitRepoRoot: mon.gitRepoRoot,
    gitBranch: mon.gitBranch,
    isWorktree: mon.isWorktree,
    model: mon.model,
    telemetry: mon.telemetry || null,
    tokensUsed: mon.tokensUsed || 0,
    stepCount: mon.stepCount,
    activityState: mon.activityState,
    updatedAt: mon.updatedAt,
    focusGoal: mon.focusGoal || "",
    latestSummary: mon.focusGoal || lastReply || "",
    recentSteps,
    subagents: mon.subagents || [],
    checklist: mon.checklist || [],
    donePhases: (mon.checklist || []).filter((c) => c.status === "done").length,
    totalPhases: (mon.checklist || []).length,
    touchedFiles: (mon.touchedFiles || []).slice(0, 6),
  };
}

// 根据给定的一组会话卡片生成并行流向拓扑（当 >=2 个并发活跃会话、>=2 个运行中子代理或共享文件冲突时激活）
function _buildParallelFlowFromActors(candidates = [], nowMs = Date.now()) {
  const activeActors = candidates.filter(
    (a) =>
      a &&
      (a.activityState === "running" ||
        a.activityState === "needs_you" ||
        nowMs - (a.updatedAt || 0) <= 6 * 3600 * 1000)
  );

  const hotFileTouches = new Map();
  for (const actor of activeActors) {
    const files = actor.editedFiles || actor.touchedFiles || [];
    for (const f of files.slice(0, 4)) {
      if (!f?.path) continue;
      const np = normalizePath(f.path);
      if (!hotFileTouches.has(np)) {
        hotFileTouches.set(np, {
          path: np,
          name: f.name || path.basename(np),
          gitStatus: f.gitStatus || (f.mode === "edited" ? "M" : ""),
          gitRepoRoot: f.gitRepoRoot || actor.gitRepoRoot || "",
          harnesses: new Set(),
          actorCount: 0,
        });
      }
      const rec = hotFileTouches.get(np);
      rec.harnesses.add(actor.harness);
      rec.actorCount += 1;
    }
  }

  const hotFiles = Array.from(hotFileTouches.values())
    .map((h) => ({
      path: h.path,
      name: h.name,
      gitStatus: h.gitStatus,
      gitRepoRoot: h.gitRepoRoot,
      harnesses: Array.from(h.harnesses),
      conflict: h.actorCount >= 2,
    }))
    .sort((a, b) => Number(b.conflict) - Number(a.conflict))
    .slice(0, 5);

  const totalRunningSubs = activeActors.reduce(
    (acc, a) => acc + (a.subagents || []).filter((sb) => sb.status === "running").length,
    0
  );

  return {
    active:
      activeActors.filter((a) => a.activityState === "running" || a.activityState === "needs_you").length >= 2 ||
      totalRunningSubs >= 2 ||
      hotFiles.some((f) => f.conflict),
    agents: activeActors.slice(0, 4).map((a) => ({
      id: a.id,
      sessionId: a.sessionId,
      harness: a.harness,
      harnessName: a.harnessName,
      title: a.title,
      branch: a.gitBranch || "main",
      activityState: a.activityState || "recent",
      runningSubagents: (a.subagents || []).filter((sb) => sb.status === "running").length,
      isSideChat: Boolean(a.isSideChat),
    })),
    hotFiles,
    hasConflict: hotFiles.some((f) => f.conflict),
  };
}

// 构建「跨生态活跃会话与智能体组（Agent Groups）」高密度 Bento 指挥舱数据：
// 右侧 Side Chat 已经在展示当前主会话，因此中央面板不重复刷它的聊天流水账，
// 而是把空间留给：别家 AI 工具的活跃会话、子代理瀑布流调用树（Subagent Swarms）、共享交接文档与跨端记忆规则
// Build the Compact Bento Flight Deck snapshot: anchors Right Side Chat in one compact ribbon while
// dedicating center space to OTHER vendors' active sessions, Subagent Waterfall Traces, Shared Docs & Memory.
function buildCrossHarnessBoard({
  sessions = [],
  activeHarness = "antigravity",
  openSessionKey = "",
  allowFocusFallback = true,
  filterMode = "cross", // "cross" | "workspace" | "all" | "antigravity" | "codex" | "claude"
  workspacePath = "",
  baseHome = HOME,
} = {}) {
  const sideSession = resolveFocusedSession({
    sessions,
    activeHarness,
    openSessionKey,
    allowFocusFallback,
    workspacePath,
  });

  const sideMon = sideSession
    ? buildLiveSessionOrchestration({
        session: sideSession,
        allSessions: [],
        workspacePath,
        baseHome,
      })
    : null;

  const sideChat = sideMon
    ? {
        id: "sidechat:bridge",
        key: `${sideMon.harness}:${sideMon.sessionId}`,
        sessionId: sideMon.sessionId,
        harness: sideMon.harness,
        harnessName: sideMon.harnessName,
        title: sideMon.title,
        belongsToRealProject: Boolean(sideMon.belongsToRealProject),
        projectId: sideMon.projectId || "",
        projectName: sideMon.projectName,
        projectPath: sideMon.projectPath,
        gitRepoRoot: sideMon.gitRepoRoot,
        gitBranch: sideMon.gitBranch,
        model: sideMon.model,
        telemetry: sideMon.telemetry || null,
        tokensUsed: sideMon.tokensUsed || 0,
        activityState: sideMon.activityState,
        updatedAt: sideMon.updatedAt,
        focusGoal: sideMon.focusGoal,
        checklist: sideMon.checklist || [],
        subagents: sideMon.subagents || [],
        donePhases: (sideMon.checklist || []).filter((c) => c.status === "done").length,
        totalPhases: (sideMon.checklist || []).length,
        editedFiles: (sideMon.touchedFiles || []).filter((f) => f.mode === "edited").slice(0, 5),
        allFiles: (sideMon.touchedFiles || []).slice(0, 6),
      }
    : null;

  const cards = [];
  const addedKeys = new Set();
  const toBoardCard = _monToBoardCard;

  // 过滤掉右侧 Side Chat 正在打开的同一条会话（避免左右重复），筛选别家活跃会话与后台并行会话
  // Exclude the session already open in Right Side Chat so 100% of center cards show complementary sessions/groups
  const pool = sessions.filter((s) => {
    if (!s?.id) return false;
    if (sideSession && s.harness === sideSession.harness && s.id === sideSession.id) return false;
    if (filterMode === "workspace") return matchesWorkspacePath(s, workspacePath);
    if (filterMode === "antigravity" || filterMode === "codex" || filterMode === "claude") {
      return s.harness === filterMode;
    }
    return true;
  });

  // 预解析候选池（上限 18 条，命中 StatCache 仅需微秒级），以便精准识别拥有 Subagent 组的会话并优先排在前面
  // Pre-build cached monitor snapshots for top candidates so real Subagent Groups rank at the top
  const candidateMons = [];
  const titleDedupInProj = new Set();
  for (const s of pool.slice(0, 18)) {
    const mon = buildLiveSessionOrchestration({
      session: s,
      allSessions: [],
      workspacePath,
      baseHome,
    });
    if (!mon) continue;
    // 同一目录下同名的历史重复会话（如多条「AI 情报精读」）只保留最新一条，腾出卡片位给不同项目/任务
    const dupSig = `${mon.harness}|${mon.projectPath}|${mon.title}`;
    if (s.activityState !== "running" && titleDedupInProj.has(dupSig)) continue;
    titleDedupInProj.add(dupSig);
    candidateMons.push({ session: s, mon });
  }

  // 综合运行态、项目归属、近期活跃度与步骤丰富度为候选主舞台会话打分
  const scoreCandidate = ({ session: s, mon }) => {
    let score = 0;
    const ageHours = Math.max(0, (Date.now() - (s.updatedAt || 0)) / 3600000);
    const isLive = s.activityState === "running" || s.activityState === "needs_you";
    if (s.activityState === "running") score += 6000;
    else if (s.activityState === "needs_you") score += 4800;
    else if (s.activityState === "unread") score += 900;
    if (sideSession && s.harness !== sideSession.harness) score += 1400;
    // 只有 36 小时内的新鲜会话才享受子代理权重加成，彻底杜绝 56 天前的历史子代理死会话霸屏
    // Only grant subagent swarm boost to live/fresh (<36h) sessions so 56-day-old finished runs never bury today's work
    if (mon.subagents.length > 0) {
      score += isLive || ageHours <= 36 ? 1100 + Math.min(mon.subagents.length, 6) * 45 : 80;
    }
    if (matchesWorkspacePath(s, workspacePath)) score += 1100;
    if (mon.checklist.length > 0 && (isLive || ageHours <= 48)) score += 260;
    if (mon.touchedFiles.length > 0 && (isLive || ageHours <= 48)) score += 220;
    score += Math.max(0, 900 - ageHours * 18);
    return score;
  };

  candidateMons.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));

  // 在默认跨生态模式下，优先保证另外两家 AI 工具各自的头号活跃会话/Agent 组必定上屏
  // Guarantee prime slots for each of the OTHER harnesses first so cross-vendor visibility is immediate
  if (filterMode === "cross") {
    const otherHarnesses = ["antigravity", "codex", "claude"].filter(
      (h) => !sideSession || h !== sideSession.harness
    );
    for (const oh of otherHarnesses) {
      const best = candidateMons.find((c) => c.session.harness === oh && !addedKeys.has(`${oh}:${c.session.id}`));
      if (best) {
        addedKeys.add(`${oh}:${best.session.id}`);
        cards.push(toBoardCard(best.mon));
      }
    }
  }

  for (const c of candidateMons) {
    if (cards.length >= 10) break;
    const k = `${c.session.harness}:${c.session.id}`;
    if (addedKeys.has(k)) continue;
    addedKeys.add(k);
    cards.push(toBoardCard(c.mon));
  }

  // ======== BENTO CONTEXT TILES: MEMORY NODES · SHARED HANDOFF ARTIFACTS ========
  const visibleSessionsForMem = [
    ...(sideSession ? [sideSession] : []),
    ...cards.map((c) => sessions.find((s) => s.harness === c.harness && s.id === c.sessionId)).filter(Boolean),
  ];
  const memoryNodes = discoverMemoryNodes(
    workspacePath || sideChat?.projectPath || "",
    visibleSessionsForMem,
    baseHome
  ).slice(0, 3);

  // 聚合各 Agent 组与右侧 Side Chat 读写的真实文件，识别跨会话共享交接文档（Shared Handoffs）
  // Aggregate touched files across parallel Agent Groups & Side Chat to surface shared handoffs & active diffs
  const artMap = new Map();
  // 记录每个活跃 Agent 正在触碰的热点文件，用于识别多模型并行读写交集
  const registerArtifact = (f, ownerId, harness) => {
    if (!f?.path) return;
    const np = normalizePath(f.path);
    if (!np) return;
    if (!artMap.has(np)) {
      artMap.set(np, {
        path: np,
        name: f.name || path.basename(np),
        mode: f.mode || "read",
        gitStatus: f.gitStatus || "",
        gitRepoRoot: f.gitRepoRoot || "",
        cardIds: new Set(),
        harnesses: new Set(),
        touchedBySideChat: false,
      });
    }
    const entry = artMap.get(np);
    if (f.mode === "edited") entry.mode = "edited";
    if (f.gitStatus && !entry.gitStatus) entry.gitStatus = f.gitStatus;
    if (ownerId === "sidechat:bridge") entry.touchedBySideChat = true;
    else entry.cardIds.add(ownerId);
    if (harness) entry.harnesses.add(harness);
  };

  for (const card of cards) {
    for (const f of card.touchedFiles.slice(0, 3)) {
      registerArtifact(f, card.id, card.harness);
    }
  }
  if (sideChat) {
    for (const f of sideChat.allFiles.slice(0, 4)) {
      registerArtifact(f, "sidechat:bridge", sideChat.harness);
    }
  }

  const artifactNodes = Array.from(artMap.values())
    .map((a, idx) => ({
      id: `art:${idx}`,
      path: a.path,
      name: a.name,
      mode: a.mode,
      gitStatus: a.gitStatus || (a.mode === "edited" ? "M" : ""),
      gitRepoRoot: a.gitRepoRoot,
      cardIds: Array.from(a.cardIds),
      touchedBySideChat: a.touchedBySideChat,
      isHandoff:
        a.harnesses.size >= 2 || (a.touchedBySideChat && a.cardIds.size >= 1) || a.cardIds.size >= 2,
    }))
    .sort((a, b) => {
      if (a.isHandoff !== b.isHandoff) return a.isHandoff ? -1 : 1;
      if ((a.cardIds.length > 0) !== (b.cardIds.length > 0)) return a.cardIds.length > 0 ? -1 : 1;
      if ((a.mode === "edited") !== (b.mode === "edited")) return a.mode === "edited" ? -1 : 1;
      return 0;
    })
    .slice(0, 5);

  // 精选真正「正在运行 / 等待确认 / 36 小时内新鲜活跃」的舞台卡片（最多 3 张），并剥离陈旧已完结会话里的 `general-purpose` 噪音子代理
  // Curate fresh/live visual stage cards (<=36h or actively running, max 3) and strip stale finished subagent noise
  const nowMs = Date.now();
  const FRESH_HORIZON_MS = 36 * 3600 * 1000;
  const SUBAGENT_FRESH_MS = 18 * 3600 * 1000;
  const freshCards = cards
    .filter((c) => {
      const isLive = c.activityState === "running" || c.activityState === "needs_you";
      return isLive || nowMs - (c.updatedAt || 0) <= FRESH_HORIZON_MS;
    })
    .slice(0, 3)
    .map((c) => {
      const isLive = c.activityState === "running" || c.activityState === "needs_you";
      const keepSubs = isLive || nowMs - (c.updatedAt || 0) <= SUBAGENT_FRESH_MS;
      return {
        ...c,
        subagents: keepSubs ? (c.subagents || []).slice(0, 4) : [],
      };
    });

  // 当存在多模型并行或跨会话热点文件重叠时，自动生成顶部可视化流向胶囊拓扑（平时单任务则自动隐藏保持极简）
  const parallelFlow = _buildParallelFlowFromActors(
    [...(sideChat ? [{ ...sideChat, isSideChat: true }] : []), ...freshCards],
    nowMs
  );

  return {
    filterMode,
    sideChat,
    memoryNodes,
    artifactNodes,
    cards,
    liveCards: freshCards,
    parallelFlow,
    countsByHarness: {
      antigravity: sessions.filter((s) => s.harness === "antigravity").length,
      codex: sessions.filter((s) => s.harness === "codex").length,
      claude: sessions.filter((s) => s.harness === "claude").length,
    },
  };
}

// 判定某文件是否为临时工作流草稿或备份噪音（防止 `design-hms-lite-wf_4922a...` 或 `.bak` 出现在核心速回卡片区）
// Filter out transient workflow scratch files (`*-wf_<hex>*`), backups, and build metadata from Resume Cards
function _isScratchOrBackupFile(filePath) {
  const base = path.basename(filePath || "");
  if (!base || base.startsWith(".")) return true;
  if (/\.bak(\.|$)/i.test(base) || base === "build-meta.json" || base === "package-lock.json") {
    return true;
  }
  if (/-wf_[0-9a-f]{5,}/i.test(base) || /^tmp[_-]/i.test(base)) {
    return true;
  }
  return false;
}

// 中央看板只计算当前项目的变更和继续工作卡片。用量汇总跨项目，项目目录由左侧栏维护。
function buildVisualDashboardSnapshot({
  gitData = {},
  board = {},
  focusedProjectId = "",
  focusedProjectPath = "",
  workspacePath = "",
  baseHome = HOME,
} = {}) {
  const isCI = process.platform === "darwin" || process.platform === "win32";
  // 生成适配当前系统大小写敏感规则的无尾斜杠比对路径
  const toCmp = (p) => (isCI ? normalizePath(p).toLowerCase() : normalizePath(p)).replace(/[\\/]+$/, "");
  // 判断目标路径是否等于或位于指定项目根目录之下
  const isInside = (childPath, rootPath) => {
    const c = toCmp(childPath);
    const r = toCmp(rootPath);
    if (!c || !r) return false;
    return c === r || c.startsWith(r + path.sep);
  };

  const realProjects = (Array.isArray(gitData?.projects) ? gitData.projects : []).filter(
    (p) => p && !p.isVirtual && (!p.path || fs.existsSync(p.path))
  );
  const allSessions = Array.isArray(gitData?.sessions) ? gitData.sessions : [];

  // 两个原生项目可能共用目录。优先按项目 ID 选择，只有缺少有效 ID 时才匹配目录。
  const matchBestProject = (seedPath, id) => {
    const project = id && realProjects.find(p => p.id === id);
    if (project) return project;
    if (!seedPath) return null;
    const containing = realProjects
      .filter((p) => p.path && isInside(seedPath, p.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (containing[0]) return containing[0];
    return realProjects.find((p) => p.path && isInside(p.path, seedPath)) || null;
  };

  // 右侧若打开的是独立对话（CONVERSATIONS，不属于任何文件夹项目），绝不用它的启动目录 cwd 反向锁定项目
  const side = board.sideChat?.belongsToRealProject === false ? null : board.sideChat;
  const focusedProjObj =
    matchBestProject(focusedProjectPath, focusedProjectId) ||
    matchBestProject(side?.projectPath, side?.projectId) ||
    matchBestProject(workspacePath) ||
    realProjects[0] ||
    null;

  const activeProjPath = focusedProjObj
    ? normalizePath(focusedProjObj.path || "")
    : normalizePath(focusedProjectPath || side?.projectPath || workspacePath || "");
  const activeProjName =
    focusedProjObj?.name || projectNameFromPath(activeProjPath) || "Workspace";

  // Exclude nested independent child Projects registered inside an umbrella folder so files never bleed across Projects
  const childProjectRoots = activeProjPath
    ? realProjects
        .map((p) => normalizePath(p.path))
        .filter((pNorm) => pNorm && toCmp(pNorm) !== toCmp(activeProjPath) && isInside(pNorm, activeProjPath))
    : [];
  // 判断文件路径是否属于已被单独拆出为独立子项目的嵌套目录
  const isInsideChildProject = (targetPath) =>
    childProjectRoots.some((childRoot) => isInside(targetPath, childRoot));

  // 当前看板会追加 recentCleanFiles，先复制一层，避免写进共享的 Git 快照。
  const gitRadar = { ...getProjectGitRadar(activeProjPath, { excludedChildRoots: childProjectRoots }) };

  // 严格只收集真正归属于当前聚焦项目的会话（排除仅因启动 cwd 落在该目录下的独立散装对话）
  const projSessions = (
    Array.isArray(focusedProjObj?.sessions)
      ? focusedProjObj.sessions.filter((s) => _isRealProjectSession(s))
      : allSessions.filter(
          (s) =>
            _isRealProjectSession(s) &&
            s?.projectPath &&
            isInside(s.projectPath, activeProjPath) &&
            !isInsideChildProject(s.projectPath)
        )
  )
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  // 组装严格归属当前聚焦项目的顶部 Active 舞台卡片：
  // 第 1 张为该项目当前打开的 Side Chat（若属于该项目）或该项目最新/正在运行的真实会话；
  // 第 2~3 张仅接纳【同一项目内】正在并行运行（running / needs_you）的会话，绝不混入其他项目或独立散装对话。
  const sideKey = board?.sideChat?.key || "";
  const orderedForStage = projSessions.slice().sort((a, b) => {
    const aSide = `${a.harness}:${a.id}` === sideKey ? 1 : 0;
    const bSide = `${b.harness}:${b.id}` === sideKey ? 1 : 0;
    if (aSide !== bSide) return bSide - aSide;
    const aLive = a.activityState === "running" || a.activityState === "needs_you" ? 1 : 0;
    const bLive = b.activityState === "running" || b.activityState === "needs_you" ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const stagePickedSessions = [];
  if (orderedForStage[0]) {
    stagePickedSessions.push(orderedForStage[0]);
    for (const s of orderedForStage.slice(1)) {
      if (stagePickedSessions.length >= 3) break;
      if (s.activityState === "running" || s.activityState === "needs_you") {
        stagePickedSessions.push(s);
      }
    }
  }

  const nowMs = Date.now();
  const SUBAGENT_FRESH_MS = 18 * 3600 * 1000;
  const focusedProjectCards = [];
  for (const s of stagePickedSessions) {
    const mon = buildLiveSessionOrchestration({
      session: s,
      allSessions: [],
      workspacePath: activeProjPath || workspacePath,
      baseHome,
    });
    if (!mon) continue;
    const card = _monToBoardCard(mon);
    const isLive = card.activityState === "running" || card.activityState === "needs_you";
    const keepSubs = isLive || nowMs - (card.updatedAt || 0) <= SUBAGENT_FRESH_MS;
    const isSideMatch = Boolean(sideKey && card.key === sideKey);
    const editedOnly = (card.touchedFiles || []).filter((f) => f.mode === "edited");
    focusedProjectCards.push({
      ...card,
      belongsToRealProject: true,
      projectName: focusedProjObj?.name || card.projectName || activeProjName,
      isSideChat: isSideMatch,
      isFocusedProjLead: !isSideMatch && focusedProjectCards.length === 0,
      latestSummary: isSideMatch ? board?.sideChat?.focusGoal || card.latestSummary : card.latestSummary,
      subagents: keepSubs ? (card.subagents || []).slice(0, 4) : [],
      touchedFiles: isSideMatch && editedOnly.length > 0 ? editedOnly : card.touchedFiles || [],
    });
  }

  const scopedParallelFlow = _buildParallelFlowFromActors(focusedProjectCards, nowMs);

  const candidateMap = new Map();
  // 按最近编辑权重累加收集当前项目值得在看板 `Continue` 区一键速回的核心文档与代码
  const addResumeCandidate = (absPath, weight = 0, touchMode = "") => {
    const np = normalizePath(absPath);
    if (!np || !activeProjPath || !isInside(np, activeProjPath) || isInsideChildProject(np)) return;
    const rel = path.relative(activeProjPath, np).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || isNoiseFilePath(`/project/${rel}`) || _isScratchOrBackupFile(np)) {
      return;
    }
    if (candidateMap.has(np)) {
      const existing = candidateMap.get(np);
      if (weight > existing.weight) existing.weight = weight;
      if (touchMode === "edited") existing.touchMode = "edited";
      return;
    }
    let st;
    try {
      st = fs.statSync(np);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    const openMode = classifyFileOpenMode(np);
    const relDir = path.dirname(rel);
    candidateMap.set(np, {
      path: np,
      name: path.basename(np),
      relPath: rel,
      relDir: relDir === "." ? "" : relDir,
      openMode, // "html" | "markdown" | "pdf" | "code"
      modeLabel:
        openMode === "html"
          ? "Browser Mode"
          : openMode === "markdown"
            ? "Reader Mode"
            : openMode === "pdf"
              ? "PDF Reader"
              : "Code Editor",
      summary: extractEntrySummary(np, false) || "",
      updatedAt: Math.round(st.mtimeMs || 0),
      touchMode: touchMode || "read",
      weight,
    });
  };

  // Seed from project sessions first (highest relevance)
  for (let sIdx = 0; sIdx < Math.min(projSessions.length, 6); sIdx++) {
    const sess = projSessions[sIdx];
    const recencyBonus = Math.max(0, 120 - sIdx * 20);
    for (const f of sess.files || []) {
      if (!f?.path) continue;
      addResumeCandidate(
        f.path,
        recencyBonus + (f.kind === "edited" ? 70 : 30),
        f.kind || "read"
      );
    }
  }

  // Also seed from active Git changes in this project
  for (const gf of gitRadar.files || []) {
    addResumeCandidate(gf.path, 150, "edited");
  }

  // Shallow 2-level landmark scan for flagship `.html` atlases, `README.md` guides, and entrypoints (skipped on broad user dirs like `~/Documents`)
  if (activeProjPath && fs.existsSync(activeProjPath) && !isBroadUserDirectory(activeProjPath)) {
    // 在当前聚焦项目内做轻量浅层扫描，补充 README、网页原型与核心入口文件候选
    const scanDirShallow = (dir, depth) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries.slice(0, 40)) {
        if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "dist") continue;
        const full = path.join(dir, ent.name);
        if (ent.isFile()) {
          const low = ent.name.toLowerCase();
          if (low.endsWith(".html") || low.endsWith(".htm")) {
            addResumeCandidate(full, 115 - depth * 10, "landmark");
          } else if (low === "readme.md" || low.endsWith("overview.md") || low.endsWith("plan.md") || low.endsWith("prd.md")) {
            addResumeCandidate(full, 95 - depth * 10, "landmark");
          } else if (depth <= 1 && /\.(py|js|ts|rs|go)$/.test(low)) {
            addResumeCandidate(full, 45 - depth * 10, "landmark");
          }
        } else if (ent.isDirectory() && depth < 1 && !isInsideChildProject(full)) {
          scanDirShallow(full, depth + 1);
        }
      }
    };
    scanDirShallow(activeProjPath, 0);
  }

  const sortedCandidates = Array.from(candidateMap.values()).sort(
    (a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt
  );

  // Pick up to 4 diverse Resume Cards (at least 1 rich HTML/Markdown doc if present + active source code)
  const resumeCards = [];
  const pickedPaths = new Set();
  const firstRichDoc = sortedCandidates.find(
    (c) => c.openMode === "html" || c.openMode === "markdown" || c.openMode === "pdf"
  );
  if (firstRichDoc) {
    resumeCards.push(firstRichDoc);
    pickedPaths.add(firstRichDoc.path);
  }
  const firstCode = sortedCandidates.find((c) => c.openMode === "code" && !pickedPaths.has(c.path));
  if (firstCode) {
    resumeCards.push(firstCode);
    pickedPaths.add(firstCode.path);
  }
  for (const c of sortedCandidates) {
    if (resumeCards.length >= 4) break;
    if (pickedPaths.has(c.path)) continue;
    pickedPaths.add(c.path);
    resumeCards.push(c);
  }

  gitRadar.recentCleanFiles =
    gitRadar.dirtyCount === 0
      ? sortedCandidates
          .filter((c) => c.touchMode === "edited" || c.openMode === "code" || c.openMode === "markdown" || c.openMode === "html" || c.openMode === "pdf")
          .slice(0, 6)
          .map((c) => {
            const fc = classifyChangeFile(c.path);
            return { ...c, category: fc.category, formatBadge: fc.formatBadge, unit: fc.unit, isRichDoc: Boolean(fc.isRichBinary || fc.isProseText) };
          })
      : [];

  // 非 Git 文件夹（例如纯文案、Word、PPT、PDF、策划案目录）：收集近期改动过的文档/演示/表格/代码文件供变更面板直接检视
  if (gitRadar.hasGit === false && activeProjPath && fs.existsSync(activeProjPath) && !isBroadUserDirectory(activeProjPath)) {
    const localMap = new Map();
    const recordLocalFile = (absPath, stOverride = null, fromSessionEdit = false) => {
      const np = normalizePath(absPath);
      if (!np || !isInside(np, activeProjPath) || isInsideChildProject(np)) return;
      const rel = path.relative(activeProjPath, np).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || isNoiseFilePath(`/project/${rel}`) || _isScratchOrBackupFile(np)) return;
      if (localMap.has(np)) {
        if (fromSessionEdit) localMap.get(np).fromSessionEdit = true;
        return;
      }
      let st = stOverride;
      if (!st) {
        try {
          st = fs.statSync(np);
        } catch {
          return;
        }
      }
      if (!st?.isFile()) return;
      const fc = classifyChangeFile(np);
      const relDir = path.dirname(rel);
      localMap.set(np, {
        path: np,
        name: path.basename(np),
        relPath: rel,
        relDir: relDir === "." ? "" : relDir,
        code: fromSessionEdit ? "M" : "E",
        added: 0,
        deleted: 0,
        category: fc.category,
        formatBadge: fc.formatBadge,
        subKind: fc.subKind,
        unit: fc.unit,
        isRichDoc: Boolean(fc.isRichBinary || fc.isProseText),
        updatedAt: Math.round(st.mtimeMs || 0),
        size: Number(st.size) || 0,
        fromSessionEdit,
        repoRoot: "",
        summary: "",
      });
    };

    for (const c of sortedCandidates) {
      if (c.touchMode === "edited") recordLocalFile(c.path, null, true);
    }
    const scanLocalRecent = (dir, depth = 0) => {
      if (depth > 2 || localMap.size >= 48) return;
      let ents;
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents.slice(0, 60)) {
        if (localMap.size >= 48) break;
        if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "dist" || ent.name === "build") continue;
        const full = path.join(dir, ent.name);
        if (ent.isFile()) {
          recordLocalFile(full, null, false);
        } else if (ent.isDirectory() && depth < 2 && !isInsideChildProject(full)) {
          scanLocalRecent(full, depth + 1);
        }
      }
    };
    scanLocalRecent(activeProjPath, 0);

    gitRadar.localFiles = Array.from(localMap.values())
      .sort((a, b) => (b.fromSessionEdit ? 1 : 0) - (a.fromSessionEdit ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 24);
  }

  // 3. 三家模型近七天用量、速度和缓存命中率。
  const tokSummary = summarizeTokenTelemetry(allSessions);
  const weekH = tokSummary.weekByHarness || { antigravity: 0, codex: 0, claude: 0 };
  const weekTokSum = (weekH.antigravity || 0) + (weekH.codex || 0) + (weekH.claude || 0);
  const byH = weekTokSum > 0 ? weekH : tokSummary.byHarness || { antigravity: 0, codex: 0, claude: 0 };
  const rawTokSum = (byH.antigravity || 0) + (byH.codex || 0) + (byH.claude || 0);
  const sessByH = board?.countsByHarness || { antigravity: 0, codex: 0, claude: 0 };
  const sessSum = (sessByH.antigravity || 0) + (sessByH.codex || 0) + (sessByH.claude || 0);

  // 将三家模型的 Token 用量换算为总和严格等于 100% 的整数百分比三元组
  const normalizePctTriplet = (src, total) => {
    if (!total || total <= 0) return { antigravity: 0, codex: 0, claude: 0 };
    const out = {
      antigravity: Math.round(((src.antigravity || 0) / total) * 100),
      codex: Math.round(((src.codex || 0) / total) * 100),
      claude: Math.round(((src.claude || 0) / total) * 100),
    };
    const sum = out.antigravity + out.codex + out.claude;
    if (sum !== 100 && sum > 0) {
      const topKey = ["antigravity", "codex", "claude"].sort((a, b) => (src[b] || 0) - (src[a] || 0))[0];
      out[topKey] = Math.max(0, out[topKey] + (100 - sum));
    }
    return out;
  };

  const shares =
    rawTokSum > 0
      ? normalizePctTriplet(byH, rawTokSum)
      : normalizePctTriplet(sessByH, sessSum);

  let peakTokPerSec = 0;
  let cacheSum = 0;
  let cacheCnt = 0;
  for (const s of allSessions) {
    const tps = Number(s?.telemetry?.tokensPerSec) || 0;
    if (tps > peakTokPerSec) peakTokPerSec = tps;
    if (typeof s?.telemetry?.cacheHitPct === "number") {
      cacheSum += s.telemetry.cacheHitPct;
      cacheCnt += 1;
    }
  }

  return {
    focusedProject: {
      id: focusedProjObj?.id || "",
      name: activeProjName,
      path: activeProjPath,
      branch: gitRadar.branch || focusedProjObj?.git?.branch || "",
      dirtyCount: gitRadar.dirtyCount,
      sessionCount: projSessions.length,
    },
    focusedProjectCards,
    parallelFlow: scopedParallelFlow,
    gitRadar,
    resumeCards,
    computePulse: {
      todayLabel: tokSummary.todayLabel,
      weekLabel: tokSummary.weekLabel,
      totalLabel: tokSummary.totalLabel,
      shares,
      countsByHarness: sessByH,
      peakTokPerSec: peakTokPerSec > 0 ? Math.round(peakTokPerSec) : null,
      avgCacheHitPct: cacheCnt > 0 ? Math.round(cacheSum / cacheCnt) : null,
    },
  };
}

module.exports = {
  sanitizeHumanSessionTitle,
  cleanUserPrompt,
  cleanCommandLabel,
  unwrapJsonArg,
  matchesWorkspacePath,
  resolveFocusedSession,
  discoverMemoryNodes,
  buildLiveSessionOrchestration,
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
};
