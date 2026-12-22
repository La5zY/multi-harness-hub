/**
 * Google Antigravity 适配器
 * Google Antigravity harness adapter (SQLite summaries + pbtxt annotations + ConversationService + agy CLI).
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { trashSessionFiles, hasPendingSessionDeletion } = require("../core/sessionTrash");
const { resolvePublicHistoryPath, isPublicHistoryPart, belongsToHistory } = require("../core/nativePublicHistory");
const { BaseProvider } = require("./baseProvider");
const {
  HOME,
  normalizePath,
  unwrapQuotedPath,
  isExistingFile,
  isStandaloneScratchDir,
  ensureStandaloneWorkspaceDir,
  removePathWithTrash,
  isSafeSessionId,
  isStrictSubpath,
} = require("../core/workspacePaths");
const {
  parseTimestampMs,
  parseContextEnvelopeMeta,
  cleanTitle,
  createProject,
  createSession,
  toIdAllowSet,
} = require("../core/sessionRecords");
const { computeStepTokensPerSec } = require("../core/tokenTelemetry");
const rustBridge = require("../core/rustBridge");
const { isNoiseFilePath } = require("../core/sessionFiles");
const { readProjectTopology } = require("../core/projectFolderStore");
const { withFileLockSync, atomicWriteTextSync } = require("../core/fileStore");
const {
  statToken,
  statDirFilesToken,
  readFileTailUtf8,
  readFileHeadTailUtf8,
} = require("../core/fileChangeCache");
const { querySqliteRows, mutateSqlite } = require("../core/sqlite");
const { sameHandoffProject } = require("../core/handoffRouting");
const { findBinary, execFileAsync } = require("../core/cliProcesses");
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

// 旧版导出可能省略状态，新版只接受明确完成的步骤。
function isCompletedStep(step) {
  return isPublicHistoryPart(step) && !step.isMeta && !step.error && !step.is_error && !step.cancelled && step.success !== false &&
    (!step.status || /^(done|completed|success|succeeded)$/i.test(step.status));
}

class AntigravityProvider extends BaseProvider {
  // 初始化 Antigravity 提供器，绑定本地摘要库、对话 brain 目录、注释文件目录与项目配置目录
  constructor({ baseHome = HOME } = {}) {
    super({
      baseHome,
      id: "antigravity",
      name: "Antigravity",
      shortName: "AGY",
      extensionId: "Google.google-antigravity",
      flagshipModel: "Gemini 4 Neon",
      models: [{ id: "ag-neon", label: "Gemini 4 Neon" }],
      desktopAppPaths: ["/Applications/Antigravity.app"],
    });
    this._rootDir = path.join(baseHome, ".gemini", "antigravity");
    this._dbPath = path.join(this._rootDir, "conversation_summaries.db");
    this._annotationsDir = path.join(this._rootDir, "annotations");
    this._brainDir = path.join(this._rootDir, "brain");
    this._conversationsDir = path.join(this._rootDir, "conversations");
    this._cliBrainDir = path.join(baseHome, ".gemini", "antigravity-cli", "brain");
    this._projectsDir = path.join(baseHome, ".gemini", "config", "projects");
    this._vscodeWorkspaceStateDbPath = "";
    this._vscodeGlobalStateDbPath = "";
    this._timers = new Set();
    this._uiComposerQueue = Promise.resolve();
  }

  // 注入当前窗口的 VS Code `state.vscdb` 路径，供 Side Chat 发送前核对实时激活会话
  setVscodeStoragePaths({ storageDbPath = "", globalStorageDbPath = "" } = {}) {
    if (storageDbPath) this._vscodeWorkspaceStateDbPath = storageDbPath;
    if (globalStorageDbPath) this._vscodeGlobalStateDbPath = globalStorageDbPath;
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
      atomicWriteTextSync(fp, JSON.stringify({ updatedAt: Date.now(), ids: trimmed }, null, 2) + "\n");
      this._fileCache.set("deletedTombstones", statToken(fp), new Set(trimmed));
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
          if (dirName !== "." && dirName !== ".." && /^[A-Za-z0-9._-]+$/.test(dirName)) {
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

  // 采集当前账号所有已存在的主/子会话 ID（无条数上限读取 SQLite 全表 + 已加载快照 + brain 目录），杜绝超过 200 条历史时旧会话漏网
  _snapshotAllKnownConversationIds(beforeDirs = new Set()) {
    const ids = new Set();
    for (const dirId of beforeDirs) {
      if (dirId) ids.add(String(dirId).trim());
    }
    try {
      for (const s of this.readStorage({ limit: 200 }).sessions || []) {
        if (s?.id) ids.add(String(s.id).trim());
      }
    } catch {}
    try {
      const rows = querySqliteRows(this._dbPath, "SELECT conversation_id FROM conversation_summaries");
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        for (const [k, v] of Object.entries(row)) {
          if (k.toLowerCase() === "conversation_id" && typeof v === "string" && v.trim()) {
            ids.add(v.trim());
          }
        }
      }
    } catch {}
    return ids;
  }

  // 检查给定会话 ID 是否已被记录归属到其他项目目录（提交前拦截跨项目误投）
  _isForeignProjectConversation(convId, projectPath) {
    if (!convId || convId === "new" || !projectPath) return false;
    try {
      const hit = (this.readStorage({ limit: 200 }).sessions || []).find((s) => s?.id === convId);
      const hitPath = hit?.projectPath || hit?.folderPath || "";
      if (hitPath) return !sameHandoffProject(hitPath, projectPath);
    } catch {}
    try {
      const safeId = String(convId).replace(/'/g, "''");
      const rows = querySqliteRows(
        this._dbPath,
        `SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = '${safeId}' LIMIT 1`
      );
      const rawUris = rows[0]?.workspace_uris;
      if (typeof rawUris === "string" && rawUris.trim()) {
        const parsed = JSON.parse(rawUris);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const paths = parsed.map((u) => normalizePath(String(u || ""))).filter(Boolean);
          if (paths.length > 0 && !paths.some((p) => sameHandoffProject(p, projectPath))) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  }

  // 对比发送前后的会话快照与 brain 子目录列表，识别出刚创建的新主对话 UUID（严格核对项目归属，绝不误认领其他项目的会话）
  _findNewlyCreatedConversationId(beforeIds, beforeDirs, { projectPath = "", strictProject = false } = {}) {
    this.invalidateCache();
    const rawFresh = this.readStorage({ limit: 40 }).sessions.filter(
      (s) => s?.id && !beforeIds.has(s.id)
    );
    const freshList = projectPath
      ? rawFresh.filter((s) => {
          const sp = s.projectPath || s.folderPath || "";
          return sp && sameHandoffProject(sp, projectPath);
        })
      : rawFresh;
    if (freshList.length === 1) return freshList[0].id;
    if (freshList.length > 1) return "";
    // 任务投递模式下若已指定项目路径且无法证明新建会话归属当前工作区，绝不退回全局目录盲猜
    if (strictProject && projectPath) return "";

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

  // 从主会话 transcript.jsonl 或 Antigravity 2.0 `conversations/<uuid>.db` 增量提取：(1) 跨会话续接真实指令标题；(2) 该主会话派生的结构化子代理树（`invoke_subagent`）
  _inspectTranscriptEnvelopeAndSubagents(conversationId, childSubagentMetaById = new Map()) {
    const extractUserEnvelope = (rawContent) => {
      const reqM = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      let body = (reqM ? reqM[1] : rawContent).trim();
      if (!reqM && /^<USER_REQUEST>/i.test(body)) {
        body = body.replace(/^<USER_REQUEST>\s*/i, "").replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, "").trim();
      }
      return parseContextEnvelopeMeta(body);
    };
    const candidates = [this._brainDir, this._cliBrainDir]
      .filter(Boolean)
      .map((root) => path.join(root, conversationId, ".system_generated", "logs", "transcript.jsonl"));
    const tLog = candidates.find((p) => fs.existsSync(p)) || "";
    if (!tLog) {
      const dbDir = this._dbPath ? path.join(path.dirname(this._dbPath), "conversations") : "";
      const convDb = dbDir ? path.join(dbDir, `${conversationId}.db`) : "";
      if (convDb && fs.existsSync(convDb)) {
        const dbSig = statToken(convDb);
        const cachedDb = this._fileCache.get(`envdb:${conversationId}`, dbSig);
        if (cachedDb) return cachedDb;
        const firstUserRaw = rustBridge.inspectAgyDbFirstUserTurn(convDb);
        let recoveredPrompt = "";
        let continuedFrom = "";
        if (firstUserRaw) {
          const envMeta = extractUserEnvelope(firstUserRaw);
          recoveredPrompt = envMeta.prompt || "";
          continuedFrom = envMeta.continuedFrom || "";
        }
        const out = { recoveredPrompt, continuedFrom, subagents: [] };
        this._fileCache.set(`envdb:${conversationId}`, dbSig, out);
        return out;
      }
      return { recoveredPrompt: "", continuedFrom: "", subagents: [] };
    }
    const sig = statToken(tLog);
    if (sig === "0") return { recoveredPrompt: "", continuedFrom: "", subagents: [] };
    const cachedCore = this._fileCache.get(`envsub:${conversationId}`, sig);
    let parsed = cachedCore;
    if (!parsed) {
      let recoveredPrompt = "";
      let continuedFrom = "";
      const subMap = new Map();
      try {
        const slices = readFileHeadTailUtf8(tLog, 48 * 1024, 96 * 1024);
        const headLines = (slices?.head || "").split(/\r?\n/);
        for (const line of headLines) {
          if (!line.startsWith("{")) continue;
          try {
            const obj = JSON.parse(line);
            const isUserStep =
              String(obj.source || "").toUpperCase().startsWith("USER") || obj.type === "USER_INPUT";
            if (isUserStep && typeof obj.content === "string") {
              let envMeta = extractUserEnvelope(obj.content);
              const contentTruncated =
                Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes("content");
              if (
                contentTruncated &&
                (envMeta.isContextEnvelope || /^<USER_REQUEST>\s*#\s*(?:Conversation Context|Parallel Demand Context|\[4D)/i.test(obj.content))
              ) {
                const fullLog = path.join(path.dirname(tLog), "transcript_full.jsonl");
                if (fs.existsSync(fullLog)) {
                  const fullSlices = readFileHeadTailUtf8(fullLog, 128 * 1024, 0);
                  const firstFullLine = (fullSlices?.head || "").split(/\r?\n/).find((l) => l.startsWith("{"));
                  if (firstFullLine) {
                    try {
                      const fullObj = JSON.parse(firstFullLine);
                      if (typeof fullObj.content === "string") {
                        const fullMeta = extractUserEnvelope(fullObj.content);
                        if (fullMeta.isContextEnvelope) envMeta = fullMeta;
                      }
                    } catch {}
                  }
                }
              }
              if (envMeta.isContextEnvelope) {
                recoveredPrompt = envMeta.prompt || "";
                continuedFrom = envMeta.continuedFrom || "";
              }
              break;
            }
          } catch {}
        }
        const scanText = `${slices?.head || ""}\n${slices?.tail || ""}`;
        if (scanText.includes("invoke_subagent") || scanText.includes("conversationId")) {
          const pendingCallsById = new Map();
          for (const line of scanText.split(/\r?\n/)) {
            if (!line.startsWith("{")) continue;
            if (!line.includes("invoke_subagent") && !line.includes("conversationId")) continue;
            try {
              const obj = JSON.parse(line);
              const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
              const results = Array.isArray(obj.tool_results) ? obj.tool_results : [];
              for (let i = 0; i < calls.length; i += 1) {
                const c = calls[i];
                if (!c || !String(c.name || "").includes("invoke_subagent")) continue;
                const args = typeof c.args === "object" && c.args ? c.args : {};
                const role = String(args.Role || args.role || args.TypeName || "Subagent").trim();
                const typeName = String(args.TypeName || args.typeName || "research").trim();
                let subId = "";
                const r = results[i] || results.find((x) => x && x.call_id && x.call_id === c.id);
                if (r) {
                  const outStr = typeof r.output === "string" ? r.output : JSON.stringify(r.output || "");
                  const idM = outStr.match(/"conversationId"\s*:\s*"([0-9a-f-]{16,})"/i);
                  if (idM) subId = idM[1];
                }
                if (c.id && !subId) pendingCallsById.set(c.id, { role, typeName });
                const key = subId || (c.id ? `call:${c.id}` : `${role}:${typeName}`);
                subMap.set(key, { id: subId, role, typeName });
              }
              for (const r of results) {
                const outStr = typeof r?.output === "string" ? r.output : JSON.stringify(r?.output || "");
                const idM = outStr.match(/"conversationId"\s*:\s*"([0-9a-f-]{16,})"/i);
                if (!idM) continue;
                const subId = idM[1];
                const pend = r?.call_id ? pendingCallsById.get(r.call_id) : null;
                if (pend) {
                  subMap.delete(`call:${r.call_id}`);
                  subMap.set(subId, { id: subId, role: pend.role, typeName: pend.typeName });
                } else if (!subMap.has(subId)) {
                  subMap.set(subId, { id: subId, role: "Subagent", typeName: "research" });
                }
              }
            } catch {}
          }
        }
      } catch {}
      parsed = { recoveredPrompt, continuedFrom, rawSubs: [...subMap.values()].slice(-12) };
      this._fileCache.set(`envsub:${conversationId}`, sig, parsed);
    }

    const subagents = parsed.rawSubs.map((s) => {
      const liveMeta = s.id ? childSubagentMetaById.get(s.id) : null;
      return {
        id: s.id || "",
        role: s.role,
        typeName: s.typeName,
        status: liveMeta?.status || "done",
        stepCount: liveMeta?.stepCount || 0,
      };
    });
    return {
      recoveredPrompt: parsed.recoveredPrompt,
      continuedFrom: parsed.continuedFrom,
      subagents,
    };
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
  _extractSessionFiles(conversationId, projectPath, linkRevision = sessionFilesRemapSig(this._baseHome)) {
    const bDir = path.join(this._brainDir, conversationId);
    const tLog = path.join(bDir, ".system_generated", "logs", "transcript.jsonl");
    const sig = `${statToken(bDir)}|${statToken(tLog)}|${linkRevision}|${projectPath || ""}`;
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
      () => ({ edited: new Set(), read: new Set(), pending: new Map() }),
      (line, acc) => {
        if (line[0] !== "{" || (!line.includes('"tool_calls"') && !(acc.pending.size && line.includes('"GENERIC"')))) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        if (obj.source && obj.source !== "MODEL") return;
        if (!belongsToHistory(obj, conversationId)) return;
        // 并行工具的回执会交错，按原调用位置对应的步骤号认领，不能按行号推断。
        if (obj.type === "GENERIC") {
          const target = acc.pending.get(obj.step_index);
          acc.pending.delete(obj.step_index);
          if (target && isCompletedStep(obj)) acc.edited.add(target);
          return;
        }
        if ((obj.type && obj.type !== "PLANNER_RESPONSE") || !Array.isArray(obj.tool_calls) || !isCompletedStep(obj)) return;
        for (const [index, tc] of obj.tool_calls.entries()) {
          const step = Number.isSafeInteger(obj.step_index) ? obj.step_index + index + 1 : null;
          // 并行分支可能复用步骤号。回执没有工具 ID，冲突时两次调用都不能据此确认写入。
          if (step !== null) {
            const duplicate = acc.pending.has(step);
            acc.pending.set(step, null);
            if (duplicate) continue;
          }
          if (!tc?.name || !tc.args || !isCompletedStep(tc)) continue;
          const isWrite = WRITE_TOOLS.has(tc.name);
          const isRead = !isWrite && READ_TOOLS.has(tc.name);
          if (!isWrite && !isRead) continue;
          const p = unwrapQuotedPath(
            tc.args.Path || tc.args.path || tc.args.TargetFile || tc.args.AbsolutePath || tc.args.file_path
          );
          if (!p || isNoiseFilePath(p, isWrite)) continue;
          if (isRead) acc.read.add(p);
          else if (step !== null) acc.pending.set(step, p);
          else acc.edited.add(p); // 旧版无步骤号，只有调用记录。
        }
      }, conversationId
    );

    const files = finalizeSessionFiles({
      baseHome: this._baseHome,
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
  _inspectLiveActivity(conversationId, dbUpdatedAt, rawStatus, notFullyIdle, brainRoot = this._brainDir) {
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

    const bootAgeMs = os.uptime() * 1000;
    if (!dbUpdatedAt || Date.now() - dbUpdatedAt >= Math.min(30 * 60 * 1000, bootAgeMs)) state = "";

    const tLog = path.join(brainRoot, conversationId, ".system_generated", "logs", "transcript.jsonl");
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

    const sig = `${tLog}:${mtimeMs}:${st.size}`;
    let tailInfo = this._fileCache.get(`act:${conversationId}`, sig);
    if (!tailInfo) {
      tailInfo = {
        lastType: "",
        lastStatus: "",
        lastEventMs: 0,
        hasToolCalls: false,
        waitingUser: false,
        tokensUsed: 0,
        telemetry: null,
      };
      const tail = readFileTailUtf8(tLog, 96 * 1024);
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
            tailInfo.lastStatus = String(obj.status || "").toUpperCase();
            tailInfo.lastEventMs = curStepMs;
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

    const transcriptMs = Math.min(mtimeMs, tailInfo.lastEventMs || mtimeMs);
    const transcriptDoneMs = Math.max(mtimeMs, tailInfo.lastEventMs || 0);
    const ageMs = Date.now() - transcriptMs;
    // 完整的最终回复覆盖尚未刷新的运行摘要（长文本流式回复的 created_at 是起始时刻，落盘 mtimeMs 与 dbUpdatedAt 对齐，用 transcriptDoneMs 避免多秒回复完结后仍残留 running 态）
    if (
      tailInfo.lastType === "PLANNER_RESPONSE" &&
      !tailInfo.hasToolCalls &&
      tailInfo.lastStatus !== "RUNNING"
    ) {
      if (transcriptDoneMs >= dbUpdatedAt - 1000) state = "";
    } else if (ageMs < Math.min(5 * 60 * 1000, bootAgeMs)) {
      if (tailInfo.waitingUser) {
        state = "needs_you";
      } else if (state !== "needs_you" && ageMs < 90 * 1000 && tailInfo.lastType) {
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
  readStorage({ linkRevision = sessionFilesRemapSig(this._baseHome), limit = 50 }) {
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
            if (folderPath && isStandaloneScratchDir(folderPath, inferredHome, { explicitProject: true })) continue;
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

    // 采集子代理元数据（ID、状态、步数），既防止新生子代理误当成主会话展示，又可精确挂载回所属父主会话
    // Track child subagent metadata so subagents stay hidden at top-level and attach cleanly under their parent Main Session
    const childSubagentMetaById = new Map();
    for (const r of querySqliteRows(
      this._dbPath,
      "SELECT conversation_id, title, step_count, status, not_fully_idle FROM conversation_summaries WHERE nesting_depth > 0 OR killed = 1"
    )) {
      const cid = String(r.conversation_id || "").trim();
      if (!cid) continue;
      const isRunning = Boolean(r.not_fully_idle) || /RUNNING/i.test(String(r.status || ""));
      childSubagentMetaById.set(cid, {
        id: cid,
        title: String(r.title || "").trim(),
        stepCount: Number(r.step_count) || 0,
        status: isRunning ? "running" : "done",
      });
    }
    const childSubagentIds = new Set(childSubagentMetaById.keys());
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
      const rawStepCount = Number(row.step_count) || 0;
      const rawCandidateTitle = String(ann.title || row.title || row.preview || "").trim();
      if (rawStepCount === 0 && !rawCandidateTitle && (rawProjectId === "default-cli-project" || !rawProjectId)) {
        continue;
      }
      const updatedAt = parseTimestampMs(row.last_modified_time);
      const transcriptMeta = this._inspectTranscriptEnvelopeAndSubagents(id, childSubagentMetaById);
      const effectiveRawTitle =
        !ann.title &&
        ((!rawCandidateTitle ||
          /^#\s*(?:Conversation Context|Parallel Demand Context|\[4D Session Continuation\])/i.test(rawCandidateTitle) ||
          /^##\s+Attached Files & Folders\b/i.test(rawCandidateTitle) ||
          rawCandidateTitle.includes("<prior_conversation_context")) &&
          transcriptMeta.recoveredPrompt)
          ? transcriptMeta.recoveredPrompt
          : rawCandidateTitle;
      const title = cleanTitle(effectiveRawTitle, `Antigravity (${id.slice(0, 8)})`);
      const isCliWorkspaceScoped =
        Boolean(folderPath) &&
        !isStandaloneScratchDir(folderPath, inferredHome, { explicitProject: true }) &&
        (rawProjectId === "default-cli-project" ||
          (!rawProjectId && /CLI/i.test(String(row.source || ""))));
      const isExplicitStandalone =
        rawProjectId === "outside-of-project" ||
        (rawProjectId === "default-cli-project" && !isCliWorkspaceScoped) ||
        (folderPath && isStandaloneScratchDir(folderPath, inferredHome, { explicitProject: true }));

      let projKey = "";
      if (!isExplicitStandalone && (rawProjectId || isCliWorkspaceScoped)) {
        if (rawProjectId && rawProjectId !== "default-cli-project" && projectsMap.has(rawProjectId)) {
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
        filePath: resolvePublicHistoryPath({ harness: this.id, id }, path.dirname(path.dirname(this._rootDir))),
        files: this._extractSessionFiles(id, effectivePath, linkRevision),
        subagents: transcriptMeta.subagents,
        continuedFrom: transcriptMeta.continuedFrom,
      });
      if (isCliWorkspaceScoped) session._isCliWorkspaceScoped = true;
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
          let isSubagentTranscript = false;
          if (slices?.head) {
            for (const line of slices.head.split(/\r?\n/)) {
              if (!line.startsWith("{")) continue;
              try {
                const obj = JSON.parse(line);
                if (
                  obj.step_index === 0 &&
                  obj.type === "SYSTEM_MESSAGE" &&
                  typeof obj.content === "string" &&
                  /\[Message\]\s+timestamp=.*\bsender=[0-9a-f-]{16,}/i.test(obj.content)
                ) {
                  isSubagentTranscript = true;
                  break;
                }
                const isUserStep =
                  String(obj.source || "").toUpperCase().startsWith("USER") || obj.type === "USER_INPUT";
                if (isUserStep && typeof obj.content === "string") {
                  const m = obj.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
                  firstPrompt = (m ? m[1] : obj.content).replace(/\s+/g, " ").trim();
                  if (firstPrompt) break;
                }
              } catch {}
            }
          }
          if (isSubagentTranscript) {
            childSubagentIds.add(id);
            continue;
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
          const live = this._inspectLiveActivity(id, 0, "", false, brainRoot);
          const session = createSession({
            id,
            harness: this.id,
            title: cleanTitle(ann.title || firstPrompt, `Antigravity (${id.slice(0, 8)})`),
            project: proj,
            folderPath: "",
            updatedAt: Math.max(Math.floor(st.mtimeMs), live.latestMs),
            tokensUsed: live.tokensUsed,
            telemetry: live.telemetry,
            activityState: live.state,
            pinned: Boolean(ann.pinned),
            starred: Boolean(ann.starred),
            canPin: true,
            canArchive: true,
            filePath: tLog,
            files: this._extractSessionFiles(id, "", linkRevision),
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
    const parts = [cliBin, "--app_data_dir=antigravity"];
    if (sessionId) {
      parts.push("--resume", sessionId);
    } else if (projectPath) {
      parts.push("--add-dir", projectPath);
    }
    if (prompt) parts.push(prompt);
    return parts;
  }

  // 在 VS Code 右侧边栏唤醒 Antigravity 面板，并按需打开指定历史会话或新建空白对话（与同窗口发送队列共用互斥锁，避免打断在途自动投递输入框）
  async launchInExtension(vscodeApi, { sessionId, isNew, projectPath, canRestore } = {}) {
    return this._withWindowComposerLock(
      vscodeApi,
      async (priorPromise) => {
        if (canRestore && !canRestore()) return "cancelled";
        await priorPromise.catch(() => {});
        if (canRestore && !canRestore()) return "cancelled";
        return null;
      },
      async () => {
        if (canRestore && !canRestore()) return false;
        if (!(await this._ensureExtensionActive(vscodeApi))) return false;
        // 旧的恢复请求在激活或重试期间被用户取消后，不能再切回旧会话。
        const exec = (cmd, ...args) => (!canRestore || canRestore()) && this._execCommand(vscodeApi, cmd, ...args);

        if (sessionId) {
          // 直接调用官方 `antigravity.openConversation`（内部一次性完成实例唤醒、面板聚焦与目标会话切换，避免先聚焦旧会话造成画面跳闪）
          let ok = await exec("antigravity.openConversation", sessionId, projectPath || undefined);
          if (!ok && (!canRestore || canRestore())) {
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
    ).then((res) => (res === "cancelled" ? false : res));
  }

  // 同一 VS Code 窗口共用单个 Antigravity 侧聊输入框：按窗口实例串行排队投递，不同窗口互不阻塞，排队期间响应取消与超时
  async _withWindowComposerLock(vscodeApi, waitForPriorTurnFn, runFn) {
    if (!AntigravityProvider._windowQueues) {
      AntigravityProvider._windowQueues = new WeakMap();
    }
    const useWinKey = Boolean(vscodeApi && (typeof vscodeApi === "object" || typeof vscodeApi === "function"));
    const prev = useWinKey
      ? AntigravityProvider._windowQueues.get(vscodeApi) || Promise.resolve()
      : this._uiComposerQueue;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const nextChain = prev.then(() => gate, () => gate);
    if (useWinKey) AntigravityProvider._windowQueues.set(vscodeApi, nextChain);
    else this._uiComposerQueue = nextChain;
    try {
      const preErr = await waitForPriorTurnFn(prev);
      if (preErr) return preErr;
      return await runFn();
    } finally {
      release();
    }
  }

  // 直接在右侧 Antigravity Side Chat 复用固定对话或显式新建对话，并在每次写入与提交前核对取消信号、截止时间、窗口焦点与目标会话
  async sendPromptInExtension(
    vscodeApi,
    {
      prompt,
      projectPath,
      sessionId = "",
      sessionTitle,
      deepReadTitle = "",
      taskDispatch = false,
      deadline = 0,
      signal = null,
      onSessionCreated,
    } = {}
  ) {
    const checkCancelledOuter = () => {
      if (signal?.aborted) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          aborted: true,
          error: "Antigravity send cancelled before submit",
        };
      }
      if (Number.isFinite(deadline) && deadline > 0 && Date.now() >= deadline) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          timedOut: true,
          error: "Antigravity send deadline expired before submit",
        };
      }
      return null;
    };
    const waitPriorTurn = async (priorPromise) => {
      const pre = checkCancelledOuter();
      if (pre) return taskDispatch ? pre : false;
      const remaining = Number.isFinite(deadline) && deadline > 0 ? Math.max(0, deadline - Date.now()) : Infinity;
      if (!signal && remaining === Infinity) {
        await priorPromise.catch(() => {});
        const post = checkCancelledOuter();
        return post ? (taskDispatch ? post : false) : null;
      }
      let cleanup = () => {};
      const cancelPromise = new Promise((resolve) => {
        let dlTimer = null;
        const onAbort = () =>
          resolve(checkCancelledOuter() || { ok: false, accepted: false, dispatched: false, aborted: true });
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        if (remaining < Infinity) {
          dlTimer = setTimeout(
            () => resolve(checkCancelledOuter() || { ok: false, accepted: false, dispatched: false, timedOut: true }),
            remaining
          );
          if (typeof dlTimer.unref === "function") dlTimer.unref();
        }
        cleanup = () => {
          if (signal) signal.removeEventListener("abort", onAbort);
          if (dlTimer) clearTimeout(dlTimer);
        };
      });
      try {
        const res = await Promise.race([
          priorPromise.then(() => null, () => null),
          cancelPromise,
        ]);
        const finalCancel = res || checkCancelledOuter();
        return finalCancel ? (taskDispatch ? finalCancel : false) : null;
      } finally {
        cleanup();
      }
    };

    return this._withWindowComposerLock(vscodeApi, waitPriorTurn, () =>
      this._sendPromptInExtensionExclusive(vscodeApi, {
        prompt,
        projectPath,
        sessionId,
        sessionTitle,
        deepReadTitle,
        taskDispatch,
        deadline,
        signal,
        onSessionCreated,
      })
    );
  }

  // 在已取得当前窗口 Antigravity 输入框独占锁后执行打开、填词、触发发送与新会话归属核验
  async _sendPromptInExtensionExclusive(
    vscodeApi,
    {
      prompt,
      projectPath,
      sessionId = "",
      sessionTitle,
      deepReadTitle = "",
      taskDispatch = false,
      deadline = 0,
      signal = null,
      onSessionCreated,
    } = {}
  ) {
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    const checkCancelled = () => {
      if (signal?.aborted) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          aborted: true,
          error: "Antigravity send cancelled before submit",
        };
      }
      if (Number.isFinite(deadline) && deadline > 0 && Date.now() >= deadline) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          timedOut: true,
          error: "Antigravity send deadline expired before submit",
        };
      }
      return null;
    };

    const cancellableSleep = async (ms) => {
      const pre = checkCancelled();
      if (pre) return pre;
      const remaining = Number.isFinite(deadline) && deadline > 0 ? Math.max(0, deadline - Date.now()) : Infinity;
      const waitMs = Math.min(ms, remaining);
      if (waitMs <= 0) return checkCancelled();
      if (!signal && remaining === Infinity) {
        await this._sleep(waitMs);
        return checkCancelled();
      }
      let cleanup = () => {};
      const cancelPromise = new Promise((resolve) => {
        let dlTimer = null;
        const onAbort = () => resolve(checkCancelled() || { ok: false, accepted: false, dispatched: false, aborted: true });
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        if (remaining < Infinity) {
          dlTimer = setTimeout(() => resolve(checkCancelled() || { ok: false, accepted: false, dispatched: false, timedOut: true }), remaining);
          if (typeof dlTimer.unref === "function") dlTimer.unref();
        }
        cleanup = () => {
          if (signal) signal.removeEventListener("abort", onAbort);
          if (dlTimer) clearTimeout(dlTimer);
        };
      });
      try {
        const res = await Promise.race([
          Promise.resolve(this._sleep(waitMs)).then(() => null),
          cancelPromise,
        ]);
        return res || checkCancelled();
      } finally {
        cleanup();
      }
    };

    const verifyTargetFocus = (expectedId) => {
      if (vscodeApi?.window?.state?.focused === false) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          error: "Antigravity window lost focus before send",
        };
      }
      const focused = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
      if (expectedId) {
        if (focused?.isHomeScreen) {
          return {
            ok: false,
            accepted: false,
            dispatched: false,
            error: `Antigravity switched to home screen instead of ${expectedId}`,
          };
        }
        if (focused?.sessionId && focused.sessionId !== expectedId) {
          return {
            ok: false,
            accepted: false,
            dispatched: false,
            error: `Antigravity active conversation switched to ${focused.sessionId} instead of ${expectedId}`,
          };
        }
        // 任务/侧聊严格投递模式必须正面确认当前焦点就是目标会话，无法读取焦点时绝不盲发或伪造确认回执
        if (taskDispatch && focused?.sessionId !== expectedId) {
          return {
            ok: false,
            accepted: false,
            dispatched: false,
            error: `Antigravity active conversation focus could not be verified for ${expectedId} before send`,
          };
        }
      }
      return null;
    };

    const initialCancel = checkCancelled();
    if (initialCancel) return taskDispatch ? initialCancel : false;
    if (!prompt || !(await this._ensureExtensionActive(vscodeApi))) {
      return taskDispatch ? { ok: false, accepted: false, dispatched: false } : false;
    }
    const postActivateCancel = checkCancelled();
    if (postActivateCancel) return taskDispatch ? postActivateCancel : false;
    // 封装针对当前 VS Code 实例的安全命令调用简写：任意命令触发前均再核对一次取消信号与截止时间
    const exec = (cmd, ...args) => {
      if (checkCancelled()) return Promise.resolve(false);
      return this._execCommand(vscodeApi, cmd, ...args);
    };

    await exec("workbench.view.extension.antigravity-sidebar");
    if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
    await exec("antigravity.panel.focus");
    if (checkCancelled()) return taskDispatch ? checkCancelled() : false;

    // 1. 已有存活目标对话：先打开目标会话，并在填入与触发发送前再次核对焦点与取消状态，杜绝切会话误投
    if (sessionId) {
      let opened = await exec("antigravity.openConversation", sessionId, projectPath || undefined);
      if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
      if (!opened) {
        const sleepErr = await cancellableSleep(280);
        if (sleepErr) return taskDispatch ? sleepErr : false;
        opened = await exec("antigravity.openConversation", sessionId);
        if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
      }
      if (opened) {
        const settleErr = await cancellableSleep(620);
        if (settleErr) return taskDispatch ? settleErr : false;
        const focusBeforeAdd = verifyTargetFocus(sessionId);
        if (focusBeforeAdd) return taskDispatch ? focusBeforeAdd : false;
        if (!(await exec("antigravity.addContext", prompt))) {
          return taskDispatch ? { ok: false, accepted: false, dispatched: false, error: "Antigravity could not accept prompt context" } : false;
        }
        const afterAddCancel = checkCancelled();
        if (afterAddCancel) return taskDispatch ? afterAddCancel : false;
        const preSendSleepErr = await cancellableSleep(160);
        if (preSendSleepErr) return taskDispatch ? preSendSleepErr : false;
        const focusBeforeSend = verifyTargetFocus(sessionId);
        if (focusBeforeSend) return taskDispatch ? focusBeforeSend : false;
        const preTriggerCancel = checkCancelled();
        if (preTriggerCancel) return taskDispatch ? preTriggerCancel : false;
        // 触发发送命令可能已经产生副作用：仅在命令正常同步返回 false 且未超时/取消时视作预填未发；抛错或在途取消一律按不确定锁定防止重复投递
        let triggerOutcome = "sent";
        try {
          const rawTrigger = await vscodeApi.commands.executeCommand("antigravity.triggerSend");
          if (rawTrigger === false) triggerOutcome = "rejected";
        } catch {
          triggerOutcome = "threw";
        }
        if (triggerOutcome === "threw" || checkCancelled()) {
          return {
            ok: false,
            accepted: null,
            uncertain: true,
            dispatched: true,
            via: "extension",
            sessionId,
            error: "Antigravity send trigger threw or was cancelled in flight; delivery uncertain, do not retry automatically",
          };
        }
        if (triggerOutcome === "rejected") {
          return {
            ok: false,
            accepted: false,
            dispatched: false,
            via: "prefill",
            sessionId,
            error: "Antigravity prefilled prompt but did not confirm message send",
          };
        }
        const postSendFocus = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
        if ((postSendFocus?.sessionId && postSendFocus.sessionId !== sessionId) || (taskDispatch && postSendFocus?.sessionId !== sessionId)) {
          return {
            ok: false,
            accepted: null,
            uncertain: true,
            dispatched: true,
            via: "extension",
            error: `Antigravity conversation focus (${postSendFocus?.sessionId || "unreadable"}) could not be confirmed for ${sessionId} after send trigger`,
          };
        }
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
        return { ok: true, accepted: true, sessionId, reused: true, via: "extension" };
      }
      if (taskDispatch) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          error: "Antigravity could not open the bound conversation",
        };
      }
    }

    // 2. 首次创建：先确保新建会话命令确实成功；新建失败立即停止，绝不向当前已打开的旧会话继续填入或发送
    this.invalidateCache();
    const beforeDirs = this._listBrainConversationDirs();
    const beforeIds = this._snapshotAllKnownConversationIds(beforeDirs);

    const targetFolder = projectPath || ensureStandaloneWorkspaceDir();
    let startedNew = false;
    if (targetFolder) {
      const wsUri = vscodeApi.Uri.file(targetFolder).toString();
      startedNew = await exec("antigravity.startNewConversation", wsUri);
      if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
      if (!startedNew) {
        startedNew = await exec("antigravity.startNewConversation");
      }
    } else {
      startedNew = await exec("antigravity.startNewConversation");
    }
    if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
    if (!startedNew) {
      return taskDispatch
        ? { ok: false, accepted: false, dispatched: false, error: "Antigravity could not start a new conversation" }
        : false;
    }
    const newSettleErr = await cancellableSleep(420);
    if (newSettleErr) return taskDispatch ? newSettleErr : false;
    if (vscodeApi?.window?.state?.focused === false) {
      return taskDispatch ? { ok: false, accepted: false, dispatched: false, error: "Antigravity window lost focus before send" } : false;
    }
    const focusBeforeNewAdd = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
    if (
      taskDispatch &&
      focusBeforeNewAdd?.sessionId &&
      (beforeIds.has(focusBeforeNewAdd.sessionId) ||
        this._isForeignProjectConversation(focusBeforeNewAdd.sessionId, projectPath))
    ) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        error: `Antigravity remained focused on existing or foreign conversation ${focusBeforeNewAdd.sessionId} instead of a new thread`,
      };
    }
    if (taskDispatch && !focusBeforeNewAdd?.sessionId && !focusBeforeNewAdd?.isHomeScreen) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        error: "Antigravity new conversation focus could not be verified before addContext",
      };
    }
    const newDraftFocusId = focusBeforeNewAdd?.sessionId || "";
    const startedOnHome = Boolean(focusBeforeNewAdd?.isHomeScreen && !newDraftFocusId);
    if (!(await exec("antigravity.addContext", prompt))) {
      return taskDispatch ? { ok: false, accepted: false, dispatched: false, error: "Antigravity could not accept prompt context" } : false;
    }
    if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
    const newPreSendSleepErr = await cancellableSleep(160);
    if (newPreSendSleepErr) return taskDispatch ? newPreSendSleepErr : false;
    if (vscodeApi?.window?.state?.focused === false) {
      return taskDispatch ? { ok: false, accepted: false, dispatched: false, error: "Antigravity window lost focus before send trigger" } : false;
    }
    const focusBeforeNewSend = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
    if (
      taskDispatch &&
      focusBeforeNewSend?.sessionId &&
      (beforeIds.has(focusBeforeNewSend.sessionId) ||
        this._isForeignProjectConversation(focusBeforeNewSend.sessionId, projectPath))
    ) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        error: `Antigravity switched back to existing or foreign conversation ${focusBeforeNewSend.sessionId} before send trigger`,
      };
    }
    if (taskDispatch) {
      if (newDraftFocusId && focusBeforeNewSend?.sessionId !== newDraftFocusId) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          error: `Antigravity focus changed from ${newDraftFocusId} to ${focusBeforeNewSend?.sessionId || "unreadable"} before send trigger`,
        };
      }
      if (startedOnHome && (focusBeforeNewSend?.sessionId || !focusBeforeNewSend?.isHomeScreen)) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          error: focusBeforeNewSend?.sessionId
            ? `Antigravity focus switched from Home draft to ${focusBeforeNewSend.sessionId} before send trigger`
            : "Antigravity new conversation focus became unreadable before send trigger",
        };
      }
    }
    if (checkCancelled()) return taskDispatch ? checkCancelled() : false;
    let newTriggerOutcome = "sent";
    try {
      const rawNewTrigger = await vscodeApi.commands.executeCommand("antigravity.triggerSend");
      if (rawNewTrigger === false) newTriggerOutcome = "rejected";
    } catch {
      newTriggerOutcome = "threw";
    }
    if (newTriggerOutcome === "threw" || checkCancelled()) {
      return {
        ok: false,
        accepted: null,
        uncertain: true,
        dispatched: true,
        via: "extension",
        sessionId: "",
        error: "Antigravity new-thread send trigger threw or was cancelled in flight; delivery uncertain",
      };
    }
    if (newTriggerOutcome === "rejected") {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        via: "prefill",
        sessionId: "",
        error: "Antigravity prefilled prompt but did not confirm message send",
      };
    }

    let postNewSendFocus = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
    if (taskDispatch && newDraftFocusId && newDraftFocusId !== "new" && postNewSendFocus?.sessionId !== newDraftFocusId) {
      return {
        ok: false,
        accepted: null,
        uncertain: true,
        dispatched: true,
        via: "extension",
        sessionId: "",
        error: `Antigravity focus changed from ${newDraftFocusId} to ${postNewSendFocus?.sessionId || "unreadable"} during send trigger`,
      };
    }

    let discoveredId = "";
    for (let attempt = 0; attempt < 24; attempt++) {
      const pollCancel = await cancellableSleep(400);
      if (pollCancel) break;
      if (!postNewSendFocus?.sessionId || postNewSendFocus.sessionId === "new" || postNewSendFocus.isHomeScreen) {
        postNewSendFocus = this.detectFocusedSession({ storageDbPath: this._vscodeWorkspaceStateDbPath });
      }
      discoveredId = this._findNewlyCreatedConversationId(beforeIds, beforeDirs, {
        projectPath,
        strictProject: taskDispatch,
      });
      if (discoveredId) break;
    }

    if (taskDispatch) {
      const confirmedFocusId =
        postNewSendFocus?.sessionId && postNewSendFocus.sessionId !== "new" && !postNewSendFocus.isHomeScreen
          ? postNewSendFocus.sessionId
          : "";
      if (newDraftFocusId && newDraftFocusId !== "new" && confirmedFocusId !== newDraftFocusId) {
        return {
          ok: false,
          accepted: null,
          uncertain: true,
          dispatched: true,
          via: "extension",
          sessionId: "",
          error: `Antigravity focus changed from ${newDraftFocusId} to ${confirmedFocusId || "unreadable"} after send trigger`,
        };
      }
      if (
        !confirmedFocusId ||
        beforeIds.has(confirmedFocusId) ||
        this._isForeignProjectConversation(confirmedFocusId, projectPath)
      ) {
        return {
          ok: false,
          accepted: null,
          uncertain: true,
          dispatched: true,
          via: "extension",
          sessionId: "",
          error: "Antigravity new conversation focus could not be confirmed for this workspace after send trigger",
        };
      }
      if (!discoveredId || discoveredId !== confirmedFocusId) {
        return {
          ok: false,
          accepted: null,
          uncertain: true,
          dispatched: true,
          via: "extension",
          sessionId: "",
          error: discoveredId
            ? `Antigravity created conversation ${discoveredId} did not match focused draft ${confirmedFocusId}`
            : "Antigravity new conversation ID could not be verified for this workspace after send trigger",
        };
      }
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
    } else if (!taskDispatch) {
      this._scheduleAdoptCreatedSession(vscodeApi, beforeIds, beforeDirs, targetTitle, onSessionCreated);
    }
    return { ok: true, ...(discoveredId ? { accepted: true } : {}), sessionId: discoveredId, reused: false, via: "extension" };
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
    if (!isSafeSessionId(conversationId)) return { ok: false, error: "Invalid conversation ID" };
    try {
      fs.mkdirSync(this._annotationsDir, { recursive: true });
      const fp = path.join(this._annotationsDir, `${conversationId}.pbtxt`);
      return withFileLockSync(fp, () => {
        const original = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : null;
        let raw = original?.trim() || "";

        if (patch.title !== undefined) {
          const escaped = String(patch.title).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const field = `title:"${escaped}"`;
          if (/\btitle\s*:\s*"(?:\\.|[^"\\])*"/.test(raw)) {
            raw = raw.replace(/\btitle\s*:\s*"(?:\\.|[^"\\])*"/, () => field);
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

        atomicWriteTextSync(fp, raw + "\n", { expectedText: original });
        this.invalidateCache();
        return { ok: true, via: "pbtxt" };
      });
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
  // 将会话的本地文件移入回收站，并更新索引。
  async _deleteSessionLocally(vscodeApi, sessionId) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return { ok: false, error: "Invalid Antigravity session ID" };

    const roots = new Set(this._collectAppDataRoots(cleanId));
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
      if (childRows._hadTransientError) throw Error("Cannot read session family: " + dbFile);
      for (const r of childRows) {
        const cid = String(r?.conversation_id || "").trim();
        if (isSafeSessionId(cid)) ids.add(cid);
      }
      const pRows = querySqliteRows(
        dbFile,
        `SELECT conversation_id FROM conversation_parents WHERE parent_id = '${cleanId}'`
      );
      if (pRows._hadTransientError) throw Error("Cannot read session parents: " + dbFile);
      for (const r of pRows) {
        const cid = String(r?.conversation_id || "").trim();
        if (isSafeSessionId(cid)) ids.add(cid);
      }
    }

    const files = new Set();
    // 仅在目标路径严格位于预期的父存储目录内部时才允许放入待删集合，彻底杜绝目录自身被误删
    const addBoundedTarget = (set, baseDir, targetPath) => {
      if (baseDir && targetPath && isStrictSubpath(baseDir, targetPath)) {
        set.add(targetPath);
      }
    };

    for (const id of ids) {
      if (!isSafeSessionId(id)) continue;
      addBoundedTarget(files, this._brainDir, path.join(this._brainDir, id));
      addBoundedTarget(files, this._cliBrainDir, path.join(this._cliBrainDir, id));
      addBoundedTarget(files, this._annotationsDir, path.join(this._annotationsDir, `${id}.pbtxt`));
      if (this._conversationsDir) {
        for (const ext of ["", ".pb", ".db", ".json"]) {
          addBoundedTarget(files, this._conversationsDir, path.join(this._conversationsDir, `${id}${ext}`));
        }
        addBoundedTarget(files, this._conversationsDir, path.join(this._conversationsDir, `${id}.db-wal`));
        addBoundedTarget(files, this._conversationsDir, path.join(this._conversationsDir, `${id}.db-shm`));
      }
      for (const root of roots) {
        addBoundedTarget(files, path.join(root, "brain"), path.join(root, "brain", id));
        addBoundedTarget(files, path.join(root, "annotations"), path.join(root, "annotations", `${id}.pbtxt`));
        const convDir = path.join(root, "conversations");
        for (const ext of ["", ".pb", ".db", ".json"]) {
          addBoundedTarget(files, convDir, path.join(convDir, `${id}${ext}`));
        }
        addBoundedTarget(files, convDir, path.join(convDir, `${id}.db-wal`));
        addBoundedTarget(files, convDir, path.join(convDir, `${id}.db-shm`));
        addBoundedTarget(files, path.join(root, "presence"), path.join(root, "presence", `${id}.lock`));
      }
    }

    const databases = [...dbFiles].filter((file) => file && fs.existsSync(file));
    const indexed = databases.some((file) => {
      const rows = querySqliteRows(file, "SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?", [cleanId]);
      if (rows._hadTransientError) throw Error("Conversation database is unavailable: " + file);
      return rows.length > 0;
    });
    if (!indexed && ![...files].some((file) => fs.existsSync(file)) && !hasPendingSessionDeletion(this._rootDir, cleanId)) {
      return { ok: false, missing: true, error: "Antigravity conversation not found on disk" };
    }
    return trashSessionFiles(vscodeApi, this._rootDir, cleanId, files, () => {
      if (databases.length) {
        const result = mutateSqlite(databases[0], (db) => {
          for (const [index, file] of databases.entries()) {
            const schema = index ? "store" + index : "main";
            if (index) db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(file);
            const has = db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = ?`);
            for (const [table, filter] of [
              ["conversations_fts", "conversation_id = ?1"],
              ["conversation_parents", "conversation_id = ?1 OR parent_id = ?1"],
              ["conversation_summaries", "conversation_id = ?1"],
            ]) {
              if (!has.get(table)) continue;
              const remove = db.prepare(`DELETE FROM ${schema}.${table} WHERE ${filter}`);
              for (const id of ids) remove.run({ "1": id });
            }
          }
          // A failed tombstone write rolls back every attached summary database.
          this._recordDeletedTombstones(ids);
        });
        if (!result.ok) return result;
      } else {
        this._recordDeletedTombstones(ids);
      }
      this.invalidateCache();
      return { ok: true, via: "local-trash" };
    });
  }

  async deleteSession(vscodeApi, { sessionId }) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return { ok: false, error: "Invalid Antigravity session ID" };
    const local = await this._deleteSessionLocally(vscodeApi, cleanId);
    if (!local.missing) return local;
    const result = await this._callConversationService(vscodeApi, "DeleteConversation", { conversationId: cleanId });
    if (result.ok) {
      this._recordDeletedTombstones([cleanId]);
      this.invalidateCache();
      return result;
    }
    const cli = this.resolveCliBinary();
    if (cli) {
      for (const appDataDir of ["antigravity", "antigravity-cli"]) {
        const cleanup = await execFileAsync(
          cli,
          [`--app_data_dir=${appDataDir}`, "conversations", "clean", "--yes", cleanId],
          10000,
          { children: this._activeChildren }
        );
        if (cleanup.ok) {
          this._recordDeletedTombstones([cleanId]);
          this.invalidateCache();
          return { ok: true, via: "agy-cli" };
        }
      }
    }
    // 独立宿主（如 Orca）离线删除仅残留在缓存索引而本地文件已清空的幽灵会话时，直接写入删除墓碑隐藏
    if (vscodeApi?.isStandaloneOsTrashAdapter) {
      let knownGhost = false;
      try {
        const snap = this.readStorage({ limit: 200 });
        knownGhost = Array.isArray(snap?.sessions) && snap.sessions.some((s) => s && s.id === cleanId);
      } catch {}
      if (knownGhost) {
        this._recordDeletedTombstones([cleanId]);
        this.invalidateCache();
        return { ok: true, via: "tombstone" };
      }
      return { ok: false, error: local.error || "Antigravity conversation not found on disk" };
    }
    return result;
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

  // 按原生 ID 查询可接续的 Antigravity 会话（绕过最近列表分页上限）
  findHandoffThread(id) {
    const found = this.findHistoryThread(id, { includeArchived: false });
    if (!found) return null;
    const baseHome = path.dirname(path.dirname(this._rootDir));
    const override = readProjectTopology(baseHome).sessionOverrides?.[`${this.id}:${id}`];
    const projectPath = normalizePath(override?.projectPath || found.projectPath || "");
    return projectPath ? { id: found.id, harness: this.id, title: found.title || id, projectPath } : null;
  }

  // 仅返回确有原始 transcript 的会话，摘要库只用于取得标题。
  findHistoryThread(id, { includeArchived = false } = {}) {
    if (!includeArchived && !this.hasSessionOnDisk(id)) return null;
    const baseHome = path.dirname(path.dirname(this._rootDir));
    const filePath = resolvePublicHistoryPath({ harness: this.id, id }, baseHome);
    if (!filePath) return null;
    const rows = querySqliteRows(this._dbPath,
      "SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1", [id]);
    const title = this._readAnnotation(id).title || rows[0]?.title || id;
    let projectPath = "";
    try {
      const uris = JSON.parse(rows[0]?.workspace_uris || "[]");
      if (Array.isArray(uris) && typeof uris[0] === "string") projectPath = normalizePath(uris[0]);
    } catch {}
    return { harness: this.id, id, title, projectPath, filePath };
  }

  // 识别右侧 Antigravity Side Chat 当前正在打开的会话：
  // 优先读取当前窗口 `workspaceStorage/state.vscdb` 的 `lastConversationId`（进入 `/c/<id>` 时写入，退回 `/` 开始页或新建空白对话时清空为 `undefined`），
  // 未能确认当前窗口侧栏状态时保留未知。
  detectFocusedSession({ storageDbPath = this._vscodeWorkspaceStateDbPath || "", validSessionIds = null } = {}) {
    const unknown = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    if (!storageDbPath || !fs.existsSync(storageDbPath)) return unknown;
    if (!this._lastVscdbConvByDb) this._lastVscdbConvByDb = new Map();
    const allowSet = toIdAllowSet(validSessionIds);
    try {
      const rows = querySqliteRows(storageDbPath,
        "SELECT value FROM ItemTable WHERE key = 'google.google-antigravity' LIMIT 1"
      );
      if (!rows[0]?.value) return unknown;
      const state = JSON.parse(rows[0].value);
      const prev = this._lastVscdbConvByDb.get(storageDbPath);
      let id = state.lastConversationId;
      if (id === undefined) {
        const ids = new Set(Object.entries(state)
          .filter(([key, value]) => key.startsWith("lastConversationId:") && typeof value === "string")
          .map(([, value]) => value.trim()));
        const stored = state["antigravity-storage"]?.["aux-pane-v2-session"];
        if (stored) {
          const panes = JSON.parse(stored)?.conversationPanes || {};
          for (const pane of Object.values(panes)) {
            const candidate = pane.activeConversationId || pane.conversationId;
            if (candidate) ids.add(candidate);
          }
        }
        if (ids.size > 1) return unknown;
        if (ids.size === 1) id = [...ids][0];
        else if (prev && "jetski.contentSnapshots" in state) id = "";
      }
      if (id === null) id = "";
      if (typeof id !== "string") return unknown;
      if (id && allowSet && !allowSet.has(id) && !this.hasSessionOnDisk(id)) return unknown;
      const changedAt = prev?.id === id ? prev.changedAt : prev ? Date.now() : 0;
      this._lastVscdbConvByDb.set(storageDbPath, { id, changedAt });
      return { sessionId: id, focusedAt: changedAt, isHomeScreen: !id };
    } catch {
      return unknown;
    }
  }
}

module.exports = {
  AntigravityProvider,
  unescapePbtxtString,
};
