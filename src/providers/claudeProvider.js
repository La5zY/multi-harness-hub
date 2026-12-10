/**
 * Anthropic Claude Code 适配器
 * Anthropic Claude Code harness adapter (JSONL head/tail titles + custom-title.json + claude CLI).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { BaseProvider } = require("./baseProvider");
const {
  HOME,
  normalizePath,
  parseTimestampMs,
  cleanTitle,
  computeStepTokensPerSec,
  isExistingFile,
  isOpenableFolder,
  isStandaloneScratchDir,
  ensureStandaloneWorkspaceDir,
  isTooBroadDir,
  isNoiseFilePath,
  createProject,
  createSession,
  isPidAlive,
  toIdAllowSet,
  removePathWithTrash,
  isSafeSessionId,
  isStrictSubpath,
  withFileLockSync,
  atomicWriteTextSync,
} = require("../core/types");
const { statToken, statDirFilesToken, readFileHeadTailUtf8 } = require("../core/cache");
const { findBinary, shellQuote } = require("../core/process");
const { querySqliteRows } = require("../core/sqlite");
const { sessionFilesRemapSig, finalizeSessionFiles } = require("../core/fileTreeSync");

const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
// 过滤 Claude 内部用于自动生成标题或语音整理的一次性辅助短记录，避免出现在用户会话列表里
const INTERNAL_HELPER_PREFIXES = [
  "Name this chat from the user's first request.",
  "Clean up text someone dictated by voice.",
];

class ClaudeProvider extends BaseProvider {
  // 初始化 Claude Code 提供器，绑定 `~/.claude/projects` 会话目录、存活进程目录与本地置顶/归档注释表
  constructor() {
    super({
      id: "claude",
      name: "Claude Code",
      shortName: "Claude",
      extensionId: "Anthropic.claude-code",
      flagshipModel: "Claude Fable 5.2",
      models: [{ id: "claude-fable-5-2", label: "Claude Fable 5.2" }],
      desktopAppPaths: ["/Applications/Claude.app"],
    });
    this._projectsRoot = path.join(HOME, ".claude", "projects");
    this._liveSessionsDir = path.join(HOME, ".claude", "sessions");
    this._annotationsPath = path.join(HOME, ".multi-harness-hub", "claude-annotations.json");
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
    const candidates = [];
    if (process.platform === "darwin") {
      candidates.push(
        path.join(HOME, "Library", "Application Support", "Code", "User", "globalStorage", "state.vscdb"),
        path.join(HOME, "Library", "Application Support", "Code - Insiders", "User", "globalStorage", "state.vscdb")
      );
    } else if (process.platform === "win32") {
      const appData = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
      candidates.push(
        path.join(appData, "Code", "User", "globalStorage", "state.vscdb"),
        path.join(appData, "Code - Insiders", "User", "globalStorage", "state.vscdb")
      );
    } else {
      const xdg = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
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
            const content = obj.message?.content;
            let txt = "";
            if (typeof content === "string") {
              txt = content;
            } else if (Array.isArray(content)) {
              txt = content
                .filter((b) => b?.type === "text" && typeof b.text === "string")
                .map((b) => b.text)
                .join(" ");
            }
            const compact = txt.replace(/\s+/g, " ").trim();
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
      INTERNAL_HELPER_PREFIXES.some((pfx) => firstUserTitle.startsWith(pfx))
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
  _extractSessionFiles(filePath, sessionId, projectPath) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const scriptsDir = path.join(path.dirname(filePath), sessionId, "workflows", "scripts");
    const sig = `${statToken(filePath)}|${statToken(scriptsDir)}|${sessionFilesRemapSig()}|${projectPath || ""}`;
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
      () => ({ edited: new Set(), read: new Set() }),
      (line, acc) => {
        if (line[0] !== "{" || !line.includes("tool_use")) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        const blocks = Array.isArray(obj?.message?.content) ? obj.message.content : null;
        if (!blocks) return;
        for (const b of blocks) {
          if (!b || b.type !== "tool_use" || !b.input) continue;
          const isWrite = CLAUDE_WRITE_TOOLS.has(b.name);
          const isRead = b.name === "Read";
          if (!isWrite && !isRead) continue;
          const p = normalizePath(b.input.file_path || b.input.notebook_path || b.input.path || "");
          if (!p || isNoiseFilePath(p, isWrite)) continue;
          if (isWrite) acc.edited.add(p);
          else acc.read.add(p);
        }
      }
    );

    const files = finalizeSessionFiles({
      sessionKey: `claude:${sessionId}`,
      rawEdited: indexed.edited,
      rawRead: indexed.read,
      fixedEdited,
      projectPath,
    });
    return this._fileCache.set(`files:${sessionId}`, sig, files);
  }

  // 扫描 `~/.claude/projects/*/*.jsonl` 并过滤内部辅助记录与隐藏会话，返回项目与会话快照
  readStorage({ limit = 50 }) {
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
    const allSessions = [];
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

      let resolvedCwd = "";
      const metas = [];
      for (const f of files.slice(0, limit)) {
        const meta = this._extractSessionMeta(f.full);
        if (!meta) continue;
        if (!resolvedCwd && meta.cwd) resolvedCwd = meta.cwd;
        metas.push(meta);
      }

      if (!resolvedCwd) {
        const guess = "/" + dirent.name.replace(/^-/, "").replace(/-/g, "/");
        if (isOpenableFolder(guess)) resolvedCwd = guess;
      }

      let dirMtime = 0;
      try {
        dirMtime = Math.floor(fs.statSync(dirPath).mtimeMs || 0);
      } catch {}

      // Claude 按工作目录在 ~/.claude/projects/<slug> 下存会话：
      // 1) 若目录下没有任何有效会话（比如只生成过空目录或记忆镜像），直接跳过，避免冒出 0 会话幽灵项目；
      // 2) 若只是在个人主目录、桌面/文档等宽泛目录、临时目录或独立对话中立目录发起的普通对话，一律归入独立对话（CONVERSATIONS），绝不套项目壳。
      const inferredHome = path.dirname(path.dirname(this._projectsRoot)) || HOME;
      const isBareGlobalDir =
        !resolvedCwd ||
        isStandaloneScratchDir(resolvedCwd, inferredHome) ||
        isTooBroadDir(resolvedCwd, inferredHome);

      const proj = createProject({
        harness: this.id,
        rawId: dirent.name,
        name: isBareGlobalDir ? "Claude Sessions" : "",
        path: isBareGlobalDir ? "" : resolvedCwd,
        isVirtual: isBareGlobalDir,
        updatedAt: metas[0] ? metas[0].updatedAt : dirMtime,
      });

      for (const m of metas) {
        const ann = annMap[m.id] || {};
        if (ann.archived || nativeHiddenIds.has(m.id)) continue;
        const prevEntry = sessionById.get(m.id);
        if (prevEntry && (prevEntry.session.updatedAt || 0) >= (m.updatedAt || 0)) {
          continue;
        }
        if (prevEntry) {
          prevEntry.proj.sessions = prevEntry.proj.sessions.filter((s) => s.id !== m.id);
          const prevIdx = allSessions.findIndex((s) => s.id === m.id);
          if (prevIdx >= 0) allSessions.splice(prevIdx, 1);
        }
        const effectivePath = m.cwd || resolvedCwd;
        const session = createSession({
          id: m.id,
          harness: this.id,
          title: m.title,
          project: proj,
          folderPath: effectivePath,
          updatedAt: m.updatedAt,
          tokensUsed: m.tokensUsed || 0,
          telemetry: m.telemetry || null,
          activityState: m.activityState || "",
          pinned: Boolean(ann.pinned),
          canPin: true,
          canArchive: true,
          filePath: m.filePath,
          files: this._extractSessionFiles(m.filePath, m.id, effectivePath),
        });
        sessionById.set(m.id, { session, proj });
        proj.sessions.push(session);
        allSessions.push(session);
      }

      if (proj.sessions.length > 0) {
        projects.push(proj);
      }
    }

    const nonEmptyProjects = projects.filter((p) => p.sessions.length > 0);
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

  // 组装在集成终端中启动或恢复指定 Claude Code 会话的命令行字符串
  buildTerminalCommand(cliBin, { sessionId, prompt } = {}) {
    const parts = [shellQuote(cliBin)];
    if (sessionId) parts.push("--resume", shellQuote(sessionId));
    if (prompt) parts.push(shellQuote(prompt));
    return parts.join(" ");
  }

  // 始终把 Claude Code 固定在右侧边栏，不抢占中间的代码主编辑区
  // Keep Claude Code docked in the right sidebar so the center editor stays dedicated to code
  async _ensureSidebarLocation(vscodeApi) {
    const claudeCfg = vscodeApi.workspace.getConfiguration("claudeCode");
    if (claudeCfg.get("preferredLocation") !== "sidebar") {
      try {
        await claudeCfg.update("preferredLocation", "sidebar", vscodeApi.ConfigurationTarget.Global);
      } catch {}
    }
  }

  // 在 VS Code 右侧边栏打开 Claude Code 面板，并按需定位到指定历史会话或新建空白对话
  async launchInExtension(vscodeApi, { sessionId, isNew } = {}) {
    if (!(await this._ensureExtensionActive(vscodeApi))) return false;
    await this._ensureSidebarLocation(vscodeApi);
    // 封装针对当前 VS Code 实例的安全命令调用简写
    const exec = (cmd, ...args) => this._execCommand(vscodeApi, cmd, ...args);

    // 依次尝试新版与旧版命令唤醒并聚焦右侧 Claude Code 侧边栏视图
    const focusClaudeSidebar = async () => {
      let ok = false;
      if (await exec("claude-vscode.sidebar.open")) ok = true;
      if (await exec("claudeVSCodeSidebarSecondary.focus")) ok = true;
      if (!ok && (await exec("claudeVSCodeSidebar.focus"))) ok = true;
      return ok;
    };

    if (sessionId) {
      const ok = await exec(
        "claude-vscode.editor.open",
        sessionId,
        undefined,
        undefined,
        undefined,
        undefined,
        { programmatic: "honor-preferred-location" }
      );
      if (ok) await exec("claudeVSCodeSidebarSecondary.focus");
      else await focusClaudeSidebar();
      return true;
    }
    if (isNew) {
      await focusClaudeSidebar();
      await exec("claude-vscode.newConversation");
      return true;
    }
    return focusClaudeSidebar();
  }

  // 调用 `claude -p --output-format json` 执行单轮后台对话（支持 `--resume` 续聊已有会话）
  _runClaudePrintTurn(cli, { prompt, cwd, sessionId = "", deepReadTitle = "", allowWorkspaceWrite = false }) {
    return new Promise((resolve) => {
      const permMode = allowWorkspaceWrite ? "acceptEdits" : "plan";
      const args = ["-p", "--output-format", "json", "--permission-mode", permMode];
      if (sessionId) {
        args.push("--resume", sessionId);
      } else if (deepReadTitle) {
        args.push("--name", deepReadTitle);
      }

      const child = spawn(cli, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this._activeChildren.add(child);

      let stdout = "";
      let settled = false;
      // 单次收口结束新会话落盘监听，清理超时与轮询定时器并返回新会话 ID
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._activeChildren.delete(child);
        resolve(val);
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        finish({ ok: false, timedOut: true });
      }, 150000);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.on("error", () => finish({ ok: false }));
      child.on("close", (code) => {
        const trimmed = stdout.trim();
        let parsed = null;
        if (trimmed) {
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            const lines = trimmed.split(/\r?\n/).reverse();
            for (const line of lines) {
              if (!line.trim().startsWith("{")) continue;
              try {
                parsed = JSON.parse(line.trim());
                break;
              } catch {}
            }
          }
        }
        const sid = typeof parsed?.session_id === "string" ? parsed.session_id.trim() : "";
        if (code === 0 && parsed && !parsed.is_error && sid) {
          finish({ ok: true, sessionId: sid });
        } else {
          finish({ ok: false, error: parsed?.result || "" });
        }
      });

      try {
        child.stdin.write(prompt + "\n");
        child.stdin.end();
      } catch {
        finish({ ok: false });
      }
    });
  }

  // 优先通过 claude -p --resume 在固定会话中自动执行精读并切到右侧边栏；CLI 占锁或未登录时直接把内容送入右侧同一个会话
  // Prefer `claude -p --resume` in the single deep-read session, falling back to right-sidebar prefill in that exact same session
  async sendPromptInExtension(
    vscodeApi,
    {
      prompt,
      projectPath,
      sessionId = "",
      sessionTitle,
      deepReadTitle = "",
      allowWorkspaceWrite = false,
      onSessionCreated,
    } = {}
  ) {
    const targetTitle = sessionTitle !== undefined ? sessionTitle : deepReadTitle;
    if (!prompt || !(await this._ensureExtensionActive(vscodeApi))) return false;
    await this._ensureSidebarLocation(vscodeApi);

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

    // 1. 尝试官方 claude CLI 真实执行（复用已有 sessionId 或新建命名会话）
    // Attempt real execution via official `claude -p` (reusing sessionId or creating a named session)
    const cli = this.resolveCliBinary(vscodeApi);
    if (cli) {
      let runRes = await this._runClaudePrintTurn(cli, {
        prompt,
        cwd: validCwd,
        sessionId,
        deepReadTitle: targetTitle,
        allowWorkspaceWrite,
      });
      let reused = Boolean(sessionId && runRes.ok);

      // 仅当旧 sessionId 对应的磁盘文件确实已被外部删除时，才用同一标题平滑重建；
      // 若文件仍存在（例如正被右侧 Claude 面板占用），绝不清空 sessionId 建新框，直接走下方同一 sessionId 侧栏投递
      // Only create a replacement session when the `.jsonl` file was genuinely deleted from disk;
      // if the file still exists, fall through to `claude-vscode.editor.open(sessionId, ...)` to stay in the same session!
      if (
        !runRes.ok &&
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
        });
        reused = false;
      }

      if (runRes.ok && runRes.sessionId) {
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
        await this.launchInExtension(vscodeApi, { sessionId: runRes.sessionId });
        return { ok: true, sessionId: runRes.sessionId, reused, via: "extension" };
      }
    }

    // 2. CLI 未登录或不可用时，使用官方扩展命令把内容送入右侧边栏的对应会话
    // Fallback when CLI is unauthenticated: target the sidebar session via official extension command
    try {
      if (sessionId) {
        await vscodeApi.commands.executeCommand(
          "claude-vscode.editor.open",
          sessionId,
          prompt,
          undefined,
          undefined,
          undefined,
          { programmatic: "honor-preferred-location" }
        );
        try {
          await vscodeApi.commands.executeCommand("claudeVSCodeSidebarSecondary.focus");
        } catch {}
        return { ok: true, sessionId, reused: true, via: "prefill" };
      }

      this.invalidateCache();
      const beforeIds = new Set(this.readStorage({ limit: 100 }).sessions.map((s) => s.id));
      await vscodeApi.commands.executeCommand("claude-vscode.sidebar.open", { prompt });
      try {
        await vscodeApi.commands.executeCommand("claudeVSCodeSidebarSecondary.focus");
      } catch {}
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

  // 将 `~/.claude/projects/<rawId>` 下的 Claude 会话存储移入废纸篓（自动扫描全目录保护任何已迁移或不属于本次删除集合的历史 `.jsonl` 会话文件，不受快照上限 200 条影响）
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
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.name.endsWith(".jsonl") || ent.name.startsWith("agent-")) continue;
        const sid = ent.name.slice(0, -6);
        if (keepSet.has(sid)) continue;
        if (explicitDeleteSet && !explicitDeleteSet.has(sid)) {
          keepSet.add(sid);
          continue;
        }
        if (normTargetProj) {
          const meta = this._extractSessionMeta(path.join(dir, ent.name));
          const resolvedProj = normalizePath(meta?.projectPath || "");
          if (resolvedProj && resolvedProj !== normTargetProj) {
            keepSet.add(sid);
          }
        }
      }
      if (keepSet.size > 0) {
        const hasProtected = entries.some((ent) => {
          const base = ent.name.endsWith(".jsonl") ? ent.name.slice(0, -6) : ent.name;
          return keepSet.has(base);
        });
        if (hasProtected) {
          for (const ent of entries) {
            const base = ent.name.endsWith(".jsonl") ? ent.name.slice(0, -6) : ent.name;
            if (keepSet.has(base) || (explicitDeleteSet && !explicitDeleteSet.has(base))) continue;
            await removePathWithTrash(vscodeApi, path.join(dir, ent.name));
          }
          this.invalidateCache();
          return { ok: true, preservedRehomed: true };
        }
      }
      await removePathWithTrash(vscodeApi, dir);
      this.invalidateCache();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // 实时识别右侧 Claude Code Side Chat 当前活跃会话：
  // 优先读取窗口级 `state.vscdb` 中的 `sidebarChatSession` 与侧栏 `webviewState.sessionID`（退回开始页或新建空白对话时清空为 `isHomeScreen: true`），
  // 同时兼容 `lastActivationSessionId` 及无窗口数据库时的 `~/.claude/sessions/<pid>.json` 存活进程描述符兜底。
  detectFocusedSession({ storageDbPath = "", globalStorageDbPath = "", validSessionIds = null } = {}) {
    const allowSet = toIdAllowSet(validSessionIds);
    if (!this._lastVscdbClaudeByDb) this._lastVscdbClaudeByDb = new Map();

    if (storageDbPath && fs.existsSync(storageDbPath)) {
      try {
        const rows = querySqliteRows(
          storageDbPath,
          "SELECT key, value FROM ItemTable WHERE key IN ('Anthropic.claude-code', 'memento/webviewView.claudeVSCodeSidebarSecondary', 'memento/webviewView.claudeVSCodeSidebar')"
        );
        let parsedClaude = null;
        let mementoSid = "";
        let mementoTs = 0;
        for (const r of rows) {
          if (!r?.value) continue;
          if (r.key === "Anthropic.claude-code") {
            parsedClaude = JSON.parse(r.value);
          } else if (
            r.key === "memento/webviewView.claudeVSCodeSidebarSecondary" ||
            r.key === "memento/webviewView.claudeVSCodeSidebar"
          ) {
            try {
              const outer = JSON.parse(r.value);
              const inner =
                typeof outer?.webviewState === "string"
                  ? JSON.parse(outer.webviewState)
                  : outer?.webviewState;
              if (inner && typeof inner === "object") {
                if (!mementoSid && typeof inner.sessionID === "string" && inner.sessionID.trim()) {
                  mementoSid = inner.sessionID.trim();
                }
                mementoTs = Math.max(mementoTs, Number(inner.sessionUpdatedAt || 0));
              }
            } catch {}
          }
        }

        if (parsedClaude || mementoTs > 0 || mementoSid) {
          let dbMtime = fs.statSync(storageDbPath).mtimeMs || 0;
          const wal = `${storageDbPath}-wal`;
          if (fs.existsSync(wal)) {
            dbMtime = Math.max(dbMtime, fs.statSync(wal).mtimeMs || 0);
          }
          const cleanMtime = Math.floor(dbMtime);
          const sidebarSid = String(parsedClaude?.sidebarChatSession || mementoSid || "").trim();
          const isRealExtState = Boolean(
            mementoTs > 0 ||
              mementoSid ||
              (parsedClaude &&
                ("sidebarChatSession" in parsedClaude ||
                  "panelTabSessions" in parsedClaude ||
                  "storedStartupConfig" in parsedClaude ||
                  "lastCliConfigHome" in parsedClaude))
          );

          if (sidebarSid) {
            let prev = this._lastVscdbClaudeByDb.get(storageDbPath);
            if (!prev) {
              prev = { id: sidebarSid, changedAt: mementoTs || cleanMtime };
              this._lastVscdbClaudeByDb.set(storageDbPath, prev);
            } else if (prev.id !== sidebarSid) {
              prev = { id: sidebarSid, changedAt: Math.max(Date.now(), mementoTs || 0, cleanMtime) };
              this._lastVscdbClaudeByDb.set(storageDbPath, prev);
            }
            // 仅在 `sidebarSid` 真正改变或存在精确 `mementoTs` 时推进焦点时间戳，避免无关扩展写 `state.vscdb-wal` 把旧会话顶回高亮造成来回跳闪
            const actTs = Math.max(mementoTs || 0, prev.changedAt || 0);
            if (allowSet && !allowSet.has(sidebarSid) && !this.hasSessionOnDisk(sidebarSid)) {
              return { sessionId: "", focusedAt: actTs, isHomeScreen: true };
            }
            return { sessionId: sidebarSid, focusedAt: actTs, isHomeScreen: false };
          }

          if (isRealExtState) {
            let prev = this._lastVscdbClaudeByDb.get(storageDbPath);
            if (!prev) {
              prev = { id: "", changedAt: mementoTs || cleanMtime };
              this._lastVscdbClaudeByDb.set(storageDbPath, prev);
            } else if (prev.id !== "") {
              prev = { id: "", changedAt: Math.max(Date.now(), mementoTs || 0, cleanMtime) };
              this._lastVscdbClaudeByDb.set(storageDbPath, prev);
            }
            return {
              sessionId: "",
              focusedAt: Math.max(mementoTs || 0, prev.changedAt || 0),
              isHomeScreen: true,
            };
          }
        }
      } catch {}
    }

    let bestId = "";
    let bestAt = 0;
    let bestAlive = false;

    if (fs.existsSync(this._liveSessionsDir)) {
      try {
        for (const f of fs.readdirSync(this._liveSessionsDir)) {
          if (!f.endsWith(".json")) continue;
          const full = path.join(this._liveSessionsDir, f);
          let st;
          let obj;
          try {
            st = fs.statSync(full);
            obj = JSON.parse(fs.readFileSync(full, "utf8"));
          } catch {
            continue;
          }
          const sid = String(obj?.sessionId || "").trim();
          if (!sid || (allowSet && !allowSet.has(sid))) continue;
          const alive = isPidAlive(obj?.pid);
          const ts = Number(obj?.startedAt) || Math.floor(st.mtimeMs || 0);
          if (alive && !bestAlive) {
            bestAlive = true;
            bestId = sid;
            bestAt = ts;
          } else if (alive === bestAlive && ts > bestAt) {
            bestId = sid;
            bestAt = ts;
          }
        }
      } catch {}
    }

    let hasVscdbHit = false;
    for (const dbPath of [storageDbPath, globalStorageDbPath]) {
      if (!dbPath || !fs.existsSync(dbPath)) continue;
      try {
        const rows = querySqliteRows(
          dbPath,
          "SELECT key, value FROM ItemTable WHERE key IN ('Anthropic.claude-code', 'memento/webviewView.claudeVSCodeSidebarSecondary')"
        );
        let rawAct = "";
        let mementoTs = 0;
        for (const r of rows) {
          if (!r?.value) continue;
          if (r.key === "Anthropic.claude-code") {
            const parsed = JSON.parse(r.value);
            rawAct = String(parsed?.lastActivationSessionId || "").trim();
          } else if (r.key === "memento/webviewView.claudeVSCodeSidebarSecondary") {
            try {
              const outer = JSON.parse(r.value);
              const inner =
                typeof outer?.webviewState === "string"
                  ? JSON.parse(outer.webviewState)
                  : outer?.webviewState;
              mementoTs = Number(inner?.sessionUpdatedAt || 0);
            } catch {}
          }
        }
        if (!rawAct) continue;

        let actId = rawAct;
        let actTs = 0;
        const concatMatch = rawAct.match(
          /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(\d{13})$/
        );
        if (concatMatch) {
          actId = concatMatch[1];
          actTs = Number(concatMatch[2]);
        } else {
          let prev = this._lastVscdbClaudeByDb.get(dbPath);
          if (!prev) {
            prev = { id: actId, changedAt: mementoTs || 0 };
            this._lastVscdbClaudeByDb.set(dbPath, prev);
          } else if (prev.id !== actId) {
            prev = { id: actId, changedAt: Math.max(Date.now(), mementoTs || 0) };
            this._lastVscdbClaudeByDb.set(dbPath, prev);
          }
          actTs = Math.max(mementoTs || 0, prev.changedAt || 0);
        }

        if (actId && (!allowSet || allowSet.has(actId))) {
          hasVscdbHit = true;
          if (actTs > bestAt || !bestId) {
            bestId = actId;
            if (actTs > 0) bestAt = actTs;
          }
          // Prefer current workspace window's state.vscdb over globalStorage fallback
          break;
        }
      } catch {}
    }

    // 若 state.vscdb 尚未记录激活会话，或某个已知会话 JSONL 刚刚发生晚于上次切换时间戳的新交互，则采用最新会话
    // Fall back to latest JSONL touch when `state.vscdb` has no activation record or a session was actively written after `bestAt`
    if (this._snapshot?.sessions?.length) {
      const latestSnap = this._snapshot.sessions[0];
      if (
        latestSnap?.id &&
        (!allowSet || allowSet.has(latestSnap.id)) &&
        (!bestId || ((!hasVscdbHit || bestAt > 0) && (latestSnap.updatedAt || 0) > bestAt + 1000))
      ) {
        bestId = latestSnap.id;
        bestAt = latestSnap.updatedAt || bestAt;
      }
    }

    return { sessionId: bestId, focusedAt: bestAt };
  }

  // 执行零落盘、零污染的临时旁路问答（`claude -p --no-session-persistence`），不写入 `~/.claude/projects` 会话记录
  // Execute a zero-persistence ephemeral `/side` question via `claude -p --no-session-persistence`
  async runEphemeralSideQuestion(vscodeApi, { prompt, contextText = "", cwd = "" } = {}) {
    const cli = this.resolveCliBinary(vscodeApi);
    if (!cli) return { ok: false, error: "Claude CLI binary not found" };
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, error: "Empty side question" };

    const fullPrompt = this._buildEphemeralSidePrompt(cleanPrompt, contextText);

    return new Promise((resolve) => {
      // 剥离父进程可能携带的嵌套会话环境变量，同时标记 MHH_EPHEMERAL_SIDE=1 阻止子模型再次递归调用 hub_ask_peer_agent
      // Strip parent Claude session markers while setting MHH_EPHEMERAL_SIDE=1 to block mutual recursion
      const cleanEnv = { ...process.env, MHH_EPHEMERAL_SIDE: "1" };
      delete cleanEnv.CLAUDECODE;
      delete cleanEnv.CLAUDE_CODE_ENTRYPOINT;
      const child = spawn(
        cli,
        ["-p", "--no-session-persistence", "--tools", "Read,Grep,Glob", fullPrompt],
        {
          cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
          stdio: ["ignore", "pipe", "pipe"],
          env: cleanEnv,
        }
      );
      this._activeChildren.add(child);
      if (child.stdout && typeof child.stdout.setEncoding === "function") {
        child.stdout.setEncoding("utf8");
      }
      if (child.stderr && typeof child.stderr.setEncoding === "function") {
        child.stderr.setEncoding("utf8");
      }
      let out = "";
      let err = "";
      let settled = false;
      let killTimer = null;

      // 单次收口结束 `claude -p` 旁路问答 Promise；若超时后仍在等待 SIGKILL 强杀，保留 killTimer 与进程追踪直至真正退出
      const finish = (payload, fromClose = false) => {
        if (fromClose) {
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
          this._activeChildren.delete(child);
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(payload);
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            child.kill("SIGKILL");
          } catch {}
          this._activeChildren.delete(child);
        }, 1200);
        if (typeof killTimer.unref === "function") killTimer.unref();
        finish({ ok: false, error: "Claude ephemeral /side timed out after 75s" }, false);
      }, 75000);

      child.stdout.on("data", (d) => {
        out += typeof d === "string" ? d : d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        err += typeof d === "string" ? d : d.toString("utf8");
      });
      child.on("error", (e) => {
        finish({ ok: false, error: e?.message || String(e) }, true);
      });
      child.on("close", (code) => {
        const answer = out.trim();
        const isAuthOrCliFailure =
          code !== 0 ||
          /^(?:not logged in\b|error:|authentication failed)/i.test(answer) ||
          /please run \/login/i.test(answer);
        if (!isAuthOrCliFailure && answer) {
          finish({ ok: true, answer }, true);
        } else {
          finish(
            {
              ok: false,
              error: (answer || err || `Claude ephemeral /side failed (exit ${code ?? "unknown"})`).trim(),
            },
            true
          );
        }
      });
    });
  }
}

module.exports = { ClaudeProvider };
