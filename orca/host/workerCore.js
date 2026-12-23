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
const crypto = require("node:crypto");
const { execFile, execFileSync, spawn } = require("node:child_process");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const {
  findGitRoot,
  resolveMainGitRepoRoot,
  resolveProjectBucketDir,
  enrichHubDataWithGit,
  enrichDirEntriesWithGit,
  collectScopedGitDiff,
  createIsolatedWorktree,
  invalidateGitCache,
} = require("../../src/core/gitWorkspace");
const { buildUniversalFileDiff } = require("../../src/core/universalDocumentDiff");
const { listDirectoryEntries, readFileTailUtf8, statToken } = require("../../src/core/fileChangeCache");
const {
  materializeNaturalWorkflow,
  materializeNaturalMemoryMerge,
} = require("../../src/core/naturalWorkflowOrchestrator");
const {
  ensureRustCoreDaemon,
  readOrcaDomainSessionTurnsAsync,
  isFileFlockHeld,
} = require("../../src/core/rustBridge");
const {
  resolveInspectorCompanionDir,
  resolveInspectorCompanionTurnsPath,
  setInspectorLiveRunState,
} = require("../../src/core/companionTurnsStore");
const {
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
  discoverMemoryNodes,
} = require("../../src/core/sessionMonitor");
const { materializeMemory } = require("../../src/core/mergedMemory");
const { projectTaskBoardForNexus } = require("../../src/core/taskBoardProjection");
const {
  NewsBriefingService,
  fetchArticleExcerpt,
  addSubstackSeed,
  removeSubstackSeed,
} = require("../../src/core/newsFeed");
const {
  listStudioArtifacts,
  getProjectTaskBoard,
  editWorkflowTaskFromNexus,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
} = require("../../src/core/studioArtifacts");
const {
  extractArxivId,
  isAcademicPaperItem,
  detectPaperDeepReadIntent,
  verifyDossierMatchesQuery,
  buildPwcNativeChatPrompt,
  buildPapersWithCodeUrl,
  queryPapersWithCodeDossier,
  buildPaperGuidedStudyPrompt,
  buildArticleGuidedSummaryPrompt,
  writePaperDeepReadSignal,
  readPaperDeepReadSignal,
} = require("../../src/core/papersWithCodeLoop");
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
  clearSessionOverride,
} = require("../../src/core/projectMemory");
const {
  inspectProjectGovernance,
  planContinuityMerger,
  executeContinuityMerger,
  buildFourDimContinuationBrief,
} = require("../../src/core/continuityMergerEngine");
const {
  readEcosystemConsent,
  writeEcosystemConsent,
  readEcosystemIndex,
  runConsentedEcosystemAlignment,
} = require("../../src/core/ecosystemDiskAligner");
const {
  buildModelEffortContinuationDirective,
  resolveVendorRuntimeExecutionSpec,
  readRuntimeModelEffortState,
  applyVendorRuntimeConfig,
} = require("../../src/core/modelEffortCatalog");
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
const { createOsSystemTrashVscodeAdapter } = require("../../src/core/osSystemTrash");
const { atomicWriteTextSync, withFileLockSync } = require("../../src/core/fileStore");
const {
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  ensureMcpToolGuidanceInHarnesses,
  ensureNativeThinkingEnabled,
  registerBuiltinHubMcpServer,
  registerOrcaBotToolsMcpServer,
} = require("../../src/core/mcpSync");
const {
  buildOrcaConversationOpenPayload,
  extractTurnsFromAntigravitySqliteDb,
  extractRecentConversationTurns,
  appendInspectorCompanionTurn,
} = require("./orcaSessionHistory");
const {
  listSessionPromptQueue,
  listAllPromptQueues,
  enqueueSessionPrompt,
  updateQueuedPrompt,
  removeQueuedPrompt,
  coalesceQueuedPrompts,
  claimNextQueuedPrompt,
  completeQueuedPrompt,
  reconcileInFlightPromptQueues,
} = require("../../src/core/promptQueueStore");
const {
  startEmbeddedOrcaPrism,
  maybePromptAndRelaunchBareOrca,
  detectPreferredUiChinese,
} = require("./embeddedPrismHost");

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

// 通过异步子进程将精选项目同步至 Orca，彻底避免启动或快照轮询时 `execFileSync` 阻塞插件事件循环导致界面卡顿
function syncCuratedProjectsToOrcaAsync({ projects = [], baseHome = HOME, allowCli = true } = {}) {
  const orcaCli = allowCli ? resolveLocalOrcaCli(baseHome) : "";
  if (!orcaCli) return Promise.resolve(readOrcaWorkspacesMap(baseHome));

  const runJsonAsync = (args) =>
    new Promise((resolve) => {
      execFile(orcaCli, [...args, "--json"], { encoding: "utf8", timeout: 6000 }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      });
    });

  return (async () => {
    let wtList = await runJsonAsync(["worktree", "list", "--limit", "500"]);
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
        const addRes = await runJsonAsync([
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
      wtList = (await runJsonAsync(["worktree", "list", "--limit", "500"])) || wtList;
      worktrees = Array.isArray(wtList?.result?.worktrees) ? wtList.result.worktrees : worktrees;
      byNormPath.clear();
      for (const w of worktrees) {
        if (w?.path && w?.id) byNormPath.set(normalizePath(w.path).toLowerCase(), w);
      }
    }

    for (const proj of projects) {
      if (!proj || proj.isVirtual || !proj.path || !proj.name) continue;
      const key = normalizePath(proj.path).toLowerCase();
      const matched = byNormPath.get(key);
      if (matched && matched.displayName !== proj.name) {
        const selector = matched.id.includes("::") ? `id:${matched.id}` : `path:${proj.path}`;
        const setRes = await runJsonAsync(["worktree", "set", "--worktree", selector, "--display-name", proj.name]);
        if (setRes?.ok) matched.displayName = proj.name;
      }
    }

    const currentRes = await runJsonAsync(["worktree", "current"]);
    const activePath = currentRes?.result?.worktree?.path || currentRes?.result?.path || "";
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
  })();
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

// [ZH] 构造单条会话在 Orca 中栏终端唤醒的真实 CLI 命令（三家均 1:1 映射选定的模型、思考强度与极速参数，省略时自动读取持久化配置）
// [EN] Build real CLI resume/spawn command for Orca terminal panes across all 3 harnesses (model, thinkingEffort, fastMode)
function buildCliResumeCommand({
  harness,
  sessionId = "",
  isNew = false,
  modelId = "",
  thinkingEffort = "",
  fastMode,
  baseHome = HOME,
}) {
  const normHarness =
    harness === "claude" || harness === "codex" || harness === "antigravity" ? harness : "antigravity";
  const cleanId = String(sessionId || "").trim();
  const runtimeState = readRuntimeModelEffortState(baseHome);
  const spec = resolveVendorRuntimeExecutionSpec({
    vendor: normHarness,
    modelId: modelId || runtimeState.modelByVendor[normHarness],
    thinkingEffort: thinkingEffort || runtimeState.effortByVendor[normHarness],
    fastMode: typeof fastMode === "boolean" ? fastMode : runtimeState.fastByVendor[normHarness],
    baseHome,
  });
  if (normHarness === "claude") {
    const base = !isNew && isSafeSessionId(cleanId) ? `claude --resume ${cleanId}` : "claude";
    const flags = [
      `--model ${spec.cliModelId}`,
      `--effort ${spec.thinkingEffort}`,
      spec.supportsDedicatedFast && spec.fastMode ? `--settings '{"fastMode":true}'` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `${base} ${flags}`.trim();
  }
  if (normHarness === "codex") {
    const base = !isNew && isSafeSessionId(cleanId) ? `codex resume ${cleanId}` : "codex";
    const flags = [
      `-m ${spec.cliModelId}`,
      `-c model_reasoning_effort="${spec.thinkingEffort}"`,
      spec.supportsDedicatedFast && spec.fastMode ? `-c service_tier="fast"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `${base} ${flags}`.trim();
  }
  const agyBase = !isNew && isSafeSessionId(cleanId) ? `agy --app_data_dir=antigravity --resume ${cleanId}` : "agy --app_data_dir=antigravity";
  const agyEffortFlag = spec.cliModelId.startsWith("gemini-pro-orchestrator") ? "" : ` --effort ${spec.thinkingEffort}`;
  return `${agyBase} --model ${spec.cliModelId}${agyEffortFlag}${spec.fastMode ? " --mode auto" : ""}`.trim();
}

// 创建隔离可测的 Orca Hub 宿主控制器实例
function createOrcaHubController(orca, options = {}) {
  const baseHome = options.baseHome || HOME;
  const pluginRoot = options.pluginRoot || path.resolve(__dirname, "..");
  const allowOrcaCli = options.allowOrcaCli !== false && baseHome === HOME;
  const registry = options.registry || new ProviderRegistry(null, { baseHome });
  const news = options.news || new NewsBriefingService({ baseHome });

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

  let cachedHubSnapshot = null;
  let cachedHubSnapshotAt = 0;
  let lastPanesRefreshAt = 0;
  const SNAPSHOT_CACHE_TTL_MS = 2500;
  const PANES_CACHE_TTL_MS = 1200;

  function invalidateFastCaches() {
    cachedHubSnapshot = null;
    cachedHubSnapshotAt = 0;
  }

  function invalidateAllCaches() {
    invalidateFastCaches();
    invalidateGitCache();
    try {
      registry.invalidateAll();
    } catch {}
  }

  const bumpState = (payload = {}) => {
    invalidateFastCaches();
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

  // 在 Orca 中栏编辑器中直接打开目标代码或文档文件（严格拒绝目录或特殊节点，失败时回退内联代码预览）
  async function openFileInOrcaCenterEditor(filePath = "", fallbackRoot = "") {
    if (!filePath || !fs.existsSync(filePath)) return false;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.isDirectory()) return false;
    } catch {
      return false;
    }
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

  // [ZH] 从 Orca 宿主刷新活跃终端面板与工作区映射（带 1.2s 高频点击去抖缓存，降低跨栏切换 IPC 延迟）
  // [EN] Refresh live Orca agent panes & workspace map with a 1.2s short-TTL cache to eliminate per-click IPC latency
  async function refreshOrcaPanes({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastPanesRefreshAt > 0 && now - lastPanesRefreshAt < PANES_CACHE_TTL_MS) {
      return state.orcaPanes;
    }
    lastPanesRefreshAt = now;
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

  // [ZH] 加载跨三家模型与 Git 增强的统一项目快照（带 2.5s 热路径内存复用，变更时由 bumpState 立即失效，杜绝每次点击重复派生 git status）
  // [EN] Build cross-harness + Git-enriched project snapshot with 2.5s hot-path memoization (immediately invalidated on mutation)
  function buildFullSnapshot({
    panes = state.orcaPanes,
    syncOrcaTopology = false,
    bypassCache = false,
    preferStaleCache = false,
  } = {}) {
    const now = Date.now();
    let hubData = null;
    if (
      !syncOrcaTopology &&
      !bypassCache &&
      cachedHubSnapshot &&
      (preferStaleCache || now - cachedHubSnapshotAt < SNAPSHOT_CACHE_TTL_MS)
    ) {
      hubData = cachedHubSnapshot;
    } else {
      const hubConfig = {
        enabledHarnesses: state.enabledHarnesses,
        maxSessionsPerHarness: 50,
        hideAutomatedReviews: true,
      };
      const rawData = registry.loadAll(hubConfig);
      const isHiddenEphemeralInspectorSession = (s) => {
        if (!s) return true;
        if (ephemeralInspectorSessionIds.has(s.id)) return true;
        const rawT = String(s.title || "").trim();
        const isUnresolvedCtxStub =
          rawT.startsWith("# Conversation Context (") || rawT.endsWith("· Continuation");
        if (isUnresolvedCtxStub && s.activityState !== "running") {
          const stepMatch = /^(\d+)\s+step/i.exec(String(s.meta || "").trim());
          const stepCount = stepMatch ? Number(stepMatch[1]) : 0;
          if (stepCount <= 1 && (!Array.isArray(s.files) || s.files.length === 0)) {
            return true;
          }
        }
        return false;
      };
      const normProjKey = (p) => {
        const clean = normalizePath(p || "");
        return FOLD_PROJECT_PATHS ? clean.toLowerCase() : clean;
      };
      const filteredProjects = (rawData.projects || []).map((p) => ({
        ...p,
        sessions: [...(p.sessions || []).filter((s) => !isHiddenEphemeralInspectorSession(s))],
      }));
      const realProjectByPath = new Map();
      for (const p of filteredProjects) {
        if (!p.isVirtual && p.path) {
          realProjectByPath.set(normProjKey(p.path), p);
        }
      }
      const remainingStandalone = [];
      const adoptedById = new Map();
      for (const s of (rawData.standaloneSessions || []).filter((x) => !isHiddenEphemeralInspectorSession(x))) {
        // 严格尊重 ProviderRegistry 的权威独立会话判定：
        // 仅当会话显式携带 `_isCliWorkspaceScoped === true`（在具体项目目录内启动的 CLI 会话）时才允许吸附；
        // 普通无 project_id 的 Codex/Claude/AGY 独立对话（如 `润色PPT与文档表述`、`设计赛博陪玩平台`）绝不按默认 cwd 强行塞进项目！
        const sPathKey = s._isCliWorkspaceScoped && s.projectPath ? normProjKey(s.projectPath) : "";
        const ownerProj =
          sPathKey &&
          !/\/(?:\.multi-harness-hub|\.codex|\.claude|\.gemini)(?:\/|$)/i.test(s.projectPath.replace(/\\/g, "/"))
            ? realProjectByPath.get(sPathKey) || null
            : null;
        if (ownerProj) {
          const adopted = {
            ...s,
            projectId: ownerProj.id,
            projectName: ownerProj.name,
            projectPath: ownerProj.path,
            belongsToRealProject: true,
          };
          adoptedById.set(`${s.harness}:${s.id}`, adopted);
          if (!ownerProj.sessions.some((es) => es.harness === s.harness && es.id === s.id)) {
            ownerProj.sessions.push(adopted);
            ownerProj.sessions.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
            if ((adopted.updatedAt || 0) > (ownerProj.updatedAt || 0)) {
              ownerProj.updatedAt = adopted.updatedAt;
            }
          }
        } else {
          remainingStandalone.push(s);
        }
      }
      const filteredRaw = {
        ...rawData,
        sessions: (rawData.sessions || [])
          .filter((s) => !isHiddenEphemeralInspectorSession(s))
          .map((s) => adoptedById.get(`${s.harness}:${s.id}`) || s),
        standaloneSessions: remainingStandalone,
        projects: filteredProjects,
      };
      hubData = enrichHubDataWithGit(filteredRaw);
      cachedHubSnapshot = hubData;
      cachedHubSnapshotAt = now;
    }
    const realProjects = (hubData.projects || []).filter((p) => !p.isVirtual);

    if (allowOrcaCli && syncOrcaTopology) {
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
    } else if (allowOrcaCli && !state.topologySyncInFlight && Date.now() - state.lastSyncedTopologyAt > 45000) {
      state.lastSyncedTopologyAt = Date.now();
      state.topologySyncInFlight = true;
      void syncCuratedProjectsToOrcaAsync({
        projects: realProjects,
        baseHome,
        allowCli: allowOrcaCli,
      })
        .then((cliMap) => {
          if (state.disposed || !cliMap) return;
          const existingById = new Map((state.orcaWorkspaceMap?.workspaces || []).map((w) => [w.workspaceId, w]));
          for (const w of cliMap.workspaces || []) {
            if (w?.workspaceId) existingById.set(w.workspaceId, w);
          }
          state.orcaWorkspaceMap = {
            workspaces: [...existingById.values()],
            activePath: cliMap.activePath || state.orcaWorkspaceMap?.activePath || "",
          };
        })
        .catch(() => {})
        .finally(() => {
          state.topologySyncInFlight = false;
        });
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
      board.continuityGovernance = inspectProjectGovernance(scope);
    } else {
      board.collaborationCharter = null;
      board.charterRevision = 0;
      board.taskBoard = { goal: "", version: "", updatedAt: 0, tasks: [] };
      board.studioDeliverables = [];
      board.continuityGovernance = null;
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

  // [ZH] 有界 LRU 简报封面缓存（上限 28 张），防止长驻进程内存缓慢增长
  // [EN] Bounded LRU Briefing image cache (max 28 entries) to keep long-running worker memory footprint flat
  const briefingImageCache = new Map();
  const briefingImageInflight = new Map();
  const MAX_BRIEFING_IMG_BYTES = 3800000;
  const MAX_BRIEFING_CACHE_ENTRIES = 12;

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
  async function spawnAgentTerminalInOrca({
    harness,
    sessionId = "",
    isNew = false,
    projectPath = "",
    title = "",
    modelId = "",
    thinkingEffort = "",
    fastMode = false,
  }) {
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
    const command = buildCliResumeCommand({
      harness,
      sessionId,
      isNew,
      modelId,
      thinkingEffort,
      fastMode,
      baseHome,
    });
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
    const panes = await refreshOrcaPanes({ force: true });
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

  // 在 Orca 与三家本地客户端中同步注册 42 个 MCP 协同工具与精选项目层级（默认启动仅执行非破坏性增量注册；仅当 explicitUserAction 为 true 时才广播全局规则与全量第三方 MCP 镜像）
  function syncAllMcpAndRules({ explicitUserAction = false } = {}) {
    const scriptPath = ensureStandaloneMcpServerScript({ pluginRoot, baseHome });
    const reg = scriptPath
      ? registerBuiltinHubMcpServer({ serverScriptPath: scriptPath, baseHome })
      : { ok: false, registered: [] };
    const orcaReg = scriptPath
      ? registerOrcaBotToolsMcpServer({ serverScriptPath: scriptPath, baseHome, forceCreateDir: false })
      : { ok: false, updated: false };
    const guidance = ensureMcpToolGuidanceInHarnesses(baseHome);
    try {
      ensureNativeThinkingEnabled(baseHome);
    } catch {}
    let rulesSync = { syncedHarnesses: [] };
    if (explicitUserAction) {
      const rulesFile = ensureSharedGlobalRulesFile(baseHome);
      rulesSync = syncGlobalRulesToHarnesses({ sourceFile: rulesFile, baseHome });
      const cat = discoverMcpCatalog(baseHome);
      if (cat.servers.length > 0) {
        syncMcpServers({
          servers: cat.servers,
          targetHarnesses: ["antigravity", "codex", "claude"],
          baseHome,
        });
      }
    }
    if (allowOrcaCli && explicitUserAction) {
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
    } else if (allowOrcaCli) {
      // 启动阶段绝不用同步 execFileSync 阻塞插件主事件循环，先秒读本地缓存再后台异步对齐
      if (!state.orcaWorkspaceMap?.workspaces?.length) {
        state.orcaWorkspaceMap = readOrcaWorkspacesMap(baseHome);
      }
      const bgTimer = setTimeout(() => {
        if (state.disposed) return;
        try {
          const snap = registry.loadAll({
            enabledHarnesses: state.enabledHarnesses,
            maxSessionsPerHarness: 50,
            hideAutomatedReviews: true,
          });
          void syncCuratedProjectsToOrcaAsync({
            projects: (snap.projects || []).filter((p) => !p.isVirtual),
            baseHome,
            allowCli: allowOrcaCli,
          }).then((mapped) => {
            if (!state.disposed && mapped) {
              state.orcaWorkspaceMap = mapped;
              state.lastSyncedTopologyAt = Date.now();
            }
          });
        } catch {}
      }, 380);
      if (typeof bgTimer.unref === "function") bgTimer.unref();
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

  // [ZH] 自然语言记忆意图轻量分类器：免除用户手工选择 Decision / Requirement / Task / Fact 的工程负担
  // [EN] Natural-language memory intent classifier: eliminates manual category selection for users
  function inferMemoryKindFromNaturalLanguage(rawText, explicitKind = "") {
    if (explicitKind && explicitKind !== "auto" && ["decision", "requirement", "task", "fact", "note"].includes(explicitKind)) {
      return explicitKind;
    }
    const t = String(rawText || "").trim();
    if (/(?:\b(?:must|never|always|forbid|require|constraint|rule)\b|\u5fc5\u987b|\u4e25\u7981|\u7981\u6b62|\u4e00\u5f8b|\u8981\u6c42|\u89c4\u8303|\u4e0d\u5141\u8bb8|\u4fdd\u6301)/i.test(t)) {
      return "requirement";
    }
    if (/(?:\b(?:todo|next|implement|fix|verify|ship|task)\b|\u4e0b\u4e00\u6b65|\u5f85\u529e|\u4fee\u590d|\u5b8c\u6210|\u63a8\u8fdb)/i.test(t)) {
      return "task";
    }
    if (/(?:\b(?:decide|decision|adopt|prefer|architecture|use)\b|\u51b3\u5b9a|\u91c7\u7528|\u4f18\u5148|\u7edf\u4e00|\u67b6\u6784|\u65b9\u6848)/i.test(t)) {
      return "decision";
    }
    return "decision";
  }

  // [ZH] 从真实会话轮次中自动无感提炼关键约束、决策与待办（过滤代码块、系统信封与敏感凭据，ID 采用 64 位 SHA-256 与 VS Code 完全对齐）
  // [EN] Auto-distill high-signal constraints, decisions & tasks from real conversation turns (64-hex SHA-256 IDs compatible with VS Code mergedMemory)
  const AUTO_MEM_SENSITIVE_RE =
    /\[redacted\]|(?:密码|口令|密钥|令牌|access[-_ ]?key|api[-_ ]?key|token|secret|password|authorization|cookie)\s*(?:[:=：]|是|\bis\b)|(?:^|\s)[a-z0-9+/=_-]{96}/i;
  const AUTO_MEM_ENVELOPE_RE =
    /<(?:\/)?(?:instructions|environment_context|permissions|system|developer|context_summary|additional_metadata|talker_agent_context|voice_instructions)/i;

  function extractAutoDistilledMemoryItems(memberRecords) {
    const byId = new Map();
    for (const m of memberRecords.slice(0, 8)) {
      if (!m.sessionRecord) continue;
      let detail = null;
      try {
        detail = buildOrcaConversationOpenPayload(m.sessionRecord, {
          projectPath: m.projectPath || "",
          baseHome,
        });
      } catch {}
      const turns = Array.isArray(detail?.turns) ? detail.turns : [];
      for (let ti = turns.length - 1; ti >= 0; ti -= 1) {
        const turn = turns[ti];
        if (!turn || !turn.body) continue;
        const role = turn.role === "user" ? "user" : "assistant";
        let rawBody = String(turn.body || "");
        const urMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(rawBody);
        if (urMatch) {
          rawBody = urMatch[1];
        } else {
          rawBody = rawBody
            .replace(/<(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|SYSTEM_MESSAGE|voice_instructions)>[\s\S]*?<\/(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|SYSTEM_MESSAGE|voice_instructions)>/gi, "")
            .replace(/<\/?[a-z_][a-z0-9_-]*>/gi, "");
        }
        let inFence = false;
        for (const rawLine of rawBody.split(/\r?\n/).slice(0, 80)) {
          const line = rawLine.trim();
          if (/^(?:```|~~~)/.test(line)) {
            inFence = !inFence;
            continue;
          }
          if (!line || inFence || line.startsWith(">") || AUTO_MEM_SENSITIVE_RE.test(line)) continue;
          const segments = line.split(/(?<=[。！？；])|(?<=[.!?])\s+/u);
          for (const seg of segments) {
            let clean = seg
              .replace(/^(?:[-*•]\s+|\d{1,2}[.)、]\s*|#{1,6}\s+)/u, "")
              .replace(/^\*\*([^*\n]+)\*\*[：:\s]*/, "$1: ")
              .trim();
            if (clean.length < 10 || clean.length > 260) continue;
            if (/[？?]$/.test(clean)) continue;
            let kind = "";
            if (
              role === "user" &&
              /(?:\b(?:must|never|always|forbid|do not|don't|keep|preserve|strictly)\b|必须|严禁|禁止|不要|不得|一律|不允许|务必|保留|不能改|别改)/i.test(
                clean
              )
            ) {
              kind = "requirement";
            } else if (
              role === "user" &&
              /(?:\b(?:decide|decided|adopt|prefer|unify|merge|combine|split)\b|决定|采用|优先|统一|融合|合并|保留原有|按照.*设计)/i.test(
                clean
              )
            ) {
              kind = "decision";
            } else if (
              role === "user" &&
              /(?:\b(?:todo|next step|need to|also fix|please fix)\b|下一步|待办|顺带修|修复一下|检查一下|优化一下)/i.test(
                clean
              )
            ) {
              kind = "task";
            }
            if (!kind) continue;
            const norm = clean.normalize("NFC").replace(/\s+/g, " ").replace(/[。；.]$/u, "");
            if (!norm) continue;
            const id = crypto.createHash("sha256").update(norm).digest("hex");
            if (!byId.has(id)) {
              byId.set(id, {
                id,
                kind,
                text: clean,
                autoExtracted: true,
                sourceHarness: m.harness,
                refs: [{ key: m.key, role }],
              });
            }
            if (byId.size >= 14) break;
          }
          if (byId.size >= 14) break;
        }
        if (byId.size >= 14) break;
      }
    }
    return [...byId.values()];
  }

  function resolveSingleSessionMemoryStorePath() {
    return path.join(baseHome, ".multi-harness-hub", "single-session-memory.json");
  }

  function readSingleSessionMemoryEntries(sessionKey) {
    if (!sessionKey) return [];
    const fp = resolveSingleSessionMemoryStorePath();
    if (!fs.existsSync(fp)) return [];
    try {
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      return Array.isArray(obj?.[sessionKey]) ? obj[sessionKey] : [];
    } catch {
      return [];
    }
  }

  function writeSingleSessionMemoryEntries(sessionKey, entries) {
    if (!sessionKey) return;
    const fp = resolveSingleSessionMemoryStorePath();
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
      withFileLockSync(fp, () => {
        let obj = {};
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
          } catch {}
        }
        obj[sessionKey] = Array.isArray(entries) ? entries : [];
        atomicWriteTextSync(fp, JSON.stringify(obj, null, 2) + "\n", { defaultMode: 0o600 });
      });
    } catch {}
  }

  // [ZH] 构造三层联动记忆中枢模态框数据：1) 项目共享记忆文件（SHARED_MEMORY.md / AGENTS.md / CLAUDE.md） 2) 会话自动提炼记忆 3) 自然语言钉住规则
  // [EN] Build 3-layer Unified Memory Hub modal spec: 1) Project Shared Memory files 2) Auto-distilled session memory 3) Natural-language pinned rules
  function buildMergedMemoryModalSpec(sessionKey, hubData) {
    const groups = readSessionGroups(baseHome);
    const group =
      groups.find((g) => g.targetKey === sessionKey || (g.sourceKeys || []).includes(sessionKey)) || null;
    const allKeys = group ? [group.targetKey, ...(group.sourceKeys || [])] : [sessionKey];
    const memberSessions = [];
    const members = allKeys.map((k) => {
      const colon = k.indexOf(":");
      const h = colon > 0 ? k.slice(0, colon) : "antigravity";
      const id = colon > 0 ? k.slice(colon + 1) : k;
      const found = (hubData.sessions || []).find((s) => s.harness === h && s.id === id) || null;
      if (found) memberSessions.push(found);
      return {
        key: k,
        harness: h,
        sessionId: id,
        sessionRecord: found,
        filePath: found?.filePath || "",
        harnessName: HARNESS_NAMES[h] || h,
        title: found?.title || id.slice(0, 12),
        projectName: found?.projectName || "",
        projectPath: found?.projectPath || "",
      };
    });

    const leadProjPath =
      members.find((m) => m.projectPath)?.projectPath ||
      (hubData.projects || []).find((p) => !p.isVirtual && p.path)?.path ||
      "";
    const leadProjName =
      members.find((m) => m.projectName)?.projectName ||
      (leadProjPath ? path.basename(leadProjPath) : "Workspace");

    if (leadProjPath && fs.existsSync(leadProjPath)) {
      try {
        syncProjectSharedMemory({ projectPath: leadProjPath, projectName: leadProjName, baseHome });
      } catch {}
    }

    const memoryNodes = discoverMemoryNodes(leadProjPath, memberSessions, baseHome).slice(0, 6);
    const memoryFiles = memoryNodes.map((n) => ({
      id: n.id,
      title: n.title,
      sub: n.sub,
      scope: n.scope,
      filePath: n.filePath,
      snippet: n.snippet,
    }));

    const autoGenerated = extractAutoDistilledMemoryItems(members);
    const savedOverrides = group
      ? group.memory || []
      : readSingleSessionMemoryEntries(sessionKey);
    const materialized = materializeMemory(autoGenerated, savedOverrides);
    const visibleMemory = materialized
      .filter((m) => m && !m.hidden && typeof m.text === "string" && m.text.trim())
      .map((m) => ({
        id: m.id,
        kind: m.kind || "decision",
        text: m.text.trim(),
        pinned: Boolean(m.pinned),
        custom: Boolean(m.custom),
        autoExtracted: !m.custom,
      }));

    const contextCopy = [
      `# Unified Memory (${members.map((m) => `[${HARNESS_SHORT[m.harness] || m.harness}] ${m.title}`).join(" + ")})`,
      ...(leadProjName ? [`Project: ${leadProjName}${leadProjPath ? ` (${leadProjPath})` : ""}`] : []),
      ...(memoryFiles.length
        ? ["", "## Shared Memory Files", ...memoryFiles.map((f) => `- **${f.title}** (${f.sub}): \`${f.filePath}\``)]
        : []),
      "",
      "## Active Constraints & Decisions",
      ...(visibleMemory.length
        ? visibleMemory.map(
            (m) => `- **[${String(m.kind).toUpperCase()}${m.pinned ? " · PINNED" : ""}]** ${m.text}`
          )
        : ["- Auto-synced with SHARED_MEMORY.md."]),
    ].join("\n");

    return {
      kind: "mergedMemory",
      sessionTitle: members[0]?.title || "Conversation",
      title: `Memory · ${members[0]?.title || "Conversation"}`,
      subtitle:
        members.length > 1
          ? `${members.length} linked conversations · ${visibleMemory.length} memory item(s)`
          : `${visibleMemory.length} memory item(s) · ${memoryFiles.length} shared file(s)`,
      targetKey: group ? group.targetKey : sessionKey,
      projectPath: leadProjPath,
      projectName: leadProjName,
      members,
      memoryFiles,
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

  function buildEcosystemConsentModalSpec() {
    const consent = readEcosystemConsent(baseHome);
    const idx = readEcosystemIndex(baseHome);
    return {
      kind: "ecosystemConsent",
      title: "Global Disk AI Ecosystem Discovery & Orca Alignment",
      subtitle:
        "Authorize local read-only discovery to unify your AI conversations, Git worktrees, folders, memories, skills & MCP tools into Orca.",
      consent,
      lastAlignedSummary: idx?.summary || null,
      lastAlignedAt: idx?.alignedAt || 0,
    };
  }

  function executeConsentedEcosystemAlignNow(patch = null) {
    if (patch && typeof patch === "object") {
      writeEcosystemConsent(baseHome, patch);
    }
    invalidateFastCaches();
    invalidateGitCache();
    registry.invalidateAll();
    const { hubData } = buildFullSnapshot({ bypassCache: true });
    const res = runConsentedEcosystemAlignment({
      baseHome,
      hubData,
      syncOrcaProjectsFn: ({ projects, baseHome: bh }) =>
        syncCuratedProjectsToOrca({ projects, baseHome: bh, allowCli: allowOrcaCli }),
      syncMcpAndRulesFn: () => syncAllMcpAndRules(),
    });
    invalidateFastCaches();
    registry.invalidateAll();
    return res;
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
        // [ZH] 内嵌 Prism 激活时不调用 `workspace.open`，彻底杜绝切换项目时中栏闪出空白终端（Screenshot 7）
        // [EN] Skip `workspace.open` when embedded Prism is active so focusing a project never pops open a blank center terminal
        if (state.focusedProjectPath && !state.embeddedPrismActive) {
          await focusOrcaWorkspaceByPath(state.focusedProjectPath);
        }
        pushFreshBoard();
        bumpState({ source: "focusProject" });
        break;
      }

      case "syncHostUiContext": {
        const cleanTokens = {};
        if (msg.hostTokens && typeof msg.hostTokens === "object") {
          for (const k of ["bg", "sidebar", "card", "popover", "fg", "muted", "primary", "border"]) {
            if (typeof msg.hostTokens[k] === "string" && msg.hostTokens[k].trim()) {
              cleanTokens[k] = msg.hostTokens[k].trim().slice(0, 80);
            }
          }
        }
        const cleanFonts = {};
        if (msg.hostFonts && typeof msg.hostFonts === "object") {
          for (const k of [
            "sans",
            "mono",
            "terminal",
            "smoothing",
            "ligatures",
            "fontSans",
            "fontMono",
            "fontTerminal",
            "codeSmoothing",
            "codeLigatures",
          ]) {
            if (typeof msg.hostFonts[k] === "string" && msg.hostFonts[k].trim()) {
              cleanFonts[k] = msg.hostFonts[k].trim().slice(0, 300);
            }
          }
        }
        const uiCtx = {
          colorScheme: msg.colorScheme === "light" ? "light" : msg.colorScheme === "dark" ? "dark" : "",
          skinMode: msg.skinMode === "adaptive" ? "adaptive" : msg.skinMode === "liquid-glass" ? "liquid-glass" : "",
          ...(Object.keys(cleanTokens).length > 0 ? { hostTokens: cleanTokens } : {}),
          ...(Object.keys(cleanFonts).length > 0 ? { hostFonts: cleanFonts } : {}),
          lang: typeof msg.lang === "string" ? (msg.lang.toLowerCase().startsWith("zh") ? "zh" : "en") : "",
          tab: msg.unifiedEmbed ? "briefing" : msg.tab === "briefing" ? "briefing" : msg.tab === "nexus" ? "nexus" : "",
          unifiedEmbed: Boolean(msg.unifiedEmbed),
          openProjectPicker: Boolean(msg.openProjectPicker),
          at: Date.now(),
        };
        state.hostUiContext = uiCtx;
        try {
          const uiStateFile = path.join(baseHome, ".multi-harness-hub", "orca-prism", "host-ui-state.json");
          fs.mkdirSync(path.dirname(uiStateFile), { recursive: true, mode: 0o700 });
          atomicWriteTextSync(uiStateFile, JSON.stringify(uiCtx) + "\n", { defaultMode: 0o600 });
        } catch {}
        emitBroadcast("hub.uiSync", uiCtx);
        bumpState({ source: "syncHostUiContext" });
        return { seq: state.seq, messages: [], hostUiContext: uiCtx };
      }

      case "openEcosystemAlignModal": {
        modal = buildEcosystemConsentModalSpec();
        break;
      }

      case "setEcosystemConsentAndAlign": {
        const nextStatus = msg.consentStatus === "declined" ? "declined" : "granted";
        const isZh = state.hostUiContext?.lang === "zh";
        if (nextStatus === "declined") {
          writeEcosystemConsent(baseHome, { status: "declined" });
          toast = isZh
            ? "已暂停本机 AI 生态自动识别，随时可在高级设置中重新开启。"
            : "Paused global disk AI workspace discovery. You can re-enable it anytime from Settings.";
          break;
        }
        const alignRes = executeConsentedEcosystemAlignNow({
          status: "granted",
          ...(msg.scopes && typeof msg.scopes === "object" ? { scopes: msg.scopes } : {}),
        });
        const sum = alignRes?.manifest?.summary;
        toast = sum
          ? isZh
            ? `已完成本机 AI 生态对齐：${sum.projectsAligned} 个项目 · ${sum.gitWorktrees} 个工作树 · ${sum.conversationsIndexed} 条对话 · ${sum.mcpServersDetected} 个 MCP 服务。`
            : `Aligned ${sum.projectsAligned} project(s), ${sum.gitWorktrees} worktree(s), ${sum.conversationsIndexed} conversation(s) & ${sum.mcpServersDetected} MCP server(s) with Orca.`
          : isZh
            ? "已完成本机 AI 生态与 Orca 对齐。"
            : "Local AI ecosystem aligned with Orca.";
        pushFreshBoard();
        bumpState({ source: "ecosystemAlign" });
        break;
      }

      case "openOmniSearch": {
        const { hubData } = buildFullSnapshot();
        modal = buildQuickSwitchModalSpec(hubData);
        break;
      }

      case "openProjectTerminal": {
        const isSystemScope = msg.scope === "system";
        const currentSnap = buildFullSnapshot().board;
        const projPath = isSystemScope ? baseHome : String(msg.projectPath || currentSnap.effectiveProjectPath || "");
        const projName = isSystemScope
          ? "System CLI (~)"
          : String(msg.projectName || (projPath ? path.basename(projPath) : "Workspace"));
        // [ZH] 默认在右侧边栏右下角打开系统级全局 CLI 终端（右上角保持 Dashboard），仅在显式请求 `forceCenterTab` 时拉起中栏原生 PTY 终端
        // [EN] Default to opening the Bottom-Right System CLI beneath Top-Right Dashboard unless `forceCenterTab` is explicitly requested
        if (state.embeddedPrismActive && !msg.forceCenterTab) {
          domAction = {
            kind: "openRightDockedTerminal",
            scope: isSystemScope ? "system" : "project",
            projectPath: projPath,
            projectName: projName,
          };
          emitBroadcast("orca.domAction", domAction);
          return {
            seq: state.seq,
            messages: outgoing,
            domAction,
          };
        }
        const ws =
          (!isSystemScope && resolveOrcaWorkspaceForPath(projPath)) ||
          state.orcaWorkspaceMap?.workspaces?.[0];
        if (ws?.workspaceId) {
          await hostCall("workspace.open", { workspaceId: ws.workspaceId });
          const created = await hostCall("terminal.create", {
            workspaceId: ws.workspaceId,
            title: isSystemScope ? "System CLI (~)" : projName || path.basename(ws.path) || "Shell",
            ...(isSystemScope ? { command: "cd ~ && clear" } : {}),
          });
          if (created?.terminalId) {
            await hostCall("terminal.focus", { terminalId: created.terminalId });
            toast = isSystemScope
              ? "Opened System CLI (~) terminal tab in Orca center stage."
              : `Opened project terminal tab in Orca center stage (${projName}).`;
          }
        } else {
          toast = "Sync or open a workspace in Orca first.";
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
        const dirIdentity = readDirectoryIdentity(projectPath);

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
              identity: dirIdentity,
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
              identity: dirIdentity,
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
              identity: dirIdentity,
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
            payload: {
              ...msg,
              confirmed: true,
              version: msg.version || rawBoard.version,
              identity: dirIdentity,
            },
          };
          pushFreshBoard();
          break;
        }

        try {
          const enabled = state.enabledHarnesses.filter((e) => Boolean(registry.get(e)?.resolveCliBinary(null)));
          const wfOpts = {
            enabled,
            identity: typeof msg.identity === "string" && msg.identity ? msg.identity : dirIdentity,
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
        const currentSnap = buildFullSnapshot().board;
        const projectPath = String(msg.projectPath || currentSnap.effectiveProjectPath || "");
        const projectName = String(msg.projectName || currentSnap.effectiveProjectName || "Workspace");
        const memPaths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
        fs.mkdirSync(path.dirname(memPaths.memoryFile), { recursive: true, mode: 0o700 });
        withFileLockSync(memPaths.memoryFile, () => {
          atomicWriteTextSync(memPaths.memoryFile, String(msg.content || ""), { defaultMode: 0o600 });
        });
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
            gitStatus: String(msg.gitStatus || ""),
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
            const uDiff = buildUniversalFileDiff({
              filePath,
              repoRoot,
              gitStatus: String(msg.gitStatus || ""),
            });
            if (uDiff?.ok && (uDiff.isRichBinary || uDiff.isProseText) && uDiff.rawDiffText) {
              body = uDiff.rawDiffText;
            }
          } catch {}
          if (!body) {
            try {
              const diff = collectScopedGitDiff(repoRoot, [filePath], 64 * 1024);
              body = diff?.diffText || "";
            } catch {}
          }
        }
        if (!body) {
          try {
            const st = fs.statSync(filePath);
            body = st.isDirectory()
              ? (listDirectoryEntries(filePath, 120).entries || [])
                  .map((e) => `${e.isDir || e.isDirectory ? "[DIR] " : "      "}${e.name}`)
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
        const targetHarness = String(msg.targetHarness || msg.preselectedTargetHarness || "");
        const collab = await buildCollaborativeActionPayload({
          intent: msg.intent || msg.preselectedIntent || "handoff",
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
            const promptToSend = String(msg.prompt || "").trim();
            if (promptToSend && spawned.terminalId) {
              await hostCall("terminal.sendText", {
                terminalId: spawned.terminalId,
                text: promptToSend,
                enter: true,
              });
            }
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

      case "addSubstackSeed": {
        const res = addSubstackSeed(String(msg.seed || ""), baseHome);
        outgoing.push({
          type: "substackSeedsUpdated",
          ok: res.ok,
          added: res.added || null,
          seeds: res.seeds || [],
          error: res.error || "",
        });
        if (res.ok) {
          outgoing.push(readBriefingState(true));
          bumpState({ source: "substackSeedAdded" });
        }
        break;
      }

      case "removeSubstackSeed": {
        const res = removeSubstackSeed(String(msg.seed || ""), baseHome);
        outgoing.push({
          type: "substackSeedsUpdated",
          ok: true,
          seeds: res.seeds || [],
        });
        outgoing.push(readBriefingState(true));
        bumpState({ source: "substackSeedRemoved" });
        break;
      }

      case "askAiRead": {
        const item = msg.item && typeof msg.item === "object" ? msg.item : {};
        const itemId = String(msg.itemId || item.id || "");
        const itemTitle = String(msg.title || item.title || "AI Dispatch").trim();
        const itemLink = String(msg.url || item.link || "").trim();
        const itemSummary = String(msg.summary || item.summary || "").trim();
        const itemSource = String(msg.sourceName || item.sourceName || "").trim();
        const itemArxivUrl = String(msg.arxivUrl || item.arxivUrl || "").trim();
        const itemPwcUrl = String(msg.pwcUrl || item.pwcUrl || "").trim();
        const itemGithubRepo = String(msg.githubRepo || item.githubRepo || "").trim();
        const itemCategory = String(msg.category || item.category || "").trim();
        const itemSourceId = String(msg.sourceId || item.sourceId || "").trim();
        const preferZh =
          typeof msg.preferZh === "boolean"
            ? msg.preferZh
            : Boolean(state.hostUiContext?.lang === "zh" || /[\u4e00-\u9fff]/.test(itemTitle));

        const isPaper = isAcademicPaperItem({
          url: itemLink,
          arxivUrl: itemArxivUrl,
          pwcUrl: itemPwcUrl,
          title: itemTitle,
          category: itemCategory,
          sourceId: itemSourceId,
          sourceName: itemSource,
        });

        outgoing.push({
          type: "aiReadStarted",
          itemId,
          isPaper,
          harnessName: HARNESS_NAMES[state.activeHarness] || "Active Session",
        });

        const [excerpt, dossier] = await Promise.all([
          itemLink && /^https?:\/\//i.test(itemLink)
            ? fetchArticleExcerpt(itemLink).catch(() => "")
            : Promise.resolve(""),
          isPaper
            ? queryPapersWithCodeDossier({
                title: itemTitle,
                query: itemTitle,
                sourceUrl: itemLink,
                arxivUrl: itemArxivUrl,
                githubRepo: itemGithubRepo,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);

        const effectiveTitle = String(dossier?.officialTitle || itemTitle).trim();
        const resolvedArxivId = String(dossier?.arxivId || extractArxivId(itemArxivUrl) || extractArxivId(itemLink) || "").trim();
        const resolvedRouteId = String(dossier?.routeId || resolvedArxivId || "").trim();
        const pwcPaperUrl =
          dossier?.pwcUrl ||
          itemPwcUrl ||
          buildPapersWithCodeUrl({
            query: itemTitle,
            title: effectiveTitle,
            sourceUrl: itemLink,
            arxivId: resolvedArxivId,
            mode: "paper",
          });
        const pwcPdfUrl =
          dossier?.pwcPdfUrl ||
          (resolvedRouteId ? buildPapersWithCodeUrl({ arxivId: resolvedRouteId, mode: "pdf" }) : "");
        const pwcChatPrompt = isPaper
          ? buildPwcNativeChatPrompt({
              title: effectiveTitle,
              query: itemTitle,
              arxivId: resolvedArxivId,
              sourceUrl: itemLink,
              githubRepo: dossier?.githubRepo || itemGithubRepo,
              preferZh,
            })
          : "";
        const pwcChatUrl = isPaper
          ? buildPapersWithCodeUrl({
              query: itemTitle,
              title: effectiveTitle,
              arxivId: resolvedArxivId,
              mode: "chat",
              pwcChatPrompt,
            })
          : "";
        const finalPrompt = isPaper
          ? buildPaperGuidedStudyPrompt({
              title: effectiveTitle,
              query: itemTitle,
              sourceUrl: itemLink,
              githubRepo: dossier?.githubRepo || itemGithubRepo,
              sourceName: itemSource,
              summary: itemSummary,
              excerpt: excerpt ? excerpt.slice(0, 7500) : "",
              papersWithCodeUrl: pwcPaperUrl,
              dossier,
              preferZh,
            })
          : buildArticleGuidedSummaryPrompt({
              title: effectiveTitle,
              sourceUrl: itemLink,
              sourceName: itemSource,
              summary: itemSummary,
              excerpt: excerpt ? excerpt.slice(0, 8000) : "",
              preferZh,
            });

        const displayPrompt = isPaper
          ? preferZh
            ? `✦ 论文精讲（Papers with Code 实时检索）· 《${effectiveTitle}》${itemLink ? `\n${itemLink}` : ""}`
            : `✦ Paper Guided Lecture (Papers with Code) · "${effectiveTitle}"${itemLink ? `\n${itemLink}` : ""}`
          : preferZh
            ? `✦ 文章精读与核心总结 · 《${effectiveTitle}》${itemSource ? ` (${itemSource})` : ""}${itemLink ? `\n${itemLink}` : ""}`
            : `✦ Article Deep Summary · "${effectiveTitle}"${itemSource ? ` (${itemSource})` : ""}${itemLink ? `\n${itemLink}` : ""}`;

        writePaperDeepReadSignal(baseHome, {
          isPaper,
          arxivId: resolvedArxivId,
          routeId: resolvedRouteId,
          title: effectiveTitle,
          query: itemTitle,
          sourceUrl: itemLink,
          githubRepo: dossier?.githubRepo || itemGithubRepo,
          papersWithCodeUrl: pwcPaperUrl,
          pwcChatUrl,
          pwcPdfUrl,
          pwcChatPrompt,
          prompt: finalPrompt,
          autoSend: true,
        });

        outgoing.push({
          type: "aiReadResult",
          itemId,
          ok: true,
          isPaper,
          harnessName: HARNESS_NAMES[state.activeHarness] || "Active Session",
          papersWithCodeUrl: pwcPaperUrl,
          pwcChatUrl,
        });
        domAction = {
          kind: "deliverDeepReadToStage",
          isPaper,
          openPwcSidebar: isPaper,
          title: effectiveTitle,
          query: itemTitle,
          sourceUrl: itemLink,
          arxivId: resolvedArxivId,
          routeId: resolvedRouteId,
          githubRepo: dossier?.githubRepo || itemGithubRepo,
          papersWithCodeUrl: pwcPaperUrl,
          pwcPaperUrl,
          pwcPdfUrl,
          pwcChatUrl,
          pwcChatPrompt,
          prompt: finalPrompt,
          displayPrompt,
          autoSend: true,
        };
        break;
      }

      case "launchPaperDeepRead": {
        const paperTitle = String(msg.title || msg.query || "Paper Deep Read").trim();
        const paperQuery = String(msg.query || paperTitle).trim();
        const paperUrl = String(msg.sourceUrl || msg.url || "").trim();
        const userPrompt = String(msg.userPrompt || "").trim();
        const attachmentPaths = Array.isArray(msg.attachmentPaths)
          ? msg.attachmentPaths.map((p) => String(p || "").trim()).filter(Boolean)
          : [];
        const preferZh =
          typeof msg.preferZh === "boolean"
            ? msg.preferZh
            : Boolean(state.hostUiContext?.lang === "zh" || /[\u4e00-\u9fff]/.test(`${userPrompt} ${paperQuery}`));

        const isExplicitNonPaperUrl =
          Boolean(paperUrl && /^https?:\/\//i.test(paperUrl)) &&
          !extractArxivId(paperUrl) &&
          !extractArxivId(paperQuery) &&
          !isAcademicPaperItem({ url: paperUrl, title: paperTitle });
        const isPaper = !isExplicitNonPaperUrl;

        const [excerpt, dossier] = await Promise.all([
          paperUrl && /^https?:\/\//i.test(paperUrl)
            ? fetchArticleExcerpt(paperUrl).catch(() => "")
            : Promise.resolve(""),
          isPaper
            ? queryPapersWithCodeDossier({
                title: paperTitle,
                query: paperQuery,
                sourceUrl: paperUrl,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);

        const effectiveTitle = String(dossier?.officialTitle || paperTitle).trim();
        const resolvedArxivId = String(dossier?.arxivId || extractArxivId(paperUrl) || extractArxivId(paperQuery) || "").trim();
        const resolvedRouteId = String(dossier?.routeId || resolvedArxivId || "").trim();
        const pwcUrl =
          dossier?.pwcUrl ||
          buildPapersWithCodeUrl({
            query: paperQuery,
            title: effectiveTitle,
            sourceUrl: paperUrl,
            arxivId: resolvedArxivId,
            mode: "paper",
          });
        const pwcPdfUrl =
          dossier?.pwcPdfUrl ||
          (resolvedRouteId ? buildPapersWithCodeUrl({ arxivId: resolvedRouteId, mode: "pdf" }) : "");
        const pwcChatPrompt = isPaper
          ? buildPwcNativeChatPrompt({
              title: effectiveTitle,
              query: paperQuery,
              arxivId: resolvedArxivId,
              sourceUrl: paperUrl,
              githubRepo: dossier?.githubRepo || "",
              userPrompt,
              preferZh,
              hasAttachments: attachmentPaths.length > 0,
            })
          : "";
        const pwcChatUrl = isPaper
          ? buildPapersWithCodeUrl({
              query: paperQuery,
              title: effectiveTitle,
              arxivId: resolvedArxivId,
              mode: "chat",
              pwcChatPrompt,
            })
          : "";
        const guidedPrompt = isPaper
          ? buildPaperGuidedStudyPrompt({
              title: effectiveTitle,
              query: paperQuery,
              userPrompt,
              sourceUrl: paperUrl,
              excerpt: excerpt ? excerpt.slice(0, 7500) : "",
              attachmentPaths,
              papersWithCodeUrl: pwcUrl,
              dossier,
              preferZh,
            })
          : buildArticleGuidedSummaryPrompt({
              title: effectiveTitle,
              sourceUrl: paperUrl,
              excerpt: excerpt ? excerpt.slice(0, 8000) : "",
              userPrompt,
              preferZh,
            });

        const displayPrompt = isPaper
          ? preferZh
            ? `✦ 论文精讲（Papers with Code 实时检索）· 《${effectiveTitle}》`
            : `✦ Paper Guided Lecture (Papers with Code) · "${effectiveTitle}"`
          : preferZh
            ? `✦ 文章精读与核心总结 · 《${effectiveTitle}》`
            : `✦ Article Deep Summary · "${effectiveTitle}"`;

        const sig = writePaperDeepReadSignal(baseHome, {
          isPaper,
          arxivId: resolvedArxivId,
          routeId: resolvedRouteId,
          title: effectiveTitle,
          query: paperQuery,
          sourceUrl: paperUrl,
          githubRepo: dossier?.githubRepo || "",
          attachmentPaths,
          papersWithCodeUrl: pwcUrl,
          pwcChatUrl,
          pwcPdfUrl,
          pwcChatPrompt,
          prompt: guidedPrompt,
          autoSend: msg.autoSend !== false,
          targetHarness: String(msg.targetHarness || ""),
          sessionId: String(msg.sessionId || ""),
        });
        outgoing.push({
          type: "paperDeepReadLaunched",
          ok: true,
          isPaper,
          signalId: sig.id,
          papersWithCodeUrl: pwcUrl,
          pwcChatUrl,
          pwcPdfUrl,
          pwcChatPrompt,
          prompt: guidedPrompt,
        });
        domAction = {
          kind: "deliverDeepReadToStage",
          isPaper,
          openPwcSidebar: isPaper,
          title: effectiveTitle,
          query: paperQuery,
          sourceUrl: paperUrl,
          arxivId: resolvedArxivId,
          routeId: resolvedRouteId,
          githubRepo: dossier?.githubRepo || "",
          attachmentPaths,
          papersWithCodeUrl: pwcUrl,
          pwcPaperUrl: pwcUrl,
          pwcPdfUrl,
          pwcChatUrl,
          pwcChatPrompt,
          prompt: guidedPrompt,
          displayPrompt,
          autoSend: msg.autoSend !== false,
        };
        break;
      }

      case "openSetup":
      case "openFeedSettings": {
        const syncRes = syncAllMcpAndRules({ explicitUserAction: false });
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
        const syncRes = syncAllMcpAndRules({ explicitUserAction: true });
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
        const { hubData: snapHub, board: snapBoard } = buildFullSnapshot();
        const found = (snapHub.sessions || []).find((s) => s.harness === targetHarness && s.id === rawSid);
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
          const liveCard =
            [
              ...(snapBoard?.focusedProjectCards || []),
              ...(snapBoard?.liveCards || []),
              ...(snapBoard?.cards || []),
            ].find((c) => c && c.harness === targetHarness && c.sessionId === rawSid) || null;
          if (convAction && liveCard) {
            const tel = liveCard.telemetry || {};
            convAction.liveTelemetry = {
              activityState: liveCard.activityState || found.activityState || "",
              modelLabel: String(tel.modelLabel || liveCard.model || "").replace(/^(?:Gemini\s+4\s+|Claude\s+)/i, "").trim(),
              gitBranch: liveCard.gitBranch || "",
              ctxPct:
                typeof tel.contextUsedPct === "number" && tel.contextUsedPct > 0
                  ? Math.min(100, Math.round(tel.contextUsedPct))
                  : null,
              tokPerSec:
                typeof tel.tokensPerSec === "number" && tel.tokensPerSec > 0
                  ? Math.round(tel.tokensPerSec)
                  : null,
              checklist: Array.isArray(liveCard.checklist) ? liveCard.checklist : [],
              subagents: Array.isArray(liveCard.subagents) ? liveCard.subagents.slice(0, 6) : [],
              latestSummary: liveCard.latestSummary || liveCard.focusGoal || "",
            };
          }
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

      case "openMergerCenter": {
        const { hubData, board: snapBoard } = buildFullSnapshot();
        const curProjPath = String(msg.projectPath || snapBoard.effectiveProjectPath || "");
        const curProjName = String(msg.projectName || snapBoard.effectiveProjectName || "Workspace");
        const candidates = (hubData.projects || [])
          .filter((p) => !p.isVirtual && p.path && normalizePath(p.path).toLowerCase() !== normalizePath(curProjPath).toLowerCase())
          .map((p) => ({
            id: p.id,
            name: p.name,
            path: p.path,
            sessionCount: (p.sessions || []).length,
          }));
        const sessionCandidates = (hubData.sessions || []).slice(0, 24).map((s) => ({
          key: `${s.harness}:${s.id}`,
          harness: s.harness,
          title: s.title,
          projectName: s.projectName || "Standalone",
        }));
        modal = {
          kind: "mergerCenterPicker",
          title: `4D Continuity & Department Merger · ${curProjName}`,
          subtitle: curProjPath || "Select a project or conversation to run a 7-dimension M&A impact preview:",
          targetProjectPath: curProjPath,
          targetProjectName: curProjName,
          projects: candidates,
          sessions: sessionCandidates,
          governance: curProjPath
            ? inspectProjectGovernance({ projectPath: curProjPath, projectName: curProjName, baseHome })
            : null,
        };
        break;
      }

      case "planContinuityMerger": {
        const { hubData, board: snapBoard } = buildFullSnapshot();
        const dirtyFiles = (snapBoard?.gitRadar?.files || []).map((f) => f.path).filter(Boolean);
        const plan = planContinuityMerger({
          mode: String(msg.mode || "session_into_session"),
          sourceSessionKey: String(msg.sourceSessionKey || ""),
          targetSessionKey: String(msg.targetSessionKey || ""),
          sourceProjectPath: String(msg.sourceProjectPath || ""),
          sourceProjectName: String(msg.sourceProjectName || ""),
          targetProjectPath: String(msg.targetProjectPath || ""),
          targetProjectName: String(msg.targetProjectName || ""),
          hubData,
          dirtyPaths: dirtyFiles,
          baseHome,
        });
        if (!plan.ok) {
          toast = plan.error || "Unable to build merger plan.";
        } else {
          modal = {
            kind: "mergerDueDiligence",
            ...plan,
          };
        }
        break;
      }

      case "executeContinuityMerger": {
        const { hubData } = buildFullSnapshot();
        const execRes = executeContinuityMerger({
          mode: String(msg.mode || ""),
          strategy: String(msg.strategy || ""),
          sourceSessionKey: String(msg.sourceSessionKey || ""),
          targetSessionKey: String(msg.targetSessionKey || ""),
          sourceProjectPath: String(msg.sourceProjectPath || ""),
          sourceProjectName: String(msg.sourceProjectName || ""),
          targetProjectPath: String(msg.targetProjectPath || ""),
          targetProjectName: String(msg.targetProjectName || ""),
          hubData,
          baseHome,
        });
        if (!execRes.ok) {
          toast = execRes.error || "Merger execution failed.";
        } else {
          registry.invalidateAll();
          toast = execRes.toast || "Merger completed with provenance receipt.";
          pushFreshBoard();
          bumpState({ source: "continuityMerger" });
        }
        break;
      }

      case "buildFourDimBrief": {
        const sessObj = msg.session || {};
        const targetHarness = String(msg.targetHarness || sessObj.harness || "antigravity");
        const baseBrief = buildFourDimContinuationBrief({
          session: sessObj,
          targetHarness,
          followUpText: String(msg.followUpText || ""),
          baseHome,
        });
        const directive =
          msg.modelId || msg.thinkingEffort || typeof msg.fastMode === "boolean"
            ? buildModelEffortContinuationDirective({
                sourceVendor: sessObj.harness || "antigravity",
                targetVendor: targetHarness,
                modelId: String(msg.modelId || ""),
                thinkingEffort: String(msg.thinkingEffort || ""),
                fastMode: Boolean(msg.fastMode),
                baseHome,
              })
            : null;
        const brief = directive ? `${directive.directiveLine}\n${baseBrief}` : baseBrief;
        outgoing.push({ type: "fourDimBrief", brief, directive });
        break;
      }

      case "applyVendorRuntimeConfig": {
        const applied = applyVendorRuntimeConfig({
          vendor: String(msg.vendor || state.activeHarness || "antigravity"),
          modelId: typeof msg.modelId === "string" ? msg.modelId : "",
          thinkingEffort: typeof msg.thinkingEffort === "string" ? msg.thinkingEffort : "",
          fastMode: typeof msg.fastMode === "boolean" ? msg.fastMode : undefined,
          changedField: String(msg.changedField || ""),
          baseHome,
        });
        if (ENGINES.includes(applied.vendor)) {
          state.activeHarness = applied.vendor;
        }
        outgoing.push({
          type: "runtimeModelEffortApplied",
          ...applied,
        });
        bumpState({ source: "applyVendorRuntimeConfig", vendor: applied.vendor });
        break;
      }

      case "importDroppedPathsIntoProject": {
        const targetDir = String(msg.targetDir || "").trim();
        const sourcePaths = Array.isArray(msg.sourcePaths) ? msg.sourcePaths.map((p) => String(p || "").trim()).filter(Boolean) : [];
        if (!targetDir || !fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
          toast = "Target project folder does not exist on disk.";
          break;
        }
        if (sourcePaths.length === 0) {
          toast = "No valid files or folders to import.";
          break;
        }
        const imported = [];
        const skipped = [];
        const realTargetDir = fs.realpathSync.native(targetDir);
        for (const src of sourcePaths.slice(0, 24)) {
          try {
            if (!fs.existsSync(src)) continue;
            const realSrc = fs.realpathSync.native(src);
            if (normalizePath(realSrc).toLowerCase() === normalizePath(realTargetDir).toLowerCase()) continue;
            if (isStrictSubpath(realSrc, realTargetDir)) {
              skipped.push(path.basename(realSrc));
              continue;
            }
            if (normalizePath(path.dirname(realSrc)).toLowerCase() === normalizePath(realTargetDir).toLowerCase()) {
              skipped.push(path.basename(realSrc));
              continue;
            }
            const base = path.basename(realSrc);
            const ext = path.extname(base);
            const stem = ext ? base.slice(0, -ext.length) : base;
            let dest = path.join(realTargetDir, base);
            let n = 1;
            while (fs.existsSync(dest)) {
              dest = path.join(realTargetDir, `${stem}-imported${n > 1 ? `-${n}` : ""}${ext}`);
              n += 1;
            }
            fs.cpSync(realSrc, dest, { recursive: true, errorOnExist: true });
            imported.push(path.basename(dest));
          } catch {}
        }
        invalidateGitCache();
        registry.invalidateAll();
        toast =
          imported.length > 0
            ? `Imported ${imported.length} item(s) into ${path.basename(realTargetDir)}: ${imported.slice(0, 3).join(", ")}${imported.length > 3 ? "…" : ""}`
            : skipped.length > 0
              ? `Already inside ${path.basename(realTargetDir)}: ${skipped.join(", ")}`
              : "Nothing imported.";
        pushFreshBoard();
        bumpState({ source: "importDroppedPaths" });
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
        const { hubData, stateMsg } = pushSidebarState(false);
        if (projPath) {
          // [ZH] 仅在显式打开工作区目录（`openProjectFolder`）或非 Prism 模式下调用 `workspace.open`，避免点击项目行弹出空白终端
          // [EN] Call `workspace.open` only for explicit folder switch or non-Prism mode so clicking a project row never spawns a terminal tab
          const switched =
            !state.embeddedPrismActive || msg.type !== "selectProjectRow"
              ? await focusOrcaWorkspaceByPath(projPath)
              : false;
          const ws = resolveOrcaWorkspaceForPath(projPath);
          let leadConversation = null;
          if (msg.type === "selectProjectRow") {
            const sbProj =
              (stateMsg.projects || []).find(
                (p) =>
                  (projId && p.id === projId) ||
                  (p.path && normalizePath(p.path).toLowerCase() === normalizePath(projPath).toLowerCase())
              ) || null;
            const leadStub = (sbProj?.sessions || [])[0] || null;
            const rawLead = leadStub
              ? (hubData.sessions || []).find((s) => s.harness === leadStub.harness && s.id === leadStub.id) || leadStub
              : null;
            if (rawLead) {
              leadConversation = buildOrcaConversationOpenPayload(rawLead, {
                projectPath: projPath,
                workspaceId: ws?.workspaceId || "",
                baseHome,
              });
            }
          }
          domAction = {
            kind: msg.type === "selectProjectRow" ? "selectProjectInOrca" : "revealLiveStage",
            projectId: projId,
            projectPath: projPath,
            workspaceId: ws?.workspaceId || "",
            leadConversation,
          };
          emitBroadcast("orca.domAction", domAction);
          if (switched && msg.type === "openProjectFolder") {
            toast = `Switched Orca workspace to ${path.basename(projPath)}`;
          }
        }
        bumpState({ source: "sidebarSelectProject" });
        break;
      }

      case "openWorktree": {
        const wtPath = String(msg.worktreePath || msg.projectPath || msg.path || "");
        if (wtPath) {
          return handleSidebarMessage({
            ...msg,
            type: "openProjectFolder",
            projectPath: wtPath,
          });
        }
        break;
      }

      case "createComposerWorktree": {
        const repoRoot = String(msg.repoRoot || msg.projectPath || state.focusedProjectPath || "").trim();
        const branchInput = String(msg.branchName || msg.name || "").trim();
        const harnessId = String(msg.harness || state.activeHarness || "agent").trim();
        const sessionKey = String(msg.sessionKey || "").trim();
        const lang = msg.lang === "zh" || msg.lang === "en" ? msg.lang : state.hostUiContext?.lang || "en";
        const isZh = lang === "zh";
        const gitRoot = repoRoot && fs.existsSync(repoRoot) ? findGitRoot(repoRoot) : "";
        if (!gitRoot) {
          toast = isZh ? "请先选择一个关联本地 Git 仓库的项目或会话。" : "Select a Git-backed project or conversation first.";
          break;
        }
        const mainRoot = resolveMainGitRepoRoot(gitRoot, baseHome) || gitRoot;
        if (!branchInput) {
          modal = {
            kind: "promptInput",
            title: isZh ? "新建隔离 Git Worktree" : "New Isolated Git Worktree",
            subtitle: mainRoot,
            initialValue: "",
            placeholder: isZh ? "输入分支名（如 feat/auth-flow）…" : "Enter branch name (e.g. feat/auth-flow)…",
            confirmLabel: isZh ? "创建并切换 Worktree" : "Create & Switch Worktree",
            payload: {
              type: "createComposerWorktree",
              repoRoot: mainRoot,
              harness: harnessId,
              sessionKey,
              lang,
            },
          };
          break;
        }
        const parentOfMain = path.dirname(mainRoot);
        const normParent = normalizePath(parentOfMain);
        const normHome = normalizePath(baseHome || HOME);
        const repoBaseName = path.basename(mainRoot) || "repo";
        const baseWorktreesDir =
          !parentOfMain || parentOfMain === path.parse(mainRoot).root || normParent === normHome
            ? path.join(baseHome || HOME, ".multi-harness-hub", "worktrees", `${repoBaseName}-worktrees`)
            : path.join(parentOfMain, `${repoBaseName}-worktrees`);
        const cleanedBranch = branchInput
          .replace(/^\/+|\/+$/g, "")
          .replace(/^(feat|fix|chore|refactor|docs|test):\s*/i, "$1/");
        const created = createIsolatedWorktree({
          repoRoot: mainRoot,
          taskSlug: cleanedBranch.includes("/") ? cleanedBranch : `feat/${cleanedBranch}`,
          harnessId,
          baseWorktreesDir,
          baseHome,
        });
        if (!created.ok) {
          toast = isZh ? `创建 Worktree 失败：${created.error}` : `Failed to create worktree: ${created.error}`;
          break;
        }
        registerCustomProject({
          projectPath: created.worktreePath,
          name: created.branch,
          baseHome,
        });
        invalidateAllCaches();
        domAction = {
          kind: "composerWorktreeCreated",
          worktreePath: created.worktreePath,
          mainRepoRoot: created.mainRepoRoot,
          branch: created.branch,
          sessionKey,
        };
        emitBroadcast("orca.domAction", domAction);
        pushSidebarState(true);
        bumpState({ source: "createComposerWorktree" });
        toast = isZh
          ? `已创建并切换至 Worktree「${created.branch}」`
          : `Created & switched to worktree "${created.branch}".`;
        break;
      }

      case "archiveSession":
      case "deleteSession": {
        const harness = String(msg.harness || "");
        const sessionId = String(msg.sessionId || "");
        const title = String(msg.title || sessionId || "Conversation");
        const filePath = String(msg.filePath || "");
        if (!harness || !sessionId) break;
        const lang = msg.lang === "zh" || msg.lang === "en" ? msg.lang : state.hostUiContext?.lang || "en";
        const isZh = lang === "zh";
        modal = {
          kind: "confirmWorkflowAction",
          title: isZh ? "删除对话记录" : "Delete Conversation",
          subtitle: `${HARNESS_NAMES[harness] || harness} · ${title}`,
          body: isZh
            ? `确认将对话「${title}」移入系统废纸篓？该操作将同步更新 Orca、VS Code 与对应终端历史列表。`
            : `Move conversation "${title}" to System Trash? This synchronizes immediately across Orca, VS Code, and CLI history.`,
          confirmLabel: isZh ? "确认删除" : "Delete",
          payload: {
            type: "confirmDeleteSession",
            harness,
            sessionId,
            title,
            filePath,
            lang,
          },
        };
        break;
      }

      case "confirmDeleteSession": {
        const harness = String(msg.harness || "");
        const sessionId = String(msg.sessionId || "");
        let filePath = String(msg.filePath || "");
        const title = String(msg.title || sessionId || "Conversation");
        const lang = msg.lang === "zh" || msg.lang === "en" ? msg.lang : state.hostUiContext?.lang || "en";
        const isZh = lang === "zh";
        if (!harness || !sessionId) break;
        if (!filePath) {
          try {
            const { hubData } = buildFullSnapshot();
            const hit = (hubData?.sessions || []).find((x) => x && x.harness === harness && x.id === sessionId);
            if (hit?.filePath) filePath = String(hit.filePath);
          } catch {}
        }
        const osTrashVscode = createOsSystemTrashVscodeAdapter({ baseHome });
        const delRes = await registry.deleteSession(osTrashVscode, { harness, sessionId, filePath });
        if (!delRes?.ok) {
          const errText = delRes?.error || (isZh ? "删除对话失败。" : "Could not delete conversation.");
          toast = errText;
          if (delRes?.retryable) {
            modal = {
              kind: "confirmWorkflowAction",
              title: isZh ? "删除未完成 · 可继续重试" : "Deletion Incomplete · Retry",
              subtitle: `${HARNESS_NAMES[harness] || harness} · ${title}`,
              body: errText,
              confirmLabel: isZh ? "继续重试" : "Retry",
              payload: {
                type: "confirmDeleteSession",
                harness,
                sessionId,
                title,
                filePath,
                lang,
              },
            };
          }
          break;
        }
        const key = `${harness}:${sessionId}`;
        const bareUuid = sessionId.replace(/^orca-/, "");
        const candidateKeys = new Set([key, `${harness}:${bareUuid}`, `${harness}:orca-${bareUuid}`]);
        for (const [rId, runEntry] of activeInspectorRuns.entries()) {
          if (candidateKeys.has(runEntry.sessionKey)) {
            try {
              runEntry.abort();
            } catch {}
            activeInspectorRuns.delete(rId);
          }
        }
        for (const ck of candidateKeys) {
          releaseWarmInspectorPipes(ck);
          try {
            const queued = listSessionPromptQueue(ck, baseHome);
            for (const qItem of Array.isArray(queued) ? queued : []) {
              if (qItem?.id) removeQueuedPrompt({ sessionKey: ck, itemId: qItem.id, baseHome });
            }
          } catch {}
          try {
            ungroupSession(ck, baseHome);
          } catch {}
        }
        for (const sidVar of new Set([sessionId, bareUuid, `orca-${bareUuid}`])) {
          if (!sidVar) continue;
          try {
            setInspectorLiveRunState(harness, sidVar, null, baseHome);
          } catch {}
          try {
            const compFile = resolveInspectorCompanionTurnsPath(harness, sidVar, baseHome);
            if (fs.existsSync(compFile)) fs.unlinkSync(compFile);
          } catch {}
        }
        try {
          const compDir = resolveInspectorCompanionDir(baseHome);
          for (const cand of [
            `${harness}_${sessionId}.jsonl`,
            `${harness}_${bareUuid}.jsonl`,
            `${harness}_${sessionId}.live.json`,
            `${harness}_${bareUuid}.live.json`,
          ]) {
            const p = path.join(compDir, cand);
            if (fs.existsSync(p)) fs.unlinkSync(p);
          }
        } catch {}
        try {
          clearSessionOverride({ harness, sessionId, baseHome });
          if (bareUuid && bareUuid !== sessionId) {
            clearSessionOverride({ harness, sessionId: bareUuid, baseHome });
          }
        } catch {}
        if (state.manualSelection?.sessionKey && candidateKeys.has(state.manualSelection.sessionKey)) {
          state.manualSelection.sessionKey = "";
        }
        domAction = {
          kind: "sessionDeletedInOrca",
          harness,
          sessionId,
          bareSessionId: bareUuid,
          sessionKey: key,
          orcaTabIds: Array.isArray(delRes?.orcaTabIds) ? delRes.orcaTabIds : [`structured-agent-session-${bareUuid}`],
          orcaSessionIds: Array.isArray(delRes?.orcaSessionIds) ? delRes.orcaSessionIds : [bareUuid],
        };
        emitBroadcast("orca.domAction", domAction);
        invalidateAllCaches();
        pushSidebarState(false);
        bumpState({ source: "deleteSession", deletedSessionKey: key });
        toast = isZh ? `已删除对话「${title}」（已同步清理 Orca 与终端索引）。` : `Deleted conversation "${title}".`;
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
        const isPrefetchOnly = Boolean(msg.prefetchOnly) && msg.type === "openSession";
        const isSilentTail = (Boolean(msg.silentTail) || isPrefetchOnly) && msg.type === "openSession";
        if (!isSilentTail && Number.isFinite(msg.clickSequence)) state.clickSequence = msg.clickSequence;
        const targetHarness = String(msg.harness || state.activeHarness || "antigravity");
        const rawSid = String(msg.sessionId || "");
        if (!isSilentTail) {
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
        }

        const cacheWasStale = Boolean(
          msg.type === "openSession" &&
            cachedHubSnapshot &&
            Date.now() - cachedHubSnapshotAt >= SNAPSHOT_CACHE_TTL_MS
        );
        const { hubData, board: fullBoard } = buildFullSnapshot({
          preferStaleCache: msg.type === "openSession",
        });
        const found = rawSid
          ? (hubData.sessions || []).find((s) => s.harness === targetHarness && s.id === rawSid)
          : null;
        const targetProjectPath = String(msg.projectPath || found?.projectPath || state.focusedProjectPath || "");
        if (targetProjectPath && !isSilentTail) {
          state.focusedProjectPath = targetProjectPath;
          const matchedProj = (hubData.projects || []).find(
            (p) => !p.isVirtual && p.path && normalizePath(p.path).toLowerCase() === normalizePath(targetProjectPath).toLowerCase()
          );
          if (matchedProj) state.focusedProjectId = matchedProj.id;
          // [ZH] 关键修复（Screenshot 7）：在 Prism 深度耦合模式下打开历史/IDE 对话时，严禁调用 `workspace.open` 触发 Orca 默认终端弹窗
          // [EN] Critical fix (Screenshot 7): Never invoke `workspace.open` during `openSession` in Prism mode to prevent unwanted terminal pop-ups
          if (!state.embeddedPrismActive || msg.type === "newSession" || msg.type === "openInTerminal") {
            await focusOrcaWorkspaceByPath(targetProjectPath);
          }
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
          // [ZH] 关键修复（Screenshot 2）：在 Prism 深度融合模式下点击会话只做零进程阅读/聚焦已打开聊天页，绝不调用 `terminal.focus` 创建或唤起终端进程
          // [EN] Critical fix (Screenshot 2): In embedded Prism mode, clicking a session never calls `terminal.focus` or spawns a terminal tab
          const liveMatch = !state.embeddedPrismActive
            ? state.orcaPanes.find((p) => p.nativeSessionId === rawSid)
            : null;
          if (liveMatch) {
            await hostCall("terminal.focus", { terminalId: liveMatch.terminalId });
            domAction = {
              kind: "focusTerminal",
              terminalId: liveMatch.terminalId,
              workspaceId: matchedWs?.workspaceId || "",
            };
          } else if (found) {
            // 构建完整真实历史对话与关联文件载荷（若会话正在运行则一并携带实时 checklist、模型、ctx%、tok/s 遥测供中栏 Live HUD 与右栏 Active 同步展示）
            const liveCard =
              [
                ...(fullBoard?.focusedProjectCards || []),
                ...(fullBoard?.liveCards || []),
                ...(fullBoard?.cards || []),
              ].find((c) => c && c.harness === targetHarness && c.sessionId === rawSid) || null;
            domAction = buildOrcaConversationOpenPayload(found, {
              projectPath: targetProjectPath,
              workspaceId: matchedWs?.workspaceId || "",
              baseHome,
            });
            if (domAction && liveCard) {
              const tel = liveCard.telemetry || {};
              domAction.liveTelemetry = {
                activityState: liveCard.activityState || found.activityState || "",
                modelLabel: String(tel.modelLabel || liveCard.model || "").replace(/^(?:Gemini\s+4\s+|Claude\s+)/i, "").trim(),
                gitBranch: liveCard.gitBranch || "",
                ctxPct:
                  typeof tel.contextUsedPct === "number" && tel.contextUsedPct > 0
                    ? Math.min(100, Math.round(tel.contextUsedPct))
                    : null,
                tokPerSec:
                  typeof tel.tokensPerSec === "number" && tel.tokensPerSec > 0
                    ? Math.round(tel.tokensPerSec)
                    : null,
                checklist: Array.isArray(liveCard.checklist) ? liveCard.checklist : [],
                subagents: Array.isArray(liveCard.subagents) ? liveCard.subagents.slice(0, 6) : [],
                latestSummary: liveCard.latestSummary || liveCard.focusGoal || "",
              };
            }
          } else if (state.embeddedPrismActive && !rawSid.startsWith("orca:")) {
            const preloadedOrcaTurns = await readOrcaDomainSessionTurnsAsync(baseHome, rawSid);
            const fallbackPayload = buildOrcaConversationOpenPayload(
              {
                id: rawSid,
                harness: targetHarness,
                title: String(msg.title || rawSid),
                filePath: String(msg.filePath || ""),
                projectPath: targetProjectPath,
                _preloadedOrcaTurns: preloadedOrcaTurns,
              },
              {
                projectPath: targetProjectPath,
                workspaceId: matchedWs?.workspaceId || "",
                baseHome,
              }
            );
            if (
              fallbackPayload &&
              (fallbackPayload.filePath ||
                (fallbackPayload.turns && fallbackPayload.turns.length > 0) ||
                rawSid.startsWith("orca-"))
            ) {
              domAction = fallbackPayload;
            }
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

        if (isSilentTail) {
          return {
            seq: state.seq,
            messages: outgoing,
            ...(domAction ? { domAction } : {}),
          };
        }

        if (domAction) emitBroadcast("orca.domAction", domAction);

        if (cacheWasStale) {
          // 先在 <2ms 内立即向渲染层返回历史对话内容，再将全盘 git status 快照刷新延后至下一事件循环，彻底消除点选历史会话时的同步主线程阻塞
          const bgTimer = setTimeout(() => {
            if (state.disposed) return;
            try {
              pushSidebarState(false);
              bumpState({ source: "sidebarOpenSession" });
            } catch {}
          }, 18);
          if (typeof bgTimer.unref === "function") bgTimer.unref();
        } else {
          pushSidebarState(false);
          bumpState({ source: "sidebarOpenSession" });
        }
        break;
      }

      case "sendInspectorTurn": {
        const requestId = String(msg.requestId || crypto.randomUUID());
        const sourceHarness = String(msg.sourceHarness || state.activeHarness || "antigravity");
        const sessionId = String(msg.sessionId || "");
        const targetHarness = String(msg.targetHarness || sourceHarness || "antigravity");
        const prompt = String(msg.prompt || "").trim();
        if (!sessionId || !prompt) {
          outgoing.push({
            type: "inspectorTurnStarted",
            requestId,
            ok: false,
            error: "Missing session ID or prompt text.",
          });
          break;
        }
        const effectiveProjPath = String(msg.projectPath || state.focusedProjectPath || "");
        const effectiveProjName = String(msg.projectName || "");
        const cleanUserDisplayPrompt = String(msg.displayPrompt || prompt);
        let effectivePromptForModel = prompt;
        let naturalWorkflow = null;
        let naturalMemoryMerge = null;
        if (!msg.skipNaturalWorkflow) {
          if (effectiveProjPath) {
            try {
              const nlRes = materializeNaturalWorkflow({
                prompt: cleanUserDisplayPrompt,
                currentHarness: targetHarness,
                currentSessionId: sessionId,
                projectPath: effectiveProjPath,
                projectName: effectiveProjName,
                baseHome,
              });
              if (nlRes?.matched) {
                let spawnedCount = 0;
                for (const sp of nlRes.immediateSpawns || []) {
                  const forkRes = startParallelForkedSession({
                    requestId: `nlwf-${crypto.randomUUID()}`,
                    sourceHarness,
                    parentSessionId: sessionId,
                    parentTitle: String(msg.title || ""),
                    targetHarness: sp.targetHarness,
                    projectPath: effectiveProjPath,
                    projectName: effectiveProjName,
                    prompt: sp.prompt,
                  });
                  if (forkRes?.ok) {
                    spawnedCount += 1;
                    if (sp.taskId) {
                      try {
                        updateProjectTaskStatus({
                          humanDecision: true,
                          source: "natural-workflow",
                          projectPath: effectiveProjPath,
                          projectName: effectiveProjName,
                          taskId: sp.taskId,
                          status: "in_progress",
                          baseHome,
                        });
                      } catch {}
                    }
                  }
                }
                naturalWorkflow = {
                  goal: nlRes.goal,
                  stepCount: (nlRes.tasks || []).length,
                  spawnedCount,
                };
              }
            } catch {}
          }
          try {
            const snap = buildFullSnapshot();
            const memRes = materializeNaturalMemoryMerge({
              prompt: cleanUserDisplayPrompt,
              currentHarness: targetHarness,
              currentSessionId: sessionId,
              projectPath: effectiveProjPath,
              projectName: effectiveProjName,
              sessions: snap?.hubData?.sessions || [],
              baseHome,
            });
            if (memRes?.matched) {
              if (memRes.injectedContextBlock) {
                effectivePromptForModel = `${memRes.injectedContextBlock}\n\n${effectivePromptForModel}`;
              }
              naturalMemoryMerge = {
                mergedCount: memRes.mergedCount || 0,
                vendors: memRes.vendors || [],
              };
            }
          } catch {}
          if (!/Papers with Code/i.test(effectivePromptForModel)) {
            try {
              const attachedPathsFromPrompt = [];
              const attLineRe = /^\s*-\s+@?(\/[^\r\n]+?)(?:\s+\((?:File|Folder)\))?\s*$/gm;
              let am;
              while ((am = attLineRe.exec(rawPrompt)) !== null) {
                if (am[1]) attachedPathsFromPrompt.push(am[1].trim());
              }
              if (Array.isArray(msg.attachmentPaths)) {
                for (const ap of msg.attachmentPaths) {
                  if (ap && !attachedPathsFromPrompt.includes(String(ap))) {
                    attachedPathsFromPrompt.push(String(ap));
                  }
                }
              }
              const userOnlyText = cleanUserDisplayPrompt.split(/\n##\s+Attached Files & Folders/i)[0].trim();
              const paperIntent = detectPaperDeepReadIntent({
                text: userOnlyText,
                attachments: attachedPathsFromPrompt,
              });
              if (paperIntent.matched && (paperIntent.query || paperIntent.hasPaperAttachment)) {
                const dossier = paperIntent.query
                  ? await queryPapersWithCodeDossier({
                      query: paperIntent.query,
                      title: paperIntent.query,
                      sourceUrl: paperIntent.academicUrl || "",
                    }).catch(() => null)
                  : null;
                const verifiedMatch =
                  paperIntent.hasPaperAttachment ||
                  Boolean(paperIntent.arxivId || paperIntent.academicUrl) ||
                  verifyDossierMatchesQuery(dossier, paperIntent.query, paperIntent);
                if (verifiedMatch) {
                  const preferZh = Boolean(
                    state.hostUiContext?.lang === "zh" || /[\u4e00-\u9fff]/.test(userOnlyText)
                  );
                  const effTitle = String(dossier?.officialTitle || paperIntent.query || "Paper").trim();
                  const resolvedArxiv = String(dossier?.arxivId || paperIntent.arxivId || "").trim();
                  const resolvedRoute = String(dossier?.routeId || resolvedArxiv || "").trim();
                  const pwcPaperUrl =
                    dossier?.pwcUrl ||
                    buildPapersWithCodeUrl({
                      query: paperIntent.query,
                      title: effTitle,
                      sourceUrl: paperIntent.academicUrl || "",
                      arxivId: resolvedArxiv,
                      mode: "paper",
                    });
                  const pwcPdfUrl =
                    dossier?.pwcPdfUrl ||
                    (resolvedRoute ? buildPapersWithCodeUrl({ arxivId: resolvedRoute, mode: "pdf" }) : "");
                  const pwcChatPrompt = buildPwcNativeChatPrompt({
                    title: effTitle,
                    query: paperIntent.query,
                    arxivId: resolvedArxiv,
                    sourceUrl: paperIntent.academicUrl || "",
                    githubRepo: dossier?.githubRepo || "",
                    userPrompt: userOnlyText,
                    preferZh,
                    hasAttachments: paperIntent.hasPaperAttachment,
                  });
                  const pwcChatUrl = buildPapersWithCodeUrl({
                    query: paperIntent.query,
                    title: effTitle,
                    arxivId: resolvedArxiv,
                    mode: "chat",
                    pwcChatPrompt,
                  });

                  // 自动在右侧边栏拉起原生 `https://paperswithcode.co` 演示，自动上传论文附件、填入导读提示词并自动发送
                  emitBroadcast("orca.domAction", {
                    kind: "openPapersWithCodeSidebar",
                    isPaper: true,
                    title: effTitle,
                    query: paperIntent.query,
                    sourceUrl: paperIntent.academicUrl || "",
                    arxivId: resolvedArxiv,
                    routeId: resolvedRoute,
                    githubRepo: dossier?.githubRepo || "",
                    attachmentPaths: paperIntent.attachmentPaths,
                    pwcPaperUrl,
                    pwcPdfUrl,
                    pwcChatUrl,
                    pwcChatPrompt,
                  });

                  if (dossier && (dossier.abstract || dossier.arxivId || dossier.githubRepo) && paperIntent.strongIntent) {
                    effectivePromptForModel = buildPaperGuidedStudyPrompt({
                      title: effTitle,
                      query: paperIntent.query,
                      userPrompt: userOnlyText,
                      sourceUrl: paperIntent.academicUrl || "",
                      attachmentPaths: attachedPathsFromPrompt,
                      dossier,
                      preferZh,
                    });
                  }
                }
              }
            } catch {}
          }
        }
        const started = startInPlaceInspectorTurn({
          requestId,
          sourceHarness,
          sessionId,
          targetHarness,
          projectPath: effectiveProjPath,
          projectName: effectiveProjName,
          title: String(msg.title || ""),
          filePath: String(msg.filePath || ""),
          prompt: effectivePromptForModel,
          displayPrompt: cleanUserDisplayPrompt,
          modelId: String(msg.modelId || ""),
          thinkingEffort: String(msg.thinkingEffort || ""),
          fastMode: typeof msg.fastMode === "boolean" ? msg.fastMode : undefined,
          permissionMode: String(msg.permissionMode || "full-access"),
          queueItemId: String(msg.queueItemId || ""),
        });
        outgoing.push({
          type: "inspectorTurnStarted",
          ...started,
          ...(naturalWorkflow ? { naturalWorkflow } : {}),
          ...(naturalMemoryMerge ? { naturalMemoryMerge } : {}),
        });
        if (naturalWorkflow || naturalMemoryMerge) {
          bumpState({ source: naturalWorkflow ? "naturalWorkflowMaterialized" : "naturalMemoryMerged" });
        }
        break;
      }

      case "prewarmInspectorTurn": {
        const sourceHarness = String(msg.sourceHarness || state.activeHarness || "antigravity");
        const sessionId = String(msg.sessionId || "");
        const targetHarness = String(msg.targetHarness || sourceHarness || "antigravity");
        const prewarmed = prewarmInspectorSession({
          sourceHarness,
          sessionId,
          targetHarness,
          projectPath: String(msg.projectPath || state.focusedProjectPath || ""),
          modelId: String(msg.modelId || ""),
          thinkingEffort: String(msg.thinkingEffort || ""),
          fastMode: typeof msg.fastMode === "boolean" ? msg.fastMode : undefined,
          permissionMode: String(msg.permissionMode || "full-access"),
        });
        outgoing.push({ type: "inspectorTurnPrewarmed", ...prewarmed });
        break;
      }

      case "releaseWarmInspectorTurn": {
        const sessKey = String(msg.sessionKey || "");
        releaseWarmInspectorPipes(sessKey);
        outgoing.push({ type: "warmInspectorReleased", ok: true, sessionKey: sessKey });
        break;
      }

      case "syncOrcaAccountEnv": {
        if (!state.orcaAccountEnv || typeof state.orcaAccountEnv !== "object") {
          state.orcaAccountEnv = {};
        }
        if (typeof msg.codexHome === "string") {
          const ch = msg.codexHome.trim();
          state.orcaAccountEnv.codexHome = ch && path.isAbsolute(ch) && fs.existsSync(ch) ? ch : "";
        }
        if (typeof msg.claudeConfigDir === "string") {
          const cd = msg.claudeConfigDir.trim();
          state.orcaAccountEnv.claudeConfigDir = cd && path.isAbsolute(cd) && fs.existsSync(cd) ? cd : "";
        }
        outgoing.push({ type: "orcaAccountEnvSynced", ok: true });
        break;
      }

      case "pollInspectorTurn": {
        const reqId = String(msg.requestId || "");
        const snap = reqId ? recentInspectorSnapshots.get(reqId) || null : null;
        outgoing.push({
          type: "inspectorTurnStatus",
          requestId: reqId,
          running: Boolean(reqId && activeInspectorRuns.has(reqId)),
          snapshot: snap,
        });
        break;
      }

      case "abortInspectorTurn": {
        const reqId = String(msg.requestId || "");
        const abortedSessionKeys = new Set();
        if (reqId && activeInspectorRuns.has(reqId)) {
          const entry = activeInspectorRuns.get(reqId);
          if (entry?.sessionKey) abortedSessionKeys.add(entry.sessionKey);
          entry.abort();
          activeInspectorRuns.delete(reqId);
        }
        if (msg.sessionKey) {
          const targetKey = String(msg.sessionKey);
          abortedSessionKeys.add(targetKey);
          for (const [k, entry] of activeInspectorRuns.entries()) {
            if (entry.sessionKey === targetKey) {
              entry.abort();
              activeInspectorRuns.delete(k);
            }
          }
        }
        for (const sk of abortedSessionKeys) {
          const colon = sk.indexOf(":");
          if (colon > 0) {
            try {
              setInspectorLiveRunState(sk.slice(0, colon), sk.slice(colon + 1), null, baseHome);
            } catch {}
          }
        }
        break;
      }

      case "enqueueSessionPrompt": {
        const targetSessKey = String(msg.sessionKey || "");
        const srcHarness = String(msg.harness || "");
        const srcSessionId = String(msg.sessionId || "");
        let hasLiveBackendRun = false;
        for (const entry of activeInspectorRuns.values()) {
          if (entry && entry.sessionKey === targetSessKey) {
            hasLiveBackendRun = true;
            break;
          }
        }
        const isResumableId = isSafeSessionId(srcSessionId) && !srcSessionId.startsWith("orca-");
        const externallyLocked = Boolean(
          isResumableId &&
            ((srcHarness === "antigravity" && isAntigravitySessionHeldByIde(srcSessionId)) ||
              (srcHarness === "codex" && isCodexSessionHeldByLock(srcSessionId)))
        );
        const enq = enqueueSessionPrompt({
          sessionKey: targetSessKey,
          harness: srcHarness,
          sessionId: srcSessionId,
          projectPath: String(msg.projectPath || state.focusedProjectPath || ""),
          projectName: String(msg.projectName || ""),
          prompt: String(msg.prompt || ""),
          displayPrompt: String(msg.displayPrompt || msg.prompt || ""),
          attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
          targetHarness: String(msg.targetHarness || srcHarness || "antigravity"),
          modelId: String(msg.modelId || ""),
          thinkingEffort: String(msg.thinkingEffort || "high"),
          fastMode: Boolean(msg.fastMode),
          baseHome,
        });
        outgoing.push({
          type: "promptQueueUpdated",
          sessionKey: targetSessKey,
          actuallyBusy: hasLiveBackendRun || externallyLocked,
          externallyLocked,
          ...enq,
        });
        bumpState({ source: "promptQueueEnqueue" });
        break;
      }

      case "updateQueuedPrompt": {
        const upd = updateQueuedPrompt({
          sessionKey: String(msg.sessionKey || ""),
          itemId: String(msg.itemId || ""),
          prompt: typeof msg.prompt === "string" ? msg.prompt : undefined,
          displayPrompt: typeof msg.displayPrompt === "string" ? msg.displayPrompt : undefined,
          targetHarness: typeof msg.targetHarness === "string" ? msg.targetHarness : undefined,
          modelId: typeof msg.modelId === "string" ? msg.modelId : undefined,
          thinkingEffort: typeof msg.thinkingEffort === "string" ? msg.thinkingEffort : undefined,
          fastMode: typeof msg.fastMode === "boolean" ? msg.fastMode : undefined,
          moveDelta: Number(msg.moveDelta) || 0,
          retryFailed: Boolean(msg.retryFailed),
          baseHome,
        });
        outgoing.push({ type: "promptQueueUpdated", sessionKey: String(msg.sessionKey || ""), ...upd });
        bumpState({ source: "promptQueueUpdate" });
        break;
      }

      case "removeQueuedPrompt": {
        const rem = removeQueuedPrompt({
          sessionKey: String(msg.sessionKey || ""),
          itemId: String(msg.itemId || ""),
          baseHome,
        });
        outgoing.push({ type: "promptQueueUpdated", sessionKey: String(msg.sessionKey || ""), ...rem });
        bumpState({ source: "promptQueueRemove" });
        break;
      }

      case "coalesceQueuedPrompts": {
        const coal = coalesceQueuedPrompts({
          sessionKey: String(msg.sessionKey || ""),
          baseHome,
        });
        outgoing.push({ type: "promptQueueUpdated", sessionKey: String(msg.sessionKey || ""), ...coal });
        bumpState({ source: "promptQueueCoalesce" });
        break;
      }

      case "claimNextQueuedPrompt": {
        const claimed = claimNextQueuedPrompt({
          sessionKey: String(msg.sessionKey || ""),
          itemId: String(msg.itemId || ""),
          requestId: String(msg.requestId || ""),
          baseHome,
        });
        outgoing.push({ type: "promptQueueClaimed", sessionKey: String(msg.sessionKey || ""), ...claimed });
        bumpState({ source: "promptQueueClaim" });
        break;
      }

      case "completeQueuedPrompt": {
        const doneRes = completeQueuedPrompt({
          sessionKey: String(msg.sessionKey || ""),
          itemId: String(msg.itemId || ""),
          requestId: String(msg.requestId || ""),
          ok: msg.ok !== false,
          error: String(msg.error || ""),
          baseHome,
        });
        outgoing.push({ type: "promptQueueUpdated", sessionKey: String(msg.sessionKey || ""), ...doneRes });
        bumpState({ source: "promptQueueComplete" });
        break;
      }

      case "forkParallelSessionFromPrompt": {
        const sourceHarness = String(msg.sourceHarness || "antigravity");
        const parentSessionId = String(msg.parentSessionId || "");
        const parentKey = String(msg.sessionKey || (parentSessionId ? `${sourceHarness}:${parentSessionId}` : ""));
        const targetHarness = String(msg.targetHarness || sourceHarness || "antigravity");
        const rawPrompt = String(msg.prompt || "").trim();
        const projectPath = String(msg.projectPath || state.focusedProjectPath || "");
        const projectName = String(msg.projectName || (projectPath ? path.basename(projectPath) : "Workspace"));
        const parentTitle = String(msg.parentTitle || projectName || "Parallel Session");
        if (!rawPrompt) break;
        if (msg.queueItemId && parentKey) {
          removeQueuedPrompt({ sessionKey: parentKey, itemId: String(msg.queueItemId), baseHome });
        }
        const forkReqId = String(msg.requestId || `fork-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
        const startedFork = startParallelForkedSession({
          requestId: forkReqId,
          sourceHarness,
          parentSessionId,
          parentTitle,
          targetHarness,
          projectPath,
          projectName,
          prompt: rawPrompt,
          modelId: String(msg.modelId || ""),
          thinkingEffort: String(msg.thinkingEffort || ""),
          fastMode: typeof msg.fastMode === "boolean" ? msg.fastMode : undefined,
        });
        outgoing.push({
          type: "parallelSessionForked",
          parentSessionKey: parentKey,
          queue: parentKey ? listSessionPromptQueue(parentKey, { baseHome }) : [],
          ...startedFork,
        });
        toast = startedFork.ok
          ? `Launched parallel ${HARNESS_NAMES[targetHarness] || targetHarness} session in ${projectName}.`
          : startedFork.error || "Failed to launch parallel session.";
        bumpState({ source: "parallelSessionFork" });
        break;
      }

      case "resumeCliInOrcaPane": {
        const launched = await spawnAgentTerminalInOrca({
          harness: String(msg.targetHarness || "claude"),
          sessionId: String(msg.sessionId || ""),
          isNew: !msg.sessionId,
          projectPath: String(msg.projectPath || state.focusedProjectPath || ""),
          title: String(msg.title || ""),
          modelId: String(msg.modelId || ""),
          thinkingEffort: String(msg.thinkingEffort || ""),
          fastMode: Boolean(msg.fastMode),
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

      case "openProjectMemory":
      case "saveProjectMemory":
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

      case "copyToSystemClipboard": {
        const text = String(msg.text ?? "");
        let copied = false;
        try {
          if (process.platform === "darwin") {
            const r = require("node:child_process").spawnSync("/usr/bin/pbcopy", [], {
              input: text,
              encoding: "utf8",
              timeout: 2500,
            });
            copied = r.status === 0;
          } else if (process.platform === "win32") {
            const r = require("node:child_process").spawnSync("clip", [], {
              input: text,
              encoding: "utf8",
              timeout: 2500,
            });
            copied = r.status === 0;
          } else {
            const r = require("node:child_process").spawnSync("xclip", ["-selection", "clipboard"], {
              input: text,
              encoding: "utf8",
              timeout: 2500,
            });
            copied = r.status === 0;
          }
        } catch {}
        outgoing.push({ type: "clipboardCopied", ok: copied });
        break;
      }

      case "addGroupMemoryNote": {
        const targetKey = String(msg.targetKey || "");
        const text = String(msg.text || "").trim();
        const kind = inferMemoryKindFromNaturalLanguage(text, String(msg.kind || ""));
        if (targetKey && text) {
          const groups = readSessionGroups(baseHome);
          const group =
            groups.find((g) => g.targetKey === targetKey || (g.sourceKeys || []).includes(targetKey)) || null;
          const effectiveTarget = group ? group.targetKey : targetKey;
          const existingEntries = group ? group.memory || [] : readSingleSessionMemoryEntries(effectiveTarget);
          const nextMemory = [
            {
              id: `note-${crypto.randomUUID()}`,
              custom: true,
              kind,
              text,
              pinned: msg.pinned !== false,
            },
            ...existingEntries,
          ];
          if (group) {
            saveGroupMemory(group, nextMemory, baseHome);
          } else {
            writeSingleSessionMemoryEntries(effectiveTarget, nextMemory);
          }

          const projPath = String(msg.projectPath || "").trim();
          const projName = String(msg.projectName || "").trim();
          if (projPath && fs.existsSync(projPath)) {
            try {
              const colon = effectiveTarget.indexOf(":");
              const srcHarness = colon > 0 ? effectiveTarget.slice(0, colon) : "antigravity";
              recordProjectCoordinationEvent(
                projPath,
                {
                  intent: "continue",
                  targetKind: "memory_note",
                  targetLabel: projName || path.basename(projPath),
                  fromHarness: srcHarness,
                  toHarness: "all",
                  note: `[${kind.toUpperCase()}] ${text}`,
                },
                { projectName: projName, baseHome }
              );
              syncProjectSharedMemory({ projectPath: projPath, projectName: projName, baseHome });
            } catch {}
          }

          toast = "Synced to Unified Memory & SHARED_MEMORY.md.";
          const { hubData } = pushSidebarState(false);
          modal = buildMergedMemoryModalSpec(effectiveTarget, hubData);
          bumpState({ source: "saveGroupMemory" });
        }
        break;
      }

      case "amendGroupMemoryItem": {
        const targetKey = String(msg.targetKey || "");
        const itemId = String(msg.itemId || "");
        const op = String(msg.op || "");
        if (targetKey && itemId && ["pin", "hide", "delete"].includes(op)) {
          const groups = readSessionGroups(baseHome);
          const group =
            groups.find((g) => g.targetKey === targetKey || (g.sourceKeys || []).includes(targetKey)) || null;
          const effectiveTarget = group ? group.targetKey : targetKey;
          const curEntries = [
            ...(group ? group.memory || [] : readSingleSessionMemoryEntries(effectiveTarget)),
          ];
          const idx = curEntries.findIndex((e) => e && e.id === itemId);
          if (op === "delete" && idx >= 0 && curEntries[idx].custom) {
            curEntries.splice(idx, 1);
          } else if (op === "hide") {
            if (idx >= 0) {
              if (curEntries[idx].custom) curEntries.splice(idx, 1);
              else curEntries[idx] = { ...curEntries[idx], hidden: true, pinned: false };
            } else {
              curEntries.push({ id: itemId, hidden: true });
            }
          } else if (op === "pin") {
            if (idx >= 0) {
              curEntries[idx] = { ...curEntries[idx], pinned: !curEntries[idx].pinned };
            } else {
              curEntries.push({ id: itemId, pinned: true });
            }
          }
          if (group) {
            saveGroupMemory(group, curEntries, baseHome);
          } else {
            writeSingleSessionMemoryEntries(effectiveTarget, curEntries);
          }
          const { hubData } = pushSidebarState(false);
          modal = buildMergedMemoryModalSpec(effectiveTarget, hubData);
          bumpState({ source: "amendGroupMemory" });
        }
        break;
      }

      case "dissolveHistoryGroup": {
        const key = `${msg.harness}:${msg.sessionId}`;
        ungroupSession(key, baseHome);
        registry.invalidateAll();
        toast = "Dissolved merged conversation group (original threads preserved).";
        pushSidebarState(false);
        bumpState({ source: "dissolveGroup" });
        break;
      }

      case "mergeSessionHistories": {
        const resolvedTargetKey = String(
          msg.targetKey || (msg.harness && msg.sessionId ? `${msg.harness}:${msg.sessionId}` : "")
        );
        if (msg.sourceKey && resolvedTargetKey) {
          mergeSessionGroups(resolvedTargetKey, [msg.sourceKey], baseHome, { mergedAt: Date.now() });
          registry.invalidateAll();
          toast = "Merged conversation histories.";
          pushSidebarState(false);
          bumpState({ source: "mergeGroup" });
        } else if (resolvedTargetKey) {
          const targetKey = resolvedTargetKey;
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
        if (msg.harness && msg.sessionId) {
          const osTrashVscode = createOsSystemTrashVscodeAdapter({ baseHome });
          await registry.togglePinSession(osTrashVscode, {
            harness: msg.harness,
            sessionId: msg.sessionId,
            pinned: Boolean(msg.pinned),
          });
          registry.invalidateAll();
        }
        pushSidebarState(false);
        bumpState({ source: "pinSession" });
        break;
      }

      case "renameSession": {
        const newTitle = String(msg.newTitle || msg.name || "").trim();
        if (!newTitle) {
          modal = {
            kind: "promptInput",
            title: "Rename Conversation",
            subtitle: msg.currentTitle || msg.sessionId || "",
            initialValue: msg.currentTitle || "",
            placeholder: "Enter conversation title…",
            confirmLabel: "Save Title",
            payload: { type: "renameSession", harness: msg.harness, sessionId: msg.sessionId },
          };
          break;
        }
        if (msg.harness && msg.sessionId) {
          const sid = String(msg.sessionId);
          const bareUuid = sid.replace(/^orca-/, "");
          const renRes = await registry.renameSession(createOsSystemTrashVscodeAdapter({ baseHome }), {
            harness: msg.harness,
            sessionId: sid,
            newTitle,
          });
          if (renRes && renRes.ok === false) {
            toast = renRes.error || "Could not rename conversation.";
          } else {
            domAction = {
              kind: "sessionRenamedInOrca",
              harness: String(msg.harness),
              sessionId: sid,
              bareSessionId: bareUuid,
              sessionKey: `${msg.harness}:${sid}`,
              newTitle,
            };
            emitBroadcast("orca.domAction", domAction);
            invalidateAllCaches();
            toast = `Renamed conversation to "${newTitle}".`;
          }
        }
        pushSidebarState(false);
        bumpState({ source: "renameSession" });
        break;
      }

      case "renameProject": {
        const newName = String(msg.newName || msg.name || "").trim();
        if (!newName) {
          modal = {
            kind: "promptInput",
            title: "Rename Project Label",
            subtitle: msg.projectPath || "Folder path on disk remains unchanged",
            initialValue: msg.currentName || "",
            placeholder: "Enter project display name…",
            confirmLabel: "Rename Project",
            payload: { type: "renameProject", projectId: msg.projectId, projectPath: msg.projectPath || "" },
          };
          break;
        }
          const { hubData } = buildFullSnapshot();
          const proj = (hubData.projects || []).find((p) => p.id === msg.projectId || (msg.projectPath && p.path === msg.projectPath));
          if (proj) {
            writeProjectAlias({
              projectId: proj.id,
              projectPath: proj.path || "",
              backingProjects: proj.backingProjects || [proj],
              newName,
              baseHome,
            });
            if (proj.path) {
              cascadeProjectRenameToMemory({
                projectPath: proj.path,
                oldName: proj.name,
                newName,
                projectSessions: proj.sessions || [],
                baseHome,
              });
              const ws = resolveOrcaWorkspaceForPath(proj.path);
              if (ws?.workspaceId) {
                await hostCall("workspace.rename", { workspaceId: ws.workspaceId, name: newName });
              }
            }
            registry.invalidateAll();
            toast = `Renamed project to "${newName}" (synced with Orca sidebar).`;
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
          registerCustomProject({
            projectPath: folderPath,
            name: path.basename(folderPath),
            baseHome,
          });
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
        const parentRoot = msg.targetDir ?? msg.targetProjectRoot ?? msg.parentProjectPath;
        if (msg.projectPath && parentRoot !== undefined) {
          await moveProjectIntoFolder({
            projectPath: msg.projectPath,
            targetProjectRoot: parentRoot || "",
            baseHome,
          });
          registry.invalidateAll();
          pushSidebarState(false);
          bumpState({ source: "nestProject" });
        }
        break;
      }

      case "forgetOfflineProject": {
        if (msg.projectPath) {
          forgetUnavailableProject({
            projectPath: msg.projectPath,
            diskIdentity: msg.diskIdentity || null,
            baseHome,
          });
          registry.invalidateAll();
          pushSidebarState(false);
          bumpState({ source: "forgetOfflineProject" });
        }
        break;
      }

      case "deleteProject": {
        if (msg.projectPath || msg.projectId) {
          hideProjectInTopology({
            projectId: msg.projectId || "",
            projectPath: msg.projectPath || "",
            baseHome,
          });
          registry.invalidateAll();
          toast = `Hid project "${msg.name || path.basename(msg.projectPath || "")}" from Hub list (files untouched).`;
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
        const lang = msg.lang === "zh" || msg.lang === "en" ? msg.lang : state.hostUiContext?.lang || "en";
        const isZh = lang === "zh";
        if (msg.confirmed !== true) {
          modal = {
            kind: "confirmTaskStatus",
            title: isZh
              ? `将「${path.basename(targetPath)}」移入废纸篓？`
              : `Move "${path.basename(targetPath)}" to Trash?`,
            subtitle: targetPath,
            body: isZh
              ? `该操作会将「${targetPath}」安全移入系统废纸篓。`
              : `This moves "${targetPath}" to the system Trash.`,
            confirmLabel: isZh ? "移入废纸篓" : "Move to Trash",
            payload: { ...msg, confirmed: true, lang },
          };
          break;
        }
        const osTrashVscode = createOsSystemTrashVscodeAdapter({ baseHome });
        const del = await deleteFileSystemEntry(osTrashVscode, { targetPath });
        if (!del.ok) {
          toast = isZh ? `移入废纸篓失败：${del.error}` : `Move to Trash failed: ${del.error}`;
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
          toast = isZh
            ? `已将「${path.basename(targetPath)}」移入废纸篓。`
            : `Moved "${path.basename(targetPath)}" to Trash.`;
        }
        pushSidebarState(false);
        bumpState({ source: "deleteFsEntry" });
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
        let dirPath = String(msg.targetPath || msg.dirPath || state.focusedProjectPath || "");
        if (dirPath && fs.existsSync(dirPath)) {
          try {
            if (fs.statSync(dirPath).isFile()) dirPath = path.dirname(dirPath);
          } catch {}
        }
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

      case "internalFileDragState":
      case "previewFileDrag":
      case "beginSideChatDrop": {
        return { seq: state.seq, messages: [] };
      }

      case "reviewGitDiff": {
        const key = String(msg.sessionKey || "");
        const colon = key.indexOf(":");
        const explicitHarness = typeof msg.harness === "string" && ENGINES.includes(msg.harness) ? msg.harness : "";
        const harness = explicitHarness || (colon > 0 ? key.slice(0, colon) : state.activeHarness);
        const sid = colon > 0 ? key.slice(colon + 1) : "";
        const { hubData } = buildFullSnapshot();
        const sess = sid ? (hubData.sessions || []).find((s) => s.harness === harness && s.id === sid) : null;
        const explicitRepo = typeof msg.repoRoot === "string" && msg.repoRoot.trim() ? msg.repoRoot.trim() : "";
        const repoRoot = explicitRepo || sess?.gitRepoRoot || sess?.projectPath || state.focusedProjectPath || "";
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
      case "openMergerCenter":
      case "planContinuityMerger":
      case "executeContinuityMerger":
      case "buildFourDimBrief":
      case "applyVendorRuntimeConfig":
      case "syncHostUiContext":
      case "openEcosystemAlignModal":
      case "setEcosystemConsentAndAlign":
      case "importDroppedPathsIntoProject":
      case "openSetup":
      case "saveOrcaHubSettings":
      case "addSubstackSeed":
      case "removeSubstackSeed":
      case "askAiRead":
      case "launchPaperDeepRead":
      case "openProjectMemory":
      case "openProjectSharedMemory":
      case "openOmniSearch": {
        const normalizedMsg =
          msg.type === "openProjectSharedMemory" ? { ...msg, type: "openProjectMemory" } : msg;
        const delegated = await handleNexusMessage(normalizedMsg);
        outgoing.push(...(delegated.messages || []).filter((m) => m.type !== "nexusState"));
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
      withFileLockSync(memPaths.memoryFile, () => {
        atomicWriteTextSync(memPaths.memoryFile, String(req.content || ""), { defaultMode: 0o600 });
      });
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
      return syncAllMcpAndRules({ explicitUserAction: true });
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

  const activeInspectorRuns = new Map();
  const recentInspectorSnapshots = new Map();
  const ephemeralInspectorSessionIds = new Set();

  function recordInspectorSnapshot(requestId, snap) {
    if (!requestId || !snap) return;
    if (recentInspectorSnapshots.has(requestId)) {
      recentInspectorSnapshots.delete(requestId);
    } else if (recentInspectorSnapshots.size >= 32) {
      let evictKey = "";
      for (const candKey of recentInspectorSnapshots.keys()) {
        if (!activeInspectorRuns.has(candKey)) {
          evictKey = candKey;
          break;
        }
      }
      if (!evictKey) evictKey = recentInspectorSnapshots.keys().next().value;
      if (evictKey) recentInspectorSnapshots.delete(evictKey);
    }
    recentInspectorSnapshots.set(requestId, snap);
  }

  function resolveExistingSpawnCwd(projectPath) {
    try {
      if (projectPath && fs.existsSync(projectPath) && fs.statSync(projectPath).isDirectory()) {
        return projectPath;
      }
    } catch {}
    return baseHome || HOME;
  }

  function resolveHarnessCliBinary(targetHarness) {
    try {
      const fromProvider = registry.get(targetHarness)?.resolveCliBinary?.(null);
      if (fromProvider && fs.existsSync(fromProvider)) return fromProvider;
    } catch {}
    if (targetHarness === "codex") {
      return findBinary("codex", [
        path.join(HOME, ".local", "bin", "codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      ]);
    }
    if (targetHarness === "claude") {
      return findBinary("claude", [
        path.join(HOME, ".local", "bin", "claude"),
        path.join(HOME, ".npm-global", "bin", "claude"),
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
      ]);
    }
    return findBinary("agy", [
      path.join(HOME, ".local", "bin", "agy"),
      path.join(HOME, ".gemini", "bin", "agy"),
      path.join(HOME, ".gemini", "antigravity", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]);
  }

  function isAntigravitySessionHeldByIde(sessionId) {
    if (!isSafeSessionId(sessionId)) return false;
    for (const rootName of ["antigravity", "antigravity-cli"]) {
      const lockFile = path.join(baseHome, ".gemini", rootName, "presence", `${sessionId}.lock`);
      if (fs.existsSync(lockFile) && isFileFlockHeld(lockFile, { baseHome })) return true;
    }
    return false;
  }

  function isCodexSessionHeldByLock(sessionId) {
    if (!isSafeSessionId(sessionId)) return false;
    const lockFile = path.join(baseHome, ".codex", "thread-writer-locks", `${sessionId}.lock`);
    return fs.existsSync(lockFile) && isFileFlockHeld(lockFile, { baseHome });
  }

  function extractPromptAttachmentHints(rawPrompt, projectPath = "") {
    const imagePaths = [];
    const extraDirs = [];
    const seenImgs = new Set();
    const seenDirs = new Set();
    const normProj = projectPath ? normalizePath(projectPath) : "";
    const text = String(rawPrompt || "");
    const rawLines = [];
    const xmlMatch = /<attached_files>\s*([\s\S]*?)\s*<\/attached_files>/i.exec(text);
    if (xmlMatch && xmlMatch[1]) {
      rawLines.push(...xmlMatch[1].split(/\r?\n/));
    }
    const mdIdx = text.indexOf("## Attached Files & Folders");
    if (mdIdx >= 0) {
      rawLines.push(...text.slice(mdIdx + "## Attached Files & Folders".length).split(/\r?\n/));
    }
    for (const line of rawLines) {
      const pm = /^-\s+@?(.+)$/.exec(line.trim());
      if (!pm) continue;
      const cand = pm[1]
        .replace(/\s+\((?:directory|file|folder)\)\s*$/i, "")
        .trim();
      if (!cand || !path.isAbsolute(cand) || !fs.existsSync(cand)) continue;
      try {
        const st = fs.statSync(cand);
        if (st.isFile() && /\.(?:png|jpe?g|webp|gif)$/i.test(cand)) {
          if (!seenImgs.has(cand) && imagePaths.length < 6) {
            seenImgs.add(cand);
            imagePaths.push(cand);
          }
        }
        const dir = st.isDirectory() ? cand : path.dirname(cand);
        const normDir = normalizePath(dir);
        if (
          normDir &&
          (!normProj || (normDir !== normProj && !isStrictSubpath(normProj, normDir))) &&
          !seenDirs.has(normDir) &&
          extraDirs.length < 6
        ) {
          seenDirs.add(normDir);
          extraDirs.push(dir);
        }
      } catch {}
    }
    return { imagePaths, extraDirs };
  }

  function normalizeInspectorPermissionMode(rawMode) {
    const m = String(rawMode || "").trim().toLowerCase();
    if (m === "read-only" || m === "plan" || m === "ask") return "read-only";
    if (m === "workspace-auto" || m === "accept-edits" || m === "auto") return "workspace-auto";
    return "full-access";
  }

  function buildNonInteractiveCliArgs({
    targetHarness,
    spec,
    sessionId,
    allowDirectResume,
    projectPath,
    prompt,
    imagePaths = [],
    extraDirs = [],
    omitModelFlag = false,
    omitServiceTierFlag = false,
    permissionMode = "full-access",
  }) {
    const perm = normalizeInspectorPermissionMode(permissionMode);
    const validDir = projectPath && fs.existsSync(projectPath) ? projectPath : "";
    const rawPrompt = String(prompt || "");
    const safePositionalPrompt = rawPrompt.trimStart().startsWith("-") ? ` ${rawPrompt}` : rawPrompt;
    if (targetHarness === "codex") {
      const imgFlags = imagePaths.flatMap((img) => ["-i", img]);
      const addDirFlags = extraDirs.flatMap((d) => ["--add-dir", d]);
      const codexPermFlags =
        perm === "read-only"
          ? ["--sandbox", "read-only"]
          : perm === "workspace-auto"
            ? ["--sandbox", "workspace-write", "--approve-for-me"]
            : ["--dangerously-bypass-approvals-and-sandbox"];
      const commonFlags = [
        ...codexPermFlags,
        "--skip-git-repo-check",
        ...(!omitModelFlag && spec.cliModelId ? ["-m", spec.cliModelId] : []),
        "-c",
        `model_reasoning_effort="${spec.thinkingEffort}"`,
        ...(!omitServiceTierFlag && spec.supportsDedicatedFast && spec.fastMode ? ["-c", 'service_tier="fast"'] : []),
        ...imgFlags,
        ...addDirFlags,
        "--json",
      ];
      if (allowDirectResume && isSafeSessionId(sessionId)) {
        return ["exec", "resume", ...commonFlags, sessionId, safePositionalPrompt];
      }
      return [
        "exec",
        "--ephemeral",
        ...(validDir ? ["-C", validDir] : []),
        ...commonFlags,
        safePositionalPrompt,
      ];
    }
    if (targetHarness === "claude") {
      const args = [];
      if (allowDirectResume && isSafeSessionId(sessionId)) {
        args.push("--resume", sessionId);
      } else {
        args.push("--no-session-persistence");
        if (validDir) args.push("--add-dir", validDir);
      }
      for (const d of extraDirs) args.push("--add-dir", d);
      if (!omitModelFlag && spec.cliModelId) {
        args.push("--model", spec.cliModelId);
      }
      const claudePermFlags =
        perm === "read-only"
          ? ["--permission-mode", "plan"]
          : perm === "workspace-auto"
            ? ["--permission-mode", "acceptEdits"]
            : ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"];
      args.push(
        "--effort",
        spec.thinkingEffort,
        ...claudePermFlags,
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
        "-p",
        safePositionalPrompt
      );
      if (!omitServiceTierFlag && spec.supportsDedicatedFast && spec.fastMode) {
        args.push("--settings", '{"fastMode":true}');
      }
      return args;
    }
    const agyTopPermFlags = perm === "full-access" ? ["--dangerously-skip-permissions"] : ["--sandbox"];
    const agyExecMode = perm === "read-only" ? "plan" : perm === "workspace-auto" ? "accept-edits" : "auto";
    const args = ["--app_data_dir=antigravity", "--print-timeout", "0", ...agyTopPermFlags];
    if (allowDirectResume && isSafeSessionId(sessionId)) {
      args.push("--resume", sessionId);
    } else if (validDir) {
      args.push("--add-dir", validDir);
    }
    for (const d of extraDirs) args.push("--add-dir", d);
    if (!omitModelFlag && spec.cliModelId) {
      args.push("--model", spec.cliModelId);
    }
    if (!String(spec.cliModelId || "").startsWith("gemini-pro-orchestrator")) {
      args.push("--effort", spec.thinkingEffort);
    }
    args.push("--mode", agyExecMode, "--output-format", "stream-json", "-p", safePositionalPrompt);
    return args;
  }

  const STREAM_EDIT_TOOL_RE =
    /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|create_file|delete_file|notebook_edit|str_replace_editor|file_change|apply_patch|edit|write)$/i;

  function estimateStreamToolDiffDelta(toolName, params) {
    if (!params || typeof params !== "object") return { added: 0, deleted: 0 };
    let added = 0;
    let deleted = 0;
    const countPair = (oldText, newText) => {
      const oldL = typeof oldText === "string" && oldText.length > 0 ? oldText.split(/\r?\n/) : [];
      const newL = typeof newText === "string" && newText.length > 0 ? newText.split(/\r?\n/) : [];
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

  function parseCliStreamNdjsonLine(line, acc) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    if (!trimmed.startsWith("{")) {
      // Plain text line fallback when a CLI prints human output instead of NDJSON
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

    // 0) Antigravity CLI (`agy --output-format stream-json`) `{"event":"init"|"step_update"|"result"}` protocol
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
        if (
          (stType === "thinking" || stType === "planner_response") &&
          typeof su.content === "string" &&
          su.content.trim() &&
          !su.text_delta &&
          stType !== "agent_response"
        ) {
          if (stType === "thinking") {
            addThought(su.content);
            touched = true;
          }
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

    // 1) Streaming delta & tool_use block events (Claude / Antigravity stream-json)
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

    // 2) Antigravity PLANNER_RESPONSE / assistant message blocks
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
        const errTxt = typeof obj.result === "string" && obj.result.trim() ? obj.result.trim() : String(obj.error || "Agent execution error");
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

    // 预热当前打开会话的持久 stream-json 通道（用户阅读历史与打字期间后台静默完成语言服务与 MCP 握手，按下回车即享 ~38ms 极速响应）
    const warmInspectorPipes = new Map();
    const WARM_PIPE_IDLE_LEASE_MS = 75_000;
    const MAX_INSPECTOR_TURN_WALL_MS = 2 * 60 * 60 * 1000;

    function buildInspectorSpawnEnv() {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      if (process.platform !== "win32") {
        const extraBins = [
          path.join(baseHome || HOME, ".local", "bin"),
          path.join(baseHome || HOME, ".bun", "bin"),
          path.join(baseHome || HOME, ".cargo", "bin"),
          path.join(baseHome || HOME, ".npm-global", "bin"),
          "/opt/homebrew/bin",
          "/opt/homebrew/sbin",
          "/usr/local/bin",
          "/Applications/Orca.app/Contents/Resources/bin",
        ];
        env.PATH = [...new Set([...extraBins, ...String(env.PATH || "").split(path.delimiter).filter(Boolean)])].join(
          path.delimiter
        );
        // 自动注入 ORCA_CLI_COMMAND 环境变量，使从 Multi-Harness Hub 会话发起的全部三厂 Agent 100% 原生继承 Orca Computer Use (`orca computer`) 与 `orca-cli` 嵌入式浏览器控制能力
        if (!env.ORCA_CLI_COMMAND) {
          const macOrcaBin = "/Applications/Orca.app/Contents/Resources/bin/orca";
          const unpackedOrcaBin = "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/bin/orca";
          if (process.platform === "darwin" && fs.existsSync(macOrcaBin)) {
            env.ORCA_CLI_COMMAND = macOrcaBin;
          } else if (process.platform === "darwin" && fs.existsSync(unpackedOrcaBin)) {
            env.ORCA_CLI_COMMAND = unpackedOrcaBin;
          } else {
            const foundOrca = findBinary(process.platform === "linux" ? "orca-ide" : "orca");
            if (foundOrca) env.ORCA_CLI_COMMAND = foundOrca;
          }
        }
      }
      if (state.orcaAccountEnv?.codexHome && fs.existsSync(state.orcaAccountEnv.codexHome)) {
        env.CODEX_HOME = state.orcaAccountEnv.codexHome;
      }
      if (state.orcaAccountEnv?.claudeConfigDir && fs.existsSync(state.orcaAccountEnv.claudeConfigDir)) {
        env.CLAUDE_CONFIG_DIR = state.orcaAccountEnv.claudeConfigDir;
      }
      return env;
    }

    function destroyWarmPipeEntry(pipe) {
      if (!pipe || pipe.closed) return;
      pipe.closed = true;
      if (pipe.idleTimer) {
        clearTimeout(pipe.idleTimer);
        pipe.idleTimer = null;
      }
      if (warmInspectorPipes.get(pipe.sessionKey) === pipe) {
        warmInspectorPipes.delete(pipe.sessionKey);
      }
      try {
        pipe.child?.stdin?.end();
      } catch {}
      try {
        if (pipe.usePosixGroup && Number.isInteger(pipe.child?.pid) && pipe.child.pid > 1) {
          process.kill(-pipe.child.pid, "SIGTERM");
        } else {
          pipe.child?.kill("SIGTERM");
        }
      } catch {
        try {
          pipe.child?.kill("SIGTERM");
        } catch {}
      }
    }

    function refreshWarmPipeIdleLease(pipe) {
      if (!pipe || pipe.closed) return;
      if (pipe.idleTimer) clearTimeout(pipe.idleTimer);
      pipe.idleTimer = setTimeout(() => {
        pipe.idleTimer = null;
        if (!pipe.activeTurnHandler) {
          destroyWarmPipeEntry(pipe);
        }
      }, WARM_PIPE_IDLE_LEASE_MS);
      if (typeof pipe.idleTimer.unref === "function") pipe.idleTimer.unref();
    }

    function releaseWarmInspectorPipes(onlySessionKey = "") {
      for (const [k, pipe] of Array.from(warmInspectorPipes.entries())) {
        if (onlySessionKey && k !== onlySessionKey) continue;
        if (!pipe.activeTurnHandler) {
          destroyWarmPipeEntry(pipe);
        }
      }
    }

    function buildWarmStreamPipeArgs({ targetHarness, spec, sessionId, permissionMode = "full-access" }) {
      const perm = normalizeInspectorPermissionMode(permissionMode);
      if (targetHarness === "claude") {
        const args = ["--resume", sessionId];
        if (spec.cliModelId) args.push("--model", spec.cliModelId);
        const claudePermFlags =
          perm === "read-only"
            ? ["--permission-mode", "plan"]
            : perm === "workspace-auto"
              ? ["--permission-mode", "acceptEdits"]
              : ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"];
        args.push(
          "--effort",
          spec.thinkingEffort,
          ...claudePermFlags,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--include-partial-messages",
          "--verbose"
        );
        if (spec.supportsDedicatedFast && spec.fastMode) {
          args.push("--settings", '{"fastMode":true}');
        }
        return args;
      }
      const agyTopPermFlags = perm === "full-access" ? ["--dangerously-skip-permissions"] : ["--sandbox"];
      const agyExecMode = perm === "read-only" ? "plan" : perm === "workspace-auto" ? "accept-edits" : "auto";
      const args = [
        "--app_data_dir=antigravity",
        "--print-timeout",
        "0",
        ...agyTopPermFlags,
        "--resume",
        sessionId,
      ];
      if (spec.cliModelId) args.push("--model", spec.cliModelId);
      if (!String(spec.cliModelId || "").startsWith("gemini-pro-orchestrator")) {
        args.push("--effort", spec.thinkingEffort);
      }
      args.push("--mode", agyExecMode, "--input-format", "stream-json", "--output-format", "stream-json");
      return args;
    }

    function acquireOrPrewarmStreamPipe({ sessionKey, targetHarness, sessionId, spec, projectPath, permissionMode = "full-access" }) {
      if (state.disposed || typeof options.spawnInspectorProcess === "function") return null;
      if (targetHarness !== "antigravity" && targetHarness !== "claude") return null;
      if (!isSafeSessionId(sessionId) || String(sessionId).startsWith("orca-")) return null;
      if (targetHarness === "antigravity" && isAntigravitySessionHeldByIde(sessionId)) return null;
      const perm = normalizeInspectorPermissionMode(permissionMode);
      const cwd = resolveExistingSpawnCwd(projectPath);

      // 任何时刻仅保留当前焦点会话最多 1 条空闲热通道，杜绝后台内存与 flock 占用
      for (const [k, p] of Array.from(warmInspectorPipes.entries())) {
        if (k !== sessionKey && !p.activeTurnHandler) {
          destroyWarmPipeEntry(p);
        }
      }

      const configSig = `${targetHarness}::${sessionId}::${spec.cliModelId || ""}::${spec.thinkingEffort || ""}::${Boolean(spec.fastMode)}::${perm}::${normalizePath(cwd)}`;
      const existing = warmInspectorPipes.get(sessionKey);
      if (existing && !existing.closed && existing.child?.exitCode === null) {
        if (existing.configSig === configSig && !existing.activeTurnHandler) {
          refreshWarmPipeIdleLease(existing);
          return existing;
        }
        if (!existing.activeTurnHandler) {
          destroyWarmPipeEntry(existing);
        } else {
          return null;
        }
      }

      const cliBin = resolveHarnessCliBinary(targetHarness);
      if (!cliBin) return null;
      const env = buildInspectorSpawnEnv();
      const args = buildWarmStreamPipeArgs({ targetHarness, spec, sessionId, permissionMode: perm });
      const usePosixGroup = process.platform !== "win32";
      let child;
      try {
        child = spawn(cliBin, args, {
          cwd,
          env,
          ...(usePosixGroup ? { detached: true } : {}),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        return null;
      }

      const pipe = {
        sessionKey,
        targetHarness,
        sessionId,
        configSig,
        cwd,
        child,
        usePosixGroup,
        lineBuf: "",
        closed: false,
        initReady: false,
        activeTurnHandler: null,
        idleTimer: null,
      };
      warmInspectorPipes.set(sessionKey, pipe);
      refreshWarmPipeIdleLease(pipe);

      child.stdin?.on("error", (err) => {
        if (pipe.closed) return;
        const handler = pipe.activeTurnHandler;
        pipe.activeTurnHandler = null;
        destroyWarmPipeEntry(pipe);
        handler?.onPipeError(err);
      });

      child.stdout?.on("data", (chunk) => {
        if (pipe.closed) return;
        pipe.lineBuf += chunk.toString("utf8");
        const parts = pipe.lineBuf.split(/\r?\n/);
        pipe.lineBuf = parts.pop() || "";
        for (const ln of parts) {
          const trimmed = ln.trim();
          if (!trimmed) continue;
          if (trimmed.includes('"event":"init"') || trimmed.includes('"type":"system"')) {
            pipe.initReady = true;
          }
          if (pipe.activeTurnHandler) {
            pipe.activeTurnHandler.onLine(trimmed);
          }
        }
      });
      child.stderr?.on("data", (chunk) => {
        if (pipe.closed) return;
        if (pipe.activeTurnHandler) {
          pipe.activeTurnHandler.onStderr(chunk.toString("utf8"));
        }
      });
      child.on("error", (err) => {
        const handler = pipe.activeTurnHandler;
        pipe.activeTurnHandler = null;
        destroyWarmPipeEntry(pipe);
        handler?.onPipeError(err);
      });
      child.on("close", (code) => {
        const rem = pipe.lineBuf.trim();
        pipe.lineBuf = "";
        const handler = pipe.activeTurnHandler;
        pipe.activeTurnHandler = null;
        destroyWarmPipeEntry(pipe);
        if (handler) {
          if (rem) handler.onLine(rem);
          handler.onPipeClose(code);
        }
      });
      return pipe;
    }

    function prewarmInspectorSession({
      sourceHarness,
      sessionId,
      targetHarness,
    }) {
      if (targetHarness !== sourceHarness || !isSafeSessionId(sessionId) || String(sessionId).startsWith("orca-")) {
        return { ok: false, reason: "cross-vendor-or-invalid-id" };
      }
      // [ZH] 严禁在仅点击/切换/聚焦会话窗口时后台预启动 500MB+ CLI 语言服务进程与频繁 SIGTERM 回收：
      //      1) Antigravity Go CLI 单次启动仅需 ~41ms，后台常驻热进程不仅额外占用 500-750MB RSS，还会争抢会话库锁并在切换窗口被 SIGTERM 时误伤活跃会话；
      //      2) 改为仅在真实发送消息时按会话独立进程池并发执行，任意多窗口切换零干扰、零误停。
      // [EN] Do not spawn/SIGTERM heavyweight CLI background processes merely on conversation view/focus; execute turns on demand per sessionKey in isolation.
      return { ok: true, warmReady: false, mode: "isolated-on-demand" };
    }

    function countCurrentNativeTurnsForBaseline(harness, sid, projPath) {
      if (!isSafeSessionId(sid)) return 0;
      if (harness === "antigravity") {
        let bestMtime = 0;
        let bestFn = null;
        for (const sub of ["antigravity", "antigravity-cli"]) {
          const tLog = path.join(baseHome, ".gemini", sub, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
          const dbLog = path.join(baseHome, ".gemini", sub, "conversations", `${sid}.db`);
          try {
            if (fs.existsSync(tLog)) {
              const mt = fs.statSync(tLog).mtimeMs || 0;
              if (mt >= bestMtime) {
                bestMtime = mt;
                bestFn = () => extractRecentConversationTurns({ id: sid, harness: "antigravity" }, tLog, 12);
              }
            }
            if (fs.existsSync(dbLog)) {
              const wal = `${dbLog}-wal`;
              const mt = Math.max(
                fs.statSync(dbLog).mtimeMs || 0,
                fs.existsSync(wal) ? fs.statSync(wal).mtimeMs || 0 : 0
              );
              if (mt >= bestMtime) {
                bestMtime = mt;
                bestFn = () => extractTurnsFromAntigravitySqliteDb(dbLog, 12, projPath || "");
              }
            }
          } catch {}
        }
        if (bestFn) {
          try {
            return (bestFn()?.turns || []).length;
          } catch {}
        }
      }
      return 0;
    }

  function startInPlaceInspectorTurn({
    requestId,
    sourceHarness,
    sessionId,
    targetHarness,
    projectPath,
    projectName,
    title,
    filePath,
    prompt,
    displayPrompt,
    modelId,
    thinkingEffort,
    fastMode,
    permissionMode = "full-access",
    queueItemId = "",
  }) {
    let workflowAdvanced = false;
    const advanceProjectWorkflowStepOnDone = (replySnippet = "") => {
      if (workflowAdvanced || !projectPath) return;
      workflowAdvanced = true;
      try {
        const tb = getProjectTaskBoard({ projectPath, projectName, baseHome });
        const tasks = Array.isArray(tb?.tasks) ? tb.tasks : [];
        if (!tasks.length) return;
        const activeTask = tasks.find(
          (t) =>
            t.status === "in_progress" &&
            ((t.targetSessionId && t.targetSessionId === sessionId) ||
              (!t.targetSessionId && t.assignee === targetHarness))
        );
        if (!activeTask) return;
        const upd = updateProjectTaskStatus({
          humanDecision: true,
          source: "natural-workflow",
          projectPath,
          projectName,
          taskId: activeTask.id,
          status: "done",
          resultSummary: String(replySnippet || "").replace(/\s+/g, " ").trim().slice(0, 220),
          baseHome,
        });
        const nextTasks = Array.isArray(upd?.board?.tasks) ? upd.board.tasks : [];
        const doneIds = new Set(nextTasks.filter((t) => t.status === "done").map((t) => t.id));
        for (const cand of nextTasks) {
          if (!["proposed", "approved"].includes(cand.status)) continue;
          const deps = Array.isArray(cand.dependsOn) ? cand.dependsOn : [];
          if (deps.length > 0 && deps.every((depId) => doneIds.has(depId))) {
            const forkRes = startParallelForkedSession({
              requestId: `nlwf-next-${crypto.randomUUID()}`,
              sourceHarness,
              parentSessionId: sessionId,
              parentTitle: title || "",
              targetHarness: cand.assignee || "codex",
              projectPath,
              projectName,
              prompt: [
                `# Multi-Agent Workflow Step: ${cand.title}`,
                `Overall Goal: ${upd?.board?.goal || tb.goal || ""}`,
                `Upstream Completed by ${targetHarness.toUpperCase()}: ${String(replySnippet || "").slice(0, 360)}`,
                "",
                `Instruction: ${cand.description || cand.title}`,
              ].join("\n"),
            });
            if (forkRes?.ok) {
              updateProjectTaskStatus({
                humanDecision: true,
                source: "natural-workflow",
                projectPath,
                projectName,
                taskId: cand.id,
                status: "in_progress",
                baseHome,
              });
            }
          }
        }
        syncProjectSharedMemory({ projectPath, projectName, baseHome });
      } catch {}
    };
    const cleanQueueItemId = String(queueItemId || "").trim();
    let queueCompleted = false;
    const settleBoundQueueItem = (ok, errText = "", replySnippet = "") => {
      if (ok) advanceProjectWorkflowStepOnDone(replySnippet);
      if (!cleanQueueItemId || queueCompleted) return;
      queueCompleted = true;
      try {
        completeQueuedPrompt({
          sessionKey: `${sourceHarness}:${sessionId}`,
          itemId: cleanQueueItemId,
          requestId,
          ok: Boolean(ok),
          error: String(errText || ""),
          baseHome,
        });
      } catch {}
    };
    const resolvedPermMode = normalizeInspectorPermissionMode(permissionMode);
    const runtimeState = readRuntimeModelEffortState(baseHome);
    const spec = resolveVendorRuntimeExecutionSpec({
      vendor: targetHarness,
      modelId: modelId || runtimeState.modelByVendor[targetHarness],
      thinkingEffort: thinkingEffort || runtimeState.effortByVendor[targetHarness],
      fastMode: typeof fastMode === "boolean" ? fastMode : runtimeState.fastByVendor[targetHarness],
      baseHome,
    });
    const sessionKey = `${sourceHarness}:${sessionId}`;
    for (const prevRun of activeInspectorRuns.values()) {
      if (prevRun.sessionKey === sessionKey && prevRun.requestId !== requestId) {
        prevRun.abort();
      }
    }
    const spawnFn = typeof options.spawnInspectorProcess === "function" ? options.spawnInspectorProcess : spawn;
    const cliBin =
      typeof options.spawnInspectorProcess === "function"
        ? targetHarness
        : resolveHarnessCliBinary(targetHarness);

    const userBody = String(displayPrompt || prompt || "").trim();
    const userSubmittedIso = new Date().toISOString();
    const turnStartedAtMs = Date.now();

    if (!cliBin) {
      const errText = `${HARNESS_NAMES[targetHarness] || targetHarness} CLI executable was not found in PATH.`;
      settleBoundQueueItem(false, errText);
      const errSnap = {
        requestId,
        sessionKey,
        phase: "error",
        targetHarness,
        modelLabel: spec.modelLabel,
        thinkingEffort: spec.thinkingEffort,
        fastMode: spec.fastMode,
        thoughts: [],
        tools: [],
        checklist: [],
        focus: "",
        body: "",
        error: errText,
      };
      recordInspectorSnapshot(requestId, errSnap);
      emitBroadcast("orca.inspectorStream", errSnap);
      return { ok: false, error: errText, spec };
    }

    const resolvedSpawnCwd = resolveExistingSpawnCwd(projectPath);
    const expectedWarmSig = `${targetHarness}::${sessionId}::${spec.cliModelId || ""}::${spec.thinkingEffort || ""}::${Boolean(spec.fastMode)}::${resolvedPermMode}::${normalizePath(resolvedSpawnCwd)}`;
    const warmCandidate = warmInspectorPipes.get(sessionKey);
    const hasCompatibleWarmPipe = Boolean(
      warmCandidate &&
        !warmCandidate.closed &&
        warmCandidate.child?.exitCode === null &&
        !warmCandidate.activeTurnHandler &&
        targetHarness === sourceHarness &&
        warmCandidate.configSig === expectedWarmSig
    );

    const isResumableVendorSessionId =
      isSafeSessionId(sessionId) && !String(sessionId).startsWith("orca-");
    const sameVendorUnlocked =
      targetHarness === sourceHarness &&
      isResumableVendorSessionId &&
      (hasCompatibleWarmPipe ||
        (!(targetHarness === "antigravity" && isAntigravitySessionHeldByIde(sessionId)) &&
          !(targetHarness === "codex" && isCodexSessionHeldByLock(sessionId))));

    // 零阻塞构造跨会话续接上下文：直接按当前会话描述符读取最近 8 轮，绝不在点击发送时同步执行全盘 buildFullSnapshot()
    const buildContextualPrompt = () => {
      const payload = buildOrcaConversationOpenPayload(
        {
          id: sessionId,
          harness: sourceHarness,
          title: title || sessionId,
          projectPath,
          projectName,
          filePath,
        },
        { projectPath, baseHome }
      );
      const recentTurns = Array.isArray(payload?.turns) ? payload.turns.slice(-8) : [];
      const safeOrigin = String(title || sessionId || "").replace(/"/g, "'");
      const historyLines = recentTurns
        .filter((t) => t && t.body && t.body !== userBody)
        .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${String(t.body).slice(0, 600)}`);
      if (!historyLines.length) return prompt;
      return [
        prompt,
        "",
        `<prior_conversation_context origin="${safeOrigin}">`,
        ...historyLines,
        "</prior_conversation_context>",
      ].join("\n");
    };

    const attachmentHints = extractPromptAttachmentHints(prompt, projectPath);

    const runAttempt = (allowDirectResume, attemptOpts = {}) => {
      const {
        isFallbackAttempt = false,
        omitModelFlag = false,
        omitServiceTierFlag = false,
        disableWarmPipe = false,
      } = attemptOpts;
      const effectivePrompt = allowDirectResume ? prompt : buildContextualPrompt();
      const baselineNativeTurns = allowDirectResume
        ? countCurrentNativeTurnsForBaseline(targetHarness, sessionId, projectPath)
        : 0;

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

      const updateCrossIdeLiveRun = (isActive, childPid = 0) => {
        if (!isActive) {
          setInspectorLiveRunState(sourceHarness, sessionId, null, baseHome);
          return;
        }
        setInspectorLiveRunState(
          sourceHarness,
          sessionId,
          {
            requestId,
            ownerPid: process.pid,
            ...(Number(childPid) > 1 ? { childPid: Number(childPid) } : {}),
            targetHarness,
            modelLabel: spec.modelLabel,
            userBody: userBody.slice(0, 360),
            focus: acc.focus,
            checklist: acc.checklist,
            thoughtsCount: acc.thoughts.length,
            toolsCount: acc.tools.length,
            startedAtMs: turnStartedAtMs,
          },
          baseHome
        );
      };

      const emitDelta = (phase = "delta", extra = {}) => {
        const snap = {
          requestId,
          sessionKey,
          phase,
          targetHarness,
          modelLabel: spec.modelLabel,
          cliModelId: spec.cliModelId,
          thinkingEffort: spec.thinkingEffort,
          fastMode: spec.fastMode,
          thoughts: [...acc.thoughts],
          tools: [...acc.tools],
          checklist: [...acc.checklist],
          focus: acc.focus || "",
          body: phase === "error" ? currentStructuredBody() : currentBody(),
          ...extra,
        };
        recordInspectorSnapshot(requestId, snap);
        emitBroadcast("orca.inspectorStream", snap);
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
        let statParts = [];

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
                    if (clean.length > mergedThoughts[existingIdx].length) {
                      mergedThoughts[existingIdx] = clean;
                    }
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

        // 同步从 transcript.jsonl 尾部 64KB 切片提取实时 update_steps 计划清单与 update_focus 焦点（避免整份读取 35MB+ 大文件）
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

        if (changed && !isFinalHarvest) {
          updateCrossIdeLiveRun(true);
          emitDelta("delta");
        }
        return changed;
      };

      const cleanupEphemeralAgyConversationIfNeeded = () => {
        const spawnedId = String(acc.spawnedConversationId || "").trim();
        if (
          !allowDirectResume &&
          targetHarness === "antigravity" &&
          spawnedId &&
          spawnedId !== sessionId &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(spawnedId)
        ) {
          ephemeralInspectorSessionIds.add(spawnedId);
          const env = buildInspectorSpawnEnv();
          const purgeBrainAndTracker = () => {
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
            invalidateAllCaches();
          };
          if (typeof options.spawnInspectorProcess !== "function" && cliBin) {
            execFile(
              cliBin,
              ["--app_data_dir=antigravity", "conversations", "clean", "--yes", spawnedId],
              { env, timeout: 15000 },
              () => purgeBrainAndTracker()
            );
          } else {
            purgeBrainAndTracker();
          }
        }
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
              modelLabel: spec.modelLabel,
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

      // 仅对已在当前会话显式存活的热通道复用（绝不在发送 Antigravity 消息时新建跨窗口单槽驱逐式常驻热通道，确保多会话 100% 独立并发互不抢占）
      const canUseWarmStreamPipe =
        !disableWarmPipe &&
        !omitModelFlag &&
        allowDirectResume &&
        typeof options.spawnInspectorProcess !== "function" &&
        targetHarness === "claude" &&
        attachmentHints.imagePaths.length === 0 &&
        attachmentHints.extraDirs.length === 0;

      if (canUseWarmStreamPipe) {
        const warmPipe = acquireOrPrewarmStreamPipe({
          sessionKey,
          targetHarness,
          sessionId,
          spec,
          projectPath,
          permissionMode: resolvedPermMode,
        });
        if (warmPipe && warmPipe.child?.stdin?.writable) {
          let settled = false;
          let aborted = false;
          let wallTimer = null;
          let cotPollTimer = null;

          const clearWarmTurnTimers = () => {
            if (wallTimer) {
              clearTimeout(wallTimer);
              wallTimer = null;
            }
            if (cotPollTimer) {
              clearInterval(cotPollTimer);
              cotPollTimer = null;
            }
          };

          const finishWarmTurn = (outcome, extraErr = "") => {
            if (settled) return;
            settled = true;
            clearWarmTurnTimers();
            if (warmPipe.activeTurnHandler) {
              warmPipe.activeTurnHandler = null;
            }
            if (activeInspectorRuns.get(requestId) === warmRunEntry) {
              activeInspectorRuns.delete(requestId);
            }
            syncLiveTrajectoryCot(true);
            updateCrossIdeLiveRun(false);

            if (outcome === "aborted" || aborted || state.disposed) {
              destroyWarmPipeEntry(warmPipe);
              const partial = currentStructuredBody();
              if (partial || acc.thoughts.length > 0 || acc.tools.length > 0) {
                persistUserAndAssistantPair(partial);
              }
              settleBoundQueueItem(false, "Turn aborted");
              emitDelta("aborted");
              return;
            }

            const structuredBody = currentStructuredBody();
            const effectiveWarmReply =
              structuredBody ||
              (outcome === "done" && !acc.turnFailed && acc.tools.length > 0
                ? `_(Completed ${acc.tools.length} tool action${acc.tools.length > 1 ? "s" : ""})_`
                : "");
            if (outcome === "done" && !acc.turnFailed && effectiveWarmReply) {
              if (!acc.finalText && !structuredBody) acc.finalText = effectiveWarmReply;
              refreshWarmPipeIdleLease(warmPipe);
              persistUserAndAssistantPair(effectiveWarmReply);
              settleBoundQueueItem(true, "", effectiveWarmReply);
              invalidateAllCaches();
              emitDelta("done");
              bumpState({ source: "inspectorTurnDone", sessionKey });
              return;
            }

            destroyWarmPipeEntry(warmPipe);
            if (!structuredBody && acc.thoughts.length === 0 && acc.tools.length === 0) {
              // 热通道在产出任何动作前断开或参数不兼容：无缝自动降级至单次 CLI 调用
              runAttempt(allowDirectResume, {
                isFallbackAttempt,
                omitModelFlag,
                omitServiceTierFlag,
                disableWarmPipe: true,
              });
              return;
            }

            if (acc.thoughts.length > 0 || acc.tools.length > 0) {
              persistUserAndAssistantPair(structuredBody);
            }
            const errDetail =
              extraErr ||
              acc.errorMessages[acc.errorMessages.length - 1] ||
              acc.stderrText.trim().split(/\r?\n/).slice(-3).join(" ").trim() ||
              "Agent execution interrupted";
            settleBoundQueueItem(false, errDetail);
            emitDelta("error", { error: errDetail });
          };

          const warmRunEntry = {
            requestId,
            sessionKey,
            child: warmPipe.child,
            abort() {
              aborted = true;
              finishWarmTurn("aborted");
            },
          };
          activeInspectorRuns.set(requestId, warmRunEntry);

          warmPipe.activeTurnHandler = {
            onLine(line) {
              if (settled) return;
              const touched = parseCliStreamNdjsonLine(line, acc);
              let isTurnResult = false;
              if (line.startsWith("{")) {
                try {
                  const obj = JSON.parse(line);
                  if (obj?.event === "result" || obj?.type === "result") {
                    isTurnResult = true;
                  }
                } catch {}
              }
              if (isTurnResult) {
                finishWarmTurn(acc.turnFailed || acc.errorMessages.length > 0 ? "error" : "done");
              } else if (touched) {
                updateCrossIdeLiveRun(true);
                emitDelta("delta");
              }
            },
            onStderr(txt) {
              if (settled) return;
              acc.stderrText = (acc.stderrText + txt).slice(-2400);
            },
            onPipeError(err) {
              finishWarmTurn("error", err?.message || String(err));
            },
            onPipeClose(code) {
              finishWarmTurn(currentStructuredBody() && !acc.turnFailed ? "done" : "error", `Process exited with code ${code}`);
            },
          };

          wallTimer = setTimeout(() => {
            finishWarmTurn("error", `${HARNESS_NAMES[targetHarness] || targetHarness} turn exceeded 2h wall-clock limit.`);
          }, MAX_INSPECTOR_TURN_WALL_MS);
          if (typeof wallTimer.unref === "function") wallTimer.unref();

          if (targetHarness === "antigravity") {
            cotPollTimer = setInterval(() => {
              if (!settled) syncLiveTrajectoryCot(false);
            }, 650);
            if (typeof cotPollTimer.unref === "function") cotPollTimer.unref();
          }

          warmPipe.lineBuf = "";
          updateCrossIdeLiveRun(true, warmPipe.child?.pid || 0);
          emitDelta("started");

          const stdinFrame =
            targetHarness === "claude"
              ? JSON.stringify({ type: "user", message: { role: "user", content: effectivePrompt } }) + "\n"
              : JSON.stringify({ event: "user", message: { content: effectivePrompt } }) + "\n";

          try {
            warmPipe.child.stdin.write(stdinFrame);
            return;
          } catch {
            clearWarmTurnTimers();
            warmPipe.activeTurnHandler = null;
            activeInspectorRuns.delete(requestId);
            updateCrossIdeLiveRun(false);
            destroyWarmPipeEntry(warmPipe);
          }
        }
      }

      const cliArgs = buildNonInteractiveCliArgs({
        targetHarness,
        spec,
        sessionId,
        allowDirectResume,
        projectPath,
        prompt: effectivePrompt,
        imagePaths: attachmentHints.imagePaths,
        extraDirs: attachmentHints.extraDirs,
        omitModelFlag,
        omitServiceTierFlag,
        permissionMode: resolvedPermMode,
      });
      const cwd = resolveExistingSpawnCwd(projectPath);
      const env = buildInspectorSpawnEnv();

      let lineBuf = "";
      let aborted = false;
      let timedOut = false;
      let settled = false;
      let wallWatchdog = null;
      let cotPollTimer = null;
      let killEscalationTimer = null;
      const usePosixProcessGroup = spawnFn === spawn && process.platform !== "win32";
      let child;
      try {
        child = spawnFn(cliBin, cliArgs, {
          cwd,
          env,
          ...(usePosixProcessGroup ? { detached: true } : {}),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (spawnErr) {
        updateCrossIdeLiveRun(false);
        const errMsg = spawnErr?.message || String(spawnErr);
        settleBoundQueueItem(false, errMsg);
        emitDelta("error", { error: errMsg });
        return;
      }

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
          }, 2000);
          if (typeof killEscalationTimer.unref === "function") killEscalationTimer.unref();
        }
      };

      // 移除此前 180s 无 stdout 误杀定时器（深度推理、cargo build、全量测试与子代理编排期间 stdout 静默属正常行为），仅设 2 小时失控保护上限
      wallWatchdog = setTimeout(() => {
        timedOut = true;
        killChildProcessTree();
      }, MAX_INSPECTOR_TURN_WALL_MS);
      if (typeof wallWatchdog.unref === "function") wallWatchdog.unref();

      if (targetHarness === "antigravity") {
        cotPollTimer = setInterval(() => {
          if (!settled) syncLiveTrajectoryCot(false);
        }, 650);
        if (typeof cotPollTimer.unref === "function") cotPollTimer.unref();
      }

      const clearTimers = () => {
        if (wallWatchdog) {
          clearTimeout(wallWatchdog);
          wallWatchdog = null;
        }
        if (cotPollTimer) {
          clearInterval(cotPollTimer);
          cotPollTimer = null;
        }
        if (killEscalationTimer) {
          clearTimeout(killEscalationTimer);
          killEscalationTimer = null;
        }
      };

      const runEntry = {
        requestId,
        sessionKey,
        child,
        abort() {
          aborted = true;
          if (wallWatchdog) {
            clearTimeout(wallWatchdog);
            wallWatchdog = null;
          }
          if (cotPollTimer) {
            clearInterval(cotPollTimer);
            cotPollTimer = null;
          }
          killChildProcessTree();
        },
      };
      activeInspectorRuns.set(requestId, runEntry);

      updateCrossIdeLiveRun(true, child?.pid || 0);
      emitDelta("started");

      child.stdout?.on("data", (chunk) => {
        if (settled) return;
        lineBuf += chunk.toString("utf8");
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() || "";
        let changed = false;
        for (const ln of parts) {
          if (parseCliStreamNdjsonLine(ln, acc)) changed = true;
          if (!allowDirectResume && acc.spawnedConversationId && acc.spawnedConversationId !== sessionId) {
            ephemeralInspectorSessionIds.add(acc.spawnedConversationId);
          }
        }
        if (changed) {
          updateCrossIdeLiveRun(true);
          emitDelta("delta");
        }
      });

      child.stderr?.on("data", (chunk) => {
        if (settled) return;
        acc.stderrText = (acc.stderrText + chunk.toString("utf8")).slice(-2400);
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (activeInspectorRuns.get(requestId) === runEntry) {
          activeInspectorRuns.delete(requestId);
        }
        updateCrossIdeLiveRun(false);
        cleanupEphemeralAgyConversationIfNeeded();
        const errMsg = err?.message || String(err);
        settleBoundQueueItem(false, errMsg);
        emitDelta("error", { error: errMsg });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (lineBuf.trim()) {
          parseCliStreamNdjsonLine(lineBuf, acc);
          lineBuf = "";
        }
        if (activeInspectorRuns.get(requestId) === runEntry) {
          activeInspectorRuns.delete(requestId);
        }
        syncLiveTrajectoryCot(true);
        updateCrossIdeLiveRun(false);

        if (timedOut) {
          if (!allowDirectResume && (acc.thoughts.length > 0 || acc.tools.length > 0)) {
            persistUserAndAssistantPair(currentStructuredBody());
          }
          cleanupEphemeralAgyConversationIfNeeded();
          const wallErr = `${HARNESS_NAMES[targetHarness] || targetHarness} turn exceeded 2h wall-clock limit.`;
          settleBoundQueueItem(false, wallErr);
          emitDelta("error", { error: wallErr });
          return;
        }
        if (aborted || state.disposed) {
          const partial = currentStructuredBody();
          if (partial || (!allowDirectResume && (acc.thoughts.length > 0 || acc.tools.length > 0))) {
            persistUserAndAssistantPair(partial);
          }
          cleanupEphemeralAgyConversationIfNeeded();
          settleBoundQueueItem(false, "Turn aborted");
          emitDelta("aborted");
          return;
        }

        const structuredBody = currentStructuredBody();
        const combinedErrors = [...acc.errorMessages, acc.stderrText].join(" ");
        const isModelOrTierError =
          /model is not supported|model_not_found|unknown model|\bmodel\b[^.\r\n]{0,48}\bdoes not exist\b|Service tier .* is unavailable/i.test(
            combinedErrors
          );

        if (!structuredBody && (code !== 0 || acc.turnFailed)) {
          if (isModelOrTierError && !omitModelFlag && acc.tools.length === 0) {
            cleanupEphemeralAgyConversationIfNeeded();
            runAttempt(allowDirectResume, {
              isFallbackAttempt,
              omitModelFlag: true,
              omitServiceTierFlag: true,
            });
            return;
          }
          const isHardAuthError = /not logged in|authentication_failed|no_credential|quota|rate limit/i.test(
            combinedErrors
          );
          if (
            allowDirectResume &&
            !isFallbackAttempt &&
            !isHardAuthError &&
            acc.thoughts.length === 0 &&
            acc.tools.length === 0
          ) {
            cleanupEphemeralAgyConversationIfNeeded();
            runAttempt(false, { isFallbackAttempt: true, omitModelFlag, omitServiceTierFlag });
            return;
          }
        }

        cleanupEphemeralAgyConversationIfNeeded();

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
          settleBoundQueueItem(true, "", validReply);
          invalidateAllCaches();
          emitDelta("done");
          bumpState({ source: "inspectorTurnDone", sessionKey });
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
          emitDelta("error", { error: errDetail });
        }
      });
    };

    runAttempt(sameVendorUnlocked, {});
    return { ok: true, requestId, spec };
  }

  // [ZH] 在同项目下并行分叉启动一条独立智能体会话（绝不抢占当前正在运行的主会话写锁，亦不加入 ephemeral 隐藏表，使其作为真实并行兄弟会话实时出现在左栏与并行雷达中）
  // [EN] Spawn a real parallel sibling conversation under the same project without interrupting the currently running session
  function startParallelForkedSession({
    requestId,
    sourceHarness,
    parentSessionId = "",
    parentTitle = "",
    targetHarness,
    projectPath = "",
    projectName = "",
    prompt = "",
    modelId = "",
    thinkingEffort = "",
    fastMode,
  }) {
    const runtimeState = readRuntimeModelEffortState(baseHome);
    const spec = resolveVendorRuntimeExecutionSpec({
      vendor: targetHarness,
      modelId: modelId || runtimeState.modelByVendor[targetHarness],
      thinkingEffort: thinkingEffort || runtimeState.effortByVendor[targetHarness],
      fastMode: typeof fastMode === "boolean" ? fastMode : runtimeState.fastByVendor[targetHarness],
      baseHome,
    });
    const bin = resolveHarnessCliBinary(targetHarness);
    if (!bin) {
      return {
        ok: false,
        requestId,
        error: `${HARNESS_NAMES[targetHarness] || targetHarness} CLI is not installed on PATH.`,
      };
    }

    let contextualPrompt = prompt;
    if (parentSessionId) {
      try {
        const { hubData } = buildFullSnapshot();
        const found = (hubData.sessions || []).find((s) => s.id === parentSessionId && s.harness === sourceHarness);
        const payload = buildOrcaConversationOpenPayload(
          found || { id: parentSessionId, harness: sourceHarness, title: parentTitle, projectPath, projectName },
          { projectPath, baseHome }
        );
        const recent = Array.isArray(payload?.turns) ? payload.turns.slice(-4) : [];
        if (recent.length > 0) {
          const safeOrigin = String(parentTitle || parentSessionId || "").replace(/"/g, "'");
          contextualPrompt = [
            prompt,
            "",
            `<prior_conversation_context origin="${safeOrigin}" mode="parallel">`,
            ...recent
              .filter((t) => t && t.body)
              .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${String(t.body).slice(0, 420)}`),
            "</prior_conversation_context>",
          ].join("\n");
        }
      } catch {}
    }

    const attachmentHints = extractPromptAttachmentHints(prompt, projectPath);
    const cliArgs = buildNonInteractiveCliArgs({
      targetHarness,
      spec,
      sessionId: "",
      allowDirectResume: false,
      projectPath,
      prompt: contextualPrompt,
      imagePaths: attachmentHints.imagePaths,
      extraDirs: attachmentHints.extraDirs,
    });
    const cwd = resolveExistingSpawnCwd(projectPath);
    const env = buildInspectorSpawnEnv();

    let child = null;
    const usePosixProcessGroup = process.platform !== "win32";
    try {
      child = spawn(bin, cliArgs, {
        cwd,
        env,
        detached: usePosixProcessGroup,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return { ok: false, requestId, error: err?.message || String(err) };
    }

    const acc = {
      thoughts: [],
      thoughtSet: new Set(),
      tools: [],
      toolKeys: new Set(),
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
    const watchdog = setTimeout(() => {
      if (settled) return;
      try {
        if (usePosixProcessGroup && Number.isInteger(child?.pid) && child.pid > 1) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {}
    }, MAX_INSPECTOR_TURN_WALL_MS);
    if (typeof watchdog.unref === "function") watchdog.unref();

    const forkEntry = {
      requestId,
      sessionKey: `fork:${requestId}`,
      child,
      abort() {
        clearTimeout(watchdog);
        try {
          if (usePosixProcessGroup && Number.isInteger(child?.pid) && child.pid > 1) {
            process.kill(-child.pid, "SIGTERM");
          } else {
            child.kill("SIGTERM");
          }
        } catch {}
      },
    };
    activeInspectorRuns.set(requestId, forkEntry);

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
      if (sawId) {
        invalidateAllCaches();
        bumpState({ source: "parallelForkSpawnedId" });
      }
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (activeInspectorRuns.get(requestId) === forkEntry) {
        activeInspectorRuns.delete(requestId);
      }
      invalidateAllCaches();
      bumpState({ source: "parallelForkCompleted" });
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (activeInspectorRuns.get(requestId) === forkEntry) {
        activeInspectorRuns.delete(requestId);
      }
      invalidateAllCaches();
      bumpState({ source: "parallelForkError" });
    });

    return {
      ok: true,
      requestId,
      targetHarness,
      projectPath,
      modelLabel: spec.modelLabel,
    };
  }

  try {
    reconcileInFlightPromptQueues({ baseHome });
  } catch {}

  return {
    registry,
    state,
    subscribeBroadcast,
    emitBroadcast,
    getSidebarCatalog,
    getRuntimeModelEffortState: () => readRuntimeModelEffortState(baseHome),
    getActiveInspectorSessionKeys: () =>
      [...new Set([...activeInspectorRuns.values()].map((r) => r?.sessionKey).filter(Boolean))],
    refreshOrcaPanes,
    refreshStatusBar,
    invalidateAllCaches,
    buildFullSnapshot,
    buildSidebarStateMessage,
    deliverPromptToOrcaPane,
    syncAllMcpAndRules,
    executeConsentedEcosystemAlignNow,
    fetchBriefingImage,
    handleNexusMessage,
    handleSidebarMessage,
    handleSessionsRequest,
    bumpState,
    dispose() {
      state.disposed = true;
      releaseWarmInspectorPipes("");
      for (const entry of activeInspectorRuns.values()) {
        try {
          if (entry?.sessionKey && entry.sessionKey.includes(":")) {
            const cIdx = entry.sessionKey.indexOf(":");
            setInspectorLiveRunState(entry.sessionKey.slice(0, cIdx), entry.sessionKey.slice(cIdx + 1), null, baseHome);
          }
          entry.abort();
        } catch {}
      }
      activeInspectorRuns.clear();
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

  if (isRealOrcaRuntime) {
    void ensureRustCoreDaemon({ baseHome: effectiveHome, searchRoot: pluginRoot }).catch(() => {});
  }

  // 在真实 Orca 插件宿主内自动启动嵌入式跨平台 Orca Prism 深度耦合网关（写入 ownerKind: "embedded-plugin" 后独立守护进程自动静默让出，无需 SIGTERM 触发 launchd 重启）
  if (isRealOrcaRuntime && options.enableEmbeddedPrism !== false) {
    try {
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
    controller.syncAllMcpAndRules({ explicitUserAction: false });
  } catch {}

  const safeHandlePanel = (channel, fn) => {
    try {
      orca?.panels?.handle?.(channel, fn);
    } catch {}
  };

  safeHandlePanel("hub.nexusMessage", async (msg) =>
    toStrictJsonValue(await controller.handleNexusMessage(msg || {}))
  );
  safeHandlePanel("hub.sidebarMessage", async (msg) =>
    toStrictJsonValue(await controller.handleSidebarMessage(msg || {}))
  );
  safeHandlePanel("hub.sidebarCatalog", () =>
    toStrictJsonValue({
      catalog: controller.getSidebarCatalog(),
      seq: controller.state.seq,
    })
  );
  safeHandlePanel("hub.pollState", async (input) => {
    const sinceSeq = Number(input?.sinceSeq) || 0;
    const surface = String(input?.surface || "nexus");
    await controller.refreshOrcaPanes();
    await controller.refreshStatusBar();
    let hostUiContext = controller.state.hostUiContext || null;
    try {
      const uiStateFile = path.join(effectiveHome, ".multi-harness-hub", "orca-prism", "host-ui-state.json");
      if (fs.existsSync(uiStateFile)) {
        const diskCtx = JSON.parse(fs.readFileSync(uiStateFile, "utf8"));
        if (diskCtx && (!hostUiContext || Number(diskCtx.at) >= Number(hostUiContext.at || 0))) {
          hostUiContext = diskCtx;
          controller.state.hostUiContext = diskCtx;
        }
      }
    } catch {}
    const deepCouplingAttached = !isRealOrcaRuntime || options.enableEmbeddedPrism === false
      ? true
      : Boolean(activeEmbeddedPrism && activeEmbeddedPrism.getAttachedCount() > 0);
    if (sinceSeq === controller.state.seq && !input?.force) {
      return toStrictJsonValue({
        changed: false,
        seq: controller.state.seq,
        hostUiContext,
        deepCouplingAttached,
      });
    }
    const { hubData, board } = controller.buildFullSnapshot();
    if (surface === "sidebar") {
      return toStrictJsonValue({
        changed: true,
        seq: controller.state.seq,
        sidebarState: controller.buildSidebarStateMessage({ hubData, initialLoad: false }),
        hostUiContext,
        deepCouplingAttached,
      });
    }
    return toStrictJsonValue({
      changed: true,
      seq: controller.state.seq,
      board,
      hostUiContext,
      deepCouplingAttached,
      briefing: controller.state.briefingEdition
        ? {
            type: "briefingState",
            edition: controller.state.briefingEdition,
            loading: controller.state.briefingLoading,
          }
        : null,
    });
  });
  safeHandlePanel("hub.activateDeepCoupling", async () => {
    const res = await maybePromptAndRelaunchBareOrca({
      baseHome: effectiveHome,
      immediateRelaunch: true,
    });
    return toStrictJsonValue({ ok: true, ...res });
  });
  safeHandlePanel("hub.sessionsRequest", async (req) =>
    toStrictJsonValue(await controller.handleSessionsRequest(req || {}))
  );
  safeHandlePanel("hub.fetchBriefingImage", async (req) =>
    toStrictJsonValue(await controller.fetchBriefingImage(req?.url || "", req?.offset || 0))
  );
  safeHandlePanel("hub.hostBridge", async (req) => {
    const method = String(req?.method || "");
    const allowed = new Set([
      "agents.list",
      "workspace.list",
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
        void maybePromptAndRelaunchBareOrca({ baseHome: effectiveHome, forcePrompt: true });
        return detectPreferredUiChinese(effectiveHome)
          ? "请在弹出的确认框点击「立即激活」，1 秒无损挂载左栏与中栏完整工作台。"
          : "Click \"Activate Now\" in the prompt to attach the 3-column workbench in ~1s.";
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
    const res = controller.syncAllMcpAndRules({ explicitUserAction: true });
    if (!res.ok) return "Could not locate bundled hubMcpServer script.".slice(0, 200);
    const targets = [...new Set([...res.registered, res.orcaBotToolsUpdated ? "orca" : "orca (ready)"])];
    return `Synced 42-tool MCP, global rules & ${res.orcaWorkspacesSynced || 0} Orca project(s) across: ${targets.join(", ")}.`.slice(
      0,
      200
    );
  });

  orca?.commands?.register?.("hub.status", async () => {
    await controller.refreshOrcaPanes();
    if (activeEmbeddedPrism && activeEmbeddedPrism.getAttachedCount() === 0) {
      void maybePromptAndRelaunchBareOrca({ baseHome: effectiveHome, forcePrompt: true });
    }
    const { hubData, board } = controller.buildFullSnapshot();
    const projCount = (hubData.projects || []).filter((p) => !p.isVirtual).length;
    const sessCount = (hubData.sessions || []).length;
    const wfTasks = board.taskBoard?.tasks?.length || 0;
    const coupledTag =
      !activeEmbeddedPrism || activeEmbeddedPrism.getAttachedCount() > 0
        ? "3-column coupled"
        : "unattached (confirm prompt to activate)";
    return `Hub active (${coupledTag}) · ${projCount} projects · ${sessCount} native chats · ${controller.state.orcaPanes.length} Orca panes · ${wfTasks} workflow steps.`.slice(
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

  await controller.refreshOrcaPanes({ force: true });
  await controller.refreshStatusBar();

  // [ZH] 若用户已授权全局磁盘 AI 生态识别，随 Orca 启动在后台静默执行一次增量规整与对齐（unref 定时器不阻塞测试退出）
  // [EN] When user consent is already granted, run a non-blocking background incremental ecosystem alignment on Orca startup
  if (readEcosystemConsent(options.baseHome || HOME).status === "granted") {
    const alignBootTimer = setTimeout(() => {
      if (controller.state.disposed) return;
      try {
        controller.executeConsentedEcosystemAlignNow();
        controller.bumpState({ source: "startupEcosystemAlign" });
      } catch {}
    }, 650);
    if (typeof alignBootTimer.unref === "function") alignBootTimer.unref();
  }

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
  buildCliResumeCommand,
  normalizeOrcaAgentHarness,
  normalizeOrcaPaneRow,
  ensureStandaloneMcpServerScript,
  syncCuratedProjectsToOrca,
};
