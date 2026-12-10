/**
 * Google Antigravity 适配器
 * Google Antigravity harness adapter (SQLite summaries + pbtxt annotations + ConversationService + agy CLI).
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { BaseProvider } = require("./baseProvider");
const {
  HOME,
  normalizePath,
  parseTimestampMs,
  cleanTitle,
  computeStepTokensPerSec,
  unwrapQuotedPath,
  isExistingFile,
  isNoiseFilePath,
  isTooBroadDir,
  isStandaloneScratchDir,
  ensureStandaloneWorkspaceDir,
  createProject,
  createSession,
  toIdAllowSet,
  removePathWithTrash,
  isSafeSessionId,
  isStrictSubpath,
  withFileLockSync,
  atomicWriteTextSync,
} = require("../core/types");
const {
  statToken,
  statDirFilesToken,
  readFileTailUtf8,
  readFileHeadTailUtf8,
} = require("../core/cache");
const { querySqliteRows, mutateSqlite } = require("../core/sqlite");
const { findBinary, execFileAsync, shellQuote } = require("../core/process");
const { sessionFilesRemapSig, finalizeSessionFiles } = require("../core/fileTreeSync");

// Antigravity 的 pbtxt 会把中文等非 ASCII 字符转成八进制字节序列（如 \344\270\255），需按字节拼回 UTF-8
// Protobuf text format escapes non-ASCII bytes as octal (\344\270\255); collect raw bytes before UTF-8 decoding
function unescapePbtxtString(raw) {
  if (!raw || typeof raw !== "string") return "";
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        let oct = next;
        let j = i + 2;
        while (j < raw.length && oct.length < 3 && raw[j] >= "0" && raw[j] <= "7") {
          oct += raw[j];
          j++;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i = j - 1;
        continue;
      }
      if (next === "x" && i + 3 < raw.length) {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16) & 0xff);
          i += 3;
          continue;
        }
      }
      const esc = { n: 0x0a, r: 0x0d, t: 0x09, '"': 0x22, "'": 0x27, "\\": 0x5c };
      if (next in esc) {
        bytes.push(esc[next]);
        i += 1;
        continue;
      }
    }
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const READ_TOOLS = new Set(["read_file", "view_file"]);

class AntigravityProvider extends BaseProvider {
  // 初始化 Antigravity 提供器，绑定本地摘要库、对话 brain 目录、注释文件目录与项目配置目录
  constructor() {
    super({
      id: "antigravity",
      name: "Antigravity",
      shortName: "AGY",
      extensionId: "Google.google-antigravity",
      flagshipModel: "Gemini 4 Neon",
      models: [{ id: "ag-neon", label: "Gemini 4 Neon" }],
      desktopAppPaths: ["/Applications/Antigravity.app"],
    });
    this._rootDir = path.join(HOME, ".gemini", "antigravity");
    this._dbPath = path.join(this._rootDir, "conversation_summaries.db");
    this._annotationsDir = path.join(this._rootDir, "annotations");
    this._brainDir = path.join(this._rootDir, "brain");
    this._conversationsDir = path.join(this._rootDir, "conversations");
    this._cliBrainDir = path.join(HOME, ".gemini", "antigravity-cli", "brain");
    this._projectsDir = path.join(HOME, ".gemini", "config", "projects");
    this._timers = new Set();
  }

  // 释放基类子进程并清理所有待执行的延时标题加固与会话认领定时器
  dispose() {
    super.dispose();
    for (const t of this._timers) clearTimeout(t);
    this._timers.clear();
  }

  // 解析已删除 Antigravity 会话墓碑文件路径（从 `_rootDir` 反推用户主目录，保证单元测试临时沙盒完全隔离）
  _resolveDeletedTombstonePath() {
    const inferredHome = path.dirname(path.dirname(this._rootDir)) || HOME;
    return path.join(inferredHome, ".multi-harness-hub", "deleted-antigravity-sessions.json");
  }

  // 带文件指纹缓存读取已永久删除的 Antigravity 会话墓碑集合，彻底阻断后台语言服务跨目录重索引复活
  _readDeletedTombstones() {
    const fp = this._resolveDeletedTombstonePath();
    const sig = statToken(fp);
    if (sig === "0") return new Set();
    const hit = this._fileCache.get("deletedTombstones", sig);
    if (hit !== undefined) return hit;
    const set = new Set();
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      const list = Array.isArray(parsed?.ids) ? parsed.ids : Array.isArray(parsed) ? parsed : [];
      for (const item of list) {
        const clean = String(item || "").trim();
        if (clean) set.add(clean);
      }
    } catch {}
    this._fileCache.set("deletedTombstones", sig, set);
    return set;
  }

  // 将本次彻底删除的父子会话 ID 跨进程加锁原子持久化写入墓碑文件（上限保留最近 600 条记录）
  _recordDeletedTombstones(ids) {
    const additions = [];
    for (const raw of ids || []) {
      const clean = String(raw || "").trim();
      if (isSafeSessionId(clean)) additions.push(clean);
    }
    if (additions.length === 0) return;
    const fp = this._resolveDeletedTombstonePath();
    withFileLockSync(fp, () => {
      this._fileCache.delete("deletedTombstones");
      const existing = Array.from(this._readDeletedTombstones());
      const merged = [];
      const seen = new Set();
      for (const id of [...existing, ...additions]) {
        if (!seen.has(id)) {
          seen.add(id);
          merged.push(id);
        }
      }
      const trimmed = merged.slice(-600);
      try {
        atomicWriteTextSync(fp, JSON.stringify({ updatedAt: Date.now(), ids: trimmed }, null, 2) + "\n");
        this._fileCache.set("deletedTombstones", statToken(fp), new Set(trimmed));
      } catch {}
    });
  }

  // 枚举 `~/.gemini/` 下所有 Antigravity 数据根目录（涵盖默认 `antigravity`、`antigravity-cli` 及数据库 `app_data_dir` 指定目录）
  _collectAppDataRoots(sessionId = "") {
    const geminiDir = this._rootDir ? path.dirname(this._rootDir) : "";
    const roots = new Set();
    if (this._rootDir) roots.add(this._rootDir);
    if (this._cliBrainDir) roots.add(path.dirname(this._cliBrainDir));
    if (geminiDir) roots.add(path.join(geminiDir, "antigravity-cli"));
    if (geminiDir && fs.existsSync(geminiDir)) {
      try {
        for (const ent of fs.readdirSync(geminiDir, { withFileTypes: true })) {
          if (ent.isDirectory() && /^antigravity(?:-[A-Za-z0-9._-]+)?$/.test(ent.name)) {
            roots.add(path.join(geminiDir, ent.name));
          }
        }
      } catch {}
    }
    const cleanId = String(sessionId || "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
    if (cleanId && geminiDir) {
      const dbCandidates = new Set([this._dbPath]);
      for (const r of roots) {
        dbCandidates.add(path.join(r, "conversation_summaries.db"));
      }
      for (const dbFile of dbCandidates) {
        if (!dbFile || !fs.existsSync(dbFile)) continue;
        const rows = querySqliteRows(
          dbFile,
          `SELECT DISTINCT app_data_dir FROM conversation_summaries WHERE conversation_id = '${cleanId}'`
        );
        for (const row of rows) {
          const dirName = String(row?.app_data_dir || "").trim();
          if (dirName && /^[A-Za-z0-9._-]+$/.test(dirName)) {
            roots.add(path.join(geminiDir, dirName));
          }
        }
      }
    }
    return Array.from(roots);
  }

  // 直接校验 Antigravity 会话在所有数据根目录/数据库中是否仍然存活且未归档、未入墓碑
  // Check whether an Antigravity conversation exists across any `app_data_dir` on disk/DB and is neither archived nor tombstoned
  hasSessionOnDisk(sessionId) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return false;
    if (this._readDeletedTombstones().has(cleanId)) return false;
    const ann = this._readAnnotation(cleanId);
    if (ann.archived) return false;

    const roots = this._collectAppDataRoots(cleanId);
    const dbFiles = new Set([this._dbPath]);
    for (const root of roots) {
      dbFiles.add(path.join(root, "conversation_summaries.db"));
    }
    for (const dbFile of dbFiles) {
      if (!dbFile || !fs.existsSync(dbFile)) continue;
      const rows = querySqliteRows(
        dbFile,
        `SELECT conversation_id, killed FROM conversation_summaries WHERE conversation_id = '${cleanId}' LIMIT 1`
      );
      if (rows.length > 0 && Number(rows[0].killed || 0) !== 0) {
        return false;
      }
      if (rows.length > 0) {
        return true;
      }
    }

    const diskTargets = new Set([
      path.join(this._brainDir, cleanId),
      path.join(this._cliBrainDir, cleanId),
      path.join(this._annotationsDir, `${cleanId}.pbtxt`),
    ]);
    if (this._conversationsDir) {
      for (const ext of ["", ".db", ".pb", ".json"]) {
        diskTargets.add(path.join(this._conversationsDir, `${cleanId}${ext}`));
      }
    }
    for (const root of roots) {
      diskTargets.add(path.join(root, "brain", cleanId));
      diskTargets.add(path.join(root, "annotations", `${cleanId}.pbtxt`));
      for (const ext of ["", ".db", ".pb", ".json"]) {
        diskTargets.add(path.join(root, "conversations", `${cleanId}${ext}`));
      }
    }
    for (const p of diskTargets) {
      if (fs.existsSync(p)) return true;
    }
    return false;
  }

  // 枚举当前 brain 目录下的所有会话文件夹名，以便在新对话尚未写出非空 transcript 时第一时间捕获其 UUID
  // Snapshot existing `brain/<uuid>` directories so brand-new conversations are detected before transcript flush
  _listBrainConversationDirs() {
    const ids = new Set();
    for (const root of [this._brainDir, this._cliBrainDir]) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith(".")) ids.add(ent.name.trim());
        }
      } catch {}
    }
    return ids;
  }

  // 双写锁定固定会话标题（同步写入 `.pbtxt` 注释文件 + 调用 ConversationService，并在后台自动起名器跑完后延时复写加固）
  // Lock persistent session title via both `.pbtxt` and `ConversationService`, with delayed re-enforcement against LLM auto-titlers
  async _enforcePersistentTitle(vscodeApi, sessionId, targetTitle) {
    if (!sessionId || !targetTitle) return;
    this._updateAnnotationPbtxt(sessionId, { title: targetTitle });
    try {
      await this.renameSession(vscodeApi, { sessionId, newTitle: targetTitle });
    } catch {}
    for (const ms of [6000, 16000]) {
      const timer = setTimeout(async () => {
        this._timers.delete(timer);
        this._updateAnnotationPbtxt(sessionId, { title: targetTitle });
        try {
          await this.renameSession(vscodeApi, { sessionId, newTitle: targetTitle });
        } catch {}
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
      this._timers.add(timer);
    }
  }

  // 当深度思考模型首轮超过轮询窗口才落盘时，后台继续认领新对话并写回持久存储，确保下一篇精读 100% 进同一会话
  // Background adoption fallback when extended-thinking models flush their conversation directory after the initial poll window
  _scheduleAdoptCreatedSession(vscodeApi, beforeIds, beforeDirs, targetTitle, onSessionCreated) {
    const delays = [4000, 10000, 22000];
    let adopted = false;
    for (const ms of delays) {
      const timer = setTimeout(async () => {
        this._timers.delete(timer);
        if (adopted) return;
        const foundId = this._findNewlyCreatedConversationId(beforeIds, beforeDirs);
        if (!foundId) return;
        adopted = true;
        if (targetTitle) {
          await this._enforcePersistentTitle(vscodeApi, foundId, targetTitle);
        }
        this.invalidateCache();
        if (typeof onSessionCreated === "function") {
          try {
            onSessionCreated(foundId);
          } catch {}
        }
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
      this._timers.add(timer);
    }
  }

  // 对比发送前后的会话快照与 brain 子目录列表，识别出刚创建的新主对话 UUID（多窗口并发出现多个未知候选时放弃盲认领，防止串改其他窗口对话）
  _findNewlyCreatedConversationId(beforeIds, beforeDirs) {
    this.invalidateCache();
    const freshList = this.readStorage({ limit: 40 }).sessions.filter(
      (s) => s?.id && !beforeIds.has(s.id)
    );
    if (freshList.length === 1) return freshList[0].id;
    if (freshList.length > 1) return "";

    const childSubagentIds = new Set(
      querySqliteRows(
        this._dbPath,
        "SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0 OR killed = 1"
      ).map((r) => String(r.conversation_id || "").trim())
    );
    const candidates = [];
    for (const root of [this._brainDir, this._cliBrainDir]) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const id = ent.name.trim();
          if (!id || beforeIds.has(id) || beforeDirs.has(id) || childSubagentIds.has(id)) continue;
          const full = path.join(root, id);
          const mtimeMs = fs.statSync(full).mtimeMs || 0;
          if (Date.now() - mtimeMs <= 5 * 60 * 1000) {
            candidates.push({ id, mtimeMs });
          }
        }
      } catch {}
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.id || "";
  }

  // 计算 Antigravity 本地数据库、注释文件、项目配置及最近活跃对话日志的复合状态指纹
  computeFingerprint() {
    const recentIds = Array.isArray(this._snapshot?.sessions)
      ? this._snapshot.sessions.slice(0, 8).map((s) => s.id)
      : [];
    const liveLogTokens = recentIds.map((id) =>
      statToken(path.join(this._brainDir, id, ".system_generated", "logs", "transcript.jsonl"))
    );
    const cliRoot = this._cliBrainDir ? path.dirname(this._cliBrainDir) : "";
    const cliDbPath = cliRoot ? path.join(cliRoot, "conversation_summaries.db") : "";
    return [
      statToken(this._dbPath),
      statToken(`${this._dbPath}-wal`),
      cliDbPath ? statToken(cliDbPath) : "0",
      cliDbPath ? statToken(`${cliDbPath}-wal`) : "0",
      statToken(this._resolveDeletedTombstonePath()),
      statToken(this._brainDir),
      statToken(this._conversationsDir),
      statToken(this._cliBrainDir),
      statDirFilesToken(this._annotationsDir, (n) => n.endsWith(".pbtxt")),
      statDirFilesToken(this._projectsDir, (n) => n.endsWith(".json")),
      ...liveLogTokens,
    ].join("|");
  }

  // 返回需要挂载文件监听的 Antigravity 本地目录及文件后缀匹配规则
  getWatchTargets() {
    return [
      {
        dir: this._rootDir,
        recursive: false,
        match: (f) =>
          f.includes("conversation_summaries") ||
          f.includes("agyhub_summaries") ||
          f.endsWith("-wal"),
      },
      {
        dir: this._brainDir,
        recursive: true,
        match: (f) => f.endsWith("transcript.jsonl") || f.endsWith(".md"),
      },
      {
        dir: this._conversationsDir,
        recursive: false,
        match: (f) => f.endsWith(".db") || f.endsWith("-wal"),
      },
      {
        dir: this._cliBrainDir,
        recursive: true,
        match: (f) => f.endsWith("transcript.jsonl"),
      },
      {
        dir: this._annotationsDir,
        recursive: false,
        match: (f) => f.endsWith(".pbtxt"),
      },
      {
        dir: this._projectsDir,
        recursive: false,
        match: (f) => f.endsWith(".json"),
      },
    ];
  }

  // 带缓存解析指定对话的 `.pbtxt` 注释文件（标题、置顶、收藏、归档标记及最后查看时间）
  _readAnnotation(conversationId) {
    const fp = path.join(this._annotationsDir, `${conversationId}.pbtxt`);
    const sig = statToken(fp);
    if (sig === "0") return {};
    const hit = this._fileCache.get(`ann:${conversationId}`, sig);
    if (hit !== undefined) return hit;

    let res = {};
    try {
      const raw = fs.readFileSync(fp, "utf8");
      const m = raw.match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
      const vm = raw.match(
        /last_user_view_time\s*:\s*\{[^}]*?\bseconds\s*:\s*(\d+)(?:[^}]*?\bnanos\s*:\s*(\d+))?[^}]*\}/
      );
      const lastUserViewMs = vm
        ? Number(vm[1]) * 1000 + Math.floor(Number(vm[2] || 0) / 1e6)
        : 0;
      res = {
        title: m && m[1] ? unescapePbtxtString(m[1]).trim() : "",
        archived: /\barchived\s*:\s*true\b/.test(raw),
        pinned: /\bpinned\s*:\s*true\b/.test(raw),
        starred: /\bstarred\s*:\s*true\b/.test(raw),
        lastUserViewMs,
      };
    } catch {}
    return this._fileCache.set(`ann:${conversationId}`, sig, res);
  }

  // 提取指定 Antigravity 对话产出的制品与读写过的代码文件列表（对超长日志采用增量字节偏移扫描）
  _extractSessionFiles(conversationId, projectPath) {
    const bDir = path.join(this._brainDir, conversationId);
    const tLog = path.join(bDir, ".system_generated", "logs", "transcript.jsonl");
    const sig = `${statToken(bDir)}|${statToken(tLog)}|${sessionFilesRemapSig()}|${projectPath || ""}`;
    const hit = this._fileCache.get(`files:${conversationId}`, sig);
    if (hit !== undefined) return hit;

    const fixedEdited = [];

    // 1. 对话根目录下的产物文件 / Top-level artifacts inside brain/<id>/
    if (fs.existsSync(bDir)) {
      try {
        for (const ent of fs.readdirSync(bDir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const full = path.join(bDir, ent.name);
          if (!isNoiseFilePath(full, true) && isExistingFile(full)) fixedEdited.push(full);
        }
      } catch {}
    }

    // 2. 用增量字节偏移索引器提取编辑/读取文件：长对话持续输出时只扫新增行，不再整份重读
    // Scan `transcript.jsonl` incrementally from last byteOffset so huge logs cost near-zero I/O mid-turn
    const indexed = this._jsonlIndex.scan(
      tLog,
      () => ({ edited: new Set(), read: new Set() }),
      (line, acc) => {
        if (line[0] !== "{" || !line.includes("tool_calls")) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        if (!Array.isArray(obj.tool_calls)) return;
        for (const tc of obj.tool_calls) {
          if (!tc || !tc.name || !tc.args) continue;
          const isWrite = WRITE_TOOLS.has(tc.name);
          const isRead = !isWrite && READ_TOOLS.has(tc.name);
          if (!isWrite && !isRead) continue;
          const p = unwrapQuotedPath(
            tc.args.Path || tc.args.path || tc.args.TargetFile || tc.args.AbsolutePath || tc.args.file_path
          );
          if (!p || isNoiseFilePath(p, isWrite)) continue;
          if (isWrite) acc.edited.add(p);
          else acc.read.add(p);
        }
      }
    );

    const files = finalizeSessionFiles({
      sessionKey: `antigravity:${conversationId}`,
      rawEdited: indexed.edited,
      rawRead: indexed.read,
      fixedEdited,
      projectPath,
    });
    return this._fileCache.set(`files:${conversationId}`, sig, files);
  }

  // 结合 SQLite 状态与 transcript.jsonl 尾部 24KB，一次提取实时活动状态与纯本地遥测（Cache % · tok/s · Ctx %）
  // Combine SQLite status with transcript.jsonl tail (24KB) to extract live activity & local telemetry
  _inspectLiveActivity(conversationId, dbUpdatedAt, rawStatus, notFullyIdle) {
    let state = "";
    let latestMs = dbUpdatedAt || 0;

    if (
      rawStatus.includes("WAIT") ||
      rawStatus.includes("CONFIRM") ||
      rawStatus.includes("INPUT") ||
      rawStatus.includes("APPROV") ||
      rawStatus.includes("PAUSED")
    ) {
      state = "needs_you";
    } else if (
      rawStatus.includes("RUNNING") ||
      (Boolean(notFullyIdle) && Date.now() - latestMs < 10 * 60 * 1000)
    ) {
      state = "running";
    }

    const tLog = path.join(this._brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tLog)) return { state, latestMs, tokensUsed: 0, telemetry: null };

    let st;
    try {
      st = fs.statSync(tLog);
    } catch {
      return { state, latestMs, tokensUsed: 0, telemetry: null };
    }
    const mtimeMs = Math.floor(st.mtimeMs || 0);
    if (mtimeMs > latestMs) latestMs = mtimeMs;
    if (st.size <= 0) return { state, latestMs, tokensUsed: 0, telemetry: null };

    const sig = `${mtimeMs}:${st.size}`;
    let tailInfo = this._fileCache.get(`act:${conversationId}`, sig);
    if (!tailInfo) {
      tailInfo = {
        lastType: "",
        hasToolCalls: false,
        waitingUser: false,
        tokensUsed: 0,
        telemetry: null,
      };
      const tail = readFileTailUtf8(tLog, 24 * 1024);
      if (tail) {
        let prevStepMs = 0;
        let model = "";
        let lastPromptTokens = 0;
        let lastCacheTokens = 0;
        let lastOutputTokens = 0;
        let lastTokPerSec = null;

        for (const line of tail.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith("{")) continue;
          try {
            const obj = JSON.parse(t);
            if (!obj.type) continue;
            const curStepMs = parseTimestampMs(obj.created_at);
            const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
            tailInfo.lastType = String(obj.type);
            tailInfo.hasToolCalls = tcs.length > 0;
            tailInfo.waitingUser = tcs.some(
              (c) =>
                c?.name === "ask_question" ||
                c?.args?.ArtifactMetadata?.RequestFeedback === true
            );

            if (obj.model) model = String(obj.model);
            const inp = Number(obj.input_tokens) || 0;
            const cached = Number(obj.cache_read_tokens) || 0;
            const out = Number(obj.output_tokens) || 0;
            if (inp > 0 || cached > 0) {
              lastPromptTokens = inp + cached;
              lastCacheTokens = cached;
              lastOutputTokens = out;
              const rate = computeStepTokensPerSec(out, prevStepMs, curStepMs);
              if (rate !== null) lastTokPerSec = rate;
            }
            if (curStepMs > 0) prevStepMs = curStepMs;
          } catch {}
        }

        if (lastPromptTokens > 0 || model) {
          tailInfo.tokensUsed = lastPromptTokens + lastOutputTokens;
          tailInfo.telemetry = {
            model: model || this.flagshipModel,
            cacheHitPct: lastPromptTokens > 0 ? (lastCacheTokens / lastPromptTokens) * 100 : null,
            contextUsedPct: lastPromptTokens > 0 ? (lastPromptTokens / 1000000) * 100 : null,
            tokensPerSec: lastTokPerSec,
          };
        }
      }
      this._fileCache.set(`act:${conversationId}`, sig, tailInfo);
    }

    const ageMs = Date.now() - mtimeMs;
    if (ageMs <= 5 * 60 * 1000) {
      if (tailInfo.lastType === "PLANNER_RESPONSE" && !tailInfo.hasToolCalls) {
        // Turn completed cleanly
      } else if (tailInfo.waitingUser) {
        state = "needs_you";
      } else if (tailInfo.lastType === "PLANNER_RESPONSE" && tailInfo.hasToolCalls && ageMs > 12000) {
        state = "needs_you";
      } else if (ageMs < 90 * 1000 && tailInfo.lastType) {
        state = "running";
      }
    }

    return {
      state,
      latestMs,
      tokensUsed: tailInfo.tokensUsed || 0,
      telemetry: tailInfo.telemetry || null,
    };
  }

  // 从 Antigravity 本地 SQLite 摘要库、项目配置与 brain 目录聚合读取项目及会话列表快照
  readStorage({ limit = 50 }) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const inferredHome = path.dirname(path.dirname(this._rootDir)) || HOME;
    const projectsMap = new Map();

    // 读取 Antigravity 注册的真实项目配置，跳过内部 sidecar 与 CLI 默认兜底桶（default-cli-project / outside-of-project）
    if (fs.existsSync(this._projectsDir)) {
      try {
        for (const ent of fs.readdirSync(this._projectsDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          const full = path.join(this._projectsDir, ent.name);
          try {
            const obj = JSON.parse(fs.readFileSync(full, "utf8"));
            if (!obj || typeof obj !== "object" || obj.sidecar || obj.isWorkspaceOnly === true) continue;
            const rawId = String(obj.id || path.basename(ent.name, ".json")).trim();
            if (!rawId || rawId === "default-cli-project" || rawId === "outside-of-project") continue;
            let folderPath = "";
            const resources = Array.isArray(obj.projectResources?.resources)
              ? obj.projectResources.resources
              : [];
            for (const r of resources) {
              if (r && typeof r.folderUri === "string" && r.folderUri.trim()) {
                folderPath = normalizePath(r.folderUri);
                break;
              }
            }
            if (folderPath && isStandaloneScratchDir(folderPath, inferredHome)) continue;
            const stat = fs.statSync(full);
            projectsMap.set(
              rawId,
              createProject({
                harness: this.id,
                rawId,
                name: String(obj.name || "").trim(),
                path: folderPath,
                updatedAt: Math.floor(stat.mtimeMs || 0),
              })
            );
          } catch {}
        }
      } catch {}
    }

    const rows = querySqliteRows(
      this._dbPath,
      `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, project_id, step_count, status, not_fully_idle
       FROM conversation_summaries
       WHERE nesting_depth = 0 AND killed = 0
       ORDER BY last_modified_time DESC
       LIMIT ${safeLimit}`
    );

    // 采集子代理 ID，防止尚未落入汇总表的新生子代理误当成主会话展示
    // Track child subagent IDs so live brain-dir discovery skips subagents cleanly
    const childSubagentIds = new Set(
      querySqliteRows(
        this._dbPath,
        "SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0 OR killed = 1"
      ).map((r) => String(r.conversation_id || "").trim())
    );
    const deletedTombstones = this._readDeletedTombstones();
    const seenIds = new Set();
    const sessions = [];
    for (const row of rows) {
      const id = String(row.conversation_id || "").trim();
      if (!id || deletedTombstones.has(id)) continue;
      seenIds.add(id);
      const ann = this._readAnnotation(id);
      if (ann.archived) continue;

      let folderPath = "";
      if (typeof row.workspace_uris === "string" && row.workspace_uris.trim()) {
        try {
          const parsed = JSON.parse(row.workspace_uris);
          if (Array.isArray(parsed) && parsed.length > 0) folderPath = normalizePath(parsed[0]);
        } catch {
          const m = row.workspace_uris.match(/file:\/\/[^"\]\s,]+/);
          if (m) folderPath = normalizePath(m[0]);
        }
      }

      const rawProjectId = String(row.project_id || "").trim();
      const updatedAt = parseTimestampMs(row.last_modified_time);
      const title = cleanTitle(ann.title || row.title || row.preview, `Antigravity (${id.slice(0, 8)})`);
      const isExplicitStandalone =
        rawProjectId === "outside-of-project" ||
        rawProjectId === "default-cli-project" ||
        (folderPath && isStandaloneScratchDir(folderPath, inferredHome));

      // 只有明确带有真实 `project_id` 的对话才归入对应 Project；
      // 普通对话（无 `project_id`、`outside-of-project`、`default-cli-project` 或独立对话中立目录）一律留在独立对话（CONVERSATIONS），
      // 绝不因为带有打开窗口路径 `workspace_uris` 就随意塞进既有项目或伪造 `ws:*` 套壳项目。
      let projKey = "";
      if (!isExplicitStandalone && rawProjectId) {
        if (projectsMap.has(rawProjectId)) {
          projKey = rawProjectId;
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
        projKey = "outside-of-project";
        if (!projectsMap.has(projKey)) {
          projectsMap.set(
            projKey,
            createProject({
              harness: this.id,
              rawId: projKey,
              name: "Global Sessions",
              isVirtual: true,
              updatedAt,
            })
          );
        }
      }

      const proj = projectsMap.get(projKey);
      const effectivePath = proj.path || folderPath;
      const rawStatus = String(row.status || "").toUpperCase();
      const { state: activityState, latestMs, tokensUsed, telemetry } = this._inspectLiveActivity(
        id,
        updatedAt,
        rawStatus,
        row.not_fully_idle
      );
      const finalUpdatedAt = Math.max(updatedAt, latestMs);

      const session = createSession({
        id,
        harness: this.id,
        title,
        project: proj,
        folderPath: effectivePath,
        updatedAt: finalUpdatedAt,
        meta: row.step_count ? `${row.step_count} steps` : "",
        tokensUsed,
        telemetry,
        activityState,
        pinned: Boolean(ann.pinned),
        starred: Boolean(ann.starred),
        canPin: true,
        canArchive: true,
        files: this._extractSessionFiles(id, effectivePath),
      });
      sessions.push(session);
      proj.sessions.push(session);
      if (finalUpdatedAt > proj.updatedAt) proj.updatedAt = finalUpdatedAt;
    }

    // 借鉴 Orca 多根实时探测：刚在 Side Chat 或 agy CLI 发起、但尚未写入 conversation_summaries.db 的新对话立即捕获上屏
    // Discover brand-new sessions directly from `brain/` & `antigravity-cli/brain/` before SQLite summary flush
    for (const brainRoot of [this._brainDir, this._cliBrainDir]) {
      if (!fs.existsSync(brainRoot)) continue;
      try {
        for (const ent of fs.readdirSync(brainRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const id = ent.name.trim();
          if (!id || seenIds.has(id) || childSubagentIds.has(id) || deletedTombstones.has(id)) continue;
          const tLog = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
          let st;
          try {
            st = fs.statSync(tLog);
          } catch {
            continue;
          }
          if (!st.isFile() || st.size <= 0 || Date.now() - st.mtimeMs > 15 * 60 * 1000) continue;
          const ann = this._readAnnotation(id);
          if (ann.archived) continue;

          const slices = readFileHeadTailUtf8(tLog, 16 * 1024, 0);
          let firstPrompt = "";
          if (slices?.head) {
            for (const line of slices.head.split(/\r?\n/)) {
              if (!line.startsWith("{")) continue;
              try {
                const obj = JSON.parse(line);
                if (obj.source === "USER" && typeof obj.content === "string") {
                  const m = obj.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
                  firstPrompt = (m ? m[1] : obj.content).replace(/\s+/g, " ").trim();
                  if (firstPrompt) break;
                }
              } catch {}
            }
          }
          seenIds.add(id);
          const projKey = "outside-of-project";
          if (!projectsMap.has(projKey)) {
            projectsMap.set(
              projKey,
              createProject({
                harness: this.id,
                rawId: projKey,
                name: "Global Sessions",
                isVirtual: true,
                updatedAt: Math.floor(st.mtimeMs),
              })
            );
          }
          const proj = projectsMap.get(projKey);
          const live = this._inspectLiveActivity(id, Math.floor(st.mtimeMs), "RUNNING", 1);
          const session = createSession({
            id,
            harness: this.id,
            title: cleanTitle(ann.title || firstPrompt, `Antigravity (${id.slice(0, 8)})`),
            project: proj,
            folderPath: "",
            updatedAt: Math.max(Math.floor(st.mtimeMs), live.latestMs),
            tokensUsed: live.tokensUsed,
            telemetry: live.telemetry,
            activityState: live.state || "running",
            pinned: Boolean(ann.pinned),
            starred: Boolean(ann.starred),
            canPin: true,
            canArchive: true,
            filePath: tLog,
            files: this._extractSessionFiles(id, ""),
          });
          sessions.push(session);
          proj.sessions.push(session);
        }
      } catch {}
    }

    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { projects: Array.from(projectsMap.values()), sessions: sessions.slice(0, safeLimit) };
  }

  // 查找本机可用的 `agy` 命令行可执行文件路径
  resolveCliBinary() {
    return findBinary("agy", [
      path.join(HOME, ".gemini", "bin", "agy"),
      path.join(HOME, ".gemini", "antigravity", "bin", "agy"),
    ]);
  }

  // 显式指定 --app_data_dir=antigravity，避免 agy CLI 默认写入隔离的 ~/.gemini/antigravity-cli 目录导致与桌面端脱节
  // Explicitly pass --app_data_dir=antigravity so CLI sessions share the exact same DB as Antigravity.app & VS Code
  buildTerminalCommand(cliBin, { sessionId, projectPath, prompt } = {}) {
    const parts = [shellQuote(cliBin), "--app_data_dir=antigravity"];
    if (sessionId) {
      parts.push("--resume", shellQuote(sessionId));
    } else if (projectPath) {
      parts.push("--add-dir", shellQuote(projectPath));
    }
    if (prompt) parts.push(shellQuote(prompt));
    return parts.join(" ");
  }

  // 在 VS Code 右侧边栏唤醒 Antigravity 面板，并按需打开指定历史会话或新建空白对话
  async launchInExtension(vscodeApi, { sessionId, isNew, projectPath } = {}) {
    if (!(await this._ensureExtensionActive(vscodeApi))) return false;
    // 封装针对当前 VS Code 实例的安全命令调用简写
    const exec = (cmd, ...args) => this._execCommand(vscodeApi, cmd, ...args);

    if (sessionId) {
      // 直接调用官方 `antigravity.openConversation`（内部一次性完成实例唤醒、面板聚焦与目标会话切换，避免先聚焦旧会话造成画面跳闪）
      let ok = await exec("antigravity.openConversation", sessionId, projectPath || undefined);
      if (!ok) {
        await exec("workbench.view.extension.antigravity-sidebar");
        await exec("antigravity.panel.focus");
        await this._sleep(220);
        ok = await exec("antigravity.openConversation", sessionId, projectPath || undefined);
      }
      return Boolean(ok);
    }

    // 非打开指定历史会话时，先唤醒并聚焦 VS Code 自带独立 Antigravity 侧栏
    await exec("workbench.view.extension.antigravity-sidebar");
    const focused = await exec("antigravity.panel.focus");
    if (isNew) {
      const targetFolder = projectPath || ensureStandaloneWorkspaceDir();
      if (targetFolder && vscodeApi?.Uri?.file) {
        const wsUri = vscodeApi.Uri.file(targetFolder).toString();
        if (!(await exec("antigravity.startNewConversation", wsUri))) {
          await exec("antigravity.startNewConversation");
        }
      } else {
        await exec("antigravity.startNewConversation");
      }
      return true;
    }
    return focused;
  }

  // 直接在右侧 Antigravity Side Chat 复用固定精读对话（首次不存在则创建并命名），再注入并发送精读指令
  // Reuse Antigravity's persistent deep-read conversation (or create & name it once), then inject & submit prompt
  async sendPromptInExtension(
    vscodeApi,
    { prompt, projectPath, sessionId = "", sessionTitle, deepReadTitle = "", onSessionCreated } = {}
  ) {
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    if (!prompt || !(await this._ensureExtensionActive(vscodeApi))) return false;
    // 封装针对当前 VS Code 实例的安全命令调用简写
    const exec = (cmd, ...args) => this._execCommand(vscodeApi, cmd, ...args);

    await exec("workbench.view.extension.antigravity-sidebar");
    await exec("antigravity.panel.focus");

    // 1. 已有存活的固定精读对话：直接切回该对话并继续发送，绝不调用 startNewConversation 另开新框
    // Reuse the existing active deep-read conversation directly without ever calling `startNewConversation`
    if (sessionId) {
      let opened = await exec("antigravity.openConversation", sessionId, projectPath || undefined);
      if (!opened) {
        await this._sleep(280);
        opened = await exec("antigravity.openConversation", sessionId);
      }
      if (opened) {
        await this._sleep(620);
        if (!(await exec("antigravity.addContext", prompt))) return false;
        await this._sleep(160);
        await exec("antigravity.triggerSend");
        if (targetTitle) {
          await this._enforcePersistentTitle(vscodeApi, sessionId, targetTitle);
        }
        if (typeof onSessionCreated === "function") {
          const t = setTimeout(() => {
            this._timers.delete(t);
            this.invalidateCache();
            onSessionCreated(sessionId);
          }, 1400);
          if (typeof t.unref === "function") t.unref();
          this._timers.add(t);
        }
        return { ok: true, sessionId, reused: true, via: "extension" };
      }
    }

    // 2. 首次创建：记录发送前的会话集合与 brain 目录快照，发送后轮询认领新会话并双写锁定标题「AI 情报精读」
    // First-time creation: snapshot existing IDs & brain dirs, send, adopt the new conversation ID, and lock its title
    this.invalidateCache();
    const beforeIds = new Set(this.readStorage({ limit: 200 }).sessions.map((s) => s.id));
    const beforeDirs = this._listBrainConversationDirs();

    const targetFolder = projectPath || ensureStandaloneWorkspaceDir();
    if (targetFolder) {
      const wsUri = vscodeApi.Uri.file(targetFolder).toString();
      if (!(await exec("antigravity.startNewConversation", wsUri))) {
        await exec("antigravity.startNewConversation");
      }
    } else {
      await exec("antigravity.startNewConversation");
    }
    await this._sleep(420);
    if (!(await exec("antigravity.addContext", prompt))) return false;
    await this._sleep(160);
    await exec("antigravity.triggerSend");

    let discoveredId = "";
    for (let attempt = 0; attempt < 24; attempt++) {
      await this._sleep(400);
      discoveredId = this._findNewlyCreatedConversationId(beforeIds, beforeDirs);
      if (discoveredId) break;
    }

    if (discoveredId) {
      if (targetTitle) {
        await this._enforcePersistentTitle(vscodeApi, discoveredId, targetTitle);
      }
      this.invalidateCache();
      if (typeof onSessionCreated === "function") {
        try {
          onSessionCreated(discoveredId);
        } catch {}
      }
    } else {
      this._scheduleAdoptCreatedSession(vscodeApi, beforeIds, beforeDirs, targetTitle, onSessionCreated);
    }
    return { ok: true, sessionId: discoveredId, reused: false, via: "extension" };
  }

  // 通过 Google.google-antigravity 扩展导出的本地服务地址调用官方 ConversationService
  // Call official ConversationService via the port/token exported by Google.google-antigravity
  async _resolveServiceEndpoint(vscodeApi) {
    const ext = await this._ensureExtensionActive(vscodeApi);
    if (ext?.exports?.port && ext?.exports?.csrfToken) {
      return {
        host: "127.0.0.1",
        port: Number(ext.exports.port),
        csrfToken: String(ext.exports.csrfToken),
      };
    }
    if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      const [host, portStr] = process.env.ANTIGRAVITY_LS_ADDRESS.split(":");
      if (host && Number(portStr)) {
        return { host, port: Number(portStr), csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN };
      }
    }
    return null;
  }

  // 向 Antigravity 本地语言服务的 `ConversationService` 发起带 CSRF 校验的 HTTP RPC 请求
  async _callConversationService(vscodeApi, method, payload, timeoutMs = 6000) {
    const ep = await this._resolveServiceEndpoint(vscodeApi);
    if (!ep) {
      return {
        ok: false,
        error: "Antigravity service not connected yet; open the Antigravity sidebar once and retry.",
      };
    }

    const body = JSON.stringify(payload || {});
    return new Promise((resolve) => {
      const req = http.request(
        {
          hostname: ep.host,
          port: ep.port,
          path: `/product.v1.ConversationService/${method}`,
          method: "POST",
          timeout: timeoutMs,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": ep.csrfToken,
            "x-codeium-csrf-token": ep.csrfToken,
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed = {};
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {}
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve({ ok: true, data: parsed });
            } else {
              resolve({
                ok: false,
                error: String(parsed?.message || parsed?.error || `HTTP ${res.statusCode}`),
              });
            }
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error("Antigravity service request timed out")));
      req.on("error", (err) => resolve({ ok: false, error: err?.message || String(err) }));
      req.write(body);
      req.end();
    });
  }

  // 当 Antigravity 桌面端关闭时，直接无损更新 ~/.gemini/antigravity/annotations/<id>.pbtxt，供 VS Code 独立 agy --hub 实时同步读取
  // Lossless local pbtxt updater so rename/pin/archive keep working inside VS Code when Antigravity.app is closed
  _updateAnnotationPbtxt(conversationId, patch = {}) {
    try {
      fs.mkdirSync(this._annotationsDir, { recursive: true });
      const fp = path.join(this._annotationsDir, `${conversationId}.pbtxt`);
      let raw = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8").trim() : "";

      if (patch.title !== undefined) {
        const escaped = String(patch.title).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const field = `title:"${escaped}"`;
        if (/\btitle\s*:\s*"(?:\\.|[^"\\])*"/.test(raw)) {
          raw = raw.replace(/\btitle\s*:\s*"(?:\\.|[^"\\])*"/, field);
        } else {
          raw = raw ? `${field}  ${raw}` : field;
        }
      }
      if (patch.pinned !== undefined) {
        raw = raw.replace(/\s*\bpinned\s*:\s*(?:true|false)\b/g, "").trim();
        if (patch.pinned) raw = raw ? `${raw}  pinned:true` : "pinned:true";
      }
      if (patch.archived !== undefined) {
        raw = raw.replace(/\s*\barchived\s*:\s*(?:true|false)\b/g, "").trim();
        if (patch.archived) {
          const sec = Math.floor(Date.now() / 1000);
          raw = raw
            ? `${raw}  archived:true  archival_status_timestamp:{seconds:${sec}  nanos:0}`
            : `archived:true  archival_status_timestamp:{seconds:${sec}  nanos:0}`;
        }
      }

      fs.writeFileSync(fp, raw + "\n", "utf8");
      this.invalidateCache();
      return { ok: true, via: "pbtxt" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 优先走本地 ConversationService，成功后同步写回 pbtxt 注释镜像；若桌面端关闭或服务未就绪则直接写 pbtxt
  // Update via ConversationService first and mirror `.pbtxt` on disk so live service and local storage never drift
  async _updateSessionAnnotation(vscodeApi, sessionId, patch) {
    const res = await this._callConversationService(vscodeApi, "UpdateConversation", {
      conversationId: sessionId,
      annotations: patch,
    });
    if (res.ok) {
      this._updateAnnotationPbtxt(sessionId, patch);
      this.invalidateCache();
      return res;
    }
    return this._updateAnnotationPbtxt(sessionId, patch);
  }

  // 重命名 Antigravity 会话标题并同步落盘到 `.pbtxt`
  async renameSession(vscodeApi, { sessionId, newTitle }) {
    return this._updateSessionAnnotation(vscodeApi, sessionId, { title: newTitle });
  }

  // 切换 Antigravity 会话的置顶状态并同步落盘
  async togglePinSession(vscodeApi, { sessionId, pinned }) {
    return this._updateSessionAnnotation(vscodeApi, sessionId, { pinned: Boolean(pinned) });
  }

  // 将 Antigravity 会话标记为已归档隐藏
  async archiveSession(vscodeApi, { sessionId }) {
    return this._updateSessionAnnotation(vscodeApi, sessionId, { archived: true });
  }

  // 跨所有 Antigravity 数据根目录（`antigravity`、`antigravity-cli` 等）执行 WAL 事务清理摘要库、移除会话 `.db`/`.pb`/`presence.lock` 并写入墓碑
  // Multi-root WAL-safe SQLite + Trash cleanup across all `app_data_dir` roots (`antigravity`, `antigravity-cli`, etc.) + tombstone
  async _deleteSessionLocally(vscodeApi, sessionId, { extraRoots = [], forceTombstone = false } = {}) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return { ok: false, error: "Invalid Antigravity session ID" };

    const roots = new Set(this._collectAppDataRoots(cleanId));
    for (const r of extraRoots || []) {
      if (r) roots.add(r);
    }

    const dbFiles = new Set([this._dbPath]);
    for (const root of roots) {
      dbFiles.add(path.join(root, "conversation_summaries.db"));
    }

    const ids = new Set([cleanId]);
    for (const dbFile of dbFiles) {
      if (!dbFile || !fs.existsSync(dbFile)) continue;
      const childRows = querySqliteRows(
        dbFile,
        `SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = '${cleanId}'`
      );
      for (const r of childRows) {
        const cid = String(r?.conversation_id || "").trim();
        if (isSafeSessionId(cid)) ids.add(cid);
      }
      const pRows = querySqliteRows(
        dbFile,
        `SELECT conversation_id FROM conversation_parents WHERE parent_id = '${cleanId}'`
      );
      for (const r of pRows) {
        const cid = String(r?.conversation_id || "").trim();
        if (isSafeSessionId(cid)) ids.add(cid);
      }
    }

    let removedAny = false;
    for (const dbFile of dbFiles) {
      if (!dbFile || !fs.existsSync(dbFile)) continue;
      const hitRows = querySqliteRows(
        dbFile,
        `SELECT conversation_id FROM conversation_summaries WHERE conversation_id = '${cleanId}' LIMIT 1`
      );
      if (hitRows.length > 0) removedAny = true;
      mutateSqlite(dbFile, (db) => {
        const delFts = db.prepare("DELETE FROM conversations_fts WHERE conversation_id = ?");
        const delParents = db.prepare(
          "DELETE FROM conversation_parents WHERE conversation_id = ? OR parent_id = ?"
        );
        const delSum = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?");
        for (const id of ids) {
          try { delFts.run(id); } catch {}
          try { delParents.run(id, id); } catch {}
          try { delSum.run(id); } catch {}
        }
      });
    }

    // 仅在目标路径严格位于预期的父存储目录内部时才允许放入待删集合，彻底杜绝目录自身被误删
    const addBoundedTarget = (set, baseDir, targetPath) => {
      if (baseDir && targetPath && isStrictSubpath(baseDir, targetPath)) {
        set.add(targetPath);
      }
    };

    for (const id of ids) {
      if (!isSafeSessionId(id)) continue;
      const trashPaths = new Set();
      const sidecarFiles = new Set();
      addBoundedTarget(trashPaths, this._brainDir, path.join(this._brainDir, id));
      addBoundedTarget(trashPaths, this._cliBrainDir, path.join(this._cliBrainDir, id));
      addBoundedTarget(trashPaths, this._annotationsDir, path.join(this._annotationsDir, `${id}.pbtxt`));
      if (this._conversationsDir) {
        for (const ext of ["", ".pb", ".db", ".json"]) {
          addBoundedTarget(trashPaths, this._conversationsDir, path.join(this._conversationsDir, `${id}${ext}`));
        }
        addBoundedTarget(sidecarFiles, this._conversationsDir, path.join(this._conversationsDir, `${id}.db-wal`));
        addBoundedTarget(sidecarFiles, this._conversationsDir, path.join(this._conversationsDir, `${id}.db-shm`));
      }
      for (const root of roots) {
        addBoundedTarget(trashPaths, path.join(root, "brain"), path.join(root, "brain", id));
        addBoundedTarget(trashPaths, path.join(root, "annotations"), path.join(root, "annotations", `${id}.pbtxt`));
        const convDir = path.join(root, "conversations");
        for (const ext of ["", ".pb", ".db", ".json"]) {
          addBoundedTarget(trashPaths, convDir, path.join(convDir, `${id}${ext}`));
        }
        addBoundedTarget(sidecarFiles, convDir, path.join(convDir, `${id}.db-wal`));
        addBoundedTarget(sidecarFiles, convDir, path.join(convDir, `${id}.db-shm`));
        addBoundedTarget(sidecarFiles, path.join(root, "presence"), path.join(root, "presence", `${id}.lock`));
      }
      for (const p of trashPaths) {
        if (fs.existsSync(p)) {
          removedAny = true;
          await removePathWithTrash(vscodeApi, p);
        }
      }
      for (const sf of sidecarFiles) {
        if (fs.existsSync(sf)) {
          removedAny = true;
          try {
            fs.rmSync(sf, { force: true });
          } catch {}
        }
      }
    }

    if (removedAny || forceTombstone) {
      this._recordDeletedTombstones(ids);
    }
    this.invalidateCache();
    return removedAny || forceTombstone
      ? { ok: true, via: "local-trash" }
      : { ok: false, error: "Antigravity conversation not found on disk" };
  }

  // 永久删除 Antigravity 会话：先采集所有关联 `app_data_dir`（如 `antigravity-cli`），同步调用官方服务、CLI 与多根目录本地清理，并落盘防复活墓碑
  async deleteSession(vscodeApi, { sessionId }) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return { ok: false, error: "Invalid Antigravity session ID" };

    // 在调用官方 RPC 删除主摘要表记录前，先拍下会话关联的所有 `app_data_dir` 根目录（例如 `antigravity-cli`）
    const preRoots = this._collectAppDataRoots(cleanId);
    const existedBefore = this.hasSessionOnDisk(cleanId);

    const res = await this._callConversationService(vscodeApi, "DeleteConversation", {
      conversationId: cleanId,
    });

    let cliCleaned = false;
    const cli = this.resolveCliBinary();
    if (cli) {
      const appDirNames = new Set();
      if (!res.ok) appDirNames.add("antigravity");
      for (const root of preRoots) {
        const base = path.basename(root);
        if (base && base !== "antigravity" && /^[A-Za-z0-9._-]+$/.test(base)) {
          if (
            fs.existsSync(path.join(root, "conversations", `${cleanId}.db`)) ||
            fs.existsSync(path.join(root, "conversations", `${cleanId}.pb`)) ||
            fs.existsSync(path.join(root, "conversation_summaries.db"))
          ) {
            appDirNames.add(base);
          }
        }
      }
      for (const dirName of appDirNames) {
        const cliRes = await execFileAsync(
          cli,
          [`--app_data_dir=${dirName}`, "conversations", "clean", "--yes", cleanId],
          10000
        );
        if (cliRes.ok) cliCleaned = true;
      }
    }

    // 无论 RPC 是否返回成功，都对所有关联 `app_data_dir` 执行一次全量兜底清理 + 墓碑登记，彻底杜绝 `antigravity-cli/*.db` 被重索引复活
    const localRes = await this._deleteSessionLocally(vscodeApi, cleanId, {
      extraRoots: preRoots,
      forceTombstone: Boolean(res.ok || cliCleaned || existedBefore),
    });

    if (res.ok) return res;
    if (cliCleaned && !this.hasSessionOnDisk(cleanId)) return { ok: true, via: "agy-cli" };
    return localRes.ok ? localRes : res;
  }

  // 根据项目 ID 或物理文件夹路径查找 `~/.gemini/config/projects/` 下对应的项目配置文件
  _findProjectConfigFiles(rawId, projectPath = "") {
    const candidates = [];
    if (rawId && !String(rawId).startsWith("ws:")) {
      const direct = path.join(this._projectsDir, `${rawId}.json`);
      if (fs.existsSync(direct)) candidates.push(direct);
    }
    const normTarget = normalizePath(projectPath);
    if (normTarget && fs.existsSync(this._projectsDir)) {
      try {
        for (const ent of fs.readdirSync(this._projectsDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          const full = path.join(this._projectsDir, ent.name);
          if (candidates.includes(full)) continue;
          try {
            const obj = JSON.parse(fs.readFileSync(full, "utf8"));
            if (!obj || typeof obj !== "object" || obj.sidecar) continue;
            const resources = Array.isArray(obj.projectResources?.resources)
              ? obj.projectResources.resources
              : [];
            if (resources.some((r) => r?.folderUri && normalizePath(r.folderUri) === normTarget)) {
              candidates.push(full);
            }
          } catch {}
        }
      } catch {}
    }
    return candidates;
  }

  // 修改 Antigravity 原生项目配置文件中的项目显示名称
  async renameProject(_vscodeApi, { rawId, projectPath = "", newName }) {
    const candidates = this._findProjectConfigFiles(rawId, projectPath);
    if (candidates.length === 0) {
      return { ok: false, error: "Project configuration file not found" };
    }
    let updated = 0;
    let lastErr = "";
    for (const projFile of candidates) {
      try {
        const obj = JSON.parse(fs.readFileSync(projFile, "utf8"));
        obj.name = newName;
        fs.writeFileSync(projFile, JSON.stringify(obj, null, 2) + "\n", "utf8");
        updated++;
      } catch (err) {
        lastErr = err?.message || String(err);
      }
    }
    if (updated > 0) {
      this.invalidateCache();
      return { ok: true };
    }
    return { ok: false, error: lastErr || "Failed to update Antigravity project config" };
  }

  // 将 Antigravity 原生项目配置文件移入废纸篓（绝不触碰用户源码目录）
  async deleteProject(vscodeApi, { rawId, projectPath = "" }) {
    const candidates = this._findProjectConfigFiles(rawId, projectPath);
    if (candidates.length === 0) {
      return { ok: false, error: "Project configuration file not found" };
    }
    for (const projFile of candidates) {
      await removePathWithTrash(vscodeApi, projFile);
    }
    this.invalidateCache();
    return { ok: true };
  }

  // 确保指定物理目录在 Antigravity 原生 `~/.gemini/config/projects/` 中拥有独立项目配置，
  // 若传入 sessionId 则同步更新 `conversation_summaries.db` 的 `workspace_uris` 与 `project_id`，实现彻底独立成项
  // Ensure an independent Antigravity project config exists for `projectPath` and optionally bind `sessionId` in SQLite
  async ensureProjectRegistered({ projectPath, name = "", sessionId = "" } = {}) {
    const norm = normalizePath(projectPath);
    if (!norm) return { ok: false, error: "Empty projectPath" };
    const cleanName = String(name || "").trim() || path.basename(norm) || "Project";
    const folderUri = pathToFileURL(norm).toString();

    fs.mkdirSync(this._projectsDir, { recursive: true });
    const existingFiles = this._findProjectConfigFiles("", norm);
    let projectId = "";

    if (existingFiles.length > 0) {
      try {
        const doc = JSON.parse(fs.readFileSync(existingFiles[0], "utf8"));
        projectId = String(doc.id || path.basename(existingFiles[0], ".json")).trim();
        if (name && doc.name !== cleanName) {
          doc.name = cleanName;
          fs.writeFileSync(existingFiles[0], JSON.stringify(doc, null, 2) + "\n", "utf8");
        }
      } catch {}
    }

    if (!projectId) {
      projectId = crypto.randomUUID();
      const projDoc = {
        id: projectId,
        name: cleanName,
        projectResources: {
          resources: [{ folderUri }],
        },
        permissionGrants: { v2Migrated: true },
        settings: {},
        isWorkspaceOnly: false,
      };
      fs.writeFileSync(
        path.join(this._projectsDir, `${projectId}.json`),
        JSON.stringify(projDoc, null, 2) + "\n",
        "utf8"
      );
    }

    if (sessionId && fs.existsSync(this._dbPath)) {
      mutateSqlite(this._dbPath, (db) => {
        db.prepare(
          "UPDATE conversation_summaries SET workspace_uris = ?, project_id = ? WHERE conversation_id = ?"
        ).run(JSON.stringify([folderUri]), projectId, sessionId);
      });
    }

    this.invalidateCache();
    return { ok: true, projectId, folderUri };
  }

  // 识别右侧 Antigravity Side Chat 当前正在打开的会话：
  // 优先读取当前窗口 `workspaceStorage/state.vscdb` 的 `lastConversationId`（进入 `/c/<id>` 时写入，退回 `/` 开始页或新建空白对话时清空为 `undefined`），
  // 确保开始页绝不残留旧会话轮次点；无窗口数据库时再回退 `annotations/<id>.pbtxt` 的 `last_user_view_time`。
  detectFocusedSession({ storageDbPath = "", globalStorageDbPath = "", validSessionIds = null } = {}) {
    const allowSet = toIdAllowSet(validSessionIds);
    if (!this._lastVscdbConvByDb) this._lastVscdbConvByDb = new Map();

    // 从 Antigravity 工作区状态 JSON 中提取当前在右侧栏打开的会话 ID
    const extractStoredConversationId = (parsed) => {
      if (!parsed || typeof parsed !== "object") return "";
      let lastId = String(parsed.lastConversationId || "").trim();
      if (!lastId) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k.startsWith("lastConversationId:") && typeof v === "string" && v.trim()) {
            lastId = v.trim();
            break;
          }
        }
      }
      if (!lastId && parsed?.["antigravity-storage"]?.["aux-pane-v2-session"]) {
        try {
          const aux = JSON.parse(parsed["antigravity-storage"]["aux-pane-v2-session"]);
          const panes = aux?.conversationPanes;
          if (panes && typeof panes === "object") {
            for (const paneVal of Object.values(panes)) {
              const cand = String(paneVal?.conversationId || paneVal?.activeConversationId || "").trim();
              if (cand) {
                lastId = cand;
                break;
              }
            }
          }
        } catch {}
      }
      return lastId;
    };

    if (storageDbPath && fs.existsSync(storageDbPath)) {
      try {
        const rows = querySqliteRows(
          storageDbPath,
          "SELECT value FROM ItemTable WHERE key = 'google.google-antigravity' LIMIT 1"
        );
        if (rows[0]?.value) {
          const parsed = JSON.parse(rows[0].value);
          const lastId = extractStoredConversationId(parsed);
          let dbMtime = fs.statSync(storageDbPath).mtimeMs || 0;
          const wal = `${storageDbPath}-wal`;
          if (fs.existsSync(wal)) {
            dbMtime = Math.max(dbMtime, fs.statSync(wal).mtimeMs || 0);
          }
          const cleanMtime = Math.floor(dbMtime);
          const annViewMs = Number(this._readAnnotation(lastId)?.lastUserViewMs || 0);
          let prev = this._lastVscdbConvByDb.get(storageDbPath);
          if (!prev) {
            prev = { id: lastId, changedAt: annViewMs || cleanMtime };
            this._lastVscdbConvByDb.set(storageDbPath, prev);
          } else if (prev.id !== lastId) {
            prev = { id: lastId, changedAt: Math.max(Date.now(), annViewMs, cleanMtime) };
            this._lastVscdbConvByDb.set(storageDbPath, prev);
          }

          if (!lastId || (allowSet && !allowSet.has(lastId) && !this.hasSessionOnDisk(lastId))) {
            return {
              sessionId: "",
              focusedAt: prev.changedAt || cleanMtime,
              isHomeScreen: true,
            };
          }
          // 仅以 `lastConversationId` 实际变化时刻与会话真实查看时间作为焦点时间戳，防止其他视图写入 `state.vscdb-wal` 时把旧会话伪造为最新聚焦导致左栏跳闪
          return {
            sessionId: lastId,
            focusedAt: Math.max(prev.changedAt || 0, annViewMs),
            isHomeScreen: false,
          };
        }
      } catch {}
    }

    let bestId = "";
    let bestAt = 0;
    let fallbackId = "";
    let fallbackAt = 0;

    if (fs.existsSync(this._annotationsDir)) {
      try {
        for (const name of fs.readdirSync(this._annotationsDir)) {
          if (!name.endsWith(".pbtxt")) continue;
          const id = name.slice(0, -6).trim();
          if (!id || (allowSet && !allowSet.has(id))) continue;
          const ann = this._readAnnotation(id);
          if (ann?.archived) continue;
          const viewTs = Number(ann?.lastUserViewMs || 0);
          if (viewTs > 0) {
            if (viewTs > bestAt) {
              bestAt = viewTs;
              bestId = id;
            }
          } else {
            try {
              const mt = Math.floor(
                fs.statSync(path.join(this._annotationsDir, name)).mtimeMs || 0
              );
              if (mt > fallbackAt) {
                fallbackAt = mt;
                fallbackId = id;
              }
            } catch {}
          }
        }
      } catch {}
    }

    if (!bestId && fallbackId) {
      bestId = fallbackId;
      bestAt = fallbackAt;
    }

    if (globalStorageDbPath && fs.existsSync(globalStorageDbPath)) {
      try {
        const rows = querySqliteRows(
          globalStorageDbPath,
          "SELECT value FROM ItemTable WHERE key = 'google.google-antigravity' LIMIT 1"
        );
        if (rows[0]?.value) {
          const parsed = JSON.parse(rows[0].value);
          const lastId = extractStoredConversationId(parsed);
          if (lastId) {
            let dbMtime = fs.statSync(globalStorageDbPath).mtimeMs || 0;
            const wal = `${globalStorageDbPath}-wal`;
            if (fs.existsSync(wal)) {
              dbMtime = Math.max(dbMtime, fs.statSync(wal).mtimeMs || 0);
            }
            let prev = this._lastVscdbConvByDb.get(globalStorageDbPath);
            if (!prev) {
              this._lastVscdbConvByDb.set(globalStorageDbPath, { id: lastId, changedAt: 0 });
              if ((!allowSet || allowSet.has(lastId)) && (!bestId || dbMtime > bestAt + 1500)) {
                bestId = lastId;
                bestAt = Math.floor(dbMtime);
              }
            } else {
              if (prev.id !== lastId) {
                prev = { id: lastId, changedAt: Math.max(Date.now(), Math.floor(dbMtime)) };
                this._lastVscdbConvByDb.set(globalStorageDbPath, prev);
              }
              if (prev.changedAt > 0 && (!allowSet || allowSet.has(lastId)) && prev.changedAt >= bestAt) {
                bestId = lastId;
                bestAt = prev.changedAt;
              }
            }
          }
        }
      } catch {}
    }

    return { sessionId: bestId, focusedAt: bestAt };
  }
}

module.exports = {
  AntigravityProvider,
  unescapePbtxtString,
};
