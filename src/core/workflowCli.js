// 工作流只认 CLI 的最终答复。侧聊预填、剪贴板和“进程已启动”均不能解锁下游。
"use strict";
const { execFileAsync } = require("./cliProcesses");
const { querySqliteRows } = require("./sqlite");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const ENGINES = ["codex", "claude", "antigravity"];

// 保留用户选择的顶层模型，不把整份 CLI 配置及其外部工具带入自动流程。
function codexModelArgs() {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const root = fs.readFileSync(path.join(home, "config.toml"), "utf8").split(/^\s*\[/m, 1)[0];
    const model = root.match(/^\s*model\s*=\s*["']([\w.-]+)["']/m)?.[1];
    if (model) {
      const cacheFile = path.join(home, "models_cache.json");
      if (fs.existsSync(cacheFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
          const slugs = new Set(
            (Array.isArray(parsed?.models) ? parsed.models : [])
              .map((m) => String(m?.slug || "").trim().toLowerCase())
              .filter(Boolean)
          );
          if (slugs.size > 0 && !slugs.has(model.toLowerCase())) {
            const firstVisible = (parsed.models || []).find((m) => m?.slug && m.visibility === "list");
            return firstVisible?.slug ? ["--model", String(firstVisible.slug)] : [];
          }
        } catch {}
      }
      return ["--model", model];
    }
  } catch {
    /* 未指定时采用本机 CLI 默认模型 */
  }
  return [];
}

// 输入仅进标准输入，不写命令行或额外的会话文件。
function invocation(engine, prompt, writable) {
  if (writable && engine !== "codex") throw new Error("Workspace editing requires a Codex checkpoint");
  if (engine === "codex")
    return {
      args: [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        ...codexModelArgs(),
        "-s",
        writable ? "workspace-write" : "read-only",
        "-c",
        'approval_policy="never"',
        "-c",
        "sandbox_workspace_write.network_access=false",
        "-c",
        'web_search="disabled"',
        "-",
      ],
      input: prompt,
    };
  if (engine === "claude")
    return {
      args: [
        "-p",
        "--no-session-persistence",
        "--output-format",
        "json",
        "--restricted",
        "--safe-mode",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--permission-mode",
        "dontAsk",
        "--tools",
        "Read,Grep,Glob",
      ],
      input: prompt,
    };
  if (engine !== "antigravity") throw new Error("Unknown workflow engine");
  return {
    args: [
      "--mode",
      "plan",
      "--sandbox",
      "--disable-slash-commands",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--settings",
      JSON.stringify({
        permissions: {
          deny: ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "read_url(*)"],
        },
      }),
    ],
    input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
  };
}

// 识别各家的终态，截断、错误和缺失结果都必须人工核对。
function parseReply(engine, stdout) {
  if (engine === "claude") {
    const final = JSON.parse(stdout);
    return final.type === "result" && final.subtype === "success" && !final.is_error ? final.result : "";
  }
  let answer = "",
    complete = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (engine === "antigravity") {
      if (e.event === "result" && e.result?.status === "SUCCESS" && !e.result.finished_reason) {
        complete = true;
        answer = e.result.response;
      } else if (e.event === "result" || e.event === "error") return "";
    } else {
      if (e.type === "turn.failed" || e.type === "error") return "";
      if (e.type === "item.completed" && e.item?.type === "agent_message") answer = e.item.text;
      if (e.type === "turn.completed") complete = true;
    }
  }
  return complete ? answer : "";
}

const UNCONDITIONAL_QUOTA_CODE_SET = new Set([
  "insufficient_quota",
  "usage_limit_reached",
  "workspace_member_usage_limit_reached",
  "quota_exhausted",
  "quota_exceeded",
  "api_spend_limit_exceeded",
  "error_max_budget_usd",
]);
const GENERIC_ERROR_CODES = new Set([
  "",
  "error",
  "failed",
  "turn_failed",
  "error_during_execution",
  "execution_error",
  "api_error",
  "unknown",
]);
const TRANSPORT_OR_LOCAL_EXHAUSTION_RE =
  /\b(?:received message larger than max|sent message larger than max|message size (?:exceeds|larger)|max(?:imum)? message size|frame too large|header list size|payload too large|entity too large|no space left on device|enospc|edquot|disk full|disk quota|(?:filesystem|file\s+system|fs|storage|inode|block|project|directory)\s+quota|(?:context|input|output|prompt|completion|max(?:imum)?|window)\s+(?:token|length|size|window)s?(?:\s+limit)?|(?:exceeds?|exceeded)\s+(?:the\s+)?(?:context|maximum|max|input|prompt|window)|out of memory|enomem|emfile|enfile|too many open files|resource temporarily unavailable)\b/i;
const NON_QUOTA_CONTEXT_RE =
  /(?:^|\s)(?:\/|~\/|[a-z]:\\|\.\.?\/)|\b(?:enoent|eacces|eperm|eisdir|enotdir|invalid_file|invalid path|not_found|no such file|file not found|failed to (?:read|open|write|load)|cannot (?:read|open|find)|missing\b|does not exist|syntaxerror)\b|\.[a-z][a-z0-9]{0,7}(?:\b|$)/i;
const POSITIVE_QUOTA_DESC_RE =
  /\b(?:quota|rate[\s_-]*limit|usage[\s_-]*limit|spend[\s_-]*limit|tokens?\s+per\s+(?:minute|hour|day)|request[\s_-]*limit|credit|billing|daily[\s_-]*limit|rpm|tpm)\b/i;
// 仅匹配明确指向供应商配额/速率上限的协议级 gRPC ResourceExhausted 或官方限额句式，排除传输消息过大、上下文超长与本机文件系统/磁盘/内存耗尽
const STRUCTURED_GRPC_QUOTA_RE =
  /^rpc error:\s*code\s*=\s*(?:ResourceExhausted|resource_exhausted)\b.*\bdesc\s*=\s*(?=.*\b(?:quota|rate[\s_-]*limit|usage[\s_-]*limit|spend[\s_-]*limit|tokens?\s+per\s+(?:minute|hour|day)|request[\s_-]*limit|credit|billing|daily[\s_-]*limit)\b).*$|^you(?:'ve| have)\s+(?:hit|reached|exceeded)\s+your\s+(?:current\s+)?(?:usage|quota|spend)\s+limit\s*\(\s*(?:insufficient_quota|usage_limit_reached|workspace_member_usage_limit_reached|quota_exhausted|quota_exceeded|resource_exhausted|api_spend_limit_exceeded)\s*\)\.?$/i;

// 仅在结构化 CLI 错误信封出现可信额度码或明确协议级额度标识时判定额度耗尽，普通错误文本与文件路径永不触发跨模型转交
function quotaFailure(engine, stdout) {
  try {
    const lines = String(stdout || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    if (!lines.length) return false;
    const last = JSON.parse(lines.at(-1));
    const explicitCodes = [];
    const texts = [];
    if (engine === "codex" && last.type === "turn.failed") {
      const err = last.error;
      if (typeof err === "string") {
        if (/^[a-z0-9_]+$/i.test(err.trim())) explicitCodes.push(err.trim());
        else texts.push(err);
      } else if (err && typeof err === "object") {
        if (err.code) explicitCodes.push(String(err.code).trim());
        if (err.type) explicitCodes.push(String(err.type).trim());
        if (err.message) texts.push(String(err.message));
      }
    } else if (engine === "claude" && last.type === "result" && last.is_error) {
      if (last.subtype) explicitCodes.push(String(last.subtype).trim());
      const err = last.error;
      if (typeof err === "string") {
        if (/^[a-z0-9_]+$/i.test(err.trim())) explicitCodes.push(err.trim());
        else texts.push(err);
      } else if (err && typeof err === "object") {
        if (err.code) explicitCodes.push(String(err.code).trim());
        if (err.message) texts.push(String(err.message));
      }
      if (Array.isArray(last.errors)) texts.push(...last.errors.map(String));
      if ((!last.num_turns || last.num_turns <= 1) && typeof last.result === "string") texts.push(last.result);
    } else if (engine === "antigravity" && last.event === "result" && last.result?.status === "ERROR") {
      const err = last.result.error;
      if (typeof err === "string") {
        if (/^[a-z0-9_]+$/i.test(err.trim())) explicitCodes.push(err.trim());
        else texts.push(err);
      } else if (err && typeof err === "object") {
        if (err.code) explicitCodes.push(String(err.code).trim());
        if (err.message) texts.push(String(err.message));
      }
    } else {
      return false;
    }

    const trimmedTexts = texts.map((t) => String(t || "").trim()).filter(Boolean);
    if (trimmedTexts.some((t) => TRANSPORT_OR_LOCAL_EXHAUSTION_RE.test(t))) return false;

    const lowerCodes = explicitCodes.map((c) => c.toLowerCase()).filter(Boolean);
    if (lowerCodes.some((c) => UNCONDITIONAL_QUOTA_CODE_SET.has(c))) return true;
    const hasResourceExhaustedCode = lowerCodes.includes("resource_exhausted");
    const specificNonQuotaCodes = lowerCodes.filter(
      (c) => c !== "resource_exhausted" && !GENERIC_ERROR_CODES.has(c)
    );
    if (specificNonQuotaCodes.length > 0) return false;
    if (hasResourceExhaustedCode) {
      if (trimmedTexts.length === 0) return false;
      return trimmedTexts.some((t) => !NON_QUOTA_CONTEXT_RE.test(t) && POSITIVE_QUOTA_DESC_RE.test(t));
    }

    for (const trimmed of trimmedTexts) {
      if (NON_QUOTA_CONTEXT_RE.test(trimmed)) continue;
      if (STRUCTURED_GRPC_QUOTA_RE.test(trimmed)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// 收集 Antigravity 提供方承认的所有本地会话存储根（含 antigravity / antigravity-cli 及自定义环境变量目录）
function collectAgyStorageRoots() {
  const roots = new Set();
  const homes = new Set([process.env.MHH_HOME, process.env.HOME, os.homedir()].filter(Boolean));
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) roots.add(path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR));
  for (const h of homes) {
    const geminiDir = path.join(h, ".gemini");
    roots.add(path.join(geminiDir, "antigravity"));
    roots.add(path.join(geminiDir, "antigravity-cli"));
    try {
      if (fs.existsSync(geminiDir)) {
        for (const ent of fs.readdirSync(geminiDir, { withFileTypes: true })) {
          if (ent.isDirectory() && /^antigravity/i.test(ent.name)) {
            roots.add(path.join(geminiDir, ent.name));
          }
        }
      }
    } catch {
      return { roots: [], complete: false };
    }
  }
  return { roots: Array.from(roots), complete: true };
}

// 扫描所有 Antigravity 存储根在本次运行前已存在的会话 ID（覆盖 brain/conversations/annotations/presence 文件及 .db 摘要库）；任意目录或数据库无法完整读取时标记不完整并禁止清理
function snapshotExistingAgyConversations() {
  const existing = new Set();
  const { roots, complete } = collectAgyStorageRoots();
  if (!complete) return { existing, roots: [], complete: false };
  for (const root of roots) {
    for (const sub of ["brain", "conversations", "annotations", "presence"]) {
      const dir = path.join(root, sub);
      if (!fs.existsSync(dir)) continue;
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const clean = ent.name.replace(/\.(?:pb|pbtxt|json|jsonl|db|db-wal|db-shm|lock)$/i, "");
          if (/^[0-9a-f-]{36}$/i.test(clean)) existing.add(clean.toLowerCase());
        }
      } catch {
        return { existing, roots, complete: false };
      }
    }
    const dbPath = path.join(root, "conversation_summaries.db");
    if (fs.existsSync(dbPath)) {
      const schemaRows = querySqliteRows(dbPath, "PRAGMA table_info(conversation_summaries)");
      if (schemaRows._hadTransientError || schemaRows._hadSchemaError || !Array.isArray(schemaRows) || schemaRows.length === 0) {
        return { existing, roots, complete: false };
      }
      const hasConversationIdCol = schemaRows.some(
        (col) => String(col?.name || "").trim().toLowerCase() === "conversation_id"
      );
      if (!hasConversationIdCol) {
        return { existing, roots, complete: false };
      }
      const rows = querySqliteRows(dbPath, "SELECT conversation_id FROM conversation_summaries");
      if (rows._hadTransientError || rows._hadSchemaError) return { existing, roots, complete: false };
      for (const row of rows) {
        if (!row || typeof row !== "object") return { existing, roots, complete: false };
        const entry = Object.entries(row).find(([k]) => k.toLowerCase() === "conversation_id");
        if (!entry) return { existing, roots, complete: false };
        const rawVal = entry[1];
        if (rawVal === null || rawVal === undefined || rawVal === "") continue;
        if (typeof rawVal !== "string") return { existing, roots, complete: false };
        const clean = rawVal.trim();
        if (!/^[0-9a-f-]{36}$/i.test(clean)) return { existing, roots, complete: false };
        existing.add(clean.toLowerCase());
      }
    }
  }
  return { existing, roots, complete: true };
}

// 核实临时会话 ID 在运行后确实出现在某一存储根中且此前不存在（证明本轮独占新建）
function verifyNewlyCreatedAgyConversationOnDisk(id, snapshot, startedAtMs) {
  const lower = id.toLowerCase();
  const { roots, complete } = collectAgyStorageRoots();
  if (!complete || !snapshot.complete || snapshot.existing.has(lower)) return false;
  for (const root of roots) {
    for (const sub of ["brain", "conversations"]) {
      const candidates = [
        path.join(root, sub, id),
        path.join(root, sub, `${id}.pb`),
        path.join(root, sub, `${id}.db`),
      ];
      for (const target of candidates) {
        try {
          const st = fs.statSync(target);
          if (st.birthtimeMs >= startedAtMs - 2000 || st.mtimeMs >= startedAtMs - 2000) {
            return true;
          }
        } catch {}
      }
    }
  }
  return false;
}

// 仅当本轮无状态 CLI 全程事件流明确发出唯一新建会话 ID、无任何 resumed/reused 标记、扫描前不存在且磁盘新创建时间戳匹配时，才允许清理临时会话
function extractOwnedEphemeralAgyConversationId(stdout, snapshot, startedAtMs) {
  if (!snapshot?.complete) return "";
  const creationEvents = new Set(["init", "session", "session_created", "conversation_created"]);
  const candidateIds = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.reused === true || parsed?.resumed === true) return "";
      const ev = String(parsed?.event || "").toLowerCase();
      if (!creationEvents.has(ev)) continue;
      const id = String(parsed?.conversation_id || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
      if (snapshot.existing.has(id.toLowerCase())) return "";
      candidateIds.add(id);
    } catch {}
  }
  if (candidateIds.size !== 1) return "";
  const [soleId] = candidateIds;
  return verifyNewlyCreatedAgyConversationOnDisk(soleId, snapshot, startedAtMs) ? soleId : "";
}

// 执行单步无头 CLI 工作流节点并校验结构化终态答复、额度耗尽状态与自建临时会话清理
async function runWorkflowCli({ binary, engine, projectPath, prompt, writable, signal }, execute = execFileAsync) {
  if (!binary) return { error: "CLI unavailable. Check installation and sign-in." };
  if (signal?.aborted) return { error: "Cancelled" };
  const { args, input } = invocation(engine, prompt, writable);
  const env = { ...process.env, MHH_EPHEMERAL_SIDE: "1", MHH_WORKFLOW: "1" };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const startedAtMs = Date.now();
  const preExistingAgy = engine === "antigravity" && binary !== "fixture" ? snapshotExistingAgyConversations() : null;
  const result = await execute(binary, args, 300000, { input, env, cwd: projectPath, signal });
  if (preExistingAgy) {
    const tempConvId = extractOwnedEphemeralAgyConversationId(result?.stdout, preExistingAgy, startedAtMs);
    if (tempConvId) {
      await Promise.resolve(
        execute(binary, ["conversations", "clean", "--yes", tempConvId], 10000, { env })
      ).catch(() => {});
    }
  }
  if (signal?.aborted) return { error: "Cancelled" };
  if (result.killed || result.signal) return { error: "CLI stopped. Check the project before retrying." };
  if (quotaFailure(engine, result.stdout)) return { quota: true, error: "Provider quota exhausted" };
  if (!result.ok) return { error: "CLI failed. Check sign-in, permissions and CLI version." };
  let answer;
  try {
    answer = parseReply(engine, result.stdout);
  } catch {
    /* 无有效的最终回执 */
  }
  if (typeof answer !== "string" || !answer.trim()) return { error: "No verified final response. Check the run before retrying." };
  if (answer.length > 120000) return { error: "Result exceeds 120,000 characters. Split this task before retrying." };
  return { answer: answer.trim() };
}

module.exports = { ENGINES, quotaFailure, runWorkflowCli };
