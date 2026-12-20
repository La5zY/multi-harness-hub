/**
 * Orca 插件后台 Worker 宿主核心（manifestVersion 2 · trusted-worker）
 * 复用 Multi-Harness Hub 纯 Node 核心引擎，完整驱动：
 * 1. Nexus & Workflow 可视化工作流看板、原地改派、活跃任务卡、Git Change Radar、Compute Pulse 与 Global AI Briefing
 * 2. Agent Sessions 与 VS Code 1:1 一致的多层级项目树、3D 像素棱镜选中态、原厂矢量图标、合并会话记忆（Merged Memory）与实时 Git 文件树
 * 3. Orca 左栏工作区（workspace.open / workspace.rename）⇄ 中栏实时智能体终端与编辑器（terminal.focus / terminal.create / editor.open）⇄ 右栏 Hub 双向联动
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const {
  findGitRoot,
  resolveProjectBucketDir,
  enrichHubDataWithGit,
  enrichDirEntriesWithGit,
  collectScopedGitDiff,
  invalidateGitCache,
} = require("../../src/core/gitWorkspace");
const { listDirectoryEntries, statToken } = require("../../src/core/fileChangeCache");
const {
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
} = require("../../src/core/sessionMonitor");
const { projectTaskBoardForNexus } = require("../../src/core/taskBoardProjection");
const { NewsBriefingService, fetchArticleExcerpt } = require("../../src/core/newsFeed");
const {
  listStudioArtifacts,
  getProjectTaskBoard,
  editWorkflowTaskFromNexus,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
} = require("../../src/core/studioArtifacts");
const {
  isBlockingVerdictSummary,
  isDeliveryGatedTask,
  classifyTaskDeliveryReceipt,
} = require("../../src/core/taskBoard");
const {
  getProjectCollaborationCharter,
  saveProjectCollaborationCharter,
  buildRoleSummonsPrompt,
} = require("../../src/core/collaborationCharter");
const {
  resolveProjectMemoryPaths,
  syncProjectSharedMemory,
  recordProjectCoordinationEvent,
  buildCollaborativeActionPayload,
  writeProjectAlias,
  cascadeProjectRenameToMemory,
  registerCustomProject,
  moveProjectIntoFolder,
  forgetUnavailableProject,
  hideProjectInTopology,
  assignSessionToProject,
} = require("../../src/core/projectMemory");
const {
  readSessionGroups,
  mergeSessionGroups,
  ungroupSession,
  saveGroupMemory,
} = require("../../src/core/sessionGroups");
const { projectSessionGroups, sidebarFileView } = require("../../src/core/sessionGroupProjection");
const { supportsSessionHistory } = require("../../src/core/nativePublicHistory");
const { hasProjectPrefix, readDirectoryIdentity } = require("../../src/core/projectFolderStore");
const {
  invalidateRelocationScanCache,
  missingSessionLinks,
  getRevealInOsLabel,
  createFileSystemEntry,
  renameFileSystemEntry,
  deleteFileSystemEntry,
} = require("../../src/core/fileTreeSync");
const { sameHandoffProject } = require("../../src/core/handoffRouting");
const { findBinary } = require("../../src/core/cliProcesses");
const { ProjectWorkflow } = require("../../src/core/projectWorkflow");
const { report: buildWorkflowReport, taskDetails } = require("../../src/services/workflowActions");
const { readActiveRoomConfig } = require("../../src/daemon/liveRoomDaemon");
const {
  HOME,
  isOpenableFolder,
  normalizePath,
  isStrictSubpath,
  isSafeSessionId,
} = require("../../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../../src/core/fileStore");
const {
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  ensureMcpToolGuidanceInHarnesses,
  registerBuiltinHubMcpServer,
  registerOrcaBotToolsMcpServer,
} = require("../../src/core/mcpSync");
const { buildOrcaConversationOpenPayload } = require("./orcaSessionHistory");
const { startEmbeddedOrcaPrism } = require("./embeddedPrismHost");

const HARNESS_NAMES = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
};
const HARNESS_SHORT = {
  antigravity: "AGY",
  codex: "Codex",
  claude: "Claude",
};
const ENGINES = ["antigravity", "codex", "claude"];
const FOLD_PROJECT_PATHS = process.platform === "darwin" || process.platform === "win32";

// 构造发往 Orca 终端智能体面板的单步工作流提示词（与 VS Code 侧聊派发保持 100% 相同契约与 MCP 回写指引）
function formatOrcaDagStepPrompt({
  goal = "",
  task,
  projectPath = "",
  projectName = "",
  upstreamResults = [],
  charter = null,
  matchedRole = null,
  memoryFile = "",
  loopState = null,
  promptBoardVersion = "",
  promptTaskVersion = "",
}) {
  if (charter && matchedRole) {
    return buildRoleSummonsPrompt({
      projectName,
      projectPath,
      charter,
      targetRole: matchedRole,
      memoryFile,
      goal,
      task,
      reviewLoop: loopState,
      promptBoardVersion,
      promptTaskVersion,
      upstreamResults,
      includeRoleTransition: true,
    });
  }
  return [
    `Execute Task DAG Node \`${task.id}\` for project **${projectName || path.basename(projectPath) || "Workspace"}**:`,
    goal ? `- **Overall Project Goal**: ${goal}` : "",
    `- **Assigned Subtask**: ${task.title}`,
    task.description ? `- **Details**: ${task.description}` : "",
    ...(upstreamResults || []).map(
      (u) => `- **Upstream Completed (${u.title} · ${u.completedBy || u.assignee})**: ${u.resultSummary}`
    ),
    memoryFile
      ? `- **Shared Project Memory**: \`${memoryFile}\` (also accessible via MCP \`hub_read_project_memory\` and \`hub_task_update_status\`)`
      : "",
    "",
    `When completed, update task status via \`hub_task_update_status\` (\`taskId: "${task.id}"\`${
      promptTaskVersion ? `, \`expectedTaskVersion: "${promptTaskVersion}"\`` : ""
    }, \`status: "done"\`, \`resultSummary\`) or summarize deliverables clearly.`,
  ]
    .filter(Boolean)
    .join("\n");
}

// 将 Orca 实时终端面板的 agent 名称规范化为三家标准模型标识
function normalizeOrcaAgentHarness(rawAgent, rawTitle = "") {
  const token = `${String(rawAgent || "")} ${String(rawTitle || "")}`.toLowerCase();
  if (/\bclaude\b/.test(token)) return "claude";
  if (/\bcodex\b|\bopenai\b|\bchatgpt\b/.test(token)) return "codex";
  if (/\bantigravity\b|\bagy\b|\bgemini\b/.test(token)) return "antigravity";
  return "claude";
}

// 规范化 Orca `agents.list` 返回的活跃智能体面板条目（保留关联的原生 sessionId 与实时任务标题）
function normalizeOrcaPaneRow(row, idx = 0) {
  if (!row || typeof row !== "object") return null;
  const terminalId = row.terminalId ? String(row.terminalId).trim() : "";
  if (!terminalId) return null;
  const rawState = String(row.state || "waiting").toLowerCase();
  const state = ["working", "blocked", "waiting", "done"].includes(rawState) ? rawState : "waiting";
  const harness = normalizeOrcaAgentHarness(row.agent, row.title);
  const title =
    String(row.title || row.task?.title || row.agent || `${HARNESS_NAMES[harness] || "Agent"} Pane ${idx + 1}`)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "Orca Agent Pane";
  const activityState = state === "working" ? "running" : state === "blocked" ? "needs_you" : "idle";
  return {
    terminalId,
    nativeSessionId: row.sessionId ? String(row.sessionId).trim() : "",
    harness,
    harnessName: HARNESS_NAMES[harness] || harness,
    rawAgent: String(row.agent || "").trim(),
    title,
    state,
    activityState,
    stateStartedAt: Number(row.stateStartedAt) || Date.now(),
  };
}

// 安全解析本机 Orca CLI 路径（Linux 下跳过 /usr/bin/orca 屏幕阅读器）
function resolveLocalOrcaCli(baseHome = HOME) {
  if (process.env.ORCA_CLI_COMMAND && fs.existsSync(process.env.ORCA_CLI_COMMAND)) {
    return process.env.ORCA_CLI_COMMAND;
  }
  if (process.platform === "darwin") {
    for (const cand of [
      "/Applications/Orca.app/Contents/Resources/bin/orca",
      path.join(baseHome, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"),
    ]) {
      if (fs.existsSync(cand)) return cand;
    }
    return findBinary("orca") || "";
  }
  if (process.platform === "linux") {
    return findBinary("orca-ide") || "";
  }
  return findBinary("orca") || "";
}

// 读写本机 Orca 工作区 ID 映射缓存（供 workspace.open / workspace.rename / editor.open / terminal.create 快速路由）
function resolveOrcaWorkspacesCachePath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "orca-workspaces.json");
}

function readOrcaWorkspacesMap(baseHome = HOME) {
  const fp = resolveOrcaWorkspacesCachePath(baseHome);
  if (!fs.existsSync(fp)) return { workspaces: [], activePath: "", updatedAt: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return {
      workspaces: Array.isArray(parsed?.workspaces) ? parsed.workspaces : [],
      activePath: typeof parsed?.activePath === "string" ? parsed.activePath : "",
      updatedAt: Number(parsed?.updatedAt) || 0,
    };
  } catch {
    return { workspaces: [], activePath: "", updatedAt: 0 };
  }
}

function writeOrcaWorkspacesMap(data, baseHome = HOME) {
  const fp = resolveOrcaWorkspacesCachePath(baseHome);
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
    atomicWriteTextSync(fp, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2) + "\n", {
      defaultMode: 0o600,
    });
  } catch {}
}

// 通过官方 Orca CLI 将 VS Code 中的真实精选项目层级无损同步注册到 Orca 左栏并建立 workspaceId 索引
function syncCuratedProjectsToOrca({ projects = [], baseHome = HOME, allowCli = true } = {}) {
  const orcaCli = allowCli ? resolveLocalOrcaCli(baseHome) : "";
  if (!orcaCli) return readOrcaWorkspacesMap(baseHome);

  const runJson = (args) => {
    try {
      const raw = execFileSync(orcaCli, [...args, "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 6000,
      });
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  let wtList = runJson(["worktree", "list", "--limit", "500"]);
  let worktrees = Array.isArray(wtList?.result?.worktrees) ? wtList.result.worktrees : [];
  const byNormPath = new Map();
  for (const w of worktrees) {
    if (w?.path && w?.id) byNormPath.set(normalizePath(w.path).toLowerCase(), w);
  }

  let addedAny = false;
  for (const proj of projects) {
    if (!proj || proj.isVirtual || !proj.path || !isOpenableFolder(proj.path)) continue;
    const key = normalizePath(proj.path).toLowerCase();
    if (!byNormPath.has(key)) {
      const gitRoot = findGitRoot(proj.path);
      const isExactGitRepo = Boolean(gitRoot && normalizePath(gitRoot).toLowerCase() === key);
      const addRes = runJson([
        "repo",
        "add",
        "--path",
        proj.path,
        "--kind",
        isExactGitRepo ? "git" : "folder",
      ]);
      if (addRes?.ok) addedAny = true;
    }
  }

  if (addedAny) {
    wtList = runJson(["worktree", "list", "--limit", "500"]) || wtList;
    worktrees = Array.isArray(wtList?.result?.worktrees) ? wtList.result.worktrees : worktrees;
    byNormPath.clear();
    for (const w of worktrees) {
      if (w?.path && w?.id) byNormPath.set(normalizePath(w.path).toLowerCase(), w);
    }
  }

  // 将 VS Code 中的精选别名（如 Code Harness / Still waters run Deep / AI_Decade_Mastery_Lab）同步到 Orca 工作区显示名
  for (const proj of projects) {
    if (!proj || proj.isVirtual || !proj.path || !proj.name) continue;
    const key = normalizePath(proj.path).toLowerCase();
    const matched = byNormPath.get(key);
    if (matched && matched.displayName !== proj.name) {
      const selector = matched.id.includes("::") ? `id:${matched.id}` : `path:${proj.path}`;
      const setRes = runJson(["worktree", "set", "--worktree", selector, "--display-name", proj.name]);
      if (setRes?.ok) matched.displayName = proj.name;
    }
  }

  const currentRes = runJson(["worktree", "current"]);
  const activePath =
    currentRes?.result?.worktree?.path ||
    currentRes?.result?.path ||
    "";

  const mapped = worktrees
    .filter((w) => w?.id && w?.path)
    .map((w) => ({
      workspaceId: w.id,
      repoId: w.repoId || "",
      path: w.path,
      displayName: w.displayName || path.basename(w.path),
      branch: w.branch || "",
      isFolder: !w.branch && !w.head,
    }));

  const payload = { workspaces: mapped, activePath };
  writeOrcaWorkspacesMap(payload, baseHome);
  return payload;
}

// 定位可用于在 Orca 与三端注册的独立 hubMcpServer 脚本路径（优先持久化至 ~/.multi-harness-hub/bin/hubMcpServer.cjs）
function ensureStandaloneMcpServerScript({ pluginRoot = "", baseHome = HOME } = {}) {
  const candidates = [
    pluginRoot ? path.join(pluginRoot, "mcp", "hubMcpServer.cjs") : "",
    path.resolve(__dirname, "../mcp/hubMcpServer.cjs"),
    path.resolve(__dirname, "../../src/mcp/hubMcpServer.js"),
  ].filter(Boolean);
  const source = candidates.find((p) => fs.existsSync(p)) || "";
  if (!source) return "";
  if (source.endsWith(".cjs")) {
    try {
      const destDir = path.join(baseHome, ".multi-harness-hub", "bin");
      const destPath = path.join(destDir, "hubMcpServer.cjs");
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const srcText = fs.readFileSync(source, "utf8");
      const curText = fs.existsSync(destPath) ? fs.readFileSync(destPath, "utf8") : "";
      if (curText !== srcText) {
        atomicWriteTextSync(destPath, srcText, { defaultMode: 0o700 });
      }
      return destPath;
    } catch {
      return source;
    }
  }
  return source;
}

// 构造单条会话在 Orca 中栏终端唤醒的 CLI 命令（仅对支持命令行会话恢复的工具生成安全参数）
function buildCliResumeCommand({ harness, sessionId = "", isNew = false }) {
  const cleanId = String(sessionId || "").trim();
  if (harness === "claude") {
    return !isNew && isSafeSessionId(cleanId) ? `claude --resume ${cleanId}` : "claude";
  }
  if (harness === "codex") {
    return !isNew && isSafeSessionId(cleanId) ? `codex resume ${cleanId}` : "codex";
  }
  return "agy";
}

// 创建隔离可测的 Orca Hub 宿主控制器实例
function createOrcaHubController(orca, options = {}) {
  const baseHome = options.baseHome || HOME;
  const pluginRoot = options.pluginRoot || path.resolve(__dirname, "..");
  const allowOrcaCli = options.allowOrcaCli !== false && baseHome === HOME;
  const registry = options.registry || new ProviderRegistry(null, { baseHome });
  const news = options.news || new NewsBriefingService();

  const state = {
    seq: 1,
    focusedProjectId: "",
    focusedProjectPath: "",
    activeHarness: "antigravity",
    manualSelection: { sessionKey: "", projectId: "", projectPath: "" },
    clickSequence: 0,
    seenAtByKey: new Map(),
    expandedDirs: new Set(),
    studioOutputsCache: new Map(),
    orcaWorkspaceMap: readOrcaWorkspacesMap(baseHome),
    lastSyncedTopologyAt: 0,
    customFeeds: Array.isArray(options.customFeeds) ? options.customFeeds : [],
    enabledHarnesses: [...ENGINES],
    orcaPanes: [],
    lastStatusSig: "",
    briefingEdition: null,
    briefingLoading: false,
    disposed: false,
  };

  const log = (msg) => {
    try {
      orca?.log?.(`[multi-harness-hub] ${msg}`);
    } catch {}
  };

  const hostCall = async (method, params = {}) => {
    if (typeof orca?.host?.call !== "function") return null;
    try {
      return await orca.host.call(method, params);
    } catch (err) {
      log(`${method} failed: ${err?.message || String(err)}`);
      return null;
    }
  };

  const broadcastListeners = new Set();
  const subscribeBroadcast = (fn) => {
    if (typeof fn === "function") broadcastListeners.add(fn);
    return () => broadcastListeners.delete(fn);
  };
  const emitBroadcast = (event, payload) => {
    try {
      orca?.panels?.post?.(event, payload);
    } catch {}
    for (const fn of broadcastListeners) {
      try {
        fn(event, payload);
      } catch {}
    }
  };

  const bumpState = (payload = {}) => {
    state.seq += 1;
    emitBroadcast("hub.changed", { seq: state.seq, ...payload });
    void refreshStatusBar();
  };

  const runner =
    options.runner ||
    new ProjectWorkflow({
      changed: () => bumpState({ source: "workflow" }),
      authorize: (scope, engine) => {
        if (!isOpenableFolder(scope.projectPath) || !state.enabledHarnesses.includes(engine)) return "";
        return registry.get(engine)?.resolveCliBinary(null) || "";
      },
    });

  // 按项目或文件路径匹配最精确的 Orca 工作区记录（最长子路径优先，确保嵌套子项目精确命中）
  function resolveOrcaWorkspaceForPath(targetPath = "") {
    if (!targetPath) return null;
    const normTarget = normalizePath(targetPath);
    const list = Array.isArray(state.orcaWorkspaceMap?.workspaces) ? state.orcaWorkspaceMap.workspaces : [];
    let best = null;
    for (const w of list) {
      if (!w?.path || !w?.workspaceId) continue;
      const normWs = normalizePath(w.path);
      if (
        normTarget.toLowerCase() === normWs.toLowerCase() ||
        isStrictSubpath(normWs, normTarget)
      ) {
        if (!best || normWs.length > normalizePath(best.path).length) {
          best = w;
        }
      }
    }
    return best;
  }

  // 在 Orca 左栏切换到对应项目工作区
  async function focusOrcaWorkspaceByPath(projectPath = "") {
    const matched = resolveOrcaWorkspaceForPath(projectPath);
    if (!matched?.workspaceId) return false;
    const res = await hostCall("workspace.open", { workspaceId: matched.workspaceId });
    return Boolean(res?.opened);
  }

  // 在 Orca 中栏编辑器中直接打开目标代码或文档文件（失败时回退内联代码预览）
  async function openFileInOrcaCenterEditor(filePath = "", fallbackRoot = "") {
    if (!filePath || !fs.existsSync(filePath)) return false;
    let ws = resolveOrcaWorkspaceForPath(filePath) || resolveOrcaWorkspaceForPath(fallbackRoot);
    if (!ws && allowOrcaCli) {
      state.orcaWorkspaceMap = readOrcaWorkspacesMap(baseHome);
      ws = resolveOrcaWorkspaceForPath(filePath) || resolveOrcaWorkspaceForPath(fallbackRoot);
    }
    if (!ws?.workspaceId) return false;
    await hostCall("workspace.open", { workspaceId: ws.workspaceId });
    const relPath = path.relative(ws.path, filePath).split(path.sep).join("/");
    if (relPath && !relPath.startsWith("..") && !path.isAbsolute(relPath)) {
      const openedRel = await hostCall("editor.open", { workspaceId: ws.workspaceId, path: relPath });
      if (openedRel?.opened) return true;
    }
    const openedAbs = await hostCall("editor.open", { workspaceId: ws.workspaceId, path: filePath });
    return Boolean(openedAbs?.opened);
  }

  // 从 Orca 宿主刷新当前打开的实时终端智能体面板与全部工作区（同时涵盖 Git Worktree 与 Folder 工作区）
  async function refreshOrcaPanes() {
    const [agentsRes, wsRes] = await Promise.all([
      hostCall("agents.list", {}),
      hostCall("workspace.list", {}),
    ]);
    const rows = Array.isArray(agentsRes?.agents) ? agentsRes.agents : [];
    const normalized = rows.map((r, i) => normalizeOrcaPaneRow(r, i)).filter(Boolean);
    state.orcaPanes = normalized;

    if (Array.isArray(wsRes?.workspaces) && wsRes.workspaces.length > 0) {
      state.orcaWorkspaceMap = {
        workspaces: wsRes.workspaces
          .filter((w) => w?.id && w?.path)
          .map((w) => ({
            workspaceId: w.id,
            repoId: w.projectId || "",
            path: w.path,
            displayName: w.name || path.basename(w.path),
            branch: w.branch || "",
            isFolder: w.kind === "folder",
          })),
        activePath: state.orcaWorkspaceMap?.activePath || "",
      };
    }
    return normalized;
  }

  // 构建模型目录快照（供 Agent Sessions 头部过滤芯片、新建会话菜单与能力开关使用）
  function getSidebarCatalog() {
    return registry.getCatalog(null, state.enabledHarnesses);
  }

  function detectOrcaCapabilities() {
    const out = {};
    for (const hid of ENGINES) {
      const prov = registry.get(hid);
      const cliBin = prov?.resolveCliBinary?.(null) || "";
      out[hid] = {
        hasExtension: true,
        hasCli: Boolean(cliBin || hid !== "antigravity"),
        cliBinary: cliBin,
      };
    }
    return out;
  }

  // 加载跨三家模型与 Git 增强的统一项目快照，并融合当前聚焦项目的工作流、共享制品与左栏会话树数据
  function buildFullSnapshot({ panes = state.orcaPanes, syncOrcaTopology = false } = {}) {
    const hubConfig = {
      enabledHarnesses: state.enabledHarnesses,
      maxSessionsPerHarness: 50,
      hideAutomatedReviews: true,
    };
    const rawData = registry.loadAll(hubConfig);
    const hubData = enrichHubDataWithGit(rawData);
    const realProjects = (hubData.projects || []).filter((p) => !p.isVirtual);

    if (allowOrcaCli && (syncOrcaTopology || Date.now() - state.lastSyncedTopologyAt > 45000)) {
      state.lastSyncedTopologyAt = Date.now();
      const cliMap = syncCuratedProjectsToOrca({
        projects: realProjects,
        baseHome,
        allowCli: allowOrcaCli,
      });
      const existingById = new Map((state.orcaWorkspaceMap?.workspaces || []).map((w) => [w.workspaceId, w]));
      for (const w of cliMap.workspaces || []) {
        if (w?.workspaceId) existingById.set(w.workspaceId, w);
      }
      state.orcaWorkspaceMap = {
        workspaces: [...existingById.values()],
        activePath: cliMap.activePath || state.orcaWorkspaceMap?.activePath || "",
      };
    }

    let activeProj = null;
    if (state.focusedProjectId) {
      activeProj = realProjects.find((p) => p.id === state.focusedProjectId) || null;
    }
    if (!activeProj && state.focusedProjectPath) {
      const normFocus = normalizePath(state.focusedProjectPath);
      activeProj =
        realProjects.find((p) => p.path && normalizePath(p.path).toLowerCase() === normFocus.toLowerCase()) ||
        null;
    }
    if (!activeProj && state.orcaWorkspaceMap?.activePath) {
      const normOrcaActive = normalizePath(state.orcaWorkspaceMap.activePath).toLowerCase();
      activeProj =
        realProjects.find((p) => p.path && normalizePath(p.path).toLowerCase() === normOrcaActive) || null;
    }
    if (!activeProj && realProjects.length > 0) {
      activeProj = realProjects[0];
      state.focusedProjectId = activeProj.id;
      state.focusedProjectPath = activeProj.path || "";
    }

    const activePane =
      panes.find((p) => p.state === "working" || p.state === "blocked") || panes[0] || null;
    const effectiveActiveHarness = activePane?.harness || state.activeHarness || "antigravity";
    const workspacePath = activeProj?.path || state.focusedProjectPath || "";

    const board = buildCrossHarnessBoard({
      sessions: hubData.sessions,
      activeHarness: effectiveActiveHarness,
      openSessionKey: state.manualSelection.sessionKey || "",
      allowFocusFallback: false,
      filterMode: "cross",
      workspacePath,
    });

    const visualSnap = buildVisualDashboardSnapshot({
      gitData: hubData,
      board,
      focusedProjectId: activeProj?.id || state.focusedProjectId || "",
      focusedProjectPath: activeProj?.path || state.focusedProjectPath || "",
      workspacePath,
      baseHome,
    });

    board.focusedProject = visualSnap.focusedProject;
    board.focusedProjectCards = visualSnap.focusedProjectCards;
    board.focusedParallelFlow = visualSnap.parallelFlow;
    board.gitRadar = visualSnap.gitRadar;
    board.resumeCards = visualSnap.resumeCards;
    board.computePulse = visualSnap.computePulse;
    board.isProjectPinned = Boolean(activeProj || state.focusedProjectId || state.focusedProjectPath);

    const diskNeedsAction = (hubData.sessions || [])
      .filter((s) => s.activityState === "needs_you")
      .slice(0, 6)
      .map((s) => ({
        id: s.id,
        harness: s.harness,
        harnessName: registry.getLabel(s.harness),
        title: s.title,
        projectName: s.projectName,
        projectPath: s.projectPath,
      }));

    // 将正在 Orca 终端中运行或等待用户授权的智能体面板注入看板提醒条与活跃卡片
    if (panes.length > 0) {
      const paneCards = panes.slice(0, 3).map((p) => ({
        id: `orca:${p.terminalId}`,
        sessionId: p.nativeSessionId || `orca:${p.terminalId}`,
        terminalId: p.terminalId,
        isOrcaPane: true,
        harness: p.harness,
        harnessName: `${HARNESS_SHORT[p.harness] || p.harness} · Orca Pane`,
        title: p.title,
        projectName: visualSnap.focusedProject?.name || activeProj?.name || "Orca Workspace",
        projectPath: visualSnap.focusedProject?.path || activeProj?.path || "",
        belongsToRealProject: Boolean(visualSnap.focusedProject?.path || activeProj?.path),
        activityState: p.activityState,
        updatedAt: p.stateStartedAt,
        latestSummary:
          p.state === "working"
            ? "Running live inside Orca center stage."
            : p.state === "blocked"
              ? "Waiting for your input or permission prompt in Orca center stage."
              : "Ready in Orca center stage to receive tasks or handoffs.",
        touchedFiles: [],
      }));
      board.orcaPanes = panes;
      if (!Array.isArray(board.focusedProjectCards) || board.focusedProjectCards.length === 0) {
        board.focusedProjectCards = paneCards;
      } else {
        const liveOnes = paneCards.filter((c) => c.activityState !== "idle");
        if (liveOnes.length > 0) {
          board.focusedProjectCards = [...liveOnes, ...board.focusedProjectCards].slice(0, 3);
        }
      }
      const blockedPanes = panes.filter((p) => p.state === "blocked");
      board.needsActionSessions = [
        ...blockedPanes.map((bp) => ({
          id: `orca:${bp.terminalId}`,
          harness: bp.harness,
          harnessName: HARNESS_NAMES[bp.harness] || bp.harness,
          title: bp.title,
          projectName: visualSnap.focusedProject?.name || activeProj?.name || "Orca",
          projectPath: visualSnap.focusedProject?.path || activeProj?.path || "",
        })),
        ...diskNeedsAction,
      ].slice(0, 6);
    } else {
      board.orcaPanes = [];
      board.needsActionSessions = diskNeedsAction;
    }

    const effectiveProjectPath = board.focusedProject?.path || activeProj?.path || "";
    const effectiveProjectName =
      board.focusedProject?.name || activeProj?.name || (effectiveProjectPath ? path.basename(effectiveProjectPath) : "");
    board.effectiveProjectPath = effectiveProjectPath;
    board.effectiveProjectName = effectiveProjectName;
    board.enabledHarnesses = state.enabledHarnesses;

    const projectId = board.focusedProject?.id || "";
    const projectSessions = (hubData.sessions || [])
      .filter(
        (s) =>
          s.belongsToRealProject !== false &&
          ((projectId && s.projectId === projectId) ||
            (effectiveProjectPath && normalizePath(s.projectPath) === normalizePath(effectiveProjectPath)))
      )
      .slice(0, 24)
      .map((s) => ({
        id: s.id,
        harness: s.harness,
        title: s.title,
        updatedAt: s.updatedAt || 0,
      }));
    const orcaSessionEntries = panes.map((p) => ({
      id: `orca:${p.terminalId}`,
      harness: p.harness,
      title: `[Orca Pane] ${p.title}`,
      updatedAt: p.stateStartedAt,
    }));
    board.projectSessions = [...orcaSessionEntries, ...projectSessions];

    if (effectiveProjectPath || effectiveProjectName) {
      const scope = { projectPath: effectiveProjectPath, projectName: effectiveProjectName, baseHome };
      if (effectiveProjectPath && isOpenableFolder(effectiveProjectPath)) {
        try {
          runner.restore(scope);
        } catch {}
      }
      const charter = effectiveProjectPath ? getProjectCollaborationCharter(scope) : null;
      board.collaborationCharter = charter;
      board.charterRevision = Number.isInteger(charter?.revision) ? charter.revision : 0;

      const rawTaskBoard = getProjectTaskBoard({ ...scope, includeCardVersion: true });
      board.taskBoard = projectTaskBoardForNexus(rawTaskBoard, { charter });
      board.studioDeliverables = listStudioArtifacts(scope).map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        mentionUri: a.mentionUri,
        openPath: a.outputPath || a.exportPath || "",
        updatedAt: a.updatedAt,
      }));
    } else {
      board.collaborationCharter = null;
      board.charterRevision = 0;
      board.taskBoard = { goal: "", version: "", updatedAt: 0, tasks: [] };
      board.studioDeliverables = [];
    }

    const roomCfg = readActiveRoomConfig(baseHome);
    board.liveRoom = roomCfg
      ? {
          roomId: roomCfg.roomId,
          url: roomCfg.lanUrl || roomCfg.localUrl,
          localUrl: roomCfg.localUrl,
        }
      : null;

    return { hubData, board };
  }

  const briefingImageCache = new Map();
  const briefingImageInflight = new Map();
  const MAX_BRIEFING_IMG_BYTES = 3800000;

  function isSafePublicHttpsImageUrl(rawUrl) {
    let u;
    try {
      u = new URL(String(rawUrl || "").trim());
    } catch {
      return null;
    }
    if (u.protocol !== "https:" || u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^0\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^(fc|fd|fe80:)/i.test(host)
    ) {
      return null;
    }
    return u;
  }

  function detectRasterImageMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return "";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
    if (
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    const gifHdr = buf.subarray(0, 6).toString("ascii");
    if (gifHdr === "GIF87a" || gifHdr === "GIF89a") return "image/gif";
    const ftyp = buf.subarray(4, 12).toString("ascii");
    if (ftyp === "ftypavif" || ftyp === "ftypavis") return "image/avif";
    return "";
  }

  // 安全拉取 AI Briefing 外部栅格封面图并按 <=700KB 分片返回 data URL（完美绕过 Orca 单次 plugin.request 1 MiB 响应上限）
  const BRIEFING_IPC_SLICE_CHARS = 700000;

  function sliceCachedDataUrl(dataUrl, rawOffset = 0) {
    if (!dataUrl) return { ok: false, reason: "cached_miss" };
    const offset = Math.max(0, Number.parseInt(String(rawOffset || 0), 10) || 0);
    const chunk = dataUrl.slice(offset, offset + BRIEFING_IPC_SLICE_CHARS);
    const nextOffset = offset + chunk.length;
    return {
      ok: true,
      chunk,
      totalLength: dataUrl.length,
      nextOffset,
      done: nextOffset >= dataUrl.length,
      ...(offset === 0 && nextOffset >= dataUrl.length ? { dataUrl } : {}),
    };
  }

  async function fetchBriefingImage(rawUrl, rawOffset = 0) {
    const parsed = isSafePublicHttpsImageUrl(rawUrl);
    if (!parsed) return { ok: false, reason: "invalid_url" };
    const key = parsed.href;
    if (briefingImageCache.has(key)) {
      const cached = briefingImageCache.get(key);
      briefingImageCache.delete(key);
      briefingImageCache.set(key, cached);
      return sliceCachedDataUrl(cached, rawOffset);
    }
    let job = briefingImageInflight.get(key);
    if (!job) {
      job = (async () => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8500);
        if (typeof timer.unref === "function") timer.unref();
        try {
          const resp = await fetch(key, {
            method: "GET",
            redirect: "follow",
            signal: ac.signal,
            headers: {
              Accept: "image/avif,image/webp,image/apng,image/png,image/jpeg,image/*,*/*;q=0.8",
              "User-Agent": "Mozilla/5.0 (compatible; MultiHarnessHub/2.5)",
            },
          });
          if (!resp.ok) return { ok: false, reason: `http_${resp.status}` };
          if (resp.url && !isSafePublicHttpsImageUrl(resp.url)) {
            return { ok: false, reason: "unsafe_redirect" };
          }
          const lenHdr = Number.parseInt(resp.headers.get("content-length") || "0", 10);
          if (lenHdr > MAX_BRIEFING_IMG_BYTES) return { ok: false, reason: "too_large" };

          const chunks = [];
          let total = 0;
          if (resp.body && typeof resp.body.getReader === "function") {
            const reader = resp.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > MAX_BRIEFING_IMG_BYTES) {
                  try {
                    await reader.cancel();
                  } catch {}
                  return { ok: false, reason: "too_large" };
                }
                chunks.push(Buffer.from(value));
              }
            }
          } else {
            const ab = await resp.arrayBuffer();
            if (ab.byteLength > MAX_BRIEFING_IMG_BYTES) return { ok: false, reason: "too_large" };
            chunks.push(Buffer.from(ab));
          }

          const buf = Buffer.concat(chunks);
          const mime = detectRasterImageMime(buf);
          if (!mime) return { ok: false, reason: "unsupported_format" };
          const fullDataUrl = `data:${mime};base64,${buf.toString("base64")}`;
          if (briefingImageCache.size >= 64) {
            const oldest = briefingImageCache.keys().next().value;
            if (oldest) briefingImageCache.delete(oldest);
          }
          briefingImageCache.set(key, fullDataUrl);
          return { ok: true, fullDataUrl };
        } catch {
          return { ok: false, reason: "fetch_failed" };
        } finally {
          clearTimeout(timer);
          briefingImageInflight.delete(key);
        }
      })();
      briefingImageInflight.set(key, job);
    }

    const fetched = await job;
    if (!fetched?.ok || !fetched.fullDataUrl) return fetched || { ok: false, reason: "fetch_failed" };
    return sliceCachedDataUrl(fetched.fullDataUrl, rawOffset);
  }

  // 生成与 VS Code `AgentSessionsSidebarProvider.pushState` 100% 相同契约的侧栏 `state` 消息负载
  function buildSidebarStateMessage({ hubData = null, initialLoad = false } = {}) {
    const sourceData = hubData || buildFullSnapshot().hubData;
    if (state.seenAtByKey.size === 0) {
      for (const s of sourceData.sessions || []) {
        state.seenAtByKey.set(`${s.harness}:${s.id}`, Number(s.updatedAt) || Date.now());
      }
    }

    // 将正在 Orca 中栏运行的会话实时叠加到对应原生会话的呼吸灯状态上
    const livePaneBySessionId = new Map();
    for (const p of state.orcaPanes) {
      if (p.nativeSessionId && p.activityState && p.activityState !== "idle") {
        livePaneBySessionId.set(`${p.harness}:${p.nativeSessionId}`, p.activityState);
      }
    }

    const activityCounts = { running: 0, needsYou: 0, unread: 0, total: 0 };
    const detailsByKey = new Map();
    const decoratedSessions = (sourceData.sessions || []).map((s) => {
      const key = `${s.harness}:${s.id}`;
      let st = livePaneBySessionId.get(key) || s.activityState || "";
      if (!st && key !== state.manualSelection.sessionKey) {
        const seenAt = state.seenAtByKey.get(key) || 0;
        if (s.updatedAt > 0 && s.updatedAt > seenAt + 1000) {
          st = "unread";
        }
      }
      const details = {
        activityState: st,
        historyMergeAvailable: supportsSessionHistory(s),
      };
      detailsByKey.set(key, details);
      if (st === "running") activityCounts.running += 1;
      else if (st === "needs_you") activityCounts.needsYou += 1;
      else if (st === "unread") activityCounts.unread += 1;
      return { ...s, ...details };
    });
    activityCounts.total = activityCounts.running + activityCounts.needsYou + activityCounts.unread;

    const patchSession = (s) => {
      const details = detailsByKey.get(`${s.harness}:${s.id}`);
      return details ? { ...s, ...details } : s;
    };

    const nativeData = {
      ...sourceData,
      sessions: decoratedSessions,
      standaloneSessions: (sourceData.standaloneSessions || []).map(patchSession),
      projects: (sourceData.projects || []).map((p) => ({
        ...p,
        sessions: (p.sessions || []).map(patchSession),
      })),
      activityCounts,
    };

    let groups = [];
    try {
      groups = readSessionGroups(baseHome);
    } catch {}

    // 默认在首次加载时选中当前聚焦项目或首条会话，使 3D 像素棱镜涌浪开箱即亮起
    if (!state.manualSelection.sessionKey && !state.manualSelection.projectId) {
      const focusProj =
        nativeData.projects.find((p) => !p.isVirtual && p.id === state.focusedProjectId) ||
        nativeData.projects.find((p) => !p.isVirtual);
      if (focusProj) {
        const topSess = (focusProj.sessions || [])[0];
        if (topSess) {
          state.manualSelection = {
            sessionKey: `${topSess.harness}:${topSess.id}`,
            projectId: "",
            projectPath: "",
          };
          state.activeHarness = topSess.harness;
        } else {
          state.manualSelection = {
            sessionKey: "",
            projectId: focusProj.id,
            projectPath: focusProj.path || "",
          };
        }
      }
    }

    const { data, activeSessionKey } = projectSessionGroups(
      nativeData,
      groups,
      state.manualSelection.sessionKey || ""
    );

    const studioCache = new Map();
    const view = sidebarFileView(data, nativeData.sessions, (project) => {
      try {
        const { studioDir } = resolveProjectBucketDir(project.path, project.name, baseHome);
        const token = statToken(studioDir);
        if (token === "0") return [];
        const cached = state.studioOutputsCache.get(studioDir);
        const rows =
          cached?.token === token
            ? cached.rows
            : listStudioArtifacts({ projectPath: project.path, projectName: project.name, baseHome })
                .filter((a) => a.workspaceOutputPath)
                .map(({ workspaceOutputPath, title }) => ({ workspaceOutputPath, title }));
        studioCache.set(studioDir, { token, rows });
        return rows;
      } catch {
        return [];
      }
    });
    state.studioOutputsCache = studioCache;

    const missing = missingSessionLinks(baseHome);
    const allRows = view.projects
      .filter((p) => !p.isVirtual)
      .flatMap((p) => p.sessions)
      .concat(view.standaloneSessions);
    for (const row of allRows) {
      row.hasMissingLinks = [row.harness + ":" + row.id, ...(row.mergedSourceKeys || [])].some((k) =>
        missing.has(k)
      );
    }

    const withoutFiles = ({ files, ...session }) => session;
    return {
      type: "state",
      foldProjectPaths: FOLD_PROJECT_PATHS,
      projects: view.projects.map((p) => ({ ...p, sessions: (p.sessions || []).map(withoutFiles) })),
      unavailableProjects: data.unavailableProjects || [],
      standaloneSessions: view.standaloneSessions.map(withoutFiles),
      sessions: data.sessions.map(withoutFiles),
      counts: data.counts,
      projectCounts: data.projectCounts,
      activityCounts: data.activityCounts,
      activeHarness: state.activeHarness,
      manualSelection: { ...state.manualSelection, sessionKey: activeSessionKey },
      clickSequence: state.clickSequence,
      capabilities: detectOrcaCapabilities(),
      hasGitLens: false,
      enabledHarnesses: state.enabledHarnesses,
      revealLabel: getRevealInOsLabel(),
      initialLoad: Boolean(initialLoad),
    };
  }

  // 构建单个目录的子项列表消息（含实时 Git 增删改标记）
  function buildDirEntriesMessage(dirPath) {
    const res = listDirectoryEntries(dirPath);
    if (res.ok && res.dirPath) {
      state.expandedDirs.add(res.dirPath);
    }
    return {
      type: "dirEntries",
      dirPath: res.dirPath || dirPath || "",
      ok: res.ok,
      entries: res.ok ? enrichDirEntriesWithGit(res.dirPath, res.entries) : res.entries,
      truncated: res.truncated,
      error: res.error || "",
    };
  }

  // 更新 Orca 底部状态栏摘要（展示实时运行面板数或活跃工作流阶段）
  async function refreshStatusBar() {
    if (state.disposed) return;
    const panes = state.orcaPanes;
    const workingCount = panes.filter((p) => p.state === "working").length;
    const blockedCount = panes.filter((p) => p.state === "blocked").length;
    let text = "Harness Hub";
    let tone = undefined;
    let tooltip = "Multi-Harness Hub: Cross-model workflow, sessions, and shared memory";
    if (blockedCount > 0) {
      text = `Hub · ${blockedCount} needs input`;
      tone = "warning";
      tooltip = `${blockedCount} Orca agent pane(s) waiting for your input`;
    } else if (workingCount > 0) {
      text = `Hub · ${workingCount} live`;
      tooltip = `${workingCount} Orca agent pane(s) actively working`;
    }
    const sig = JSON.stringify({ text, tone, tooltip });
    if (sig === state.lastStatusSig) return;
    state.lastStatusSig = sig;
    await hostCall("statusBar.update", {
      id: "hub-status",
      visible: true,
      icon: blockedCount > 0 ? "warning" : "agent",
      text,
      ...(tone ? { tone } : {}),
      tooltip,
    });
  }

  // 在 Orca 中栏新建终端并启动或续聊指定 CLI 智能体
  async function spawnAgentTerminalInOrca({ harness, sessionId = "", isNew = false, projectPath = "", title = "" }) {
    const ws =
      resolveOrcaWorkspaceForPath(projectPath) ||
      resolveOrcaWorkspaceForPath(state.focusedProjectPath) ||
      state.orcaWorkspaceMap?.workspaces?.[0] ||
      null;
    if (!ws?.workspaceId) {
      return {
        ok: false,
        error: "Register or open a project workspace in Orca first.",
      };
    }
    await hostCall("workspace.open", { workspaceId: ws.workspaceId });
    const command = buildCliResumeCommand({ harness, sessionId, isNew });
    const paneTitle =
      title ||
      `${HARNESS_SHORT[harness] || harness}${!isNew && sessionId ? ` · ${sessionId.slice(0, 8)}` : ""}`;
    const created = await hostCall("terminal.create", {
      workspaceId: ws.workspaceId,
      title: paneTitle,
      command,
    });
    if (!created?.terminalId) {
      return {
        ok: false,
        error: `Could not open ${HARNESS_NAMES[harness] || harness} terminal in Orca.`,
      };
    }
    await hostCall("terminal.focus", { terminalId: created.terminalId });
    return {
      ok: true,
      terminalId: created.terminalId,
      workspaceId: ws.workspaceId,
    };
  }

  // 向指定的 Orca 终端面板发送提示词（优先匹配显式 terminalId，其次匹配空闲的同厂商面板）
  async function deliverPromptToOrcaPane({ targetHarness = "", terminalId = "", prompt = "" }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, error: "Prompt text is empty." };
    const panes = await refreshOrcaPanes();
    let chosen = null;
    const explicitTid = String(terminalId || "").replace(/^orca:/, "").trim();
    if (explicitTid) {
      chosen = panes.find((p) => p.terminalId === explicitTid) || null;
      if (!chosen) {
        return {
          ok: false,
          needsTargetChoice: true,
          panes,
          prompt: cleanPrompt,
          error: "The bound Orca terminal pane is no longer open. Pick an active pane or copy the prompt.",
        };
      }
    } else {
      const matching = targetHarness ? panes.filter((p) => p.harness === targetHarness) : panes;
      const ready = matching.filter((p) => p.state === "waiting" || p.state === "done");
      if (ready.length === 1) {
        chosen = ready[0];
      } else if (ready.length > 1) {
        return {
          ok: false,
          needsTargetChoice: true,
          panes: ready,
          allPanes: panes,
          prompt: cleanPrompt,
          reason: `Multiple ${HARNESS_NAMES[targetHarness] || "agent"} panes are open in Orca — select which pane should receive this task.`,
        };
      } else {
        return {
          ok: false,
          needsTargetChoice: true,
          panes,
          prompt: cleanPrompt,
          reason: matching.length
            ? `${HARNESS_NAMES[targetHarness] || "Target agent"} pane is currently busy (${matching[0].state}). Pick another pane or copy the prompt.`
            : `No open ${HARNESS_NAMES[targetHarness] || "agent"} pane was detected in Orca. Open one or pick an existing pane below.`,
        };
      }
    }

    const sent = await hostCall("terminal.sendText", {
      terminalId: chosen.terminalId,
      text: cleanPrompt,
      enter: true,
    });
    if (!sent || sent.accepted !== true) {
      return {
        ok: false,
        needsTargetChoice: true,
        panes,
        prompt: cleanPrompt,
        error: `Orca terminal pane "${chosen.title}" did not accept input. Check plugin terminal:send permission or copy the prompt.`,
      };
    }
    await hostCall("terminal.focus", { terminalId: chosen.terminalId });
    return {
      ok: true,
      accepted: true,
      via: "orca-pane",
      terminalId: chosen.terminalId,
      sessionId: `orca:${chosen.terminalId}`,
      title: chosen.title,
      harness: chosen.harness,
    };
  }

  // 执行单步工作流卡片派发到 Orca 实时终端面板（复用与 VS Code 完全一致的原子认领与防重回执落盘）
  async function dispatchTaskToOrca(msg, boardSnap) {
    const projectPath = msg.projectPath || boardSnap.effectiveProjectPath || "";
    const projectName = msg.projectName || boardSnap.effectiveProjectName || "";
    if (!projectPath || !isOpenableFolder(projectPath)) {
      return { toast: "Select a local project folder before dispatching workflow steps." };
    }
    const taskBoard = getProjectTaskBoard({ projectPath, projectName, baseHome, includeCardVersion: true });
    const targetTask = taskBoard.tasks.find((t) => t.id === msg.taskId);
    if (!targetTask) {
      return { toast: `Workflow step not found: ${msg.taskId}` };
    }
    const charter = getProjectCollaborationCharter({ projectPath, projectName, baseHome });
    const matchedRole =
      charter?.roles?.find(
        (r) => (targetTask.role && r.id === targetTask.role) || (!targetTask.role && r.harness === targetTask.assignee)
      ) || null;
    const boundSid = msg.terminalId
      ? `orca:${String(msg.terminalId).replace(/^orca:/, "")}`
      : targetTask.targetSessionId || matchedRole?.sessionId || "";
    const explicitTerminalId = boundSid.startsWith("orca:") ? boundSid.slice("orca:".length) : "";

    if (!explicitTerminalId && !msg.confirmedPaneChoice) {
      const panes = await refreshOrcaPanes();
      const matching = panes.filter((p) => p.harness === targetTask.assignee);
      const ready = matching.filter((p) => p.state === "waiting" || p.state === "done");
      if (ready.length !== 1) {
        const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
        const previewPrompt = formatOrcaDagStepPrompt({
          goal: targetTask.goal || taskBoard.goal,
          task: targetTask,
          projectPath,
          projectName,
          upstreamResults: taskBoard.tasks.filter(
            (t) => (targetTask.dependsOn || []).includes(t.id) && t.status === "done" && t.resultSummary
          ),
          charter,
          matchedRole,
          memoryFile: memPaths.memoryFile,
          loopState: taskBoard.reviewLoop || null,
        });
        return {
          modal: {
            kind: "pickOrcaPane",
            title: `Send Step to ${HARNESS_NAMES[targetTask.assignee] || targetTask.assignee}`,
            subtitle:
              ready.length > 1
                ? "Multiple ready Orca panes match this assistant — choose the destination pane:"
                : `No idle ${HARNESS_NAMES[targetTask.assignee] || targetTask.assignee} pane detected — pick any open Orca pane, spawn one, or copy the prompt:`,
            taskId: targetTask.id,
            expectedTaskVersion: msg.expectedTaskVersion || targetTask.cardVersion,
            projectPath,
            projectName,
            targetHarness: targetTask.assignee,
            panes,
            prompt: previewPrompt,
          },
        };
      }
    }

    const scope = { projectPath, projectName, taskId: targetTask.id, baseHome };
    const claim = claimProjectTaskDispatch({
      ...scope,
      expectedTaskVersion: msg.expectedTaskVersion || targetTask.cardVersion,
    });
    if (!claim.ok) {
      if (claim.unresolved) {
        return {
          modal: {
            kind: "resolveUncertainTask",
            title: "Verify Previous Delivery Before Retrying",
            subtitle: "Check the target Orca pane to confirm whether the step was already received:",
            taskId: targetTask.id,
            expectedTaskVersion: claim.unresolved.cardVersion || targetTask.cardVersion,
            projectPath,
            projectName,
          },
        };
      }
      return { toast: claim.error || "Unable to claim workflow step for delivery." };
    }

    const mem = syncProjectSharedMemory({ projectPath, projectName, baseHome });
    const promptText = formatOrcaDagStepPrompt({
      goal: claim.goal,
      task: claim.task,
      projectPath,
      projectName,
      upstreamResults: claim.upstreamResults,
      charter,
      matchedRole,
      memoryFile: mem?.memoryFile || resolveProjectMemoryPaths(projectPath, projectName, baseHome).memoryFile,
      loopState: taskBoard.reviewLoop || null,
      promptBoardVersion: claim.promptBoardVersion,
      promptTaskVersion: claim.promptTaskVersion,
    });

    const delivery = await deliverPromptToOrcaPane({
      targetHarness: claim.task.assignee,
      terminalId: explicitTerminalId,
      prompt: promptText,
    });

    if (!delivery.ok) {
      finishProjectTaskDispatch({
        ...scope,
        token: claim.token,
        outcome: "not_sent",
        error: delivery.error || delivery.reason || "Orca pane did not accept prompt.",
      });
      return delivery.needsTargetChoice
        ? {
            modal: {
              kind: "pickOrcaPane",
              title: `Send Step to ${HARNESS_NAMES[claim.task.assignee] || claim.task.assignee}`,
              subtitle: delivery.error || delivery.reason || "Choose an open Orca pane or copy the task prompt:",
              taskId: claim.task.id,
              expectedTaskVersion: getProjectTaskBoard({
                projectPath,
                projectName,
                baseHome,
                includeCardVersion: true,
              }).tasks.find((t) => t.id === claim.task.id)?.cardVersion,
              projectPath,
              projectName,
              targetHarness: claim.task.assignee,
              panes: delivery.panes || state.orcaPanes,
              prompt: promptText,
            },
          }
        : { toast: delivery.error || "Delivery cancelled." };
    }

    const verdict = classifyTaskDeliveryReceipt(
      { ok: true, accepted: true, sessionId: delivery.sessionId, via: "extension" },
      explicitTerminalId ? `orca:${explicitTerminalId}` : ""
    );
    finishProjectTaskDispatch({
      ...scope,
      token: claim.token,
      outcome: verdict.outcome,
      sessionId: verdict.deliveredSid || delivery.sessionId,
    });
    recordProjectCoordinationEvent(
      projectPath,
      {
        intent: "handoff",
        fromHarness: "orca",
        toHarness: delivery.harness,
        targetLabel: claim.task.title,
        note: `Dispatched to Orca pane "${delivery.title}"`,
      },
      { projectName, baseHome }
    );
    return { toast: `Sent "${claim.task.title}" to Orca pane: ${delivery.title}` };
  }

  // 一键在 Orca 与三家本地客户端中同步注册 42 个 MCP 协同工具、全局规则与精选项目层级
  function syncAllMcpAndRules() {
    const scriptPath = ensureStandaloneMcpServerScript({ pluginRoot, baseHome });
    const reg = scriptPath
      ? registerBuiltinHubMcpServer({ serverScriptPath: scriptPath, baseHome })
      : { ok: false, registered: [] };
    const orcaReg = scriptPath
      ? registerOrcaBotToolsMcpServer({ serverScriptPath: scriptPath, baseHome, forceCreateDir: false })
      : { ok: false, updated: false };
    const guidance = ensureMcpToolGuidanceInHarnesses(baseHome);
    const rulesFile = ensureSharedGlobalRulesFile(baseHome);
    const rulesSync = syncGlobalRulesToHarnesses({ sourceFile: rulesFile, baseHome });
    const cat = discoverMcpCatalog(baseHome);
    if (cat.servers.length > 0) {
      syncMcpServers({
        servers: cat.servers,
        targetHarnesses: ["antigravity", "codex", "claude"],
        baseHome,
      });
    }
    if (allowOrcaCli) {
      const snap = registry.loadAll({
        enabledHarnesses: state.enabledHarnesses,
        maxSessionsPerHarness: 50,
        hideAutomatedReviews: true,
      });
      state.orcaWorkspaceMap = syncCuratedProjectsToOrca({
        projects: (snap.projects || []).filter((p) => !p.isVirtual),
        baseHome,
        allowCli: allowOrcaCli,
      });
    }
    return {
      ok: Boolean(scriptPath),
      scriptPath,
      registered: reg.registered || [],
      orcaBotToolsUpdated: Boolean(orcaReg.updated),
      orcaBotToolsPath: orcaReg.botToolsPath || "",
      orcaWorkspacesSynced: (state.orcaWorkspaceMap?.workspaces || []).length,
      guidanceUpdated: guidance.updated || [],
      syncedHarnesses: rulesSync.syncedHarnesses || [],
    };
  }

  // 刷新每日 AI 简报（先回缓存，过期或强刷时后台异步拉取并通过 hub.changed 推送）
  function readBriefingState(force = false) {
    const cached = news.getCachedEdition(state.customFeeds);
    if (cached) state.briefingEdition = cached;
    const loading = force || !news.isFresh(cached, state.customFeeds);
    state.briefingLoading = loading;
    if (loading) {
      news
        .getEdition({ force, customFeeds: state.customFeeds })
        .then((edition) => {
          state.briefingEdition = edition || cached;
          state.briefingLoading = false;
          bumpState({ source: "briefing" });
        })
        .catch(() => {
          state.briefingLoading = false;
          bumpState({ source: "briefing" });
        });
    }
    return {
      type: "briefingState",
      edition: state.briefingEdition,
      loading: state.briefingLoading,
    };
  }

  // 构造合并会话组的记忆检视模态框数据
  function buildMergedMemoryModalSpec(sessionKey, hubData) {
    const groups = readSessionGroups(baseHome);
    const group =
      groups.find((g) => g.targetKey === sessionKey || (g.sourceKeys || []).includes(sessionKey)) || null;
    if (!group) return null;
    const allKeys = [group.targetKey, ...(group.sourceKeys || [])];
    const members = allKeys.map((k) => {
      const colon = k.indexOf(":");
      const h = k.slice(0, colon);
      const id = k.slice(colon + 1);
      const found = (hubData.sessions || []).find((s) => s.harness === h && s.id === id);
      return {
        key: k,
        harness: h,
        harnessName: HARNESS_NAMES[h] || h,
        title: found?.title || id.slice(0, 12),
        projectName: found?.projectName || "",
      };
    });
    const visibleMemory = (group.memory || [])
      .filter((m) => m && !m.hidden && typeof m.text === "string" && m.text.trim())
      .map((m) => ({
        id: m.id,
        kind: m.kind || "note",
        text: m.text.trim(),
        pinned: Boolean(m.pinned),
      }));
    const contextCopy = [
      `# Merged Session Memory (${members.map((m) => `[${HARNESS_SHORT[m.harness] || m.harness}] ${m.title}`).join(" + ")})`,
      "",
      ...visibleMemory.map(
        (m) => `- **[${String(m.kind).toUpperCase()}${m.pinned ? " · PINNED" : ""}]** ${m.text}`
      ),
    ].join("\n");
    return {
      kind: "mergedMemory",
      title: `Merged Memory · ${members[0]?.title || "Conversation Group"}`,
      subtitle: `${members.length} linked conversations · ${visibleMemory.length} curated memory item(s)`,
      targetKey: group.targetKey,
      members,
      items: visibleMemory,
      contextCopy,
    };
  }

  // 构建全量项目与会话的快速跳转模态框（⌥⌘P / ⌘K）
  function buildQuickSwitchModalSpec(hubData) {
    const realProjects = (hubData.projects || []).filter((p) => !p.isVirtual);
    const entries = [];
    for (const p of realProjects) {
      entries.push({
        entryKind: "project",
        projectId: p.id,
        projectPath: p.path || "",
        title: p.name,
        meta: p.path || "",
        harness: (p.harnesses || [])[0] || "antigravity",
      });
      for (const s of (p.sessions || []).slice(0, 12)) {
        entries.push({
          entryKind: "session",
          harness: s.harness,
          sessionId: s.id,
          projectId: p.id,
          projectPath: p.path || "",
          title: s.title,
          meta: `${p.name} · ${HARNESS_SHORT[s.harness] || s.harness}`,
        });
      }
    }
    for (const s of (hubData.standaloneSessions || []).slice(0, 12)) {
      entries.push({
        entryKind: "session",
        harness: s.harness,
        sessionId: s.id,
        projectId: "",
        projectPath: "",
        title: s.title,
        meta: `Standalone · ${HARNESS_SHORT[s.harness] || s.harness}`,
      });
    }
    return {
      kind: "omniSearch",
      title: "Quick Switch · Projects & Conversations",
      subtitle: "Jump simultaneously across Hub, Orca Left Workspace & Center Stage",
      entries,
    };
  }

  // 处理来自 Orca Nexus & Workflow 面板的全部交互消息
  async function handleNexusMessage(msg = {}) {
    if (!msg || typeof msg !== "object") return { messages: [], seq: state.seq };
    await refreshOrcaPanes();
    const outgoing = [];
    let modal = null;
    let toast = "";
    let domAction = null;

    const pushFreshBoard = () => {
      const { board } = buildFullSnapshot();
      outgoing.push({ type: "nexusState", board });
      return board;
    };

    switch (msg.type) {
      case "ready": {
        pushFreshBoard();
        outgoing.push(readBriefingState(false));
        break;
      }

      case "focusDashboardProject": {
        state.focusedProjectId = String(msg.projectId || "");
        state.focusedProjectPath = String(msg.projectPath || "");
        state.manualSelection = {
          sessionKey: "",
          projectId: state.focusedProjectId,
          projectPath: state.focusedProjectPath,
        };
        if (state.focusedProjectPath) {
          await focusOrcaWorkspaceByPath(state.focusedProjectPath);
        }
        pushFreshBoard();
        bumpState({ source: "focusProject" });
        break;
      }

      case "openOmniSearch": {
        const { hubData } = buildFullSnapshot();
        modal = buildQuickSwitchModalSpec(hubData);
        break;
      }

      case "openProjectTerminal": {
        const currentSnap = buildFullSnapshot().board;
        const projPath = String(msg.projectPath || currentSnap.effectiveProjectPath || "");
        const ws = resolveOrcaWorkspaceForPath(projPath) || state.orcaWorkspaceMap?.workspaces?.[0];
        if (ws?.workspaceId) {
          await hostCall("workspace.open", { workspaceId: ws.workspaceId });
          const created = await hostCall("terminal.create", {
            workspaceId: ws.workspaceId,
            title: msg.projectName || path.basename(projPath || ws.path) || "Shell",
          });
          if (created?.terminalId) {
            await hostCall("terminal.focus", { terminalId: created.terminalId });
            toast = `Opened project terminal in Orca center stage (${msg.projectName || path.basename(projPath || ws.path)}).`;
          }
        } else {
          toast = "Sync or open a project workspace in Orca first.";
        }
        break;
      }

      case "editWorkflowTaskInline": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath ?? currentSnap.effectiveProjectPath ?? "");
        const projectName = String(msg.projectName ?? currentSnap.effectiveProjectName ?? "");
        const projectId = String(msg.projectId ?? currentSnap.focusedProject?.id ?? "");
        const clientActionId = String(msg.clientActionId || "");
        if (projectPath && !isOpenableFolder(projectPath)) {
          outgoing.push({
            type: "workflowEditResult",
            ok: false,
            error: "Project folder is unavailable on disk.",
            clientActionId,
            projectId,
            projectPath,
            taskId: msg.taskId || "",
          });
          pushFreshBoard();
          break;
        }
        const editRes = editWorkflowTaskFromNexus({
          projectPath,
          projectName,
          baseHome,
          mode: msg.mode === "add" ? "add" : "edit",
          taskId: String(msg.taskId || ""),
          expectedTaskVersion: String(msg.expectedTaskVersion || ""),
          assignee: String(msg.assignee || ""),
          ...(msg.title !== undefined ? { title: msg.title } : {}),
          ...(Array.isArray(msg.dependsOn) ? { dependsOn: msg.dependsOn } : {}),
          ...(msg.targetSessionId !== undefined ? { targetSessionId: msg.targetSessionId } : {}),
          ...(msg.targetSessionTitle !== undefined ? { targetSessionTitle: msg.targetSessionTitle } : {}),
        });
        if (!editRes.ok) {
          outgoing.push({
            type: "workflowEditResult",
            ok: false,
            error: editRes.error,
            clientActionId,
            projectId,
            projectPath,
            taskId: msg.taskId || "",
          });
          pushFreshBoard();
          break;
        }
        try {
          const editedTask = editRes.task;
          const curCharter = projectPath
            ? getProjectCollaborationCharter({ projectPath, projectName, baseHome })
            : null;
          if (curCharter && editedTask?.role && curCharter.roles.some((r) => r.id === editedTask.role)) {
            const updatedRoles = curCharter.roles.map((r) =>
              r.id === editedTask.role
                ? {
                    ...r,
                    harness: editedTask.assignee,
                    sessionId: editedTask.targetSessionId || "",
                    sessionTitle: editedTask.targetSessionTitle || "",
                    permission:
                      r.permission === "workspace-write" && editedTask.assignee !== "codex"
                        ? "review"
                        : r.permission,
                  }
                : r
            );
            saveProjectCollaborationCharter({
              projectPath,
              projectName,
              baseHome,
              presetId: curCharter.presetId,
              presetName: curCharter.presetName,
              protocolNote: curCharter.protocolNote,
              roles: updatedRoles,
              ...(curCharter.reviewLoop ? { reviewLoop: curCharter.reviewLoop } : {}),
              expectedRevision: curCharter.revision,
            });
          }
          if (projectPath) {
            syncProjectSharedMemory({ projectPath, projectName, baseHome });
          }
        } catch {}

        const freshTask = getProjectTaskBoard({
          projectPath,
          projectName,
          baseHome,
          includeCardVersion: true,
        }).tasks.find((t) => t.id === editRes.task.id);
        outgoing.push({
          type: "workflowEditResult",
          ok: true,
          clientActionId,
          projectId,
          projectPath,
          taskId: editRes.task.id,
          cardVersion: freshTask?.cardVersion || editRes.cardVersion,
        });
        const refreshedBoard = pushFreshBoard();
        if (msg.dispatchNow && freshTask && projectPath) {
          const dispRes = await dispatchTaskToOrca(
            {
              projectPath,
              projectName,
              taskId: freshTask.id,
              expectedTaskVersion: freshTask.cardVersion,
            },
            refreshedBoard
          );
          if (dispRes.modal) modal = dispRes.modal;
          if (dispRes.toast) toast = dispRes.toast;
          pushFreshBoard();
        }
        bumpState({ source: "editWorkflowTask" });
        break;
      }

      case "setDagTaskStatus":
      case "cycleDagTaskStatus": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath ?? currentSnap.effectiveProjectPath ?? "");
        const projectName = String(msg.projectName ?? currentSnap.effectiveProjectName ?? "");
        const order = ["proposed", "approved", "in_progress", "review_gate", "done"];
        const curIdx = order.indexOf(String(msg.currentStatus || "proposed"));
        const nextStatus =
          msg.type === "setDagTaskStatus" && order.includes(String(msg.nextStatus || ""))
            ? String(msg.nextStatus)
            : order[(curIdx + 1) % order.length];
        const task = getProjectTaskBoard({ projectPath, projectName, baseHome, includeCardVersion: true }).tasks.find(
          (t) => t.id === msg.taskId
        );
        if (nextStatus === "done" && task?.resultSummary && isBlockingVerdictSummary(task.resultSummary)) {
          toast = "Cannot mark step done while resultSummary indicates unresolved blockers or request-changes.";
          pushFreshBoard();
          break;
        }
        let humanDecision = false;
        if (task && (task.checkpointRequired || (nextStatus === "done" && isDeliveryGatedTask(task)))) {
          if (msg.confirmed !== true) {
            modal = {
              kind: "confirmTaskStatus",
              title: task.checkpointRequired ? "Approve Protected Checkpoint?" : `Confirm "${nextStatus}" Status?`,
              subtitle: projectPath,
              body: taskDetails(task),
              confirmLabel: `Confirm ${nextStatus}`,
              payload: {
                ...msg,
                type: "setDagTaskStatus",
                nextStatus,
                confirmed: true,
              },
            };
            pushFreshBoard();
            break;
          }
          humanDecision = true;
        }
        const res = updateProjectTaskStatus({
          humanDecision,
          source: "nexus-ui",
          projectPath,
          projectName,
          baseHome,
          taskId: msg.taskId,
          expectedStatus: msg.currentStatus,
          status: nextStatus,
          expectedTaskVersion: msg.expectedTaskVersion || "",
        });
        if (!res.ok) toast = res.error || "Unable to update step status.";
        pushFreshBoard();
        bumpState({ source: "taskStatus" });
        break;
      }

      case "dispatchDagTask": {
        const currentSnap = buildFullSnapshot().board;
        const dispRes = await dispatchTaskToOrca(msg, currentSnap);
        if (dispRes.modal) modal = dispRes.modal;
        if (dispRes.toast) toast = dispRes.toast;
        pushFreshBoard();
        bumpState({ source: "dispatchTask" });
        break;
      }

      case "resolveTaskDispatch": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath ?? currentSnap.effectiveProjectPath ?? "");
        const projectName = String(msg.projectName ?? currentSnap.effectiveProjectName ?? "");
        const scope = { projectPath, projectName, taskId: msg.taskId, baseHome };
        const claim = claimProjectTaskDispatch({ ...scope, expectedTaskVersion: msg.expectedTaskVersion });
        if (!claim.ok && claim.unresolved) {
          finishProjectTaskDispatch({
            ...scope,
            token: claim.unresolved.token,
            outcome: msg.outcome === "sent" ? "sent" : "not_sent",
          });
        } else if (!claim.ok && claim.error) {
          toast = claim.error;
        }
        pushFreshBoard();
        bumpState({ source: "resolveDispatch" });
        break;
      }

      case "workflowAction": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath ?? currentSnap.effectiveProjectPath ?? "");
        const projectName = String(msg.projectName ?? currentSnap.effectiveProjectName ?? "");
        if (!projectPath || !isOpenableFolder(projectPath)) {
          toast = "Select an openable local project folder to run automated CLI workflows.";
          pushFreshBoard();
          break;
        }
        const scope = { projectPath, projectName, baseHome };
        const rawBoard = getProjectTaskBoard({ ...scope, includeCardVersion: true });
        const charter = getProjectCollaborationCharter(scope);
        const action = String(msg.action || "");

        if (action === "details") {
          const text = buildWorkflowReport({ projectPath, projectName }, rawBoard, null);
          modal = {
            kind: "readOnlyDoc",
            title: `Workflow Log · ${projectName || path.basename(projectPath)}`,
            subtitle: projectPath,
            body: text,
          };
          pushFreshBoard();
          break;
        }

        if (msg.confirmed !== true && !["pause"].includes(action)) {
          const activeTask = rawBoard.tasks.find((t) => t.id === rawBoard.workflow?.taskId) || null;
          if (action === "start") {
            modal = {
              kind: "startWorkflow",
              title: `Run Workflow Plan · ${projectName || path.basename(projectPath)}`,
              subtitle: projectPath,
              body: buildWorkflowReport({ projectPath, projectName }, rawBoard, null),
              version: msg.version || rawBoard.version,
              projectPath,
              projectName,
              defaultMaxRounds: charter?.reviewLoop?.enabled ? charter.reviewLoop.maxRounds || 3 : 3,
              loopEnabled: Boolean(charter?.reviewLoop?.enabled || rawBoard.reviewLoop?.enabled),
            };
            pushFreshBoard();
            break;
          }
          if (action === "revise") {
            modal = {
              kind: "reviseWorkflow",
              title: "Request Changes on Current Step",
              subtitle: activeTask ? `${activeTask.title} (${activeTask.assignee})` : projectPath,
              body: rawBoard.workflow?.pendingResult || (activeTask ? taskDetails(activeTask) : ""),
              version: msg.version || rawBoard.version,
              projectPath,
              projectName,
            };
            pushFreshBoard();
            break;
          }
          if (action === "transfer") {
            const others = state.enabledHarnesses.filter((h) => h !== rawBoard.workflow?.engine);
            modal = {
              kind: "transferWorkflow",
              title: "Change Assistant for Current Read-Only Step",
              subtitle: activeTask ? activeTask.title : projectPath,
              engines: others,
              version: msg.version || rawBoard.version,
              projectPath,
              projectName,
            };
            pushFreshBoard();
            break;
          }
          modal = {
            kind: "confirmWorkflowAction",
            title: `Confirm "${action}" on Workflow?`,
            subtitle: projectPath,
            body:
              action === "accept" && rawBoard.workflow?.pendingResult
                ? rawBoard.workflow.pendingResult
                : activeTask
                  ? taskDetails(activeTask)
                  : buildWorkflowReport({ projectPath, projectName }, rawBoard, null),
            confirmLabel:
              {
                approve: "Run step",
                accept: "Accept result",
                retry: "Retry step",
                stop: "Stop workflow",
                discard: "Discard unfinished tasks",
              }[action] || `Confirm ${action}`,
            payload: { ...msg, confirmed: true, version: msg.version || rawBoard.version },
          };
          pushFreshBoard();
          break;
        }

        try {
          const enabled = state.enabledHarnesses.filter((e) => Boolean(registry.get(e)?.resolveCliBinary(null)));
          const wfOpts = {
            enabled,
            ...(msg.checkpoints !== undefined ? { checkpoints: Boolean(msg.checkpoints) } : {}),
            ...(msg.fallback !== undefined ? { fallback: Boolean(msg.fallback) } : {}),
            ...(msg.maxReviewRounds !== undefined ? { maxReviewRounds: Number(msg.maxReviewRounds) || 0 } : {}),
            ...(msg.feedback !== undefined ? { feedback: String(msg.feedback || "") } : {}),
            ...(msg.engine ? { engine: String(msg.engine) } : {}),
          };
          await runner.decide(scope, msg.version || rawBoard.version, action, wfOpts);
          toast = `Workflow ${action} applied.`;
        } catch (err) {
          toast = err?.message || String(err);
        }
        pushFreshBoard();
        bumpState({ source: "workflowAction" });
        break;
      }

      case "openProjectMemory": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath ?? currentSnap.effectiveProjectPath ?? "");
        const projectName = String(msg.projectName ?? currentSnap.effectiveProjectName ?? "Workspace");
        const memSync = syncProjectSharedMemory({ projectPath, projectName, baseHome });
        const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
        const content = fs.existsSync(memPaths.memoryFile)
          ? fs.readFileSync(memPaths.memoryFile, "utf8")
          : memSync?.content || "";
        modal = {
          kind: "editMemory",
          title: `SHARED_MEMORY.md · ${projectName || "Workspace"}`,
          subtitle: memPaths.memoryFile,
          filePath: memPaths.memoryFile,
          projectPath,
          projectName,
          body: content,
        };
        break;
      }

      case "saveProjectMemory": {
        const projectPath = String(msg.projectPath || "");
        const projectName = String(msg.projectName || "Workspace");
        const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
        fs.mkdirSync(path.dirname(memPaths.memoryFile), { recursive: true, mode: 0o700 });
        atomicWriteTextSync(memPaths.memoryFile, String(msg.content || ""), { defaultMode: 0o600 });
        toast = `Saved SHARED_MEMORY.md (${projectName})`;
        pushFreshBoard();
        bumpState({ source: "saveMemory" });
        break;
      }

      case "openFile":
      case "openInExternalBrowser":
      case "openFileDiff":
      case "reviewFileDiff": {
        const filePath = String(msg.filePath || "").trim();
        if (!filePath || !fs.existsSync(filePath)) {
          toast = filePath ? `File not found: ${filePath}` : "No file path specified.";
          break;
        }
        const currentSnap = buildFullSnapshot().board;
        const repoRoot = String(msg.repoRoot || currentSnap.effectiveProjectPath || path.dirname(filePath));
        const matchedWs = resolveOrcaWorkspaceForPath(filePath) || resolveOrcaWorkspaceForPath(repoRoot);
        if ((msg.type === "openFile" || msg.type === "openInExternalBrowser") && !fs.statSync(filePath).isDirectory()) {
          const openedInOrca = await openFileInOrcaCenterEditor(filePath, repoRoot);
          const fileAction = {
            kind: "openFileInOrca",
            filePath,
            repoRoot,
            workspaceId: matchedWs?.workspaceId || "",
            openedByHost: Boolean(openedInOrca),
          };
          emitBroadcast("orca.domAction", fileAction);
          if (openedInOrca || matchedWs || state.embeddedPrismActive) {
            return {
              seq: state.seq,
              messages: outgoing,
              domAction: fileAction,
            };
          }
        }
        if (msg.type === "openFileDiff" && !fs.statSync(filePath).isDirectory() && state.embeddedPrismActive) {
          const diffAction = {
            kind: "openDiffInOrca",
            filePath,
            repoRoot,
            workspaceId: matchedWs?.workspaceId || "",
          };
          emitBroadcast("orca.domAction", diffAction);
          return {
            seq: state.seq,
            messages: outgoing,
            domAction: diffAction,
          };
        }
        let body = "";
        if (msg.type === "openFileDiff" || msg.type === "reviewFileDiff") {
          try {
            const diff = collectScopedGitDiff(repoRoot, [filePath], 64 * 1024);
            body = diff?.diffText || "";
          } catch {}
        }
        if (!body) {
          try {
            const st = fs.statSync(filePath);
            body = st.isDirectory()
              ? (listDirectoryEntries(filePath, 120).entries || [])
                  .map((e) => `${e.isDirectory ? "[DIR] " : "      "}${e.name}`)
                  .join("\n")
              : fs.readFileSync(filePath, "utf8").slice(0, 64 * 1024);
          } catch (err) {
            body = `Unable to preview file: ${err?.message || String(err)}`;
          }
        }
        if (msg.type === "reviewFileDiff") {
          const reviewPrompt = [
            `Please review the uncommitted changes in \`${filePath}\` for bugs, edge cases, and regressions:`,
            "",
            "```diff",
            body.slice(0, 24000),
            "```",
          ].join("\n");
          modal = {
            kind: "sendPromptToPane",
            title: `AI Diff Review · ${path.basename(filePath)}`,
            subtitle: filePath,
            panes: state.orcaPanes,
            prompt: reviewPrompt,
          };
        } else {
          modal = {
            kind: "readOnlyDoc",
            title: `${msg.type === "openFileDiff" ? "Git Diff · " : ""}${path.basename(filePath)}`,
            subtitle: filePath,
            filePath,
            repoRoot,
            body,
          };
        }
        break;
      }

      case "openFileInOrcaDirect": {
        const fp = String(msg.filePath || "");
        const rr = String(msg.repoRoot || "");
        const ws = resolveOrcaWorkspaceForPath(fp) || resolveOrcaWorkspaceForPath(rr);
        const opened = await openFileInOrcaCenterEditor(fp, rr);
        const fileAction = { kind: "openFileInOrca", filePath: fp, repoRoot: rr, workspaceId: ws?.workspaceId || "" };
        emitBroadcast("orca.domAction", fileAction);
        return {
          seq: state.seq,
          messages: outgoing,
          domAction: fileAction,
          ...(opened ? {} : {}),
        };
      }

      case "collaborate": {
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath || currentSnap.effectiveProjectPath || "");
        const projectName = String(msg.projectName || currentSnap.effectiveProjectName || "Workspace");
        const targetHarness = String(msg.preselectedTargetHarness || "");
        const collab = await buildCollaborativeActionPayload({
          intent: msg.preselectedIntent || "handoff",
          targetKind: msg.filePath ? "file" : msg.sessionTitle || msg.sessionId ? "session" : "project",
          ...(msg.filePath ? { targetFilePath: msg.filePath } : {}),
          ...(msg.sessionTitle || msg.sessionId
            ? {
                sourceSession: {
                  id: msg.sessionId || "orca-src",
                  harness: msg.sourceHarness || "claude",
                  title: msg.sessionTitle || msg.sessionId || projectName,
                  projectPath,
                  projectName,
                },
              }
            : {}),
          targetHarness: targetHarness || "claude",
          projectPath,
          projectName,
          userNote: msg.focusGoal || "",
          baseHome,
        });
        modal = {
          kind: "sendPromptToPane",
          title: `Relay Context${targetHarness ? ` → ${HARNESS_NAMES[targetHarness] || targetHarness}` : ""}`,
          subtitle: projectPath || projectName,
          targetHarness,
          projectPath,
          panes: state.orcaPanes,
          prompt: collab.prompt,
        };
        break;
      }

      case "deliverModalPromptToPane": {
        if (msg.spawnNewPane) {
          const spawned = await spawnAgentTerminalInOrca({
            harness: String(msg.targetHarness || "claude"),
            isNew: true,
            projectPath: String(msg.projectPath || state.focusedProjectPath || ""),
            title: `${HARNESS_SHORT[msg.targetHarness] || "Agent"} · Relay`,
          });
          if (!spawned.ok) {
            toast = spawned.error;
          } else {
            toast = `Launched ${HARNESS_NAMES[msg.targetHarness] || "Agent"} pane in Orca center stage.`;
          }
          pushFreshBoard();
          bumpState({ source: "spawnPane" });
          break;
        }
        const res = await deliverPromptToOrcaPane({
          targetHarness: String(msg.targetHarness || ""),
          terminalId: String(msg.terminalId || ""),
          prompt: String(msg.prompt || ""),
        });
        toast = res.ok
          ? `Sent prompt to Orca pane: ${res.title}`
          : res.error || res.reason || "Could not deliver prompt to Orca pane.";
        pushFreshBoard();
        break;
      }

      case "refreshBriefing": {
        pushFreshBoard();
        outgoing.push(readBriefingState(true));
        break;
      }

      case "askAiRead": {
        const item = msg.item || {};
        const itemId = String(item.id || "");
        outgoing.push({ type: "aiReadStarted", itemId, harnessName: "Orca Pane" });
        let excerpt = "";
        if (item.link && /^https?:\/\//i.test(item.link)) {
          try {
            excerpt = await fetchArticleExcerpt(item.link);
          } catch {}
        }
        const deepReadPrompt = [
          `# Deep Read: ${item.title || "AI Dispatch"}`,
          item.link ? `Source: ${item.link}` : "",
          item.summary ? `\nSummary: ${item.summary}` : "",
          excerpt ? `\nExcerpt:\n${excerpt.slice(0, 12000)}` : "",
          "\nExplain the core technical mechanism, key trade-offs, and practical takeaways concisely.",
        ]
          .filter(Boolean)
          .join("\n");
        const sent = await deliverPromptToOrcaPane({ prompt: deepReadPrompt });
        if (sent.ok) {
          outgoing.push({ type: "aiReadResult", itemId, ok: true, harnessName: sent.title });
          toast = `Sent Deep Read to Orca pane: ${sent.title}`;
        } else {
          outgoing.push({ type: "aiReadResult", itemId, ok: true, copied: true });
          modal = {
            kind: "sendPromptToPane",
            title: `Deep Read · ${item.title || "Article"}`,
            subtitle: item.link || "",
            panes: state.orcaPanes,
            prompt: deepReadPrompt,
          };
        }
        break;
      }

      case "openSetup":
      case "openFeedSettings": {
        const syncRes = syncAllMcpAndRules();
        modal = {
          kind: "hubSettings",
          title: "Multi-Harness Hub · Orca Environment & Topology Sync",
          subtitle: syncRes.scriptPath || "Standalone MCP Server",
          orcaPanesCount: state.orcaPanes.length,
          syncSummary: syncRes,
          customFeeds: state.customFeeds,
        };
        break;
      }

      case "saveOrcaHubSettings": {
        if (Array.isArray(msg.customFeeds)) {
          state.customFeeds = msg.customFeeds.map((u) => String(u || "").trim()).filter((u) => /^https?:\/\//i.test(u));
        }
        const syncRes = syncAllMcpAndRules();
        toast = `Synced MCP, rules & ${syncRes.orcaWorkspacesSynced || 0} Orca workspace(s).`;
        pushFreshBoard();
        outgoing.push(readBriefingState(true));
        bumpState({ source: "saveSettings" });
        break;
      }

      case "openSession": {
        const rawSid = String(msg.sessionId || "");
        const targetHarness = String(msg.harness || "claude");
        if (rawSid.startsWith("orca:")) {
          const tid = rawSid.slice(5);
          await hostCall("terminal.focus", { terminalId: tid });
          const focusAct = { kind: "focusTerminal", terminalId: tid };
          emitBroadcast("orca.domAction", focusAct);
          return {
            seq: state.seq,
            messages: outgoing,
            toast: `Focused Orca pane (${tid}).`,
            domAction: focusAct,
          };
        }
        const matchedLive = state.orcaPanes.find(
          (p) => p.nativeSessionId === rawSid || (p.harness === targetHarness && p.terminalId === rawSid)
        );
        if (matchedLive) {
          await hostCall("terminal.focus", { terminalId: matchedLive.terminalId });
          const focusAct = { kind: "focusTerminal", terminalId: matchedLive.terminalId };
          emitBroadcast("orca.domAction", focusAct);
          return {
            seq: state.seq,
            messages: outgoing,
            toast: `Focused live Orca pane: ${matchedLive.title}`,
            domAction: focusAct,
          };
        }
        const hubSnap = registry.loadAll({ enabledHarnesses: state.enabledHarnesses, maxSessionsPerHarness: 50 });
        const found = (hubSnap.sessions || []).find((s) => s.harness === targetHarness && s.id === rawSid);
        const targetProjectPath = String(msg.projectPath || found?.projectPath || state.focusedProjectPath || "");
        if (targetProjectPath) {
          await focusOrcaWorkspaceByPath(targetProjectPath);
        }
        const matchedWs = targetProjectPath ? resolveOrcaWorkspaceForPath(targetProjectPath) : null;
        if (found) {
          const convAction = buildOrcaConversationOpenPayload(found, {
            projectPath: targetProjectPath,
            workspaceId: matchedWs?.workspaceId || "",
            baseHome,
          });
          emitBroadcast("orca.domAction", convAction);
          if (state.embeddedPrismActive || matchedWs) {
            return {
              seq: state.seq,
              messages: outgoing,
              domAction: convAction,
            };
          }
        }
        const resumePrompt = await buildCollaborativeActionPayload({
          intent: "continue",
          targetKind: found ? "session" : "project",
          ...(found ? { sourceSession: found } : {}),
          targetHarness,
          projectPath: targetProjectPath,
          projectName: found?.projectName || "",
          userNote: found?.summary || "",
          baseHome,
        });
        modal = {
          kind: "sendPromptToPane",
          title: `Continue "${found?.title || rawSid}" in Orca Center Stage`,
          subtitle: `${HARNESS_NAMES[targetHarness] || targetHarness} · ${targetProjectPath || "Standalone"}`,
          targetHarness,
          sessionId: rawSid,
          projectPath: targetProjectPath,
          canResumeCli: targetHarness === "claude" || targetHarness === "codex",
          panes: state.orcaPanes,
          prompt: resumePrompt.prompt,
        };
        break;
      }

      default: {
        pushFreshBoard();
        break;
      }
    }

    return {
      seq: state.seq,
      messages: outgoing,
      ...(modal ? { modal } : {}),
      ...(toast ? { toast } : {}),
    };
  }

  // 处理来自真实 VS Code `media/agentSessionsSidebar.js` 的全部交互消息（项目树、3D 像素棱镜焦点、合并记忆、Git 文件树与 Orca 三栏联动）
  async function handleSidebarMessage(msg = {}) {
    if (!msg || typeof msg !== "object") return { messages: [], seq: state.seq };
    await refreshOrcaPanes();
    const outgoing = [];
    let modal = null;
    let toast = "";
    let domAction = null;

    const pushSidebarState = (initialLoad = false) => {
      const { hubData } = buildFullSnapshot({ syncOrcaTopology: initialLoad });
      const stateMsg = buildSidebarStateMessage({ hubData, initialLoad });
      outgoing.push(stateMsg);
      return { hubData, stateMsg };
    };

    switch (msg.type) {
      case "ready": {
        pushSidebarState(true);
        for (const dir of state.expandedDirs) {
          outgoing.push(buildDirEntriesMessage(dir));
        }
        break;
      }

      case "selectProjectRow":
      case "openProjectFolder":
      case "dropOpenProject": {
        if (Number.isFinite(msg.clickSequence)) state.clickSequence = msg.clickSequence;
        const projPath = String(msg.projectPath || msg.path || "");
        const projId = String(msg.projectId || "");
        state.focusedProjectId = projId;
        state.focusedProjectPath = projPath;
        state.manualSelection = {
          sessionKey: "",
          projectId: projId,
          projectPath: projPath,
        };
        if (projPath) {
          const switched = await focusOrcaWorkspaceByPath(projPath);
          const ws = resolveOrcaWorkspaceForPath(projPath);
          domAction = {
            kind: "revealLiveStage",
            projectPath: projPath,
            workspaceId: ws?.workspaceId || "",
          };
          emitBroadcast("orca.domAction", domAction);
          if (switched && msg.type === "openProjectFolder") {
            toast = `Switched Orca workspace to ${path.basename(projPath)}`;
          }
        }
        pushSidebarState(false);
        bumpState({ source: "sidebarSelectProject" });
        break;
      }

      case "switchHarness": {
        const hid = String(msg.harness || "");
        if (ENGINES.includes(hid)) {
          state.activeHarness = hid;
        }
        pushSidebarState(false);
        break;
      }

      case "openSession":
      case "openInTerminal":
      case "newSession": {
        if (Number.isFinite(msg.clickSequence)) state.clickSequence = msg.clickSequence;
        const targetHarness = String(msg.harness || state.activeHarness || "antigravity");
        const rawSid = String(msg.sessionId || "");
        state.activeHarness = targetHarness;

        if (rawSid) {
          const key = `${targetHarness}:${rawSid}`;
          state.manualSelection = {
            sessionKey: key,
            projectId: "",
            projectPath: String(msg.projectPath || ""),
          };
          state.seenAtByKey.set(key, Date.now());
        }

        const { hubData } = buildFullSnapshot();
        const found = rawSid
          ? (hubData.sessions || []).find((s) => s.harness === targetHarness && s.id === rawSid)
          : null;
        const targetProjectPath = String(msg.projectPath || found?.projectPath || state.focusedProjectPath || "");
        if (targetProjectPath) {
          state.focusedProjectPath = targetProjectPath;
          const matchedProj = (hubData.projects || []).find(
            (p) => !p.isVirtual && p.path && normalizePath(p.path).toLowerCase() === normalizePath(targetProjectPath).toLowerCase()
          );
          if (matchedProj) state.focusedProjectId = matchedProj.id;
          await focusOrcaWorkspaceByPath(targetProjectPath);
        }

        const matchedWs = targetProjectPath ? resolveOrcaWorkspaceForPath(targetProjectPath) : null;
        if (msg.type === "newSession" || msg.type === "openInTerminal") {
          const launched = await spawnAgentTerminalInOrca({
            harness: targetHarness,
            sessionId: rawSid,
            isNew: msg.type === "newSession",
            projectPath: targetProjectPath,
            title: found?.title || "",
          });
          toast = launched.ok
            ? `${msg.type === "newSession" ? "Launched new" : "Resumed"} ${HARNESS_NAMES[targetHarness] || targetHarness} in Orca center stage.`
            : launched.error;
          domAction = {
            kind: "revealLiveStage",
            projectPath: targetProjectPath,
            workspaceId: matchedWs?.workspaceId || "",
            harness: targetHarness,
            sessionId: rawSid,
          };
        } else if (rawSid) {
          const liveMatch = state.orcaPanes.find(
            (p) => p.nativeSessionId === rawSid || (p.harness === targetHarness && p.title === found?.title)
          );
          if (liveMatch) {
            await hostCall("terminal.focus", { terminalId: liveMatch.terminalId });
            domAction = {
              kind: "focusTerminal",
              terminalId: liveMatch.terminalId,
              workspaceId: matchedWs?.workspaceId || "",
            };
          } else if (found) {
            // 构建完整真实历史对话与关联文件载荷，驱动 Orca 中栏直接打开原生历史会话气泡或完整历史对话面板
            domAction = buildOrcaConversationOpenPayload(found, {
              projectPath: targetProjectPath,
              workspaceId: matchedWs?.workspaceId || "",
              baseHome,
            });
          } else {
            domAction = {
              kind: "revealLiveStage",
              projectPath: targetProjectPath,
              workspaceId: matchedWs?.workspaceId || "",
              harness: targetHarness,
              sessionId: rawSid,
            };
          }
        }

        if (domAction) emitBroadcast("orca.domAction", domAction);

        pushSidebarState(false);
        bumpState({ source: "sidebarOpenSession" });
        break;
      }

      case "resumeCliInOrcaPane": {
        const launched = await spawnAgentTerminalInOrca({
          harness: String(msg.targetHarness || "claude"),
          sessionId: String(msg.sessionId || ""),
          isNew: !msg.sessionId,
          projectPath: String(msg.projectPath || state.focusedProjectPath || ""),
          title: String(msg.title || ""),
        });
        toast = launched.ok
          ? `Opened ${HARNESS_NAMES[msg.targetHarness] || "Agent"} CLI in Orca center stage.`
          : launched.error;
        pushSidebarState(false);
        bumpState({ source: "resumeCli" });
        break;
      }

      case "listFiles": {
        const dirPath = String(msg.dirPath || "");
        if (dirPath) outgoing.push(buildDirEntriesMessage(dirPath));
        break;
      }

      case "collapseDir": {
        state.expandedDirs.delete(String(msg.dirPath || ""));
        break;
      }

      case "openFile":
      case "openFileDiff":
      case "openInExternalBrowser": {
        const delegated = await handleNexusMessage(msg);
        outgoing.push(...(delegated.messages || []).filter((m) => m.type !== "nexusState"));
        if (delegated.modal) modal = delegated.modal;
        if (delegated.toast) toast = delegated.toast;
        if (delegated.domAction) domAction = delegated.domAction;
        break;
      }

      case "viewMergedMemory":
      case "viewMergedHistory": {
        const key = `${msg.harness}:${msg.sessionId}`;
        const now = Date.now();
        outgoing.push({ type: "mergeReviewed", key, at: now });
        const { hubData } = buildFullSnapshot();
        modal = buildMergedMemoryModalSpec(key, hubData);
        if (!modal) {
          toast = "No merged memory entries found for this conversation.";
        }
        break;
      }

      case "addGroupMemoryNote": {
        const targetKey = String(msg.targetKey || "");
        const text = String(msg.text || "").trim();
        const kind = String(msg.kind || "decision");
        if (targetKey && text) {
          const groups = readSessionGroups(baseHome);
          const group = groups.find((g) => g.targetKey === targetKey);
          if (group) {
            const nextMemory = [
              {
                id: `note-orca-${Date.now()}`,
                custom: true,
                kind,
                text,
                pinned: Boolean(msg.pinned),
              },
              ...(group.memory || []),
            ];
            saveGroupMemory({ baseHome, targetKey, memory: nextMemory });
            toast = "Saved pinned note to merged group memory.";
            const { hubData } = pushSidebarState(false);
            modal = buildMergedMemoryModalSpec(targetKey, hubData);
            bumpState({ source: "saveGroupMemory" });
          }
        }
        break;
      }

      case "dissolveHistoryGroup": {
        const key = `${msg.harness}:${msg.sessionId}`;
        ungroupSession({ baseHome, sessionKey: key });
        registry.invalidateAll();
        toast = "Dissolved merged conversation group (original threads preserved).";
        pushSidebarState(false);
        bumpState({ source: "dissolveGroup" });
        break;
      }

      case "mergeSessionHistories": {
        if (msg.sourceKey && msg.targetKey) {
          mergeSessionGroups({ baseHome, sourceKey: msg.sourceKey, targetKey: msg.targetKey });
          registry.invalidateAll();
          toast = "Merged conversation histories.";
          pushSidebarState(false);
          bumpState({ source: "mergeGroup" });
        } else {
          const targetKey = `${msg.harness}:${msg.sessionId}`;
          const { hubData } = buildFullSnapshot();
          const candidates = (hubData.sessions || [])
            .filter((s) => `${s.harness}:${s.id}` !== targetKey)
            .slice(0, 20)
            .map((s) => ({
              key: `${s.harness}:${s.id}`,
              label: `[${HARNESS_SHORT[s.harness] || s.harness}] ${s.title}`,
              projectName: s.projectName || "Standalone",
            }));
          modal = {
            kind: "pickMergeSource",
            title: "Merge Another Conversation History Into This Thread",
            subtitle: "Original transcripts stay untouched; decisions and progress combine into Merged Memory:",
            targetKey,
            candidates,
          };
        }
        break;
      }

      case "togglePinSession": {
        const prov = registry.get(msg.harness);
        if (prov && typeof prov.setSessionPinned === "function") {
          prov.setSessionPinned(msg.sessionId, Boolean(msg.pinned));
          registry.invalidateAll();
        }
        pushSidebarState(false);
        bumpState({ source: "pinSession" });
        break;
      }

      case "renameSession": {
        const newTitle = String(msg.newTitle || "").trim();
        if (newTitle && msg.harness && msg.sessionId) {
          await registry.renameSession(null, {
            harness: msg.harness,
            sessionId: msg.sessionId,
            newTitle,
          });
          registry.invalidateAll();
          toast = `Renamed conversation to "${newTitle}".`;
        }
        pushSidebarState(false);
        bumpState({ source: "renameSession" });
        break;
      }

      case "renameProject": {
        const newName = String(msg.newName || "").trim();
        if (newName) {
          const { hubData } = buildFullSnapshot();
          const proj = (hubData.projects || []).find((p) => p.id === msg.projectId);
          if (proj) {
            writeProjectAlias(
              {
                projectId: proj.id,
                projectPath: proj.path || "",
                backingProjects: proj.backingProjects || [proj],
              },
              newName,
              baseHome
            );
            if (proj.path) {
              cascadeProjectRenameToMemory(proj.path, proj.name, newName, baseHome);
              const ws = resolveOrcaWorkspaceForPath(proj.path);
              if (ws?.workspaceId) {
                await hostCall("workspace.rename", { workspaceId: ws.workspaceId, name: newName });
              }
            }
            registry.invalidateAll();
            toast = `Renamed project to "${newName}" (synced with Orca sidebar).`;
          }
        }
        pushSidebarState(false);
        bumpState({ source: "renameProject" });
        break;
      }

      case "moveSessionToProject": {
        if (msg.targetProjectPath !== undefined) {
          assignSessionToProject({
            harness: msg.harness,
            sessionId: msg.sessionId,
            projectPath: msg.targetProjectPath || "",
            projectName: msg.targetProjectName || "",
            standalone: !msg.targetProjectPath,
            baseHome,
          });
          registry.invalidateAll();
          toast = msg.targetProjectPath
            ? `Moved conversation to "${msg.targetProjectName || path.basename(msg.targetProjectPath)}".`
            : "Moved conversation to Standalone Conversations.";
          pushSidebarState(false);
          bumpState({ source: "moveSession" });
        } else {
          const { hubData } = buildFullSnapshot();
          const realProjects = (hubData.projects || [])
            .filter((p) => !p.isVirtual && p.path)
            .map((p) => ({ id: p.id, name: p.name, path: p.path }));
          modal = {
            kind: "pickTargetProject",
            title: `Move "${msg.title || "Conversation"}" to Project`,
            subtitle: "Assign this conversation to any curated Hub & Orca project:",
            harness: msg.harness,
            sessionId: msg.sessionId,
            projects: realProjects,
          };
        }
        break;
      }

      case "promoteToProject": {
        const folderPath = String(msg.folderPath || "").trim();
        if (folderPath && isOpenableFolder(folderPath)) {
          registerCustomProject(folderPath, path.basename(folderPath), baseHome);
          if (msg.harness && msg.sessionId) {
            assignSessionToProject({
              harness: msg.harness,
              sessionId: msg.sessionId,
              projectPath: folderPath,
              projectName: path.basename(folderPath),
              baseHome,
            });
          }
          registry.invalidateAll();
          toast = `Promoted "${path.basename(folderPath)}" to Project.`;
          pushSidebarState(true);
          bumpState({ source: "promoteProject" });
        }
        break;
      }

      case "moveProjectIntoFolder": {
        if (msg.projectPath && msg.parentProjectPath !== undefined) {
          moveProjectIntoFolder(msg.projectPath, msg.parentProjectPath || "", baseHome);
          registry.invalidateAll();
          pushSidebarState(false);
          bumpState({ source: "nestProject" });
        }
        break;
      }

      case "forgetOfflineProject": {
        if (msg.projectPath) {
          forgetUnavailableProject(msg.projectPath, baseHome);
          registry.invalidateAll();
          pushSidebarState(false);
          bumpState({ source: "forgetOfflineProject" });
        }
        break;
      }

      case "deleteProject": {
        if (msg.projectPath) {
          hideProjectInTopology(msg.projectId || "", msg.projectPath, baseHome);
          registry.invalidateAll();
          toast = `Hid project "${msg.name || path.basename(msg.projectPath)}" from Hub list (files untouched).`;
          pushSidebarState(false);
          bumpState({ source: "hideProject" });
        }
        break;
      }

      case "createFsEntry": {
        const parentDir = String(msg.parentDir || state.focusedProjectPath || "");
        if (!msg.name) {
          modal = {
            kind: "promptInput",
            title: `New ${msg.isDir ? "Folder" : "File"} in "${path.basename(parentDir) || "Project"}"`,
            subtitle: parentDir,
            placeholder: msg.isDir ? "e.g. experiments" : "e.g. notes.md",
            confirmLabel: `Create ${msg.isDir ? "Folder" : "File"}`,
            payload: { ...msg, parentDir },
          };
          break;
        }
        const created = await createFileSystemEntry(null, {
          baseHome,
          parentDir,
          name: String(msg.name).trim(),
          isDir: Boolean(msg.isDir),
          sessionKey: msg.sessionKey || "",
        });
        if (!created.ok) {
          toast = `Create failed: ${created.error}`;
        } else {
          invalidateGitCache();
          registry.invalidateAll();
          if (!created.isDir) {
            await openFileInOrcaCenterEditor(created.path, parentDir);
          }
          outgoing.push(buildDirEntriesMessage(parentDir));
          toast = `Created "${path.basename(created.path)}".`;
        }
        pushSidebarState(false);
        break;
      }

      case "renameFsEntry": {
        if (msg.oldPath && msg.newName) {
          const res = await renameFileSystemEntry(null, {
            oldPath: msg.oldPath,
            newName: msg.newName,
            baseHome,
          });
          if (!res.ok) {
            toast = `Rename failed: ${res.error}`;
          } else if (!res.unchanged) {
            invalidateRelocationScanCache();
            invalidateGitCache();
            registry.invalidateAll();
            outgoing.push({
              type: "fsEntryRenamed",
              oldPath: res.oldPath,
              newPath: res.newPath,
              foldProjectPaths: FOLD_PROJECT_PATHS,
            });
            const parentDir = path.dirname(res.newPath);
            if (state.expandedDirs.has(parentDir)) {
              outgoing.push(buildDirEntriesMessage(parentDir));
            }
          }
        }
        pushSidebarState(false);
        break;
      }

      case "deleteFsEntry": {
        const targetPath = String(msg.targetPath || "");
        if (!targetPath) break;
        if (msg.confirmed !== true) {
          modal = {
            kind: "confirmTaskStatus",
            title: `Move "${path.basename(targetPath)}" to Trash?`,
            subtitle: targetPath,
            body: `This moves "${targetPath}" to the system Trash.`,
            confirmLabel: "Move to Trash",
            payload: { ...msg, confirmed: true },
          };
          break;
        }
        const del = await deleteFileSystemEntry(null, { targetPath });
        if (!del.ok) {
          toast = `Move to Trash failed: ${del.error}`;
        } else {
          for (const dir of [...state.expandedDirs]) {
            if (hasProjectPrefix(dir, targetPath)) state.expandedDirs.delete(dir);
          }
          invalidateGitCache();
          registry.invalidateAll();
          const parentDir = path.dirname(targetPath);
          if (state.expandedDirs.has(parentDir)) {
            outgoing.push(buildDirEntriesMessage(parentDir));
          }
          toast = `Moved "${path.basename(targetPath)}" to Trash.`;
        }
        pushSidebarState(false);
        break;
      }

      case "revealInFinder":
      case "openOutputFolder": {
        const target = String(msg.targetPath || msg.folderPath || "");
        if (target && fs.existsSync(target)) {
          try {
            if (process.platform === "darwin") {
              execFileSync("/usr/bin/open", msg.type === "revealInFinder" ? ["-R", target] : [target], {
                stdio: "ignore",
                timeout: 4000,
              });
            } else if (process.platform === "win32") {
              const winPath = path.resolve(target);
              execFileSync(
                "explorer.exe",
                msg.type === "revealInFinder" ? [`/select,${winPath}`] : [winPath],
                { stdio: "ignore", timeout: 4000 }
              );
            } else {
              const openDir =
                msg.type === "revealInFinder" && !fs.statSync(target).isDirectory() ? path.dirname(target) : target;
              execFileSync("xdg-open", [openDir], { stdio: "ignore", timeout: 4000 });
            }
          } catch {}
        }
        break;
      }

      case "markAllRead": {
        const now = Date.now();
        const { hubData } = buildFullSnapshot();
        for (const s of hubData.sessions || []) {
          state.seenAtByKey.set(`${s.harness}:${s.id}`, Math.max(now, Number(s.updatedAt) || 0));
        }
        pushSidebarState(false);
        break;
      }

      case "openTerminalAt": {
        const dirPath = String(msg.dirPath || state.focusedProjectPath || "");
        const ws = resolveOrcaWorkspaceForPath(dirPath) || state.orcaWorkspaceMap?.workspaces?.[0];
        if (ws?.workspaceId) {
          await hostCall("workspace.open", { workspaceId: ws.workspaceId });
          const created = await hostCall("terminal.create", {
            workspaceId: ws.workspaceId,
            title: path.basename(dirPath) || "Shell",
          });
          if (created?.terminalId) {
            await hostCall("terminal.focus", { terminalId: created.terminalId });
            toast = `Opened terminal in Orca center stage (${path.basename(dirPath || ws.path)}).`;
          }
        }
        break;
      }

      case "reviewGitDiff": {
        const key = String(msg.sessionKey || "");
        const colon = key.indexOf(":");
        const harness = colon > 0 ? key.slice(0, colon) : state.activeHarness;
        const sid = colon > 0 ? key.slice(colon + 1) : "";
        const { hubData } = buildFullSnapshot();
        const sess = (hubData.sessions || []).find((s) => s.harness === harness && s.id === sid);
        const repoRoot = sess?.gitRepoRoot || sess?.projectPath || state.focusedProjectPath || "";
        if (repoRoot) {
          const diff = collectScopedGitDiff(repoRoot, [], 48 * 1024);
          modal = {
            kind: "sendPromptToPane",
            title: `Review Git Diff · ${path.basename(repoRoot)}`,
            subtitle: repoRoot,
            targetHarness: harness,
            projectPath: repoRoot,
            panes: state.orcaPanes,
            prompt: [
              `Review the current uncommitted Git changes in \`${repoRoot}\` for correctness, edge cases, and regressions:`,
              "",
              "```diff",
              (diff?.diffText || "No uncommitted diff detected.").slice(0, 24000),
              "```",
            ].join("\n"),
          };
        }
        break;
      }

      case "collaborate":
      case "deliverModalPromptToPane":
      case "openProjectMemory":
      case "saveProjectMemory":
      case "openSetup":
      case "saveOrcaHubSettings":
      case "openOmniSearch": {
        const delegated = await handleNexusMessage(msg);
        if (delegated.modal) modal = delegated.modal;
        if (delegated.toast) toast = delegated.toast;
        pushSidebarState(false);
        break;
      }

      case "openWelcome": {
        domAction = { kind: "openCenterDeck", tab: "nexus" };
        emitBroadcast("orca.domAction", domAction);
        bumpState({ source: "openWelcome" });
        break;
      }

      default: {
        pushSidebarState(false);
        break;
      }
    }

    return {
      seq: state.seq,
      messages: outgoing,
      ...(modal ? { modal } : {}),
      ...(toast ? { toast } : {}),
      ...(domAction ? { domAction } : {}),
    };
  }

  // 兼容旧版轻量 sessionsRequest 查询接口（供单元测试与外部探针调用）
  async function handleSessionsRequest(req = {}) {
    await refreshOrcaPanes();
    const action = String(req?.action || "snapshot");
    if (action === "selectProject") {
      await handleSidebarMessage({
        type: "selectProjectRow",
        projectId: req.projectId,
        projectPath: req.projectPath,
      });
      return {
        ok: true,
        seq: state.seq,
        focusedProjectId: state.focusedProjectId,
        focusedProjectPath: state.focusedProjectPath,
      };
    }
    if (action === "listFiles") {
      return listDirectoryEntries(String(req.dirPath || state.focusedProjectPath || ""), 120);
    }
    if (action === "readMemory") {
      const { board } = buildFullSnapshot();
      const projectPath = String(req.projectPath || board.effectiveProjectPath || "");
      const projectName = String(req.projectName || board.effectiveProjectName || "Workspace");
      syncProjectSharedMemory({ projectPath, projectName, baseHome });
      const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
      const content = fs.existsSync(memPaths.memoryFile) ? fs.readFileSync(memPaths.memoryFile, "utf8") : "";
      return { ok: true, filePath: memPaths.memoryFile, projectPath, projectName, content };
    }
    if (action === "saveMemory") {
      const { board } = buildFullSnapshot();
      const projectPath = String(req.projectPath || board.effectiveProjectPath || "");
      const projectName = String(req.projectName || board.effectiveProjectName || "Workspace");
      const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
      fs.mkdirSync(path.dirname(memPaths.memoryFile), { recursive: true, mode: 0o700 });
      atomicWriteTextSync(memPaths.memoryFile, String(req.content || ""), { defaultMode: 0o600 });
      bumpState({ source: "sessionsSaveMemory" });
      return { ok: true, filePath: memPaths.memoryFile };
    }
    if (action === "relaySession") {
      const { hubData, board } = buildFullSnapshot();
      const projectPath = String(req.projectPath || board.effectiveProjectPath || "");
      const projectName = String(req.projectName || board.effectiveProjectName || "Workspace");
      const foundSess = (hubData.sessions || []).find(
        (s) =>
          (req.sessionId && s.id === req.sessionId) ||
          (req.title && s.title === req.title && (!req.sourceHarness || s.harness === req.sourceHarness))
      );
      const payload = await buildCollaborativeActionPayload({
        intent: req.intent || "continue",
        targetKind: "session",
        sourceSession: foundSess || {
          id: req.sessionId || "orca-relay",
          harness: req.sourceHarness || "claude",
          title: req.title || projectName,
          projectPath,
          projectName,
        },
        targetHarness: req.targetHarness || "claude",
        projectPath,
        projectName,
        userNote: req.summary || "",
        baseHome,
      });
      const delivery = await deliverPromptToOrcaPane({
        targetHarness: req.targetHarness || "",
        terminalId: req.terminalId || "",
        prompt: payload.prompt,
      });
      return { ...delivery, prompt: payload.prompt };
    }
    if (action === "syncMcp") {
      return syncAllMcpAndRules();
    }

    const { hubData, board } = buildFullSnapshot();
    const sidebarState = buildSidebarStateMessage({ hubData, initialLoad: false });
    return {
      ok: true,
      seq: state.seq,
      catalog: getSidebarCatalog(),
      sidebarState,
      projects: sidebarState.projects,
      standaloneSessions: sidebarState.standaloneSessions,
      orcaPanes: state.orcaPanes,
      focusedProjectId: board.focusedProject?.id || state.focusedProjectId,
      focusedProjectPath: board.effectiveProjectPath || state.focusedProjectPath,
    };
  }

  return {
    state,
    subscribeBroadcast,
    emitBroadcast,
    getSidebarCatalog,
    refreshOrcaPanes,
    refreshStatusBar,
    buildFullSnapshot,
    buildSidebarStateMessage,
    deliverPromptToOrcaPane,
    syncAllMcpAndRules,
    fetchBriefingImage,
    handleNexusMessage,
    handleSidebarMessage,
    handleSessionsRequest,
    bumpState,
    dispose() {
      state.disposed = true;
      try {
        runner.dispose();
      } catch {}
    },
  };
}

let activeController = null;
let activeEmbeddedPrism = null;

// 将返回给 Orca `panels.handle` 与 `panels.post` 的对象净化为严格 JsonValue（剥离值为 undefined 的键，与 VS Code postMessage JSON 序列化保持 100% 一致）
function toStrictJsonValue(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

// Orca 插件标准激活入口（trusted-worker）
async function activate(orca, options = {}) {
  if (activeEmbeddedPrism) {
    await activeEmbeddedPrism.close().catch(() => {});
    activeEmbeddedPrism = null;
  }
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
  const controller = createOrcaHubController(orca, options);
  activeController = controller;

  const effectiveHome = options.baseHome || HOME;
  const pluginRoot = options.pluginRoot || path.resolve(__dirname, "..");
  const isRealOrcaRuntime = options.allowOrcaCli !== false && effectiveHome === HOME;

  // 在真实 Orca 插件宿主内自动启动嵌入式跨平台 Orca Prism 深度耦合网关（零手工部署，其他用户安装扩展即自动生效）
  if (isRealOrcaRuntime && options.enableEmbeddedPrism !== false) {
    try {
      const pidFile = path.join(effectiveHome, ".multi-harness-hub", "orca-prism", "daemon.pid");
      if (fs.existsSync(pidFile)) {
        try {
          const prev = JSON.parse(fs.readFileSync(pidFile, "utf8"));
          if (prev?.pid && prev.pid !== process.pid && prev.owner === "standalone-daemon") {
            process.kill(prev.pid, "SIGTERM");
          }
        } catch {}
      }
      activeEmbeddedPrism = await startEmbeddedOrcaPrism({
        controller,
        pluginDir: pluginRoot,
        baseHome: effectiveHome,
        autoAttach: true,
        autoPromptBareOrca: true,
        writePidRecord: true,
        ownerKind: "embedded-plugin",
      });
      controller.state.embeddedPrismActive = true;
    } catch (err) {
      orca?.log?.(`[multi-harness-hub] embedded Prism startup warning: ${err?.message || String(err)}`);
    }
  }

  try {
    controller.syncAllMcpAndRules();
  } catch {}

  orca?.panels?.handle?.("hub.nexusMessage", async (msg) =>
    toStrictJsonValue(await controller.handleNexusMessage(msg || {}))
  );
  orca?.panels?.handle?.("hub.sidebarMessage", async (msg) =>
    toStrictJsonValue(await controller.handleSidebarMessage(msg || {}))
  );
  orca?.panels?.handle?.("hub.sidebarCatalog", () =>
    toStrictJsonValue({
      catalog: controller.getSidebarCatalog(),
      seq: controller.state.seq,
    })
  );
  orca?.panels?.handle?.("hub.pollState", async (input) => {
    const sinceSeq = Number(input?.sinceSeq) || 0;
    const surface = String(input?.surface || "nexus");
    await controller.refreshOrcaPanes();
    await controller.refreshStatusBar();
    if (sinceSeq === controller.state.seq && !input?.force) {
      return { changed: false, seq: controller.state.seq };
    }
    const { hubData, board } = controller.buildFullSnapshot();
    if (surface === "sidebar") {
      return toStrictJsonValue({
        changed: true,
        seq: controller.state.seq,
        sidebarState: controller.buildSidebarStateMessage({ hubData, initialLoad: false }),
      });
    }
    return toStrictJsonValue({
      changed: true,
      seq: controller.state.seq,
      board,
      briefing: controller.state.briefingEdition
        ? {
            type: "briefingState",
            edition: controller.state.briefingEdition,
            loading: controller.state.briefingLoading,
          }
        : null,
    });
  });
  orca?.panels?.handle?.("hub.sessionsRequest", async (req) =>
    toStrictJsonValue(await controller.handleSessionsRequest(req || {}))
  );
  orca?.panels?.handle?.("hub.fetchBriefingImage", async (req) =>
    toStrictJsonValue(await controller.fetchBriefingImage(req?.url || "", req?.offset || 0))
  );
  orca?.panels?.handle?.("hub.hostBridge", async (req) => {
    const method = String(req?.method || "");
    const allowed = new Set([
      "agents.list",
      "workspace.open",
      "workspace.rename",
      "editor.open",
      "terminal.create",
      "terminal.focus",
      "terminal.sendText",
    ]);
    if (!allowed.has(method) || typeof orca?.host?.call !== "function") {
      return { ok: false, error: `Unsupported host bridge method: ${method}` };
    }
    try {
      const data = await orca.host.call(method, req?.params || {});
      return toStrictJsonValue({ ok: true, data: data ?? null });
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  orca?.events?.on?.("agent.status.changed", async () => {
    await controller.refreshOrcaPanes();
    controller.bumpState({ source: "agent.status.changed" });
  });

  // 将 Orca 原生全局快捷键（⌥⌘H / ⌥⌘P / ⌥⌘B）直通转发给嵌入式或本机 Orca Prism 网关
  const forwardPrismUiCommand = async (action) => {
    if (activeEmbeddedPrism) {
      activeEmbeddedPrism.broadcastSse("orca.uiCommand", { action });
      if (activeEmbeddedPrism.getAttachedCount() === 0) {
        return "Orca is running without --remote-debugging-port=0. Confirm the relaunch prompt to enable deep coupling.";
      }
      return "";
    }
    const pidFile = path.join(effectiveHome, ".multi-harness-hub", "orca-prism", "daemon.pid");
    if (!fs.existsSync(pidFile)) {
      return "Orca Prism daemon is not running — run `npm run deploy:orca`.";
    }
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (!rec?.gatewayOrigin || !rec?.uiCommandToken) {
        return "Restart Orca via Orca Prism to activate deep workbench shortcuts.";
      }
      const resp = await fetch(`${rec.gatewayOrigin}/ui-command`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Mhh-Ui-Token": rec.uiCommandToken,
        },
        body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(2000),
      });
      if (!resp.ok) return "Orca Prism gateway did not accept UI command.";
      const out = await resp.json();
      if (!out?.attachedCount) {
        return "Orca is running without --remote-debugging-port=0. Confirm the Orca Prism relaunch dialog to activate.";
      }
      return "";
    } catch {
      return "Orca Prism gateway unreachable — run `npm run deploy:orca`.";
    }
  };

  orca?.commands?.register?.("hub.toggleNexusDeck", async () => {
    return (await forwardPrismUiCommand("toggleCenterDeck")).slice(0, 200);
  });

  orca?.commands?.register?.("hub.omniSearch", async () => {
    return (await forwardPrismUiCommand("openOmniSearch")).slice(0, 200);
  });

  orca?.commands?.register?.("hub.toggleSidebarPeek", async () => {
    return (await forwardPrismUiCommand("toggleSidebarPeek")).slice(0, 200);
  });

  orca?.commands?.register?.("hub.refresh", async () => {
    await controller.refreshOrcaPanes();
    const { hubData, board } = controller.buildFullSnapshot({ syncOrcaTopology: true });
    controller.bumpState({ source: "command.refresh" });
    const projCount = (hubData.projects || []).filter((p) => !p.isVirtual).length;
    const taskCount = board.taskBoard?.tasks?.length || 0;
    return `Multi-Harness Hub refreshed: ${projCount} project(s), ${controller.state.orcaPanes.length} live Orca pane(s), ${taskCount} workflow step(s).`.slice(
      0,
      200
    );
  });

  orca?.commands?.register?.("hub.syncMcp", async () => {
    const res = controller.syncAllMcpAndRules();
    if (!res.ok) return "Could not locate bundled hubMcpServer script.".slice(0, 200);
    const targets = [...new Set([...res.registered, res.orcaBotToolsUpdated ? "orca" : "orca (ready)"])];
    return `Synced 42-tool MCP, global rules & ${res.orcaWorkspacesSynced || 0} Orca project(s) across: ${targets.join(", ")}.`.slice(
      0,
      200
    );
  });

  orca?.commands?.register?.("hub.status", async () => {
    await controller.refreshOrcaPanes();
    const { hubData, board } = controller.buildFullSnapshot();
    const projCount = (hubData.projects || []).filter((p) => !p.isVirtual).length;
    const sessCount = (hubData.sessions || []).length;
    const wfTasks = board.taskBoard?.tasks?.length || 0;
    return `Hub active · ${projCount} projects · ${sessCount} native chats · ${controller.state.orcaPanes.length} Orca panes · ${wfTasks} workflow steps.`.slice(
      0,
      200
    );
  });

  orca?.commands?.register?.("hub.openMemory", async () => {
    const { board } = controller.buildFullSnapshot();
    const projectPath = board.effectiveProjectPath || "";
    const projectName = board.effectiveProjectName || "Workspace";
    syncProjectSharedMemory({ projectPath, projectName, baseHome: options.baseHome || HOME });
    const memPaths = resolveProjectMemoryPaths(projectPath, projectName, options.baseHome || HOME);
    return `SHARED_MEMORY.md synced: ${memPaths.memoryFile}`.slice(0, 200);
  });

  await controller.refreshOrcaPanes();
  await controller.refreshStatusBar();
  return controller;
}

function deactivate() {
  if (activeEmbeddedPrism) {
    void activeEmbeddedPrism.close().catch(() => {});
    activeEmbeddedPrism = null;
  }
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
}

module.exports = {
  activate,
  deactivate,
  createOrcaHubController,
  normalizeOrcaAgentHarness,
  normalizeOrcaPaneRow,
  ensureStandaloneMcpServerScript,
  syncCuratedProjectsToOrca,
};
