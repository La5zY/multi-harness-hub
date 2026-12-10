/**
 * OpenAI Codex 适配器
 * OpenAI Codex harness adapter (state_5.sqlite + session_index.jsonl + app-server RPC + codex CLI).
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { trashSessionFiles, hasPendingSessionDeletion } = require("../core/sessionTrash");
const { BaseProvider } = require("./baseProvider");
const {
  HOME,
  normalizePath,
  parseTimestampMs,
  cleanTitle,
  computeStepTokensPerSec,
  isNoiseFilePath,
  ensureStandaloneWorkspaceDir,
  isStandaloneScratchDir,
  createProject,
  createSession,
  toIdAllowSet,
  isSafeSessionId,
  isStrictSubpath,
  withFileLockSync,
  atomicWriteTextSync,
} = require("../core/types");
const { statToken, statDirFilesToken, readFileTailUtf8 } = require("../core/cache");
const { DISPATCH_TIMEOUT_MS } = require("../core/sideChatTransport");
const { sameHandoffProject } = require("../core/handoffRouting");
const { querySqliteRows, mutateSqlite } = require("../core/sqlite");
const { findBinary, execFileAsync, callStdioJsonRpc, shellQuote } = require("../core/process");
const { sessionFilesRemapSig, finalizeSessionFiles } = require("../core/fileTreeSync");
// 动态读取当前扩展 `package.json` 版本号供 Codex `app-server` 握手使用，避免版本升级后出现硬编码漂移
const PKG_VERSION = (() => {
  try {
    return require("../../package.json").version || "2.0.12";
  } catch {
    return "2.0.12";
  }
})();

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
const ACTIVITY_EVENT_PATTERN = new RegExp(`"(?:${Array.from(ROLLOUT_ACTIVITY.keys()).join("|")})"`);

class CodexProvider extends BaseProvider {
  // 初始化 Codex 提供器，关联 `~/.codex` 下的 SQLite 状态库、标题索引、全局状态与线程写锁目录
  constructor() {
    super({
      id: "codex",
      name: "Codex",
      shortName: "Codex",
      extensionId: "openai.chatgpt",
      flagshipModel: "GPT-6.2 Astra",
      models: [{ id: "gpt-6.2-astra", label: "GPT-6.2 Astra" }],
      desktopAppPaths: ["/Applications/Codex.app", "/Applications/ChatGPT.app"],
    });
    this._rootDir = path.join(HOME, ".codex");
    this._stateDb = path.join(this._rootDir, "state_5.sqlite");
    this._legacyDb = path.join(this._rootDir, "sqlite", "codex.db");
    this._indexPath = path.join(this._rootDir, "session_index.jsonl");
    this._globalStatePath = path.join(this._rootDir, ".codex-global-state.json");
    this._globalStateSqlitePath = path.join(this._rootDir, ".codex-global-state.sqlite");
    this._locksDir = path.join(this._rootDir, "thread-writer-locks");
  }

  // 计算 Codex 状态数据库、标题索引、归档目录、线程锁及当日 rollout 日志的复合指纹
  computeFingerprint() {
    const now = new Date();
    const todayRolloutsDir = path.join(
      this._rootDir,
      "sessions",
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    );
    return [
      statToken(this._stateDb),
      statToken(`${this._stateDb}-wal`),
      statToken(this._indexPath),
      statToken(this._globalStatePath),
      statToken(path.join(this._rootDir, "archived_sessions")),
      statDirFilesToken(this._locksDir, (n) => n.endsWith(".lock")),
      statDirFilesToken(todayRolloutsDir, (n) => n.endsWith(".jsonl")),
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
      () => ({ edited: new Set(), read: new Set(), activity: "", inputCall: "", ended: false }),
      (line, acc) => {
        // 跟踪原生回合边界，较长工具输出不会覆盖运行或结束事件。
        if (ACTIVITY_EVENT_PATTERN.test(line) || (acc.inputCall && line.includes("function_call_output"))) {
          try {
            const { type, payload } = JSON.parse(line);
            if (type === "event_msg" && ROLLOUT_ACTIVITY.has(payload?.type)) {
              const next = ROLLOUT_ACTIVITY.get(payload.type);
              if (!next || acc.activity || payload.type.endsWith("_started") || next === "needs_you" && !acc.ended) {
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
            }
          } catch {}
        }
        if (line.includes("*** Update File:") || line.includes("*** Add File:")) {
          for (const m of line.matchAll(/\*\*\*\s+(?:Update|Add)\s+File:\s+([^\n\\"]+)/g)) {
            let p = m[1].trim();
            if (p && !path.isAbsolute(p) && projectPath) p = path.join(projectPath, p);
            const norm = normalizePath(p);
            if (norm && !isNoiseFilePath(norm, true)) acc.edited.add(norm);
          }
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
      }
    );
  }

  // 增量扫描 Codex rollout 日志，提取该会话新增或修改过的代码文件列表
  _extractRolloutFiles(rolloutPath, sessionId, projectPath) {
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return [];
    const sig = `${statToken(rolloutPath)}|${sessionFilesRemapSig()}|${projectPath || ""}`;
    const hit = this._fileCache.get(`files:${sessionId}`, sig);
    if (hit !== undefined) return hit;

    const indexed = this._indexRollout(rolloutPath, projectPath);
    const files = finalizeSessionFiles({
      sessionKey: `codex:${sessionId}`,
      rawEdited: indexed.edited,
      rawRead: indexed.read,
      projectPath,
    });
    return this._fileCache.set(`files:${sessionId}`, sig, files);
  }

  // 异常退出可能遗漏结束事件，超时或重启前的日志不再标记为运行。
  _inspectRolloutActivity(rolloutPath, sessionId, rolloutMtimeMs, projectPath = "") {
    const maxAgeMs = Math.min(30 * 60 * 1000, os.uptime() * 1000);
    if (!rolloutPath || !rolloutMtimeMs || Date.now() - rolloutMtimeMs > maxAgeMs) return "";
    return this._indexRollout(rolloutPath, projectPath).activity;
  }

  // 从 rollout JSONL 尾部 32KB 提取纯本地遥测数据（Wk 剩余配额 · tok/s · Cache 命中率 · Context 占用率）
  // Extract pure-local telemetry (Wk %, tok/s, Cache %, Ctx %) from the last 32KB of rollout JSONL
  _extractRolloutTelemetry(rolloutPath, sessionId, model = "") {
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return model ? { model } : null;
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

  // 按原生线程 ID 查询真实工作目录，不受最近会话数量或项目展示归属影响。
  findHandoffThread(id) {
    if (typeof id !== "string" || !id) return null;
    const [row] = querySqliteRows(this._stateDb,
      `SELECT id, cwd, title FROM threads
       WHERE id = ? AND archived = 0
         AND COALESCE(source, '') != 'subagent'
         AND CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END
       LIMIT 1`, [id]);
    if (!row) return null;
    return { id: row.id, harness: this.id, projectPath: normalizePath(row.cwd), title: row.title || "" };
  }

  // 先匹配原生工作目录及其符号链接别名，再仅查询这些目录的活动主线程和标题。
  listHandoffThreads(projectPath) {
    const cwdRows = querySqliteRows(this._stateDb, "SELECT DISTINCT cwd FROM threads WHERE archived = 0");
    const aliases = cwdRows.map(r => r.cwd).filter(cwd => sameHandoffProject(projectPath, cwd));
    if (!aliases.length) return [];
    const columns = new Set(querySqliteRows(this._stateDb, "PRAGMA table_info(threads)").map(c => c.name));
    const fields = ["name", "title", "first_user_message", "preview"].filter(key => columns.has(key));
    const times = ["recency_at_ms", "updated_at_ms", "updated_at"].filter(key => columns.has(key))
      .map(key => key === "updated_at" ? "updated_at * 1000" : key);
    const sortMs = times.length ? `COALESCE(${times.join(", ")}, 0)` : "0";
    const rows = querySqliteRows(this._stateDb,
      `SELECT ${["id", ...fields].join(", ")}, ${sortMs} AS sort_ms FROM threads
       WHERE archived = 0 AND cwd IN (SELECT value FROM json_each(?))
         AND COALESCE(source, '') != 'subagent'
         AND CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END
       ORDER BY sort_ms DESC, id`, [JSON.stringify(aliases)]);
    const index = this._readSessionIndexMap();
    return rows.map(row => ({ id: row.id, title: codexThreadTitle(row, index) }));
  }

  // 从 `state_5.sqlite`（及回退旧库）聚合读取 Codex 的真实项目与未归档主对话列表
  readStorage({ limit = 50, hideAutomatedReviews = true }) {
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
         AND COALESCE(source, '') NOT LIKE '{"subagent":%'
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
      const effectivePath = proj.path || folderPath;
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
        folderPath: effectivePath,
        updatedAt: liveUpdatedAt,
        meta: model || "",
        tokensUsed,
        telemetry: this._extractRolloutTelemetry(rolloutPath, id, model),
        activityState: this._inspectRolloutActivity(rolloutPath, id, rolloutMtimeMs, effectivePath),
        pinned: Boolean(pinned),
        canPin: fs.existsSync(this._stateDb),
        canArchive: true,
        filePath: rolloutPath || "",
        files: this._extractRolloutFiles(rolloutPath, id, effectivePath),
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

  // 组装在集成终端中启动或恢复指定 Codex 会话的命令行字符串
  buildTerminalCommand(cliBin, { sessionId, projectPath, prompt } = {}) {
    const parts = [shellQuote(cliBin)];
    if (sessionId) {
      parts.push("resume", shellQuote(sessionId));
    } else if (projectPath) {
      parts.push("-C", shellQuote(projectPath));
    }
    if (prompt) parts.push(shellQuote(prompt));
    return parts.join(" ");
  }

  // 校验指定 Codex 线程在本地数据库中是否仍然存活且未归档，防止有效精读线程被误丢弃导致另开新框
  // Check whether a Codex thread ID still exists on disk and is unarchived so persistent Deep-Read IDs are never dropped
  hasSessionOnDisk(sessionId) {
    const cleanId = String(sessionId || "").trim().replace(/[^a-zA-Z0-9._:-]/g, "");
    if (!cleanId) return false;
    if (fs.existsSync(this._stateDb)) {
      const rows = querySqliteRows(
        this._stateDb,
        `SELECT id, archived FROM threads WHERE id = '${cleanId}' LIMIT 1`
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

  // 在 VS Code 右侧边栏聚焦 Codex 视图，并通过官方 `vscode://openai.chatgpt` 协议打开指定线程或新建对话
  async launchInExtension(vscodeApi, { sessionId, isNew, refresh = false } = {}) {
    if (!(await this._ensureExtensionActive(vscodeApi))) return false;
    // 封装针对当前 VS Code 实例的安全命令调用简写
    const exec = (cmd, ...args) => this._execCommand(vscodeApi, cmd, ...args);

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
      // 先通过官方 `vscode://openai.chatgpt/local/<id>` 路由投递目标会话（内部自动聚焦并导航到目标线程），再确保右侧辅助栏可见，杜绝先渲染旧会话再跳到目标会话的闪烁
      const query = refresh ? `?ts=${Date.now()}` : "";
      const uri = vscodeApi.Uri.parse(
        `vscode://openai.chatgpt/local/${encodeURIComponent(sessionId)}${query}`
      );
      await vscodeApi.env.openExternal(uri);
      await exec("workbench.view.extension.codexSecondaryViewContainer");
      return true;
    }
    if (isNew) {
      await focusCodexSidebar();
      await exec("chatgpt.newChat");
      return true;
    }
    return focusCodexSidebar();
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
      sideChatHandoff = false,
      deadline = Date.now() + DISPATCH_TIMEOUT_MS, signal,
      onSessionCreated,
    } = {}
  ) {
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    if (!prompt) return false;
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return false;

    // 若已有固定会话 ID，先直接把右侧 Codex 面板定位到该会话（绝不调用 chatgpt.newChat 新建空对话框）
    // Focus Codex Side Chat directly onto the existing persistent session if known (never open a blank new chat)
    // 为接力准备步骤应用提交前的期限检查。
    const prepare = action => sideChatHandoff ? beforeHandoffStart(deadline, signal, action) : action();
    let windowRoute;
    if (sideChatHandoff) {
      try {
        if (!(await prepare(() => this._ensureExtensionActive(vscodeApi)))) {
          return { ok: false, accepted: false, error: "The Codex extension is unavailable in this window" };
        }
        const route = vscodeApi.Uri.parse(`${vscodeApi.env.uriScheme}://openai.chatgpt/local/`);
        windowRoute = await prepare(() => vscodeApi.env.asExternalUri(route));
        const windowId = new URLSearchParams(windowRoute.query).get("windowId");
        const commands = await prepare(() => vscodeApi.commands.getCommands());
        if (!/^\d+$/.test(windowId || "") || windowRoute.authority !== route.authority ||
            windowRoute.scheme !== route.scheme || windowRoute.path !== route.path ||
            !commands.includes("vscode.open")) {
          throw new Error("Unable to address Codex Side Chat in the current VS Code window");
        }
      } catch (error) {
        return { ok: false, accepted: false, error: error.message };
      }
    } else {
      await this.launchInExtension(vscodeApi, sessionId ? { sessionId } : {});
    }

    const hasProject = projectPath && fs.statSync(projectPath, { throwIfNoEntry: false })?.isDirectory();
    if (sideChatHandoff && !hasProject) {
      return { ok: false, accepted: false, error: "Side Chat workspace is no longer available" };
    }
    const validCwd = hasProject ? projectPath : ensureStandaloneWorkspaceDir();

    const child = spawn(cli, ["app-server"], {
      cwd: validCwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this._activeChildren.add(child);

    let nextRpcId = 1;
    let buf = "";
    const pending = new Map();
    const listeners = [];
    let closed = false;

    // 从活跃子进程集合移除 `codex app-server` 并清理未决 RPC 请求
    const cleanupChild = () => {
      this._activeChildren.delete(child);
      if (closed) return;
      closed = true;
      for (const { reject } of pending.values()) {
        reject(new Error("codex app-server closed"));
      }
      pending.clear();
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill("SIGTERM");
      } catch {}
    };

    // 优雅关闭 `codex app-server` 标准输入并等待退出，超时则强制终止避免僵尸进程
    const closeGracefully = () =>
      new Promise((resolve) => {
        if (closed) return resolve();
        // 清理强制终止倒计时并标记 `codex app-server` 关闭流程完成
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

    // 向 `codex app-server` 发送带超时保护的 JSON-RPC 请求并等待对应 ID 响应
    const sendRpc = (method, params, timeoutMs = 20000) =>
      new Promise((resolve, reject) => {
        if (closed) return reject(new Error("codex app-server closed"));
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

    // 监听 `codex app-server` 事件流直到目标线程本轮回复生成完毕（`turn/completed`）
    const waitTurnDone = (targetThreadId, timeoutMs = 180000) =>
      new Promise((resolve) => {
        let done = false;
        // 单次收口解绑消息监听器、清理超时定时器并返回本轮生成结果
        const settle = (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          child.off("close", onClose);
          const idx = listeners.indexOf(onMsg);
          if (idx !== -1) listeners.splice(idx, 1);
          resolve(res);
        };
        const timer = setTimeout(() => settle({ ok: false, timedOut: true }), timeoutMs);
        // 当 `codex app-server` 提前断开时立即按关闭状态收口等待 Promise
        const onClose = () => settle({ ok: false, closed: true });
        // 流式累加增量回答文本并在收到 `turn/completed` 或错误事件时完成收口
        const onMsg = (msg) => {
          if (msg.method === "turn/completed") {
            const tid = msg.params?.threadId;
            if (!tid || tid === targetThreadId) {
              const status = msg.params?.turn?.status || "";
              settle({ ok: status !== "failed", status });
              return true;
            }
          }
          if (msg.method === "turn/failed" || msg.method === "error") {
            const tid = msg.params?.threadId;
            if (!tid || tid === targetThreadId) {
              settle({ ok: false, error: msg.params?.message || "turn failed" });
              return true;
            }
          }
          return false;
        };
        listeners.push(onMsg);
        child.once("close", onClose);
      });

    // 将当前线程的操作审批交给用户，其余不支持的服务端请求显式拒绝。
    const replyToServerRequest = async ({ id, method, params }) => {
      let response = { error: { code: -32601, message: "Unsupported Codex client request" } };
      const approval = method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval";
      if (approval && params?.threadId === activeThreadId) {
        const detail = [params.reason, params.command, params.cwd, params.grantRoot]
          .filter(value => typeof value === "string" && value).join("\n");
        let decision = "decline";
        if (detail && vscodeApi.window?.showWarningMessage) {
          const selected = await vscodeApi.window.showWarningMessage(
            method === "item/commandExecution/requestApproval" ?
              "Codex requests permission to run a command" : "Codex requests permission to change files",
            { modal: true, detail }, "Allow once"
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
        } else if (msg.method) {
          for (let i = listeners.length - 1; i >= 0; i--) {
            if (listeners[i](msg)) listeners.splice(i, 1);
          }
        }
      }
    });

    child.stderr.resume();
    child.stdin.on("error", cleanupChild);
    child.on("close", cleanupChild);
    child.on("error", cleanupChild);

    let activeThreadId = "";
    let reused = false;
    let turnStartPending = false;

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

      // 优先复用固定的精读会话；若因右侧面板正打开同一线程而短暂占锁，先切回根路由释放句柄再重试一次，杜绝误调 thread/start 新开对话框
      // Resume the persistent deep-read thread; if momentarily locked by the open webview, release via root route `/` and retry before ever creating a new thread
      const model = sideChatHandoff ? { model: "gpt-6.2-astra" } : {};
      if (sideChatHandoff && sessionId) {
        const response = await prepare(() => sendRpc("thread/resume", { threadId: sessionId, ...model }));
        if (response.error || response.result?.thread?.id !== sessionId) {
          throw new Error(response.error?.message || "Codex did not resume the requested thread");
        }
        activeThreadId = sessionId;
        reused = true;
      } else if (sessionId) {
        let resumeRes = await sendRpc("thread/resume", { threadId: sessionId }).catch(() => null);
        if ((!resumeRes || resumeRes.error) && this.hasSessionOnDisk(sessionId)) {
          try {
            await vscodeApi.env.openExternal(vscodeApi.Uri.parse("vscode://openai.chatgpt/"));
          } catch {}
          await this._sleep(350);
          resumeRes = await sendRpc("thread/resume", { threadId: sessionId }).catch(() => null);
        }
        if (resumeRes && !resumeRes.error && (resumeRes.result?.thread?.id || sessionId)) {
          activeThreadId = String(resumeRes.result?.thread?.id || sessionId).trim();
          reused = true;
        }
      }

      if (!activeThreadId) {
        const startRes = await prepare(() => sendRpc("thread/start", {
          cwd: validCwd,
          ...(sideChatHandoff ? {} : {
            sandbox: allowWorkspaceWrite ? "workspace-write" : "read-only",
            approvalPolicy: "never",
          }),
          ephemeral: false,
          ...model,
        }));
        if (sideChatHandoff && startRes?.error) throw new Error(startRes.error.message);
        if (startRes?.error || !startRes?.result?.thread?.id) {
          cleanupChild();
          return false;
        }
        activeThreadId = String(startRes.result.thread.id).trim();
      }

      if (sideChatHandoff) {
        // 不传编辑器选项，让命令使用工作台协议处理器，并保留当前窗口编号。
        await prepare(() => vscodeApi.commands.executeCommand("vscode.open", windowRoute.with({
          path: `/local/${activeThreadId}`,
        })));
      }

      // 完成通知可能和启动回执位于同一批输出，先按轮次编号暂存。
      let acceptedTurnId = "";
      const earlyCompletions = new Set();
      if (sideChatHandoff) {
        listeners.push((message) => {
          const params = message.params;
          if (params?.threadId !== activeThreadId) return false;
          const terminal = message.method === "turn/completed" || message.method === "turn/failed" ||
            (message.method === "error" && params.willRetry === false);
          if (!terminal) return false;
          const completedId = params.turn?.id || params.turnId;
          if (!completedId) return false;
          if (!acceptedTurnId) earlyCompletions.add(completedId);
          if (completedId !== acceptedTurnId) return false;
          void closeGracefully();
          return true;
        });
      }
      const turnDonePromise = sideChatHandoff ? null : waitTurnDone(activeThreadId);
      if (sideChatHandoff && (Date.now() >= deadline || signal?.aborted)) {
        throw new Error("Codex handoff expired before turn submission");
      }
      turnStartPending = true;
      const turnStartRes = await sendRpc(
        "turn/start",
        {
          threadId: activeThreadId,
          ...model,
          input: [{ type: "text", text: prompt }],
        },
        sideChatHandoff ? Math.max(1, Math.min(30000, deadline - Date.now())) : 30000
      );
      if (sideChatHandoff && turnStartRes?.error) {
        turnStartPending = false;
        throw new Error(turnStartRes.error.message);
      }
      if (turnStartRes?.error) {
        cleanupChild();
        return false;
      }

      if (sideChatHandoff) {
        if (!turnStartRes?.result?.turn?.id) throw new Error("Codex did not acknowledge the turn");
        acceptedTurnId = turnStartRes.result.turn.id;
        if (earlyCompletions.has(acceptedTurnId)) void closeGracefully();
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

      // 释放后台连接后，严禁调用 `chatgpt.newChat`（`isNew: true` 会在异步延迟后把右侧面板切进空白新对话框！）
      // 改为统一走同通道 `navigateToRoute`：先轻切根路由 `/` 卸掉旧缓存，再带时间戳重进同一个 `activeThreadId`
      // Never call `chatgpt.newChat` (`isNew: true`), which asynchronously spawns an empty dialog!
      // Instead route cleanly via `navigateToRoute`: `/` -> `/local/<activeThreadId>?ts=...` in strict FIFO order
      try {
        await vscodeApi.env.openExternal(vscodeApi.Uri.parse("vscode://openai.chatgpt/"));
        await this._sleep(140);
        await this.launchInExtension(vscodeApi, { sessionId: activeThreadId, refresh: true });
      } catch {}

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
      const succeeded = Boolean(turnRes.ok);
      return { ok: succeeded, sessionId: activeThreadId, reused, via: "extension" };
    } catch (error) {
      cleanupChild();
      return sideChatHandoff ? {
        ok: false, accepted: turnStartPending ? null : false, uncertain: turnStartPending, sessionId: activeThreadId,
        reused, via: "extension", error: error.message,
      } : false;
    }
  }

  // 通过 `codex app-server` 标准输入输出调用单次 JSON-RPC 接口
  _rpc(vscodeApi, method, params) {
    return callStdioJsonRpc({
      bin: this.resolveCliBinary(vscodeApi),
      args: ["app-server"],
      clientInfo: CLIENT_INFO,
      method,
      params,
    });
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

  // 删除或归档前先把右侧 Codex Side Chat 导航回首页，避免面板继续持有待删线程焦点
  async _navigateSideChatAway(vscodeApi) {
    try {
      if (vscodeApi?.env?.openExternal && vscodeApi?.Uri?.parse) {
        await vscodeApi.env.openExternal(vscodeApi.Uri.parse("vscode://openai.chatgpt/"));
        await this._sleep(120);
      }
    } catch {}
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
    await this._navigateSideChatAway(vscodeApi);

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
      const cliRes = await execFileAsync(cli, cliArgs, 10000);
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
      await this._navigateSideChatAway(vscodeApi);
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

  // 实时识别右侧 Codex Side Chat 当前打开/聚焦的会话：
  // 结合 `thread-writer-locks/*.lock`、`state_5.sqlite` 的 `recency_at_ms` 活跃度、子代理父链溯源与 VS Code `thread-user-activity-times-v1`
  // 结合 `~/.codex/logs_2.sqlite` 检测用户在当前窗口 Codex Side Chat 打开会话后是否已点返回切回 `Chats` 开始页（规避页面缓存 900s 延迟释放）
  _checkReturnedHomeViaLogsDb(activeSinceMs, appServerSpawnMs = 0) {
    if (!activeSinceMs || !this._rootDir) return null;
    const logsDb = path.join(this._rootDir, "logs_2.sqlite");
    if (!fs.existsSync(logsDb)) return null;

    try {
      let targetUuid = "";
      if (appServerSpawnMs > 0) {
        const spawnSec = Math.floor(appServerSpawnMs / 1000);
        if (
          this._cachedAppServerUuid &&
          this._cachedAppServerUuid.spawnSec === spawnSec &&
          this._cachedAppServerUuid.uuid
        ) {
          targetUuid = this._cachedAppServerUuid.uuid;
        } else {
          const uuidRows = querySqliteRows(
            logsDb,
            `SELECT process_uuid FROM logs
             WHERE id > (SELECT COALESCE(MAX(id), 0) - 2500 FROM logs)
               AND ts BETWEEN ${spawnSec - 2} AND ${spawnSec + 20}
               AND feedback_log_body LIKE '%extension-request:%'
             ORDER BY id ASC LIMIT 1`
          );
          targetUuid = String(uuidRows[0]?.process_uuid || "").trim();
          if (targetUuid) {
            this._cachedAppServerUuid = { spawnSec, uuid: targetUuid };
          }
        }
      }
      if (!targetUuid) return null;

      const sinceSec = Math.max(0, Math.floor(activeSinceMs / 1000));
      const safeUuid = targetUuid.replace(/'/g, "''");
      const rows = querySqliteRows(
        logsDb,
        `SELECT ts, ts_nanos, feedback_log_body FROM logs
         WHERE id > (SELECT COALESCE(MAX(id), 0) - 900 FROM logs)
           AND ts >= ${sinceSec}
           AND process_uuid = '${safeUuid}'
           AND feedback_log_body LIKE 'app-server request:%'
         ORDER BY id ASC`
      );
      if (!rows || rows.length === 0) return null;

      const bursts = [];
      for (const r of rows) {
        const tMs = Number(r.ts || 0) * 1000 + Math.floor(Number(r.ts_nanos || 0) / 1e6);
        if (tMs <= activeSinceMs + 450) continue;
        const body = String(r.feedback_log_body || "");
        const afterPrefix = body.slice("app-server request:".length).trim();
        const method = afterPrefix.split(/\s+/)[0] || "";
        if (!method) continue;
        const isExtAuth =
          method === "getAuthStatus" && body.includes('request_id=String("extension-request:');
        const prevBurst = bursts[bursts.length - 1];
        if (!prevBurst || tMs - prevBurst.endMs > 450) {
          bursts.push({
            startMs: tMs,
            endMs: tMs,
            methods: [method],
            extAuthCount: isExtAuth ? 1 : 0,
          });
        } else {
          prevBurst.endMs = tMs;
          prevBurst.methods.push(method);
          if (isExtAuth) prevBurst.extAuthCount++;
        }
      }

      const NON_ACTIVE_THREAD_RPCS = new Set([
        "thread/list",
        "thread/search",
        "thread/loaded/list",
        "thread/delete",
        "thread/archive",
        "thread/unarchive",
      ]);
      let returnedHome = false;
      let homeAt = 0;
      for (const b of bursts) {
        const hasThreadRpc = b.methods.some(
          (m) =>
            m.startsWith("turn/") ||
            (m.startsWith("thread/") && !NON_ACTIVE_THREAD_RPCS.has(m))
        );
        if (hasThreadRpc) {
          returnedHome = false;
        } else if (b.extAuthCount >= 2) {
          returnedHome = true;
          homeAt = b.endMs;
        }
      }
      return returnedHome ? { isHomeScreen: true, focusedAt: homeAt } : null;
    } catch {
      return null;
    }
  }

  // 读取并解析当前 VS Code 窗口对应的 `Codex.log` 实时会话流挂载状态：
  // 自动跳过 `code --install-extension` 产生的空 CLI 日志目录，并兼容 `Reload Window` 在 `exthost.log` 尾部追加新 PID 的场景。
  _resolveWindowCodexLogState(
    globalStorageDbPath = "",
    explicitCodexLogPath = "",
    targetExtHostPid = process.pid
  ) {
    let logPath = String(explicitCodexLogPath || "").trim();
    if (logPath) {
      if (!fs.existsSync(logPath)) {
        return { sessionId: "", focusedAt: 0, isHomeScreen: true };
      }
    } else if (globalStorageDbPath) {
      const codeDir = path.resolve(path.dirname(globalStorageDbPath), "..", "..");
      const logsRoot = path.join(codeDir, "logs");
      if (!fs.existsSync(logsRoot)) return null;

      if (
        !this._cachedWindowExthost ||
        this._cachedWindowExthost.pid !== targetExtHostPid ||
        this._cachedWindowExthost.logsRoot !== logsRoot ||
        !this._cachedWindowExthost.dir ||
        !fs.existsSync(this._cachedWindowExthost.dir)
      ) {
        let matchedDir = "";
        const pidNeedle = `Extension host with pid ${targetExtHostPid} started`;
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
              if (!fs.existsSync(ehLog)) continue;
              try {
                const ehSt = fs.statSync(ehLog);
                let ehText = "";
                if (ehSt.size <= 512 * 1024) {
                  ehText = fs.readFileSync(ehLog, "utf8");
                } else {
                  const fd = fs.openSync(ehLog, "r");
                  try {
                    const headBuf = Buffer.alloc(8192);
                    const headBytes = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
                    const tailLen = 256 * 1024;
                    const tailBuf = Buffer.alloc(tailLen);
                    const tailBytes = fs.readSync(fd, tailBuf, 0, tailLen, ehSt.size - tailLen);
                    ehText =
                      headBuf.subarray(0, headBytes).toString("utf8") +
                      "\n" +
                      tailBuf.subarray(0, tailBytes).toString("utf8");
                  } finally {
                    fs.closeSync(fd);
                  }
                }
                if (ehText.includes(pidNeedle)) {
                  matchedDir = ehDir;
                  break;
                }
              } catch {}
            }
            if (matchedDir) break;
          }
        } catch {}
        this._cachedWindowExthost = { pid: targetExtHostPid, logsRoot, dir: matchedDir };
      }

      if (!this._cachedWindowExthost.dir) {
        return null;
      }
      logPath = path.join(this._cachedWindowExthost.dir, "openai.chatgpt", "Codex.log");
      if (!fs.existsSync(logPath)) {
        return null;
      }
    } else {
      return null;
    }

    let st;
    try {
      st = fs.statSync(logPath);
    } catch {
      return { sessionId: "", focusedAt: 0, isHomeScreen: true };
    }

    let raw = "";
    if (
      this._cachedCodexLogState &&
      this._cachedCodexLogState.logPath === logPath &&
      this._cachedCodexLogState.mtimeMs === st.mtimeMs &&
      this._cachedCodexLogState.size === st.size
    ) {
      const cachedRes = { ...this._cachedCodexLogState.result };
      if (!cachedRes.isHomeScreen && cachedRes.sessionId) {
        const homeRpc = this._checkReturnedHomeViaLogsDb(
          cachedRes.focusedAt,
          this._cachedCodexLogState.appServerSpawnMs || 0
        );
        if (homeRpc?.isHomeScreen) {
          return { sessionId: "", focusedAt: homeRpc.focusedAt, isHomeScreen: true };
        }
      }
      return cachedRes;
    }

    try {
      const maxRead = 4 * 1024 * 1024;
      if (st.size > maxRead) {
        const fd = fs.openSync(logPath, "r");
        try {
          const buf = Buffer.alloc(maxRead);
          const bytes = fs.readSync(fd, buf, 0, maxRead, st.size - maxRead);
          raw = buf.subarray(0, bytes).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } else {
        raw = fs.readFileSync(logPath, "utf8");
      }
    } catch {
      return { sessionId: "", focusedAt: 0, isHomeScreen: true };
    }

    // 同一窗口执行 `Reload Window` 后会在同一份 `Codex.log` 末尾追加新的 `Activating Codex extension`，只取最后一次激活后的片段
    const lastBootIdx = raw.lastIndexOf("Activating Codex extension");
    if (lastBootIdx > 0) {
      const lineStart = raw.lastIndexOf("\n", lastBootIdx);
      raw = raw.slice(lineStart >= 0 ? lineStart + 1 : lastBootIdx);
    }

    const activeMap = new Map();
    let lastEventAt = 0;
    let appServerSpawnMs = 0;
    for (const line of raw.split(/\r?\n/)) {
      if (
        !line.includes("thread_stream_view_activity_changed") &&
        !line.includes("app_server_restart_recovery_done") &&
        !line.includes("initialSurface=home") &&
        !line.includes("Activating Codex extension") &&
        !line.includes("Spawning codex app-server") &&
        !line.includes("Failed to resume conversation") &&
        !line.includes("vmEvent=thread_resume_failed")
      ) {
        continue;
      }
      const tsMatch = line.match(
        /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/
      );
      const lineTs = tsMatch
        ? Date.parse(`${tsMatch[1]}T${tsMatch[2]}${tsMatch[3] || ""}`) || lastEventAt
        : lastEventAt;

      if (line.includes("Spawning codex app-server")) {
        if (lineTs > 0) appServerSpawnMs = lineTs;
      } else if (line.includes("Activating Codex extension") || line.includes("initialSurface=home")) {
        activeMap.clear();
        if (lineTs > 0) lastEventAt = lineTs;
      } else if (line.includes("app_server_restart_recovery_done")) {
        const m = line.match(/\bcurrentConversationId=([^\s]+)/);
        if (m) {
          const cid = m[1].trim();
          if (!cid || cid === "null" || cid === "undefined") {
            activeMap.clear();
          } else {
            activeMap.delete(cid);
            activeMap.set(cid, lineTs);
          }
          if (lineTs > 0) lastEventAt = lineTs;
        }
      } else if (line.includes("thread_stream_view_activity_changed")) {
        const actM = line.match(/\bactive=(true|false)\b/);
        const cidM = line.match(/\bconversationId=([^\s]+)/);
        if (actM && cidM) {
          const cid = cidM[1].trim();
          if (actM[1] === "true") {
            activeMap.delete(cid);
            activeMap.set(cid, lineTs);
          } else {
            activeMap.delete(cid);
          }
          if (lineTs > 0) lastEventAt = lineTs;
        }
      } else if (
        line.includes("Failed to resume conversation") ||
        line.includes("vmEvent=thread_resume_failed")
      ) {
        const cidM = line.match(/\b(?:conversationId|threadId)=([^\s]+)/);
        if (cidM) {
          activeMap.delete(cidM[1].trim());
          if (lineTs > 0) lastEventAt = lineTs;
        }
      }
    }

    let result;
    if (activeMap.size === 0) {
      result = {
        sessionId: "",
        focusedAt: lastEventAt || Math.floor(st.mtimeMs || 0),
        isHomeScreen: true,
      };
    } else {
      let pickedId = "";
      let pickedTs = 0;
      for (const [cid, ts] of activeMap.entries()) {
        if (!pickedId || ts >= pickedTs) {
          pickedId = cid;
          pickedTs = ts;
        }
      }
      result = {
        sessionId: pickedId,
        focusedAt: pickedTs || Math.floor(st.mtimeMs || 0),
        isHomeScreen: false,
      };
    }

    this._cachedCodexLogState = {
      logPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      appServerSpawnMs,
      result,
    };

    if (!result.isHomeScreen && result.sessionId) {
      const homeRpc = this._checkReturnedHomeViaLogsDb(result.focusedAt, appServerSpawnMs);
      if (homeRpc?.isHomeScreen) {
        return { sessionId: "", focusedAt: homeRpc.focusedAt, isHomeScreen: true };
      }
    }
    return { ...result };
  }

  // 实时识别当前窗口 Codex Side Chat 正在打开的对话（停留在 `Chats` 开始页时返回 `isHomeScreen: true`），无窗口日志目录时回退锁与数据库
  detectFocusedSession({
    storageDbPath = "",
    globalStorageDbPath = "",
    codexLogPath = "",
    extHostPid = process.pid,
    validSessionIds = null,
  } = {}) {
    const allowSet = toIdAllowSet(validSessionIds);

    const parentMap = new Map();
    if (fs.existsSync(this._stateDb)) {
      try {
        for (const r of querySqliteRows(
          this._stateDb,
          "SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges"
        )) {
          if (r?.child_thread_id && r?.parent_thread_id) {
            parentMap.set(String(r.child_thread_id).trim(), String(r.parent_thread_id).trim());
          }
        }
      } catch {}
    }

    // 沿 `thread_spawn_edges` 子代理派生链向上回溯顶层父对话 ID（最多 6 层防环）
    const resolveTopThread = (rawId) => {
      let cur = String(rawId || "").trim();
      let guard = 0;
      while (cur && parentMap.has(cur) && guard < 6) {
        cur = parentMap.get(cur);
        guard++;
      }
      return cur;
    };

    const liveLogState = this._resolveWindowCodexLogState(
      globalStorageDbPath,
      codexLogPath,
      extHostPid
    );
    if (liveLogState) {
      if (liveLogState.isHomeScreen || !liveLogState.sessionId) {
        return {
          sessionId: "",
          focusedAt: liveLogState.focusedAt || 0,
          isHomeScreen: true,
        };
      }
      const topId = resolveTopThread(liveLogState.sessionId);
      if (!topId || (allowSet && !allowSet.has(topId) && !this.hasSessionOnDisk(topId))) {
        return {
          sessionId: "",
          focusedAt: liveLogState.focusedAt || 0,
          isHomeScreen: true,
        };
      }
      return {
        sessionId: topId,
        focusedAt: liveLogState.focusedAt || 0,
        isHomeScreen: false,
      };
    }

    let bestId = "";
    let bestAt = 0;
    // 回溯子代理顶层父会话并择优记录最近活跃的有效 Codex 线程 ID 与时间戳
    const consider = (rawId, ts) => {
      const id = resolveTopThread(rawId);
      let numTs = Number(ts) || 0;
      if (numTs > 0 && numTs < 1e11) numTs *= 1000;
      const cleanTs = Math.floor(numTs);
      if (!id || cleanTs <= bestAt) return;
      if (allowSet && !allowSet.has(id)) return;
      bestId = id;
      bestAt = cleanTs;
    };

    if (fs.existsSync(this._locksDir)) {
      try {
        for (const f of fs.readdirSync(this._locksDir)) {
          if (!f.endsWith(".lock")) continue;
          const id = f.slice(0, -5).trim();
          if (!id || id.startsWith(".")) continue;
          const st = fs.statSync(path.join(this._locksDir, f));
          consider(id, st.mtimeMs || 0);
        }
      } catch {}
    }

    if (fs.existsSync(this._stateDb)) {
      try {
        const hasThreadsTbl = querySqliteRows(
          this._stateDb,
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads' LIMIT 1"
        );
        if (hasThreadsTbl.length > 0) {
          const rows = querySqliteRows(
            this._stateDb,
            "SELECT id, recency_at_ms, updated_at_ms, updated_at FROM threads WHERE archived = 0 ORDER BY recency_at_ms DESC LIMIT 8"
          );
          for (const r of rows) {
            consider(
              r?.id,
              Number(r?.recency_at_ms) || Number(r?.updated_at_ms) || Number(r?.updated_at) || 0
            );
          }
        }
      } catch {}
    }

    for (const dbPath of [storageDbPath, globalStorageDbPath]) {
      if (!dbPath || !fs.existsSync(dbPath)) continue;
      try {
        const rows = querySqliteRows(
          dbPath,
          "SELECT value FROM ItemTable WHERE key = 'openai.chatgpt' LIMIT 1"
        );
        if (rows[0]?.value) {
          const parsed = JSON.parse(rows[0].value);
          const times = parsed?.["persisted-atom-state"]?.["thread-user-activity-times-v1"];
          if (times && typeof times === "object") {
            for (const [k, ts] of Object.entries(times)) {
              let tid = k;
              if (k.startsWith("[")) {
                try {
                  const arr = JSON.parse(k);
                  if (Array.isArray(arr) && arr[1]) tid = String(arr[1]);
                } catch {}
              }
              consider(tid, ts);
            }
            break;
          }
        }
      } catch {}
    }

    return { sessionId: bestId, focusedAt: bestAt };
  }

  // 执行零落盘、零污染的临时旁路问答（`codex exec --ephemeral -s read-only`），回答完即销毁临时输出，绝不写入会话数据库
  // Execute a zero-persistence ephemeral `/side` question via `codex exec --ephemeral -s read-only`
  async runEphemeralSideQuestion(vscodeApi, { prompt, contextText = "", cwd = "" } = {}) {
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return { ok: false, error: "Codex CLI binary not found" };
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, error: "Empty side question" };

    const outPath = path.join(
      os.tmpdir(),
      `mhh-side-codex-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`
    );
    const fullPrompt = this._buildEphemeralSidePrompt(cleanPrompt, contextText);

    const args = [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
      "-c",
      'model_reasoning_effort="high"',
      "-o",
      outPath,
    ];
    if (cwd && fs.existsSync(cwd)) {
      args.push("-C", cwd);
    }
    args.push(fullPrompt);

    try {
      const res = await execFileAsync(cli, args, 110000, {
        env: { ...process.env, MHH_EPHEMERAL_SIDE: "1" },
        maxBuffer: 8 * 1024 * 1024,
      });
      let answer = "";
      if (fs.existsSync(outPath)) {
        answer = fs.readFileSync(outPath, "utf8").trim();
      }
      if (!answer && res.ok && res.stdout) {
        answer = String(res.stdout).trim();
      }
      if (!answer) {
        return { ok: false, error: (res.stderr || "Codex ephemeral /side returned empty response").trim() };
      }
      return { ok: true, answer };
    } finally {
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {}
    }
  }
}

module.exports = { CodexProvider };
