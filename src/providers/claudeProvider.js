/**
 * Anthropic Claude Code 适配器
 * Anthropic Claude Code harness adapter (JSONL head/tail titles + custom-title.json + claude CLI).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {
  resolvePublicHistoryPath, isPublicHistoryPart, belongsToHistory,
  claudePromptText, isClaudeHelperPrompt, isClaudeServiceRecord,
} = require("../core/nativePublicHistory");
const { BaseProvider } = require("./baseProvider");
const {
  HOME,
  normalizePath,
  isExistingFile,
  isStandaloneScratchDir,
  ensureStandaloneWorkspaceDir,
  isTooBroadDir,
  removePathWithTrash,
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
const { readProjectTopology } = require("../core/projectFolderStore");
const { statToken, statDirFilesToken, readFileHeadTailUtf8 } = require("../core/fileChangeCache");
const { findBinary, spawnCliProcess, execFileAsync, peerReviewFailure, terminateOwnedChild } = require("../core/cliProcesses");
const { querySqliteRows } = require("../core/sqlite");
const { sessionFilesRemapSig, finalizeSessionFiles } = require("../core/fileTreeSync");

const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// 兼容调用块自身标错和由后续工具结果报告错误的两种记录。
function failedToolBlock(block) {
  return block.is_error || block.error || block.success === false || block.cancelled || block.canceled ||
    /^(error|failed|cancelled|canceled|denied|rejected|aborted)$/i.test(block.status) ||
    (typeof block.content === "string" && /^\s*<tool_use_error>/i.test(block.content));
}

class ClaudeProvider extends BaseProvider {
  // 初始化 Claude Code 提供器，绑定 `~/.claude/projects` 会话目录、存活进程目录与本地置顶/归档注释表
  constructor({ baseHome = HOME } = {}) {
    super({
      baseHome,
      id: "claude",
      name: "Claude Code",
      shortName: "Claude",
      extensionId: "Anthropic.claude-code",
      flagshipModel: "Claude Fable 5.2",
      models: [{ id: "claude-fable-5-2", label: "Claude Fable 5.2" }],
      desktopAppPaths: ["/Applications/Claude.app"],
    });
    this._projectsRoot = path.join(baseHome, ".claude", "projects");
    this._liveSessionsDir = path.join(baseHome, ".claude", "sessions");
    this._annotationsPath = path.join(baseHome, ".multi-harness-hub", "claude-annotations.json");
    this._vscodeGlobalStateDbPath = "";
    this._vscodeWorkspaceStateDbPath = "";
  }

  // 注入当前窗口与全局的 VS Code `state.vscdb` 数据库路径，用于同步 Claude 原生隐藏会话与当前焦点
  setVscodeStoragePaths({ storageDbPath = "", globalStorageDbPath = "" } = {}) {
    if (storageDbPath) this._vscodeWorkspaceStateDbPath = storageDbPath;
    if (globalStorageDbPath) this._vscodeGlobalStateDbPath = globalStorageDbPath;
  }

  // 检查指定 Claude 会话 JSONL 文件在磁盘上是否仍然存在且未被归档隐藏
  hasSessionOnDisk(sessionId) {
    const cleanId = String(sessionId || "").trim();
    if (!cleanId || cleanId.includes("/") || cleanId.includes("\\")) return false;
    const annMap = this._readAnnotationsMap();
    if (annMap[cleanId]?.archived) return false;
    if (this._readNativeHiddenSessionIds().has(cleanId)) return false;
    return Boolean(this._findSessionFile(cleanId));
  }

  // 自动推断本机 VS Code `User/globalStorage/state.vscdb` 数据库文件路径
  _resolveVscodeGlobalStateDbPath() {
    if (this._vscodeGlobalStateDbPath) return this._vscodeGlobalStateDbPath;
    const baseHome = path.dirname(path.dirname(this._projectsRoot));
    const candidates = [];
    if (process.platform === "darwin") {
      candidates.push(
        path.join(baseHome, "Library", "Application Support", "Code", "User", "globalStorage", "state.vscdb"),
        path.join(baseHome, "Library", "Application Support", "Code - Insiders", "User", "globalStorage", "state.vscdb")
      );
    } else if (process.platform === "win32") {
      const appData = (baseHome === HOME && process.env.APPDATA) || path.join(baseHome, "AppData", "Roaming");
      candidates.push(
        path.join(appData, "Code", "User", "globalStorage", "state.vscdb"),
        path.join(appData, "Code - Insiders", "User", "globalStorage", "state.vscdb")
      );
    } else {
      const xdg = (baseHome === HOME && process.env.XDG_CONFIG_HOME) || path.join(baseHome, ".config");
      candidates.push(
        path.join(xdg, "Code", "User", "globalStorage", "state.vscdb"),
        path.join(xdg, "Code - Insiders", "User", "globalStorage", "state.vscdb")
      );
    }
    return candidates.find((p) => fs.existsSync(p)) || candidates[0] || "";
  }

  // 读取右侧 Claude Code 原生扩展在 `state.vscdb`（`Anthropic.claude-code` -> `hiddenSessionIds`）中归档隐藏的会话集合，实现双向实时隐藏同步
  // Read `Anthropic.claude-code` `hiddenSessionIds` from VS Code `globalStorage/state.vscdb` for bidirectional archive sync
  _readNativeHiddenSessionIds() {
    const hidden = new Set();
    const candidates = [
      this._vscodeWorkspaceStateDbPath,
      this._resolveVscodeGlobalStateDbPath(),
    ].filter(Boolean);
    for (const dbPath of candidates) {
      if (!fs.existsSync(dbPath)) continue;
      try {
        const rows = querySqliteRows(
          dbPath,
          "SELECT value FROM ItemTable WHERE key = 'Anthropic.claude-code' LIMIT 1"
        );
        if (rows[0]?.value) {
          const parsed = JSON.parse(rows[0].value);
          if (Array.isArray(parsed?.hiddenSessionIds)) {
            for (const x of parsed.hiddenSessionIds) {
              const id = String(x || "").trim();
              if (id) hidden.add(id);
            }
          }
        }
      } catch {}
    }
    return hidden;
  }

  // 计算 Claude 会话目录、存活进程文件、本地注释表及 VS Code 数据库的复合状态指纹
  computeFingerprint() {
    const liveTok = statDirFilesToken(this._liveSessionsDir, (n) => n.endsWith(".json"));
    const vscDb = this._resolveVscodeGlobalStateDbPath();
    const wsDb = this._vscodeWorkspaceStateDbPath;
    const vscTok = `${statToken(vscDb)}:${statToken(vscDb ? `${vscDb}-wal` : "")}:${statToken(wsDb)}:${statToken(wsDb ? `${wsDb}-wal` : "")}`;
    if (!fs.existsSync(this._projectsRoot)) {
      return `${statToken(this._annotationsPath)}|${liveTok}|${vscTok}`;
    }
    const parts = [statToken(this._projectsRoot), statToken(this._annotationsPath), liveTok, vscTok];
    try {
      for (const ent of fs.readdirSync(this._projectsRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sub = path.join(this._projectsRoot, ent.name);
        parts.push(`${ent.name}=${statToken(sub)}`);
        try {
          for (const f of fs.readdirSync(sub)) {
            if (f.endsWith(".jsonl") && !f.startsWith("agent-")) {
              parts.push(`${f}=${statToken(path.join(sub, f))}`);
            }
          }
        } catch {}
      }
    } catch {}
    return parts.join("|");
  }

  // 返回需要挂载文件监听的 `~/.claude` 子目录与文件匹配规则
  getWatchTargets() {
    return [
      {
        dir: this._projectsRoot,
        recursive: true,
        match: (f) => f.endsWith(".jsonl") || f.includes("custom-title"),
      },
      {
        dir: this._liveSessionsDir,
        recursive: false,
        match: (f) => f.endsWith(".json"),
      },
    ];
  }

  // 同时读取 JSONL 头部（cwd / 首条提问）和尾部（最新的 custom-title / ai-title），避免加载超大文件全文
  // Read both head (cwd / first prompt) and tail (latest custom-title / ai-title) without slurping huge logs
  _extractSessionMeta(filePath) {
    const sessionId = path.basename(filePath, ".jsonl");
    const sidecarTitlePath = path.join(path.dirname(filePath), sessionId, "custom-title.json");
    const sig = `${statToken(filePath)}|${statToken(sidecarTitlePath)}`;
    if (sig.startsWith("0|")) return null;
    const hit = this._fileCache.get(`meta:${filePath}`, sig);
    if (hit === null) return null;
    if (hit && Date.now() < hit.recheckAt) return hit.meta;

    const slices = readFileHeadTailUtf8(filePath, 36 * 1024, 64 * 1024);
    if (!slices) return null;
    const { head, tail, mtimeMs } = slices;

    let sidecarTitle = "";
    if (fs.existsSync(sidecarTitlePath)) {
      try {
        const obj = JSON.parse(fs.readFileSync(sidecarTitlePath, "utf8"));
        if (typeof obj?.customTitle === "string" && obj.customTitle.trim()) {
          sidecarTitle = obj.customTitle.trim();
        }
      } catch {}
    }

    let cwd = "";
    let customTitle = "";
    let aiTitle = "";
    let agentNameTitle = "";
    let summaryTitle = "";
    let firstUserTitle = "";
    let fallbackTitle = "";
    let userMsgCount = 0;
    let queuedCount = 0;
    let maxContextTokens = 0;
    let unkeyedOutputSum = 0;
    const outputByMsgId = new Map();
    let lastEventType = "";
    let lastStopReason = "";
    let lastActivityMs = 0;
    let turnFinished = false;
    let waitingForInput = false;
    let permissionRequestId = "";
    let lastModel = "";
    let lastPromptTokens = 0;
    let lastCachedTokens = 0;
    let lastTokPerSec = null;
    let prevEventMs = 0;

    // 逐行解析 Claude JSONL 片段中的会话标题、模型名、提问与关联文件信息
    const scan = (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!obj || !belongsToHistory(obj, sessionId) || obj.isSidechain) continue;
        if (obj.type === "user" && isClaudeServiceRecord(obj)) continue;
        if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) cwd = normalizePath(obj.cwd);
        const curMs = parseTimestampMs(obj.timestamp);
        if (!turnFinished && obj.type === "control_request" && obj.request?.subtype === "can_use_tool") {
          waitingForInput = true;
          permissionRequestId = obj.request_id || "";
          lastActivityMs = curMs;
        } else if (permissionRequestId && obj.type === "control_response" &&
                   obj.response?.request_id === permissionRequestId) {
          waitingForInput = false;
          permissionRequestId = "";
          lastEventType = "progress";
          lastActivityMs = curMs;
        }
        if (obj.type === "user" || obj.type === "assistant" || obj.type === "progress") {
          if (obj.type === "user") {
            turnFinished = false;
            waitingForInput = false;
            permissionRequestId = "";
          }
          if (obj.type !== "progress" || !turnFinished) {
            lastEventType = obj.type;
            lastActivityMs = curMs;
          }
          if (obj.type === "assistant") {
            lastStopReason = String(obj.message?.stop_reason || "");
            const content = obj.message?.content;
            if (!lastStopReason && Array.isArray(content) && content.some(block => block?.type === "tool_use")) {
              lastStopReason = "tool_use";
            }
            waitingForInput = Array.isArray(content) && content.some(block =>
              block?.type === "tool_use" && (block.name === "AskUserQuestion" || block.name === "ExitPlanMode"));
            permissionRequestId = "";
            if (lastStopReason && lastStopReason !== "tool_use" && lastStopReason !== "pause_turn") {
              turnFinished = true;
              waitingForInput = false;
              queuedCount = 0;
            }
            if (typeof obj.message?.model === "string" && obj.message.model) {
              lastModel = obj.message.model;
            }
            const u = obj.message?.usage;
            if (u && typeof u === "object") {
              const cached = Number(u.cache_read_input_tokens) || 0;
              const ctx =
                (Number(u.input_tokens) || 0) +
                (Number(u.cache_creation_input_tokens) || 0) +
                cached;
              if (ctx > maxContextTokens) maxContextTokens = ctx;
              const outTok = Number(u.output_tokens) || 0;
              if (ctx > 0) {
                lastPromptTokens = ctx;
                lastCachedTokens = cached;
              }
              const rate = computeStepTokensPerSec(outTok, prevEventMs, curMs);
              if (rate !== null) lastTokPerSec = rate;
              const msgId = typeof obj.message?.id === "string" ? obj.message.id : "";
              if (msgId) {
                outputByMsgId.set(msgId, Math.max(outputByMsgId.get(msgId) || 0, outTok));
              } else {
                unkeyedOutputSum += outTok;
              }
            }
          } else if (obj.type === "user") {
            lastStopReason = "";
          }
        }
        if (curMs > 0) prevEventMs = curMs;
        if (obj.type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
          customTitle = obj.customTitle.trim();
        } else if (obj.type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
          aiTitle = obj.aiTitle.trim();
        } else if (obj.type === "agent-name" && typeof obj.agentName === "string" && obj.agentName.trim()) {
          agentNameTitle = obj.agentName.trim();
        } else if (obj.type === "summary" && typeof obj.summary === "string" && obj.summary.trim()) {
          summaryTitle = obj.summary.trim();
        } else if (obj.type === "queue-operation") {
          if (obj.operation === "enqueue" && String(obj.content || "").trim()) {
            queuedCount++;
            lastActivityMs = curMs;
          } else if (obj.operation === "remove" || obj.operation === "dequeue") {
            queuedCount = Math.max(0, queuedCount - 1);
          }
        } else if (obj.type === "user") {
          userMsgCount++;
          if (!firstUserTitle) {
            const compact = claudePromptText(obj.message?.content).replace(/\s+/g, " ").trim();
            if (
              compact &&
              !compact.startsWith("<command-") &&
              !compact.startsWith("<local-command") &&
              !compact.startsWith("<system-reminder")
            ) {
              firstUserTitle = compact;
            } else if (compact && !fallbackTitle) {
              fallbackTitle = compact;
            }
          }
        }
      }
    };

    scan(head);
    if (tail) scan(tail);

    if (
      userMsgCount <= 2 &&
      !customTitle &&
      !sidecarTitle &&
      firstUserTitle &&
      isClaudeHelperPrompt(firstUserTitle)
    ) {
      return this._fileCache.set(`meta:${filePath}`, sig, null);
    }

    const activityMs = Math.min(lastActivityMs || mtimeMs, mtimeMs);
    const ageMs = Date.now() - activityMs;
    let activityState = "";
    if (ageMs < Math.min(30 * 60 * 1000, os.uptime() * 1000)) {
      if (waitingForInput) {
        activityState = "needs_you";
      } else if (
        (lastEventType === "assistant" && lastStopReason === "tool_use") ||
        ((lastEventType === "user" || lastEventType === "progress") && ageMs < 90 * 1000) ||
        (queuedCount > 0 && ageMs < 2 * 60 * 1000)
      ) {
        activityState = "running";
      }
    }

    let outputTokensSum = unkeyedOutputSum;
    for (const v of outputByMsgId.values()) outputTokensSum += v;

    const ctxWindow = /1m/i.test(lastModel) ? 1000000 : 200000;
    const telemetry =
      lastPromptTokens > 0 || lastModel
        ? {
            model: lastModel || this.flagshipModel,
            cacheHitPct: lastPromptTokens > 0 ? (lastCachedTokens / lastPromptTokens) * 100 : null,
            contextUsedPct: lastPromptTokens > 0 ? (lastPromptTokens / ctxWindow) * 100 : null,
            tokensPerSec: lastTokPerSec,
          }
        : null;

    const chosen =
      customTitle ||
      sidecarTitle ||
      aiTitle ||
      agentNameTitle ||
      summaryTitle ||
      firstUserTitle ||
      fallbackTitle;
    const meta = {
      id: sessionId,
      title: cleanTitle(chosen, `Claude (${sessionId.slice(0, 8)})`),
      cwd,
      filePath,
      updatedAt: Math.floor(mtimeMs),
      tokensUsed: maxContextTokens + outputTokensSum,
      telemetry,
      activityState,
    };
    // 文件不变时也重新核对时间阈值，避免缓存把正在运行的状态永久保留。
    const thresholds = [90000, 120000, 30 * 60 * 1000];
    const nextThreshold = thresholds.find(ms => ageMs < ms);
    this._fileCache.set(`meta:${filePath}`, sig, {
      meta, recheckAt: nextThreshold ? activityMs + nextThreshold : Infinity,
    });
    return meta;
  }

  // 增量扫描 Claude 会话 JSONL 中的 `tool_use` 记录，提取该对话读写过的代码文件列表
  _extractSessionFiles(filePath, sessionId, projectPath, linkRevision = sessionFilesRemapSig(this._baseHome)) {
    const log = statToken(filePath);
    if (log === "0") return finalizeSessionFiles({ sessionKey: "claude:" + sessionId, projectPath, baseHome: this._baseHome });
    const scriptsDir = path.join(path.dirname(filePath), sessionId, "workflows", "scripts");
    const sig = `${log}|${statToken(scriptsDir)}|${linkRevision}|${projectPath || ""}`;
    const hit = this._fileCache.get(`files:${sessionId}`, sig);
    if (hit !== undefined) return hit;

    const fixedEdited = [];
    if (fs.existsSync(scriptsDir)) {
      try {
        for (const ent of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const full = path.join(scriptsDir, ent.name);
          if (!isNoiseFilePath(full, true) && isExistingFile(full)) fixedEdited.push(full);
        }
      } catch {}
    }

    // 增量扫描 Claude 会话 JSONL，持续对话时只读末尾追加字节
    // Incrementally index `tool_use` file touches from appended bytes only
    const indexed = this._jsonlIndex.scan(
      filePath,
      () => ({ edited: new Set(), read: new Set(), pending: new Map() }),
      (line, acc) => {
        if (line[0] !== "{" || !line.includes("tool_use")) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        const blocks = Array.isArray(obj?.message?.content) ? obj.message.content : null;
        if (!blocks || !belongsToHistory(obj, sessionId) || isClaudeServiceRecord(obj)) return;
        const role = obj.type || obj.message.role;
        for (const b of blocks) {
          if (!b || !isPublicHistoryPart(b)) continue;
          // 只提交成功的写入，后续失败重试不撤销同一文件先前的成功记录。
          if (b.type === "tool_result" && role === "user") {
            const target = acc.pending.get(b.tool_use_id);
            if (!target) continue;
            acc.pending.delete(b.tool_use_id);
            if (!failedToolBlock(b) && !obj.toolUseResult?.error) acc.edited.add(target);
            continue;
          }
          if ((role && role !== "assistant") || b.type !== "tool_use" || !b.input || failedToolBlock(b)) continue;
          const isWrite = CLAUDE_WRITE_TOOLS.has(b.name);
          const isRead = b.name === "Read";
          if (!isWrite && !isRead) continue;
          const p = normalizePath(b.input.file_path || b.input.notebook_path || b.input.path || "");
          if (!p || isNoiseFilePath(p, isWrite)) continue;
          if (isRead) acc.read.add(p);
          else if (b.id) acc.pending.set(b.id, p);
          else acc.edited.add(p); // 无工具 ID 的旧版日志只有调用记录。
        }
      }, sessionId
    );

    const files = finalizeSessionFiles({
      baseHome: this._baseHome,
      sessionKey: `claude:${sessionId}`,
      rawEdited: indexed.edited,
      rawRead: indexed.read,
      fixedEdited,
      projectPath,
    });
    return this._fileCache.set(`files:${sessionId}`, sig, files);
  }

  // 扫描 `~/.claude/projects/*/*.jsonl` 并过滤内部辅助记录与隐藏会话，返回项目与会话快照
  readStorage({ linkRevision = sessionFilesRemapSig(this._baseHome), limit = 50 }) {
    if (!fs.existsSync(this._projectsRoot)) return { projects: [], sessions: [] };

    let projDirs;
    try {
      projDirs = fs.readdirSync(this._projectsRoot, { withFileTypes: true });
    } catch {
      return { projects: [], sessions: [] };
    }

    const annMap = this._readAnnotationsMap();
    const nativeHiddenIds = this._readNativeHiddenSessionIds();
    const projects = [];
    const inferredHome = path.dirname(path.dirname(this._projectsRoot)) || HOME;
    const sessionById = new Map();

    for (const dirent of projDirs) {
      if (!dirent.isDirectory()) continue;
      const dirPath = path.join(this._projectsRoot, dirent.name);
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }

      const files = [];
      for (const f of entries) {
        if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
        const full = path.join(dirPath, f.name);
        try {
          const st = fs.statSync(full);
          if (st.size > 0) files.push({ full, mtimeMs: st.mtimeMs });
        } catch {}
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);

      // Claude 的存储目录名不能还原真实路径。每条会话只信任自己的 cwd，缺失时保持独立。
      const workspaces = new Map();
      for (const f of files.slice(0, limit)) {
        const m = this._extractSessionMeta(f.full);
        if (!m) continue;
        const ann = annMap[m.id] || {};
        if (ann.archived || nativeHiddenIds.has(m.id)) continue;
        const prevEntry = sessionById.get(m.id);
        if (prevEntry && (prevEntry.session.updatedAt || 0) >= (m.updatedAt || 0)) {
          continue;
        }
        if (prevEntry) {
          prevEntry.proj.sessions = prevEntry.proj.sessions.filter((s) => s.id !== m.id);
        }
        let proj = workspaces.get(m.cwd);
        if (!proj) {
          const standalone = !m.cwd || !path.isAbsolute(m.cwd) || isTooBroadDir(m.cwd, inferredHome) ||
            isStandaloneScratchDir(m.cwd, inferredHome, { explicitProject: true });
          proj = createProject({
            harness: this.id, rawId: dirent.name, updatedAt: m.updatedAt,
            name: standalone ? "Claude Sessions" : "",
            path: standalone ? "" : m.cwd, isVirtual: standalone,
          });
          proj.isWorkspaceOnly = true;
          workspaces.set(m.cwd, proj);
          projects.push(proj);
        }
        const session = createSession({
          id: m.id,
          harness: this.id,
          title: m.title,
          project: proj,
          folderPath: m.cwd,
          updatedAt: m.updatedAt,
          tokensUsed: m.tokensUsed || 0,
          telemetry: m.telemetry || null,
          activityState: m.activityState || "",
          pinned: Boolean(ann.pinned),
          canPin: true,
          canArchive: true,
          filePath: m.filePath,
          files: this._extractSessionFiles(m.filePath, m.id, m.cwd, linkRevision),
        });
        sessionById.set(m.id, { session, proj });
        proj.sessions.push(session);
      }
    }

    const nonEmptyProjects = projects.filter((p) => p.sessions.length > 0);
    const allSessions = Array.from(sessionById.values(), entry => entry.session);
    allSessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { projects: nonEmptyProjects, sessions: allSessions.slice(0, limit) };
  }

  // 查找本机可用的 `claude` 命令行二进制（含 `Anthropic.claude-code` 扩展内置原生二进制）
  resolveCliBinary(vscodeApi) {
    const binName = process.platform === "win32" ? "claude.exe" : "claude";
    const candidates = [
      path.join(HOME, ".local", "bin", "claude"),
      ...this._collectBundledCliCandidates(vscodeApi, "anthropic.claude-code-", [
        path.join("resources", "native-binary", binName),
      ]),
    ];
    return findBinary("claude", candidates);
  }

  // 组装在集成终端中启动或恢复指定 Claude Code 会话的程序路径及逐项参数
  buildTerminalCommand(cliBin, { sessionId, prompt } = {}) {
    const parts = [cliBin];
    if (sessionId) parts.push("--resume", sessionId);
    if (prompt) parts.push(prompt);
    return parts;
  }

  // 在右侧打开 Claude，保留中央编辑器的当前文档。
  async _ensureSidebarLocation(vscodeApi) {
    const claudeCfg = vscodeApi.workspace.getConfiguration("claudeCode");
    if (claudeCfg.get("preferredLocation") !== "sidebar") {
      try {
        await claudeCfg.update("preferredLocation", "sidebar", vscodeApi.ConfigurationTarget.Global);
      } catch {}
    }
  }

  // 新界面的历史面板由 Claude 管理。命令本身会聚焦侧聊，因此仅在用户打开 Claude 时调用。
  async _showConversation(vscodeApi) {
    if (vscodeApi.window?.state?.focused === false) return;
    const config = vscodeApi.workspace?.getConfiguration("claudeCode");
    // 原生插件会复用中央编辑器中已打开的会话，不能再把焦点切回另一条侧聊。
    const activeView = vscodeApi.window?.tabGroups?.activeTabGroup?.activeTab?.input?.viewType;
    if (activeView?.endsWith("claudeVSCodePanel") || config?.get("preferredLocation") === "panel") return;
    if (config?.inspect?.("newLook")?.globalValue === true) {
      if (await this._execCommand(vscodeApi, "claude-vscode.sideBar.hideHistory")) return;
      if (vscodeApi.window?.state?.focused === false) return;
    }
    await this._execCommand(vscodeApi, "claudeVSCodeSidebarSecondary.focus");
  }

  // 继续对话和预填内容走同一原生命令，始终按选中的会话 ID 定向。
  async _openConversation(vscodeApi, sessionId, prompt, canRestore) {
    const opened = await this._execCommand(
      vscodeApi, "claude-vscode.editor.open", sessionId, prompt, undefined, undefined, undefined,
      { programmatic: "honor-preferred-location" }
    );
    if (opened && (!canRestore || canRestore())) await this._showConversation(vscodeApi);
    return opened;
  }

  // 打开侧聊时直接显示对话，不使用“新建”清空已有输入或关闭历史。
  async launchInExtension(vscodeApi, { sessionId, isNew, canRestore } = {}) {
    if (!(await this._ensureExtensionActive(vscodeApi))) return false;
    // 自动恢复沿用用户的原生界面偏好，不改全局设置。
    if (!canRestore) await this._ensureSidebarLocation(vscodeApi);
    if (vscodeApi.window?.state?.focused === false || (canRestore && !canRestore())) return false;
    if (sessionId) return this._openConversation(vscodeApi, sessionId, undefined, canRestore);

    const exec = cmd => this._execCommand(vscodeApi, cmd);
    const opened = await exec("claude-vscode.sidebar.open") ||
      await exec("claudeVSCodeSidebarSecondary.focus") || await exec("claudeVSCodeSidebar.focus");
    if (!opened || vscodeApi.window?.state?.focused === false) return false;
    if (isNew && !await exec("claude-vscode.newConversation")) return false;
    await this._showConversation(vscodeApi);
    return true;
  }

  // 调用 `claude -p --output-format json` 执行单轮后台对话（支持 `--resume` 续聊已有会话，并严格遵守取消信号与截止时间）
  _runClaudePrintTurn(
    cli,
    {
      prompt,
      cwd,
      sessionId = "",
      deepReadTitle = "",
      allowWorkspaceWrite = false,
      strictResultEnvelope = false,
      deadline = 0,
      signal = null,
    }
  ) {
    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        accepted: false,
        dispatched: false,
        aborted: true,
        error: "Claude send cancelled before spawn",
      });
    }
    const hasDeadline = Number.isFinite(deadline) && deadline > 0;
    const remainingMs = hasDeadline ? deadline - Date.now() : 150000;
    if (hasDeadline && remainingMs <= 0) {
      return Promise.resolve({
        ok: false,
        accepted: false,
        dispatched: false,
        timedOut: true,
        error: "Claude send deadline expired before spawn",
      });
    }
    const timeoutMs = hasDeadline ? Math.min(150000, Math.max(50, remainingMs)) : 150000;

    return new Promise((resolve) => {
      const permMode = allowWorkspaceWrite ? "acceptEdits" : "plan";
      const args = ["-p", "--output-format", "json", "--permission-mode", permMode];
      if (sessionId) {
        args.push("--resume", sessionId);
      } else if (deepReadTitle) {
        args.push("--name", deepReadTitle);
      }

      const child = spawnCliProcess(cli, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this._activeChildren.add(child);
      child.once("close", () => this._activeChildren.delete(child));
      child.stderr.resume();
      child.stdout.setEncoding("utf8");

      let stdout = "";
      let settled = false;
      let promptWritten = false;
      const onAbort = () => {
        terminateOwnedChild(child);
        finish({
          ok: false,
          accepted: promptWritten ? null : false,
          uncertain: promptWritten,
          dispatched: promptWritten,
          aborted: true,
          error: "Claude turn cancelled while running",
        });
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      // 单次收口结束新会话落盘监听，清理超时与中止监听并返回结果
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(val);
      };

      const timer = setTimeout(() => {
        terminateOwnedChild(child);
        finish({
          ok: false,
          accepted: promptWritten ? null : false,
          uncertain: promptWritten,
          dispatched: promptWritten,
          timedOut: true,
          error: "Claude turn timed out",
        });
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stdin.on("error", () => { terminateOwnedChild(child); finish({ ok: false, dispatched: false }); });
      child.on("error", () => finish({ ok: false, dispatched: false }));
      child.on("close", (code) => {
        const trimmed = stdout.trim();
        let parsed = null;
        if (trimmed) {
          const nonEmptyLines = trimmed
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const lastLine = nonEmptyLines.at(-1) || "";
          // 仅解析完整终态的最后一条非空 JSON 记录，绝不越过截断的尾行回退到前面的 init 行
          if (lastLine.startsWith("{")) {
            try {
              parsed = JSON.parse(lastLine);
            } catch {
              parsed = null;
            }
          }
        }
        const sid = typeof parsed?.session_id === "string" ? parsed.session_id.trim() : "";
        const subtype = String(parsed?.subtype || "").trim().toLowerCase();
        const isTerminalResult =
          Boolean(parsed) &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          (strictResultEnvelope ? parsed.type === "result" : parsed.type === undefined || parsed.type === "result") &&
          subtype !== "init" &&
          String(parsed.event || "").toLowerCase() !== "init";
        const hasExplicitError =
          parsed?.is_error === true ||
          subtype.startsWith("error") ||
          Boolean(parsed?.error) ||
          (Array.isArray(parsed?.errors) && parsed.errors.length > 0);
        if (code === 0 && isTerminalResult && !hasExplicitError && sid) {
          finish({ ok: true, sessionId: sid });
        } else if (isTerminalResult && hasExplicitError) {
          finish({
            ok: false,
            accepted: false,
            dispatched: true,
            error:
              parsed?.result ||
              (Array.isArray(parsed?.errors) && parsed.errors[0]) ||
              "Claude CLI reported an error",
          });
        } else {
          // 进程已接收输入但终态回执缺失、缺 type=result、仅含 init 行或尾行截断，绝不按成功或未发出处理，防止重投
          finish({
            ok: false,
            accepted: promptWritten ? null : false,
            uncertain: promptWritten,
            dispatched: promptWritten,
            error: parsed?.result || "Claude final result envelope missing or corrupted; do not retry automatically",
          });
        }
      });

      try {
        child.stdin.write(prompt + "\n");
        promptWritten = true;
        child.stdin.end();
      } catch {
        finish({ ok: false, dispatched: false });
      }
    });
  }

  // 优先交给 CLI 续聊。前台可回退到同一会话的草稿，后台任务只接受真实执行结果。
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
      deadline = 0,
      signal = null,
      onSessionCreated,
    } = {}
  ) {
    if (signal?.aborted) {
      return taskDispatch
        ? { ok: false, accepted: false, dispatched: false, aborted: true, error: "Claude send cancelled before dispatch" }
        : false;
    }
    if (Number.isFinite(deadline) && deadline > 0 && Date.now() >= deadline) {
      return taskDispatch
        ? { ok: false, accepted: false, dispatched: false, timedOut: true, error: "Claude send deadline expired before dispatch" }
        : false;
    }
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    if (!prompt || !(await this._ensureExtensionActive(vscodeApi))) return taskDispatch ? { ok: false, dispatched: false } : false;
    if (signal?.aborted) {
      return taskDispatch
        ? { ok: false, accepted: false, dispatched: false, aborted: true, error: "Claude send cancelled after activation" }
        : false;
    }
    if (Number.isFinite(deadline) && deadline > 0 && Date.now() >= deadline) {
      return taskDispatch
        ? { ok: false, accepted: false, dispatched: false, timedOut: true, error: "Claude send deadline expired after activation" }
        : false;
    }

    const inferredHome = path.dirname(path.dirname(this._projectsRoot)) || HOME;
    let resolvedCwd =
      projectPath && fs.existsSync(projectPath) && fs.statSync(projectPath).isDirectory()
        ? projectPath
        : "";
    if (!resolvedCwd && sessionId) {
      const existingFile = this._findAllSessionFiles(sessionId)[0] || "";
      if (existingFile && fs.existsSync(existingFile)) {
        try {
          const slice = readFileHeadTailUtf8(existingFile, 8192, 0);
          for (const line of String(slice?.head || "").split(/\r?\n/)) {
            if (!line.includes('"cwd"')) continue;
            const parsed = JSON.parse(line);
            if (
              parsed?.cwd &&
              fs.existsSync(parsed.cwd) &&
              fs.statSync(parsed.cwd).isDirectory()
            ) {
              resolvedCwd = parsed.cwd;
              break;
            }
          }
        } catch {}
      }
    }
    const validCwd = resolvedCwd || ensureStandaloneWorkspaceDir(inferredHome);

    const cli = this.resolveCliBinary(vscodeApi);
    if (cli) {
      let runRes = await this._runClaudePrintTurn(cli, {
        prompt,
        cwd: validCwd,
        sessionId,
        deepReadTitle: targetTitle,
        allowWorkspaceWrite,
        strictResultEnvelope: Boolean(taskDispatch),
        deadline,
        signal,
      });
      let reused = Boolean(sessionId && runRes.ok);

      // 会话被占用时仍保留原 ID。仅在会话文件已消失时尝试同名新会话。
      if (
        !taskDispatch &&
        !runRes.ok &&
        !runRes.aborted &&
        !runRes.timedOut &&
        sessionId &&
        !this.hasSessionOnDisk(sessionId) &&
        !String(runRes.error || "").toLowerCase().includes("not logged in")
      ) {
        runRes = await this._runClaudePrintTurn(cli, {
          prompt,
          cwd: validCwd,
          sessionId: "",
          deepReadTitle: targetTitle,
          allowWorkspaceWrite,
          deadline,
          signal,
        });
        reused = false;
      }

      if (runRes.ok && runRes.sessionId) {
        if (taskDispatch && sessionId && runRes.sessionId !== sessionId) {
          return {
            ok: false,
            accepted: false,
            error: `Claude CLI answered on unexpected session ${runRes.sessionId} instead of ${sessionId}`,
          };
        }
        if (targetTitle) {
          try {
            await this.renameSession(vscodeApi, { sessionId: runRes.sessionId, newTitle: targetTitle });
          } catch {}
        }
        this.invalidateCache();
        if (typeof onSessionCreated === "function") {
          try {
            onSessionCreated(runRes.sessionId);
          } catch {}
        }
        // 后台任务和失焦后才返回的结果只更新数据，不切换用户正在看的会话。
        if (!taskDispatch && vscodeApi.window?.state?.focused !== false) {
          await this.launchInExtension(vscodeApi, { sessionId: runRes.sessionId });
        }
        return { ok: true, ...(taskDispatch ? { accepted: true } : {}), sessionId: runRes.sessionId, reused, via: "extension" };
      }
      if (taskDispatch) {
        return {
          ok: false,
          accepted: runRes.uncertain ? null : false,
          ...(runRes.dispatched !== undefined ? { dispatched: runRes.dispatched } : {}),
          ...(runRes.uncertain ? { uncertain: true } : {}),
          ...(runRes.timedOut ? { timedOut: true } : {}),
          ...(runRes.aborted ? { aborted: true } : {}),
          error: runRes.error || "Claude CLI did not confirm task delivery.",
        };
      }
    }

    // 只有前台操作才可回退到预填。后台任务需要真实投递回执。
    if (taskDispatch) return { ok: false, dispatched: false };
    if (vscodeApi.window?.state?.focused === false) return false;
    try {
      await this._ensureSidebarLocation(vscodeApi);
      if (vscodeApi.window?.state?.focused === false) return false;
      if (sessionId) {
        if (!await this._openConversation(vscodeApi, sessionId, prompt)) return false;
        return { ok: true, sessionId, reused: true, via: "prefill" };
      }

      this.invalidateCache();
      const beforeIds = new Set(this.readStorage({ limit: 100 }).sessions.map((s) => s.id));
      if (!await this._execCommand(vscodeApi, "claude-vscode.sidebar.open", { prompt })) return false;
      await this._showConversation(vscodeApi);
      this._scheduleTerminalSessionAdoption(vscodeApi, beforeIds, targetTitle, onSessionCreated);
      return { ok: true, sessionId: "", reused: false, via: "prefill" };
    } catch {
      return false;
    }
  }

  // 根据会话 ID（及经过归属严格校验的可选提示路径）在 `~/.claude/projects` 下定位主 `.jsonl` 日志文件
  _findSessionFile(sessionId, hintPath) {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return "";
    if (hintPath && typeof hintPath === "string") {
      const resolved = path.resolve(hintPath);
      if (
        isStrictSubpath(this._projectsRoot, resolved) &&
        path.basename(resolved) === `${cleanId}.jsonl` &&
        isExistingFile(resolved)
      ) {
        return resolved;
      }
    }
    if (!fs.existsSync(this._projectsRoot)) return "";
    try {
      for (const d of fs.readdirSync(this._projectsRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const candidate = path.join(this._projectsRoot, d.name, `${cleanId}.jsonl`);
        if (isStrictSubpath(this._projectsRoot, candidate) && fs.existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {}
    return "";
  }

  // 查找所有项目桶下同会话 ID 的全部 `.jsonl` 文件路径（用于跨桶同步重命名或彻底删除）
  _findAllSessionFiles(sessionId, hintFilePath = "") {
    const cleanId = String(sessionId || "").trim();
    if (!isSafeSessionId(cleanId)) return [];
    const found = new Set();
    const primary = this._findSessionFile(cleanId, hintFilePath);
    if (primary) found.add(primary);
    if (fs.existsSync(this._projectsRoot)) {
      const root = path.resolve(this._projectsRoot);
      try {
        for (const d of fs.readdirSync(this._projectsRoot, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const candidate = path.resolve(root, d.name, `${cleanId}.jsonl`);
          if (candidate.startsWith(root + path.sep) && fs.existsSync(candidate)) {
            found.add(candidate);
          }
        }
      } catch {}
    }
    return Array.from(found);
  }

  // 重命名 Claude Code 会话标题（按原生协议追加 `custom-title` 事件并写 `custom-title.json`）
  async renameSession(_vscodeApi, { sessionId, newTitle, filePath }) {
    const targets = this._findAllSessionFiles(sessionId, filePath);
    if (targets.length === 0) {
      return { ok: false, error: `Claude Code session file not found (${sessionId})` };
    }
    try {
      // 遵循 Claude Code 原生协议：向所有同 ID .jsonl 尾部追加 custom-title 事件，并主动创建/同步同名目录的 custom-title.json
      // Match Claude Code's native format: append custom-title event to .jsonl(s) and ensure <sidecarDir>/custom-title.json exists
      const recordLine = JSON.stringify({ type: "custom-title", sessionId, customTitle: newTitle }) + "\n";
      const sidecarJson =
        JSON.stringify({ customTitle: newTitle, by: "user", at: new Date().toISOString() }, null, 2) + "\n";
      for (const target of targets) {
        fs.appendFileSync(target, recordLine, "utf8");
        const sidecarDir = path.join(path.dirname(target), sessionId);
        fs.mkdirSync(sidecarDir, { recursive: true });
        fs.writeFileSync(path.join(sidecarDir, "custom-title.json"), sidecarJson, "utf8");
      }
      this.invalidateCache();
      return { ok: true, via: "claude-jsonl" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 零侵入持久化 Claude Code 会话的置顶与归档标记（存放于 ~/.multi-harness-hub/claude-annotations.json，不污染原生 .jsonl）
  // Zero-pollution persistence for Claude Code pin & archive states under ~/.multi-harness-hub/claude-annotations.json
  _readAnnotationsMap() {
    if (!fs.existsSync(this._annotationsPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this._annotationsPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  // 跨进程加锁原子更新或清除指定 Claude 会话在本地 `claude-annotations.json` 中的置顶/归档标记
  _updateAnnotation(sessionId, patch) {
    try {
      withFileLockSync(this._annotationsPath, () => {
        const map = this._readAnnotationsMap();
        if (patch === null) {
          delete map[sessionId];
        } else {
          map[sessionId] = { ...(map[sessionId] || {}), ...patch, updatedAt: Date.now() };
        }
        atomicWriteTextSync(this._annotationsPath, JSON.stringify(map, null, 2) + "\n");
      });
      this.invalidateCache();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 切换 Claude Code 会话的置顶状态
  async togglePinSession(_vscodeApi, { sessionId, pinned }) {
    if (!sessionId) return { ok: false, error: "Invalid Claude Code session ID" };
    return this._updateAnnotation(sessionId, { pinned: Boolean(pinned) });
  }

  // 将 Claude Code 会话标记为已归档隐藏
  async archiveSession(_vscodeApi, { sessionId }) {
    if (!sessionId) return { ok: false, error: "Invalid Claude Code session ID" };
    return this._updateAnnotation(sessionId, { archived: true });
  }

  // 永久删除 Claude Code 会话（若当前右侧面板正打开该会话则先切走，再把日志文件与附属目录移入废纸篓）
  async deleteSession(vscodeApi, { sessionId, filePath }) {
    const targets = this._findAllSessionFiles(sessionId, filePath);
    if (targets.length === 0) {
      return { ok: false, error: `Claude Code session file not found (${sessionId})` };
    }
    try {
      // 若右侧 Claude Code 面板当前正打开待删会话，先切走释放 `mayBeOpen(id)` 引用，确保重载后列表立即移除该条对话
      // Navigate Claude Side Chat away if the deleted session is currently open so `dropGoneSessions()` purges it immediately
      const ext = vscodeApi?.extensions?.getExtension?.(this.extensionId);
      if (ext?.isActive) {
        const focused = this.detectFocusedSession({
          storageDbPath: this._vscodeWorkspaceStateDbPath,
          globalStorageDbPath: this._resolveVscodeGlobalStateDbPath(),
        });
        if (!focused.sessionId || focused.sessionId === sessionId) {
          await this._execCommand(vscodeApi, "claude-vscode.newConversation");
        }
      }
      for (const target of targets) {
        await removePathWithTrash(vscodeApi, target);
        const sidecarDir = path.join(path.dirname(target), sessionId);
        if (fs.existsSync(sidecarDir)) {
          await removePathWithTrash(vscodeApi, sidecarDir);
        }
      }
      this._updateAnnotation(sessionId, null);
      this.invalidateCache();
      return { ok: true, via: "claude-trash" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 同一编码目录可包含多个项目。只移除归属明确的会话和同名附属目录，保留共享记忆及未知文件。
  async deleteProject(vscodeApi, { rawId, projectPath = "", keepSessionIds = [], deleteSessionIds }) {
    const cleanRaw = String(rawId || "").trim();
    if (
      !cleanRaw ||
      cleanRaw === "." ||
      cleanRaw === ".." ||
      cleanRaw.includes("/") ||
      cleanRaw.includes("\\")
    ) {
      return { ok: false, error: "Invalid Claude Code project ID" };
    }
    const root = path.resolve(this._projectsRoot);
    const dir = path.resolve(root, cleanRaw);
    if (!dir.startsWith(root + path.sep)) {
      return { ok: false, error: "Invalid Claude Code project directory path" };
    }
    if (!fs.existsSync(dir)) return { ok: false, error: "Claude Code project directory not found" };
    const keepSet = new Set((Array.isArray(keepSessionIds) ? keepSessionIds : []).filter(Boolean));
    const explicitDeleteSet = Array.isArray(deleteSessionIds)
      ? new Set(deleteSessionIds.filter(Boolean))
      : null;
    const normTargetProj = normalizePath(projectPath);
    if (!normTargetProj && !explicitDeleteSet) {
      return { ok: false, error: "Claude Code project requires a directory or selected sessions" };
    }
    try {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory()) return { ok: false, error: "Invalid Claude Code project directory" };
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const selected = new Set();
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith(".jsonl") || ent.name.startsWith("agent-")) continue;
        const sid = ent.name.slice(0, -6);
        if (keepSet.has(sid) || (explicitDeleteSet && !explicitDeleteSet.has(sid))) continue;
        if (normTargetProj) {
          const meta = this._extractSessionMeta(path.join(dir, ent.name));
          if (normalizePath(meta?.cwd || "") !== normTargetProj) continue;
        }
        selected.add(sid);
      }
      for (const ent of entries) {
        const log = ent.isFile() && ent.name.endsWith(".jsonl") && selected.has(ent.name.slice(0, -6));
        const sidecar = ent.isDirectory() && ent.name !== "memory" && selected.has(ent.name);
        if (log || sidecar) await removePathWithTrash(vscodeApi, path.join(dir, ent.name));
      }
      this.invalidateCache();
      return { ok: true, preservedRehomed: entries.some(ent =>
        ent.name.endsWith(".jsonl") && !selected.has(ent.name.slice(0, -6))) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 按原生 ID 查询可接续的 Claude 会话（绕过最近列表分页上限）
  findHandoffThread(id) {
    const found = this.findHistoryThread(id, { includeArchived: false });
    if (!found) return null;
    const baseHome = path.dirname(path.dirname(this._projectsRoot));
    const override = readProjectTopology(baseHome).sessionOverrides?.[`${this.id}:${id}`];
    const projectPath = normalizePath(override?.projectPath || found.projectPath || "");
    return projectPath ? { id: found.id, harness: this.id, title: found.title || id, projectPath } : null;
  }

  // 按原生 ID 跨项目桶寻找可读的主会话日志，不受列表展示上限影响。
  findHistoryThread(id, { includeArchived = false } = {}) {
    if (!includeArchived && !this.hasSessionOnDisk(id)) return null;
    const baseHome = path.dirname(path.dirname(this._projectsRoot));
    const filePath = resolvePublicHistoryPath({ harness: this.id, id }, baseHome);
    if (!filePath) return null;
    const meta = this._extractSessionMeta(filePath);
    return { harness: this.id, id, title: meta?.title || id, projectPath: meta?.cwd || "", updatedAt: meta?.updatedAt || 0, filePath };
  }

  // 实时识别右侧 Claude Code Side Chat 当前活跃会话：
  // 优先读取窗口级 `state.vscdb` 中的 `sidebarChatSession` 与侧栏 `webviewState.sessionID`（退回开始页或新建空白对话时清空为 `isHomeScreen: true`），
  // 未能确认当前窗口侧栏状态时保留未知。
  detectFocusedSession({ storageDbPath = "", validSessionIds = null } = {}) {
    const unknown = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    if (!storageDbPath || !fs.existsSync(storageDbPath)) return unknown;
    if (!this._lastVscdbClaudeByDb) this._lastVscdbClaudeByDb = new Map();
    const allowSet = toIdAllowSet(validSessionIds);
    try {
      const rows = querySqliteRows(storageDbPath,
        "SELECT key, value FROM ItemTable WHERE key IN ('Anthropic.claude-code', 'memento/webviewView.claudeVSCodeSidebarSecondary', 'memento/webviewView.claudeVSCodeSidebar')"
      );
      const state = JSON.parse(rows.find(r => r.key === "Anthropic.claude-code")?.value || "{}");
      const prev = this._lastVscdbClaudeByDb.get(storageDbPath);
      let id;
      let at = 0;
      if (Object.hasOwn(state, "sidebarChatSession")) {
        id = state.sidebarChatSession || "";
      } else if (prev?.source === "sidebar" && Array.isArray(state.panelTabSessions)) {
        id = "";
      } else {
        const ids = new Set();
        for (const row of rows.filter(r => r.key.startsWith("memento/"))) {
          const outer = JSON.parse(row.value);
          const view = typeof outer.webviewState === "string" ? JSON.parse(outer.webviewState) : outer.webviewState;
          if (typeof view?.sessionID === "string") ids.add(view.sessionID.trim());
        }
        if (ids.size > 1) return unknown;
        if (ids.size === 1) id = [...ids][0];
        else if (!Array.isArray(state.panelTabSessions)) {
          const activation = String(state.lastActivationSessionId || "").match(/^([a-f0-9-]{36})(\d{13})$/i);
          if (activation) {
            id = activation[1];
            at = Number(activation[2]);
          }
        }
      }
      if (typeof id !== "string") return unknown;
      if (id && allowSet && !allowSet.has(id) && !this.hasSessionOnDisk(id)) return unknown;
      const changedAt = prev?.id === id ? prev.changedAt : prev ? Date.now() : at;
      const source = Object.hasOwn(state, "sidebarChatSession") || id === "" ? "sidebar" : "other";
      this._lastVscdbClaudeByDb.set(storageDbPath, { id, changedAt, source });
      return { sessionId: id, focusedAt: changedAt, isHomeScreen: !id };
    } catch {
      return unknown;
    }
  }

  // 执行零落盘、零污染的临时旁路问答（`claude -p --no-session-persistence`），不写入 `~/.claude/projects` 会话记录
  // Execute a zero-persistence ephemeral `/side` question via `claude -p --no-session-persistence`
  async runEphemeralSideQuestion(vscodeApi, { prompt, contextText = "", cwd = "" } = {}) {
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return { ok: false, error: "Claude CLI binary not found" };
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, error: "Empty side question" };

    const fullPrompt = this._buildEphemeralSidePrompt(cleanPrompt, contextText);

    const env = { ...process.env, MHH_EPHEMERAL_SIDE: "1" };
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    const result = await execFileAsync(cli, ["-p", "--output-format", "json", "--no-session-persistence", "--tools", "Read,Grep,Glob"], 75000, {
      env, input: fullPrompt, cwd: cwd && fs.existsSync(cwd) ? cwd : undefined, children: this._activeChildren,
    });
    if (!result.ok) return peerReviewFailure("Claude", result, 75);
    try {
      const final = JSON.parse(result.stdout);
      if (final.type === "result" && !final.is_error && final.subtype === "success" &&
          typeof final.result === "string" && final.result.trim()) {
        return { ok: true, answer: final.result.trim() };
      }
    } catch { /* CLI 进度输出不能当作最终答复。 */ }
    return peerReviewFailure("Claude", result, 75);
  }
}

module.exports = { ClaudeProvider };
