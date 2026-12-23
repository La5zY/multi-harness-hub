#!/usr/bin/env node
/**
 * [ZH] 脱离 IDE 生命周期的独立后台对话轮次守护器与磁盘实时流日志（Zero-Drop Detached Turn Supervisor）
 * - 核心目标：无论用户重启 Orca（⌘Q -> 重开）、重载窗口（⌘R）、热更新 Multi-Harness Hub 插件或重启网关守护进程，
 *   所有正在运行的 Antigravity / Codex / Claude 对话轮次均在独立 POSIX 会话（`setsid` / `detached: true, stdio: "ignore"`）中
 *   由系统级 Node 持续无损运行，绝不因宿主退出触发 `SIGTERM` / `SIGHUP` / `EPIPE` 中断；
 * - 实时流日志：每 ~55ms 将最新思维链（`thoughts`）、工具调用（`tools`）、计划步骤（`checklist`）与回复正文原子写入
 *   `~/.multi-harness-hub/live-turns/<requestId>.state.json`，并在轮次完成时（即使此时 Orca 完全关闭）自动落盘伴随轮次、
 *   结算持久化指令队列并清理运行态锁；界面重连后 0ms 自动重挂实时流。
 *
 * [EN] IDE-Independent Detached Turn Supervisor & Disk-Backed Real-Time Stream Journal.
 * Decouples in-flight CLI turns (`agy`, `codex`, `claude`) from Orca/VS Code worker process lifetimes via
 * standalone system Node + `detached: true` (`setsid`) + `stdio: "ignore"`, persisting live stream snapshots
 * atomically to `~/.multi-harness-hub/live-turns/` for seamless re-attachment across restarts, updates, and UI reloads.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { atomicWriteTextSync } = require("../../src/core/fileStore");
const { readFileTailUtf8 } = require("../../src/core/fileChangeCache");
const { isPidAlive, findBinary } = require("../../src/core/cliProcesses");
const { HOME } = require("../../src/core/workspacePaths");
const rustBridge = require("../../src/core/rustBridge");

function resolveStandaloneNodeExecutable() {
  const isIdeHelperBin = (p) => /Visual Studio Code|Code Helper|Cursor\.app|Windsurf\.app|Orca\.app/i.test(String(p || ""));
  const found = findBinary("node");
  if (found && fs.existsSync(found) && !isIdeHelperBin(found)) return found;
  if (process.platform !== "win32") {
    for (const sysCand of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
      if (fs.existsSync(sysCand)) return sysCand;
    }
  }
  return found || process.execPath || "node";
}
const { setInspectorLiveRunState } = require("../../src/core/companionTurnsStore");
const { completeQueuedPrompt } = require("../../src/core/promptQueueStore");
const {
  extractTurnsFromAntigravitySqliteDb,
  extractRecentConversationTurns,
  appendInspectorCompanionTurn,
} = require("./orcaSessionHistory");

const STREAM_EDIT_TOOL_RE =
  /^(?:edit_file|write_file|multi_replace_file_content|replace_file_content|create_file|apply_patch|str_replace_editor|str_replace_based_edit_tool|file_change|edit|write|notebookedit)$/i;

const DEFAULT_MAX_TURN_WALL_MS = 2 * 60 * 60 * 1000;
const RECENT_DONE_RETENTION_MS = 3 * 60 * 1000;
const STARTUP_PID_GRACE_MS = 3500;

function sanitizeTurnId(rawId) {
  return String(rawId || "turn")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);
}

function resolveLiveTurnsDir(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "live-turns");
}

function resolveLiveTurnJobPath(requestId, baseHome = HOME) {
  return path.join(resolveLiveTurnsDir(baseHome), `${sanitizeTurnId(requestId)}.job.json`);
}

function resolveLiveTurnStatePath(requestId, baseHome = HOME) {
  return path.join(resolveLiveTurnsDir(baseHome), `${sanitizeTurnId(requestId)}.state.json`);
}

function resolveLiveTurnAbortPath(requestId, baseHome = HOME) {
  return path.join(resolveLiveTurnsDir(baseHome), `${sanitizeTurnId(requestId)}.abort`);
}

function writeJsonFileAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteTextSync(filePath, JSON.stringify(obj) + "\n", {
    defaultMode: 0o600,
    preserveExistingMode: false,
  });
}

function estimateStreamToolDiffDelta(toolName, params) {
  let added = 0;
  let deleted = 0;
  if (!params || typeof params !== "object") return { added, deleted };
  const countPair = (oldText, newText) => {
    const oldS = typeof oldText === "string" ? oldText : "";
    const newS = typeof newText === "string" ? newText : "";
    if (!oldS && !newS) return;
    const oldL = oldS ? oldS.split(/\r?\n/) : [];
    const newL = newS ? newS.split(/\r?\n/) : [];
    let pre = 0;
    const minLen = Math.min(oldL.length, newL.length);
    while (pre < minLen && oldL[pre] === newL[pre]) pre += 1;
    let suf = 0;
    while (suf < minLen - pre && oldL[oldL.length - 1 - suf] === newL[newL.length - 1 - suf]) suf += 1;
    deleted += Math.max(0, oldL.length - pre - suf);
    added += Math.max(0, newL.length - pre - suf);
  };
  if (/^(?:write_file|create_file|write)$/i.test(toolName)) {
    const c = params.Content ?? params.content ?? "";
    if (typeof c === "string" && c.length > 0) added += c.split(/\r?\n/).length;
    return { added, deleted };
  }
  if (Array.isArray(params.Edits)) {
    for (const ed of params.Edits) {
      if (ed && typeof ed === "object") countPair(ed.Target ?? ed.old_string, ed.Replacement ?? ed.new_string);
    }
  } else if (
    typeof (params.Target ?? params.old_string) === "string" ||
    typeof (params.Replacement ?? params.new_string) === "string"
  ) {
    countPair(params.Target ?? params.old_string ?? "", params.Replacement ?? params.new_string ?? "");
  }
  return { added, deleted };
}

/**
 * [ZH] 解析三家 CLI（Antigravity `agy` / OpenAI `codex` / Anthropic `claude`）的流式 NDJSON 输出行
 * [EN] Unified NDJSON stream line parser across Antigravity, Codex, and Claude CLI protocols
 */
function parseCliStreamNdjsonLine(line, acc) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return false;
  if (!trimmed.startsWith("{")) {
    if (!/^(?:⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|\s*$)/.test(trimmed)) {
      acc.plainLines.push(trimmed);
    }
    return true;
  }
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!obj || typeof obj !== "object") return false;
  if (obj.type === "stream_event" && obj.event && typeof obj.event === "object") {
    if (typeof obj.session_id === "string" && obj.session_id && !acc.spawnedConversationId) {
      acc.spawnedConversationId = obj.session_id;
    }
    obj = obj.event;
  }

  const addThought = (txt) => {
    const clean = String(txt || "").trim();
    if (!clean) return;
    if (acc.thoughts[acc.thoughts.length - 1] !== clean) acc.thoughts.push(clean);
  };
  const appendThoughtDelta = (delta) => {
    const s = String(delta || "");
    if (!s) return;
    if (acc.thoughts.length === 0) acc.thoughts.push(s);
    else acc.thoughts[acc.thoughts.length - 1] += s;
  };
  const addTool = (name, detail = "", filePath = "", rawParams = null) => {
    const nm = String(name || "").trim();
    if (!nm) return;
    if (nm === "update_steps" && rawParams && Array.isArray(rawParams.steps)) {
      acc.checklist = rawParams.steps
        .filter((s) => s && typeof s.title === "string" && s.title.trim())
        .map((s) => ({
          title: s.title.trim(),
          status: String(s.status || "pending").trim(),
        }));
      return;
    }
    if (nm === "update_focus" && rawParams && typeof rawParams.focus === "string" && rawParams.focus.trim()) {
      acc.focus = rawParams.focus.trim().slice(0, 140);
    }
    const cleanFp = typeof filePath === "string" && filePath.trim().startsWith("/") ? filePath.trim() : "";
    const cleanDetail = detail
      ? String(detail).trim().slice(0, 80)
      : cleanFp
        ? path.basename(cleanFp).slice(0, 80)
        : "";
    const key = `${nm}::${cleanDetail}::${cleanFp}`;
    if (!acc.toolKeys.has(key)) {
      acc.toolKeys.add(key);
      const rec = { name: nm };
      if (cleanDetail) rec.detail = cleanDetail;
      if (cleanFp) rec.filePath = cleanFp;
      if (STREAM_EDIT_TOOL_RE.test(nm)) {
        rec.isEdit = true;
        const delta = estimateStreamToolDiffDelta(nm, rawParams);
        if (delta.added > 0) rec.added = delta.added;
        if (delta.deleted > 0) rec.deleted = delta.deleted;
      }
      acc.tools.push(rec);
    }
  };

  if (typeof obj.conversation_id === "string" && obj.conversation_id) {
    acc.spawnedConversationId = obj.conversation_id;
  } else if (typeof obj.thread_id === "string" && obj.thread_id) {
    acc.spawnedConversationId = obj.thread_id;
  } else if (typeof obj.session_id === "string" && obj.session_id) {
    acc.spawnedConversationId = obj.session_id;
  }

  // 0) Antigravity CLI (`agy --output-format stream-json`)
  if (typeof obj.event === "string") {
    if (obj.event === "init") {
      if (obj.conversation_id) acc.spawnedConversationId = obj.conversation_id;
      return false;
    }
    if (obj.event === "step_update" && obj.step_update && typeof obj.step_update === "object") {
      const su = obj.step_update;
      if (su.conversation_id) acc.spawnedConversationId = su.conversation_id;
      let touched = false;
      if (typeof su.thinking_delta === "string" && su.thinking_delta) {
        appendThoughtDelta(su.thinking_delta);
        touched = true;
      } else if (typeof su.thinking === "string" && su.thinking.trim()) {
        addThought(su.thinking);
        touched = true;
      } else if (typeof su.thought === "string" && su.thought.trim()) {
        addThought(su.thought);
        touched = true;
      } else if (typeof su.planner_response?.thinking === "string" && su.planner_response.thinking.trim()) {
        addThought(su.planner_response.thinking);
        touched = true;
      } else if (typeof su.thought_summary === "string" && su.thought_summary.trim()) {
        addThought(su.thought_summary);
        touched = true;
      } else if (typeof su.reasoning === "string" && su.reasoning.trim()) {
        addThought(su.reasoning);
        touched = true;
      }
      const stType = String(su.step_type || "").toLowerCase();
      if (stType === "thinking" && typeof su.content === "string" && su.content.trim() && !su.text_delta) {
        addThought(su.content);
        touched = true;
      }
      const toolName = su.tool_name || su.tool_info?.name || su.name || "";
      if (toolName) {
        const params = su.tool_info?.parameters || su.tool_args || {};
        const rawFp =
          params.Path || params.file_path || params.TargetFile || params.DirectoryPath || params.path || "";
        const fpStr = typeof rawFp === "string" && rawFp.startsWith("/") ? rawFp : "";
        const detailStr = fpStr
          ? path.basename(fpStr)
          : params.toolSummary || params.CommandLine || params.query || su.summary || "";
        addTool(toolName, detailStr, fpStr, params);
        touched = true;
      }
      if (Array.isArray(su.tool_calls)) {
        for (const tc of su.tool_calls) {
          const tcFp = tc?.args?.Path || tc?.args?.file_path || "";
          addTool(
            tc?.name,
            tcFp && String(tcFp).startsWith("/") ? path.basename(String(tcFp)) : tc?.args?.toolSummary || "",
            tcFp,
            tc?.args || null
          );
          touched = true;
        }
      }
      if (
        stType &&
        !["user_input", "agent_response", "thinking", "planner_response", "checkpoint", "system_message"].includes(stType) &&
        !toolName
      ) {
        addTool(stType, su.summary || "");
        touched = true;
      }
      if (typeof su.text_delta === "string" && su.text_delta) {
        acc.streamedText += su.text_delta;
        touched = true;
      } else if (stType === "agent_response" && typeof su.content === "string" && su.content.trim()) {
        acc.finalText = su.content.trim();
        touched = true;
      }
      return touched;
    }
    if (obj.event === "result" && obj.result && typeof obj.result === "object") {
      const res = obj.result;
      if (res.conversation_id) acc.spawnedConversationId = res.conversation_id;
      if (typeof res.response === "string" && res.response.trim()) {
        acc.finalText = res.response.trim();
      }
      if ((res.status === "ERROR" || res.error) && res.error) {
        acc.errorMessages.push(String(res.error));
      }
      return true;
    }
  }

  // 1) Claude / Antigravity streaming content_block deltas
  if (obj.type === "content_block_start" && obj.content_block?.type === "thinking") {
    acc._newThinkingBlockPending = true;
    if (typeof obj.content_block.thinking === "string" && obj.content_block.thinking.trim()) {
      addThought(obj.content_block.thinking);
      acc._newThinkingBlockPending = false;
    }
    return true;
  }
  if (
    obj.type === "content_block_delta" ||
    obj.type === "thinking_delta" ||
    obj.type === "text_delta" ||
    (obj.delta &&
      typeof obj.delta === "object" &&
      (typeof obj.delta.text === "string" || typeof obj.delta.thinking === "string"))
  ) {
    const d = obj.delta || obj;
    const appendOrStartThought = (chunk) => {
      if (acc._newThinkingBlockPending) {
        acc._newThinkingBlockPending = false;
        const s = String(chunk || "");
        if (s) acc.thoughts.push(s);
        return;
      }
      appendThoughtDelta(chunk);
    };
    if (d.type === "thinking_delta" && d.thinking) appendOrStartThought(d.thinking);
    else if (d.type === "text_delta" && d.text) acc.streamedText += String(d.text);
    else if (typeof d.text === "string") acc.streamedText += d.text;
    else if (typeof d.thinking === "string") appendOrStartThought(d.thinking);
    return true;
  }
  if (obj.type === "tool_use" || (obj.type === "content_block_start" && obj.content_block?.type === "tool_use")) {
    const tb = obj.content_block || obj;
    const rawFp = tb.input?.Path || tb.input?.file_path || tb.input?.path || "";
    const fpStr = typeof rawFp === "string" && rawFp.startsWith("/") ? rawFp : "";
    addTool(tb.name, fpStr ? path.basename(fpStr) : tb.input?.command || "", fpStr, tb.input || null);
    return true;
  }

  // 2) Antigravity PLANNER_RESPONSE
  if (obj.type === "PLANNER_RESPONSE") {
    if (obj.thinking || obj.thought) addThought(obj.thinking || obj.thought);
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const rawFp = tc?.args?.Path || tc?.args?.file_path || "";
        const fpStr = typeof rawFp === "string" && rawFp.startsWith("/") ? rawFp : "";
        addTool(tc?.name, fpStr ? path.basename(fpStr) : tc?.args?.toolSummary || "", fpStr, tc?.args || null);
      }
    }
    if (typeof obj.content === "string" && obj.content.trim()) {
      acc.finalText = obj.content.trim();
    }
    return true;
  }

  // 3) Claude stream-json assistant / result records
  if ((obj.type === "assistant" || obj.message?.role === "assistant") && Array.isArray(obj.message?.content)) {
    if (obj.is_api_error_message || obj.error) {
      const errTxt = obj.message.content.map((b) => b?.text || "").join(" ").trim() || String(obj.error || "API error");
      acc.errorMessages.push(errTxt);
      acc.turnFailed = true;
      return true;
    }
    const textParts = [];
    for (const blk of obj.message.content) {
      if (!blk) continue;
      if (blk.type === "thinking" && blk.thinking) addThought(blk.thinking);
      else if (blk.type === "tool_use" && blk.name) {
        const rawFp = blk.input?.file_path || blk.input?.path || "";
        const fpStr = typeof rawFp === "string" && rawFp.startsWith("/") ? rawFp : "";
        addTool(blk.name, fpStr ? path.basename(fpStr) : blk.input?.command || "", fpStr);
      } else if (blk.type === "text" && blk.text) {
        textParts.push(String(blk.text));
      }
    }
    if (textParts.length > 0) acc.finalText = textParts.join("\n\n").trim();
    return true;
  }
  if (obj.type === "result") {
    if (obj.is_error || (typeof obj.subtype === "string" && obj.subtype.startsWith("error"))) {
      const errTxt =
        typeof obj.result === "string" && obj.result.trim() ? obj.result.trim() : String(obj.error || "Agent execution error");
      acc.errorMessages.push(errTxt);
      acc.turnFailed = true;
      return true;
    }
    if (typeof obj.result === "string" && obj.result.trim()) {
      acc.finalText = obj.result.trim();
      return true;
    }
  }

  // 4) Codex exec --json events
  if ((obj.type === "item.completed" || obj.type === "item.updated" || obj.type === "item.started") && obj.item) {
    const it = obj.item;
    const itType = String(it.type || "").toLowerCase();
    if (itType === "error") {
      if (it.severity !== "warning" && (it.message || it.error)) {
        acc.errorMessages.push(String(it.message || it.error?.message || it.error));
      }
      return false;
    }
    if (itType === "reasoning") {
      const sumArr = Array.isArray(it.summary)
        ? it.summary
        : Array.isArray(it.summary_text)
          ? it.summary_text
          : Array.isArray(it.raw_content)
            ? it.raw_content
            : null;
      if (sumArr) {
        for (const s of sumArr) {
          const st = typeof s === "string" ? s : typeof s?.text === "string" ? s.text : "";
          if (st) addThought(st);
        }
      } else if (it.text) {
        addThought(it.text);
      }
    } else if (itType === "agent_message" || itType === "agentmessage") {
      if (typeof it.text === "string" && it.text.trim()) {
        acc.finalText = it.text.trim();
      } else if (Array.isArray(it.content)) {
        const joined = it.content
          .map((c) => (typeof c === "string" ? c : c?.text || ""))
          .filter(Boolean)
          .join("\n")
          .trim();
        if (joined) acc.finalText = joined;
      }
    } else if (itType === "command_execution" || itType === "commandexecution") {
      const cmdStr = Array.isArray(it.command) ? it.command[2] || it.command.join(" ") : it.command;
      if (cmdStr) addTool("shell", String(cmdStr));
    } else if (itType === "file_change" || itType === "filechange") {
      const fp = Array.isArray(it.changes) ? it.changes[0]?.path || "" : it.path || "";
      addTool("file_change", fp ? path.basename(fp) : "", fp && String(fp).startsWith("/") ? fp : "");
    } else if (itType === "mcp_tool_call" && it.tool) {
      addTool(it.tool, it.server || "");
    }
    return true;
  }
  if (obj.type === "turn.failed") {
    acc.turnFailed = true;
    const errMsg = typeof obj.error === "string" ? obj.error : obj.error?.message || obj.message || "";
    if (errMsg) acc.errorMessages.push(String(errMsg));
    return true;
  }
  if (obj.msg && typeof obj.msg === "object") {
    if (obj.msg.type === "agent_reasoning" && obj.msg.text) addThought(obj.msg.text);
    else if (obj.msg.type === "agent_message" && obj.msg.message) acc.finalText = String(obj.msg.message).trim();
    return true;
  }
  if (typeof obj.content === "string" && (obj.role === "assistant" || obj.type === "message")) {
    acc.finalText = obj.content.trim();
    return true;
  }
  if (obj.type === "error" || obj.error) {
    const errMsg = typeof obj.error === "string" ? obj.error : obj.error?.message || obj.message || "";
    if (errMsg) acc.errorMessages.push(String(errMsg));
  }
  return true;
}

/**
 * [ZH] 读取单条后台轮次状态并在进程已异常消亡时自动自愈状态（防止残留僵尸运行态）
 * [EN] Read a detached turn state record and auto-heal if its OS supervisor & child PIDs have terminated
 */
function readLiveTurnState(requestId, baseHome = HOME) {
  if (!requestId) return null;
  const nativeHit = rustBridge.readLiveTurnStateNative(requestId, baseHome);
  if (nativeHit !== undefined) return nativeHit;
  const fp = resolveLiveTurnStatePath(requestId, baseHome);
  if (!fs.existsSync(fp)) return null;
  try {
    const st = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (!st || typeof st !== "object" || !st.requestId) return null;
    if (st.running) {
      const now = Date.now();
      const supAlive = Number(st.supervisorPid) > 1 && isPidAlive(Number(st.supervisorPid));
      const childAlive = Number(st.childPid) > 1 && isPidAlive(Number(st.childPid));
      const abortFp = resolveLiveTurnAbortPath(st.requestId, baseHome);
      const wasAborted = fs.existsSync(abortFp);
      const everHadPid = Number(st.supervisorPid) > 1 || Number(st.childPid) > 1;
      const withinStartupGrace = !everHadPid && !wasAborted && now - (Number(st.startedAtMs) || 0) < STARTUP_PID_GRACE_MS;
      if (!supAlive && !childAlive && !withinStartupGrace) {
        const hasBody = Boolean(st.snapshot?.body && String(st.snapshot.body).trim());
        const healedPhase = wasAborted ? "aborted" : hasBody ? "done" : "error";
        const healedSnap = {
          ...(st.snapshot || {}),
          phase: healedPhase,
          ...(healedPhase === "error"
            ? { error: st.snapshot?.error || "Background turn process exited unexpectedly." }
            : {}),
        };
        if (wasAborted) unlinkQuiet(abortFp);
        const healed = {
          ...st,
          running: false,
          phase: healedPhase,
          finishedAtMs: now,
          updatedAtMs: now,
          seq: (Number(st.seq) || 1) + 1,
          snapshot: healedSnap,
        };
        try {
          writeJsonFileAtomic(fp, healed);
          if (st.sourceHarness && st.sessionId) {
            setInspectorLiveRunState(st.sourceHarness, st.sessionId, null, baseHome);
          }
        } catch {}
        return healed;
      }
    }
    return st;
  } catch {
    return null;
  }
}

function unlinkQuiet(p) {
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}

/**
 * [ZH] 枚举本机所有活跃及近期完成的后台独立对话轮次，同时自动清理过期状态文件
 * [EN] List all active and recently completed detached turn states and prune expired artifacts
 */
function listLiveTurnStates(baseHome = HOME, { includeRecentDoneMs = RECENT_DONE_RETENTION_MS } = {}) {
  const nativeList = rustBridge.listLiveTurnStatesNative(baseHome, includeRecentDoneMs);
  if (Array.isArray(nativeList)) return nativeList;
  const dir = resolveLiveTurnsDir(baseHome);
  if (!fs.existsSync(dir)) return [];
  const now = Date.now();
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!name.endsWith(".state.json")) continue;
    const reqId = name.slice(0, -".state.json".length);
    const st = readLiveTurnState(reqId, baseHome);
    if (!st) continue;
    if (!st.running) {
      const doneAge = now - (Number(st.finishedAtMs || st.updatedAtMs) || 0);
      if (doneAge > Math.max(includeRecentDoneMs, RECENT_DONE_RETENTION_MS)) {
        unlinkQuiet(path.join(dir, name));
        unlinkQuiet(resolveLiveTurnJobPath(st.requestId, baseHome));
        unlinkQuiet(resolveLiveTurnAbortPath(st.requestId, baseHome));
        continue;
      }
      if (doneAge > includeRecentDoneMs) continue;
    }
    out.push(st);
  }
  out.sort((a, b) => (Number(a.startedAtMs) || 0) - (Number(b.startedAtMs) || 0));
  return out;
}

/**
 * [ZH] 按 `requestId` 或 `sessionKey` 查找正在运行（或刚结束）的实时流快照，支持跨重启无缝重挂
 * [EN] Find live or just-finished turn state by `requestId` or `sessionKey` for seamless UI re-attachment
 */
function findLiveTurnState({ requestId = "", sessionKey = "", baseHome = HOME } = {}) {
  const nativeFound = rustBridge.findLiveTurnStateNative({ requestId, sessionKey, baseHome });
  if (nativeFound !== undefined) return nativeFound;
  if (requestId) {
    const direct = readLiveTurnState(requestId, baseHome);
    if (direct) return direct;
  }
  if (!sessionKey) return null;
  const states = listLiveTurnStates(baseHome, { includeRecentDoneMs: 18_000 });
  const runningForSession = states.filter((s) => s.running && s.sessionKey === sessionKey);
  if (runningForSession.length > 0) {
    return runningForSession[runningForSession.length - 1];
  }
  const justFinished = states.filter((s) => !s.running && s.sessionKey === sessionKey);
  if (justFinished.length > 0) {
    return justFinished[justFinished.length - 1];
  }
  return null;
}

/**
 * [ZH] 仅在用户显式点击「停止（■）」时终止指定后台轮次（绝不在 Orca 重启或插件热更新时自动调用）
 * [EN] Explicitly abort a detached turn when the user clicks Stop (`■`)
 */
function abortDetachedTurn({ requestId = "", sessionKey = "", baseHome = HOME, socketPath = "" } = {}) {
  const rustAbort = rustBridge.abortDetachedTurnInRust({ requestId, sessionKey, baseHome, socketPath });
  const all = listLiveTurnStates(baseHome, { includeRecentDoneMs: 5000 });
  const targets = all.filter(
    (s) => s.running && ((requestId && s.requestId === requestId) || (sessionKey && s.sessionKey === sessionKey))
  );
  let abortedCount = Number(rustAbort?.abortedCount) || 0;
  for (const st of targets) {
    abortedCount = Math.max(abortedCount, 1);
    try {
      writeJsonFileAtomic(resolveLiveTurnAbortPath(st.requestId, baseHome), { abortedAt: Date.now() });
    } catch {}
    const isRustSupervisor =
      Boolean(st.supervisorSharedDaemon) || String(st.supervisorEngine || "").startsWith("rust-");
    const supPid = Number(st.supervisorPid) || 0;
    const childPid = Number(st.childPid) || 0;
    // 严禁向 Rust 督导引擎（`rust-daemon` 或 `rust-standalone`）直接发送无捕获 SIGTERM（其通过 `.abort` 标记与子进程组信号在 <40ms 内自行落盘 `aborted` 并退出）
    if (!isRustSupervisor && supPid > 1 && isPidAlive(supPid)) {
      try {
        process.kill(supPid, "SIGTERM");
      } catch {}
    }
    if (childPid > 1 && isPidAlive(childPid)) {
      try {
        if (process.platform !== "win32") process.kill(-childPid, "SIGTERM");
        else process.kill(childPid, "SIGTERM");
      } catch {
        try {
          process.kill(childPid, "SIGTERM");
        } catch {}
      }
    }
    if (st.sourceHarness && st.sessionId) {
      try {
        setInspectorLiveRunState(st.sourceHarness, st.sessionId, null, baseHome);
      } catch {}
    }
  }
  return { ok: true, abortedCount };
}

/**
 * [ZH] 启动完全脱离宿主生命周期的后台轮次督导（首选 ~5.6MB 常驻 Rust `mhh-core` 守护线程，0 额外 V8 进程；无原生二进制平台自动回退 Node）
 * [EN] Launch an IDE-independent detached turn supervisor (primary: resident Rust `mhh-core` daemon thread with 0 extra V8 processes; automatic Node fallback)
 */
function spawnDetachedTurnSupervisor({
  jobSpec,
  workerScriptPath,
  baseHome = HOME,
  socketPath = "",
  allowDaemonInTest = false,
}) {
  const requestId = String(jobSpec.requestId || "");
  if (!requestId) return { ok: false, error: "Missing requestId for detached turn" };
  const effectiveWorkerScript =
    workerScriptPath && fs.existsSync(workerScriptPath) ? workerScriptPath : __filename;

  const jobPath = resolveLiveTurnJobPath(requestId, baseHome);
  const statePath = resolveLiveTurnStatePath(requestId, baseHome);
  unlinkQuiet(resolveLiveTurnAbortPath(requestId, baseHome));

  const now = Date.now();
  const initialSnapshot = {
    requestId,
    sessionKey: jobSpec.sessionKey || "",
    phase: "started",
    targetHarness: jobSpec.targetHarness,
    modelLabel: jobSpec.spec?.modelLabel || "",
    cliModelId: jobSpec.spec?.cliModelId || "",
    thinkingEffort: jobSpec.spec?.thinkingEffort || "",
    fastMode: Boolean(jobSpec.spec?.fastMode),
    userBody: String(jobSpec.userBody || ""),
    userTimestamp: String(jobSpec.userSubmittedIso || new Date(now).toISOString()),
    thoughts: [],
    tools: [],
    checklist: [],
    focus: "",
    body: "",
  };
  const initialState = {
    version: 1,
    mode: jobSpec.mode || "inspectorTurn",
    requestId,
    sessionKey: jobSpec.sessionKey || "",
    sourceHarness: jobSpec.sourceHarness || "",
    sessionId: jobSpec.sessionId || "",
    targetHarness: jobSpec.targetHarness || "",
    supervisorPid: 0,
    childPid: 0,
    phase: "started",
    running: true,
    seq: 1,
    startedAtMs: Number(jobSpec.turnStartedAtMs) || now,
    updatedAtMs: now,
    snapshot: initialSnapshot,
  };

  writeJsonFileAtomic(jobPath, { ...jobSpec, baseHome });
  writeJsonFileAtomic(statePath, initialState);

  // 首选路径：交由常驻 Rust `mhh-core` 原生线程督导（节省 ~75MB/轮 V8 进程内存，启动延迟 <0.25ms）
  const rustStarted = rustBridge.startDetachedTurnInRust({
    jobPath,
    baseHome,
    socketPath,
    allowDaemonInTest,
  });
  if (rustStarted && rustStarted.ok) {
    const rPid = Number(rustStarted.supervisorPid) || 0;
    const bootedRustState =
      rustStarted.state && typeof rustStarted.state === "object"
        ? rustStarted.state
        : {
            ...initialState,
            supervisorEngine: rustStarted.supervisorEngine || "rust-standalone",
            supervisorSharedDaemon: Boolean(rustStarted.supervisorSharedDaemon),
            supervisorPid: rPid,
            updatedAtMs: Date.now(),
          };
    if (!rustStarted.state) {
      writeJsonFileAtomic(statePath, bootedRustState);
      if (jobSpec.mode !== "parallelFork" && jobSpec.sourceHarness && jobSpec.sessionId && rPid > 1) {
        setInspectorLiveRunState(
          jobSpec.sourceHarness,
          jobSpec.sessionId,
          {
            requestId,
            ownerPid: rPid,
            targetHarness: jobSpec.targetHarness,
            modelLabel: jobSpec.spec?.modelLabel || "",
            userBody: String(jobSpec.userBody || "").slice(0, 360),
            startedAtMs: initialState.startedAtMs,
          },
          baseHome
        );
      }
    }
    return {
      ok: true,
      supervisorEngine: rustStarted.supervisorEngine || "rust-daemon",
      supervisorPid: rPid,
      state: bootedRustState,
    };
  }

  const nodeBin = resolveStandaloneNodeExecutable();
  const isElectronBin = !/^node(?:\.exe)?$/i.test(path.basename(nodeBin));
  const spawnEnv = { ...(jobSpec.env || process.env) };
  if (isElectronBin) spawnEnv.ELECTRON_RUN_AS_NODE = "1";
  else delete spawnEnv.ELECTRON_RUN_AS_NODE;

  let sup;
  try {
    sup = spawn(nodeBin, ["--no-warnings", effectiveWorkerScript, "--turn-worker", jobPath], {
      cwd: jobSpec.cwd || process.cwd(),
      env: spawnEnv,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    sup.unref();
  } catch (err) {
    const errMsg = err?.message || String(err);
    unlinkQuiet(jobPath);
    writeJsonFileAtomic(statePath, {
      ...initialState,
      running: false,
      phase: "error",
      finishedAtMs: Date.now(),
      updatedAtMs: Date.now(),
      seq: 2,
      snapshot: { ...initialSnapshot, phase: "error", error: errMsg },
    });
    return { ok: false, error: errMsg };
  }

  const supPid = Number(sup?.pid) || 0;
  const bootedState = {
    ...initialState,
    supervisorPid: supPid,
    updatedAtMs: Date.now(),
  };
  writeJsonFileAtomic(statePath, bootedState);
  if (jobSpec.mode !== "parallelFork" && jobSpec.sourceHarness && jobSpec.sessionId && supPid > 1) {
    setInspectorLiveRunState(
      jobSpec.sourceHarness,
      jobSpec.sessionId,
      {
        requestId,
        ownerPid: supPid,
        targetHarness: jobSpec.targetHarness,
        modelLabel: jobSpec.spec?.modelLabel || "",
        userBody: String(jobSpec.userBody || "").slice(0, 360),
        startedAtMs: initialState.startedAtMs,
      },
      baseHome
    );
  }

  return {
    ok: true,
    supervisorPid: supPid,
    state: bootedState,
  };
}

const _launchedTurnWorkerJobs = new Set();

/**
 * [ZH] 独立后台守护子进程主执行体（脱离任何 IDE 父进程独立运行直至本轮回复完整落盘，带单进程幂等锁防止重复拉起）
 * [EN] Standalone detached worker process execution body (idempotency-guarded against duplicate invocation)
 */
function runDetachedTurnWorkerFromJobFile(jobPath) {
  const resolvedJobKey = jobPath ? path.resolve(String(jobPath)) : "";
  if (resolvedJobKey) {
    if (_launchedTurnWorkerJobs.has(resolvedJobKey)) return;
    _launchedTurnWorkerJobs.add(resolvedJobKey);
  }
  try {
    process.on("SIGHUP", () => {});
  } catch {}

  if (!jobPath || !fs.existsSync(jobPath)) {
    process.exit(1);
  }
  let job;
  try {
    job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
  } catch {
    process.exit(1);
  }

  const baseHome = job.baseHome || HOME;
  const requestId = String(job.requestId || "");
  const sessionKey = String(job.sessionKey || "");
  const sourceHarness = String(job.sourceHarness || "");
  const sessionId = String(job.sessionId || "");
  const targetHarness = String(job.targetHarness || "antigravity");
  const harnessDisplayName = job.harnessDisplayName || targetHarness;
  const projectPath = String(job.projectPath || "");
  const cwd = job.cwd && fs.existsSync(job.cwd) ? job.cwd : process.cwd();
  const env = { ...(job.env || process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  const cliBin = String(job.cliBin || "");
  const spec = job.spec || {};
  const userBody = String(job.userBody || "");
  const userSubmittedIso = String(job.userSubmittedIso || new Date().toISOString());
  const turnStartedAtMs = Number(job.turnStartedAtMs) || Date.now();
  const boundQueueItemId = String(job.boundQueueItemId || "");
  const maxWallMs = Number(job.maxWallMs) || DEFAULT_MAX_TURN_WALL_MS;
  const statePath = resolveLiveTurnStatePath(requestId, baseHome);
  const abortPath = resolveLiveTurnAbortPath(requestId, baseHome);

  let seq = 2;
  let activeAbortFn = null;
  let queueItemSettled = false;

  const settleBoundQueueItem = (ok, errText = "") => {
    if (!boundQueueItemId || queueItemSettled) return;
    queueItemSettled = true;
    try {
      completeQueuedPrompt({
        sessionKey,
        itemId: boundQueueItemId,
        requestId,
        ok,
        error: errText,
        baseHome,
      });
    } catch {}
  };

  const finalizeAndExit = (code = 0) => {
    unlinkQuiet(jobPath);
    unlinkQuiet(abortPath);
    setTimeout(() => process.exit(code), 35).unref();
  };

  const onSignalAbort = () => {
    if (typeof activeAbortFn === "function") {
      activeAbortFn();
    } else {
      if (sourceHarness && sessionId) {
        setInspectorLiveRunState(sourceHarness, sessionId, null, baseHome);
      }
      finalizeAndExit(0);
    }
  };
  process.on("SIGTERM", onSignalAbort);
  process.on("SIGINT", onSignalAbort);

  // 模式 B：同项目并行分叉新会话（`parallelFork`）
  if (job.mode === "parallelFork") {
    const usePosixGroup = process.platform !== "win32";
    let child;
    try {
      child = spawn(cliBin, Array.isArray(job.cliArgs) ? job.cliArgs : [], {
        cwd,
        env,
        ...(usePosixGroup ? { detached: true } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      writeJsonFileAtomic(statePath, {
        version: 1,
        mode: "parallelFork",
        requestId,
        sessionKey,
        targetHarness,
        supervisorPid: process.pid,
        childPid: 0,
        phase: "error",
        running: false,
        seq: ++seq,
        startedAtMs: turnStartedAtMs,
        updatedAtMs: Date.now(),
        finishedAtMs: Date.now(),
        snapshot: { requestId, sessionKey, phase: "error", error: err?.message || String(err) },
      });
      finalizeAndExit(1);
      return;
    }

    const acc = {
      thoughts: [],
      tools: [],
      toolKeys: new Set(),
      checklist: [],
      focus: "",
      finalText: "",
      streamedText: "",
      errorMessages: [],
      plainLines: [],
      stderrText: "",
      spawnedConversationId: "",
      turnFailed: false,
    };
    let lineBuf = "";
    let settled = false;

    const writeForkState = (running, phase = "delta") => {
      writeJsonFileAtomic(statePath, {
        version: 1,
        mode: "parallelFork",
        requestId,
        sessionKey,
        targetHarness,
        spawnedConversationId: acc.spawnedConversationId || "",
        supervisorPid: process.pid,
        childPid: Number(child?.pid) || 0,
        phase,
        running,
        seq: ++seq,
        startedAtMs: turnStartedAtMs,
        updatedAtMs: Date.now(),
        ...(running ? {} : { finishedAtMs: Date.now() }),
        snapshot: {
          requestId,
          sessionKey,
          phase,
          targetHarness,
          spawnedConversationId: acc.spawnedConversationId || "",
        },
      });
    };
    writeForkState(true, "started");

    const killForkChild = () => {
      try {
        if (usePosixGroup && Number.isInteger(child?.pid) && child.pid > 1) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {}
    };
    activeAbortFn = () => {
      if (settled) return;
      settled = true;
      killForkChild();
      writeForkState(false, "aborted");
      finalizeAndExit(0);
    };

    const watchdog = setTimeout(() => {
      if (!settled) killForkChild();
    }, maxWallMs);
    watchdog.unref();
    const abortPoll = setInterval(() => {
      if (!settled && fs.existsSync(abortPath)) activeAbortFn();
    }, 260);
    abortPoll.unref();

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      lineBuf += chunk.toString("utf8");
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      let sawId = false;
      for (const ln of parts) {
        const prevId = acc.spawnedConversationId;
        parseCliStreamNdjsonLine(ln, acc);
        if (!prevId && acc.spawnedConversationId) sawId = true;
      }
      if (sawId) writeForkState(true, "delta");
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearInterval(abortPoll);
      writeForkState(false, "done");
      finalizeAndExit(0);
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearInterval(abortPoll);
      writeForkState(false, "error");
      finalizeAndExit(1);
    });
    return;
  }

  // 模式 A：标准会话原地轮次（`inspectorTurn`，含模型降级重试与锁冲突上下文回退）
  const attempts = job.attempts || {};
  const runAttempt = (attemptKey) => {
    const plan = attempts[attemptKey];
    if (!plan || !Array.isArray(plan.cliArgs)) {
      if (sourceHarness && sessionId) setInspectorLiveRunState(sourceHarness, sessionId, null, baseHome);
      settleBoundQueueItem(false, "Invalid detached turn attempt plan");
      finalizeAndExit(1);
      return;
    }

    const allowDirectResume = Boolean(plan.allowDirectResume);
    const baselineNativeTurns = Number(plan.baselineNativeTurns) || 0;
    const isFallbackAttempt = Boolean(plan.isFallbackAttempt);
    const omitModelFlag = Boolean(plan.omitModelFlag);

    const acc = {
      spawnedConversationId: allowDirectResume ? sessionId : "",
      thoughts: [],
      tools: [],
      toolKeys: new Set(),
      checklist: [],
      focus: "",
      streamedText: "",
      finalText: "",
      plainLines: [],
      errorMessages: [],
      stderrText: "",
      turnFailed: false,
    };

    const currentStructuredBody = () => acc.finalText || acc.streamedText.trim();
    const currentBody = () => currentStructuredBody() || acc.plainLines.join("\n").trim();

    let currentChildPid = 0;
    let flushTimer = null;

    const buildSnapshot = (phase, extra = {}) => ({
      requestId,
      sessionKey,
      phase,
      targetHarness,
      modelLabel: spec.modelLabel || "",
      cliModelId: spec.cliModelId || "",
      thinkingEffort: spec.thinkingEffort || "",
      fastMode: Boolean(spec.fastMode),
      userBody,
      userTimestamp: userSubmittedIso,
      thoughts: [...acc.thoughts],
      tools: [...acc.tools],
      checklist: [...acc.checklist],
      focus: acc.focus || "",
      body: phase === "error" ? currentStructuredBody() : currentBody(),
      ...extra,
    });

    const flushStateNow = (phase = "delta", running = true, extra = {}) => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const now = Date.now();
      const snapshot = buildSnapshot(phase, extra);
      writeJsonFileAtomic(statePath, {
        version: 1,
        mode: "inspectorTurn",
        requestId,
        sessionKey,
        sourceHarness,
        sessionId,
        targetHarness,
        supervisorPid: process.pid,
        childPid: running ? currentChildPid : 0,
        phase,
        running,
        seq: ++seq,
        startedAtMs: turnStartedAtMs,
        updatedAtMs: now,
        ...(running ? {} : { finishedAtMs: now }),
        snapshot,
      });
      if (sourceHarness && sessionId) {
        if (running) {
          setInspectorLiveRunState(
            sourceHarness,
            sessionId,
            {
              requestId,
              ownerPid: process.pid,
              ...(currentChildPid > 1 ? { childPid: currentChildPid } : {}),
              targetHarness,
              modelLabel: spec.modelLabel || "",
              userBody: userBody.slice(0, 360),
              focus: acc.focus,
              checklist: acc.checklist,
              thoughtsCount: acc.thoughts.length,
              toolsCount: acc.tools.length,
              startedAtMs: turnStartedAtMs,
            },
            baseHome
          );
        } else {
          setInspectorLiveRunState(sourceHarness, sessionId, null, baseHome);
        }
      }
    };

    const scheduleDeltaFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushStateNow("delta", true);
      }, 55);
      if (typeof flushTimer.unref === "function") flushTimer.unref();
    };

    let lastTrajectorySig = "";
    const syncLiveTrajectoryCot = (isFinalHarvest = false) => {
      if (targetHarness !== "antigravity") return false;
      const targetId = String(acc.spawnedConversationId || (allowDirectResume ? sessionId : "") || "").trim();
      if (!targetId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
        return false;
      }
      let chosenKind = "";
      let chosenPath = "";
      let tLogCandidate = "";
      let bestMtime = 0;
      const statParts = [];
      for (const sub of ["antigravity", "antigravity-cli"]) {
        const tLog = path.join(baseHome, ".gemini", sub, "brain", targetId, ".system_generated", "logs", "transcript.jsonl");
        const dbLog = path.join(baseHome, ".gemini", sub, "conversations", `${targetId}.db`);
        const dbWal = `${dbLog}-wal`;
        try {
          if (fs.existsSync(tLog)) {
            const st = fs.statSync(tLog);
            statParts.push(`t:${Math.round(st.mtimeMs)}:${st.size}`);
            tLogCandidate = tLog;
            if (st.mtimeMs >= bestMtime) {
              bestMtime = st.mtimeMs;
              chosenKind = "tlog";
              chosenPath = tLog;
            }
          }
          if (fs.existsSync(dbLog)) {
            const stDb = fs.statSync(dbLog);
            const stWal = fs.existsSync(dbWal) ? fs.statSync(dbWal) : null;
            const effMtime = Math.max(stDb.mtimeMs || 0, stWal?.mtimeMs || 0);
            statParts.push(`d:${Math.round(effMtime)}:${stDb.size}:${stWal?.size || 0}`);
            if (effMtime > bestMtime + 25 || !chosenPath) {
              bestMtime = effMtime;
              chosenKind = "db";
              chosenPath = dbLog;
            }
          }
        } catch {}
      }
      if (!chosenPath || bestMtime < turnStartedAtMs - 3000) return false;
      const sig = statParts.join("|");
      if (!isFinalHarvest && sig === lastTrajectorySig) return false;
      lastTrajectorySig = sig;

      let changed = false;
      try {
        const parsed =
          chosenKind === "db"
            ? extractTurnsFromAntigravitySqliteDb(chosenPath, 10, projectPath || "")
            : extractRecentConversationTurns({ id: targetId, harness: "antigravity" }, chosenPath, 10);
        const turnsList = Array.isArray(parsed?.turns) ? parsed.turns : [];
        if (turnsList.length > 0) {
          const tailTurn = turnsList[turnsList.length - 1];
          const belongsToCurrentTurn =
            !allowDirectResume ||
            turnsList.length > baselineNativeTurns ||
            Boolean(tailTurn?.isThinkingOnly) ||
            (tailTurn?.timestamp && Date.parse(tailTurn.timestamp) >= turnStartedAtMs - 2500);
          if (belongsToCurrentTurn && tailTurn && tailTurn.role === "assistant") {
            if (Array.isArray(tailTurn.thoughts) && tailTurn.thoughts.length > 0) {
              const prevJoin = acc.thoughts.join("\n---\n");
              const mergedThoughts = [...acc.thoughts];
              for (const th of tailTurn.thoughts) {
                const clean = String(th || "").trim();
                if (!clean) continue;
                const existingIdx = mergedThoughts.findIndex(
                  (x) => x === clean || clean.startsWith(x.slice(0, Math.min(48, x.length)))
                );
                if (existingIdx >= 0) {
                  if (clean.length > mergedThoughts[existingIdx].length) mergedThoughts[existingIdx] = clean;
                } else {
                  mergedThoughts.push(clean);
                }
              }
              if (mergedThoughts.join("\n---\n") !== prevJoin) {
                acc.thoughts = mergedThoughts.slice(-24);
                changed = true;
              }
            }
            if (Array.isArray(tailTurn.tools) && tailTurn.tools.length > 0) {
              for (const tl of tailTurn.tools) {
                if (!tl?.name) continue;
                const key = `${tl.name}::${tl.detail || ""}::${tl.filePath || ""}`;
                if (!acc.toolKeys.has(key)) {
                  acc.toolKeys.add(key);
                  acc.tools.push({ ...tl });
                  changed = true;
                }
              }
            }
          }
        }
      } catch {}

      if (tLogCandidate && fs.existsSync(tLogCandidate)) {
        try {
          const st = fs.statSync(tLogCandidate);
          if (st.mtimeMs >= turnStartedAtMs - 2500) {
            const slice = readFileTailUtf8(tLogCandidate, 65536) || "";
            for (const ln of slice.split(/\r?\n/)) {
              if (!ln.includes("update_steps") && !ln.includes("update_focus")) continue;
              const trimmed = ln.trim();
              if (!trimmed.startsWith("{")) continue;
              try {
                const rec = JSON.parse(trimmed);
                const createdMs = rec?.created_at ? Date.parse(rec.created_at) : turnStartedAtMs;
                if (Number.isFinite(createdMs) && createdMs < turnStartedAtMs - 2500) continue;
                for (const tc of Array.isArray(rec?.tool_calls) ? rec.tool_calls : []) {
                  if (tc?.name === "update_steps" && Array.isArray(tc?.args?.steps)) {
                    const nextSteps = tc.args.steps
                      .filter((s) => s && typeof s.title === "string" && s.title.trim())
                      .map((s) => ({ title: s.title.trim(), status: String(s.status || "pending").trim() }));
                    if (JSON.stringify(nextSteps) !== JSON.stringify(acc.checklist)) {
                      acc.checklist = nextSteps;
                      changed = true;
                    }
                  } else if (tc?.name === "update_focus" && typeof tc?.args?.focus === "string") {
                    const nf = tc.args.focus.trim().slice(0, 140);
                    if (nf && nf !== acc.focus) {
                      acc.focus = nf;
                      changed = true;
                    }
                  }
                }
              } catch {}
            }
          }
        } catch {}
      }

      if (changed && !isFinalHarvest) scheduleDeltaFlush();
      return changed;
    };

    const cleanupEphemeralAgyConversationIfNeeded = (doneCb) => {
      const spawnedId = String(acc.spawnedConversationId || "").trim();
      if (
        !allowDirectResume &&
        targetHarness === "antigravity" &&
        spawnedId &&
        spawnedId !== sessionId &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(spawnedId)
      ) {
        const purgeFiles = () => {
          for (const sub of ["antigravity", "antigravity-cli"]) {
            for (const rel of [
              path.join("brain", spawnedId),
              path.join("conversations", `${spawnedId}.pb`),
              path.join("conversations", `${spawnedId}.db`),
              path.join("conversations", `${spawnedId}.db-wal`),
              path.join("conversations", `${spawnedId}.db-shm`),
              path.join("annotations", `${spawnedId}.pbtxt`),
              path.join("implicit", `${spawnedId}.pb`),
            ]) {
              const cand = path.join(baseHome, ".gemini", sub, rel);
              try {
                if (fs.existsSync(cand)) fs.rmSync(cand, { recursive: true, force: true });
              } catch {}
            }
          }
          doneCb?.();
        };
        if (cliBin) {
          execFile(
            cliBin,
            ["--app_data_dir=antigravity", "conversations", "clean", "--yes", spawnedId],
            { env, timeout: 8000 },
            () => purgeFiles()
          );
          return;
        }
        purgeFiles();
        return;
      }
      doneCb?.();
    };

    let persistedPair = false;
    const persistUserAndAssistantPair = (replyBody) => {
      if (persistedPair) return;
      persistedPair = true;
      appendInspectorCompanionTurn(
        sourceHarness,
        sessionId,
        {
          role: "user",
          body: userBody,
          directResumed: Boolean(allowDirectResume),
          timestamp: userSubmittedIso,
        },
        baseHome
      );
      if (replyBody || acc.thoughts.length > 0 || acc.tools.length > 0) {
        appendInspectorCompanionTurn(
          sourceHarness,
          sessionId,
          {
            role: "assistant",
            harness: targetHarness,
            modelLabel: spec.modelLabel || "",
            thoughts: [...acc.thoughts],
            tools: [...acc.tools],
            body: replyBody,
            directResumed: Boolean(allowDirectResume),
            timestamp: new Date().toISOString(),
          },
          baseHome
        );
      }
    };

    const usePosixProcessGroup = process.platform !== "win32";
    let child;
    try {
      child = spawn(cliBin, plan.cliArgs, {
        cwd,
        env,
        ...(usePosixProcessGroup ? { detached: true } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (spawnErr) {
      const errMsg = spawnErr?.message || String(spawnErr);
      settleBoundQueueItem(false, errMsg);
      flushStateNow("error", false, { error: errMsg });
      finalizeAndExit(1);
      return;
    }

    currentChildPid = Number(child?.pid) || 0;
    flushStateNow("started", true);

    let lineBuf = "";
    let aborted = false;
    let timedOut = false;
    let settled = false;
    let wallWatchdog = null;
    let cotPollTimer = null;
    let abortPollTimer = null;
    let killEscalationTimer = null;

    const killChildProcessTree = () => {
      try {
        if (usePosixProcessGroup && Number.isInteger(child?.pid) && child.pid > 1) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = null;
          if (settled) return;
          try {
            if (usePosixProcessGroup && Number.isInteger(child?.pid) && child.pid > 1) {
              process.kill(-child.pid, "SIGKILL");
            } else {
              child.kill("SIGKILL");
            }
          } catch {}
        }, 1800);
        killEscalationTimer.unref();
      }
    };

    const clearTimers = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (wallWatchdog) {
        clearTimeout(wallWatchdog);
        wallWatchdog = null;
      }
      if (cotPollTimer) {
        clearInterval(cotPollTimer);
        cotPollTimer = null;
      }
      if (abortPollTimer) {
        clearInterval(abortPollTimer);
        abortPollTimer = null;
      }
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };

    activeAbortFn = () => {
      if (aborted || settled) return;
      aborted = true;
      killChildProcessTree();
    };

    wallWatchdog = setTimeout(() => {
      timedOut = true;
      killChildProcessTree();
    }, maxWallMs);
    wallWatchdog.unref();

    if (targetHarness === "antigravity") {
      cotPollTimer = setInterval(() => {
        if (!settled) syncLiveTrajectoryCot(false);
      }, 650);
      cotPollTimer.unref();
    }

    abortPollTimer = setInterval(() => {
      if (!settled && !aborted && fs.existsSync(abortPath)) {
        activeAbortFn();
      }
    }, 240);
    abortPollTimer.unref();

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      lineBuf += chunk.toString("utf8");
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      let changed = false;
      for (const ln of parts) {
        if (parseCliStreamNdjsonLine(ln, acc)) changed = true;
      }
      if (changed) scheduleDeltaFlush();
    });

    child.stderr?.on("data", (chunk) => {
      if (settled) return;
      acc.stderrText = (acc.stderrText + chunk.toString("utf8")).slice(-2400);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const errMsg = err?.message || String(err);
      settleBoundQueueItem(false, errMsg);
      flushStateNow("error", false, { error: errMsg });
      cleanupEphemeralAgyConversationIfNeeded(() => finalizeAndExit(1));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (lineBuf.trim()) {
        parseCliStreamNdjsonLine(lineBuf, acc);
        lineBuf = "";
      }
      syncLiveTrajectoryCot(true);

      if (timedOut) {
        if (!allowDirectResume && (acc.thoughts.length > 0 || acc.tools.length > 0)) {
          persistUserAndAssistantPair(currentStructuredBody());
        }
        const wallErr = `${harnessDisplayName} turn exceeded 2h wall-clock limit.`;
        settleBoundQueueItem(false, wallErr);
        flushStateNow("error", false, { error: wallErr });
        cleanupEphemeralAgyConversationIfNeeded(() => finalizeAndExit(1));
        return;
      }

      if (aborted || fs.existsSync(abortPath)) {
        const partial = currentStructuredBody();
        if (partial || (!allowDirectResume && (acc.thoughts.length > 0 || acc.tools.length > 0))) {
          persistUserAndAssistantPair(partial);
        }
        settleBoundQueueItem(false, "Turn aborted");
        flushStateNow("aborted", false);
        cleanupEphemeralAgyConversationIfNeeded(() => finalizeAndExit(0));
        return;
      }

      const structuredBody = currentStructuredBody();
      const combinedErrors = [...acc.errorMessages, acc.stderrText].join(" ");
      const isModelOrTierError =
        /model is not supported|model_not_found|unknown model|\bmodel\b[^.\r\n]{0,48}\bdoes not exist\b|Service tier .* is unavailable/i.test(
          combinedErrors
        );

      if (!structuredBody && (code !== 0 || acc.turnFailed)) {
        const nextNoModelKey = isFallbackAttempt ? "fallbackNoModel" : "primaryNoModel";
        if (isModelOrTierError && !omitModelFlag && acc.tools.length === 0 && attempts[nextNoModelKey]) {
          cleanupEphemeralAgyConversationIfNeeded(() => runAttempt(nextNoModelKey));
          return;
        }
        const isHardAuthError = /not logged in|authentication_failed|no_credential|quota|rate limit/i.test(
          combinedErrors
        );
        const nextFallbackKey = omitModelFlag ? "fallbackNoModel" : "fallback";
        if (
          allowDirectResume &&
          !isFallbackAttempt &&
          !isHardAuthError &&
          acc.thoughts.length === 0 &&
          acc.tools.length === 0 &&
          attempts[nextFallbackKey]
        ) {
          cleanupEphemeralAgyConversationIfNeeded(() => runAttempt(nextFallbackKey));
          return;
        }
      }

      const validReply =
        !acc.turnFailed &&
        (structuredBody ||
          (code === 0
            ? currentBody() ||
              (acc.tools.length > 0
                ? `_(Completed ${acc.tools.length} tool action${acc.tools.length > 1 ? "s" : ""})_`
                : "")
            : ""));

      if (validReply) {
        if (!acc.finalText && !structuredBody && !currentBody()) acc.finalText = validReply;
        persistUserAndAssistantPair(validReply);
        settleBoundQueueItem(true, "");
        flushStateNow("done", false);
        cleanupEphemeralAgyConversationIfNeeded(() => finalizeAndExit(0));
      } else {
        if (!allowDirectResume && (acc.thoughts.length > 0 || acc.tools.length > 0)) {
          persistUserAndAssistantPair("");
        }
        const errDetail =
          acc.errorMessages[acc.errorMessages.length - 1] ||
          acc.stderrText.trim().split(/\r?\n/).slice(-3).join(" ").trim() ||
          acc.plainLines.slice(-2).join(" ").trim() ||
          `Process exited with code ${code}`;
        settleBoundQueueItem(false, errDetail);
        flushStateNow("error", false, { error: errDetail });
        cleanupEphemeralAgyConversationIfNeeded(() => finalizeAndExit(1));
      }
    });
  };

  runAttempt("primary");
}

if (require.main === module && process.argv.includes("--turn-worker")) {
  const flagIdx = process.argv.indexOf("--turn-worker");
  runDetachedTurnWorkerFromJobFile(process.argv[flagIdx + 1] || "");
}

module.exports = {
  STREAM_EDIT_TOOL_RE,
  estimateStreamToolDiffDelta,
  parseCliStreamNdjsonLine,
  resolveLiveTurnsDir,
  resolveLiveTurnJobPath,
  resolveLiveTurnStatePath,
  resolveLiveTurnAbortPath,
  readLiveTurnState,
  listLiveTurnStates,
  findLiveTurnState,
  abortDetachedTurn,
  spawnDetachedTurnSupervisor,
  runDetachedTurnWorkerFromJobFile,
};
