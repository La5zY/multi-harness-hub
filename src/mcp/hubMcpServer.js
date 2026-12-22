#!/usr/bin/env node
/**
 * 内置零依赖全能力 MCP Server（42 个完整不精简 Tool Calls + `mention://hub-ref/...` 资源按需读取）
 * Built-in zero-dependency stdio MCP Server (`harness-hub`) shared across Antigravity, Codex, and Claude Code.
 *
 * 设计动机（Why）：
 * 过去跨模型交接要把几千字日志静态塞进首条 Prompt，或被迫打开厚重的独立面板 UI；现在三大 AI 工具均自动挂载本 MCP Server，
 * 任何模型在对话中途都可随时按需调用 42 个完整 Tool Calls：
 * - 按需拉取伙伴会话进度、文件语义树、Git Diff、统一共享记忆与 `CONTEXT.md` 术语表、解析 Big `@` 句柄；
 * - 零污染跨模型即时请教与交叉评审（`hub_ask_peer_agent`：无痕调用另一家模型的 `/side` 只读通道获取第二意见，不污染侧栏会话列表）；
 * - 读写项目 Goal -> Tasks 多模型协同 DAG 看板；
 * - 完整生成与修改共享交付物（PPT 幻灯片 Deck / 视觉画布与 UI 原型 Canvas / 结构化规格文档 Doc，自动导出原生 `.html` 浏览器模式与 `.md` 阅读模式文件）；
 * - 完整操控本地/局域网实时协同房间（Live Room 状态、伙伴列表、产物广播、跨端派单、本地端口免部署预览暴露）。
 *
 * 同时兼容 MCP 两种标准 Stdio 帧协议：换行分隔 JSON-RPC（2024-11-05+）与 `Content-Length` 头帧协议。
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// 直接读取启动此服务的安装包，避免升级后仍向客户端报告旧版本。
const { name, version } = require("../../package.json");
const { readCommunicationFile } = require("../core/communicationFiles");
const { HOME, normalizePath, projectNameFromPath, isTooBroadDir } = require("../core/workspacePaths");
const { listDirectoryEntries } = require("../core/fileChangeCache");
const { createOsSystemTrashVscodeAdapter } = require("../core/osSystemTrash");
const { collectGitDiff, enrichDirEntriesWithGit } = require("../core/gitWorkspace");
const {
  renameFileSystemEntry,
  createFileSystemEntry,
  deleteFileSystemEntry,
  transferFileSystemEntries,
} = require("../core/fileTreeSync");
const {
  syncProjectSharedMemory,
  recordProjectCoordinationEvent,
  isStandaloneProjectContext,
} = require("../core/projectMemory");
const { buildLiveSessionOrchestration } = require("../core/sessionMonitor");
const {
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  resolveHubMentionUri,
  listStudioArtifacts,
  projectOutputPath,
  getStudioArtifact,
  deleteStudioArtifact,
  createDeck,
  updateDeckSlide,
  addDeckSlide,
  reorderDeckSlides,
  deleteDeckSlide,
  exportDeckStandaloneHtml,
  createCanvas,
  upsertCanvasNode,
  deleteCanvasNode,
  renderCanvasPrototype,
  createRichDoc,
  patchDocSection,
  appendDocSection,
  getProjectTaskBoard,
  sharedBoard,
  proposeGoalTaskDag,
  upsertProjectTask,
  updateProjectTaskStatus,
  deleteProjectTask,
} = require("../core/studioArtifacts");
const { classifyTaskDeliveryReceipt } = require("../core/taskBoard");
const {
  readActiveRoomConfig,
  writeActiveRoomConfig,
  httpJsonRequest,
  getDaemonStatus,
  ensureLocalDaemonRunning,
  parseRoomJoinInput,
  MAX_ROOM_REQUEST_UNITS,
  createHostedRoom,
} = require("../daemon/liveRoomDaemon");
const { dispatchToSideChatWindow } = require("../core/sideChatTransport");
const { ProviderRegistry } = require("../providers/harnessProviderRegistry");
const {
  listCollaborationPresets,
  saveCollaborationPreset,
  deleteCollaborationPreset,
  recommendProjectSquad,
  getProjectCollaborationCharter,
  readConsistentSquadSnapshot,
  saveProjectCollaborationCharter,
  markCharterRolesNotified,
  clearProjectCollaborationCharter,
  commitCharterWithTaskDag,
  advanceSquadReviewLoop,
  finalizeSquadReviewLoopDelivery,
  executeValidatedStepDispatch,
  buildRoleSummonsPrompt,
} = require("../core/collaborationCharter");

const BASE_HOME = process.env.MHH_HOME || HOME;
const registry = new ProviderRegistry(null, { baseHome: BASE_HOME });

// 解析 MCP 调用传入的目标工程规范根目录与显示项目名（支持无本地路径的纯命名虚拟项目，未传时默认取当前工作目录，自动过滤宽泛系统目录与内部配置目录）
function _resolveProject(args = {}) {
  const explicitPath = typeof args.projectPath === "string" ? args.projectPath.trim() : "";
  const explicitName = typeof args.projectName === "string" ? args.projectName.trim() : "";
  if (!explicitPath && explicitName) {
    return { projectPath: "", projectName: explicitName };
  }
  const raw = explicitPath || process.env.MHH_DEFAULT_PROJECT || process.cwd();
  const isInternalHarnessDir = (p) =>
    /(?:^|[\\/])(?:\.codex|\.claude|\.gemini|\.multi-harness-hub|\.ssh|\.gnupg|\.aws)(?:[\\/]|$)/i.test(
      String(p || "")
    );
  if (!explicitPath && (isStandaloneProjectContext(raw, BASE_HOME) || isTooBroadDir(raw, BASE_HOME) || isInternalHarnessDir(raw))) {
    return { projectPath: "", projectName: explicitName || "Conversations" };
  }
  const root = resolveCanonicalProjectRoot(raw, BASE_HOME) || normalizePath(raw);
  if (isStandaloneProjectContext(root, BASE_HOME) || (!explicitPath && (isTooBroadDir(root, BASE_HOME) || isInternalHarnessDir(root)))) {
    return { projectPath: "", projectName: explicitName || "Conversations" };
  }
  const name = explicitName || projectNameFromPath(root) || "Workspace";
  return { projectPath: root, projectName: name };
}

// 命名项目按原名独立存储。搜索允许模糊匹配，写入共享记忆必须精确匹配所属项目。
function projectMemorySessions(projectPath, projectName) {
  const { sessions = [] } = registry.loadAll({ maxSessionsPerHarness: 60 });
  return sessions.filter(session => {
    if (session.belongsToRealProject === false) return false;
    const root = normalizePath(session.projectPath);
    if (!projectPath) return !root && String(session.projectName || "").trim() === projectName;
    return Boolean(root) && (resolveCanonicalProjectRoot(root, BASE_HOME) || root) === projectPath;
  });
}

// 只从选定项目存储桶的普通文件构造待发送快照；任一文件超限或越界时整次共享中止。
function roomShareSnapshot(projectPath, projectName, { artifactId, syncProjectState, expectedRevision }) {
  if (syncProjectState === true && (artifactId || typeof expectedRevision !== "string" || !expectedRevision.trim())) {
    throw new Error("To sync project state, omit artifactId and supply expectedRevision from hub_room_status (roomState.room.stateRevision).");
  }
  const bucket = resolveProjectBucketDir(projectPath, projectName, BASE_HOME);
  const storage = path.join(BASE_HOME, ".multi-harness-hub");
  let artifactUnits = 0;
  function read(file) {
    try {
      // 磁盘上的缩进及 Unicode 字节长度与最终 JSON 长度不同，分别限制。
      return readCommunicationFile(storage, file, { maxBytes: 4 * MAX_ROOM_REQUEST_UNITS }).text;
    } catch (error) {
      if (error.code === "ENOENT" && !fs.lstatSync(file, {throwIfNoEntry:false})) return null;
      throw error;
    }
  }
  let filenames;
  if (artifactId) {
    const id = String(artifactId).trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    filenames = [id + ".json"];
  } else {
    try { filenames = fs.readdirSync(bucket.studioDir).filter(name => name.endsWith(".json")); }
    catch (error) { if (error.code !== "ENOENT") throw error; filenames = []; }
  }
  const artifacts = [];
  for (const name of filenames) {
    const raw = read(path.join(bucket.studioDir, name));
    if (raw === null) continue;
    const artifact = JSON.parse(raw);
    if (typeof artifact?.id !== "string" || !artifact.id.trim() ||
        artifact.id.trim().replace(/[^a-zA-Z0-9._-]/g, "-") + ".json" !== name) throw new Error("Artifact record and filename do not match");
    if (artifact.projectPath) {
      if (typeof artifact.projectPath !== "string" || !path.isAbsolute(artifact.projectPath) || !bucket.canonicalRoot) {
        throw new Error("Artifact belongs to a different project");
      }
      const owner = resolveCanonicalProjectRoot(artifact.projectPath, BASE_HOME);
      if (owner !== bucket.canonicalRoot &&
          (!fs.existsSync(owner) || !fs.existsSync(bucket.canonicalRoot) || fs.realpathSync.native(owner) !== fs.realpathSync.native(bucket.canonicalRoot))) {
        throw new Error("Artifact belongs to a different project");
      }
    }
    artifactUnits += JSON.stringify(artifact).length;
    if (artifactUnits > MAX_ROOM_REQUEST_UNITS) throw new Error("Room request exceeds the size limit");
    artifacts.push(artifact);
  }
  artifacts.sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (artifactId && !artifacts.length) throw new Error("Artifact not found in the active project");
  // 交付物按 ID 增量分享。只有显式整板同步才读取任务和记忆，缺少本地文件表示保留远端内容。
  const snapshot = { artifacts, expectedRevision };
  if (syncProjectState !== true) return snapshot;
  const boardText = read(bucket.tasksFile);
  if (boardText !== null) {
    const board = JSON.parse(boardText);
    if (!board || !Array.isArray(board.tasks) || !board.tasks.every(task => task && typeof task.id === "string" &&
        (task.dependsOn === undefined || Array.isArray(task.dependsOn))) || (board.goal !== undefined && typeof board.goal !== "string")) throw new Error("Invalid project task board");
    snapshot.tasks = sharedBoard(board).tasks;
    if (board.goal !== undefined) snapshot.goal = board.goal;
  }
  const memory = read(bucket.memoryFile);
  if (memory !== null) snapshot.sharedMemoryMd = memory;
  return snapshot;
}

// Shared authenticated HTTP caller against the project-scoped active Live Collaboration Room
async function _callActiveRoom(method, subPath, body = null, projectPath = "") {
  const active = readActiveRoomConfig(BASE_HOME, projectPath);
  if (!active?.apiBaseUrl || !active?.roomId) {
    return { ok: false, error: "No active Live Collaboration Room configured" };
  }
  return httpJsonRequest(
    method,
    `${active.apiBaseUrl}/api/rooms/${encodeURIComponent(active.roomId)}/${subPath}`,
    body,
    { "X-Room-Token": active.inviteToken }
  );
}

/* ==========================================================================
 * MCP 工具 Schema 定义（供 Antigravity、Codex、Claude Code 自动按需调用）
 * ========================================================================== */

// 生成 JSON Schema 字符串类型属性定义
const S = (description, extra = {}) => (description ? { type: "string", description, ...extra } : { type: "string", ...extra });
// 生成 JSON Schema 数值类型属性定义
const N = (description) => (description ? { type: "number", description } : { type: "number" });
// 生成 JSON Schema 布尔类型属性定义
const B = (description) => (description ? { type: "boolean", description } : { type: "boolean" });
// 生成 JSON Schema 数组类型属性定义
const ARR = (items = { type: "string" }, description) => ({ type: "array", items, ...(description ? { description } : {}) });
// 组装单条标准 MCP 工具元数据与输入参数 Schema
const _tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema:
    required.length > 0
      ? { type: "object", properties, required }
      : { type: "object", properties },
});

const MCP_TOOLS = [
  /* ---- Group 1: Big `@` Lazy Context, Cross-Model `/side` Consultation, Shared Memory & Live File Tree (9 tools) ---- */
  _tool("hub_list_projects", "List projects with IDs, parentProjectId (empty for roots), linked folder paths and direct session counts."),
  _tool(
    "hub_ask_peer_agent",
    "Ask another AI model (Codex or Claude Code) an ephemeral read-only `/side` question, code review, or architectural second opinion with zero session history pollution and zero sidebar clutter.",
    {
      question: S("Concrete technical question, bug/race check, or code review request for the peer agent"),
      targetHarness: S("Preferred peer agent to consult", { enum: ["auto", "codex", "claude"] }),
      contextHandle: S("Optional lazy `@` handle to attach automatically (e.g. `@diff`, `@file:/abs/path`, `@folder:/abs/path`, `@session:codex:id`, `@doc:id`)"),
      contextText: S("Optional inline code, diff, or specification snippet"),
      projectPath: S("Optional workspace root directory for read-only inspection"),
    },
    ["question"]
  ),
  _tool(
    "hub_handoff_to_codex",
    "Send a task to native Codex Side Chat in an already-open project window. Use for persistent work and follow-ups. Returns dispatch acknowledgement, sessionId and taskId. If a continuation needs a target, inspect the returned candidates and specify the intended ID.",
    {
      prompt: S("Message for the Codex thread"),
      projectPath: S("Exact absolute path of the open workspace folder"),
      mode: S("continue (default) requires a known thread; auto reuses a binding or starts one; new explicitly starts a separate thread", { enum: ["continue", "auto", "new"] }),
      taskId: S("Stable task key from the previous handoff or the current task DAG"),
      sourceHarness: S("Origin of sourceSessionId", { enum: ["antigravity", "claude", "codex"] }),
      sourceSessionId: S("Current originating chat ID, when known"),
      targetTitle: S("Explicit older conversation name or leading version label, e.g. v2.0.12; must match exactly one thread in this workspace"),
      targetSessionId: S("Exact Codex thread to adopt, e.g. an explicitly named older review"),
    },
    ["prompt", "projectPath"]
  ),
  _tool(
    "hub_handoff_to_session",
    "Universal bi-directional Side Chat handoff across Antigravity, Codex, and Claude Code in an open workspace window. Supports targeting by targetHarness + targetSessionId/targetTitle OR by Squad Charter targetRoleId (e.g. 'builder' or 'reviewer').",
    {
      prompt: S("Message, review report, or rework brief to deliver to the peer Side Chat session"),
      projectPath: S("Exact absolute path of the open workspace folder"),
      targetHarness: S("Target vendor Side Chat (optional when targetRoleId resolves from active squad charter)", {
        enum: ["antigravity", "codex", "claude"],
      }),
      targetRoleId: S("Optional active Squad Charter role ID (e.g. 'builder', 'reviewer') to automatically target its bound harness and conversation"),
      mode: S("continue reuses a known thread; auto reuses a binding or starts one; new starts a separate thread", {
        enum: ["continue", "auto", "new"],
      }),
      taskId: S("Stable task key from the previous handoff or current Task DAG"),
      sourceHarness: S("Originating harness ID", { enum: ["antigravity", "claude", "codex"] }),
      sourceSessionId: S("Originating conversation ID, when known"),
      targetTitle: S("Explicit conversation title when targetSessionId is omitted"),
      targetSessionId: S("Exact conversation/thread ID to deliver into"),
    },
    ["prompt", "projectPath"]
  ),
  _tool("hub_list_sessions", "List active and recent AI sessions across Antigravity, Codex, and Claude Code.", {
    projectPath: S("Optional project root path filter"),
    projectName: S("Optional project display name filter"),
    harness: S("Optional filter: antigravity | codex | claude"),
    activityState: S("Optional filter: running | needs_you"),
    limit: N("Max sessions to return (default 25)"),
  }),
  _tool(
    "hub_read_peer_session",
    "Inspect a peer agent session on demand: live focus goal, phase checklist, recent tool timeline, and touched files.",
    { sessionId: S("Target conversation / thread ID"), harness: S("Optional harness ID (antigravity | codex | claude)") },
    ["sessionId"]
  ),
  _tool(
    "hub_resolve_mention",
    "Resolve a Big `@` lazy reference handle (`mention://hub-ref/...`, `@deck:id`, `@canvas:id`, `@doc:id`, `@task:id`, `@file:/path`, `@session:codex:id`, `@diff`).",
    { handle: S("Mention URI or @kind:id handle"), projectPath: S("Optional project root path for relative lookup") },
    ["handle"]
  ),
  _tool(
    "hub_read_project_memory",
    "Synthesize and read the project's unified SHARED_MEMORY.md (AGENTS.md, CLAUDE.md, CONTEXT.md Domain Glossary, Task DAG, Studio deliverables, and peer sessions).",
    { projectPath: S("Project workspace path"), projectName: S("Optional display name") }
  ),
  _tool(
    "hub_write_project_memory",
    "Record a cross-agent coordination/handoff event or update pinned architecture notes in SHARED_MEMORY.md.",
    {
      projectPath: S(),
      intent: S("continue | handoff | branch | analyze | milestone"),
      fromHarness: S(),
      toHarness: S(),
      targetLabel: S(),
      note: S("Concise handoff or architectural decision note"),
      appendPinnedNote: S("Optional permanent architectural rule to pin at top of SHARED_MEMORY.md"),
    }
  ),
  _tool("hub_read_git_diff", "Collect live Git working-tree diff and dirty file summary for a repository or specific file subset.", {
    repoRoot: S(),
    filePaths: ARR(),
    maxChars: N(),
  }),
  _tool(
    "hub_manage_files",
    "List directory entries with human-readable semantic purpose summaries, create files/subfolders, move/copy/delete(Trash)/rename files & folders on disk with path-remap sync, or promote/assign independent Projects.",
    {
      operation: S("File or project topology action", {
        enum: [
          "list",
          "rename",
          "move",
          "copy",
          "delete_to_trash",
          "create_file",
          "create_folder",
          "promote_project",
          "assign_session_project",
        ],
      }),
      dirPath: S("Directory path for list / create_* / move / copy / promote_project"),
      oldPath: S("Existing file/folder path for rename / delete_to_trash"),
      targetPath: S("Alias for oldPath when using delete_to_trash"),
      sourcePaths: ARR(S("Source file/folder paths for move / copy")),
      newName: S("New name or relative nested subpath for rename / create_* / promote_project"),
      content: S("Optional initial text content for create_file"),
      harness: S("Harness ID (antigravity | codex | claude) for assign_session_project"),
      sessionId: S("Session ID for assign_session_project / promote_project"),
    },
    ["operation"]
  ),

  /* ---- Group 2: Goal -> Tasks Multi-Agent DAG Orchestration (5 tools) ---- */
  _tool("hub_task_list", "Read the project's active high-level Goal and Multi-Agent Task DAG board.", {
    projectPath: S(),
    projectName: S(),
  }),
  _tool(
    "hub_task_propose_dag",
    "Decompose a goal into a multi-agent Task DAG assigned across Antigravity, Codex, and Claude Code.",
    {
      projectPath: S(),
      goal: S("Top-level objective"),
      replaceExisting: B(),
      tasks: ARR({
        type: "object",
        properties: {
          id: S(),
          title: S(),
          description: S(),
          assignee: S("antigravity | codex | claude"),
          status: S("proposed | approved | in_progress | review_gate | done"),
          dependsOn: ARR(),
          checkpointRequired: B(),
          permission: S("review or workspace-write (Codex only, requires human approval)"),
        },
        required: ["title"],
      }),
    },
    ["goal", "tasks"]
  ),
  _tool(
    "hub_task_upsert",
    "Create or update a single Task node in the project Task DAG.",
    {
      projectPath: S(),
      id: S(),
      title: S(),
      description: S(),
      assignee: S(),
      status: S(),
      dependsOn: ARR(),
      checkpointRequired: B(),
      permission: S("review or workspace-write (Codex only, requires human approval)"),
      artifactId: S(),
    },
    ["title"]
  ),
  _tool(
    "hub_task_update_status",
    "Update a Task DAG node's execution status, assignee, completion summary, or linked Studio deliverable.",
    {
      projectPath: S(),
      taskId: S(),
      status: S("", { enum: ["proposed", "approved", "in_progress", "review_gate", "done"] }),
      assignee: S(),
      resultSummary: S(),
      artifactId: S(),
      expectedStatus: S("Optional expected current task status before update"),
      expectedTaskVersion: S("Optional optimistic-lock task cardVersion captured when claiming the task"),
    },
    ["taskId"]
  ),
  _tool("hub_task_delete", "Delete a task from the project Task DAG.", { projectPath: S(), taskId: S() }, ["taskId"]),
  _tool(
    "hub_squad_orchestrate",
    "Recommend, configure, save/reuse presets, or summon a task-matched multi-agent squad across Antigravity, Codex, and Claude Code, auto-syncing SHARED_MEMORY.md and notifying bound sessions of role transitions.",
    {
      operation: S(
        "recommend | get | configure | summon | notify_roles | advance_loop | list_presets | save_preset | delete_preset | clear",
        {
          enum: [
            "recommend",
            "get",
            "configure",
            "summon",
            "notify_roles",
            "advance_loop",
            "list_presets",
            "save_preset",
            "delete_preset",
            "clear",
          ],
        }
      ),
      projectPath: S("Target project workspace path"),
      goal: S("Task objective used to match the ideal squad formation or materialize a Task DAG"),
      formationId: S("Optional formation or saved preset ID (e.g. feature-build-ship, bug-hunt-verify, arch-build-review)"),
      presetId: S("Preset ID when saving, applying, or deleting a reusable squad preset"),
      presetSource: S("Explicit formation source when summoning (active | preset)", { enum: ["active", "preset"] }),
      presetName: S("Display name for the squad formation or saved preset"),
      protocolNote: S("Team collaboration protocol rule mirrored into SHARED_MEMORY.md"),
      appendPinnedNote: S("Optional permanent note appended to SHARED_MEMORY.md Pinned section"),
      roles: ARR({ type: "object" }, "Optional explicit role array ({ id, title, harness, sessionId, sessionTitle, dependsOn, responsibilities, boundaries })"),
      reviewLoop: {
        type: "object",
        description: "Optional Builder ⇄ Reviewer closed-loop configuration ({ enabled: boolean, maxRounds?: 1..8, builderRoleId?: string, reviewerRoleId?: string })",
      },
      fromRole: S("When operation=advance_loop: submitting role ID (e.g. 'builder' or 'reviewer')"),
      cycleId: S("When operation=advance_loop: active review-fix loop cycleId from the summons prompt"),
      round: N("When operation=advance_loop: active 1-based review-fix loop round number from the summons prompt"),
      taskId: S("When operation=advance_loop: active assigned task card ID from the summons prompt"),
      expectedTaskVersion: S("When operation=advance_loop: optional optimistic lock version for the submitting task card"),
      verdict: S("When operation=advance_loop from Reviewer: 'request_changes' (auto-returns to Builder until maxRounds circuit breaker) or 'approved' (parks at final release gate)", {
        enum: ["approved", "request_changes"],
      }),
      summary: S("When operation=advance_loop: verified implementation summary or structured audit verdict"),
      reportPath: S("When operation=advance_loop: optional path to full review report or evidence artifact"),
      artifactId: S("When operation=advance_loop: optional Studio deliverable artifactId matching the active Builder deliverable"),
      maxRounds: N("When operation=configure or summon: optional circuit-breaker max rounds cap (1..8, default 3; immutable mid-cycle during advance_loop)"),
      roleIds: ARR(S(), "Optional subset of role IDs to notify or dispatch"),
      enabledHarnesses: ARR(S(), "Optional enabled harness filter (antigravity, codex, claude)"),
      replaceExisting: B("Replace existing Task DAG when operation=summon (default true)"),
      dispatchToSideChat: B("Send role-change summons or assigned step prompts directly to open VS Code Side Chat sessions"),
      dispatchStepRoleId: S("Optional role ID whose instantiated DAG step should be included in its summons dispatch"),
      extraContext: S("Optional handoff summary, file list or verification notes appended to the summons"),
      forceNotifyAll: B("Force role alignment notification even if charter revision was already acknowledged"),
      expectedRevision: { type: "number", description: "Optimistic lock charter revision for configure, summon, notify_roles, clear, and advance_loop" },
      expectedBoardVersion: S("Optimistic lock Task Board version when operation=summon or advance_loop"),
      requestId: S("Idempotency key to prevent duplicate summon runs on retry"),
      sourceHarness: S("Originating harness ID", { enum: ["antigravity", "codex", "claude"] }),
      sourceSessionId: S("Originating conversation ID (automatically excluded from self-dispatch)"),
      excludeSessionId: S("Conversation ID to skip during Side Chat broadcast"),
    },
    ["operation"]
  ),

  /* ---- Group 3: Studio Common & Slides / PPT Deck Studio (9 tools) ---- */
  _tool("hub_studio_list", "List shared Studio deliverables (Slides Decks, Visual Canvases/Prototypes, Rich Docs) in the project.", {
    projectPath: S(),
    kind: S("Optional filter: deck | canvas | doc"),
  }),
  _tool("hub_studio_delete", "Delete a Studio deliverable by artifactId.", { projectPath: S(), artifactId: S() }, ["artifactId"]),
  _tool(
    "hub_deck_create",
    "Create a shared Slides / PPT presentation deck (with theme, slides, bullets, metrics, code blocks, speaker notes) and export standalone HTML ready for VS Code HTML Browser Mode.",
    {
      projectPath: S(),
      title: S(),
      subtitle: S(),
      theme: S("midnight-glass | academic-paper | executive-slate | cyber-ember"),
      authorHarness: S(),
      outputPath: S("Optional .html path. An explicit registered projectPath defaults to a new file named after the deck in that folder."),
      slides: ARR({ type: "object" }),
    },
    ["title"]
  ),
  _tool("hub_deck_get", "Read a Slides / PPT presentation deck by artifactId.", { projectPath: S(), artifactId: S() }, ["artifactId"]),
  _tool(
    "hub_deck_add_slide",
    "Insert a new slide into an existing Slides / PPT deck.",
    { projectPath: S(), artifactId: S(), position: N("Optional 0-based index (omit to append)"), slide: { type: "object" } },
    ["artifactId", "slide"]
  ),
  _tool(
    "hub_deck_update_slide",
    "Surgically update a slide (by slideId or slideIndex) or deck title/theme.",
    { projectPath: S(), artifactId: S(), slideId: S(), slideIndex: N(), title: S(), theme: S(), patch: { type: "object" },
      outputPath: S("Optional new workspace .html path to save a copy and redirect future updates") },
    ["artifactId"]
  ),
  _tool(
    "hub_deck_reorder_slides",
    "Reorder slides in a presentation deck using orderedSlideIds.",
    { projectPath: S(), artifactId: S(), orderedSlideIds: ARR() },
    ["artifactId", "orderedSlideIds"]
  ),
  _tool(
    "hub_deck_delete_slide",
    "Delete a slide from a presentation deck by slideId or slideIndex.",
    { projectPath: S(), artifactId: S(), slideId: S(), slideIndex: N() },
    ["artifactId"]
  ),
  _tool(
    "hub_deck_export_html",
    "Export a presentation deck as a standalone keyboard-navigable HTML5 / print-PDF file.",
    { projectPath: S(), artifactId: S(), outputPath: S() },
    ["artifactId"]
  ),

  /* ---- Group 4: Visual Canvas & UI/UX Prototype Studio (5 tools) ---- */
  _tool(
    "hub_canvas_create",
    "Create a shared Visual Canvas (positioned nodes & connectors) + live interactive HTML/CSS UI/UX Prototype exported as standalone `.html`.",
    {
      projectPath: S(),
      title: S(),
      authorHarness: S(),
      nodes: ARR({ type: "object" }),
      edges: ARR({ type: "object" }),
      prototypeHtml: S(),
      prototypeCss: S(),
      viewport: S("desktop | tablet | mobile"),
      outputPath: S("Optional .html path. An explicit registered projectPath defaults to a new file named after the canvas in that folder."),
    },
    ["title"]
  ),
  _tool("hub_canvas_get", "Read a Visual Canvas & UI Prototype deliverable by artifactId.", { projectPath: S(), artifactId: S() }, ["artifactId"]),
  _tool(
    "hub_canvas_upsert_node",
    "Add or update a visual component/architecture node (and optional connector edge) on a Canvas.",
    { projectPath: S(), artifactId: S(), node: { type: "object" }, edge: { type: "object" } },
    ["artifactId"]
  ),
  _tool(
    "hub_canvas_delete_node",
    "Delete a node and its connected edges from a Visual Canvas.",
    { projectPath: S(), artifactId: S(), nodeId: S() },
    ["artifactId", "nodeId"]
  ),
  _tool(
    "hub_canvas_render_prototype",
    "Render or update the live interactive HTML/CSS UI prototype inside a Canvas deliverable (exports standalone `.html`).",
    { projectPath: S(), artifactId: S(), title: S(), prototypeHtml: S(), prototypeCss: S(), viewport: S(), outputPath: S("Optional workspace `.html` output path") },
    ["artifactId"]
  ),

  /* ---- Group 5: Rich Document & PRD Spec Deliverables (4 tools) ---- */
  _tool(
    "hub_doc_create",
    "Create a structured collaborative Rich Document / PRD / Research Specification exported as clean `.md` for VS Code Markdown Reading Mode.",
    { projectPath: S(), title: S(), summary: S(), authorHarness: S(), markdown: S(), outputPath: S("Optional .md path. An explicit registered projectPath defaults to a new file named after the document in that folder."), sections: ARR({ type: "object" }) },
    ["title"]
  ),
  _tool("hub_doc_get", "Read a Rich Document / PRD deliverable and its compiled Markdown.", { projectPath: S(), artifactId: S() }, ["artifactId"]),
  _tool(
    "hub_doc_patch_section",
    "Patch a specific section (by sectionId or heading), status, or summary in a Rich Document.",
    {
      projectPath: S(),
      artifactId: S(),
      sectionId: S(),
      heading: S(),
      content: S(),
      status: S("draft | approved | implemented"),
      owner: S(),
      title: S(),
      summary: S(),
      outputPath: S("Optional workspace `.md` output path"),
    },
    ["artifactId"]
  ),
  _tool(
    "hub_doc_append_section",
    "Append a new section to a Rich Document / PRD.",
    { projectPath: S(), artifactId: S(), heading: S(), content: S(), status: S(), owner: S(), outputPath: S("Optional workspace `.md` output path") },
    ["artifactId", "heading"]
  ),

  /* ---- Group 6: Live Collaboration Room, Multi-Peer Sync & Localhost Preview Daemon (7 tools) ---- */
  _tool(
    "hub_room_status",
    "Check local Live Room daemon status, active Collaboration Room, peers, and exposed preview ports. Use room creation or joining for invitation links.",
    { autoStartDaemon: B("Start background daemon if not running") }
  ),
  _tool(
    "hub_room_create_or_join",
    "Host a new local/LAN Live Collaboration Room or join an existing Room via inviteUrl.",
    {
      mode: S("", { enum: ["host", "join"] }),
      roomName: S(),
      projectPath: S(),
      peerName: S(),
      inviteUrl: S("Required when mode='join'"),
    }
  ),
  _tool("hub_room_list_peers", "List all connected human and AI agent peers in the active Live Collaboration Room."),
  _tool(
    "hub_room_share_artifact",
    "Share one or all Studio deliverables. To also replace room tasks and memory, inspect hub_room_status first and explicitly request syncProjectState.",
    {
      projectPath: S(),
      artifactId: S("Optional single artifactId (omit to sync all project deliverables)"),
      syncProjectState: B("Also replace the room board and memory from existing local files, including empty ones. Omit artifactId."),
      expectedRevision: S("Required to replace an existing deliverable or syncProjectState. Use roomState.room.stateRevision from hub_room_status. On conflict review the new state before retrying."),
      message: S(),
      author: S(),
    }
  ),
  _tool(
    "hub_room_post_event",
    "Post a real-time @mention or coordination message to peers in the active Live Collaboration Room.",
    { message: S(), author: S(), targetPeer: S(), mentionUri: S() },
    ["message"]
  ),
  _tool(
    "hub_room_assign_task",
    "Assign or update a Task DAG item for a peer device/agent in the active Live Collaboration Room.",
    {
      author: S("Display name for the room activity log"),
      taskId: S(),
      title: S(),
      description: S(),
      assignee: S("antigravity | codex | claude"),
      assignedPeer: S(),
      status: S(),
      artifactId: S(),
    },
    ["title"]
  ),
  _tool(
    "hub_room_expose_port",
    "Expose a localhost dev server port through the Live Room zero-deploy HTTP preview proxy.",
    { port: N("Local TCP port (1-65535)"), label: S("Human-readable service label (e.g. Web UI)") },
    ["port"]
  ),
];

/* ==========================================================================
 * 工具执行分发器（Tool Execution Dispatcher）
 * ========================================================================== */

// 三类制品创建共用相同的失败回执。写入冲突时没有新制品，不能通知客户端打开已有文件。
function createStudioResult(create, args, projectPath, projectName) {
  try {
    // 进程默认目录和从文件推断的上级目录只用于定位记忆，不能据此自动写出业务文件。
    const explicit = projectPath && normalizePath(args.projectPath) === projectPath;
    const outputPath = args.outputPath || (explicit
      ? projectOutputPath(projectPath, args.title, create === createRichDoc ? "md" : "html", BASE_HOME) : "");
    const record = create({ ...args, projectPath, projectName, outputPath, authorHarness: args.authorHarness || "agent", baseHome: BASE_HOME });
    return { ok: true, [record.kind]: record };
  } catch (error) {
    return { ok: false, code: error.code, error: error.message };
  }
}

// 执行 hub_handoff_to_session / hub_handoff_to_codex 侧聊接力工具
async function _executeHandoffTool(name, args, projectPath, projectName) {
  if (process.env.MHH_EPHEMERAL_SIDE === "1") {
    return { ok: false, error: "Persistent handoff is unavailable inside an ephemeral review" };
  }
  const cleanPrompt = String(args.prompt || "").trim();
  if (!cleanPrompt) return { ok: false, error: "prompt is required for Side Chat handoff" };
  const handoffProjectPath = args.projectPath || projectPath;
  if (!handoffProjectPath) return { ok: false, error: "projectPath is required for Side Chat handoff" };

  let resolvedHarness =
    name === "hub_handoff_to_codex"
      ? String(args.targetHarness || "codex").trim().toLowerCase()
      : String(args.targetHarness || "").trim().toLowerCase();
  let resolvedSessionId = args.targetSessionId ? String(args.targetSessionId).trim() : undefined;
  let resolvedMode = args.mode;
  let resolvedTaskId = args.taskId;
  let targetRole = null;
  const roleKey = String(args.targetRoleId || "").trim().toLowerCase();

  if (name === "hub_handoff_to_session" && roleKey) {
    const charter = getProjectCollaborationCharter({ projectPath: handoffProjectPath, projectName, baseHome: BASE_HOME });
    if (!charter) {
      return { ok: false, accepted: false, dispatched: false, code: "CHARTER_NOT_FOUND", error: "No active project squad charter found to resolve targetRoleId." };
    }
    targetRole = charter.roles.find((r) => r.id === roleKey) || null;
    if (!targetRole) {
      return { ok: false, accepted: false, dispatched: false, code: "ROLE_NOT_FOUND", error: `Role "${roleKey}" not found in active squad charter.` };
    }
    if (resolvedHarness && resolvedHarness !== targetRole.harness) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        code: "ROLE_HARNESS_MISMATCH",
        error: `Role "${roleKey}" is bound to ${targetRole.harness}, not ${resolvedHarness}.`,
      };
    }
    if (resolvedSessionId && targetRole.sessionId && resolvedSessionId !== targetRole.sessionId) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        code: "ROLE_SESSION_CONFLICT",
        error: `Role "${roleKey}" is bound to session "${targetRole.sessionId}", not "${resolvedSessionId}".`,
      };
    }
    if (!targetRole.sessionId && !resolvedSessionId && !args.targetTitle && resolvedMode !== "new") {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        code: "ROLE_UNBOUND",
        error: `Role "${roleKey}" has no bound Side Chat session in the active squad charter.`,
      };
    }
    resolvedHarness = targetRole.harness;
    if (!resolvedSessionId && targetRole.sessionId) resolvedSessionId = targetRole.sessionId;
    if (!resolvedMode) resolvedMode = resolvedSessionId ? "continue" : "auto";
    if (!resolvedTaskId) resolvedTaskId = `role-handoff-${targetRole.id}`;
  }

  if (!["antigravity", "codex", "claude"].includes(resolvedHarness)) {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      error: "Specify targetHarness (antigravity | codex | claude) or a valid targetRoleId from the project squad charter.",
    };
  }
  const skipSid = String(args.sourceSessionId || "").trim();
  if (skipSid && resolvedSessionId && skipSid === resolvedSessionId) {
    return { ok: false, accepted: false, dispatched: false, code: "SELF_HANDOFF_BLOCKED", error: "Refusing self-handoff to the same sourceSessionId." };
  }

  const receipt = await dispatchToSideChatWindow({
    baseHome: BASE_HOME,
    projectPath: handoffProjectPath,
    prompt: args.prompt,
    mode: resolvedMode,
    taskId: resolvedTaskId,
    sourceHarness: args.sourceHarness,
    sourceSessionId: args.sourceSessionId,
    ...(name === "hub_handoff_to_codex" && !args.targetHarness ? {} : { targetHarness: resolvedHarness }),
    targetSessionId: resolvedSessionId,
    targetTitle: args.targetTitle,
  });

  if ((name === "hub_handoff_to_session" || name === "hub_handoff_to_codex") && receipt?.accepted === true && receipt?.sessionId) {
    try {
      const liveCharterAfter = targetRole
        ? getProjectCollaborationCharter({ projectPath: handoffProjectPath, projectName, baseHome: BASE_HOME })
        : null;
      const liveRoleAfter = liveCharterAfter?.roles?.find((r) => r.id === targetRole.id) || null;
      const roleStillMatches = Boolean(
        liveRoleAfter &&
          liveRoleAfter.harness === resolvedHarness &&
          (!liveRoleAfter.sessionId || liveRoleAfter.sessionId === receipt.sessionId)
      );
      if (liveCharterAfter && liveRoleAfter && !liveRoleAfter.sessionId) {
        markCharterRolesNotified({
          projectPath: handoffProjectPath,
          projectName,
          revision: liveCharterAfter.revision,
          deliveries: [{ roleId: liveRoleAfter.id, harness: resolvedHarness, sessionId: receipt.sessionId }],
          baseHome: BASE_HOME,
        });
      }
      recordProjectCoordinationEvent(
        handoffProjectPath,
        {
          intent: "handoff",
          targetKind: "session",
          targetLabel: roleStillMatches
            ? `${liveRoleAfter.title} (${receipt.sessionId.slice(0, 8)})`
            : receipt.sessionId.slice(0, 12),
          fromHarness: args.sourceHarness || "",
          toHarness: resolvedHarness,
          note: `Peer Side Chat handoff${roleStillMatches ? ` -> [${liveRoleAfter.id}]` : ""}: ${cleanPrompt.slice(0, 140)}`,
        },
        { projectName, baseHome: BASE_HOME }
      );
      syncProjectSharedMemory({
        projectPath: handoffProjectPath,
        projectName,
        projectSessions: projectMemorySessions(handoffProjectPath, projectName),
        baseHome: BASE_HOME,
      });
    } catch (bookkeepingErr) {
      return { ...receipt, bookkeepingWarning: bookkeepingErr.message };
    }
  }
  return receipt;
}

// 执行 hub_squad_orchestrate 的 advance_loop 闭环推进与自动侧聊派发结清
async function _executeSquadAdvanceLoopTool(args, projectPath, projectName, loadProjSessions) {
  if (!projectPath && !projectName) {
    return { ok: false, error: "projectPath is required when operation=advance_loop" };
  }
  const excludeList = [args.excludeSessionId, args.sourceSessionId]
    .map((s) => String(s || "").trim())
    .filter(Boolean);
  const loopRes = advanceSquadReviewLoop({
    projectPath,
    projectName,
    fromRole: args.fromRole || "",
    verdict: args.verdict || "",
    summary: args.summary || args.extraContext || "",
    reportPath: args.reportPath || "",
    artifactId: args.artifactId,
    cycleId: args.cycleId || "",
    round: args.round,
    taskId: args.taskId || "",
    expectedTaskVersion: args.expectedTaskVersion,
    sourceHarness: args.sourceHarness || "",
    sourceSessionId: args.sourceSessionId || "",
    excludeSessionIds: excludeList,
    reserveDispatch: Boolean(args.dispatchToSideChat && projectPath),
    expectedRevision: args.expectedRevision,
    expectedBoardVersion: args.expectedBoardVersion,
    baseHome: BASE_HOME,
  });
  if (!loopRes.ok) return loopRes;

  let mem = { memoryFile: "" };
  let bookkeepingWarning = "";
  try {
    mem = syncProjectSharedMemory({
      projectPath,
      projectName,
      projectSessions: loadProjSessions(),
      appendPinnedNote: args.appendPinnedNote || "",
      baseHome: BASE_HOME,
    });
  } catch (err) {
    bookkeepingWarning = err.message;
  }

  let delivery = null;
  let prompt = "";
  let finalized = null;
  let deliveryFailedOutcome = "";
  if (loopRes.nextRole && loopRes.nextTask) {
    const fullBoardNow = getProjectTaskBoard({ projectPath, projectName, includeCardVersion: true, baseHome: BASE_HOME });
    const upstreamResults = (loopRes.nextTask.dependsOn || [])
      .map((depId) => fullBoardNow.tasks.find((t) => t.id === depId))
      .filter((t) => t && t.status === "done" && t.resultSummary);
    prompt = buildRoleSummonsPrompt({
      projectName: projectName || path.basename(projectPath),
      projectPath,
      charter: loopRes.charter,
      targetRole: loopRes.nextRole,
      memoryFile: mem.memoryFile,
      goal: loopRes.nextTask.goal || fullBoardNow.goal || "",
      task: loopRes.requiresStepApproval ? null : loopRes.nextTask,
      upstreamResults: loopRes.requiresStepApproval ? [] : upstreamResults,
      includeRoleTransition: (loopRes.nextRole.notifiedRevision || 0) < loopRes.charter.revision,
      extraContext: [loopRes.extraContext, args.extraContext || ""].filter(Boolean).join("\n\n"),
    });

    const skipSidSet = new Set(excludeList);
    if (args.dispatchToSideChat && projectPath) {
      if (loopRes.requiresStepApproval) {
        delivery = {
          roleId: loopRes.nextRole.id,
          harness: loopRes.nextRole.harness,
          targetSessionId: loopRes.nextRole.sessionId || "",
          ok: false,
          accepted: false,
          dispatched: false,
          code: "APPROVAL_REQUIRED",
          error: "Approve this write or checkpoint task in Nexus before dispatching.",
        };
      } else if (loopRes.nextRole.sessionId && skipSidSet.has(loopRes.nextRole.sessionId)) {
        delivery = {
          roleId: loopRes.nextRole.id,
          harness: loopRes.nextRole.harness,
          targetSessionId: loopRes.nextRole.sessionId,
          ok: false,
          accepted: false,
          dispatched: false,
          code: "SELF_HANDOFF_BLOCKED",
          error: "Skipped automated loop dispatch to excluded/source session.",
        };
      } else if (loopRes.dispatchToken) {
        let outcome;
        let deliveredSid = "";
        try {
          const liveCharterNow = getProjectCollaborationCharter({ projectPath, projectName, baseHome: BASE_HOME });
          const liveRoleNow = liveCharterNow?.roles?.find((r) => r.id === loopRes.nextRole.id);
          if (
            !liveCharterNow ||
            liveCharterNow.revision !== loopRes.charter.revision ||
            !liveRoleNow ||
            liveRoleNow.harness !== loopRes.nextRole.harness ||
            (liveRoleNow.sessionId || "") !== (loopRes.nextRole.sessionId || "")
          ) {
            outcome = "not_sent";
            delivery = {
              roleId: loopRes.nextRole.id,
              harness: loopRes.nextRole.harness,
              targetSessionId: loopRes.nextRole.sessionId || "",
              ok: false,
              accepted: false,
              dispatched: false,
              code: "CHARTER_VERSION_CONFLICT",
              error: "Squad charter changed before automated loop dispatch; skipped stale delivery.",
            };
          } else {
            const targetSid = liveRoleNow.sessionId || "";
            const dispatchTaskId = `loop-${loopRes.nextTask.id}-r${loopRes.round}`;
            const rawReceipt = await dispatchToSideChatWindow({
              baseHome: BASE_HOME,
              projectPath,
              targetHarness: liveRoleNow.harness,
              targetSessionId: targetSid || undefined,
              mode: targetSid ? "continue" : "auto",
              taskId: dispatchTaskId,
              sourceHarness: args.sourceHarness || undefined,
              sourceSessionId: args.sourceSessionId || undefined,
              prompt,
            });
            const classified = classifyTaskDeliveryReceipt(rawReceipt, targetSid, { requireSessionId: true });
            outcome = classified.outcome === "sent" || classified.outcome === "not_sent" ? classified.outcome : "unknown";
            deliveredSid = String(rawReceipt?.sessionId || "").trim();
            delivery = {
              roleId: liveRoleNow.id,
              harness: liveRoleNow.harness,
              targetSessionId: targetSid || deliveredSid,
              taskId: dispatchTaskId,
              ...rawReceipt,
              accepted: outcome === "sent" ? true : outcome === "unknown" ? null : false,
            };
          }
        } catch (dispatchErr) {
          outcome = "unknown";
          delivery = {
            roleId: loopRes.nextRole.id,
            harness: loopRes.nextRole.harness,
            targetSessionId: loopRes.nextRole.sessionId || "",
            ok: false,
            accepted: null,
            dispatched: null,
            uncertain: true,
            code: "DELIVERY_UNCERTAIN",
            error: dispatchErr?.message || "Side Chat delivery status is uncertain; check the task board before retrying.",
          };
        } finally {
          deliveryFailedOutcome = outcome === "sent" ? "" : outcome;
          finalized = finalizeSquadReviewLoopDelivery({
            projectPath,
            projectName,
            roleId: loopRes.nextRole.id,
            taskId: loopRes.nextTask.id,
            charterRevision: loopRes.charter.revision,
            token: loopRes.dispatchToken,
            outcome,
            sessionId: deliveredSid,
            baseHome: BASE_HOME,
          });
        }
      }
    }
  }

  if (!deliveryFailedOutcome) {
    try {
      recordProjectCoordinationEvent(
        projectPath,
        {
          intent: loopRes.nextRole && !loopRes.requiresStepApproval ? "handoff" : "milestone",
          targetKind: "project",
          targetLabel: `${loopRes.charter.presetName || "Squad"} · Round ${loopRes.round}/${loopRes.maxRounds}`,
          fromHarness: args.sourceHarness || "",
          toHarness: loopRes.nextRole?.harness || "",
          note: `Review-Fix Loop (${loopRes.transition}, R${loopRes.round}/${loopRes.maxRounds}): ${String(args.summary || "").slice(0, 140)}`,
        },
        { projectName, baseHome: BASE_HOME }
      );
      if (finalized?.charter) {
        syncProjectSharedMemory({
          projectPath,
          projectName,
          projectSessions: loadProjSessions(),
          baseHome: BASE_HOME,
        });
      }
    } catch (err) {
      bookkeepingWarning = bookkeepingWarning || err.message;
    }
  }

  const { nextTask: _nt, extraContext: _ec, dispatchToken: _dt, ...publicLoopRes } = loopRes;
  if (deliveryFailedOutcome) {
    return {
      ...publicLoopRes,
      ok: false,
      code: delivery?.code || (deliveryFailedOutcome === "unknown" ? "DELIVERY_UNCERTAIN" : "DELIVERY_FAILED"),
      error:
        delivery?.error ||
        (deliveryFailedOutcome === "unknown"
          ? "Side Chat delivery status is uncertain; check the task board before retrying."
          : "Side Chat delivery was not sent."),
      ...(finalized?.board ? { board: finalized.board } : {}),
      ...(finalized?.boardVersion ? { boardVersion: finalized.boardVersion } : {}),
      memoryFile: mem.memoryFile,
      ...(prompt ? { nextPrompt: prompt } : {}),
      ...(delivery ? { delivery } : {}),
      ...(bookkeepingWarning ? { bookkeepingWarning } : {}),
    };
  }
  return {
    ...publicLoopRes,
    ...(finalized?.charter ? { charter: finalized.charter } : {}),
    ...(finalized?.board ? { board: finalized.board } : {}),
    ...(finalized?.boardVersion ? { boardVersion: finalized.boardVersion } : {}),
    memoryFile: mem.memoryFile,
    ...(prompt ? { nextPrompt: prompt } : {}),
    ...(args.dispatchToSideChat ? { delivery } : {}),
    ...(bookkeepingWarning ? { bookkeepingWarning } : {}),
  };
}

// 构造并可选外发编队角色职责简报与首步任务派单
async function _buildAndDeliverSquadRoleBriefings({
  op,
  args,
  projectPath,
  projectName,
  charter,
  board,
  instantiatedTasks,
  mem,
}) {
  const skipSid = String(args.excludeSessionId || args.sourceSessionId || "").trim();
  const explicitRoleFilter =
    Array.isArray(args.roleIds) && args.roleIds.length
      ? new Set(args.roleIds.map((r) => String(r || "").trim().toLowerCase()))
      : null;
  const stepRoleId = op === "summon" ? String(args.dispatchStepRoleId || "").trim().toLowerCase() : "";
  const fullBoardForSummon = getProjectTaskBoard({
    projectPath,
    projectName,
    includeCardVersion: true,
    baseHome: BASE_HOME,
  });
  const fullTasks = fullBoardForSummon.tasks;
  const doneSet = new Set(fullTasks.filter((t) => t.status === "done" && !t.dispatch).map((t) => t.id));

  const roleBriefings = [];
  for (const role of charter.roles) {
    if (explicitRoleFilter && !explicitRoleFilter.has(role.id)) continue;
    const isStepTarget = Boolean(stepRoleId && role.id === stepRoleId);
    const needsRoleSync = Boolean(args.forceNotifyAll) || Boolean(explicitRoleFilter) || (role.notifiedRevision || 0) < charter.revision;
    if (!isStepTarget && !needsRoleSync) continue;
    if (skipSid && role.sessionId === skipSid) continue;

    const createdTask = isStepTarget ? instantiatedTasks.find((t) => t.role === role.id) || null : null;
    const candidateTask = createdTask ? fullTasks.find((t) => t.id === createdTask.id) || createdTask : null;
    const stepEligibleForPreview =
      candidateTask &&
      candidateTask.permission !== "workspace-write" &&
      (!candidateTask.checkpointRequired || candidateTask.status === "approved") &&
      (candidateTask.dependsOn || []).every((depId) => doneSet.has(depId));
    const upstreamResults = stepEligibleForPreview
      ? (candidateTask.dependsOn || [])
          .map((depId) => fullTasks.find((t) => t.id === depId))
          .filter((t) => t && t.status === "done" && t.resultSummary)
      : [];
    const prompt = buildRoleSummonsPrompt({
      projectName: projectName || path.basename(projectPath),
      projectPath,
      charter,
      targetRole: role,
      memoryFile: mem.memoryFile,
      goal: candidateTask?.goal || args.goal || board.goal || "",
      task: stepEligibleForPreview ? candidateTask : null,
      reviewLoop: fullBoardForSummon.reviewLoop || null,
      promptBoardVersion: stepEligibleForPreview ? fullBoardForSummon.version || "" : "",
      promptTaskVersion: stepEligibleForPreview ? candidateTask?.cardVersion || "" : "",
      upstreamResults,
      includeRoleTransition: true,
      extraContext: args.extraContext || "",
    });
    roleBriefings.push({
      roleId: role.id,
      roleTitle: role.title,
      harness: role.harness,
      sessionId: role.sessionId || "",
      sessionTitle: role.sessionTitle || "",
      taskId: candidateTask?.id || "",
      expectedTaskVersion: candidateTask?.cardVersion || "",
      expectedAssignee: candidateTask?.assignee || role.harness,
      isStepTarget,
      needsRoleSync,
      prompt,
    });
  }

  let nextCharter = charter;
  let nextBoard = board;
  const deliveries = [];
  const confirmedRoleDeliveries = [];
  if (args.dispatchToSideChat && projectPath) {
    for (const item of roleBriefings) {
      const liveCharterNow = getProjectCollaborationCharter({ projectPath, projectName, baseHome: BASE_HOME });
      const liveRoleNow = liveCharterNow?.roles?.find((r) => r.id === item.roleId);
      if (
        !liveCharterNow ||
        liveCharterNow.revision !== nextCharter.revision ||
        !liveRoleNow ||
        liveRoleNow.harness !== item.harness ||
        (liveRoleNow.sessionId || "") !== (item.sessionId || "")
      ) {
        deliveries.push({
          roleId: item.roleId,
          harness: item.harness,
          targetSessionId: item.sessionId,
          ok: false,
          accepted: false,
          dispatched: false,
          code: "CHARTER_VERSION_CONFLICT",
          error: "Squad charter or role binding changed during broadcast; skipped stale delivery.",
        });
        continue;
      }

      if (item.isStepTarget && item.taskId) {
        const stepReceipt = await executeValidatedStepDispatch({
          projectPath,
          projectName,
          taskId: item.taskId,
          expectedTaskVersion: item.expectedTaskVersion || "",
          requireTaskVersion: true,
          expectedAssignee: item.expectedAssignee || item.harness,
          expectedSessionId: item.sessionId,
          charter: liveCharterNow,
          memoryFile: mem.memoryFile,
          extraContext: args.extraContext || "",
          baseHome: BASE_HOME,
          sendFn: ({ task, targetSessionId, prompt: stepPrompt }) =>
            dispatchToSideChatWindow({
              baseHome: BASE_HOME,
              projectPath,
              targetHarness: task.assignee,
              targetSessionId: targetSessionId || undefined,
              mode: targetSessionId ? "continue" : "auto",
              taskId: task.id,
              sourceHarness: args.sourceHarness || undefined,
              sourceSessionId: args.sourceSessionId || undefined,
              prompt: stepPrompt,
            }),
        });
        deliveries.push({ roleId: item.roleId, harness: item.harness, targetSessionId: item.sessionId, ...stepReceipt });
        if (stepReceipt?.accepted === true && stepReceipt?.sessionId) {
          confirmedRoleDeliveries.push({ roleId: item.roleId, harness: item.harness, sessionId: stepReceipt.sessionId });
        }
        continue;
      }

      if (!item.sessionId && op === "notify_roles" && !explicitRoleFilter) continue;
      const receipt = await dispatchToSideChatWindow({
        baseHome: BASE_HOME,
        projectPath,
        targetHarness: item.harness,
        targetSessionId: item.sessionId || undefined,
        mode: item.sessionId ? "continue" : "auto",
        taskId: `charter-${nextCharter.presetId}-rev-${nextCharter.revision}-${item.roleId}`,
        sourceHarness: args.sourceHarness || undefined,
        sourceSessionId: args.sourceSessionId || undefined,
        prompt: item.prompt,
      });
      const exactSessionMatch = !item.sessionId || receipt?.sessionId === item.sessionId;
      const roleAccepted = receipt?.accepted === true && Boolean(receipt?.sessionId) && exactSessionMatch;
      deliveries.push({
        roleId: item.roleId,
        harness: item.harness,
        targetSessionId: item.sessionId,
        ...receipt,
        accepted: roleAccepted ? true : receipt?.uncertain ? null : false,
      });
      if (roleAccepted) {
        confirmedRoleDeliveries.push({ roleId: item.roleId, harness: item.harness, sessionId: receipt.sessionId });
      }
    }
    if (confirmedRoleDeliveries.length > 0) {
      nextCharter =
        markCharterRolesNotified({
          projectPath,
          projectName,
          revision: nextCharter.revision,
          deliveries: confirmedRoleDeliveries,
          baseHome: BASE_HOME,
        }) || nextCharter;
    }
    nextBoard = getProjectTaskBoard({ projectPath, projectName, baseHome: BASE_HOME });
  }

  return {
    ok: true,
    charter: nextCharter,
    memoryFile: mem.memoryFile,
    board: nextBoard,
    roleBriefings: roleBriefings.map(({ isStepTarget: _a, needsRoleSync: _b, ...rest }) => rest),
    ...(args.dispatchToSideChat ? { deliveries, notifiedRoleIds: confirmedRoleDeliveries.map((d) => d.roleId) } : {}),
  };
}

// 执行 hub_squad_orchestrate 的预设管理、智能匹配、契约配置与召唤操作
async function _executeSquadOrchestrateTool(args, projectPath, projectName) {
  const op = String(args.operation || "get").trim();
  if (args.dispatchToSideChat && process.env.MHH_EPHEMERAL_SIDE === "1") {
    return { ok: false, error: "Side Chat squad dispatch is unavailable inside an ephemeral review" };
  }
  const loadProjSessions = () => {
    if (!projectPath) return [];
    const all = registry.loadAll({ maxSessionsPerHarness: 100 }).sessions || [];
    const targetRoot = resolveCanonicalProjectRoot(projectPath, BASE_HOME) || normalizePath(projectPath);
    return all.filter(
      (s) =>
        s.belongsToRealProject !== false &&
        (resolveCanonicalProjectRoot(s.projectPath, BASE_HOME) || normalizePath(s.projectPath)) === targetRoot
    );
  };
  if (op === "advance_loop") {
    return _executeSquadAdvanceLoopTool(args, projectPath, projectName, loadProjSessions);
  }
  if (op === "list_presets") {
    return { ok: true, presets: listCollaborationPresets(BASE_HOME) };
  }
  if (op === "delete_preset") {
    try {
      return deleteCollaborationPreset({
        presetId: args.presetId || args.formationId,
        expectedPresetDigest: String(args.expectedPresetDigest || "").trim(),
        baseHome: BASE_HOME,
      });
    } catch (err) {
      return { ok: false, code: err.code || "PRESET_DELETE_FAILED", error: err.message };
    }
  }
  const initialSnap = readConsistentSquadSnapshot({ projectPath, projectName, includeCardVersion: true, baseHome: BASE_HOME });
  const currentCharter = initialSnap.charter;
  if (op === "save_preset") {
    const sourceRoles = Array.isArray(args.roles) && args.roles.length ? args.roles : currentCharter?.roles;
    if (!sourceRoles?.length) return { ok: false, error: "Provide roles or configure a project charter before saving a preset" };
    const preset = saveCollaborationPreset({
      id: args.presetId || "",
      name: args.presetName || currentCharter?.presetName || "Custom Squad",
      summary: args.protocolNote || currentCharter?.protocolNote || "",
      roles: sourceRoles,
      baseHome: BASE_HOME,
    });
    return { ok: true, preset };
  }
  if (op === "clear") {
    let cleared;
    try {
      cleared = clearProjectCollaborationCharter({
        projectPath,
        projectName,
        expectedRevision: args.expectedRevision,
        baseHome: BASE_HOME,
      });
    } catch (err) {
      return { ok: false, code: err.code || "CHARTER_VERSION_CONFLICT", error: err.message };
    }
    const mem = syncProjectSharedMemory({ projectPath, projectName, projectSessions: loadProjSessions(), baseHome: BASE_HOME });
    return { ok: true, ...cleared, memoryFile: mem.memoryFile };
  }

  const projectSessions = loadProjSessions();
  const hasExplicitEnabled = Array.isArray(args.enabledHarnesses);
  const enabledHarnesses = hasExplicitEnabled
    ? args.enabledHarnesses.map((h) => String(h || "").trim().toLowerCase()).filter(Boolean)
    : ["antigravity", "codex", "claude"];
  const verifySession = (harnessId, sid) => {
    const prov = registry.get(harnessId);
    if (!prov) return false;
    if (typeof prov.findHandoffThread === "function") return Boolean(prov.findHandoffThread(sid));
    if (typeof prov.hasSessionOnDisk === "function") return Boolean(prov.hasSessionOnDisk(sid));
    return true;
  };
  const rawFormationId = String(args.formationId || args.presetId || "").trim();
  const isLibraryPreset = String(args.presetSource || "").trim() === "preset";
  const expectedPresetDigest = String(args.expectedPresetDigest || "").trim();
  const hasExplicitRoles = Array.isArray(args.roles) && args.roles.length > 0;
  if (isLibraryPreset && rawFormationId && ["configure", "summon"].includes(op)) {
    const livePreset = listCollaborationPresets(BASE_HOME).find((p) => p.id === rawFormationId);
    if (!livePreset) return { ok: false, code: "PRESET_NOT_FOUND", error: `Squad preset not found: ${rawFormationId}` };
    if (expectedPresetDigest && livePreset.presetDigest && expectedPresetDigest !== livePreset.presetDigest) {
      return {
        ok: false,
        code: "PRESET_VERSION_CONFLICT",
        error: `Squad template "${livePreset.name}" changed in another window. Reload the latest template first.`,
      };
    }
  }
  const resolvedReviewLoopArg =
    args.reviewLoop !== undefined
      ? typeof args.reviewLoop === "boolean"
        ? args.reviewLoop
          ? { enabled: true, ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}) }
          : null
        : args.reviewLoop && typeof args.reviewLoop === "object" && args.maxRounds !== undefined && args.reviewLoop.maxRounds === undefined
          ? { ...args.reviewLoop, maxRounds: args.maxRounds }
          : args.reviewLoop
      : args.maxRounds !== undefined
        ? { enabled: true, maxRounds: args.maxRounds }
        : undefined;
  const isDirectCustomRoles =
    !isLibraryPreset && ["configure", "summon"].includes(op) && hasExplicitRoles && (!rawFormationId || rawFormationId === "custom");
  const isDirectActiveCharter =
    !isLibraryPreset && op === "summon" && !hasExplicitRoles && Boolean(currentCharter) && (!rawFormationId || (rawFormationId === "custom" && currentCharter.presetId === "custom"));
  let recommendedSquad = null;
  if (!isDirectCustomRoles && !isDirectActiveCharter) {
    try {
      recommendedSquad = recommendProjectSquad({
        goal: args.goal || "",
        formationId: rawFormationId,
        enabledHarnesses,
        projectSessions,
        currentCharter: isLibraryPreset ? null : currentCharter,
        verifySession,
        baseHome: BASE_HOME,
      });
    } catch (err) {
      return { ok: false, code: err.code || "PRESET_NOT_FOUND", error: err.message };
    }
  }

  if (op === "recommend") return { ok: true, squad: recommendedSquad, activeCharter: currentCharter };
  if (op === "get") {
    const pubBoard = sharedBoard(initialSnap.board);
    return {
      ok: true,
      charter: currentCharter,
      charterRevision: initialSnap.charterRevision,
      boardVersion: initialSnap.board.version,
      board: { ...pubBoard, version: initialSnap.board.version },
      recommendedSquad,
      presets: listCollaborationPresets(BASE_HOME),
    };
  }
  if (!["configure", "summon", "notify_roles"].includes(op)) return { ok: false, error: `Unsupported squad operation: ${op}` };
  if (!projectPath && !projectName) return { ok: false, error: "projectPath is required to configure or summon a project squad" };
  if (op === "notify_roles" && String(args.dispatchStepRoleId || "").trim()) {
    return {
      ok: false,
      error: "notify_roles only delivers role alignment; task execution steps must be dispatched separately after prerequisites and approvals are met.",
    };
  }
  if (op === "notify_roles" && args.expectedRevision !== undefined && args.expectedRevision !== null && Number(args.expectedRevision) !== initialSnap.charterRevision) {
    return { ok: false, code: "CHARTER_VERSION_CONFLICT", error: "Squad charter changed in another window. Review the latest roles first." };
  }

  let charter = currentCharter;
  let board = initialSnap.board;
  let instantiatedTasks = [];
  if (op === "configure") {
    try {
      charter = saveProjectCollaborationCharter({
        projectPath,
        projectName,
        presetId: args.presetId || args.formationId || (hasExplicitRoles ? currentCharter?.presetId || "custom" : recommendedSquad.presetId),
        presetName: args.presetName || (hasExplicitRoles ? currentCharter?.presetName || "Custom Squad" : recommendedSquad.presetName),
        protocolNote: args.protocolNote,
        roles: hasExplicitRoles ? args.roles : recommendedSquad.roles,
        ...(resolvedReviewLoopArg !== undefined ? { reviewLoop: resolvedReviewLoopArg } : {}),
        enabledHarnesses: hasExplicitEnabled ? enabledHarnesses : null,
        expectedRevision: args.expectedRevision,
        forceNotifyAll: Boolean(args.forceNotifyAll),
        baseHome: BASE_HOME,
      });
    } catch (err) {
      return { ok: false, code: err.code || undefined, error: err.message };
    }
  } else if (op === "summon") {
    const cleanGoal = String(args.goal || "").trim();
    if (!cleanGoal) return { ok: false, error: "goal is required when operation=summon" };
    const rolesToSave = hasExplicitRoles ? args.roles : isDirectActiveCharter ? currentCharter.roles : recommendedSquad.roles;
    try {
      const committed = commitCharterWithTaskDag({
        projectPath,
        projectName,
        goal: cleanGoal,
        presetId:
          args.presetId ||
          args.formationId ||
          (hasExplicitRoles ? currentCharter?.presetId || "custom" : isDirectActiveCharter ? currentCharter.presetId : recommendedSquad.presetId),
        presetName:
          args.presetName ||
          (hasExplicitRoles ? currentCharter?.presetName || "Custom Squad" : isDirectActiveCharter ? currentCharter.presetName : recommendedSquad.presetName),
        protocolNote: args.protocolNote,
        roles: rolesToSave,
        ...(resolvedReviewLoopArg !== undefined ? { reviewLoop: resolvedReviewLoopArg } : {}),
        enabledHarnesses: hasExplicitEnabled ? enabledHarnesses : null,
        expectedRevision: args.expectedRevision,
        expectedBoardVersion: args.expectedBoardVersion,
        replaceExisting: args.replaceExisting !== false,
        forceNotifyAll: Boolean(args.forceNotifyAll),
        requestId: args.requestId || "",
        baseHome: BASE_HOME,
      });
      charter = committed.charter;
      instantiatedTasks = committed.tasks;
      board = committed.board;
    } catch (err) {
      return { ok: false, code: err.code || undefined, error: err.message };
    }
  }
  if (!charter) return { ok: false, error: "No active project squad charter found. Run configure or summon first." };

  const mem = syncProjectSharedMemory({
    projectPath,
    projectName,
    projectSessions,
    appendPinnedNote: args.appendPinnedNote || "",
    baseHome: BASE_HOME,
  });
  recordProjectCoordinationEvent(
    projectPath,
    {
      intent: op === "summon" ? "handoff" : "milestone",
      targetKind: "project",
      targetLabel: charter.presetName || "Squad Charter",
      fromHarness: args.sourceHarness || charter.roles[0]?.harness || "antigravity",
      toHarness: charter.roles[1]?.harness || charter.roles[0]?.harness || "codex",
      note:
        op === "summon"
          ? `Squad summoned (${charter.chainLabel}): ${String(args.goal || "").slice(0, 140)}`
          : `Squad roles synced (${charter.chainLabel} · rev ${charter.revision})`,
    },
    { projectName, baseHome: BASE_HOME }
  );
  return _buildAndDeliverSquadRoleBriefings({ op, args, projectPath, projectName, charter, board, instantiatedTasks, mem });
}

// 执行 Studio 交付物（Deck / Canvas / Doc）与 Live Room 协同守护进程工具
async function _executeStudioAndRoomTool(name, args, projectPath, projectName) {
  switch (name) {
    case "hub_studio_list":
      return { ok: true, artifacts: listStudioArtifacts({ projectPath, projectName, kind: args.kind || "", baseHome: BASE_HOME }) };
    case "hub_studio_delete":
      return deleteStudioArtifact({ projectPath, projectName, artifactId: args.artifactId, baseHome: BASE_HOME });
    case "hub_deck_create":
      return createStudioResult(createDeck, args, projectPath, projectName);
    case "hub_deck_get": {
      const deck = getStudioArtifact({ projectPath, projectName, artifactId: args.artifactId, baseHome: BASE_HOME });
      return deck && deck.kind === "deck" ? { ok: true, deck } : { ok: false, error: `Deck not found: ${args.artifactId}` };
    }
    case "hub_deck_add_slide":
      return addDeckSlide({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_deck_update_slide":
      return updateDeckSlide({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_deck_reorder_slides":
      return reorderDeckSlides({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_deck_delete_slide":
      return deleteDeckSlide({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_deck_export_html":
      return exportDeckStandaloneHtml({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_canvas_create":
      return createStudioResult(createCanvas, args, projectPath, projectName);
    case "hub_canvas_get": {
      const cv = getStudioArtifact({ projectPath, projectName, artifactId: args.artifactId, baseHome: BASE_HOME });
      return cv && cv.kind === "canvas" ? { ok: true, canvas: cv } : { ok: false, error: `Canvas not found: ${args.artifactId}` };
    }
    case "hub_canvas_upsert_node":
      return upsertCanvasNode({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_canvas_delete_node":
      return deleteCanvasNode({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_canvas_render_prototype":
      return renderCanvasPrototype({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_doc_create":
      return createStudioResult(createRichDoc, args, projectPath, projectName);
    case "hub_doc_get": {
      const doc = getStudioArtifact({ projectPath, projectName, artifactId: args.artifactId, baseHome: BASE_HOME });
      return doc && doc.kind === "doc" ? { ok: true, doc } : { ok: false, error: `Document not found: ${args.artifactId}` };
    }
    case "hub_doc_patch_section":
      return patchDocSection({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_doc_append_section":
      return appendDocSection({ ...args, projectPath, projectName, baseHome: BASE_HOME });
    case "hub_room_status": {
      if (args.autoStartDaemon) {
        const started = await ensureLocalDaemonRunning({ baseHome: BASE_HOME });
        if (!started.ok) return started;
      }
      const st = await getDaemonStatus(BASE_HOME, projectPath);
      const roomState = st.activeRoom?.apiBaseUrl && st.activeRoom?.roomId ? await _callActiveRoom("GET", "state", null, projectPath) : null;
      const info = st.info && {
        pid: st.info.pid,
        host: st.info.host,
        port: st.info.port,
        previewPort: st.info.previewPort,
        localApiUrl: st.info.localApiUrl,
        lanIps: st.info.lanIps,
        startedAt: st.info.startedAt,
      };
      const activeRoom = st.activeRoom && {
        mode: st.activeRoom.mode,
        roomId: st.activeRoom.roomId,
        projectPath: st.activeRoom.projectPath,
      };
      return { ok: true, running: st.running, health: st.health, daemonError: st.error, info, activeRoom, roomState: roomState?.ok ? roomState : null };
    }
    case "hub_room_create_or_join": {
      if (args.mode === "join") {
        const parsed = parseRoomJoinInput(args.inviteUrl);
        if (!parsed) return { ok: false, error: "Invalid room inviteUrl" };
        const joined = await httpJsonRequest("POST", `${parsed.apiBaseUrl}/api/rooms/join`, {
          roomId: parsed.roomId,
          inviteToken: parsed.inviteToken,
          peerName: args.peerName || os.userInfo().username || os.hostname(),
          device: os.hostname(),
        });
        if (joined?.ok) {
          if (
            joined.room?.roomId !== parsed.roomId ||
            joined.room?.inviteToken !== parsed.inviteToken ||
            typeof joined.peerId !== "string" ||
            !joined.peerId.trim()
          ) {
            return { ok: false, error: "Room service did not confirm the invited room and peer" };
          }
          const inviteUrl = `${parsed.apiBaseUrl}/room/${parsed.roomId}?token=${encodeURIComponent(parsed.inviteToken)}`;
          writeActiveRoomConfig(
            {
              mode: "member",
              apiBaseUrl: parsed.apiBaseUrl,
              lanUrl: inviteUrl,
              localUrl: inviteUrl,
              roomId: parsed.roomId,
              inviteToken: parsed.inviteToken,
              projectPath,
            },
            BASE_HOME,
            projectPath
          );
        }
        return joined;
      }
      const daemon = await ensureLocalDaemonRunning({ baseHome: BASE_HOME });
      if (!daemon.ok) return daemon;
      return createHostedRoom(
        daemon.info,
        {
          projectPath,
          roomName: args.roomName || `${projectName} Live Room`,
          peerName: args.peerName || os.userInfo().username || os.hostname(),
        },
        BASE_HOME
      );
    }
    case "hub_room_list_peers":
      return _callActiveRoom("GET", "peers", null, projectPath);
    case "hub_room_share_artifact": {
      let snapshot;
      try {
        snapshot = roomShareSnapshot(projectPath, projectName, args);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      return _callActiveRoom(
        "POST",
        "sync",
        {
          author: args.author || "Agent MCP",
          ...snapshot,
          message: args.message || `Shared ${snapshot.artifacts.length} Studio deliverable(s)`,
        },
        projectPath
      );
    }
    case "hub_room_post_event":
      return _callActiveRoom(
        "POST",
        "events",
        {
          author: args.author || "Agent MCP",
          targetPeer: args.targetPeer || "",
          mentionUri: args.mentionUri || "",
          message: args.message,
        },
        projectPath
      );
    case "hub_room_assign_task": {
      // 本机项目路径只用于选择房间。接收方只需要任务字段与活动记录中的署名。
      const { taskId, title, description, assignee, assignedPeer, status, artifactId, author } = args;
      const task = { taskId, title, description, assignee, assignedPeer, status, artifactId, author };
      if (Object.values(task).some(value => value !== undefined && typeof value !== "string")) {
        return { ok: false, error: "Room task fields must be strings" };
      }
      return _callActiveRoom("POST", "tasks/assign", task, projectPath);
    }
    case "hub_room_expose_port":
      return _callActiveRoom("POST", "ports/expose", { port: args.port, label: args.label || `Service :${args.port}` }, projectPath);
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

// 执行 hub_manage_files 文件系统与会话归属管理操作
function _executeManageFilesTool(args, projectPath) {
  const isProtectedManageTarget = (p) => {
    if (!p) return false;
    let resolved = String(p);
    try {
      let probe = resolved;
      while (probe && !fs.existsSync(probe)) {
        const par = path.dirname(probe);
        if (par === probe) break;
        probe = par;
      }
      const realProbe = fs.realpathSync(probe);
      resolved = probe === resolved ? realProbe : path.join(realProbe, path.relative(probe, resolved));
    } catch {}
    const normPosix = resolved.replace(/\\/g, "/");
    return (
      /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.claude(?:\.json)?|\.codex|\.gemini|\.agents|\.multi-harness-hub|Library\/Application Support\/[Oo]rca|AppData\/Roaming\/[Oo]rca|\.config\/[Oo]rca|\.npmrc|\.netrc|id_rsa|id_ed25519)(?:\/|$)/i.test(
        normPosix
      ) || /(?:^|\/)\.env(?:\.[^/]+)?$/i.test(normPosix)
    );
  };
  const baseParentDir = String(args.dirPath || projectPath || "");
  const resolvedCreateTarget =
    (args.operation === "create_file" || args.operation === "create_folder") && baseParentDir && args.newName
      ? path.resolve(baseParentDir, String(args.newName))
      : "";
  const resolvedRenameTarget =
    args.operation === "rename" && args.oldPath && args.newName
      ? path.resolve(path.dirname(String(args.oldPath)), String(args.newName))
      : "";
  const moveSrcs =
    args.operation === "move" || args.operation === "copy"
      ? Array.isArray(args.sourcePaths) && args.sourcePaths.length > 0
        ? args.sourcePaths
        : args.oldPath
          ? [args.oldPath]
          : []
      : [];
  const resolvedMoveTargets = baseParentDir
    ? moveSrcs.filter(Boolean).map((s) => path.resolve(baseParentDir, path.basename(String(s))))
    : [];
  const checkPaths = [
    args.dirPath,
    args.oldPath,
    args.targetPath,
    ...(Array.isArray(args.sourcePaths) ? args.sourcePaths : []),
    args.newName && path.isAbsolute(String(args.newName)) ? args.newName : "",
    resolvedCreateTarget,
    resolvedRenameTarget,
    ...resolvedMoveTargets,
  ].filter(Boolean);
  for (const cp of checkPaths) {
    if (isProtectedManageTarget(cp)) {
      return { ok: false, error: "Refusing to modify protected credential or harness configuration directory" };
    }
  }
  if (args.operation === "list") {
    const listed = listDirectoryEntries(args.dirPath || projectPath);
    return listed.ok ? { ...listed, entries: enrichDirEntriesWithGit(listed.dirPath, listed.entries) } : listed;
  }
  if (args.operation === "rename") {
    return renameFileSystemEntry(null, { oldPath: args.oldPath, newName: args.newName, baseHome: BASE_HOME });
  }
  if (args.operation === "move" || args.operation === "copy") {
    const srcs = Array.isArray(args.sourcePaths) && args.sourcePaths.length > 0
      ? args.sourcePaths
      : args.oldPath
        ? [args.oldPath]
        : [];
    return transferFileSystemEntries(null, {
      sourcePaths: srcs,
      targetDir: args.dirPath || projectPath,
      mode: args.operation,
      sourceOrigin: "internal",
      baseHome: BASE_HOME,
    });
  }
  if (args.operation === "delete_to_trash") {
    const normDel = normalizePath(args.targetPath || args.oldPath || "");
    if (!normDel) return { ok: false, error: "delete_to_trash requires an explicit oldPath or targetPath" };
    if (projectPath && normDel === normalizePath(projectPath)) {
      return { ok: false, error: "Refusing to delete the active project root directory via delete_to_trash" };
    }
    const osTrashVscode = createOsSystemTrashVscodeAdapter({ baseHome: BASE_HOME });
    return deleteFileSystemEntry(osTrashVscode, { targetPath: normDel });
  }
  if (args.operation === "create_file" || args.operation === "create_folder") {
    return createFileSystemEntry(null, {
      parentDir: args.dirPath || projectPath,
      name: args.newName,
      isDir: args.operation === "create_folder",
      initialContent: args.content || "",
      baseHome: BASE_HOME,
    });
  }
  if (args.operation === "promote_project") {
    return registry.promoteIndependentProject(null, {
      projectPath: args.dirPath || projectPath,
      name: args.newName || "",
      session: args.harness && args.sessionId ? { harness: args.harness, id: args.sessionId } : null,
    });
  }
  if (args.operation === "assign_session_project") {
    return registry.moveSessionToProject(null, {
      harness: args.harness,
      sessionId: args.sessionId,
      projectPath: args.dirPath || "",
      projectName: args.newName || "",
    });
  }
  return { ok: false, error: `Unsupported file operation: ${args.operation}` };
}

// 按工具名称分发并执行对应的 MCP 工具逻辑，返回结构化 JSON 结果
async function executeMcpTool(name, rawArgs = {}) {
  if (process.env.MHH_WORKFLOW === "1") return {ok:false,error:"Automated runs cannot use the Hub MCP server"};
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { projectPath, projectName } = _resolveProject(args);

  switch (name) {
    case "hub_list_projects": {
      const data = registry.loadAll({ maxSessionsPerHarness: 80 });
      return {
        ok: true,
        projects: (data.projects || [])
          .filter((p) => !p.isVirtual)
          .map((p) => ({
            id: p.id,
            parentProjectId: p.parentProjectId || "",
            name: p.name,
            path: p.path,
            harnesses: p.harnesses,
            sessionCount: (p.sessions || []).length,
            updatedAt: p.updatedAt,
          })),
      };
    }

    case "hub_handoff_to_codex":
    case "hub_handoff_to_session":
      return _executeHandoffTool(name, args, projectPath, projectName);

    case "hub_ask_peer_agent": {
      if (process.env.MHH_EPHEMERAL_SIDE === "1") {
        return {
          ok: false,
          error: "Nested hub_ask_peer_agent calls inside an ephemeral /side session are blocked to prevent recursion",
        };
      }
      const question = String(args.question || "").trim();
      if (!question) return { ok: false, error: "question is required" };
      const callerIsCodex = Boolean(process.env.CODEX_THREAD_ID || process.env.CODEX_SANDBOX);
      const callerIsClaude = Boolean(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
      const autoPreferred = callerIsCodex ? "claude" : callerIsClaude ? "codex" : "codex";
      const isExplicitTarget = Boolean(args.targetHarness && args.targetHarness !== "auto");
      const preferred = isExplicitTarget ? String(args.targetHarness) : autoPreferred;

      const ctxParts = [];
      if (args.contextHandle && String(args.contextHandle).trim()) {
        const resolved = await resolveHubMentionUri(String(args.contextHandle).trim(), {
          projectPath,
          projectName,
          registry,
          baseHome: BASE_HOME,
        });
        if (!resolved?.ok) {
          return {
            ok: false,
            error: resolved?.error || `Failed to resolve contextHandle: ${args.contextHandle}`,
          };
        }
        ctxParts.push(JSON.stringify(resolved, null, 2).slice(0, 10000));
      }
      if (args.contextText && String(args.contextText).trim()) {
        ctxParts.push(String(args.contextText).trim().slice(0, 10000));
      }
      const mergedContext = ctxParts.join("\n\n").slice(0, 14000);

      const res = await registry.runEphemeralSideQuestion(preferred, null, {
        prompt: question,
        contextText: mergedContext,
        cwd: projectPath,
        allowFallback: !isExplicitTarget,
      });
      return res;
    }

    case "hub_list_sessions": {
      const data = registry.loadAll({ maxSessionsPerHarness: 100 });
      let list = data.sessions || [];
      if (args.projectPath) {
        if (isStandaloneProjectContext(args.projectPath, BASE_HOME)) {
          list = list.filter((s) => !s.belongsToRealProject);
        } else {
          const targetRoot =
            resolveCanonicalProjectRoot(args.projectPath, BASE_HOME) || normalizePath(args.projectPath);
          list = list.filter(
            (s) =>
              s.belongsToRealProject !== false &&
              (resolveCanonicalProjectRoot(s.projectPath, BASE_HOME) || normalizePath(s.projectPath)) ===
                targetRoot
          );
        }
      } else if (args.projectName) {
        const targetName = String(args.projectName).trim().toLowerCase();
        list = list.filter(
          (s) =>
            s.belongsToRealProject !== false &&
            String(s.projectName || "").trim().toLowerCase() === targetName
        );
      }
      if (args.harness) list = list.filter((s) => s.harness === args.harness);
      if (args.activityState) list = list.filter((s) => s.activityState === args.activityState);
      const lim = Math.max(1, Math.min(100, Number(args.limit) || 25));
      return {
        ok: true,
        sessions: list.slice(0, lim).map((s) => ({
          id: s.id,
          harness: s.harness,
          title: s.title,
          projectId: s.projectId || "",
          projectName: s.projectName,
          projectPath: s.projectPath,
          belongsToRealProject: Boolean(s.belongsToRealProject),
          activityState: s.activityState,
          updatedAt: s.updatedAt,
          filesLabel: s.filesLabel,
          fileCount: (s.files || []).length,
        })),
      };
    }

    case "hub_read_peer_session": {
      const data = registry.loadAll({ maxSessionsPerHarness: 120 });
      const reqSid = String(args.sessionId || "").trim();
      const reqBare = reqSid.replace(/^orca-/, "");
      const hit = (data.sessions || []).find(
        (s) =>
          (s.id === reqSid || (reqBare && (s.id === reqBare || s.id === `orca-${reqBare}`))) &&
          (!args.harness || s.harness === args.harness)
      );
      if (!hit) return { ok: false, error: `Session not found: ${args.sessionId}` };
      const mon = buildLiveSessionOrchestration({
        session: hit,
        workspacePath: hit.projectPath || projectPath,
        baseHome: BASE_HOME,
      });
      return {
        ok: true,
        session: {
          id: hit.id,
          harness: hit.harness,
          title: hit.title,
          projectPath: hit.projectPath,
          activityState: hit.activityState,
          updatedAt: hit.updatedAt,
          telemetry: hit.telemetry,
        },
        focusGoal: mon?.focusGoal || "",
        checklist: mon?.checklist || [],
        timeline: (mon?.timeline || []).slice(-16),
        touchedFiles: mon?.touchedFiles || [],
      };
    }

    case "hub_resolve_mention":
      return resolveHubMentionUri(args.handle, {
        projectPath,
        projectName,
        registry,
        baseHome: BASE_HOME,
      });

    case "hub_read_project_memory": {
      const projSessions = projectMemorySessions(projectPath, projectName);
      const res = syncProjectSharedMemory({
        projectPath,
        projectName,
        projectSessions: projSessions,
        baseHome: BASE_HOME,
      });
      return {
        ok: true,
        memoryFile: res.memoryFile,
        canonicalRoot: res.canonicalRoot,
        markdown: fs.existsSync(res.memoryFile) ? fs.readFileSync(res.memoryFile, "utf8") : "",
      };
    }

    case "hub_write_project_memory": {
      const projSessions = projectMemorySessions(projectPath, projectName);
      let ev = null;
      if (args.note || args.intent) {
        ev = recordProjectCoordinationEvent(
          projectPath,
          {
            intent: args.intent || "continue",
            fromHarness: args.fromHarness || "",
            toHarness: args.toHarness || "",
            targetLabel: args.targetLabel || projectName,
            note: args.note || "",
          },
          { projectName, baseHome: BASE_HOME }
        );
      }
      const synced = syncProjectSharedMemory({
        appendPinnedNote: args.appendPinnedNote,
        projectPath,
        projectName,
        projectSessions: projSessions,
        baseHome: BASE_HOME,
      });
      return { ok: true, event: ev, memoryFile: synced.memoryFile };
    }

    case "hub_read_git_diff":
      return collectGitDiff({
        repoRoot: args.repoRoot || projectPath,
        filePaths: Array.isArray(args.filePaths) ? args.filePaths : [],
        maxChars: Number(args.maxChars) || 14000,
      });

    case "hub_manage_files":
      return _executeManageFilesTool(args, projectPath);

    /* ---- Task DAG ---- */
    case "hub_task_list": {
      const full = getProjectTaskBoard({ projectPath, projectName, includeCardVersion: true, baseHome: BASE_HOME });
      const pub = sharedBoard(full);
      return { ok: true, ...pub, version: full.version };
    }
    case "hub_task_propose_dag":
      try {
        return {
          ok: true,
          ...sharedBoard(proposeGoalTaskDag({
            projectPath,
            projectName,
            goal: args.goal,
            tasks: args.tasks,
            replaceExisting: Boolean(args.replaceExisting),
            baseHome: BASE_HOME,
          })),
        };
      } catch (err) {
        return { ok: false, code: err.code || undefined, error: err.message };
      }
    case "hub_task_upsert":
    case "hub_task_update_status":
    case "hub_task_delete": {
      const scope = {projectPath,projectName,baseHome:BASE_HOME,taskId:args.taskId};
      const result = name === "hub_task_upsert" ? upsertProjectTask({...scope,task:args}) :
        name === "hub_task_delete" ? deleteProjectTask(scope) : updateProjectTaskStatus({
          ...scope,
          status: args.status,
          assignee: args.assignee,
          resultSummary: args.resultSummary,
          artifactId: args.artifactId,
          ...(args.expectedStatus !== undefined ? { expectedStatus: args.expectedStatus } : {}),
          ...(args.expectedTaskVersion !== undefined ? { expectedTaskVersion: args.expectedTaskVersion } : {}),
          source: "mcp",
        });
      if (result.board) result.board = sharedBoard(result.board);
      if (result.task) result.task = result.board.tasks.find(t=>t.id === result.task.id);
      return result;
    }

    case "hub_squad_orchestrate":
      return _executeSquadOrchestrateTool(args, projectPath, projectName);

    default:
      return _executeStudioAndRoomTool(name, args, projectPath, projectName);
  }
}

/* ==========================================================================
 * MCP JSON-RPC 2.0 请求路由器与双模式（Newline / Content-Length）Stdio 传输层
 * ========================================================================== */

// 处理单条 MCP JSON-RPC 2.0 请求消息（支持 initialize、tools/list、tools/call 与资源读取）
async function handleMcpJsonRpcRequest(msg) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined;

  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { name, version },
        },
      };
    }

    if (method === "notifications/initialized" || isNotification) return null;
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };

    if (method === "tools/call") {
      const out = await executeMcpTool(params?.name, params?.arguments || {});
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: Boolean(out && out.ok === false),
        },
      };
    }

    if (method === "resources/list") {
      const { projectPath, projectName } = _resolveProject({});
      const arts = listStudioArtifacts({ projectPath, projectName, baseHome: BASE_HOME });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: arts.map((a) => ({
            uri: a.mentionUri,
            name: `[${a.kind.toUpperCase()}] ${a.title}`,
            mimeType: "application/json",
            description: `Shared Studio ${a.kind} deliverable (${a.id})`,
          })),
        },
      };
    }

    if (method === "resources/read") {
      const uri = params?.uri || "";
      const resolved = await resolveHubMentionUri(uri, { registry, baseHome: BASE_HOME });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(resolved, null, 2) }],
        },
      };
    }

    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } };
  }
}

// 启动 MCP Server 的标准输入输出事件循环（自动兼容换行分隔 JSON 与 LSP `Content-Length` 帧协议）
function startMcpStdioLoop() {
  const MAX_FRAME_BYTES = 16 * 1024 * 1024;
  const MAX_HEADER_BYTES = 16 * 1024;
  let framingMode = "newline";
  let rawBuf = Buffer.alloc(0);

  // 按客户端握手采用的换行分隔或 `Content-Length` 帧格式向 stdout 写回 JSON-RPC 响应
  const writeResponse = (resp) => {
    if (!resp) return;
    const json = JSON.stringify(resp);
    if (framingMode === "content-length") {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  // 异步执行解析出的单条 JSON-RPC 请求并将返回结果写出到传输流
  const dispatchParsed = (obj) => {
    Promise.resolve(handleMcpJsonRpcRequest(obj)).then(writeResponse).catch(() => {});
  };

  // 在 stdio 管道关闭或进程收到退出信号时释放注册表资源并干净退出
  const cleanup = () => {
    try {
      registry.dispose();
    } catch {}
  };
  process.stdin.once("end", cleanup);
  process.stdin.once("close", cleanup);

  process.stdin.on("data", (chunk) => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

    while (rawBuf.length > 0) {
      const headPreview = rawBuf.subarray(0, Math.min(96, rawBuf.length)).toString("utf8");
      if (/^[A-Za-z-]+:\s*/.test(headPreview) && !headPreview.trimStart().startsWith("{")) {
        framingMode = "content-length";
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) {
          if (rawBuf.length > MAX_HEADER_BYTES) {
            rawBuf = Buffer.alloc(0);
            writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP header exceeded 16KB limit" } });
          }
          return;
        }
        const headerBlock = rawBuf.subarray(0, sepIdx).toString("utf8");
        const m = headerBlock.match(/Content-Length:\s*(\d+)/i);
        const bodyLen = m ? Number(m[1]) : -1;
        if (!Number.isFinite(bodyLen) || bodyLen < 0 || bodyLen > MAX_FRAME_BYTES) {
          rawBuf = rawBuf.subarray(sepIdx + 4);
          writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid Content-Length header" } });
          continue;
        }
        const totalNeeded = sepIdx + 4 + bodyLen;
        if (rawBuf.length < totalNeeded) return;
        const bodyStr = rawBuf.subarray(sepIdx + 4, totalNeeded).toString("utf8");
        rawBuf = rawBuf.subarray(totalNeeded);
        try {
          dispatchParsed(JSON.parse(bodyStr));
        } catch {
          writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        continue;
      }

      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (rawBuf.length > MAX_FRAME_BYTES) {
          rawBuf = Buffer.alloc(0);
          writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP frame exceeded 16MB limit" } });
        }
        return;
      }
      const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
        writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP frame exceeded 16MB limit" } });
        continue;
      }
      try {
        dispatchParsed(JSON.parse(line));
      } catch {
        writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
    }
  });
}

if (require.main === module) {
  startMcpStdioLoop();
}

module.exports = {
  MCP_TOOLS,
  executeMcpTool,
  handleMcpJsonRpcRequest,
};
