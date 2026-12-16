/**
 * OpenAI Codex 适配器
 * OpenAI Codex harness adapter (state_5.sqlite + session_index.jsonl + app-server RPC + codex CLI).
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { trashSessionFiles, hasPendingSessionDeletion } = require("../core/sessionTrash");
const { BaseProvider } = require("./baseProvider");
const { CodexSessionFolders } = require("./codexSessionFolders");
const {
  HOME,
  normalizePath,
  ensureStandaloneWorkspaceDir,
  isStandaloneScratchDir,
  isSafeSessionId,
  isStrictSubpath,
} = require("../core/workspacePaths");
const {
  parseTimestampMs,
  cleanTitle,
  createProject,
  createSession,
  toIdAllowSet,
} = require("../core/sessionRecords");
const { computeStepTokensPerSec } = require("../core/tokenTelemetry");
const { isNoiseFilePath } = require("../core/sessionFiles");
const { withFileLockSync, atomicWriteTextSync } = require("../core/fileStore");
const { statToken, statDirFilesToken, readFileTailUtf8, readFileHeadTailUtf8, withRegularFile, fileRevision, readUtf8Range } = require("../core/fileChangeCache");
const { DISPATCH_TIMEOUT_MS } = require("../core/sideChatTransport");
const { sameHandoffProject } = require("../core/handoffRouting");
const { querySqliteRows, mutateSqlite } = require("../core/sqlite");
const { findBinary, spawnCliProcess, execFileAsync, callStdioJsonRpc, terminateOwnedChild, peerReviewFailure } = require("../core/cliProcesses");
const { sessionFilesRemapSig, finalizeSessionFiles, applyPathRemaps } = require("../core/fileTreeSync");
// 动态读取当前扩展 `package.json` 版本号供 Codex `app-server` 握手使用，避免版本升级后出现硬编码漂移
const PKG_VERSION = (() => {
  try {
    return require("../../package.json").version || "2.0.12";
  } catch {
    return "2.0.12";
  }
})();

// 列表和接力共用主线程范围。先过滤再分页，避免子任务把可见会话挤出列表。
const MAIN_THREAD_SQL = `COALESCE(source, '') != 'subagent'
  AND CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END`;

// 新版原生库有毫秒级时间。旧库仅凭秒无法判定同一秒内的改名和新建谁先发生。
function creationFields(columns) {
  return ["created_at", "created_at_ms"].filter(name => columns.has(name));
}

const CLIENT_INFO = {
  name: "multi-harness-hub",
  title: "Multi-Harness Hub",
  version: PKG_VERSION,
};

// A deadline covers activation, URI routing and RPC preparation, including a stalled editor command.
// 在提交接力前按剩余期限和取消信号运行准备步骤。
async function beforeHandoffStart(deadline, signal, action) {
  const remaining = deadline - Date.now();
  // 构造提交前退出使用的取消错误。
  const cancelled = () => new Error("Codex handoff cancelled or timed out before turn submission");
  if (remaining <= 0 || signal?.aborted) throw cancelled();
  let abort;
  const cancellation = new Promise((_, reject) => {
    // 中止等待并返回取消错误。
    abort = () => reject(cancelled());
  });
  const timer = setTimeout(abort, remaining);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([action(), cancellation]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// 由当前宿主生成带窗口编号的 URI。路由不完整时不交给系统选择默认编辑器。
async function resolveCodexWindowRoute(vscodeApi, target, refresh = false) {
  const { env, Uri } = vscodeApi;
  const invalid = "Unable to address Codex Side Chat in the current VS Code window";
  if (!env?.uriScheme || !env.asExternalUri) throw new Error(invalid);
  const query = refresh ? `?ts=${Date.now()}` : "";
  const uri = Uri.parse(`${env.uriScheme}://openai.chatgpt${target}${query}`);
  const route = await env.asExternalUri(uri);
  const ids = new URLSearchParams(route?.query).getAll("windowId");
  if (ids.length !== 1 || !/^[1-9]\d*$/.test(ids[0]) || route.scheme !== env.uriScheme ||
      route.authority !== "openai.chatgpt" || route.path !== decodeURIComponent(target)) throw new Error(invalid);
  return route;
}

// 统一最近列表与旧线程选择器的标题优先级和展示长度。
function codexThreadTitle(row, indexTitles) {
  const id = String(row.id || "").trim();
  const fields = [row.name, indexTitles.get(id)?.title, row.title, row.first_user_message, row.preview];
  const title = fields.find(value => typeof value === "string" && value.trim());
  return cleanTitle(title, `Codex (${id.slice(0, 8)})`);
}

const ROLLOUT_ACTIVITY = new Map([
  ["task_started", "running"], ["turn_started", "running"],
  ["exec_approval_response", "running"], ["apply_patch_approval_response", "running"],
  ["user_input_response", "running"],
  ["exec_approval_request", "needs_you"], ["apply_patch_approval_request", "needs_you"],
  ["request_user_input", "needs_you"],
  ["task_complete", ""], ["turn_complete", ""], ["turn_aborted", ""],
]);
const ROLLOUT_EVENT_PATTERN = new RegExp(`"(?:${[...ROLLOUT_ACTIVITY.keys(), "FileChange", "patch_apply_end", "apply_patch"].join("|")})"`);

// 新版 Codex 用 FileChange，旧版用 patch_apply_end。只登记已落盘的变更，移动时撤销旧路径。
function indexCodexChanges(acc, projectPath, type, payload) {
  // 相对路径必须有会话目录，避免错误落到扩展宿主的工作目录。
  const record = (raw, remove = false) => {
    if (typeof raw !== "string" || !raw || (!path.isAbsolute(raw) && !projectPath)) return;
    const file = normalizePath(path.resolve(projectPath || "", raw));
    if (remove) acc.edited.delete(file);
    else if (!isNoiseFilePath(file, true)) acc.edited.add(file);
  };
  if (type === "event_msg") {
    const change = payload.type === "patch_apply_end" ? payload :
      payload.type === "item_completed" && payload.item?.type === "FileChange" ? payload.item : null;
    if (!change) return;
    acc.patchCalls.delete(change.call_id || change.id);
    if (change.success === false || (change.status ? change.status !== "completed" : change.success !== true)) return;
    for (const [file, edit] of Object.entries(change.changes || {})) {
      if (edit?.type === "delete") record(file, true);
      if (edit?.type === "add" || edit?.type === "update") {
        if (edit.move_path) record(file, true);
        record(edit.move_path || file);
      }
    }
    return;
  }
  // 部分旧日志只有工具调用和回执。只读取同一调用的成功清单，不从对话、脚本或补丁正文猜文件。
  if (type !== "response_item" || !payload?.call_id) return;
  if (payload.name === "apply_patch" && ["function_call", "custom_tool_call"].includes(payload.type)) {
    if (!payload.status || payload.status === "completed") acc.patchCalls.add(payload.call_id);
    return;
  }
  if (!["function_call_output", "custom_tool_call_output"].includes(payload.type) ||
      !acc.patchCalls.delete(payload.call_id)) return;
  if (payload.success === false || (payload.status && payload.status !== "completed")) return;
  let result = payload.output;
  if (typeof result === "string" && result.trimStart().startsWith("{")) result = JSON.parse(result);
  if (result?.success === false || (result?.metadata && result.metadata.exit_code !== 0)) return;
  const text = result?.output ?? result;
  if (typeof text !== "string" || !/^Success\. Updated the following files:\r?\n/.test(text)) return;
  for (const [, op, file] of text.matchAll(/^([AMD]) (.+)$/gm)) record(file, op === "D");
}

class CodexProvider extends BaseProvider {
  // 初始化 Codex 提供器，关联 `~/.codex` 下的 SQLite 状态库、标题索引、全局状态与线程写锁目录
  constructor({ baseHome = HOME } = {}) {
    super({
      baseHome,
      id: "codex",
      name: "Codex",
      shortName: "Codex",
      extensionId: "openai.chatgpt",
      flagshipModel: "Codex",
      desktopAppPaths: ["/Applications/Codex.app", "/Applications/ChatGPT.app"],
    });
    this._rootDir = path.join(baseHome, ".codex");
    this._stateDb = path.join(this._rootDir, "state_5.sqlite");
    this._legacyDb = path.join(this._rootDir, "sqlite", "codex.db");
    this._indexPath = path.join(this._rootDir, "session_index.jsonl");
    this._globalStatePath = path.join(this._rootDir, ".codex-global-state.json");
    this._globalStateSqlitePath = path.join(this._rootDir, ".codex-global-state.sqlite");
    this._locksDir = path.join(this._rootDir, "thread-writer-locks");
    this.sessionFolders = new CodexSessionFolders(this);
  }

  dispose() {
    this.sessionFolders.disposed = true;
    super.dispose();
  }

  // 旧会话续聊仍向原日期目录追加。只补查当前列表中的旧日志，无需遍历整个历史目录。
  computeFingerprint() {
    const now = new Date();
    const todayRolloutsDir = path.join(
      this._rootDir,
      "sessions",
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    );
    const olderRollouts = [];
    for (const { filePath } of this._snapshot?.sessions || []) {
      if (filePath && path.dirname(filePath) !== todayRolloutsDir) olderRollouts.push(statToken(filePath));
    }
    return [
      statToken(this._stateDb),
      statToken(`${this._stateDb}-wal`),
      statToken(this._indexPath),
      statToken(this._globalStatePath),
      statToken(path.join(this._rootDir, "archived_sessions")),
      statDirFilesToken(this._locksDir, (n) => n.endsWith(".lock")),
      statDirFilesToken(todayRolloutsDir, (n) => n.endsWith(".jsonl")),
      olderRollouts.join(","),
      statToken(`${this._legacyDb}-wal`),
    ].join("|");
  }

  // 返回需要挂载文件监听的 `~/.codex` 子目录及文件匹配规则
  getWatchTargets() {
    const targets = [
      {
        dir: this._rootDir,
        recursive: false,
        match: (f) =>
          f.includes("state_5.sqlite") ||
          f.includes("thread_history_1.sqlite") ||
          f.includes("session_index.jsonl") ||
          f.includes(".codex-global-state"),
      },
      {
        dir: path.join(this._rootDir, "sessions"),
        recursive: true,
        match: (f) => f.endsWith(".jsonl"),
      },
      {
        dir: path.join(this._rootDir, "archived_sessions"),
        recursive: false,
        match: (f) => f.endsWith(".jsonl"),
      },
      {
        dir: this._locksDir,
        recursive: false,
        match: (f) => f.endsWith(".lock"),
      },
      {
        dir: path.join(this._rootDir, "sqlite"),
        recursive: false,
        match: (f) => f.includes("codex.db"),
      },
    ];
    return targets;
  }

  // 带缓存读取 `~/.codex/session_index.jsonl` 中的自定义线程标题与更新时间映射表
  _readSessionIndexMap() {
    const sig = statToken(this._indexPath);
    if (sig === "0") return new Map();
    const hit = this._fileCache.get("codex:index", sig);
    if (hit !== undefined) return hit;

    const map = new Map();
    try {
      const raw = fs.readFileSync(this._indexPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj?.id && typeof obj.thread_name === "string" && obj.thread_name.trim()) {
            map.set(String(obj.id).trim(), {
              title: obj.thread_name.trim(),
              updatedAt: parseTimestampMs(obj.updated_at),
            });
          }
        } catch {}
      }
    } catch {}
    return this._fileCache.set("codex:index", sig, map);
  }

  // 文件索引与活动状态共用一次增量扫描。
  _indexRollout(rolloutPath, projectPath) {
    return this._jsonlIndex.scan(
      rolloutPath,
      () => ({ edited: new Set(), read: new Set(), patchCalls: new Set(), activity: "", turnId: "", inputCall: "", ended: false }),
      (line, acc) => {
        // 跟踪原生回合边界，较长工具输出不会覆盖运行或结束事件。
        if (ROLLOUT_EVENT_PATTERN.test(line) || ((acc.inputCall || acc.patchCalls.size) && line.includes("_call_output"))) {
          try {
            const { type, payload } = JSON.parse(line);
            if (type === "event_msg" && ROLLOUT_ACTIVITY.has(payload?.type)) {
              const next = ROLLOUT_ACTIVITY.get(payload.type);
              // 只有新回合可以更换活动轮次。旧版本没有轮次 ID，仍按事件顺序处理。
              const started = payload.type.endsWith("_started");
              const turnId = payload.turn_id || payload.turnId || "";
              if (started) acc.turnId = turnId;
              const sameTurn = !turnId || !acc.turnId || turnId === acc.turnId;
              if (sameTurn && (!next || acc.activity || started || next === "needs_you" && !acc.ended)) {
                acc.activity = next;
                acc.inputCall = "";
                acc.ended = !next;
              }
            } else if (type === "response_item" && payload?.type === "function_call" &&
                       payload.name === "request_user_input" && payload.call_id && !acc.ended) {
              acc.activity = "needs_you";
              acc.inputCall = payload.call_id;
            } else if (type === "response_item" && payload?.type === "function_call_output" &&
                       acc.inputCall && payload.call_id === acc.inputCall) {
              acc.activity = "running";
              acc.inputCall = "";
            } else {
              indexCodexChanges(acc, projectPath, type, payload);
            }
          } catch {}
        }
        if (line.includes("file_path") || line.includes("target_file") || line.includes('"path"')) {
          for (const m of line.matchAll(/"(?:file_path|target_file|path)"\s*:\s*"((?:\/|[A-Za-z]:\\\\?)(?:\\.|[^"\\])+)"/g)) {
            let rawMatched = m[1];
            if (rawMatched.includes("\\")) {
              try {
                rawMatched = JSON.parse(`"${rawMatched}"`);
              } catch {}
            }
            const norm = normalizePath(rawMatched);
            if (norm && !isNoiseFilePath(norm, false)) acc.read.add(norm);
          }
        }
      }, projectPath
    );
  }

  // 增量扫描 Codex rollout 日志，提取该会话新增或修改过的代码文件列表
  _extractRolloutFiles(rolloutPath, sessionId, projectPath, linkRevision = sessionFilesRemapSig(this._baseHome), workingDir = projectPath) {
    const log = statToken(rolloutPath);
    if (log === "0") return finalizeSessionFiles({ sessionKey: "codex:" + sessionId, projectPath, baseHome: this._baseHome });
    const sig = JSON.stringify([log, linkRevision, projectPath, workingDir]);
    const hit = this._fileCache.get(`files:${sessionId}`, sig);
    if (hit !== undefined) return hit;

    const indexed = this._indexRollout(rolloutPath, workingDir);
    const files = finalizeSessionFiles({
      baseHome: this._baseHome,
      sessionKey: `codex:${sessionId}`,
      rawEdited: indexed.edited,
      rawRead: indexed.read,
      projectPath,
    });
    return this._fileCache.set(`files:${sessionId}`, sig, files);
  }

  // 异常退出可能遗漏结束事件，超时或重启前的日志不再标记为运行。
  _inspectRolloutActivity(rolloutPath, rolloutMtimeMs, projectPath = "") {
    const maxAgeMs = Math.min(30 * 60 * 1000, os.uptime() * 1000);
    if (!rolloutPath || !rolloutMtimeMs || Date.now() - rolloutMtimeMs > maxAgeMs) return "";
    return this._indexRollout(rolloutPath, projectPath).activity;
  }

  // 从 rollout JSONL 尾部 32KB 提取纯本地遥测数据（Wk 剩余配额 · tok/s · Cache 命中率 · Context 占用率）
  // Extract pure-local telemetry (Wk %, tok/s, Cache %, Ctx %) from the last 32KB of rollout JSONL
  _extractRolloutTelemetry(rolloutPath, sessionId, model = "") {
    const sig = statToken(rolloutPath);
    if (sig === "0") return model ? { model } : null;
    const hit = this._fileCache.get(`tel:${sessionId}`, sig);
    if (hit !== undefined) return hit;

    const tail = readFileTailUtf8(rolloutPath, 32 * 1024);
    if (!tail) return this._fileCache.set(`tel:${sessionId}`, sig, model ? { model } : null);

    let stepStartMs = 0;
    let cacheHitPct = null;
    let contextUsedPct = null;
    let tokensPerSec = null;
    let weeklyRemainingPct = null;

    for (const line of tail.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const obj = JSON.parse(t);
        const evType = obj?.payload?.type || obj?.type || "";
        const ts = parseTimestampMs(obj.timestamp);
        if (evType === "task_started" || evType === "user_message") {
          if (ts > 0) stepStartMs = ts;
        } else if (evType === "token_count") {
          const info = obj.payload?.info || {};
          const u = info.last_token_usage || info.total_token_usage || {};
          const inp = Number(u.input_tokens) || 0;
          const cached = Number(u.cached_input_tokens) || 0;
          const out = Number(u.output_tokens) || 0;
          const ctxWin = Number(info.model_context_window) || 258400;
          if (inp > 0) {
            cacheHitPct = (Math.min(inp, cached) / inp) * 100;
            contextUsedPct = (inp / ctxWin) * 100;
          }
          const rate = computeStepTokensPerSec(out, stepStartMs, ts);
          if (rate !== null) tokensPerSec = rate;
          const usedPct = obj.payload?.rate_limits?.primary?.used_percent;
          if (typeof usedPct === "number" && Number.isFinite(usedPct)) {
            weeklyRemainingPct = 100 - usedPct;
          }
        }
      } catch {}
    }

    const result = {
      model: model || this.flagshipModel,
      cacheHitPct,
      contextUsedPct,
      tokensPerSec,
      weeklyRemainingPct,
    };
    return this._fileCache.set(`tel:${sessionId}`, sig, result);
  }

  // 迁移只覆盖未归档的主会话，不能受侧栏分页、搜索或手动分组影响。
  _mainThreadFolders(sessionId) {
    if (sessionId !== undefined && !isSafeSessionId(sessionId)) return [];
    const columns = new Set(querySqliteRows(this._stateDb, "PRAGMA table_info(threads)").map(c => c.name));
    return querySqliteRows(this._stateDb,
      `SELECT ${["id", "cwd", ...creationFields(columns)].join(", ")} FROM threads
       WHERE archived = 0 AND ${MAIN_THREAD_SQL}
         ${sessionId ? "AND id = ?" : ""}`, sessionId ? [sessionId] : []);
  }

  // 按原生线程 ID 查询真实工作目录，不受最近会话数量或项目展示归属影响。
  findHandoffThread(id) {
    if (typeof id !== "string" || !id) return null;
    const columns = new Set(querySqliteRows(this._stateDb, "PRAGMA table_info(threads)").map(c => c.name));
    const [row] = querySqliteRows(this._stateDb,
      `SELECT ${["id", "cwd", "title", ...creationFields(columns)].join(", ")} FROM threads
       WHERE id = ? AND archived = 0
         AND ${MAIN_THREAD_SQL}
       LIMIT 1`, [id]);
    if (!row) return null;
    const projectPath = this.sessionFolders.destination(row);
    return projectPath ? { id: row.id, harness: this.id, projectPath, title: row.title || "" } : null;
  }

  // Resolve group members by their stable native thread IDs, including older threads outside Recents.
  findHistoryThread(id, { includeArchived = false } = {}) {
    if (!isSafeSessionId(id)) return null;
    // Older databases omit title, source or archived, while newer ones also store a custom name.
    const [row] = querySqliteRows(this._stateDb, "SELECT * FROM threads WHERE id = ? LIMIT 1", [id]);
    if ((!row || Number(row.archived)) && !includeArchived) return null;
    if (row?.source === "subagent") return null;
    if (typeof row?.source === "string" && row.source.trimStart().startsWith("{")) {
      try {
        if (Object.hasOwn(JSON.parse(row.source), "subagent")) return null;
      } catch { /* A free-form source value is valid in older databases. */ }
    }
    let filePath = normalizePath(row?.rollout_path);
    if (includeArchived && (!filePath || !fs.existsSync(filePath))) {
      const dir = path.join(this._rootDir, "archived_sessions");
      try {
        const archived = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() &&
          (entry.name === path.basename(filePath) || entry.name.endsWith("-" + id + ".jsonl")));
        if (archived.length === 1) filePath = path.join(dir, archived[0].name);
      } catch { /* The reader reports the unavailable source alongside the remaining histories. */ }
    }
    if (!row && !filePath) return null;
    return {
      id, harness: this.id, title: codexThreadTitle(row || { id }, this._readSessionIndexMap()),
      projectPath: normalizePath(row?.cwd), filePath,
    };
  }

  // 先匹配原生工作目录及其符号链接别名，再仅查询这些目录的活动主线程和标题。
  listHandoffThreads(projectPath) {
    const cwdRows = querySqliteRows(this._stateDb, "SELECT DISTINCT cwd FROM threads WHERE archived = 0");
    const aliases = cwdRows.map(r => r.cwd).filter(cwd => sameHandoffProject(projectPath, cwd) ||
      sameHandoffProject(projectPath, applyPathRemaps(cwd, this._baseHome)));
    if (!aliases.length) return [];
    const columns = new Set(querySqliteRows(this._stateDb, "PRAGMA table_info(threads)").map(c => c.name));
    const fields = ["name", "title", "first_user_message", "preview"].filter(key => columns.has(key));
    const times = ["recency_at_ms", "updated_at_ms", "updated_at"].filter(key => columns.has(key))
      .map(key => key === "updated_at" ? "updated_at * 1000" : key);
    const sortMs = times.length ? `COALESCE(${times.join(", ")}, 0)` : "0";
    const rows = querySqliteRows(this._stateDb,
      `SELECT ${["id", "cwd", ...creationFields(columns), ...fields].join(", ")}, ${sortMs} AS sort_ms FROM threads
       WHERE archived = 0 AND cwd IN (SELECT value FROM json_each(?))
         AND ${MAIN_THREAD_SQL}
       ORDER BY sort_ms DESC, id`, [JSON.stringify(aliases)]);
    const index = this._readSessionIndexMap();
    return rows.filter(row => sameHandoffProject(projectPath, this.sessionFolders.destination(row)))
      .map(row => ({ id: row.id, title: codexThreadTitle(row, index) }));
  }

  // 从 `state_5.sqlite`（及回退旧库）聚合读取 Codex 的真实项目与未归档主对话列表
  readStorage({ linkRevision = sessionFilesRemapSig(this._baseHome), limit = 50, hideAutomatedReviews = true }) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const projectsMap = new Map();
    const aliasToKey = new Map();
    const threadAssignmentMap = new Map();

    // 1. 以 state_5.sqlite 的 projects 表为准，避免已删除的项目从旧 JSON 状态里“复活”
    // Treat state_5.sqlite projects as authoritative so deleted projects never resurrect
    const projRows = querySqliteRows(
      this._stateDb,
      "SELECT id, name, metadata, updated_at_ms FROM projects ORDER BY position ASC, updated_at_ms DESC"
    );
    const rootRows = querySqliteRows(
      this._stateDb,
      "SELECT project_id, path FROM project_roots ORDER BY position ASC"
    );
    const rootsByProj = new Map();
    for (const r of rootRows) {
      if (!rootsByProj.has(r.project_id) && r.path) {
        rootsByProj.set(r.project_id, normalizePath(r.path));
      }
    }

    const inferredHome = this._rootDir ? path.dirname(this._rootDir) : HOME;
    for (const r of projRows) {
      const rawId = String(r.id || "").trim();
      if (!rawId) continue;
      const folderPath = rootsByProj.get(rawId) || "";
      if (folderPath && isStandaloneScratchDir(folderPath, inferredHome, { explicitProject: true })) continue;
      const proj = createProject({
        harness: this.id,
        rawId,
        name: String(r.name || "").trim(),
        path: folderPath,
        updatedAt: parseTimestampMs(r.updated_at_ms),
      });
      projectsMap.set(rawId, proj);
      aliasToKey.set(rawId, rawId);

      // 建立旧版 localProjectId / ChatGPT g-p-* 项目 ID 到主键的别名映射
      // Map legacy localProjectId and ChatGPT g-p-* IDs back to the canonical SQLite row
      if (typeof r.metadata === "string" && r.metadata.startsWith("{")) {
        try {
          const meta = JSON.parse(r.metadata);
          if (meta["codex.localProjectId"]) aliasToKey.set(String(meta["codex.localProjectId"]), rawId);
          if (typeof meta["codex.chatGptBacking"] === "string") {
            const backing = JSON.parse(meta["codex.chatGptBacking"]);
            if (backing?.projectId) aliasToKey.set(String(backing.projectId), rawId);
          }
        } catch {}
      }
      if (folderPath) {
        const base = path.basename(folderPath);
        if (base.startsWith("g-p-")) aliasToKey.set(base, rawId);
      }
    }

    // 2. 补充读取 .codex-global-state.json 里的会话归属关系
    // Pull thread-to-project assignments and fallback aliases from global state JSON
    const hadSqliteProjects = projRows.length > 0;
    if (fs.existsSync(this._globalStatePath)) {
      try {
        const gs = JSON.parse(fs.readFileSync(this._globalStatePath, "utf8"));
        const localProjs = gs?.["local-projects"] || {};
        for (const [lpId, lp] of Object.entries(localProjs)) {
          if (!lp || typeof lp !== "object" || aliasToKey.has(lpId)) continue;
          const root0 = Array.isArray(lp.rootPaths) && lp.rootPaths[0] ? normalizePath(lp.rootPaths[0]) : "";
          if (root0 && isStandaloneScratchDir(root0, inferredHome, { explicitProject: true })) continue;
          let matchedKey = null;
          for (const [k, existing] of projectsMap.entries()) {
            if (existing.name === lp.name || (root0 && existing.path === root0)) {
              matchedKey = k;
              break;
            }
          }
          if (matchedKey) {
            aliasToKey.set(lpId, matchedKey);
          } else if (!hadSqliteProjects) {
            projectsMap.set(
              lpId,
              createProject({
                harness: this.id,
                rawId: lpId,
                name: String(lp.name || ""),
                path: root0,
                updatedAt: parseTimestampMs(lp.updatedAt),
              })
            );
            aliasToKey.set(lpId, lpId);
          }
        }

        const assignments = gs?.["thread-project-assignments"] || {};
        for (const [tid, info] of Object.entries(assignments)) {
          if (info?.projectId) {
            const mapped = aliasToKey.get(String(info.projectId)) || String(info.projectId);
            threadAssignmentMap.set(tid, mapped);
          }
        }
      } catch {}
    }

    const indexTitles = this._readSessionIndexMap();

    // 3. 在 SQL 层过滤内部子代理线程（thread_spawn/guardian）与自动 review，与 Codex 原生 Recents 保持一致
    // Exclude internal subagent child threads & automated reviews in SQL, matching native Codex Recents
    const reviewFilter = hideAutomatedReviews
      ? "AND lower(COALESCE(model, '')) NOT LIKE '%auto-review%' AND lower(COALESCE(NULLIF(name,''), NULLIF(title,''), '')) != 'guardian review'"
      : "";
    const threadRows = querySqliteRows(
      this._stateDb,
      `SELECT id, name, title, first_user_message, preview, cwd, model, project_id, is_pinned, rollout_path, tokens_used,
              COALESCE(recency_at_ms, updated_at_ms, updated_at * 1000) AS sort_ms
       FROM threads
       WHERE archived = 0
         AND ${MAIN_THREAD_SQL}
         ${reviewFilter}
       ORDER BY sort_ms DESC
       LIMIT ${safeLimit}`
    );

    const seenIds = new Set();
    const sessions = [];

    const attach = ({
      id,
      title,
      folderPath,
      updatedAt,
      model,
      rawProjectId,
      pinned,
      rolloutPath,
      tokensUsed = 0,
    }) => {
      if (!id || seenIds.has(id)) return;
      seenIds.add(id);

      // Codex 数据库里每条对话都有默认工作目录 cwd，但只有 project_id（或旧版 thread-project-assignments）非空时，
      // 才代表用户真正在某个 Codex Project 里发起了对话；其余普通对话一律归入独立对话（CONVERSATIONS），
      // 绝不按 cwd 前缀强行塞进某个项目，也绝不拿 cwd 伪造假项目套壳。
      let projKey = "";
      const isScratchCwd = Boolean(folderPath && isStandaloneScratchDir(folderPath, inferredHome, { explicitProject: true }));
      const assigned = isScratchCwd ? "" : rawProjectId || threadAssignmentMap.get(id) || "";
      if (assigned) {
        const mapped = aliasToKey.get(assigned) || assigned;
        if (projectsMap.has(mapped)) {
          projKey = mapped;
        } else if (folderPath) {
          for (const [k, p] of projectsMap.entries()) {
            if (!p.isVirtual && p.path && p.path === folderPath) {
              projKey = k;
              break;
            }
          }
        }
      }
      if (!projKey) {
        projKey = "codex-global";
        if (!projectsMap.has(projKey)) {
          projectsMap.set(
            projKey,
            createProject({
              harness: this.id,
              rawId: projKey,
              name: "Codex Sessions",
              path: "",
              isVirtual: true,
              updatedAt,
            })
          );
        }
      }

      const proj = projectsMap.get(projKey);
      // 项目决定侧栏归属，日志里的相对路径优先按该线程实际工作目录解析。
      const workingDir = folderPath || proj.path;
      let liveUpdatedAt = updatedAt;
      let rolloutMtimeMs = 0;
      if (rolloutPath) {
        try {
          const st = fs.statSync(rolloutPath);
          rolloutMtimeMs = st.mtimeMs;
          if (st.mtimeMs > liveUpdatedAt) liveUpdatedAt = Math.floor(st.mtimeMs);
        } catch {}
      }
      const session = createSession({
        id,
        harness: this.id,
        title,
        project: proj,
        folderPath,
        updatedAt: liveUpdatedAt,
        meta: model || "",
        tokensUsed,
        telemetry: this._extractRolloutTelemetry(rolloutPath, id, model),
        activityState: this._inspectRolloutActivity(rolloutPath, rolloutMtimeMs, workingDir),
        pinned: Boolean(pinned),
        canPin: fs.existsSync(this._stateDb),
        canArchive: true,
        filePath: rolloutPath || "",
        files: this._extractRolloutFiles(rolloutPath, id, proj.path || folderPath, linkRevision, workingDir),
      });
      sessions.push(session);
      proj.sessions.push(session);
      if (liveUpdatedAt > proj.updatedAt) proj.updatedAt = liveUpdatedAt;
    };

    for (const row of threadRows) {
      const id = String(row.id || "").trim();
      attach({
        id,
        title: codexThreadTitle(row, indexTitles),
        folderPath: normalizePath(row.cwd),
        updatedAt: parseTimestampMs(row.sort_ms),
        model: String(row.model || "").trim(),
        rawProjectId: String(row.project_id || "").trim(),
        pinned: Boolean(row.is_pinned),
        rolloutPath: normalizePath(row.rollout_path),
        tokensUsed: Number(row.tokens_used || 0),
      });
    }

    // 4. 仅在不存在新版 state_5.sqlite 时才回退读取旧版 codex.db；
    //    新版 Codex 删除线程后不会清空旧版 thread_timeline_ledger 缓存，避免已删会话以“幽灵缓存”复活
    // Only fall back to legacy sqlite/codex.db when state_5.sqlite is absent;
    // otherwise deleted threads resurrect as undeletable ghost entries from stale timeline cache
    const hasStateDb = fs.existsSync(this._stateDb);
    const ledgerRows = hasStateDb
      ? []
      : querySqliteRows(
          this._legacyDb,
          "SELECT thread_id, sequence, payload_json FROM thread_timeline_ledger ORDER BY thread_id, sequence ASC"
        );
    if (ledgerRows.length > 0) {
      const byThread = new Map();
      for (const r of ledgerRows) {
        const tid = String(r.thread_id || "").trim();
        if (!tid || seenIds.has(tid)) continue;
        let payload;
        try {
          payload = JSON.parse(r.payload_json);
        } catch {
          continue;
        }
        const cur = byThread.get(tid) || { title: "", updatedAt: 0 };
        const ts = parseTimestampMs(payload.occurredAtMs || payload.startedAtMs);
        if (ts > cur.updatedAt) cur.updatedAt = ts;
        if (!cur.title && payload.role === "user" && typeof payload.text === "string" && payload.text.trim()) {
          cur.title = payload.text.trim();
        }
        byThread.set(tid, cur);
      }
      for (const [tid, info] of byThread.entries()) {
        const idx = indexTitles.get(tid);
        const title = idx?.title || info.title;
        if (!title) continue;
        attach({
          id: tid,
          title: cleanTitle(title, `Codex (${tid.slice(0, 8)})`),
          folderPath: "",
          updatedAt: Math.max(info.updatedAt || 0, idx?.updatedAt || 0),
          model: "",
          rawProjectId: "",
          pinned: false,
          rolloutPath: "",
        });
      }
    }

    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { projects: Array.from(projectsMap.values()), sessions: sessions.slice(0, safeLimit) };
  }

  // 查找本机可用的 `codex` 命令行二进制（含 `openai.chatgpt` 扩展自带内置二进制）
  resolveCliBinary(vscodeApi) {
    const subdirs =
      process.platform === "win32"
        ? ["windows-x86_64", "windows-aarch64"]
        : process.platform === "darwin"
          ? ["macos-aarch64", "macos-x64"]
          : ["linux-x86_64", "linux-aarch64"];
    const binName = process.platform === "win32" ? "codex.exe" : "codex";
    const candidates = this._collectBundledCliCandidates(
      vscodeApi,
      "openai.chatgpt-",
      subdirs.map((sub) => path.join("bin", sub, binName))
    );
    return findBinary("codex", candidates);
  }

  // 组装在集成终端中启动或恢复指定 Codex 会话的程序路径及逐项参数
  buildTerminalCommand(cliBin, { sessionId, projectPath, prompt } = {}) {
    const parts = [cliBin];
    if (sessionId) {
      parts.push("resume", sessionId);
    } else if (projectPath) {
      parts.push("-C", projectPath);
    }
    if (prompt) parts.push(prompt);
    return parts;
  }

  // 探测指定 Codex 线程的本地四态忙闲状态："active"（确认活跃写入/未终结）、"idle"（有完整终态证据）、"unreadable"（数据库锁竞争或磁盘读取失败）、"absent"（无本地历史且无冲突）
  _probeThreadTurnActivity(sessionId) {
    const cleanId = String(sessionId || "").trim().replace(/[^a-zA-Z0-9._:-]/g, "");
    if (!cleanId) return "unreadable";
    let rp = "";
    if (fs.existsSync(this._stateDb)) {
      let db = null;
      try {
        const { DatabaseSync } = require("node:sqlite");
        db = new DatabaseSync(this._stateDb, { open: true, readOnly: true });
        db.exec("PRAGMA busy_timeout = 35;");
        const activeTbl = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'active_chat_turns' LIMIT 1")
          .get();
        if (activeTbl?.name) {
          const quotedActiveTbl = `"${String(activeTbl.name).replace(/"/g, '""')}"`;
          const rawCols = db
            .prepare(`PRAGMA table_info(${quotedActiveTbl})`)
            .all()
            .map((c) => String(c?.name || "").trim())
            .filter(Boolean);
          const colByLower = new Map(rawCols.map((c) => [c.toLowerCase(), c]));
          const matchedKey = ["thread_id", "session_id", "conversation_id"].find((col) => colByLower.has(col));
          const idCol = matchedKey ? `"${colByLower.get(matchedKey).replace(/"/g, '""')}"` : "";
          if (!idCol) {
            const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quotedActiveTbl}`).get();
            if (Number(cntRow?.cnt || 0) > 0) return "active";
          } else {
            const hitRow = db.prepare(`SELECT 1 FROM ${quotedActiveTbl} WHERE ${idCol} = ? LIMIT 1`).get(cleanId);
            if (hitRow) return "active";
          }
        }
        const threadsTbl = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'threads' LIMIT 1")
          .get();
        if (threadsTbl?.name) {
          const quotedThreadsTbl = `"${String(threadsTbl.name).replace(/"/g, '""')}"`;
          const rawTCols = db
            .prepare(`PRAGMA table_info(${quotedThreadsTbl})`)
            .all()
            .map((c) => String(c?.name || "").trim())
            .filter(Boolean);
          const tColByLower = new Map(rawTCols.map((c) => [c.toLowerCase(), c]));
          const idKey = tColByLower.get("id");
          const rpKey = tColByLower.get("rollout_path");
          if (idKey && rpKey) {
            const qId = `"${idKey.replace(/"/g, '""')}"`;
            const qRp = `"${rpKey.replace(/"/g, '""')}"`;
            const tRow = db
              .prepare(`SELECT ${qRp} AS rollout_path FROM ${quotedThreadsTbl} WHERE ${qId} = ? LIMIT 1`)
              .get(cleanId);
            if (tRow?.rollout_path) {
              rp = normalizePath(tRow.rollout_path);
            }
          }
        }
      } catch {
        return "unreadable";
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
    if (!rp || !fs.existsSync(rp)) {
      const sessionsRoot = path.join(this._rootDir, "sessions");
      if (fs.existsSync(sessionsRoot)) {
        try {
          const suffix = `-${cleanId}.jsonl`;
          for (const yr of fs.readdirSync(sessionsRoot).sort().reverse()) {
            const yrDir = path.join(sessionsRoot, yr);
            if (!fs.statSync(yrDir, { throwIfNoEntry: false })?.isDirectory()) continue;
            for (const mo of fs.readdirSync(yrDir).sort().reverse()) {
              const moDir = path.join(yrDir, mo);
              if (!fs.statSync(moDir, { throwIfNoEntry: false })?.isDirectory()) continue;
              for (const dy of fs.readdirSync(moDir).sort().reverse()) {
                const dyDir = path.join(moDir, dy);
                if (!fs.statSync(dyDir, { throwIfNoEntry: false })?.isDirectory()) continue;
                const hit = fs.readdirSync(dyDir).find((f) => f.endsWith(suffix));
                if (hit) {
                  rp = path.join(dyDir, hit);
                  break;
                }
              }
              if (rp) break;
            }
            if (rp) break;
          }
        } catch {
          return "unreadable";
        }
      }
    }
    if (!rp || !fs.existsSync(rp)) {
      return "absent";
    }
    try {
      const st = fs.statSync(rp);
      if (!st.isFile() || st.size <= 0) return "active";
      const tailText = readFileTailUtf8(rp, 65536);
      if (!tailText || !tailText.endsWith("\n")) return "active";
      const nonEmptyLines = tailText.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (!nonEmptyLines.length) return "active";
      JSON.parse(nonEmptyLines.at(-1));
      const terminalTurnEvents = new Set(["task_complete", "turn_complete", "turn_aborted"]);
      const nonIdleSubsequentEvents = new Set([
        "task_started",
        "turn_started",
        "user_message",
        "agent_message",
        "agent_reasoning",
        "exec_command_begin",
        "mcp_tool_call_begin",
        "patch_apply_begin",
        "exec_approval_request",
        "apply_patch_approval_request",
        "request_user_input",
        "request_permissions",
      ]);
      const truncatedHead = st.size > Buffer.byteLength(tailText, "utf8");
      const openTurns = new Set();
      const completedTurns = new Set();
      let sawTerminal = false;
      let unkeyedActive = false;
      for (let i = 0; i < nonEmptyLines.length; i++) {
        let rec;
        try {
          rec = JSON.parse(nonEmptyLines[i]);
        } catch (parseErr) {
          if (i === 0 && truncatedHead) continue;
          throw parseErr;
        }
        if (rec?.type === "event_msg") {
          const evType = String(rec.payload?.type || "").trim();
          const turnId = String(rec.payload?.turn_id || rec.payload?.turnId || "").trim();
          if (terminalTurnEvents.has(evType)) {
            sawTerminal = true;
            if (turnId) {
              const wasDuplicateCompleted = completedTurns.has(turnId) && !openTurns.has(turnId);
              openTurns.delete(turnId);
              completedTurns.add(turnId);
              if (!wasDuplicateCompleted && openTurns.size === 0) {
                unkeyedActive = false;
              }
            } else {
              openTurns.clear();
              unkeyedActive = false;
            }
          } else if (
            nonIdleSubsequentEvents.has(evType) ||
            evType.endsWith("_request") ||
            evType.endsWith("_begin") ||
            evType.endsWith("_started")
          ) {
            if (turnId) {
              openTurns.add(turnId);
              completedTurns.delete(turnId);
            } else {
              unkeyedActive = true;
            }
          }
        } else if (rec?.type === "response_item") {
          const pType = String(rec.payload?.type || "").trim();
          const role = String(rec.payload?.role || "").trim();
          const itemStatus = String(rec.payload?.status || "").trim();
          if (
            role === "user" ||
            pType === "function_call" ||
            pType === "custom_tool_call" ||
            pType.endsWith("_call") ||
            itemStatus === "in_progress"
          ) {
            unkeyedActive = true;
          }
        }
      }
      if (!sawTerminal || openTurns.size > 0 || unkeyedActive) return "active";
      const idx = this._indexRollout(rp, "");
      if (!idx || idx.activity === "running" || idx.activity === "needs_you") return "active";
      return "idle";
    } catch {
      return "active";
    }
  }

  // 检查指定 Codex 线程是否正处于运行中的活跃轮次或缺乏空闲证据（用于释放写锁前保守拦截）
  _isThreadActivelyRunningTurn(sessionId) {
    return this._probeThreadTurnActivity(sessionId) !== "idle";
  }

  // 校验指定 Codex 线程在本地数据库中是否仍然存活且未归档，防止有效精读线程被误丢弃导致另开新框
  // Check whether a Codex thread ID still exists on disk and is unarchived so persistent Deep-Read IDs are never dropped
  hasSessionOnDisk(sessionId, queryOptions = {}) {
    const cleanId = String(sessionId || "").trim().replace(/[^a-zA-Z0-9._:-]/g, "");
    if (!cleanId) return false;
    if (fs.existsSync(this._stateDb)) {
      const rows = querySqliteRows(
        this._stateDb,
        `SELECT id, archived FROM threads WHERE id = '${cleanId}' LIMIT 1`,
        [],
        queryOptions
      );
      if (rows.length > 0) return Number(rows[0].archived || 0) === 0;
    }
    return this._readSessionIndexMap().has(cleanId);
  }

  // 同步写入 ~/.codex/session_index.jsonl 标题索引，确保即使 app-server 自动改写数据库标题，固定精读标题依然稳定不变
  // Persist canonical thread title in `~/.codex/session_index.jsonl` so auto-titlers never clobber "AI 情报精读"
  _appendSessionIndexTitle(sessionId, newTitle) {
    if (!sessionId || !newTitle) return false;
    try {
      fs.mkdirSync(path.dirname(this._indexPath), { recursive: true });
      fs.appendFileSync(
        this._indexPath,
        JSON.stringify({ id: sessionId, thread_name: newTitle, updated_at: new Date().toISOString() }) + "\n",
        "utf8"
      );
      return true;
    } catch {
      return false;
    }
  }

  // 路由解析期间可能切换窗口或点击另一条会话，交付前后都要检查导航是否仍有效。
  async _openWindowRoute(vscodeApi, target, isCurrent, refresh = false, onApplied = null) {
    try {
      if (!isCurrent()) return false;
      const route = await resolveCodexWindowRoute(vscodeApi, target, refresh);
      if (!isCurrent()) return false;
      const ok = (await vscodeApi.env.openExternal(route)) !== false && isCurrent();
      if (ok && typeof onApplied === "function") onApplied();
      return ok;
    } catch {
      return false;
    }
  }

  // 真实墙钟短等待（不经过可被测试覆盖的 `_sleep`，用于限制挂起路由队列的最大等待窗口）
  _waitRealMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }

  // 带截止时间上限的窗口路由补偿调用，避免原生 openExternal 挂起突破总预算或引发看门狗超时
  async _openWindowRouteBounded(vscodeApi, target, isCurrent, timeoutMs = 300) {
    const cap = Math.max(0, Number(timeoutMs) || 0);
    if (cap <= 0) return "timeout";
    const routeCall = this._openWindowRoute(vscodeApi, target, isCurrent);
    return Promise.race([
      routeCall.then((ok) => (ok ? "ok" : "rejected")),
      this._waitRealMs(cap).then(() => "timeout"),
    ]);
  }

  // 检查自动路由在途期间 `Codex.log` 是否记录了用户直接在原生面板切往另一会话或首页（保留最后一次原生用户意图）
  _detectInterveningNativeSwitch(logPath, startOffset, targetThreadId, expectedKind = "session") {
    if (!logPath || startOffset < 0 || !fs.existsSync(logPath)) return null;
    try {
      const endSize = fs.statSync(logPath).size;
      if (endSize <= startOffset) return null;
      const readLen = Math.min(65536, endSize - startOffset);
      const fd = fs.openSync(logPath, "r");
      let slice = "";
      try {
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, endSize - readLen);
        slice = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const events = [];
      for (const line of slice.split(/\r?\n/)) {
        if (!line) continue;
        const uriMatch = line.match(/Handling URI.*?path=([^\s&?#]+)/);
        if (uriMatch) {
          const rawPath = uriMatch[1];
          if (rawPath === "/") {
            events.push({ source: "uri", kind: "home", path: "/", sessionId: "" });
          } else {
            const localMatch = rawPath.match(/^\/local\/([0-9a-zA-Z._:-]+)/);
            if (localMatch) {
              const sid = decodeURIComponent(localMatch[1]);
              if (sid) {
                events.push({ source: "uri", kind: "session", path: `/local/${encodeURIComponent(sid)}`, sessionId: sid });
              }
            }
          }
          continue;
        }
        const curMatch = line.match(/\bcurrentConversationId=([^\s]+)/);
        if (curMatch && curMatch[1] !== "null" && curMatch[1] !== "undefined") {
          const sid = curMatch[1];
          events.push({ source: "state", kind: "session", path: `/local/${encodeURIComponent(sid)}`, sessionId: sid });
        }
      }
      if (!events.length) return null;
      if (expectedKind === "home") {
        // 剥离本条临时首页路由自身产生的至多一次根路由落地，再剥离尾部来自旧会话的被动 state 回显，
        // 但严格保留显式 `Handling URI path=/local/<id>`（含用户原生点回同一 A 的操作）与切往其它会话的事件。
        if (
          events.length &&
          events[events.length - 1].source === "uri" &&
          events[events.length - 1].kind === "home"
        ) {
          events.pop();
        }
        while (
          events.length &&
          events[events.length - 1].source === "state" &&
          events[events.length - 1].sessionId === targetThreadId
        ) {
          events.pop();
        }
        if (!events.length) return null;
        const finalDuringHome = events[events.length - 1];
        if (finalDuringHome.kind === "home") return finalDuringHome;
        if (
          finalDuringHome.kind === "session" &&
          finalDuringHome.sessionId &&
          (finalDuringHome.source === "uri" || finalDuringHome.sessionId !== targetThreadId)
        ) {
          return finalDuringHome;
        }
        return null;
      }
      // 区分路由落地（source:"uri"）与紧随其后的面板状态回显（source:"state"）：
      // 先剥离尾部属于本条重开命令产生的同 ID 状态回显，再最多剥离一次尾部同 ID 路由落地，
      // 既能识别原生 B 后“路由 A + 状态回显 A”双观测，又不会误删用户主动先切 B 再切 A 的真实选择。
      while (
        events.length &&
        events[events.length - 1].source === "state" &&
        events[events.length - 1].sessionId === targetThreadId
      ) {
        events.pop();
      }
      if (
        events.length &&
        events[events.length - 1].source === "uri" &&
        events[events.length - 1].kind === "session" &&
        events[events.length - 1].sessionId === targetThreadId
      ) {
        events.pop();
      }
      if (!events.length) return null;
      const finalNative = events[events.length - 1];
      if (finalNative.kind === "home") return finalNative;
      if (finalNative.kind === "session" && finalNative.sessionId && finalNative.sessionId !== targetThreadId) {
        return finalNative;
      }
      return null;
    } catch {
      return null;
    }
  }

  // 串行化窗口级 `vscode.open` 路由命令，确保后续用户手动点击能等待前一条未落地路由收尾后再覆盖到最终目标（同时设置真实超时上限防止挂起死锁）
  _runTrackedVscodeOpen(vscodeApi, uri) {
    const run = Promise.resolve().then(() => vscodeApi.commands.executeCommand("vscode.open", uri));
    const settled = Promise.race([
      run.then(
        () => undefined,
        () => undefined
      ),
      this._waitRealMs(180),
    ]);
    const prev = this._pendingRouteTransition;
    let tracked = null;
    tracked = (prev ? prev.then(() => settled) : settled).finally(() => {
      if (this._pendingRouteTransition === tracked) {
        this._pendingRouteTransition = null;
      }
    });
    this._pendingRouteTransition = tracked;
    return run;
  }

  // 在当前窗口打开指定线程或新建对话。
  async launchInExtension(vscodeApi, { sessionId, isNew, refresh = false, canRestore } = {}) {
    const navigation = Symbol();
    this._navigationRequest = navigation;
    const isCurrent = () => this._navigationRequest === navigation && vscodeApi.window?.state?.focused !== false &&
      (!canRestore || canRestore());
    if (this._pendingRouteTransition) {
      await Promise.race([this._pendingRouteTransition, this._waitRealMs(180)]);
      if (!isCurrent()) return false;
    }
    if (!(await this._ensureExtensionActive(vscodeApi)) || !isCurrent()) return false;
    const exec = cmd => isCurrent() && this._execCommand(vscodeApi, cmd);

    // 直接切换到右侧 Secondary Side Bar 的 Codex 视图，兼顾旧版 VS Code 侧栏容器
    // Switch the right Secondary Side Bar directly to Codex, falling back to chatgpt.openSidebar
    const focusCodexSidebar = async () => {
      let ok = false;
      if (await exec("workbench.view.extension.codexSecondaryViewContainer")) ok = true;
      if (await exec("chatgpt.sidebarSecondaryView.focus")) ok = true;
      if (!ok && (await exec("chatgpt.openSidebar"))) ok = true;
      if (!ok && (await exec("chatgpt.sidebarView.focus"))) ok = true;
      return ok;
    };

    if (sessionId) {
      // 先打开目标，再显示容器，避免短暂露出旧会话；同时登记最近手选路由及落地时的日志偏移，防止在途慢路由反抢或忽略更新的原生手选
      const target = "/local/" + encodeURIComponent(sessionId);
      const activeLogPath = String(this._windowCodexLogPath || this._cachedCodexLogState?.logPath || "").trim();
      const manualEntry = { nav: navigation, path: target, sessionId, applied: false, logOffset: -1 };
      this._lastManualNavigation = manualEntry;
      if (
        !(await this._openWindowRoute(vscodeApi, target, isCurrent, refresh, () => {
          manualEntry.applied = true;
          manualEntry.logOffset =
            activeLogPath && fs.existsSync(activeLogPath) ? fs.statSync(activeLogPath).size : -1;
        }))
      ) {
        return false;
      }
      manualEntry.applied = true;
      if (manualEntry.logOffset < 0 && activeLogPath && fs.existsSync(activeLogPath)) {
        manualEntry.logOffset = fs.statSync(activeLogPath).size;
      }
      await exec("workbench.view.extension.codexSecondaryViewContainer");
      return true;
    }
    if (isNew) {
      if (!await focusCodexSidebar()) return false;
      return exec("chatgpt.newChat");
    }
    return focusCodexSidebar();
  }

  // 统一执行侧聊自动路由跳转（临时首页 "/"、回切目标会话 "/local/<id>" 或失败恢复回切）及至多一次的焦点归还补偿：
  // 无论正常返回、前台等待封顶还是超期后后台晚到，均复用同一单次补偿闭环，且比较手选记录与后续原生日志以保留最后一次用户意图
  async _executeCompensatedHandoffOpen(
    vscodeApi,
    {
      windowRoute,
      routePath,
      expectedKind = "session",
      targetThreadId = "",
      handoffNav,
      prepare = null,
      waitCapMs = 0,
      deadline,
      onIntervened = null,
      onLateSettledWithoutIntervention = null,
      onLateHandlerAttached = null,
    }
  ) {
    const activeLogPath = String(this._windowCodexLogPath || this._cachedCodexLogState?.logPath || "").trim();
    const startLogOffset =
      activeLogPath && fs.existsSync(activeLogPath) ? fs.statSync(activeLogPath).size : -1;
    let compensated = false;
    let settled = false;
    const applyCompensationOnce = async (budgetMs) => {
      if (compensated) return { status: "skipped", intervened: false };
      compensated = true;
      if (this._navigationRequest !== handoffNav) {
        onIntervened?.();
        const winningManual = this._lastManualNavigation;
        if (winningManual && winningManual.applied && winningManual.nav === this._navigationRequest) {
          const postManualNative =
            winningManual.logOffset >= 0
              ? this._detectInterveningNativeSwitch(
                  activeLogPath,
                  winningManual.logOffset,
                  targetThreadId,
                  expectedKind
                )
              : null;
          const targetPath = postManualNative ? postManualNative.path : winningManual.path;
          if (targetPath && targetPath !== routePath) {
            if (targetPath === "/" && expectedKind === "home" && this.detectFocusedSession()?.isHomeScreen) {
              return { status: "ok", intervened: true };
            }
            const status = await this._openWindowRouteBounded(
              vscodeApi,
              targetPath,
              () => this._navigationRequest === winningManual.nav && vscodeApi.window?.state?.focused !== false,
              budgetMs
            );
            return { status, intervened: true };
          }
        }
        return { status: "none", intervened: true };
      }
      const interveningNative = this._detectInterveningNativeSwitch(
        activeLogPath,
        startLogOffset,
        targetThreadId,
        expectedKind
      );
      if (interveningNative && this._navigationRequest === handoffNav) {
        onIntervened?.();
        if (interveningNative.path === "/" && expectedKind === "home" && this.detectFocusedSession()?.isHomeScreen) {
          return { status: "ok", intervened: true };
        }
        const status = await this._openWindowRouteBounded(
          vscodeApi,
          interveningNative.path,
          () => this._navigationRequest === handoffNav && vscodeApi.window?.state?.focused !== false,
          budgetMs
        );
        return { status, intervened: true };
      }
      return { status: "none", intervened: false };
    };
    const attachLateSettlement = () => {
      if (settled) return;
      onLateHandlerAttached?.();
      void rawOpen
        .then(async (lateOk) => {
          settled = true;
          if (lateOk === false) return;
          const comp = await applyCompensationOnce(300);
          if (!comp.intervened && typeof onLateSettledWithoutIntervention === "function") {
            await onLateSettledWithoutIntervention();
          }
        })
        .catch(() => {});
    };
    const rawOpen = this._runTrackedVscodeOpen(vscodeApi, windowRoute.with({ path: routePath }));
    const settledPromise = rawOpen
      .catch(() => false)
      .finally(() => {
        settled = true;
      });
    let opened;
    if (waitCapMs > 0) {
      const WAIT_CAP_EXPIRED = Symbol("handoff-open-wait-cap");
      const raced = await Promise.race([
        rawOpen,
        this._waitRealMs(waitCapMs).then(() => WAIT_CAP_EXPIRED),
      ]);
      if (raced === WAIT_CAP_EXPIRED) {
        attachLateSettlement();
        return { opened: null, timedOutWaiting: true, corrStatus: "deferred", intervened: false, settledPromise };
      }
      opened = raced;
      settled = true;
    } else {
      try {
        opened = await (prepare ? prepare(() => rawOpen) : rawOpen);
        settled = true;
      } catch (openErr) {
        attachLateSettlement();
        throw openErr;
      }
    }
    if (opened === false) {
      return { opened: false, corrStatus: "none", intervened: false, settledPromise };
    }
    const corrBudget = Number.isFinite(deadline)
      ? expectedKind === "home"
        ? Math.min(250, Math.max(0, deadline - Date.now()))
        : Math.max(0, deadline - Date.now())
      : 300;
    const comp = await applyCompensationOnce(corrBudget);
    return { opened, corrStatus: comp.status, intervened: comp.intervened, settledPromise };
  }

  // 启动带受管生命周期与权限审批转发的 `codex app-server` 子进程 JSON-RPC 会话
  _spawnAppServerRpcClient(
    vscodeApi,
    { cli, cwd, sideChatHandoff = false, getActiveThreadId = () => "", getOnTurnMessage = () => null }
  ) {
    const child = spawnCliProcess(cli, ["app-server"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this._activeChildren.add(child);

    let nextRpcId = 1;
    let buf = "";
    const pending = new Map();
    let closed = false;

    const cleanupChild = () => {
      if (closed) return;
      closed = true;
      for (const { reject } of pending.values()) {
        reject(new Error("codex app-server closed"));
      }
      pending.clear();
      try {
        child.stdin.end();
      } catch {}
      terminateOwnedChild(child);
    };

    const closeGracefully = () =>
      new Promise((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(killTimer);
          cleanupChild();
          resolve();
        };
        const killTimer = setTimeout(done, 800);
        child.once("close", done);
        try {
          child.stdin.end();
        } catch {
          done();
        }
      });

    const sendRpc = (method, params, timeoutMs = 20000) =>
      new Promise((resolve, reject) => {
        if (closed) throw new Error("codex app-server closed");
        const id = nextRpcId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });

    const replyToServerRequest = async ({ id, method, params }) => {
      let response = { error: { code: -32601, message: "Unsupported Codex client request" } };
      const approval =
        method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval";
      if (approval && params?.threadId === getActiveThreadId()) {
        const detail = [params.reason, params.command, params.cwd, params.grantRoot]
          .filter((value) => typeof value === "string" && value)
          .join("\n");
        let decision = "decline";
        if (detail && vscodeApi.window?.showWarningMessage) {
          const selected = await vscodeApi.window.showWarningMessage(
            method === "item/commandExecution/requestApproval"
              ? "Codex requests permission to run a command"
              : "Codex requests permission to change files",
            { modal: true, detail },
            "Allow once"
          );
          if (selected === "Allow once") decision = "accept";
        }
        response = { result: { decision } };
      } else if (method === "item/permissions/requestApproval") {
        response = { result: { permissions: {}, scope: "turn" } };
      }
      if (!closed) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\n");
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (sideChatHandoff && msg.method && msg.id !== undefined) {
          void replyToServerRequest(msg).catch(cleanupChild);
        } else if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          waiter.resolve(msg);
        } else if (msg.method && msg.id === undefined) {
          getOnTurnMessage()?.(msg);
        }
      }
    });

    child.stderr.resume();
    child.stdin.on("error", cleanupChild);
    child.once("close", () => {
      this._activeChildren.delete(child);
      cleanupChild();
    });
    child.on("error", cleanupChild);

    return {
      child,
      cleanupChild,
      closeGracefully,
      sendRpc,
      isClosed: () => closed,
    };
  }

  // 在 `codex app-server` 会话内恢复指定线程（含面板占锁时的单次补偿根路由释放重试）或新建线程
  async _acquireOrResumeExtensionThread(
    vscodeApi,
    {
      sessionId,
      validCwd,
      allowWorkspaceWrite,
      sideChatHandoff,
      taskDispatch,
      windowRoute,
      handoffNav,
      prepare,
      deadline,
      signal,
      sendRpc,
      cleanupChild,
      hasUserNavigatedDuringHandoff,
      canRefreshThread,
      restoreTempHomeIfOwned,
      tryRestoreTargetRoute,
      setTempHomeState,
    }
  ) {
    let activeThreadId = "";
    let reused = false;
    let usedHomeReleaseRetry = false;

    if (sideChatHandoff && sessionId) {
      let response = await prepare(() => sendRpc("thread/resume", { threadId: sessionId }));
      const focusBeforeHome = response?.error ? this.detectFocusedSession() : null;
      if (
        response?.error &&
        /already has an active writer/i.test(String(response.error.message || "")) &&
        windowRoute &&
        this._navigationRequest === handoffNav &&
        vscodeApi.window?.state?.focused !== false &&
        focusBeforeHome?.sessionId === sessionId &&
        !hasUserNavigatedDuringHandoff(sessionId, focusBeforeHome) &&
        !this._isThreadActivelyRunningTurn(sessionId)
      ) {
        usedHomeReleaseRetry = true;
        setTempHomeState({ tempHomeActive: true });
        const homeOpenRes = await this._executeCompensatedHandoffOpen(vscodeApi, {
          windowRoute,
          routePath: "/",
          expectedKind: "home",
          targetThreadId: sessionId,
          handoffNav,
          prepare,
          deadline,
          onIntervened: () => setTempHomeState({ userIntervenedDuringHandoff: true, tempHomeActive: false }),
          onLateHandlerAttached: () => setTempHomeState({ homeLateHandlerAttached: true }),
          onLateSettledWithoutIntervention: () => tryRestoreTargetRoute(),
        });
        setTempHomeState({
          homeOpenPromise: homeOpenRes.settledPromise,
          homeOpenSettled: true,
          ...(homeOpenRes.opened === false || homeOpenRes.intervened ? { tempHomeActive: false } : {}),
        });
        if (homeOpenRes.corrStatus === "timeout" && Number.isFinite(deadline) && Date.now() >= deadline) {
          throw new Error(
            this._navigationRequest !== handoffNav
              ? "Codex handoff expired while restoring user navigation"
              : "Codex handoff expired while restoring native user selection"
          );
        }
        try {
          const sleepBudget = Number.isFinite(deadline) ? Math.min(420, Math.max(0, deadline - Date.now())) : 420;
          if (sleepBudget <= 0 || signal?.aborted) {
            throw new Error("Codex handoff expired before retry resume");
          }
          await prepare(() => this._sleep(sleepBudget));
          if ((Number.isFinite(deadline) && Date.now() >= deadline) || signal?.aborted) {
            throw new Error("Codex handoff expired before retry resume");
          }
          if (this._isThreadActivelyRunningTurn(sessionId)) {
            throw new Error(`Thread ${sessionId} already has an active writer`);
          }
          response = await prepare(() => sendRpc("thread/resume", { threadId: sessionId }));
          if (this._isThreadActivelyRunningTurn(sessionId)) {
            throw new Error(`Thread ${sessionId} already has an active writer`);
          }
        } catch (retryErr) {
          await restoreTempHomeIfOwned();
          throw retryErr;
        }
      }
      if (response.error || response.result?.thread?.id !== sessionId) {
        await restoreTempHomeIfOwned();
        throw new Error(response.error?.message || "Codex did not resume the requested thread");
      }
      activeThreadId = sessionId;
      reused = true;
    } else if (sessionId) {
      let resumeRes = await sendRpc("thread/resume", { threadId: sessionId }).catch(() => null);
      if (!taskDispatch && (!resumeRes || resumeRes.error) && this.hasSessionOnDisk(sessionId)) {
        if (canRefreshThread(sessionId)) await this._navigateSideChatAway(vscodeApi, sessionId, 0);
        await this._sleep(350);
        resumeRes = await sendRpc("thread/resume", { threadId: sessionId }).catch(() => null);
      }
      if (resumeRes && !resumeRes.error) {
        const resumedId = String(resumeRes.result?.thread?.id || sessionId).trim();
        if (taskDispatch && resumedId !== sessionId) {
          cleanupChild();
          return {
            earlyReturn: {
              ok: false,
              accepted: false,
              dispatched: false,
              error: `Codex resumed unexpected conversation ${resumedId} instead of ${sessionId}`,
            },
          };
        }
        activeThreadId = resumedId;
        reused = true;
      } else if (taskDispatch) {
        cleanupChild();
        return {
          earlyReturn: {
            ok: false,
            accepted: false,
            dispatched: false,
            error: resumeRes?.error?.message || "Codex could not resume the bound conversation",
          },
        };
      }
    }

    if (!activeThreadId) {
      const startRes = await prepare(() =>
        sendRpc("thread/start", {
          cwd: validCwd,
          ...(sideChatHandoff
            ? {}
            : {
                sandbox: allowWorkspaceWrite ? "workspace-write" : "read-only",
                approvalPolicy: "never",
              }),
          ephemeral: false,
        })
      );
      if (sideChatHandoff && startRes?.error) throw new Error(startRes.error.message);
      if (startRes?.error || !startRes?.result?.thread?.id) {
        cleanupChild();
        return { earlyReturn: false };
      }
      activeThreadId = String(startRes.result.thread.id).trim();
    }
    return { activeThreadId, reused, usedHomeReleaseRetry };
  }

  // 提交 `turn/start` 请求并按侧聊即时回执或前台完成模式收尾
  async _submitAndFinalizeExtensionTurn(
    vscodeApi,
    {
      prompt,
      activeThreadId,
      reused,
      usedHomeReleaseRetry,
      sideChatHandoff,
      taskDispatch,
      targetTitle,
      deadline,
      signal,
      onSessionCreated,
      canRefreshThread,
      child,
      cleanupChild,
      closeGracefully,
      sendRpc,
      isClosed,
      setOnTurnMessage,
      markTurnStartPending,
    }
  ) {
    const earlyCompletions = new Map();
    let onCompletion = (id, result) => {
      if (!earlyCompletions.has(id)) earlyCompletions.set(id, result);
    };
    setOnTurnMessage(({ method, params }) => {
      if (params?.threadId !== activeThreadId) return;
      const id = params.turn?.id || params.turnId;
      if (!id) return;
      if (method === "turn/completed") {
        const status = params.turn?.status;
        onCompletion(id, { ok: status === "completed", status });
      } else if (method === "turn/failed" || (method === "error" && params.willRetry === false)) {
        onCompletion(id, { ok: false, status: "failed" });
      }
    });
    const isHandoffExpired = () =>
      ((sideChatHandoff || (Number.isFinite(deadline) && deadline > 0)) && Date.now() >= deadline) ||
      Boolean(signal?.aborted);
    if (isHandoffExpired()) {
      throw new Error("Codex handoff expired before turn submission");
    }
    if (sideChatHandoff && reused) {
      let activelyBusy = false;
      if (usedHomeReleaseRetry) {
        activelyBusy = this._isThreadActivelyRunningTurn(activeThreadId);
      } else {
        const turnState = this._probeThreadTurnActivity(activeThreadId);
        if (turnState === "active" || turnState === "unreadable") {
          activelyBusy = true;
        } else if (turnState === "idle") {
          activelyBusy = this._isThreadActivelyRunningTurn(activeThreadId);
        }
      }
      if (activelyBusy) {
        throw new Error(`Thread ${activeThreadId} already has an active writer`);
      }
    }
    if (isHandoffExpired()) {
      throw new Error("Codex handoff expired before turn submission");
    }
    markTurnStartPending(true);
    const turnStartRes = await sendRpc(
      "turn/start",
      {
        threadId: activeThreadId,
        input: [{ type: "text", text: prompt }],
      },
      sideChatHandoff || (Number.isFinite(deadline) && deadline > 0)
        ? Math.max(1, Math.min(30000, deadline - Date.now()))
        : 30000
    );
    if (sideChatHandoff && turnStartRes?.error) {
      markTurnStartPending(false);
      throw new Error(turnStartRes.error.message);
    }
    if (turnStartRes?.error) {
      cleanupChild();
      return false;
    }

    const acceptedTurnId = turnStartRes?.result?.turn?.id;
    if (!acceptedTurnId) throw new Error("Codex did not acknowledge the turn");
    const turnDonePromise = new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        child.off("close", onClose);
        setOnTurnMessage(null);
        resolve(result);
      };
      const onClose = () => finish({ ok: false, closed: true });
      const timer = sideChatHandoff ? null : setTimeout(() => finish({ ok: false, timedOut: true }), 180000);
      child.once("close", onClose);
      onCompletion = (id, result) => {
        if (id === acceptedTurnId) finish(result);
      };
      if (earlyCompletions.has(acceptedTurnId)) finish(earlyCompletions.get(acceptedTurnId));
      else if (isClosed()) onClose();
      earlyCompletions.clear();
    });
    if (sideChatHandoff) {
      void turnDonePromise.then(closeGracefully);
      this.invalidateCache();
      return { ok: true, accepted: true, sessionId: activeThreadId, reused, via: "extension" };
    }

    let namedOk = false;
    if (targetTitle) {
      this._appendSessionIndexTitle(activeThreadId, targetTitle);
      const nameRes = await sendRpc("thread/name/set", {
        threadId: activeThreadId,
        name: targetTitle,
      }).catch(() => null);
      namedOk = Boolean(nameRes && !nameRes.error);
    }

    this.invalidateCache();
    if (typeof onSessionCreated === "function") {
      try {
        onSessionCreated(activeThreadId);
      } catch {}
    }

    const turnRes = await turnDonePromise;

    if (targetTitle && !namedOk) {
      await sendRpc("thread/name/set", {
        threadId: activeThreadId,
        name: targetTitle,
      }).catch(() => null);
    }

    await closeGracefully();
    this.invalidateCache();
    if (typeof onSessionCreated === "function") {
      try {
        onSessionCreated(activeThreadId);
      } catch {}
    }

    if (turnRes.ok && canRefreshThread(activeThreadId)) {
      try {
        await this.launchInExtension(vscodeApi, { sessionId: activeThreadId, refresh: true });
      } catch {}
    }

    if (turnRes.timedOut) {
      return {
        ok: false,
        timedOut: true,
        sessionId: activeThreadId,
        reused,
        via: "extension",
        error: "Codex turn timed out before completion",
      };
    }
    if (!turnRes.ok) {
      const error = turnRes.closed
        ? "Codex closed before completion. Check the conversation before retrying."
        : turnRes.status === "interrupted"
          ? "Codex turn was interrupted."
          : "Codex turn failed.";
      return { ok: false, dispatched: true, sessionId: activeThreadId, reused, via: "extension", error };
    }
    return { ok: true, ...(taskDispatch ? { accepted: true } : {}), sessionId: activeThreadId, reused, via: "extension" };
  }

  // 通过官方 codex app-server JSON-RPC 复用/创建原生交互会话（source='vscode'），
  // 让精读记录同步出现在 VS Code Codex Side Chat、ChatGPT/Codex 桌面端 Recents 与左侧列表，
  // 且多次点击始终在同一个固定精读对话框中继续
  // Run Codex deep-reads via official `codex app-server` (source='vscode') so threads sync natively
  // across VS Code Side Chat, Codex/ChatGPT Desktop Recents, and reuse a single persistent thread
  async sendPromptInExtension(
    vscodeApi,
    {
      prompt,
      projectPath,
      sessionId = "",
      sessionTitle,
      deepReadTitle = "",
      allowWorkspaceWrite = false,
      taskDispatch = false,
      sideChatHandoff = false,
      deadline = Date.now() + DISPATCH_TIMEOUT_MS, signal,
      onSessionCreated,
    } = {}
  ) {
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    if (!prompt) return false;
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return taskDispatch ? { ok: false, dispatched: false } : false;

    // 若已有固定会话 ID，先直接把右侧 Codex 面板定位到该会话（绝不调用 chatgpt.newChat 新建空对话框）
    // Focus Codex Side Chat directly onto the existing persistent session if known (never open a blank new chat)
    // 为接力准备步骤应用提交前的期限检查。
    const prepare = action => sideChatHandoff ? beforeHandoffStart(deadline, signal, action) : action();
    let windowRoute, navigation, initialFocus;
    let handoffNav = null;
    let initialHandoffFocus = null;
    let tempHomeActive = false;
    let homeOpenPromise = null;
    let homeOpenSettled = false;
    let homeLateHandlerAttached = false;
    let userIntervenedDuringHandoff = false;
    const hasUserNavigatedDuringHandoff = (targetId = sessionId, curFocus = this.detectFocusedSession()) => {
      if (userIntervenedDuringHandoff) return true;
      if (handoffNav && this._navigationRequest !== handoffNav) return true;
      const curSid = String(curFocus?.sessionId || "");
      const curHome = Boolean(curFocus?.isHomeScreen);
      if (tempHomeActive) {
        return Boolean(curSid && curSid !== targetId);
      }
      const initSid = String(initialHandoffFocus?.sessionId || "");
      const initHome = Boolean(initialHandoffFocus?.isHomeScreen);
      if (curSid !== initSid || curHome !== initHome) {
        return Boolean(curHome || (curSid && curSid !== targetId));
      }
      return false;
    };
    const tryRestoreTargetRoute = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!tempHomeActive || !windowRoute || !sessionId || this._navigationRequest !== handoffNav) {
          tempHomeActive = false;
          return;
        }
        if (hasUserNavigatedDuringHandoff(sessionId)) {
          tempHomeActive = false;
          return;
        }
        try {
          const remainingMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 180;
          const waitCapMs = Math.min(180, Math.max(40, remainingMs));
          const restoreRes = await this._executeCompensatedHandoffOpen(vscodeApi, {
            windowRoute,
            routePath: `/local/${sessionId}`,
            expectedKind: "session",
            targetThreadId: sessionId,
            handoffNav,
            waitCapMs,
            deadline: Date.now() + 250,
            onIntervened: () => {
              userIntervenedDuringHandoff = true;
              tempHomeActive = false;
            },
          });
          if (restoreRes.opened === false && attempt === 0) {
            if (this._navigationRequest !== handoffNav || hasUserNavigatedDuringHandoff(sessionId)) {
              tempHomeActive = false;
              return;
            }
            continue;
          }
          tempHomeActive = false;
          return;
        } catch {
          if (attempt === 0) {
            if (this._navigationRequest !== handoffNav || hasUserNavigatedDuringHandoff(sessionId)) {
              tempHomeActive = false;
              return;
            }
            continue;
          }
          tempHomeActive = false;
        }
      }
    };
    const restoreTempHomeIfOwned = async () => {
      if (homeLateHandlerAttached || userIntervenedDuringHandoff) return;
      if (!tempHomeActive || !windowRoute || !sessionId || this._navigationRequest !== handoffNav) return;
      if (homeOpenPromise && !homeOpenSettled) {
        const remainingMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 200;
        const waitCapMs = Math.min(remainingMs, 200);
        if (waitCapMs > 0) {
          try {
            await Promise.race([homeOpenPromise, this._waitRealMs(waitCapMs)]);
          } catch {}
        }
        if (!homeOpenSettled) {
          void homeOpenPromise.then(() => tryRestoreTargetRoute()).catch(() => {});
          return;
        }
      }
      await tryRestoreTargetRoute();
    };
    // 启动期间有新点击，或原生面板已经切到别的会话时，迟到的结果只能更新记录。
    const canRefreshThread = threadId => {
      if (taskDispatch || sideChatHandoff || this._navigationRequest !== navigation ||
          vscodeApi.window?.state?.focused === false) return false;
      const current = this.detectFocusedSession();
      return (threadId && current.sessionId === threadId) ||
        (current.sessionId === initialFocus.sessionId && current.isHomeScreen === initialFocus.isHomeScreen &&
          current.focusedAt === initialFocus.focusedAt);
    };
    if (sideChatHandoff) {
      handoffNav = Symbol();
      this._navigationRequest = handoffNav;
      initialHandoffFocus = this.detectFocusedSession();
      try {
        if (!(await prepare(() => this._ensureExtensionActive(vscodeApi)))) {
          return { ok: false, accepted: false, error: "The Codex extension is unavailable in this window" };
        }
        windowRoute = await prepare(() => resolveCodexWindowRoute(vscodeApi, "/local/"));
        const commands = await prepare(() => vscodeApi.commands.getCommands());
        if (!commands.includes("vscode.open")) {
          throw new Error("Unable to address Codex Side Chat in the current VS Code window");
        }
      } catch (error) {
        return { ok: false, accepted: false, error: error.message };
      }
    } else if (!taskDispatch) {
      initialFocus = this.detectFocusedSession();
      const opening = this.launchInExtension(vscodeApi, sessionId ? { sessionId } : {});
      navigation = this._navigationRequest;
      // 原生路由被拒时 CLI 仍可完成已请求的精读，回执不得再次打开同一窗口。
      if (!await opening) navigation = null;
    }

    const hasProject = projectPath && fs.statSync(projectPath, { throwIfNoEntry: false })?.isDirectory();
    if (sideChatHandoff && !hasProject) {
      return { ok: false, accepted: false, error: "Side Chat workspace is no longer available" };
    }
    const validCwd = hasProject ? projectPath : ensureStandaloneWorkspaceDir();

    let activeThreadId = "";
    let reused = false;
    let usedHomeReleaseRetry = false;
    let turnStartPending = false;
    let onTurnMessage = null;
    const { child, cleanupChild, closeGracefully, sendRpc, isClosed } = this._spawnAppServerRpcClient(vscodeApi, {
      cli,
      cwd: validCwd,
      sideChatHandoff,
      getActiveThreadId: () => activeThreadId,
      getOnTurnMessage: () => onTurnMessage,
    });

    try {
      const initRes = await prepare(() => sendRpc("initialize", {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      }));
      if (initRes?.error) {
        cleanupChild();
        return false;
      }
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
      } catch {}

      const acquired = await this._acquireOrResumeExtensionThread(vscodeApi, {
        sessionId,
        validCwd,
        allowWorkspaceWrite,
        sideChatHandoff,
        taskDispatch,
        windowRoute,
        handoffNav,
        prepare,
        deadline,
        signal,
        sendRpc,
        cleanupChild,
        hasUserNavigatedDuringHandoff,
        canRefreshThread,
        restoreTempHomeIfOwned,
        tryRestoreTargetRoute,
        setTempHomeState: (patch) => {
          if ("tempHomeActive" in patch) tempHomeActive = patch.tempHomeActive;
          if ("homeOpenPromise" in patch) homeOpenPromise = patch.homeOpenPromise;
          if ("homeOpenSettled" in patch) homeOpenSettled = patch.homeOpenSettled;
          if ("homeLateHandlerAttached" in patch) homeLateHandlerAttached = patch.homeLateHandlerAttached;
          if ("userIntervenedDuringHandoff" in patch) userIntervenedDuringHandoff = patch.userIntervenedDuringHandoff;
        },
      });
      if ("earlyReturn" in acquired) return acquired.earlyReturn;
      activeThreadId = acquired.activeThreadId;
      reused = acquired.reused;
      usedHomeReleaseRetry = acquired.usedHomeReleaseRetry;

      if (sideChatHandoff) {
        // 仅在重连期间用户未主动切往其它会话时打开目标线程，避免抢夺用户的新导航。
        if (hasUserNavigatedDuringHandoff(activeThreadId)) {
          tempHomeActive = false;
        } else {
          const reopenRes = await this._executeCompensatedHandoffOpen(vscodeApi, {
            windowRoute,
            routePath: `/local/${activeThreadId}`,
            expectedKind: "session",
            targetThreadId: activeThreadId,
            handoffNav,
            prepare,
            deadline,
            onIntervened: () => {
              userIntervenedDuringHandoff = true;
              tempHomeActive = false;
            },
          });
          if (reopenRes.opened === false) {
            throw new Error("The current VS Code window rejected the Codex conversation");
          }
          tempHomeActive = false;
          if (reopenRes.corrStatus === "timeout") {
            throw new Error(
              this._navigationRequest !== handoffNav
                ? "Codex handoff expired while restoring user navigation"
                : "Codex handoff expired while restoring native user selection"
            );
          }
          if (this._navigationRequest === handoffNav) {
            this._navigationRequest = Symbol();
          }
        }
      }

      return await this._submitAndFinalizeExtensionTurn(vscodeApi, {
        prompt,
        activeThreadId,
        reused,
        usedHomeReleaseRetry,
        sideChatHandoff,
        taskDispatch,
        targetTitle,
        deadline,
        signal,
        onSessionCreated,
        canRefreshThread,
        child,
        cleanupChild,
        closeGracefully,
        sendRpc,
        isClosed,
        setOnTurnMessage: (fn) => {
          onTurnMessage = fn;
        },
        markTurnStartPending: (val) => {
          turnStartPending = val;
        },
      });
    } catch (error) {
      cleanupChild();
      await restoreTempHomeIfOwned();
      return sideChatHandoff || turnStartPending ? {
        ok: false,
        accepted: turnStartPending ? null : false,
        uncertain: turnStartPending,
        dispatched: turnStartPending,
        sessionId: activeThreadId,
        reused,
        via: "extension",
        error: error.message,
      } : false;
    }
  }

  // 通过 `codex app-server` 标准输入输出调用单次 JSON-RPC 接口
  _rpc(vscodeApi, method, params, { bin = this.resolveCliBinary(vscodeApi), args = ["app-server"], timeoutMs } = {}) {
    return callStdioJsonRpc({
      children: this._activeChildren,
      bin, args, timeoutMs,
      clientInfo: CLIENT_INFO,
      method,
      params,
    });
  }

  // 仅通过 Codex 原生恢复协议更新工作目录。不会提交新轮次、抢占写锁或直接修改原生线程。
  async _resumeInFolder(vscodeApi, threadId, cwd, stillCurrent) {
    if (!isSafeSessionId(threadId) || !path.isAbsolute(cwd)) throw new Error("Invalid Codex session or folder");
    const bin = this.resolveCliBinary(vscodeApi);
    if (!bin || !path.isAbsolute(bin)) throw new Error("Codex CLI unavailable");
    const cliHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const dbHome = process.env.CODEX_SQLITE_HOME || cliHome;
    if (path.resolve(cliHome) !== this._rootDir || path.resolve(dbHome) !== path.dirname(this._stateDb)) {
      throw new Error("Codex CLI and thread catalog use different directories");
    }
    const transport = { bin, args: ["app-server", "--disable", "hooks", "--disable", "apps", "--disable", "plugins"] };
    // 读取目标项目合并后的配置。清空 MCP 表会继承原值，必须逐项关闭且只传递服务名。
    const read = await this._rpc(vscodeApi, "config/read", { cwd, includeLayers: false }, transport);
    const config = read.ok && read.data?.config;
    const servers = config?.mcp_servers === undefined ? {} : config.mcp_servers;
    if (!config || typeof config !== "object" || Array.isArray(config) ||
        !servers || typeof servers !== "object" || Array.isArray(servers) ||
        (config.sqlite_home && path.resolve(config.sqlite_home) !== path.dirname(this._stateDb))) {
      throw new Error("Cannot verify Codex configuration for this folder");
    }
    if (stillCurrent && stillCurrent() !== true) throw new Error("Codex folder changed during migration");
    const resumed = await this._rpc(vscodeApi, "thread/resume", {
      threadId, cwd, excludeTurns: true,
      config: { mcp_servers: Object.fromEntries(Object.keys(servers).map(name => [name, { enabled: false }])) },
    }, { ...transport, timeoutMs: 30000 });
    const thread = resumed.ok && resumed.data?.thread;
    if (!thread || thread.id !== threadId || normalizePath(thread.cwd) !== normalizePath(cwd)) {
      if (/active writer/i.test(resumed.error || "")) throw new Error("Codex session has an active writer");
      throw new Error("Codex did not confirm the new session folder");
    }
    return thread;
  }

  // 重命名 Codex 会话标题，同步更新 `session_index.jsonl`、`app-server` / SQLite 及附属缓存库
  async renameSession(vscodeApi, { sessionId, newTitle }) {
    this._appendSessionIndexTitle(sessionId, newTitle);
    const res = await this._rpc(vscodeApi, "thread/name/set", { threadId: sessionId, name: newTitle });
    let dbUpdated = false;
    if (!res.ok && fs.existsSync(this._stateDb)) {
      const dbRes = mutateSqlite(this._stateDb, (db) => {
        db.prepare(
          "UPDATE threads SET name = ?, title = CASE WHEN title IS NULL OR title = '' THEN ? ELSE title END WHERE id = ?"
        ).run(newTitle, newTitle, sessionId);
      });
      dbUpdated = Boolean(dbRes.ok);
    }
    this._syncCompanionStores([sessionId], { mode: "rename", newTitle });
    this.invalidateCache();
    if (res.ok) {
      return { ok: true, via: "codex-app-server" };
    }
    if (dbUpdated || fs.existsSync(this._indexPath)) {
      return { ok: true, via: dbUpdated ? "sqlite-rename" : "session-index" };
    }
    return { ok: false, error: res.error || "Failed to rename Codex session" };
  }

  // 判断 RPC 或 CLI 返回的错误文本是否代表该会话早已在磁盘/数据库中不存在
  _isSessionMissingError(errText) {
    const s = String(errText || "").toLowerCase();
    return (
      s.includes("no active or archived session found") ||
      s.includes("no rollout found") ||
      s.includes("does not exist") ||
      s.includes("not found")
    );
  }

  // 仅在本窗口仍显示目标会话时返回首页释放占用。后台归档不打断其他对话。
  async _navigateSideChatAway(vscodeApi, sessionId, settleMs = 120) {
    const navigation = this._navigationRequest;
    const ownsTarget = () => this._navigationRequest === navigation && vscodeApi?.window?.state?.focused !== false &&
      sessionId && this.detectFocusedSession().sessionId === sessionId;
    if (await this._openWindowRoute(vscodeApi, "/", ownsTarget) && settleMs) await this._sleep(settleMs);
  }

  // 收集主线程及其派生的所有内部子代理线程 ID 与 rollout 文件路径
  // Collect target thread ID plus any spawned child subagent thread IDs and their rollout paths
  // 从原生父子关系收集目标线程及其 rollout 路径。
  _collectThreadFamily(sessionId, hintFilePath = "", strict = false) {
    const cleanPrimary = String(sessionId || "").trim();
    const ids = new Set(isSafeSessionId(cleanPrimary) ? [cleanPrimary] : []);
    const rollouts = new Set();
    // 删除前遇到数据库读取失败时停止，避免只处理部分子线程。
    const readFamilyRows = (file, sql) => {
      const rows = querySqliteRows(file, sql);
      if (strict && rows._hadTransientError) throw Error("Cannot read the Codex thread family");
      return rows;
    };
    if (hintFilePath && isSafeSessionId(cleanPrimary)) {
      const normHint = normalizePath(hintFilePath);
      if (
        normHint &&
        isStrictSubpath(this._rootDir, normHint) &&
        normHint.endsWith(".jsonl") &&
        path.basename(normHint).includes(cleanPrimary)
      ) {
        rollouts.add(normHint);
      }
    }

    if (fs.existsSync(this._stateDb)) {
      const cleanId = isSafeSessionId(cleanPrimary)
        ? cleanPrimary.replace(/[^a-zA-Z0-9._:-]/g, "")
        : "";
      if (cleanId) {
        const hasSpawnTbl = readFamilyRows(
          this._stateDb,
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges' LIMIT 1"
        );
        if (hasSpawnTbl.length > 0) {
          const edgeRows = readFamilyRows(
            this._stateDb,
            `SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = '${cleanId}'`
          );
          for (const r of edgeRows) {
            const cid = String(r?.child_thread_id || "").trim();
            if (isSafeSessionId(cid)) ids.add(cid);
          }
        }
        const threadCols = new Set(
          readFamilyRows(this._stateDb, "PRAGMA table_info(threads)").map((c) => c?.name)
        );
        const conds = [];
        if (threadCols.has("attached_thread_parent_id")) {
          conds.push(`attached_thread_parent_id = '${cleanId}'`);
        }
        if (threadCols.has("source")) {
          conds.push(`instr(source, '"parent_thread_id":"${cleanId}"') > 0`);
        }
        if (conds.length > 0) {
          const subRows = readFamilyRows(
            this._stateDb,
            `SELECT id FROM threads WHERE ${conds.join(" OR ")}`
          );
          for (const r of subRows) {
            const cid = String(r?.id || "").trim();
            if (isSafeSessionId(cid)) ids.add(cid);
          }
        }
        const quoted = Array.from(ids)
          .map((id) => `'${String(id).replace(/[^a-zA-Z0-9._:-]/g, "")}'`)
          .join(",");
        if (quoted && threadCols.has("rollout_path")) {
          const tRows = readFamilyRows(
            this._stateDb,
            `SELECT id, rollout_path FROM threads WHERE id IN (${quoted})`
          );
          for (const r of tRows) {
            const normRp = r?.rollout_path ? normalizePath(r.rollout_path) : "";
            if (normRp && isStrictSubpath(this._rootDir, normRp)) rollouts.add(normRp);
          }
        }
      }
    }
    if (strict) {
      for (const file of rollouts) {
        if (path.extname(file) !== ".jsonl" || file === this._indexPath) {
          throw Error("Invalid Codex rollout path: " + file);
        }
        try {
          if (!fs.lstatSync(file).isFile() ||
              !isStrictSubpath(fs.realpathSync(this._rootDir), fs.realpathSync(file))) {
            throw Error("Invalid Codex rollout file: " + file);
          }
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
    }
    return { ids: Array.from(ids), rollouts: Array.from(rollouts).filter(Boolean) };
  }

  // 当右侧 Codex 面板正持有 `thread-writer-locks/<id>.lock`（导致 RPC/CLI 报 `already has an active writer` / `failed to delete session`）时，
  // 直接通过 WAL 并发事务完成与官方 `codex archive` 等价的归档迁移
  // WAL-safe local archive fallback when Side Chat holds `thread-writer-locks/<id>.lock`
  _archiveThreadLocally(sessionId) {
    if (!fs.existsSync(this._stateDb)) {
      return { ok: false, error: "Codex state database not found" };
    }
    const { ids } = this._collectThreadFamily(sessionId);
    const archivedDir = path.join(this._rootDir, "archived_sessions");
    try {
      fs.mkdirSync(archivedDir, { recursive: true });
    } catch {}
    const nowSec = Math.floor(Date.now() / 1000);
    const movedRollouts = [];

    const dbRes = mutateSqlite(this._stateDb, (db) => {
      const sel = db.prepare("SELECT rollout_path FROM threads WHERE id = ?");
      const upd = db.prepare(
        "UPDATE threads SET archived = 1, archived_at = ?, rollout_path = ? WHERE id = ?"
      );
      let changed = 0;
      for (const id of ids) {
        const row = sel.get(id);
        if (!row) continue;
        let nextPath = row.rollout_path || "";
        const normCur = normalizePath(nextPath);
        if (normCur && fs.existsSync(normCur) && path.dirname(normCur) !== archivedDir) {
          const dest = path.join(archivedDir, path.basename(normCur));
          try {
            fs.renameSync(normCur, dest);
            movedRollouts.push({ from: normCur, to: dest });
            nextPath = dest;
          } catch {}
        } else if (normCur) {
          const alreadyArchivedDest = path.join(archivedDir, path.basename(normCur));
          if (!fs.existsSync(normCur) && fs.existsSync(alreadyArchivedDest)) {
            nextPath = alreadyArchivedDest;
          }
        }
        upd.run(nowSec, nextPath, id);
        changed++;
      }
      return changed;
    });

    if (!dbRes.ok) {
      for (const mv of movedRollouts) {
        try {
          if (fs.existsSync(mv.to) && !fs.existsSync(mv.from)) {
            fs.renameSync(mv.to, mv.from);
          }
        } catch {}
      }
    }

    if (dbRes.ok) {
      this.invalidateCache();
      return { ok: true, via: "sqlite-archive" };
    }
    return dbRes;
  }

  // Finish payloads and companion stores before committing removal from the primary index.
  // 先将日志移入回收站，最后提交原生线程索引的删除。
  async _deleteThreadLocally(vscodeApi, sessionId, family) {
    const { ids, rollouts } = family;
    return trashSessionFiles(vscodeApi, this._rootDir, sessionId, rollouts, () => {
      const related = [
        ["thread_history_1.sqlite", ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"]],
        ["goals_1.sqlite", ["thread_goals"]],
        ["queue_1.sqlite", ["queued_items", "queued_thread_revisions"]],
      ];
      for (const [name, tables] of related) {
        const file = path.join(this._rootDir, name);
        if (!fs.existsSync(file)) continue;
        const result = mutateSqlite(file, (db) => {
          const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?");
          for (const table of tables) {
            if (!has.get(table)) continue;
            const remove = db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`);
            for (const id of ids) remove.run(id);
          }
        });
        if (!result.ok) return result;
      }

      this._syncCompanionStores(ids, { mode: "delete", strict: true });
      if (fs.existsSync(this._stateDb)) {
        const result = mutateSqlite(this._stateDb, (db) => {
          const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?");
          const filters = [
            ["thread_spawn_edges", "parent_thread_id = ?1 OR child_thread_id = ?1"],
            ["thread_dynamic_tools", "thread_id = ?1"],
            ["thread_read_receipts", "thread_id = ?1"],
            ["session_model_ids", "session_id = ?1"],
          ];
          for (const [table, filter] of filters) {
            if (!has.get(table)) continue;
            const remove = db.prepare(`DELETE FROM ${table} WHERE ${filter}`);
            for (const id of ids) remove.run({ "1": id });
          }
          const remove = db.prepare("DELETE FROM threads WHERE id = ?");
          for (const id of ids) remove.run(id);
        });
        if (!result.ok) return result;
      }
      this.invalidateCache();
      return { ok: true, via: "sqlite-direct" };
    });
  }

  // 同步清理或更新 Codex 桌面端与 VS Code 侧栏共用的附属目录缓存库（`sqlite/codex.db`、`session_index.jsonl`、`.codex-global-state.json/.sqlite`），彻底消除删后幽灵残留
  // Atomically sync/scrub Codex companion catalog & global-state stores so deleted/archived/renamed chats never linger as ghosts
  // 同步会话索引和伴随数据库中的标题或删除记录。
  _syncCompanionStores(rawIds, { mode = "delete", newTitle = "", strict = false } = {}) {
    const ids = Array.from(
      new Set((rawIds || []).map((x) => String(x || "").trim()).filter(Boolean))
    );
    if (ids.length === 0) return;
    const idSet = new Set(ids);

    // 在对应数据库存在时执行更新。
    const syncDatabase = (file, update) => {
      const result = mutateSqlite(file, update);
      if (strict && !result.ok) throw Error(result.error);
    };
    // 识别可选数据表未建立时产生的错误。
    const optionalTableError = (err) => {
      if (strict && !/no such table/i.test(err.message)) throw err;
    };

    // 1) `sqlite/codex.db` (`local_thread_catalog`, `thread_timeline_ledger`, `local_thread_catalog_metadata`, etc.)
    const legacyDb = this._legacyDb || path.join(this._rootDir, "sqlite", "codex.db");
    if (fs.existsSync(legacyDb)) {
      syncDatabase(legacyDb, (db) => {
        if (mode === "rename" && newTitle) {
          try {
            const upd = db.prepare(
              "UPDATE local_thread_catalog SET display_title = ?, pending_observed_title = 0 WHERE thread_id = ?"
            );
            for (const id of ids) upd.run(newTitle, id);
          } catch (err) { optionalTableError(err); }
        } else if (mode === "delete" || mode === "archive") {
          for (const tbl of [
            "local_thread_catalog",
            "thread_timeline_ledger",
            "local_thread_catalog_scan_entries",
            "active_chat_turns",
            "live_visualization_suggestions",
            "inbox_items",
          ]) {
            try {
              const hasHost = strict && db.prepare(`PRAGMA table_info(${tbl})`).all().some((column) => column.name === "host_id");
              const host = hasHost ? " AND host_id = 'local'" : "";
              const del = db.prepare(`DELETE FROM ${tbl} WHERE thread_id = ?${host}`);
              for (const id of ids) del.run(id);
            } catch (err) { optionalTableError(err); }
          }
        }
        try {
          db.prepare(
            "UPDATE local_thread_catalog_metadata SET catalog_revision = catalog_revision + 1"
          ).run();
        } catch (err) { optionalTableError(err); }
      });
    }

    // 2) `session_index.jsonl`（跨进程加锁原子替换，防止冲掉并发追加的原生索引行）
    if (mode === "delete" && fs.existsSync(this._indexPath)) {
      try {
        withFileLockSync(this._indexPath, () => {
          if (!fs.existsSync(this._indexPath)) return;
          const kept = fs
            .readFileSync(this._indexPath, "utf8")
            .split(/\r?\n/)
            .filter((line) => {
              const t = line.trim();
              if (!t) return false;
              try {
                return !idSet.has(String(JSON.parse(t)?.id || "").trim());
              } catch {
                return true;
              }
            });
          atomicWriteTextSync(this._indexPath, kept.length ? kept.join("\n") + "\n" : "");
        });
      } catch (err) { if (strict) throw err; }
    }

    // 3) `.codex-global-state.json`
    if ((mode === "delete" || mode === "archive") && fs.existsSync(this._globalStatePath)) {
      try {
        withFileLockSync(this._globalStatePath, () => {
          if (!fs.existsSync(this._globalStatePath)) return;
          const gs = JSON.parse(fs.readFileSync(this._globalStatePath, "utf8"));
          if (gs && typeof gs === "object") {
            let changed = false;
            for (const arrKey of ["projectless-thread-ids", "pinned-thread-ids"]) {
              if (Array.isArray(gs[arrKey])) {
                const next = gs[arrKey].filter((x) => !idSet.has(String(x || "").trim()));
                if (next.length !== gs[arrKey].length) {
                  gs[arrKey] = next;
                  changed = true;
                }
              }
            }
            for (const mapKey of [
              "thread-project-assignments",
              "thread-project-membership-host-ids",
            ]) {
              const obj = gs[mapKey];
              if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                for (const id of ids) {
                  if (id in obj) {
                    delete obj[id];
                    changed = true;
                  }
                }
              }
            }
            const orders = gs["sidebar-project-thread-orders"];
            if (orders && typeof orders === "object" && !Array.isArray(orders)) {
              for (const [pk, arr] of Object.entries(orders)) {
                if (Array.isArray(arr)) {
                  const next = arr.filter((x) => !idSet.has(String(x || "").trim()));
                  if (next.length !== arr.length) {
                    orders[pk] = next;
                    changed = true;
                  }
                }
              }
            }
            if (changed) atomicWriteTextSync(this._globalStatePath, JSON.stringify(gs));
          }
        });
      } catch (err) { if (strict) throw err; }
    }

    // 4) `.codex-global-state.sqlite` (`settings(scope, key, value)`)
    const gsSqlite =
      this._globalStateSqlitePath || path.join(this._rootDir, ".codex-global-state.sqlite");
    if ((mode === "delete" || mode === "archive") && fs.existsSync(gsSqlite)) {
      syncDatabase(gsSqlite, (db) => {
        const hasSettings = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
          .get();
        if (!hasSettings) return;

        if (mode === "delete") {
          const delPerThread = db.prepare("DELETE FROM settings WHERE substr(key, -length(?) - 1) = ':' || ?");
          const insTombstone = db.prepare(
            "INSERT OR REPLACE INTO settings (scope, key, value) VALUES ('atom', ?, 'true')"
          );
          for (const id of ids) {
            try {
              delPerThread.run(id, id);
            } catch (err) { optionalTableError(err); }
            try {
              insTombstone.run(`codex-writing-block-deleted-thread-v1:${id}`);
            } catch (err) { optionalTableError(err); }
          }
        }

        const listKeys = [
          "pinned-thread-ids",
          "projectless-thread-ids",
          "app-server-pinned-thread-order-v1",
          "unified-sidebar-pinned-order-v1",
        ];
        const mapKeys = [
          "thread-project-assignments",
          "thread-project-membership-host-ids",
          "electron-thread-read-state-v1",
          "thread-user-activity-times-v1",
          "prompt-history",
          "composer-retained-documents-v1",
          "sidebar-project-thread-orders",
        ];
        const targetKeys = [...listKeys, ...mapKeys];
        const placeholders = targetKeys.map(() => "?").join(",");
        const rows = db
          .prepare(`SELECT scope, key, value FROM settings WHERE key IN (${placeholders})`)
          .all(...targetKeys);
        const upd = db.prepare("UPDATE settings SET value = ? WHERE scope = ? AND key = ?");

        for (const row of rows) {
          if (!row?.value) continue;
          let parsed;
          try {
            parsed = JSON.parse(row.value);
          } catch {
            continue;
          }
          let mutated = false;
          if (Array.isArray(parsed)) {
            const next = parsed.filter((x) => !idSet.has(String(x || "").trim()));
            if (next.length !== parsed.length) {
              parsed = next;
              mutated = true;
            }
          } else if (parsed && typeof parsed === "object") {
            if (row.key === "sidebar-project-thread-orders") {
              for (const [pk, arr] of Object.entries(parsed)) {
                if (Array.isArray(arr)) {
                  const next = arr.filter((x) => !idSet.has(String(x || "").trim()));
                  if (next.length !== arr.length) {
                    parsed[pk] = next;
                    mutated = true;
                  }
                }
              }
            } else {
              for (const k of Object.keys(parsed)) {
                let hit = idSet.has(k);
                if (!hit && k.startsWith("local:")) {
                  hit = idSet.has(k.slice(6));
                }
                if (!hit && k.startsWith("[")) {
                  try {
                    const tup = JSON.parse(k);
                    if (Array.isArray(tup) && tup.some((el) => idSet.has(String(el || "")))) {
                      hit = true;
                    }
                  } catch (err) { optionalTableError(err); }
                }
                if (hit) {
                  delete parsed[k];
                  mutated = true;
                }
              }
            }
          }
          if (mutated) {
            try {
              upd.run(JSON.stringify(parsed), row.scope, row.key);
            } catch (err) { optionalTableError(err); }
          }
        }
      });
    }
  }

  // 对齐 `state_5.sqlite`（真值源）与 `sqlite/codex.db` 本地目录缓存，自动清理历史上已删但残留在 `local_thread_catalog` 中的幽灵会话
  // Reconcile `sqlite/codex.db` (`local_thread_catalog`) against unarchived `state_5.sqlite` threads and prune stale ghost records
  // 枚举索引中缺少对应会话文件的记录。
  listOrphanedCatalogEntries() {
    const legacyDb = this._legacyDb || path.join(this._rootDir, "sqlite", "codex.db");
    if (!fs.existsSync(this._stateDb) || !fs.existsSync(legacyDb)) return [];
    const catalog = querySqliteRows(legacyDb, "SELECT thread_id FROM local_thread_catalog WHERE host_id = 'local'");
    const schema = querySqliteRows(this._stateDb, "PRAGMA table_info(threads)");
    if (!schema.some((column) => column.name === "id")) return [];
    const threads = querySqliteRows(this._stateDb, "SELECT id FROM threads");
    if (threads._hadTransientError || catalog._hadTransientError) return [];
    const existing = new Set(threads.map((row) => row.id));
    return catalog.map((row) => row.thread_id).filter((id) => id && !existing.has(id));
  }

  // 对选定的失联索引记录执行清理。
  reconcileOrphanedCatalogEntries(selectedIds = []) {
    if (!selectedIds.length) return { ok: true, prunedIds: [] };
    const legacyDb = this._legacyDb || path.join(this._rootDir, "sqlite", "codex.db");
    if (!fs.existsSync(this._stateDb)) return { ok: false, error: "Thread database unavailable" };
    const result = mutateSqlite(legacyDb, (db) => {
      db.prepare("ATTACH DATABASE ? AS thread_state").run(this._stateDb);
      const remove = db.prepare(
        "DELETE FROM local_thread_catalog WHERE host_id = 'local' AND thread_id = ? " +
        "AND NOT EXISTS (SELECT 1 FROM thread_state.threads WHERE id = ?)"
      );
      const pruned = selectedIds.filter((id) => remove.run(id, id).changes > 0);
      if (pruned.length && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'local_thread_catalog_metadata'").get()) {
        db.exec("UPDATE local_thread_catalog_metadata SET catalog_revision = catalog_revision + 1");
      }
      return pruned;
    });
    if (result.ok) this.invalidateCache();
    return { ok: result.ok, error: result.error, prunedIds: result.result || [] };
  }

  // 切换 Codex 会话在 `state_5.sqlite` 中的置顶状态
  async togglePinSession(_vscodeApi, { sessionId, pinned }) {
    if (!fs.existsSync(this._stateDb)) {
      return { ok: false, error: "Codex state database not found" };
    }
    const res = mutateSqlite(this._stateDb, (db) => {
      db.prepare("UPDATE threads SET is_pinned = ? WHERE id = ?").run(pinned ? 1 : 0, sessionId);
    });
    if (res.ok) {
      this.invalidateCache();
      return { ok: true, via: "sqlite-pin" };
    }
    return res;
  }

  // 优先走 codex app-server RPC -> codex CLI -> 占锁安全 SQLite 原地变更三级兜底，并始终同步清理附属目录缓存库
  // Mutate Codex thread via `app-server` RPC -> `codex` CLI -> lock-proof WAL SQLite fallback, always syncing companion stores
  async _mutateThreadWithCliFallback(
    vscodeApi,
    sessionId,
    rpcMethod,
    cliArgs,
    localFallbackFn = null,
    { companionMode = "", hintFilePath = "" } = {}
  ) {
    const preFamily = this._collectThreadFamily(sessionId, hintFilePath);
    await this._navigateSideChatAway(vscodeApi, sessionId);

    // 同步清理或更新附属 SQLite 索引并使内存缓存失效，返回操作成功结果
    const finalizeOk = (via) => {
      if (companionMode) {
        this._syncCompanionStores(preFamily.ids, { mode: companionMode });
      }
      this.invalidateCache();
      return { ok: true, via };
    };

    const res = await this._rpc(vscodeApi, rpcMethod, { threadId: sessionId });
    if (res.ok) {
      return finalizeOk("codex-app-server");
    }
    if (this._isSessionMissingError(res.error)) {
      if (typeof localFallbackFn === "function") {
        await localFallbackFn();
      }
      return finalizeOk("already-removed");
    }

    const cli = this.resolveCliBinary(vscodeApi);
    let cliErr = "";
    if (cli) {
      const cliRes = await execFileAsync(cli, cliArgs, 10000, { children: this._activeChildren });
      if (cliRes.ok || this._isSessionMissingError(cliRes.stderr)) {
        return finalizeOk(cliRes.ok ? "codex-cli" : "already-removed");
      }
      cliErr = cliRes.stderr;
    }

    if (typeof localFallbackFn === "function") {
      const localRes = await localFallbackFn();
      if (localRes?.ok) {
        return finalizeOk(localRes.via || "sqlite-direct");
      }
    }
    return { ok: false, error: res.error || cliErr || "Failed to update Codex session" };
  }

  // 归档隐藏指定 Codex 会话（依次尝试 `app-server`、CLI 与本地 SQLite 兜底，并同步附属目录库）
  async archiveSession(vscodeApi, { sessionId }) {
    return this._mutateThreadWithCliFallback(
      vscodeApi,
      sessionId,
      "thread/archive",
      ["archive", sessionId],
      () => {
        const r = this._archiveThreadLocally(sessionId);
        if (r?.ok) {
          const { ids } = this._collectThreadFamily(sessionId);
          this._syncCompanionStores(ids, { mode: "archive" });
        }
        return r;
      },
      { companionMode: "archive" }
    );
  }

  // 永久删除指定 Codex 会话及其派生子代理线程与 rollout 文件，同步清空附属目录幽灵缓存
  async deleteSession(vscodeApi, { sessionId, filePath = "" }) {
    if (!isSafeSessionId(sessionId)) return { ok: false, error: "Invalid Codex session ID" };
    const family = this._collectThreadFamily(sessionId, filePath, true);
    const rows = querySqliteRows(this._stateDb, "SELECT id FROM threads WHERE id = ?", [sessionId]);
    if (rows._hadTransientError) return { ok: false, error: "Codex thread database is unavailable" };
    if (rows.length || family.rollouts.length || hasPendingSessionDeletion(this._rootDir, sessionId)) {
      await this._navigateSideChatAway(vscodeApi, sessionId);
      return this._deleteThreadLocally(vscodeApi, sessionId, family);
    }
    return this._mutateThreadWithCliFallback(
      vscodeApi, sessionId, "thread/delete", ["delete", "--force", sessionId], null,
      { companionMode: "delete", hintFilePath: filePath }
    );
  }

  // 跨进程加锁原子更新 `.codex-global-state.json` 中对应本地项目的显示名称
  _syncGlobalStateProjectName(rawId, projectPath, newName) {
    if (!fs.existsSync(this._globalStatePath)) return false;
    try {
      return withFileLockSync(this._globalStatePath, () => {
        const gs = JSON.parse(fs.readFileSync(this._globalStatePath, "utf8"));
        const lp = gs?.["local-projects"];
        if (!lp || typeof lp !== "object") return false;
        let changed = false;
        const normPath = normalizePath(projectPath);
        for (const [k, v] of Object.entries(lp)) {
          if (!v || typeof v !== "object") continue;
          const root0 = Array.isArray(v.rootPaths) && v.rootPaths[0] ? normalizePath(v.rootPaths[0]) : "";
          if ((rawId && k === rawId) || (normPath && root0 === normPath)) {
            v.name = newName;
            changed = true;
          }
        }
        if (changed) atomicWriteTextSync(this._globalStatePath, JSON.stringify(gs));
        return changed;
      });
    } catch {
      return false;
    }
  }

  // 支持对已有 SQLite 项目直接改名，并在遇到临时目录桶 `ws:<path>` 时自动通过官方 `project/import` 升级为正式 Codex 项目并挂载会话
  // Update existing Codex SQLite project or seamlessly promote `ws:<path>` buckets into native Codex projects via `project/import`
  async renameProject(vscodeApi, { rawId, projectPath = "", sessionIds = [], newName }) {
    const normPath = normalizePath(projectPath);
    const updatedGs = this._syncGlobalStateProjectName(rawId, normPath, newName);

    let targetId = rawId && !String(rawId).startsWith("ws:") ? String(rawId) : "";
    if (!targetId && normPath) {
      const rootRows = querySqliteRows(this._stateDb, "SELECT project_id, path FROM project_roots");
      const hit = rootRows.find((r) => r.path && normalizePath(r.path) === normPath);
      if (hit?.project_id) targetId = String(hit.project_id).trim();
    }

    if (targetId) {
      const res = await this._rpc(vscodeApi, "project/update", { projectId: targetId, name: newName });
      if (res.ok) {
        this.invalidateCache();
        return { ok: true, via: "project/update" };
      }
      if (!normPath) return updatedGs ? { ok: true, via: "global-state" } : res;
    }

    if (normPath && fs.existsSync(normPath)) {
      const crypto = require("node:crypto");
      const idempotencyKey =
        "hub-proj-" + crypto.createHash("sha1").update(normPath).digest("hex").slice(0, 16);
      const importParams = {
        name: newName,
        roots: [{ path: normPath }],
        idempotencyKey,
      };
      if (Array.isArray(sessionIds) && sessionIds.length > 0) {
        importParams.threads = sessionIds;
      }
      let createRes = await this._rpc(vscodeApi, "project/import", importParams);
      if (!createRes.ok) {
        createRes = await this._rpc(vscodeApi, "project/create", {
          name: newName,
          roots: [{ path: normPath }],
          idempotencyKey,
        });
      }
      if (createRes.ok) {
        const createdId = createRes.data?.project?.id;
        // 若同幂等键项目此前已创建过，补充执行一次 `project/update` 确保新名称覆盖旧名
        if (createdId && createRes.data?.project?.name !== newName) {
          await this._rpc(vscodeApi, "project/update", { projectId: createdId, name: newName });
        }
        this.invalidateCache();
        return { ok: true, via: "project/import" };
      }
      return updatedGs ? { ok: true, via: "global-state" } : createRes;
    }

    if (updatedGs) {
      this.invalidateCache();
      return { ok: true, via: "global-state" };
    }
    return { ok: false, error: "Codex project path not available for native sync" };
  }

  // 跨进程加锁原子移除 `.codex-global-state.json` 中已删除的项目条目，防止旧项目复活
  _scrubGlobalStateProject(rawId, name, projectPath) {
    if (!fs.existsSync(this._globalStatePath)) return;
    try {
      withFileLockSync(this._globalStatePath, () => {
        const gs = JSON.parse(fs.readFileSync(this._globalStatePath, "utf8"));
        const lp = gs?.["local-projects"];
        if (!lp || typeof lp !== "object") return;
        let changed = false;
        const normProj = normalizePath(projectPath);
        for (const [k, v] of Object.entries(lp)) {
          const root0 = Array.isArray(v?.rootPaths) ? v.rootPaths[0] : "";
          const normRoot0 = root0 ? normalizePath(root0) : "";
          if (
            k === rawId ||
            (normProj && normRoot0 === normProj) ||
            (name && v?.name === name && root0.includes("/.codex/.chatgpt-projects/"))
          ) {
            delete lp[k];
            changed = true;
          }
        }
        if (changed) atomicWriteTextSync(this._globalStatePath, JSON.stringify(gs));
      });
    } catch {}
  }

  // 删除 Codex 原生项目记录（保留本地源码目录不动，并将关联线程的 `project_id` 置空）
  async deleteProject(vscodeApi, { rawId, name = "", projectPath = "" }) {
    const normPath = normalizePath(projectPath);
    let targetId = rawId && !String(rawId).startsWith("ws:") ? String(rawId) : "";
    if (!targetId && normPath && fs.existsSync(this._stateDb)) {
      const rootRows = querySqliteRows(this._stateDb, "SELECT project_id, path FROM project_roots");
      const hit = rootRows.find((r) => r.path && normalizePath(r.path) === normPath);
      if (hit?.project_id) targetId = String(hit.project_id).trim();
    }

    let ok = false;
    let lastErr = "";
    if (targetId) {
      const res = await this._rpc(vscodeApi, "project/delete", { projectId: targetId });
      if (res.ok) {
        ok = true;
      } else {
        lastErr = res.error || "";
        if (fs.existsSync(this._stateDb)) {
          const dbRes = mutateSqlite(this._stateDb, (db) => {
            db.prepare("UPDATE threads SET project_id = NULL WHERE project_id = ?").run(targetId);
            db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(targetId);
            db.prepare("DELETE FROM project_idempotency_keys WHERE project_id = ?").run(targetId);
            db.prepare("DELETE FROM projects WHERE id = ?").run(targetId);
          });
          if (dbRes.ok) ok = true;
        }
      }
    }

    this._scrubGlobalStateProject(targetId || rawId, name, normPath);
    this.invalidateCache();
    return ok || !targetId
      ? { ok: true, via: ok ? "project/delete" : "global-state" }
      : { ok: false, error: lastErr || "Failed to delete Codex project" };
  }

  // VS Code supplies the extension-specific log directory of this host.
  setWindowLogDirectory(extensionLogDir) {
    this._windowCodexLogPath = extensionLogDir
      ? path.join(path.dirname(extensionLogDir), "openai.chatgpt", "Codex.log")
      : "";
  }

  // 读取并解析当前 VS Code 窗口对应的 `Codex.log` 实时会话流挂载状态：
  // 自动跳过 `code --install-extension` 产生的空 CLI 日志目录，并兼容 `Reload Window` 在 `exthost.log` 尾部追加新 PID 的场景。
  _resolveWindowCodexLogState(
    globalStorageDbPath = "",
    explicitCodexLogPath = "",
    targetExtHostPid = process.pid
  ) {
    let logPath = String(explicitCodexLogPath || this._windowCodexLogPath || "").trim();
    if (!logPath && globalStorageDbPath) {
      const codeDir = path.resolve(path.dirname(globalStorageDbPath), "..", "..");
      const logsRoot = path.join(codeDir, "logs");
      if (!fs.existsSync(logsRoot)) return null;

      // Reload Window 可在原目录换用新的宿主 PID，缓存仅对已匹配的日志版本有效。
      const cached = this._cachedWindowExthost;
      if (!cached?.dir || cached.pid !== targetExtHostPid || cached.logsRoot !== logsRoot ||
          withRegularFile(path.join(cached.dir, "exthost.log"), (_, st) => fileRevision(st)) !== cached.revision) {
        let matchedDir = "";
        let revision = "";
        const pidMatches = /Extension host with pid (\d+) started/g;
        try {
          const allSessionNames = fs.readdirSync(logsRoot).sort().reverse();
          let inspectedGuiSessions = 0;
          for (const sess of allSessionNames) {
            if (inspectedGuiSessions >= 12) break;
            const sessDir = path.join(logsRoot, sess);
            let winNames = [];
            try {
              winNames = fs.readdirSync(sessDir).filter((n) => n.startsWith("window"));
            } catch {
              continue;
            }
            if (winNames.length === 0) continue;
            inspectedGuiSessions++;

            for (const winName of winNames) {
              const ehDir = path.join(sessDir, winName, "exthost");
              const ehLog = path.join(ehDir, "exthost.log");
              try {
                const chunks = readFileHeadTailUtf8(ehLog, 8192, 256 * 1024, 512 * 1024);
                if (!chunks) continue;
                const ehText = chunks.tail ? chunks.head + "\n" + chunks.tail : chunks.head;
                if (Number(Array.from(ehText.matchAll(pidMatches)).at(-1)?.[1]) === targetExtHostPid) {
                  matchedDir = ehDir;
                  revision = chunks.revision;
                  break;
                }
              } catch {}
            }
            if (matchedDir) break;
          }
        } catch {}
        this._cachedWindowExthost = { pid: targetExtHostPid, logsRoot, dir: matchedDir, revision };
      }

      if (!this._cachedWindowExthost.dir) {
        return null;
      }
      logPath = path.join(this._cachedWindowExthost.dir, "openai.chatgpt", "Codex.log");
    }
    if (!logPath) return null;

    const opened = withRegularFile(logPath, (fd, st) => {
      const revision = fileRevision(st);
      const cached = this._cachedCodexLogState;
      if (cached?.logPath === logPath && cached.revision === revision) return { cached: cached.result };
      const len = Math.min(st.size, 4 * 1024 * 1024);
      return { raw: readUtf8Range(fd, st.size - len, len), st, revision };
    });
    if (!opened) return null;
    if (opened.cached) return { ...opened.cached };
    const { st, revision } = opened;
    let raw = opened.raw;

    // 同一窗口执行 `Reload Window` 后会在同一份 `Codex.log` 末尾追加新的 `Activating Codex extension`，只取最后一次激活后的片段
    const lastBootIdx = raw.lastIndexOf("Activating Codex extension");
    if (lastBootIdx > 0) {
      const lineStart = raw.lastIndexOf("\n", lastBootIdx);
      raw = raw.slice(lineStart >= 0 ? lineStart + 1 : lastBootIdx);
    }

    const mounted = new Set();
    const unknown = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    let result = unknown;
    let recentMounts = [];
    let latestStateEventAt = 0;
    let lastExplicitUri = { at: 0, seq: 0, sessionId: "", isHomeScreen: false };
    let lineSeq = 0;
    let completeHistory = st.size <= 4 * 1024 * 1024 || lastBootIdx >= 0;
    for (const line of raw.split(/\r?\n/)) {
      const fields = line.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/);
      if (!fields) continue;
      const at = Date.parse(fields[1] + "T" + fields[2] + (fields[3] || ""));
      if (!Number.isFinite(at)) continue;
      const seq = ++lineSeq;
      const id = line.match(/\b(?:conversationId|threadId)=([^\s]+)/)?.[1];
      const uriPath = line.match(/\bHandling URI path=(\/[^\s]*)/)?.[1];
      if (uriPath) {
        if (uriPath === "/" || uriPath === "/index.html") {
          latestStateEventAt = Math.max(latestStateEventAt, at);
          lastExplicitUri = { at, seq, sessionId: "", isHomeScreen: true };
          result = { sessionId: "", focusedAt: at, isHomeScreen: true };
        } else {
          const uriId = uriPath.match(/^\/local\/([^\s/?#]+)/)?.[1];
          if (uriId) {
            latestStateEventAt = Math.max(latestStateEventAt, at);
            lastExplicitUri = { at, seq, sessionId: uriId, isHomeScreen: false };
            // 已保留在内存中的会话通过 URI 切回前台时不会重发 active=true；未挂载会话仍等待 active=true 确认。
            if (mounted.has(uriId)) {
              result = { sessionId: uriId, focusedAt: at, isHomeScreen: false };
            } else if (result.sessionId && result.sessionId !== uriId) {
              result = unknown;
            }
          }
        }
      } else if (line.includes("app_server_restart_recovery_done") || line.includes("initialSurface=home")) {
        // 优先读取墙钟耗时 wallDurationMs 计算启动跨度起点，避免迟到的 app_start 超时跨度（即使带 currentConversationId）覆盖后续焦点切换。
        const wallMs = Number(line.match(/\bwallDurationMs=([\d.]+)/)?.[1]);
        const durMs = Number(line.match(/\bdurationMs=([\d.]+)/)?.[1]);
        const spanMs = Number.isFinite(wallMs) && wallMs > 0 ? wallMs : durMs;
        const spanStartedAt = Number.isFinite(spanMs) && spanMs > 0 ? at - spanMs - 250 : at;
        const isStaleStartupSpan =
          line.includes("client.performance.span") &&
          (line.includes("initialSurface=home") || line.includes("name=app_start")) &&
          latestStateEventAt > 0 &&
          spanStartedAt <= latestStateEventAt;
        if (isStaleStartupSpan) continue;
        const current = line.match(/\bcurrentConversationId=([^\s]+)/)?.[1];
        if (current && current !== "null" && current !== "undefined") {
          latestStateEventAt = Math.max(latestStateEventAt, at);
          lastExplicitUri = { at, seq, sessionId: current, isHomeScreen: false };
          result = { sessionId: current, focusedAt: at, isHomeScreen: false };
          mounted.add(current);
        } else if (line.includes("initialSurface=home") || current === "null") {
          latestStateEventAt = Math.max(latestStateEventAt, at);
          lastExplicitUri = { at, seq, sessionId: "", isHomeScreen: true };
          mounted.clear();
          recentMounts = [];
          completeHistory = true;
          result = { sessionId: "", focusedAt: at, isHomeScreen: true };
        }
      } else if (line.includes("thread_stream_view_activity_changed") && id) {
        if (/\bactive=true\b/.test(line)) {
          latestStateEventAt = Math.max(latestStateEventAt, at);
          if (!mounted.has(id)) {
            recentMounts = recentMounts.filter((m) => at - m.at <= 30000 && m.id !== id);
            recentMounts.push({ id, at, seq });
            // Retained views can mount concurrently. Only a fresh, sole mount
            // identifies a destination without a foreground navigation span.
            if (!mounted.size && completeHistory) {
              result = { sessionId: id, focusedAt: at, isHomeScreen: false };
            } else if (result.sessionId !== id) {
              result = unknown;
            }
            mounted.add(id);
          }
        } else if (/\bactive=false\b/.test(line)) {
          mounted.delete(id);
          if (result.sessionId === id) result = unknown;
        }
      } else if (line.includes("name=thread_navigation") && line.includes("outcome=success") &&
                 line.includes("timingQuality=foreground") && line.includes("destination_view_entered")) {
        // 无会话 ID 的导航跨度不得覆盖更晚（含同毫秒后序行）发生的显式 URI 切换（如切回已驻留会话或返回首页）。
        const duration = Number(line.match(/\bwallDurationMs=([\d.]+)/)?.[1]);
        const candidates = recentMounts.filter((m) => {
          if (!mounted.has(m.id) || m.at < at - duration - 100 || m.at > at) return false;
          const uriAfterMount =
            lastExplicitUri.at > m.at || (lastExplicitUri.at === m.at && lastExplicitUri.seq > m.seq);
          if (
            uriAfterMount &&
            (lastExplicitUri.isHomeScreen || (lastExplicitUri.sessionId && lastExplicitUri.sessionId !== m.id))
          ) {
            return false;
          }
          return true;
        });
        const uniqueIds = Array.from(new Set(candidates.map((m) => m.id)));
        if (uniqueIds.length === 1) {
          latestStateEventAt = Math.max(latestStateEventAt, at);
          result = { sessionId: uniqueIds[0], focusedAt: at, isHomeScreen: false };
        }
      } else if (id && (line.includes("Failed to resume conversation") || line.includes("vmEvent=thread_resume_failed"))) {
        mounted.delete(id);
        if (result.sessionId === id) result = unknown;
      }
    }

    // 保留本窗口完整日志中的候选集合；后台并发挂载本身不能当作前台切换。
    if (!result.sessionId && !result.isHomeScreen && completeHistory && mounted.size > 1) {
      result = { ...result, mountedSessionIds: [...mounted].sort() };
    }
    this._cachedCodexLogState = { logPath, revision, result };
    return { ...result };
  }

  // 实时识别当前窗口 Codex Side Chat 正在打开的对话（停留在 `Chats` 开始页时返回 `isHomeScreen: true`）
  detectFocusedSession({
    globalStorageDbPath = "",
    codexLogPath = "",
    extHostPid = process.pid,
    validSessionIds = null,
  } = {}) {
    const allowSet = toIdAllowSet(validSessionIds);

    const unknown = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    const liveLogState = this._resolveWindowCodexLogState(globalStorageDbPath, codexLogPath, extHostPid);
    if (!liveLogState?.sessionId) return liveLogState || unknown;
    const fastQueryOpts = { busyTimeoutMs: 35, skipCliFallbackOnBusy: true };
    const ancestors = querySqliteRows(this._stateDb, `
      WITH RECURSIVE ancestors(id, depth) AS (
        SELECT ?, 0
        UNION ALL
        SELECT e.parent_thread_id, a.depth + 1
        FROM thread_spawn_edges e JOIN ancestors a ON e.child_thread_id = a.id
        WHERE a.depth < 6
      )
      SELECT id FROM ancestors ORDER BY depth DESC LIMIT 1
    `, [liveLogState.sessionId], fastQueryOpts);
    const topId = ancestors[0]?.id || liveLogState.sessionId;
    if (!topId || (allowSet && !allowSet.has(topId) && !this.hasSessionOnDisk(topId, fastQueryOpts))) return unknown;
    return { ...liveLogState, sessionId: topId };
  }

  // 执行零落盘、零污染的临时旁路问答（`codex exec --ephemeral -s read-only`），回答完即销毁临时输出，绝不写入会话数据库
  // Execute a zero-persistence ephemeral `/side` question via `codex exec --ephemeral -s read-only`
  async runEphemeralSideQuestion(vscodeApi, { prompt, contextText = "", cwd = "" } = {}) {
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return { ok: false, error: "Codex CLI binary not found" };
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, error: "Empty side question" };

    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-side-codex-"));
    const outPath = path.join(outputDir, "answer.txt");
    const fullPrompt = this._buildEphemeralSidePrompt(cleanPrompt, contextText);

    const args = [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
      "-o",
      outPath,
    ];
    if (cwd && fs.existsSync(cwd)) {
      args.push("-C", cwd);
    }
    args.push("-");

    try {
      const res = await execFileAsync(cli, args, 110000, {
        children: this._activeChildren, input: fullPrompt,
        env: { ...process.env, MHH_EPHEMERAL_SIDE: "1" },
        maxBuffer: 8 * 1024 * 1024,
      });
      if (!res.ok) return peerReviewFailure("Codex", res, 110);
      const answer = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8").trim() : "";
      return answer ? { ok: true, answer } : peerReviewFailure("Codex", res, 110);
    } finally {
      try {
        fs.rmSync(outputDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

module.exports = { CodexProvider };
