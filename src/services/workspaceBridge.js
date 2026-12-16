/**
 * VS Code 编辑器、集成终端、跨模型接力与附件桥接服务
 * 负责在中间编辑区打开代码/阅读器/Git Diff、创建隔离 Worktree、同步 MCP 配置，以及把附件挂载到右侧聊天面板。
 */
"use strict";
const { setTimeout: delay } = require("node:timers/promises");

const { shellQuote, findBinary } = require("../core/cliProcesses");
const { windowsTerminalLaunch } = require("../core/windowsCliLaunch");

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { execFile } = require("node:child_process");
const vscode = require("vscode");
const { sendCodexHandoff, resolveUncertainHandoffInteractive } = require("./codexHandoff");
const { listUncertainHandoffs } = require("../core/handoffRouting");
const { querySqliteRows } = require("../core/sqlite");
const { SideChatSetup } = require("./sideChatSetup");
const { isTrustedLocalWorkspace, resolveResourceProject } = require("./workspaceProjects");
const {
  prepareAttachmentFiles,
  cleanupStagedAttachmentBatch,
  markStagedAttachmentReferenced,
  unmarkStagedAttachmentReferenced,
  pinStagedAttachmentPaths,
  unpinStagedAttachmentPaths,
  attachmentStamp,
  attachmentMention,
} = require("../core/attachmentFiles");
const { AttachmentPreviews } = require("./attachmentPreviews");
const { DEEP_READ_SESSION_TITLE, createPersistentSessionCoordinator } = require("../core/dedicatedChatSessions");
const {
  normalizePath,
  projectNameFromPath,
  ensureStandaloneWorkspaceDir,
  isTooBroadDir,
  isExistingFile,
} = require("../core/workspacePaths");
const { hasProjectPrefix, readProjectTopology } = require("../core/projectFolderStore");
const { parseAuxiliaryPanelHarness } = require("../core/sessionRecords");
const { isPaperDocumentPath } = require("../core/sessionFiles");
const { summarizeTokenTelemetry } = require("../core/tokenTelemetry");
const {
  findGitRoot,
  DEFAULT_SHARED_WORKTREE_PATHS,
  readGitFileAtRef,
  createIsolatedWorktree,
  enrichHubDataWithGit,
  invalidateGitCache,
} = require("../core/gitWorkspace");
const {
  INTENT_META,
  syncProjectSharedMemory,
  buildCollaborativeActionPayload,
  assignSessionToProject,
  isStandaloneProjectContext,
} = require("../core/projectMemory");
const {
  resolveCanonicalProjectRoot,
  resolveHubMentionUri,
} = require("../core/studioArtifacts");
const {
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  resolveConfigPaths,
} = require("../core/mcpSync");
const {
  HTML_BROWSER_VIEW_TYPE,
  MARKDOWN_PREVIEW_VIEW_TYPE,
  PDF_PREVIEW_VIEW_TYPE,
  GLOBAL_READER_ASSOCIATIONS,
  GLOBAL_MARKDOWN_READER_SETTINGS,
  classifyFileOpenMode,
} = require("../core/htmlPreviewServer");
const {
  CODEX_STEP_DELAY_MS,
  resolveHostIdeAppPid,
  planCodexTurnKeySteps,
  checkMacAccessibilityTrustedSync,
  runCodexTurnStepSequence,
} = require("../core/codexTurnStepper");

const { navigateCodexAxTurn } = require("../core/codexAccessibilityNavigation");

const GIT_DIFF_SCHEME = "harness-hub-git";
const SIDE_ANSWER_SCHEME = "harness-hub-side-answer";

// 统一读取插件配置项，避免在多个服务里重复写默认值模板
// Centralized reader for `harnessHub.*` settings so defaults stay in one place
function readHubConfig() {
  const cfg = vscode.workspace.getConfiguration("harnessHub");
  return {
    showWelcomeOnStartup: cfg.get("showWelcomeOnStartup", true),
    launchMode: cfg.get("launchMode", "auto"),
    customFeeds: cfg.get("customFeeds", []),
    maxSessionsPerHarness: cfg.get("maxSessionsPerHarness", 50),
    hideAutomatedReviews: cfg.get("hideAutomatedReviews", true),
    enabledHarnesses: cfg.get("enabledHarnesses", ["antigravity", "codex", "claude"]),
    worktreeSharedPaths: cfg.get("worktreeSharedPaths", DEFAULT_SHARED_WORKTREE_PATHS),
    autoPromptReload: cfg.get("autoPromptReload", true),
    autoReaderMode: cfg.get("autoReaderMode", true),
    takeOverPrimarySidebar: cfg.get("takeOverPrimarySidebar", true),
    autoMountStandaloneWorkspace: cfg.get("autoMountStandaloneWorkspace", true),
    sideChatTurnRail: cfg.get("sideChatTurnRail", true),
  };
}

// 先尝试既有绑定。若命中未确认防重锁则引导真实人工核验（核实已送按实绑定、核实未发解锁重试）；仅在确认尚未投递时请求选择旧线程或新建。
async function sendInteractiveCodexHandoff(services, request) {
  const initial = await sendCodexHandoff(services, { ...request, mode: "continue" });
  if (initial.code === "HANDOFF_UNCERTAIN_PENDING" && initial.actionId) {
    const resolved = await resolveUncertainHandoffInteractive({
      vscode,
      registry: services.registry,
      baseHome: services.baseHome,
      projectPath: request.projectPath,
      targetHarness: "codex",
      actionId: initial.actionId,
    });
    if (resolved.cancelled) return { ok: false, accepted: false, cancelled: true, actionId: initial.actionId };
    if (!resolved.resolved) return initial;
    if (resolved.outcome === "confirmed_sent") {
      return {
        ok: true,
        accepted: true,
        reused: true,
        resolvedManually: true,
        sessionId: resolved.sessionId,
        actionId: resolved.actionId,
        taskId: request.taskId || initial.taskId,
      };
    }
    return sendCodexHandoff(services, {
      ...request,
      taskId: request.taskId || initial.taskId,
      mode: "continue",
    });
  }
  if (initial.accepted !== false || request.targetSessionId ||
      !["HANDOFF_UNBOUND", "HANDOFF_AMBIGUOUS", "HANDOFF_TARGET_UNAVAILABLE"].includes(initial.code)) return initial;

  const candidates = initial.candidates || [];
  let choice = { mode: "auto" };
  if (candidates.length || initial.code !== "HANDOFF_UNBOUND") {
    choice = await vscode.window.showQuickPick([
      ...candidates.map(({ sessionId, title }) => ({
        label: title || sessionId, description: sessionId, mode: "continue", targetSessionId: sessionId,
      })),
      { label: "$(add) Start a new Codex conversation", mode: "new" },
    ], { title: "Choose the Codex conversation for this task", placeHolder: initial.error });
    if (!choice) return { ok: false, accepted: false, cancelled: true };
  }
  return sendCodexHandoff(services, {
    ...request, taskId: request.taskId || initial.taskId, mode: choice.mode, targetSessionId: choice.targetSessionId,
  });
}

// 远程、虚拟编辑器的 fsPath 可能和本地目录重名。旧版调用方仅传 fsPath。
function localResourcePath(uri) {
  if (!uri?.fsPath || (uri.scheme && uri.scheme !== "file")) return "";
  return normalizePath(uri.fsPath);
}

// 多根工作区优先当前文件所在的目录。没有活动文件时沿用工作区顺序，跳过独立对话挂载。
function resolveActiveProjectWorkspaceFolder(vscodeApi = vscode) {
  const workspace = vscodeApi?.workspace;
  if (workspace?.isTrusted === false || vscodeApi?.env?.remoteName || !Array.isArray(workspace?.workspaceFolders)) return "";
  const uri = vscodeApi.window?.activeTextEditor?.document?.uri;
  const file = localResourcePath(uri);
  if (uri?.scheme === "vscode-remote" || (file && isStandaloneProjectContext(path.dirname(file)))) return "";
  const selected = file && localResourcePath(workspace.getWorkspaceFolder?.(uri)?.uri);
  let first = "", closest = "";
  for (const folder of workspace.workspaceFolders) {
    const root = localResourcePath(folder?.uri);
    if (!root || isStandaloneProjectContext(root)) continue;
    if (root === selected) return root;
    if (!first) first = root;
    if (file && root.length > closest.length && hasProjectPrefix(file, root)) closest = root;
  }
  return closest || first;
}

// 命令面板和 Explorer 使用相同的磁盘身份校验。未保存的新文件只能沿用所属工作区。
function activeMemoryRoot(baseHome) {
  const uri = vscode.window.activeTextEditor?.document?.uri;
  const file = localResourcePath(uri);
  if (uri && (!file || isStandaloneProjectContext(path.dirname(file), baseHome))) return "";
  if (file && fs.existsSync(file)) return resolveResourceProject(file, baseHome)?.folder || "";
  const folder = resolveActiveProjectWorkspaceFolder(vscode);
  if (!folder || (file && !hasProjectPrefix(file, folder))) return "";
  return resolveResourceProject(folder, baseHome)?.folder || "";
}

let _cachedFallbackWsStorageDb = { wsUri: "", dbPath: "", checkedAt: 0 };
const _lastObservedAuxPanelByDb = new Map();

// 从插件的 globalStorage 目录向上反推 VS Code 的 User 配置根目录（用于定位 workspaceStorage）
function findVscodeUserDirFromGlobalStorage(globalStorageFsPath) {
  if (!globalStorageFsPath) return "";
  let cur = path.dirname(globalStorageFsPath);
  for (let depth = 0; depth < 6 && cur; depth++) {
    try {
      if (fs.existsSync(path.join(cur, "workspaceStorage"))) {
        return cur;
      }
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return path.dirname(path.dirname(globalStorageFsPath));
}

// 解析当前窗口对应的 `workspaceStorage/*/state.vscdb` 路径（兼容有项目目录的常规窗口与未打开文件夹的空白窗口）
function resolveEffectiveWorkspaceStateDb({
  storageDbPath = "",
  storageFsPath = "",
  globalStorageDbPath = "",
  globalStorageFsPath = "",
} = {}) {
  const directDb =
    storageDbPath || (storageFsPath ? path.join(path.dirname(storageFsPath), "state.vscdb") : "");
  if (directDb) return directDb;

  const globalSeed = globalStorageFsPath || globalStorageDbPath || "";
  if (!globalSeed) return "";
  const wsUri = vscode.workspace.workspaceFile?.toString() || vscode.workspace.workspaceFolders?.[0]?.uri?.toString() || "";

  const cacheKey = JSON.stringify([globalSeed, wsUri]);
  const now = Date.now();
  if (
    !wsUri || cacheKey !== _cachedFallbackWsStorageDb.wsUri ||
    now - _cachedFallbackWsStorageDb.checkedAt > 6000
  ) {
    let matchedDb = "";
    try {
      const userDir = findVscodeUserDirFromGlobalStorage(globalSeed);
      const wsRoot = userDir ? path.join(userDir, "workspaceStorage") : "";
      if (wsRoot && fs.existsSync(wsRoot)) {
        for (const dirName of fs.readdirSync(wsRoot)) {
          const wj = path.join(wsRoot, dirName, "workspace.json");
          const db = path.join(wsRoot, dirName, "state.vscdb");
          if (!fs.existsSync(db)) continue;
          const hasWj = fs.existsSync(wj);
          let isMatch = false;
          if (wsUri) {
            if (!hasWj) continue;
            const meta = JSON.parse(fs.readFileSync(wj, "utf8"));
            isMatch = meta?.folder === wsUri || meta?.workspace === wsUri;
          } else {
            // 空白窗口（No Folder Opened）在 `workspaceStorage/<数字时间戳>/` 下不生成 `workspace.json`
            isMatch = !hasWj;
          }
          if (!isMatch) continue;
          if (matchedDb) {
            matchedDb = "";
            break;
          }
          matchedDb = db;
        }
      }
    } catch {}
    _cachedFallbackWsStorageDb = { wsUri: cacheKey, dbPath: matchedDb, checkedAt: now };
  }
  return _cachedFallbackWsStorageDb.dbPath || directDb || "";
}

// 实时识别当前窗口右侧聊天栏正在显示哪家模型（通过 VS Code 的 `state.vscdb` 读取当前激活面板 ID）
function detectActiveSideChatHarness({ storageFsPath = "", globalStorageFsPath = "", fallback = "antigravity", lastSwitchAt = 0 } = {}) {
  const db = resolveEffectiveWorkspaceStateDb({ storageFsPath, globalStorageFsPath });
  const previous = fallback || "antigravity";
  if (!db || !fs.existsSync(db)) return previous;
  const rows = querySqliteRows(db,
    "SELECT value FROM ItemTable WHERE key = 'workbench.auxiliarybar.activepanelid'"
  );
  const harness = parseAuxiliaryPanelHarness(rows[0]?.value);
  const now = Date.now();
  let observed = _lastObservedAuxPanelByDb.get(db);
  if (!observed || observed.harness !== harness) {
    observed = { harness, changedAt: observed ? now : 0 };
    _lastObservedAuxPanelByDb.set(db, observed);
  }
  if (!harness) return previous;
  if (lastSwitchAt > 0 && harness !== previous &&
      (now - lastSwitchAt < 2800 || observed.changedAt < lastSwitchAt)) return previous;
  return harness;
}

class WorkspaceBridge {
  // 初始化工作区桥接服务：挂载持久精读协调器、复用终端池、轮次跳转游标与只读 Git Diff 虚拟文档提供器
  constructor(deepReadStore = null, globalState) {
    this.sideChatSetup = new SideChatSetup(vscode, globalState);
    // 共享全局「AI 情报精读」持久会话协调器，使情报流 Deep Read 与本地论文精读共用同一对话框
    this._deepReadCoord = createPersistentSessionCoordinator(deepReadStore, DEEP_READ_SESSION_TITLE);
    // 为每个 Harness 复用独立集成终端，避免反复弹出一堆终端标签
    this._terminals = new Set();
    // 防止多个监听器（如 VSIX 解压 + reload-signal.json）同一时刻触发双重重叠弹窗，并记住用户已点取消的同一批次指纹
    this._reloadPromptInFlight = false;
    this._dismissedReloadKeys = new Set();
    this._htmlBrowserProvider = null;
    this._turnJumpGenByHarness = new Map();
    this._activeJumpSessionByHarness = new Map();
    this._activeCodexStepKill = null;
    this._codexAxHintAt = 0;
    this._agyTurnJumpCmdsReady = false;
    this._agyTurnJumpReloadHinted = false;
    this._sideAnswers = new Map();
    this.attachmentPreviews = new AttachmentPreviews(vscode);
    this._disposables = [
      this.attachmentPreviews,
      vscode.workspace.registerTextDocumentContentProvider(SIDE_ANSWER_SCHEME, {
        provideTextDocumentContent: uri => this._sideAnswers.get(uri.toString()) || "",
      }),
      vscode.window.onDidCloseTerminal(closed => this._terminals.delete(closed)),
      // 注册轻量只读 Git 虚拟文档提供器，支持跨工作区/Worktree 在中栏一步对比 HEAD 改动
      // Virtual read-only Git ref provider enabling native cross-workspace Diff in the center pane
      vscode.workspace.registerTextDocumentContentProvider(GIT_DIFF_SCHEME, {
        // 按虚拟 URI 参数实时从指定 Git 引用（如 `HEAD`）读取历史文件内容供 Diff 编辑器对比
        provideTextDocumentContent(uri) {
          const params = new URLSearchParams(uri.query || "");
          const repoRoot = params.get("repo") || "";
          const relPath = params.get("rel") || "";
          const ref = params.get("ref") || "HEAD";
          if (!repoRoot || !relPath || ref === "EMPTY") return "";
          return readGitFileAtRef(repoRoot, relPath, ref);
        },
      }),
    ];
    if (vscode.workspace.onDidCloseTextDocument) {
      this._disposables.push(vscode.workspace.onDidCloseTextDocument(doc => {
        if (doc.uri.scheme === SIDE_ANSWER_SCHEME) this._sideAnswers.delete(doc.uri.toString());
      }));
    }
  }

  // 递增指定模型的轮次跳转代数锁，用于安全中断同一模型上未完成的旧步进而不干扰其他模型
  _bumpHarnessJumpGen(harness) {
    if (harness === "codex" && typeof this._activeCodexStepKill === "function") {
      const kill = this._activeCodexStepKill;
      this._activeCodexStepKill = null;
      try {
        kill();
      } catch {}
    }
    const next = (this._turnJumpGenByHarness.get(harness) || 0) + 1;
    this._turnJumpGenByHarness.set(harness, next);
    return next;
  }

  // 当右侧切换了活跃会话、新建了对话或删除了会话时，精准清空对应轮次游标并仅中断受影响的那条步进任务
  invalidateTurnCursor(harness = "", sessionId = "") {
    if (!harness) {
      for (const h of ["antigravity", "codex", "claude", ...this._turnJumpGenByHarness.keys()]) {
        this._bumpHarnessJumpGen(h);
      }
      this._activeJumpSessionByHarness.clear();
      return;
    }
    if (sessionId) {
      if (this._activeJumpSessionByHarness.get(harness) === sessionId) {
        this._bumpHarnessJumpGen(harness);
        this._activeJumpSessionByHarness.delete(harness);
      }
      return;
    }
    this._bumpHarnessJumpGen(harness);
    this._activeJumpSessionByHarness.delete(harness);
  }

  // 获取全局共享的「AI 情报精读」持久会话协调器
  getDeepReadCoordinator() {
    return this._deepReadCoord;
  }

  // 注入内置 HTML 本地预览编辑器实例，供外部浏览器打开时复用本地回环服务
  setHtmlBrowserProvider(provider) {
    this._htmlBrowserProvider = provider || null;
  }

  // 检测当前 VS Code 是否已安装 GitLens 扩展
  hasGitLens() {
    try {
      return Boolean(vscode.extensions.getExtension("eamodio.gitlens"));
    } catch {
      return false;
    }
  }

  // 检测当前 VS Code 是否已安装 PDF 预览扩展
  hasPdfPreviewExtension() {
    try {
      return Boolean(vscode.extensions.getExtension("tomoki1207.pdf"));
    } catch {
      return false;
    }
  }

  // 全局智能分流打开文件（所有对话 Session、项目树、中央看板与 Omni-Search 统一走此入口，不触碰右侧 Side Chat）：
  // - `.md` / `.markdown` / `.mdx` -> 自动进入 VS Code 渲染阅读模式（支持 KaTeX 公式与页内链接跳转）
  // - `.html` / `.htm` -> 自动进入内置本地回环浏览器模式（支持 fetch/ES Module/热刷新）
  // - `.pdf` -> 自动进入 PDF 阅读器模式
  // - 其余代码与配置文件 -> 标准代码文本编辑器（传入 `forceSource: true` 时可一键强制打开任意文档源码）
  // Unified global file opener across all sessions & views: Markdown -> Reader, HTML -> Browser Mode, PDF -> PDF Viewer, Code -> Code Editor.
  async openCodeFile(filePath, { forceSource = false } = {}) {
    if (!filePath || typeof filePath !== "string") return false;
    try {
      if (!fs.statSync(filePath).isFile()) return false;
    } catch {
      return false;
    }
    const uri = vscode.Uri.file(filePath);
    const useReader = !forceSource && readHubConfig().autoReaderMode !== false;

    if (forceSource) {
      try {
        await vscode.commands.executeCommand(
          "vscode.openWith",
          uri,
          "default",
          vscode.ViewColumn.One
        );
        return true;
      } catch {}
    }

    if (useReader) {
      const mode = classifyFileOpenMode(filePath);
      if (mode === "markdown") {
        try {
          await vscode.commands.executeCommand(
            "vscode.openWith",
            uri,
            MARKDOWN_PREVIEW_VIEW_TYPE,
            vscode.ViewColumn.One
          );
          return true;
        } catch {
          try {
            await vscode.commands.executeCommand("markdown.showPreview", uri);
            return true;
          } catch {}
        }
      } else if (mode === "html") {
        try {
          await vscode.commands.executeCommand(
            "vscode.openWith",
            uri,
            HTML_BROWSER_VIEW_TYPE,
            vscode.ViewColumn.One
          );
          return true;
        } catch {}
      } else if (mode === "pdf" && this.hasPdfPreviewExtension()) {
        try {
          await vscode.commands.executeCommand(
            "vscode.openWith",
            uri,
            PDF_PREVIEW_VIEW_TYPE,
            vscode.ViewColumn.One
          );
          return true;
        } catch {}
      }
    }

    try {
      await vscode.window.showTextDocument(uri, {
        viewColumn: vscode.ViewColumn.One,
        preview: true,
        preserveFocus: false,
      });
      return true;
    } catch {
      try {
        await vscode.commands.executeCommand("vscode.open", uri, {
          viewColumn: vscode.ViewColumn.One,
          preview: true,
          preserveFocus: false,
        });
        return true;
      } catch {
        return false;
      }
    }
  }

  // 在系统外部浏览器（Chrome / Safari）中通过本地回环 HTTP 服务打开指定 HTML 文件
  // Open an `.html` file in the OS system browser via our loopback HTTP preview server
  async openHtmlInExternalBrowser(filePath) {
    if (!filePath || typeof filePath !== "string" || !fs.existsSync(filePath)) return false;
    try {
      if (this._htmlBrowserProvider) {
        const url = await this._htmlBrowserProvider.getExternalBrowserUrl(filePath);
        if (url) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
          return true;
        }
      }
      await vscode.env.openExternal(vscode.Uri.file(filePath));
      return true;
    } catch {
      return false;
    }
  }

  // 启动时自检并补齐 VS Code 全局（以及存在局部覆盖的工作区）文档阅读模式关联：
  // 为什么还要检查当前工作区级 editorAssociations：VS Code 对对象型配置采用浅覆盖，若某个项目 `.vscode/settings.json`
  // 只写了 `*.md` 而漏写了 `*.html`，会把全局 `*.html` 浏览器关联遮蔽掉；此处无损合并即可彻底消除跨工作区差异。
  // Ensure global (and any partial workspace-level) `workbench.editorAssociations` & Markdown reader settings stay active everywhere.
  async ensureGlobalReaderModeConfigured() {
    if (readHubConfig().autoReaderMode === false) return;
    try {
      const wbCfg = vscode.workspace.getConfiguration("workbench");
      const inspected = wbCfg.inspect("editorAssociations") || {};
      const desired = { ...GLOBAL_READER_ASSOCIATIONS };
      if (!this.hasPdfPreviewExtension()) {
        delete desired["*.pdf"];
      }

      const globalCur =
        inspected.globalValue && typeof inspected.globalValue === "object"
          ? inspected.globalValue
          : {};
      let globalChanged = false;
      const globalNext = { ...globalCur };
      for (const [pat, viewType] of Object.entries(desired)) {
        if (globalNext[pat] !== viewType) {
          globalNext[pat] = viewType;
          globalChanged = true;
        }
      }
      if (globalChanged) {
        await wbCfg.update("editorAssociations", globalNext, vscode.ConfigurationTarget.Global);
      }

      // 若当前工作区 `.vscode/settings.json` 定义了局部的 editorAssociations，补齐缺失的 *.html / *.md 并修正旧版无效的 vscode.pdfPreview
      // Heal partial workspace-level `editorAssociations` so workspace `.vscode/settings.json` never shadows global HTML/MD associations
      if (inspected.workspaceValue && typeof inspected.workspaceValue === "object") {
        const wsNext = { ...inspected.workspaceValue };
        let wsChanged = false;
        for (const [pat, viewType] of Object.entries(desired)) {
          if (!wsNext[pat] || (pat === "*.pdf" && wsNext[pat] === "vscode.pdfPreview")) {
            wsNext[pat] = viewType;
            wsChanged = true;
          }
        }
        if (wsChanged) {
          await wbCfg.update(
            "editorAssociations",
            wsNext,
            vscode.ConfigurationTarget.Workspace
          );
        }
      }

      const rootCfg = vscode.workspace.getConfiguration();
      for (const [fullKey, val] of Object.entries(GLOBAL_MARKDOWN_READER_SETTINGS)) {
        const info = rootCfg.inspect(fullKey);
        if (info && info.globalValue === undefined) {
          await rootCfg.update(fullKey, val, vscode.ConfigurationTarget.Global);
        }
      }
    } catch {}
  }

  // 直接在中间代码主编辑区打开 Git Before/After Diff（跨工作区 & Worktree 均生效，不触碰右侧 Side Chat）
  // Open native Before/After Git Diff strictly in the center editor (works across workspaces & worktrees)
  async openFileDiff(filePath, { gitStatus = "", repoRoot = "" } = {}) {
    if (!filePath || typeof filePath !== "string") return false;
    const effectiveRoot = repoRoot || findGitRoot(filePath);
    if (!effectiveRoot) return this.openCodeFile(filePath);

    const relPath = path.relative(effectiveRoot, filePath).replace(/\\/g, "/");
    if (!relPath || relPath.startsWith("..")) return this.openCodeFile(filePath);

    const baseName = path.basename(filePath);
    // 构造指向指定仓库文件与 Git 版本引用的只读虚拟文档 URI
    const makeGitUri = (ref) => {
      const q = new URLSearchParams({
        repo: effectiveRoot,
        rel: relPath,
        ref,
        t: String(Date.now()),
      }).toString();
      return vscode.Uri.from({
        scheme: GIT_DIFF_SCHEME,
        path: `/${baseName}`,
        query: q,
      });
    };

    // 检查待对比的目标文件当前是否仍在工作区磁盘上存在（区分修改与已删除文件）
    const existsOnDisk = (() => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    })();

    // 已提交且工作区干净的文件：已装 GitLens 且属于当前工作区优先调用 GitLens 对比上一版，否则原生对比 HEAD~1
    // Clean committed files: prefer GitLens diffWithPrevious when in workspace, else diff HEAD~1 natively
    if (!gitStatus && existsOnDisk) {
      const inCurrentWs = (vscode.workspace.workspaceFolders || []).some((f) => {
        const wsPath = f.uri.fsPath;
        return filePath === wsPath || filePath.startsWith(wsPath + path.sep);
      });
      if (inCurrentWs && this.hasGitLens()) {
        await this.openCodeFile(filePath);
        try {
          await vscode.commands.executeCommand("gitlens.diffWithPrevious");
          return true;
        } catch {}
      }
      const leftUri = makeGitUri("HEAD~1");
      const rightUri = vscode.Uri.file(filePath);
      try {
        await vscode.commands.executeCommand(
          "vscode.diff",
          leftUri,
          rightUri,
          `${baseName} (HEAD~1 ↔ Working Tree)`,
          { viewColumn: vscode.ViewColumn.One, preview: true, preserveFocus: false }
        );
        return true;
      } catch {
        return this.openCodeFile(filePath);
      }
    }

    const leftRef = gitStatus === "U" || gitStatus === "A" ? "EMPTY" : "HEAD";
    const leftUri = makeGitUri(leftRef);
    const rightUri = existsOnDisk ? vscode.Uri.file(filePath) : makeGitUri("EMPTY");
    const diffTitle =
      gitStatus === "U" || gitStatus === "A"
        ? `${baseName} (Added)`
        : gitStatus === "D"
          ? `${baseName} (HEAD ↔ Deleted)`
          : `${baseName} (HEAD ↔ Working Tree)`;

    try {
      await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, diffTitle, {
        viewColumn: vscode.ViewColumn.One,
        preview: true,
        preserveFocus: false,
      });
      return true;
    } catch {
      return existsOnDisk ? this.openCodeFile(filePath) : false;
    }
  }

  // 在 GitLens（或 VS Code 内置 Timeline）中打开指定文件的完整历史演变
  // Open file revision history in GitLens (gracefully falling back to VS Code built-in Timeline)
  async openFileHistory(filePath) {
    if (!(await this.openCodeFile(filePath, { forceSource: true }))) return false;
    if (this.hasGitLens()) {
      for (const cmd of ["gitlens.showQuickFileHistory", "gitlens.showFileHistoryView"]) {
        try {
          await vscode.commands.executeCommand(cmd);
          return true;
        } catch {}
      }
    }
    try {
      await vscode.commands.executeCommand("timeline.focus");
      return true;
    } catch {
      return false;
    }
  }

  // 在当前窗口或新窗口中打开指定的 Worktree 或本地项目文件夹
  async openWorktreeFolder(folderPath, { newWindow = false } = {}) {
    if (!folderPath || typeof folderPath !== "string" || !fs.existsSync(folderPath)) return false;
    try {
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(folderPath), {
        forceNewWindow: Boolean(newWindow),
        forceReuseWindow: !newWindow,
      });
      return true;
    } catch {
      return false;
    }
  }

  // 一键交互式创建隔离 Git Worktree + 自动软链依赖 + 直接拉起选定模型开工
  // Interactive isolated Git Worktree spawner with zero-reinstall shared symlinks and instant agent launch
  async promptAndCreateWorktree(registry, { repoRoot = "", defaultHarness = "" } = {}) {
    if (!isTrustedLocalWorkspace(vscode)) {
      const error = "Select a trusted local workspace before creating a Git worktree.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }
    const activeDocPath = localResourcePath(vscode.window.activeTextEditor?.document?.uri);
    const wsPath = resolveActiveProjectWorkspaceFolder(vscode);
    const effectiveRoot = findGitRoot(repoRoot) || findGitRoot(activeDocPath) || findGitRoot(wsPath);

    if (!effectiveRoot) {
      vscode.window.showWarningMessage("Open or select a Git project first to create an isolated worktree.");
      return { ok: false };
    }

    let harnessId = defaultHarness;
    if (!harnessId) {
      const picks = registry.list().map((p) => ({
        label: p.name,
        description: p.flagshipModel,
        harnessId: p.id,
      }));
      const chosen = await vscode.window.showQuickPick(picks, {
        title: "New Isolated Worktree · Choose Agent",
        placeHolder: "Select which AI harness will work in this isolated branch",
      });
      if (!chosen) return { ok: false };
      harnessId = chosen.harnessId;
    }

    const sharedPaths = readHubConfig().worktreeSharedPaths;
    const slug = await vscode.window.showInputBox({
      title: `New Isolated Worktree (${registry.getLabel(harnessId)})`,
      prompt: sharedPaths.length ? `Changes to linked paths also affect the original folder · ${sharedPaths.join(", ")}` : "No linked dependencies",
      placeHolder: "Task or branch name, e.g. fix-auth-race or feat/caching",
    });
    if (slug === undefined) return { ok: false };

    const created = createIsolatedWorktree({
      repoRoot: effectiveRoot,
      taskSlug: slug || "task",
      harnessId,
      sharedPaths,
    });

    if (!created.ok) {
      vscode.window.showErrorMessage(`Worktree creation failed: ${created.error}`);
      return created;
    }

    const linkedNote =
      created.linkedDeps.length > 0 ? ` · Linked: ${created.linkedDeps.join(", ")}` : "";
    const launchChoice = await vscode.window.showQuickPick(
      [
        {
          label: `$(terminal) Start ${registry.getLabel(harnessId)} CLI Here (Keep Current Window)`,
          description: `${created.branch}${linkedNote}`,
          detail: created.worktreePath,
          action: "terminal",
        },
        {
          label: `$(empty-window) Open Worktree in New VS Code Window`,
          description: created.branch,
          detail: created.worktreePath,
          action: "newWindow",
        },
      ],
      {
        title: `Isolated Worktree Ready · ${created.branch}`,
        placeHolder: "Choose how to start working in the new worktree",
      }
    );

    if (launchChoice?.action === "terminal") {
      await registry.launch(harnessId, vscode, this, {
        mode: "terminal",
        projectPath: created.worktreePath,
      });
    } else if (launchChoice?.action === "newWindow") {
      await this.openWorktreeFolder(created.worktreePath, { newWindow: true });
    }

    vscode.window.setStatusBarMessage(
      `Created isolated worktree ${created.branch}${linkedNote}`,
      4500
    );
    return created;
  }

  // 先按登记目录确定记忆范围，再按项目 ID 选会话。已登记的子项目即使暂时为空也不能借用父项目。
  _collectProjectSessions(registry, projectPath, projectName = "", preloadedRawData = null, projectId = "") {
    const cfg = readHubConfig();
    const rawData = preloadedRawData ||
      registry.loadAll({ ...cfg, maxSessionsPerHarness: Math.max(80, cfg.maxSessionsPerHarness) });
    const gitData = enrichHubDataWithGit(rawData, { force: false });
    const baseHome = registry._baseHome;
    const root = resolveCanonicalProjectRoot(projectPath, baseHome) || normalizePath(projectPath);
    const real = gitData.projects.filter(p => !p.isVirtual);
    const atRoot = folder => folder && root.length === folder.length && hasProjectPrefix(root, folder);
    let matches = root
      ? real.filter(p => atRoot(p.path))
      : real.filter(p => !p.path && projectName && p.name === projectName);

    // 未登记且不在 Git 下的普通子目录才向上查找；已登记但被隐藏的目录仍是项目边界。
    if (!matches.length && root && root === normalizePath(projectPath) && !findGitRoot(root) &&
        !Object.values(readProjectTopology(baseHome).customProjects).some(entry => atRoot(entry?.path))) {
      const parents = real.filter(p => p.path && hasProjectPrefix(root, p.path));
      const longest = parents.reduce((length, p) => Math.max(length, p.path.length), 0);
      matches = parents.filter(p => p.path.length === longest);
    }
    if (projectId) matches = matches.filter(p => p.id === projectId);
    else if (matches.length > 1 && projectName) {
      const named = matches.filter(p => p.name === projectName);
      if (named.length === 1) matches = named;
    }
    if ((projectId && !matches.length) || matches.length > 1) {
      return { error: "Select the intended project in Agent Sessions before sharing memory." };
    }
    const [project] = matches;
    return {
      gitData,
      projectId: project?.id || "",
      canonicalRoot: project?.path || root,
      resolvedName: project?.name || projectName || projectNameFromPath(root) || "Project",
      projectSessions: (project?.sessions || []).filter(s =>
        s.belongsToRealProject !== false && (!s.projectId || s.projectId === project.id)),
    };
  }

  // 命令面板从文件所在目录开始查找。先取 Git 根会丢掉已登记的内层项目。
  async openProjectSharedMemory(registry, selection) {
    const { projectPath = "", projectName = "", projectId = "" } = selection || {};
    const trusted = isTrustedLocalWorkspace(vscode);
    const seedPath = selection ? projectPath : trusted && activeMemoryRoot(registry._baseHome);
    if (!trusted || (!selection && !seedPath)) {
      vscode.window.showWarningMessage("Select a trusted local project to open shared memory.");
      return { ok: false };
    }
    const scope = this._collectProjectSessions(registry, seedPath, projectName, null, projectId);
    if (scope.error) {
      vscode.window.showWarningMessage(scope.error);
      return { ok: false, error: scope.error };
    }
    const { canonicalRoot, resolvedName, projectSessions } = scope;
    const synced = syncProjectSharedMemory({
      projectPath: canonicalRoot || seedPath,
      projectName: seedPath ? resolvedName : projectName,
      projectSessions,
      baseHome: registry._baseHome,
    });
    await this.openCodeFile(synced.memoryFile);
    vscode.window.setStatusBarMessage(
      `Opened Shared Project Memory for ${resolvedName} (synced across Antigravity, Codex & Claude)`,
      4500
    );
    return synced;
  }

  // 在任意 Project、Session、代码文件或 Markdown 文档上发起任意模型的 Continue / Handoff / Branch / Analyze
  // Universal Project-first collaborative launcher for any Project, Session, Code File, or Markdown File
  async runCollaborativeAction(
    registry,
    {
      intent = "",
      targetHarness = "",
      targetKind = "",
      projectId = "",
      projectPath = "",
      projectName = "",
      sessionId = "",
      sourceHarness = "",
      taskId = "",
      targetSessionId = "",
      filePath = "",
      userNote = undefined,
      setActiveHarness = null,
      onCompleted = null,
    } = {}
  ) {
    if (!isTrustedLocalWorkspace(vscode)) {
      const error = "Select a trusted local workspace before starting a collaborative action.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }
    const cfg = readHubConfig();
    const cleanFile = normalizePath(filePath);
    const effectiveKind = targetKind || (sessionId ? "session" : isExistingFile(cleanFile) ? "file" : "project");

    const rawSnap = registry.loadAll({
      ...cfg,
      maxSessionsPerHarness: Math.max(80, cfg.maxSessionsPerHarness),
    });
    const preloadedSession =
      effectiveKind === "session" && sessionId
        ? rawSnap.sessions.find(
            (s) => s.id === sessionId && (!sourceHarness || s.harness === sourceHarness)
          ) || null
        : null;
    // 若操作对象是一条普通独立对话（不属于任何 Project），不要回退借用当前 VS Code 打开的无关工作区目录，防止串入别的项目记忆
    const isStandaloneSessionTarget = Boolean(
      effectiveKind === "session" && preloadedSession && !preloadedSession.belongsToRealProject
    );

    if (projectId && preloadedSession && projectId !== preloadedSession.projectId) {
      const error = "The session changed projects. Start again from the current project.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }
    if ((effectiveKind === "project" && projectName && !projectPath) ||
        (effectiveKind === "session" && !isStandaloneSessionTarget && !preloadedSession?.projectPath)) {
      const error = "Select a project folder before starting a collaborative action.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }

    // 先按磁盘位置定位文件，再用项目 ID 复核点击。过期侧栏和目录别名不能覆盖内层项目。
    const fileTarget = effectiveKind === "file";
    let seedPath = normalizePath(preloadedSession?.projectPath || projectPath);
    if (isStandaloneSessionTarget) seedPath = "";
    else if (fileTarget) {
      if (!isExistingFile(cleanFile)) {
        const error = "The file is unavailable. Select it again before collaborating.";
        vscode.window.showWarningMessage(error);
        return { ok: false, error };
      }
      seedPath = resolveResourceProject(cleanFile, registry._baseHome)?.folder || "";
    } else if (effectiveKind === "project" && !projectId) {
      const folder = seedPath || cleanFile || resolveActiveProjectWorkspaceFolder(vscode);
      seedPath = resolveResourceProject(folder, registry._baseHome)?.folder || "";
      if (!seedPath) {
        const error = "Select an available local project folder before collaborating.";
        vscode.window.showWarningMessage(error);
        return { ok: false, error };
      }
    }
    const collected = isStandaloneSessionTarget || (fileTarget && !seedPath && !projectId)
      ? {
          gitData: enrichHubDataWithGit(rawSnap, { force: false }),
          canonicalRoot: "",
          resolvedName: preloadedSession?.title || path.basename(cleanFile) || "Conversation",
          projectSessions: preloadedSession ? [preloadedSession] : [],
        }
      : this._collectProjectSessions(registry, seedPath, preloadedSession?.projectName || projectName,
          rawSnap, preloadedSession?.projectId || projectId);
    if (collected.error) {
      vscode.window.showWarningMessage(collected.error);
      return { ok: false, error: collected.error };
    }

    const { gitData, canonicalRoot, resolvedName, projectSessions } = collected;
    // 独立文件仍可使用所在目录作为工作环境，只有明确匹配的项目才能继承会话、写入共享记忆。
    const standalone = isStandaloneSessionTarget || !collected.projectId;

    const sourceSession =
      effectiveKind === "session" && sessionId
        ? gitData.sessions.find(
            (s) => s.id === sessionId && (!sourceHarness || s.harness === sourceHarness)
          ) || preloadedSession
        : null;

    const effectiveProjRoot = isStandaloneSessionTarget
      ? ""
      : canonicalRoot || normalizePath(sourceSession?.projectPath || "") || seedPath;
    const targetSubjectLabel =
      effectiveKind === "file" && cleanFile
        ? path.basename(cleanFile)
        : effectiveKind === "session" && sourceSession
          ? sourceSession.title
          : resolvedName;

    // 1. 选择协同动作模式（论文支持一键定向至固定「AI 情报精读」会话，不重复开新框）
    // 1. Pick collaborative intent if not pre-selected (surface persistent Paper Deep-Read first on paper files)
    const isPaperFile = effectiveKind === "file" && isPaperDocumentPath(cleanFile);
    let chosenIntent = intent;
    if (!chosenIntent) {
      const isMd = cleanFile && /\.mdx?$/i.test(cleanFile);
      const quickItems = [
        ...(isPaperFile
          ? [
              {
                label: "$(book) Deep Read Paper (Persistent Session)",
                description: `Route into single "${DEEP_READ_SESSION_TITLE}" session`,
                detail: `Deep-read "${targetSubjectLabel}" inside the persistent paper session without opening a new dialog`,
                intent: "deepRead",
              },
            ]
          : []),
        {
          label: "$(play) Continue Work",
          description: "Pick up seamlessly with Shared Project Memory",
          detail: isMd
            ? `Implement or expand "${targetSubjectLabel}" with an agent`
            : `Continue "${targetSubjectLabel}" using synced rules & peer session progress`,
          intent: "continue",
        },
        {
          label: "$(arrow-swap) Handoff to Collaborator Agent",
          description: "Cross-model relay (Context + Diff + Shared Memory)",
          detail: `Package decisions, touched files & diffs for "${targetSubjectLabel}" and relay to another model`,
          intent: "handoff",
        },
        {
          label: "$(git-branch) Branch in Isolated Worktree",
          description: "Work on a separate Git branch",
          detail: `Spawn isolated Git branch + symlinked deps while sharing "${resolvedName}" project memory`,
          intent: "branch",
        },
        {
          label: "$(sparkle) Analyze / Cross-Review",
          description: isPaperFile
            ? `Critique in "${DEEP_READ_SESSION_TITLE}" session`
            : isMd
              ? "Deep-read, critique & roadmap"
              : "Architecture, bug & trade-off audit",
          detail: isPaperFile
            ? `Analyze "${targetSubjectLabel}" inside the persistent paper session`
            : `Have any flagship model analyze "${targetSubjectLabel}" against project conventions`,
          intent: "analyze",
        },
      ];
      let pendingUncertain = [];
      if (effectiveProjRoot) {
        try {
          pendingUncertain = listUncertainHandoffs({ projectPath: effectiveProjRoot, baseHome: registry._baseHome });
        } catch {}
      }
      if (!standalone || pendingUncertain.length) quickItems.push(
        { label: "", kind: vscode.QuickPickItemKind.Separator },
        ...(pendingUncertain.length
          ? [
              {
                label: `$(warning) Verify Unconfirmed Handoff Delivery (${pendingUncertain.length})`,
                description: "Confirm sent & bind, or unlock retry",
                detail: "Manually verify pending Side Chat handoffs whose delivery outcome was uncertain",
                intent: "resolveUncertainHandoff",
              },
            ]
          : []),
        ...(!standalone
          ? [
              {
                label: "$(book) Open Project Shared Memory (SHARED_MEMORY.md)",
                description: resolvedName,
                detail: "View or pin permanent architecture notes shared across Antigravity, Codex & Claude Code",
                intent: "openMemory",
              },
            ]
          : [])
      );
      const intentPick = await vscode.window.showQuickPick(quickItems, {
        title: `Project: ${resolvedName} · ${targetSubjectLabel}`,
        placeHolder: "Choose how agents should collaborate on this target",
      });
      if (!intentPick) return { ok: false };
      if (intentPick.intent === "resolveUncertainHandoff") {
        const resolved = await resolveUncertainHandoffInteractive({
          vscode,
          registry,
          baseHome: registry._baseHome,
          projectPath: effectiveProjRoot,
        });
        if (resolved.resolved && resolved.outcome === "confirmed_sent") {
          vscode.window.setStatusBarMessage(`Confirmed handoff delivery and bound conversation ${resolved.sessionId}`, 4000);
        } else if (resolved.resolved && resolved.outcome === "confirmed_not_sent") {
          vscode.window.setStatusBarMessage("Confirmed handoff was not sent; duplicate-send lock cleared for explicit retry", 4000);
        } else if (resolved.error) {
          vscode.window.showWarningMessage(resolved.error);
        }
        return resolved;
      }
      if (intentPick.intent === "openMemory") {
        const opened = await this.openProjectSharedMemory(registry, {
          projectId: collected.projectId,
          projectPath: effectiveProjRoot,
          projectName: resolvedName,
        });
        return opened?.ok === false ? opened : { ok: true, openedMemory: true };
      }
      chosenIntent = intentPick.intent;
    }

    // 侧栏已经选好助手。命令面板等其他入口只需要选一次，具体模型由接收方决定。
    const agents = registry.list(cfg.enabledHarnesses);
    let chosenHarness = targetHarness;
    if (!chosenHarness) {
      const picks = agents.map(({ id, name }) => ({
        label: name,
        description: sourceSession?.harness === id ? "Current agent" : "",
        id,
      }));
      if (sourceSession) {
        const preferOther = chosenIntent === "handoff" || chosenIntent === "analyze";
        const rank = p => (p.id === sourceSession.harness) === preferOther ? 1 : 0;
        picks.sort((a, b) => rank(a) - rank(b));
      }
      const pick = await vscode.window.showQuickPick(picks, {
        title: `${INTENT_META[chosenIntent]?.label || "Collaborate"} · Choose Agent`,
        placeHolder: `Choose an agent for "${targetSubjectLabel}"`,
      });
      if (!pick) return { ok: false };
      chosenHarness = pick.id;
    }
    const fail = error => {
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    };
    if (!agents.some(agent => agent.id === chosenHarness)) return fail("This agent is no longer enabled.");

    const harnessLabel = registry.getLabel(chosenHarness);
    const routeToPersistentDeepRead =
      chosenIntent === "deepRead" || (chosenIntent === "analyze" && isPaperFile);
    let directiveNote = userNote;
    if (directiveNote === undefined) {
      const action = chosenIntent === "branch" ? "create the worktree and start" : "send";
      const context = routeToPersistentDeepRead ? "paper context" :
        standalone ? "session or file context" : "project context and shared memory";
      directiveNote = await vscode.window.showInputBox({
        title: `${INTENT_META[chosenIntent]?.label || "Collaborate"} → ${harnessLabel} · ${targetSubjectLabel}`,
        prompt: `Includes ${context}. Enter to ${action} · Esc to cancel`,
        placeHolder: "Add instructions (optional)",
      });
      if (directiveNote === undefined) return { ok: false };
      // 输入期间可能切换信任或关闭了助手，必须在创建工作树和发送之前复核。
      if (!isTrustedLocalWorkspace(vscode) ||
          !registry.list(readHubConfig().enabledHarnesses).some(agent => agent.id === chosenHarness)) {
        return fail("Workspace or agent settings changed. Reopen the menu to continue.");
      }
    }

    // 工作树只能从选中对象自己的仓库创建，找不到时不能回退到普通聊天。
    let worktreePath = "";
    let branchName = "";
    if (chosenIntent === "branch") {
      const gitRoot = findGitRoot(effectiveProjRoot || (sourceSession ? sourceSession.projectPath : cleanFile));
      if (!gitRoot) return fail("No Git repository for this target. No session was started.");
      const wtRes = createIsolatedWorktree({
        repoRoot: gitRoot,
        taskSlug: directiveNote.trim() || targetSubjectLabel || "branch",
        harnessId: chosenHarness,
        sharedPaths: cfg.worktreeSharedPaths,
        baseHome: registry._baseHome,
      });
      if (wtRes.ok) {
        worktreePath = wtRes.worktreePath;
        branchName = wtRes.branch;
        invalidateGitCache();
      } else {
        vscode.window.showWarningMessage(
          `Could not create Git worktree (${wtRes.error}). No session was started.`
        );
        return wtRes;
      }
    }

    if (typeof setActiveHarness === "function") {
      setActiveHarness(chosenHarness);
    }

    // 在右下角进度提示下调用目标模型 Provider 发送提示词，并在新建项目会话后自动绑定工程归属
    const executeSend = () =>
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `${harnessLabel} · ${INTENT_META[chosenIntent]?.label || "Starting"} on "${targetSubjectLabel.slice(0, 30)}"…`,
          cancellable: false,
        },
        async () => {
          const payload = await buildCollaborativeActionPayload({
            baseHome: registry._baseHome,
            intent: chosenIntent,
            targetKind: effectiveKind,
            projectPath: routeToPersistentDeepRead ? "" : effectiveProjRoot,
            projectName: resolvedName,
            projectSessions,
            sourceSession,
            targetFilePath: cleanFile,
            targetHarness: chosenHarness,
            branchName,
            worktreePath,
            userNote: directiveNote,
            skipProjectMemoryWrite: standalone || routeToPersistentDeepRead,
          });

          // 论文精读统一定向至固定「AI 情报精读」持久会话；同厂商 Continue Work 直接续聊源会话，绝不重复新开对话框
          const reuseSessionId = routeToPersistentDeepRead
            ? this._deepReadCoord.resolveSessionId(registry, chosenHarness)
            : chosenIntent === "continue" && sourceSession && sourceSession.harness === chosenHarness
              ? sourceSession.id
              : "";

          // 当用户在某个真实 Project（或项目内会话/文件）上显式发起跨模型接力（Handoff / Continue / 新建项目会话）时，
          // 自动把新建出的会话登记到该项目名下，让跨模型接力真正落在同一个 Project 里共享记忆，而普通聊天不受影响。
          const shouldBindToProject = Boolean(
            !routeToPersistentDeepRead && !standalone && effectiveProjRoot &&
              !isTooBroadDir(effectiveProjRoot, registry._baseHome)
          );
          // 将从项目入口新发起的对话 ID 自动登记绑定到该 Project 名下，防止落入独立聊天
          const bindProjectIfNeeded = (sid) => {
            if (!shouldBindToProject || !sid || sid === reuseSessionId) return;
            try {
              assignSessionToProject({
                harness: chosenHarness,
                sessionId: sid,
                projectPath: effectiveProjRoot,
                projectName: resolvedName,
                onlyIfUnassigned: true,
                baseHome: registry._baseHome,
              });
            } catch {}
          };

          const launchProjectPath = routeToPersistentDeepRead
            ? ""
            : isStandaloneSessionTarget && !worktreePath
              ? reuseSessionId && sourceSession?.projectPath
                ? sourceSession.projectPath
                : ""
              : payload.effectiveProjectPath;

          if (chosenHarness === "codex" && ["continue", "handoff"].includes(chosenIntent) &&
              ["auto", "extension"].includes(cfg.launchMode)) {
            const sourceId = sourceSession?.id || sessionId;
            const sourceAgent = sourceSession?.harness || sourceHarness;
            const nativeSource = sourceAgent === "codex" && sourceId
              ? registry.get("codex").findHandoffThread(sourceId) : null;
            const routeProject = nativeSource?.projectPath || (isStandaloneSessionTarget
              ? normalizePath(preloadedSession?.projectPath) || ensureStandaloneWorkspaceDir()
              : normalizePath(preloadedSession?.projectPath) || seedPath || launchProjectPath);
            const res = await sendInteractiveCodexHandoff({ registry, vscode, bridge: this }, {
              projectPath: routeProject, prompt: payload.prompt, taskId,
              sourceHarness: sourceAgent, sourceSessionId: sourceId,
              targetSessionId: targetSessionId || (chosenIntent === "continue" && sourceAgent === "codex" ? sourceId : ""),
            });
            if (res.cancelled) return res;
            if (res.accepted === true) {
              if (res.reused === false) bindProjectIfNeeded(res.sessionId);
              registry.invalidateAll();
              if (typeof onCompleted === "function") onCompleted();
              vscode.window.setStatusBarMessage(`Codex: turn accepted in conversation ${res.sessionId}`, 4500);
              if (res.warning) vscode.window.showWarningMessage(res.warning);
            } else {
              vscode.window.showWarningMessage(res.error || "Codex did not confirm the handoff.");
            }
            return res;
          }

          const sendRes = await registry.sendPrompt(chosenHarness, vscode, this, {
            prompt: payload.prompt,
            title: payload.sessionTitle,
            sessionId: reuseSessionId,
            sessionTitle: routeToPersistentDeepRead ? DEEP_READ_SESSION_TITLE : payload.sessionTitle,
            deepReadTitle: routeToPersistentDeepRead ? DEEP_READ_SESSION_TITLE : "",
            allowWorkspaceWrite: payload.allowWorkspaceWrite,
            mode: cfg.launchMode,
            projectPath: launchProjectPath,
            onSessionCreated: (createdId) => {
              if (routeToPersistentDeepRead && createdId) {
                this._deepReadCoord.saveSessionId(chosenHarness, createdId);
              }
              bindProjectIfNeeded(createdId);
              registry.invalidateAll();
              if (typeof onCompleted === "function") onCompleted();
            },
          });

          if (sendRes?.ok) {
            if (routeToPersistentDeepRead && sendRes.sessionId) {
              this._deepReadCoord.saveSessionId(chosenHarness, sendRes.sessionId);
            }
            if (!sendRes.reused) bindProjectIfNeeded(sendRes.sessionId);
            registry.invalidateAll();
            if (typeof onCompleted === "function") onCompleted();
            const wtBadge = branchName ? ` in ⎇ ${branchName}` : "";
            vscode.window.setStatusBarMessage(
              `${harnessLabel}: ${reuseSessionId ? "continued in" : "started"} "${payload.sessionTitle}"${wtBadge}`,
              4500
            );
          } else {
            vscode.window.showWarningMessage(
              sendRes?.error || `Failed to launch ${harnessLabel} (context prompt copied to clipboard)`
            );
          }
          return sendRes;
        }
      );

    return routeToPersistentDeepRead
      ? this._deepReadCoord.enqueue(chosenHarness, executeSend)
      : executeSend();
  }

  // 解析用户输入的单行命令或 HTTP URL 为标准 MCP Server 描述对象
  // Parse a command line or HTTP(S) URL into a normalized MCP server descriptor
  _parseMcpEndpointInput(name, rawEndpoint) {
    const trimmed = String(rawEndpoint || "").trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) {
      return { name, transport: "http", url: trimmed, command: "", args: [], env: {} };
    }
    const tokens = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (quote) {
        if (ch === quote) quote = "";
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) {
          tokens.push(cur);
          cur = "";
        }
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    if (tokens.length === 0) return null;
    return {
      name,
      transport: "stdio",
      command: tokens[0],
      args: tokens.slice(1),
      url: "",
      env: {},
    };
  }

  // MCP Servers 与全局规则（AGENTS.md / CLAUDE.md）一处配置、三家同步中心
  // Interactive hub to add/sync MCP servers and global rules across Antigravity, Codex, and Claude Code
  async showMcpAndRulesSyncMenu() {
    if (!isTrustedLocalWorkspace(vscode)) {
      const error = "Select a trusted local workspace before syncing MCP servers or global rules.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }
    const { servers } = discoverMcpCatalog();
    const partialCount = servers.filter((s) => s.presentIn.length < 3).length;

    const actionPick = await vscode.window.showQuickPick(
      [
        {
          label: "$(sync) Sync Existing MCP Servers Across Harnesses",
          description: `${servers.length} detected (${partialCount} not yet in all 3)`,
          detail: "Merge portable MCP servers across Antigravity, Codex, and Claude Code with automatic .bak backups",
          action: "syncExisting",
        },
        {
          label: "$(add) Add New MCP Server Once → All 3 Harnesses",
          description: "Stdio command or HTTP /mcp URL",
          detail: "Configure an MCP server once and write it to mcp_config.json, config.toml, and ~/.claude.json",
          action: "addNew",
        },
        {
          label: "$(book) Edit Shared Global Rules (AGENTS.md / CLAUDE.md)",
          description: "Auto-syncs on save (⌘S)",
          detail: "Opens ~/.multi-harness-hub/AGENTS.md — saving propagates to Antigravity, Codex & Claude Code",
          action: "editRules",
        },
        {
          label: "$(cloud-upload) Sync Shared Global Rules Now",
          description: "~/.gemini/config/AGENTS.md · ~/.codex/AGENTS.md · ~/.claude/CLAUDE.md",
          action: "syncRulesNow",
        },
      ],
      {
        title: "MCP Servers & Global Rules Sync",
        placeHolder: "Configure once, keep Antigravity, Codex, and Claude Code in sync",
      }
    );
    if (!actionPick) return;

    if (actionPick.action === "syncExisting") {
      if (servers.length === 0) {
        vscode.window.showInformationMessage(
          "No custom MCP servers detected yet. Choose 'Add New MCP Server Once' to add one."
        );
        return;
      }
      // 生成标识某个 MCP 服务在三家模型中各自已启用或缺失状态的短徽标文本
      const badgeFor = (s) =>
        ["antigravity", "codex", "claude"]
          .map((h) => {
            const short = h === "antigravity" ? "AGY" : h === "codex" ? "Codex" : "Claude";
            return `${short} ${s.presentIn.includes(h) ? "✓" : "✗"}`;
          })
          .join(" · ");

      const chosen = await vscode.window.showQuickPick(
        servers.map((s) => ({
          label: s.name,
          description: badgeFor(s),
          detail:
            s.transport === "http"
              ? `HTTP · ${s.url}`
              : `Stdio · ${s.command} ${(s.args || []).join(" ")}${s.envCount ? ` (${s.envCount} env)` : ""}`,
          picked: s.presentIn.length < 3,
          server: s,
        })),
        {
          canPickMany: true,
          title: "Select MCP Servers to Sync to All 3 Harnesses",
          placeHolder: "Servers missing in at least one harness are pre-selected",
        }
      );
      if (!chosen || chosen.length === 0) return;

      const res = syncMcpServers({
        servers: chosen.map((c) => c.server),
        targetHarnesses: ["antigravity", "codex", "claude"],
      });
      if (res.ok) {
        vscode.window.setStatusBarMessage(
          `Synced ${res.serverCount} MCP server(s) to ${res.syncedHarnesses.join(", ")}`,
          4500
        );
        await this.promptReloadWindow(
          `Synced ${res.serverCount} MCP server(s) across ${res.syncedHarnesses.join(", ")}.`
        );
      }
      if (res.errors?.length) {
        vscode.window.showWarningMessage(`MCP sync warnings: ${res.errors.join("; ")}`);
      }
      return;
    }

    if (actionPick.action === "addNew") {
      const name = await vscode.window.showInputBox({
        title: "Add MCP Server (1/2) · Server Name",
        placeHolder: "e.g. context7, filesystem, postgres",
        validateInput: (v) =>
          /^[A-Za-z0-9._-]+$/.test(String(v || "").trim())
            ? null
            : "Use letters, numbers, hyphens, underscores, or dots",
      });
      if (!name) return;

      const endpoint = await vscode.window.showInputBox({
        title: `Add MCP Server (2/2) · Command or HTTP URL for '${name.trim()}'`,
        placeHolder: "e.g. npx -y @upstash/context7-mcp   or   https://mcp.example.com/mcp",
      });
      if (!endpoint) return;

      const parsed = this._parseMcpEndpointInput(name.trim(), endpoint);
      if (!parsed) {
        vscode.window.showWarningMessage("Invalid MCP command or URL.");
        return;
      }

      const res = syncMcpServers({
        servers: [parsed],
        targetHarnesses: ["antigravity", "codex", "claude"],
      });
      if (res.ok) {
        vscode.window.setStatusBarMessage(
          `Added '${parsed.name}' across ${res.syncedHarnesses.join(", ")}`,
          4500
        );
        await this.promptReloadWindow(
          `Added MCP server '${parsed.name}' across ${res.syncedHarnesses.join(", ")}.`
        );
      } else {
        vscode.window.showErrorMessage(res.errors?.join("; ") || "Failed to write MCP configs");
      }
      return;
    }

    if (actionPick.action === "editRules") {
      const sharedPath = ensureSharedGlobalRulesFile();
      await this.openCodeFile(sharedPath, { forceSource: true });
      vscode.window.setStatusBarMessage(
        "Edit & save (⌘S) to sync rules across Antigravity, Codex & Claude Code",
        4500
      );
      return;
    }

    if (actionPick.action === "syncRulesNow") {
      const sharedPath = ensureSharedGlobalRulesFile();
      const res = syncGlobalRulesToHarnesses({ sourceFile: sharedPath });
      if (res.ok) {
        vscode.window.setStatusBarMessage(
          `Synced global rules to ${res.syncedHarnesses.join(", ")}`,
          4500
        );
        await this.promptReloadWindow(
          `Synced shared global rules (AGENTS.md / CLAUDE.md) across ${res.syncedHarnesses.join(", ")}.`
        );
      } else {
        vscode.window.showWarningMessage(res.error || "Failed to sync global rules");
      }
    }
  }

  // 在当前 VS Code 窗口中直接切换打开指定的本地项目目录
  async openProjectFolder(folderPath) {
    return this.openWorktreeFolder(folderPath, { newWindow: false });
  }

  // 在本机任意目录（即便不在当前 VS Code 工作区内）一键唤起定位到该路径的集成终端，实现跨全盘目录的全局终端管控
  // Open a VS Code integrated terminal directly cd'd into any directory on the machine (even outside current workspace)
  openIntegratedTerminalAt(targetPath, label = "") {
    if (!targetPath || typeof targetPath !== "string") return false;
    let cwd = targetPath;
    try {
      const st = fs.statSync(targetPath);
      if (!st.isDirectory()) cwd = path.dirname(targetPath);
    } catch {
      return false;
    }
    const termName = label || `Shell · ${path.basename(cwd) || cwd}`;
    const terminal = vscode.window.createTerminal({ name: termName, cwd });
    terminal.show(false);
    return true;
  }

  // 在 VS Code 集成终端里启动/恢复各家官方 CLI，无缝兼容纯命令行与混用用户
  // Launch or resume vendor CLI inside a dedicated VS Code terminal for CLI/hybrid workflows
  async runInHarnessTerminal({ harnessId, title, command, cwd }) {
    if (!Array.isArray(command) || !command.length) return false;
    const [file, ...args] = command;
    let launch;
    try {
      launch = process.platform === "win32" ? windowsTerminalLaunch(file, args, harnessId, findBinary) :
        { command: command.map(shellQuote).join(" ") };
    } catch (error) {
      vscode.window.showWarningMessage(error.message);
      return false;
    }
    let validCwd = cwd;
    if (!validCwd || !fs.statSync(validCwd, { throwIfNoEntry: false })?.isDirectory()) {
      const fallback = ensureStandaloneWorkspaceDir();
      validCwd = fs.statSync(fallback, { throwIfNoEntry: false })?.isDirectory() ? fallback : undefined;
    }

    // 直接按终端实例跟踪，同时打开的同名会话各自保留关闭句柄。
    const terminal = vscode.window.createTerminal({
      name: title || `${harnessId} CLI`,
      cwd: validCwd,
      env: launch.env,
    });
    this._terminals.add(terminal);
    terminal.show(false);
    terminal.sendText(launch.command, true);
    return true;
  }

  // 唤起官方桌面客户端（macOS / Linux / Windows）
  // Launch an external vendor Desktop application as fallback or explicit action
  openDesktopApp(appPath) {
    if (!appPath || !fs.existsSync(appPath)) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        execFile("open", ["-a", appPath], (err) => resolve(!err));
      } else {
        execFile(appPath, [], (err) => resolve(!err));
      }
    });
  }

  // 内置环境体检与一键配置向导（含本地 Token 统计、MCP 同步与孤儿清理入口）
  // Built-in environment check, local token telemetry, MCP sync, and orphan cleanup wizard
  async showSetupWizard(registry, { sessions = [], onCleanOrphans = null } = {}) {
    const caps = registry.detectAllCapabilities(vscode);
    const cfg = vscode.workspace.getConfiguration("harnessHub");
    const currentMode = cfg.get("launchMode", "auto");
    const tok = summarizeTokenTelemetry(sessions);

    const modeLabels = {
      auto: "Auto (Side Chat extension first, fallback to CLI terminal)",
      extension: "Extension (Right Side Chat)",
      terminal: "Terminal CLI (agy / codex / claude)",
      desktop: "Desktop App",
    };

    const items = [
      { label: "Environment & Diagnostics", kind: vscode.QuickPickItemKind.Separator },
    ];
    for (const p of registry.list()) {
      const c = caps[p.id] || {};
      const badges = [
        c.hasExtension ? "Extension ✓" : "Extension ✗",
        c.hasCli ? "CLI ✓" : "CLI ✗",
        c.hasDesktopApp ? "Desktop ✓" : "Desktop ✗",
      ].join("  ·  ");
      items.push({
        label: `$(hubot) ${p.name}`,
        description: badges,
        detail: c.cliPath ? `CLI: ${c.cliPath}` : `Extension: ${p.extensionId}`,
        action: "noop",
      });
    }

    const hasGl = this.hasGitLens();
    const hasVib = Boolean(vscode.extensions.getExtension("illixion.vscode-vibrancy-continued"));
    const macAxTrusted =
      process.platform === "darwin" ? checkMacAccessibilityTrustedSync() : true;
    items.push(
      {
        label: "$(pulse) Local Token Telemetry",
        description: `Today: ${tok.todayLabel}  ·  7d: ${tok.weekLabel}  ·  Loaded total: ${tok.totalLabel}`,
        detail: "100% local read from SQLite & JSONL logs (zero external quota probing)",
        action: "noop",
      },
      {
        label: "$(git-branch) Git & GitLens Integration",
        description: hasGl ? "GitLens ✓ · Native Diff & Worktree ✓" : "Native Diff & Worktree ✓",
        detail: "Supports M/A/U badges, cross-workspace Diff, isolated worktree spawner, and AI Review",
        action: "noop",
      },
      ...(process.platform === "darwin"
        ? [
            {
              label: "$(shield) macOS Accessibility Permission (Codex Turn Jump)",
              description: macAxTrusted
                ? "Trusted ✓ · 1-Click Codex Turn Rail Active"
                : "Not Granted · Click to Open Privacy & Security -> Accessibility",
              detail:
                "Required by macOS for 1-click in-place turn stepping (⌥↑ / ⌥↓) inside Codex Side Chat",
              action: "openAccessibility",
            },
          ]
        : []),
      { label: "Configuration", kind: vscode.QuickPickItemKind.Separator },
      {
        label: "$(sync) Sync MCP Servers & Global Rules...",
        description: "Antigravity · Codex · Claude Code",
        action: "mcpSync",
      },
      {
        label: "$(settings-gear) Switch Default Launch Mode",
        description: `Current: ${currentMode}`,
        detail: modeLabels[currentMode] || currentMode,
        action: "launchMode",
      },
      {
        label: "$(sparkle) Enable / Repair Liquid Glass Frosted Theme",
        description: this.sideChatSetup.glassActive ? "Liquid Glass loaded" :
          hasVib ? "Vibrancy installed · check setup or restart VS Code" : "Install Vibrancy + Liquid Glass CSS",
        detail: "Auto-configures Glacial Light / Smoked Obsidian Dark themes, glass.css & checks macOS App Management permission",
        action: "enableGlass",
      },
      ...this.sideChatSetup.inspectEnvironment(),
      {
        label: "$(sliders) Open Multi-Harness Hub Settings",
        description: "Configure custom feeds, shared worktree paths, and limits",
        action: "openSettings",
      },
      { label: "Maintenance", kind: vscode.QuickPickItemKind.Separator },
      {
        label: "$(refresh) Refresh All Sessions & Git Status",
        description: "Reload SQLite, JSONL & working-tree state",
        action: "refreshAll",
      },
      {
        label: "$(trash) Clean Orphaned Projects & Sessions...",
        description: "Remove stale records whose local folders were deleted",
        action: "cleanOrphans",
      }
    );

    const picked = await vscode.window.showQuickPick(items, {
      title: "Multi-Harness Hub · Advanced Settings",
      placeHolder: "Inspect environment, adjust configuration, or run maintenance",
    });
    if (!picked) return;

    if (picked.action === "claudeLook") return this.sideChatSetup.offerClaudeLook(true);
    if (picked.action === "enableGlass") {
      await vscode.commands.executeCommand("harnessHub.enableLiquidGlass");
      return;
    }

    if (picked.action === "openAccessibility") {
      await vscode.env.openExternal(
        vscode.Uri.parse(
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        )
      );
      return;
    }

    if (picked.action === "mcpSync") {
      await this.showMcpAndRulesSyncMenu();
      return;
    }

    if (picked.action === "refreshAll") {
      await vscode.commands.executeCommand("harnessHub.refreshSessions");
      return;
    }

    if (picked.action === "cleanOrphans" && typeof onCleanOrphans === "function") {
      await onCleanOrphans();
      return;
    }

    if (picked.action === "openSettings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "harnessHub");
      return;
    }

    if (picked.action === "launchMode") {
      const modePick = await vscode.window.showQuickPick(
        Object.entries(modeLabels).map(([id, desc]) => ({
          label: id === currentMode ? `$(check) ${id}` : id,
          description: desc,
          mode: id,
        })),
        { title: "Select Default Launch Mode" }
      );
      if (modePick && modePick.mode !== currentMode) {
        await cfg.update("launchMode", modePick.mode, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Default launch mode set to: ${modePick.mode}`, 3500);
        await this.promptReloadWindow(`Default launch mode updated to '${modePick.mode}'.`);
      }
    }
  }

  // 统一弹出居中模态「Reload Window」确认弹窗：
  // 为什么采用 modal 居中弹窗而非右下角普通通知：VS Code 开启勿扰模式或右侧展开 Side Chat 时，右下角轻提示极易被折叠或遮挡；
  // 模态确认框保证 100% 醒目弹出且不阻塞后台对话流，点击一次（或回车）即可无损重载窗口生效，按 Esc 则安静推迟。
  // Show a guaranteed-visible modal Reload Window prompt (never swallowed by Do Not Disturb, non-destructive to active work until confirmed).
  async promptReloadWindow(
    reason = "Multi-Harness Hub configuration or extension package was updated.",
    { dedupKey = "", force = false, onBeforeReload = null } = {}
  ) {
    if (!force && !readHubConfig().autoPromptReload) return false;
    if (dedupKey && this._dismissedReloadKeys.has(dedupKey)) return false;
    if (this._reloadPromptInFlight) return false;

    this._reloadPromptInFlight = true;
    try {
      const cleanReason =
        String(reason || "").trim() ||
        "Multi-Harness Hub configuration or extension package was updated.";
      const choice = await vscode.window.showInformationMessage(
        "Multi-Harness Hub · Reload Window Required",
        {
          modal: true,
          detail: `${cleanReason}\n\nClick "Reload Window" to apply immediately (open files and conversations are preserved).`,
        },
        "Reload Window"
      );
      if (choice === "Reload Window") {
        if (dedupKey) this._dismissedReloadKeys.add(dedupKey);
        if (typeof onBeforeReload === "function") {
          await onBeforeReload();
        }
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        return true;
      }
      if (dedupKey) {
        this._dismissedReloadKeys.add(dedupKey);
      }
      return false;
    } finally {
      this._reloadPromptInFlight = false;
    }
  }

  // 原生轻量无痕 `/side` 旁路问答：不拉起厚重 Webview 面板、不写入会话历史、不污染左侧栏，回答直接以单页临时 Markdown 阅读模式呈现
  // Native lightweight ephemeral `/side` Q&A via QuickInput -> read-only CLI -> transient Markdown Reader tab (zero session pollution)
  async askQuickSideQuestion(
    registry,
    {
      targetKind = "workspace",
      targetPath = "",
      sessionId = "",
      sourceHarness = "",
      label = "",
      projectPath = "",
      initialQuestion = "",
      preferredHarness = "codex",
    } = {}
  ) {
    // 按项目路径、选中文件路径与当前打开工作区的优先级解析启动终端时的候选目录
    const rawDir = (() => {
      const cand = projectPath || targetPath || resolveActiveProjectWorkspaceFolder(vscode) || "";
      if (!cand || !fs.existsSync(cand)) return "";
      try {
        return fs.statSync(cand).isDirectory() ? cand : path.dirname(cand);
      } catch {
        return "";
      }
    })();
    const proj = resolveCanonicalProjectRoot(rawDir) || normalizePath(rawDir);
    const ctxLabel =
      label || path.basename(targetPath || proj || "") || "Current Workspace";

    let question = String(initialQuestion || "").trim();
    if (!question) {
      const entered = await vscode.window.showInputBox({
        title: "Ephemeral /side Question (Zero Session Pollution)",
        prompt: `Context: ${ctxLabel} — read-only transient query, never clutters sidebar history`,
        placeHolder: "Ask a quick question, check an error, or request a second opinion…",
        ignoreFocusOut: true,
      });
      if (!entered || !entered.trim()) return { ok: false, cancelled: true };
      question = entered.trim();
    }

    let handle = "";
    if (targetKind === "session" && sessionId) {
      handle = `@session:${sourceHarness ? `${sourceHarness}:` : ""}${sessionId}`;
    } else if ((targetKind === "file" || targetKind === "folder") && targetPath) {
      handle = `@${targetKind}:${targetPath}`;
    } else if (proj) {
      handle = `@folder:${proj}`;
    }

    let contextText = "";
    if (handle) {
      try {
        const resolved = await resolveHubMentionUri(handle, { projectPath: proj, registry });
        if (resolved?.ok) {
          contextText = JSON.stringify(resolved, null, 2).slice(0, 12000);
        }
      } catch {}
    }

    const chosenHarness = preferredHarness === "claude" ? "claude" : "codex";
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Asking ephemeral /side question (${ctxLabel})…`,
        cancellable: false,
      },
      () =>
        registry.runEphemeralSideQuestion(chosenHarness, vscode, {
          prompt: question,
          contextText,
          cwd: proj,
        })
    );

    if (!res?.ok) {
      vscode.window.showWarningMessage(res?.error || "Unable to complete ephemeral /side query.");
      return res || { ok: false };
    }

    const mdLines = [
      `# Ephemeral \`/side\` Answer · ${res.answeredByLabel || chosenHarness}`,
      "",
      `> **Context**: \`${ctxLabel}\` · *Zero-persistence transient query (not saved to chat history)*`,
      "",
      `### Question`,
      question,
      "",
      `### Answer`,
      String(res.answer || "").trim(),
      "",
    ];
    // 旁路答案只归当前窗口持有，关闭只读文档后释放正文。
    const uri = vscode.Uri.from({ scheme: SIDE_ANSWER_SCHEME, path: "/" + randomUUID() + "/Side Answer.md" });
    this._sideAnswers.set(uri.toString(), mdLines.join("\n"));
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      if (readHubConfig().autoReaderMode !== false) {
        try { await vscode.commands.executeCommand("markdown.showPreview", uri); return res; } catch {}
      }
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      this._sideAnswers.delete(uri.toString());
      throw err;
    }
    return res;
  }

  // 跨面板向右侧活跃 Side Chat（Codex / Claude / Antigravity）发送本地文件、图片、PDF、文件夹或暂存的 Finder 二进制流：
  // 1) Codex 的 `chatgpt.addFileToThread(Uri)` 发送文件引用；命令返回没有 Webview 接收回执，不能据此声称附件已上传或显示缩略图。
  //    返回的 count/dispatchedCount 仅表示命令已接受，confirmedCount 保持 0；逐文件报告失败，不把剪贴板复制当作成功附件。
  // 2) Claude Code (`Anthropic.claude-code`)：通过官方 `claude-vscode.addToChat(uri, uris)` 直投当前对话输入框；
  // 3) 若拖拽源自 Electron 43 剥离了 `File.path` 的外部 Finder / 浏览器二进制流，先落盘至 `~/.multi-harness-hub/staged-attachments/` 再挂载。
  async attachFilesToSideChat({
    filePaths = [],
    uploadedEntries = [],
    pathCopies = [],
    isCurrentTarget = null,
    previewOnly = false,
    onPrepared,
    reviewedFiles,
    ownedBatchDir = "",
    targetHarness = "",
    registry = null,
  } = {}) {
    const stateDir = resolveConfigPaths().hubStateDir;
    const inflightPinToken = "inflight:" + randomUUID();
    const deliveryToken = "delivery:" + randomUUID();
    if (Array.isArray(filePaths) && filePaths.length) {
      pinStagedAttachmentPaths(filePaths, inflightPinToken, stateDir);
    }
    try {
      const { resolvedPaths, failures, files, stagedBatchDir } = await prepareAttachmentFiles({
        filePaths, uploadedEntries, pathCopies, stateDir,
      });
      const effectiveBatchDir = stagedBatchDir || String(ownedBatchDir || "").trim();
      const touchedPaths = new Set();
      // 发送前必须确保暂存所有权引用已持久化落盘；若台账落盘失败（如 EIO）则直接抛错中止投递，绝不发出可能随预览关闭而失效的路径
      const acquirePathBeforeSend = (fp) => {
        markStagedAttachmentReferenced(fp, { stateDir, deliveryToken });
        touchedPaths.add(fp);
      };
      const releasePathOnExplicitReject = (fp) => {
        unmarkStagedAttachmentReferenced(fp, { stateDir, deliveryToken });
      };
      const cleanupUntouched = () =>
        effectiveBatchDir ? cleanupStagedAttachmentBatch(effectiveBatchDir, touchedPaths, stateDir) : Promise.resolve();
      if (resolvedPaths.length === 0) {
        await cleanupUntouched();
        return {
          ok: false, status: "failed", count: 0, dispatchedCount: 0, confirmedCount: 0,
          paths: [], failures, error: "No attachable local files found. Choose an existing local file or folder and try again.",
        };
      }

      const harness = String(targetHarness || "codex").toLowerCase();
      const label =
        (registry && typeof registry.getLabel === "function" && registry.getLabel(harness)) ||
        (harness === "claude" ? "Claude Code" : harness === "codex" ? "Codex" : "Antigravity");

      if (reviewedFiles && (reviewedFiles.size !== files.size ||
          resolvedPaths.some(fp => reviewedFiles.get(fp)?.stamp !== files.get(fp).stamp))) {
        await cleanupUntouched();
        throw new Error("The selected files changed after preview. Review the current files before attaching.");
      }
      onPrepared?.(files, label, effectiveBatchDir);
      if (previewOnly) {
        return {
          ok: true,
          status: "preview",
          paths: resolvedPaths,
          failures,
          dispatchedCount: 0,
          stagedBatchDir: effectiveBatchDir,
        };
      }

      // 暂存和原生命令都可能跨越一次会话切换。切换后不再向新会话发送剩余文件，并仅回收本批未触达的暂存件。
      const changed = "The chat changed while preparing files. Drop the remaining items again in the intended chat.";
      const stillCurrent = () => !isCurrentTarget || isCurrentTarget();
      const stopped = async (error = changed) => {
        await cleanupUntouched();
        return {
          ok: false, status: "failed", count: 0, dispatchedCount: 0,
          failures: [...failures, { path: "", error }], error,
        };
      };
      const rejected = receipt => receipt === false || receipt?.ok === false;
      if (!["codex", "claude", "antigravity"].includes(harness)) {
        await cleanupUntouched();
        throw new Error("Unknown attachment target.");
      }
      if (!stillCurrent()) return stopped();
      if (harness === "codex") {
        let dispatchedCount = 0;
        for (const [index, fp] of resolvedPaths.entries()) {
          try {
            // 第一条原生命令可能耗时，后续文件在发出前重新核验，避免同路径内容被替换。
            if (index) {
              const stat = await fs.promises.stat(fp);
              if (!stillCurrent()) {
                for (const file of resolvedPaths.slice(index)) failures.push({ path: file, error: changed });
                break;
              }
              if (files.get(fp).stamp !== attachmentStamp(stat)) throw Error("File changed before delivery.");
            }
            acquirePathBeforeSend(fp);
            const receipt = await vscode.commands.executeCommand("chatgpt.addFileToThread", vscode.Uri.file(fp));
            if (rejected(receipt)) {
              releasePathOnExplicitReject(fp);
              throw Error("Codex rejected the file reference.");
            }
            dispatchedCount++;
          } catch (err) {
            failures.push({ path: fp, error: String(err?.message || err || "Codex rejected the file reference") });
          }
        }
        await cleanupUntouched();
        const status = failures.length ? (dispatchedCount ? "partial" : "failed") : "dispatched";
        const error = failures.length
          ? `Could not send ${failures.length} file reference(s) to ${label}: ${failures.map(item => `${item.path}: ${item.error}`).join("; ")}. Open ${label} Side Chat and retry the failed files, or use its attachment picker.`
          : "";
        vscode.window.setStatusBarMessage(
          dispatchedCount
            ? `Sent ${dispatchedCount} file reference request(s) to ${label}; check the chat input${failures.length ? ` (${failures.length} failed)` : ""}`
            : `Could not send files to ${label}. Open its Side Chat and retry, or use its attachment picker.`,
          4200
        );
        return {
          ok: dispatchedCount > 0,
          status,
          count: dispatchedCount,
          dispatchedCount,
          confirmedCount: 0,
          attachedCount: 0,
          copiedCount: 0,
          harness,
          paths: resolvedPaths,
          failures,
          error,
          via: "chatgpt.addFileToThread",
        };
      } else if (harness === "claude") {
        const uris = [];
        const sendablePaths = [];
        for (const fp of resolvedPaths) {
          try {
            acquirePathBeforeSend(fp);
            sendablePaths.push(fp);
            uris.push(vscode.Uri.file(fp));
          } catch (err) {
            failures.push({ path: fp, error: String(err?.message || err || "Could not persist attachment reference") });
          }
        }
        if (!uris.length) {
          return stopped(failures[0]?.error || "Could not persist staged attachment reference before sending.");
        }
        try {
          const receipt = await vscode.commands.executeCommand("claude-vscode.addToChat", uris[0], uris);
          if (rejected(receipt)) {
            for (const fp of sendablePaths) releasePathOnExplicitReject(fp);
            return stopped("Claude Code rejected the file references.");
          }
          vscode.window.setStatusBarMessage(
            `Sent ${uris.length} file reference request(s) to ${label}; check the chat input`,
            3400
          );
          return { ok: true, count: uris.length, dispatchedCount: uris.length, status: failures.length ? "partial" : "dispatched", failures, harness, paths: sendablePaths, via: "claude-vscode.addToChat" };
        } catch {}
      }

      // Antigravity 只能接收普通文件。剪贴板仅用于未投递的目录，或原生命令不可用时的备用路径。
      let nativeFiles = [];
      let persistenceAborted = false;
      if (harness === "antigravity") {
        try {
          if (typeof vscode.commands.getCommands === "function") {
            const allCmds = await vscode.commands.getCommands(true);
            if (Array.isArray(allCmds) && allCmds.includes("antigravity.addFileToChat")) {
              const regular = resolvedPaths.filter(fp => !files.get(fp).folder);
              if (regular.length > 0) {
                if (!stillCurrent()) return stopped();
                const pinnedRegular = [];
                for (const fp of regular) {
                  try {
                    acquirePathBeforeSend(fp);
                    pinnedRegular.push(fp);
                  } catch (err) {
                    persistenceAborted = true;
                    failures.push({ path: fp, error: String(err?.message || err || "Could not persist attachment reference") });
                  }
                }
                if (pinnedRegular.length > 0) {
                  const fileUris = pinnedRegular.map(fp => vscode.Uri.file(fp));
                  const receipt = await vscode.commands.executeCommand("antigravity.addFileToChat", fileUris[0], fileUris);
                  if (rejected(receipt)) {
                    for (const fp of pinnedRegular) releasePathOnExplicitReject(fp);
                    return stopped("Antigravity rejected the file references.");
                  }
                  nativeFiles = pinnedRegular;
                }
              }
            }
          }
        } catch {}
      }

      const sent = new Set(nativeFiles);
      const failedPaths = new Set(failures.map((item) => item.path).filter(Boolean));
      const remaining = resolvedPaths.filter(fp => !sent.has(fp) && (!persistenceAborted || !failedPaths.has(fp)));
      let copiedCount = 0;
      if (remaining.length) {
        try {
          if (!stillCurrent()) throw new Error(changed);
          for (const fp of remaining) acquirePathBeforeSend(fp);
          const mentions = remaining.map(attachmentMention);
          await vscode.env.clipboard.writeText(mentions.join(" "));
          copiedCount = remaining.length;
        } catch (error) {
          for (const path of remaining) failures.push({ path, error: error.message || "Failed to copy file references" });
        }
      }
      await cleanupUntouched();

      if (harness === "antigravity" && stillCurrent()) {
        try {
          await vscode.commands.executeCommand("antigravity.panel.focus");
        } catch {
          try {
            if (stillCurrent()) await vscode.commands.executeCommand("antigravity.agentSidePanelView.focus");
          } catch {}
        }
      }

      const dispatchedCount = nativeFiles.length;
      const ok = Boolean(dispatchedCount || copiedCount);
      const via = dispatchedCount ? "antigravity.addFileToChat" + (copiedCount ? "+clipboard" : "") : "clipboard";
      const status = dispatchedCount ? (failures.length ? "partial" : "dispatched") : copiedCount ? "copied" : "failed";
      const message = [];
      if (dispatchedCount) message.push(`Sent ${dispatchedCount} file reference request(s) to ${label}`);
      if (copiedCount) message.push(`Copied ${copiedCount} @path(s) — paste into Side Chat`);
      if (ok) vscode.window.setStatusBarMessage(message.join(" · "), 4200);
      return {
        ok, status, via, harness, failures, paths: resolvedPaths, count: dispatchedCount || copiedCount,
        dispatchedCount, attachedCount: dispatchedCount, copiedCount, confirmedCount: 0,
        error: ok ? "" : failures[0]?.error || "Failed to attach or copy file references",
      };
    } finally {
      unpinStagedAttachmentPaths(inflightPinToken);
    }
  }

  // 从右侧 Side Chat 左边界微缩轮次点阵或 `⌥⌘T` 轮次速跳面板原地滚动跳转到目标对话轮次：
  // - 严禁调用任何剪贴板写入或 `paste` 命令，严禁在会话已打开时重复调用 `openConversation`（否则会触发 `focusInput` 抢焦点甚至把文字误粘贴进底部输入框）；
  // - Antigravity：使用原生上一轮／下一轮命令从边界步进，命令执行后报告已发送。
  // - Claude Code：用原生提示词导航及末条消息命令定位，重查当前会话后再发送下一步。
  // - Codex：聚焦右侧 Codex Webview 后，按 Codex 内部 `rn(e)` 状态机精确投递原生 `⌥↑` / `⌥↓`（`Alt+Up` / `Alt+Down`）轮次步进事件，支持 macOS 辅助功能一键授权引导；
  // - 每个模型独立取消过期请求；Codex 优先用原生辅助功能核验视口，手动滚动后重新定位。
  async jumpToSideChatTurn(
    _registry,
    {
      harness = "",
      sessionId = "",
      sessionTitle = "",
      turnIndex = 0,
      totalTurns = 1,
      prompt = "",
      readNativeSessionId,
      promptIsUnique = false,
      sessionEvidence = [],
      referenceTurns = [],
      instant = false,
    } = {}
  ) {
    if (!["codex", "claude", "antigravity"].includes(harness) || !sessionId) return { ok: false, reason: "invalid_session" };
    if (!Number.isSafeInteger(totalTurns) || !Number.isSafeInteger(turnIndex) ||
        turnIndex < 0 || turnIndex >= totalTurns) return { ok: false, reason: "invalid_turn" };
    const safeTotal = totalTurns;
    const safeIdx = turnIndex;
    const safeNum = safeIdx + 1;
    const stepsFromLatest = Math.max(0, safeTotal - 1 - safeIdx);
    const jumpGen = this._bumpHarnessJumpGen(harness);
    // 校验当前轮次跳转序号是否仍为该模型的最新请求（防止用户在步进中途点击了新节点）
    const isCurrentJump = () => this._turnJumpGenByHarness.get(harness) === jumpGen;
    this._activeJumpSessionByHarness.set(harness, sessionId);

    // 原生命令作用于当前侧聊；每次发送前及最后一次返回后都核验会话和窗口。
    const stillOwnsNativePanel = () => {
      if (!isCurrentJump() || vscode.window.state?.focused === false) return false;
      try {
        const state = readNativeSessionId?.();
        return !state?.isHomeScreen && (typeof state === "string" ? state : state?.sessionId) === sessionId;
      } catch { return false; }
    };
    const cancelled = { ok: false, navigatedInPlace: false, cancelled: true, reason: "session_changed" };
    const local = { ok: false, navigatedInPlace: false, reason: "use_transcript" };
    // 默认只走短路径。用户显式要求在原生面板继续时才分批走长距离，始终允许取消。
    const runNativeSteps = async (plan, budget) => {
      const count = plan.reduce((n, [, steps]) => n + steps, 0);
      if (instant && count > budget) return local;
      const run = async (progress, token) => {
        let done = 0;
        for (const [command, steps, delayMs] of plan) {
          for (let i = 0; i < steps; i++) {
            if (delayMs || (done && done % 16 === 0)) await delay(delayMs || 0);
            if (token?.isCancellationRequested || !stillOwnsNativePanel()) return cancelled;
            if (done++ % 16 === 0) progress?.report({ message: `${done} / ${count}` });
            await vscode.commands.executeCommand(command);
          }
        }
        if (!stillOwnsNativePanel()) return cancelled;
        // 原生命令只回报派发，不能当成目标已经可见。
        return { ok: true, navigationStatus: "dispatched", navigatedInPlace: false,
          reason: "unverified_viewport", harness, sessionId, turnIndex: safeIdx, turnNumber: safeNum };
      };
      if (count <= 32) return run();
      if (!vscode.window.withProgress) return local;
      return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: `Navigating to turn #${safeNum}`, cancellable: true }, run);
    };
    if (harness !== "codex" && !stillOwnsNativePanel()) return cancelled;

    let shortcutHint = "";
    let failureReason = "navigation_unavailable";

    if (harness === "antigravity") {
      const PREV_CMD = "antigravity.dynamic.conversationView.jumpToPreviousTurn";
      const NEXT_CMD = "antigravity.dynamic.conversationView.jumpToNextTurn";

      if (!this._agyTurnJumpCmdsReady && typeof vscode.commands.getCommands === "function") {
        try {
          const allCmds = await vscode.commands.getCommands(true);
          if (!isCurrentJump()) return { ok: false, cancelled: true };
          if (Array.isArray(allCmds)) {
            this._agyTurnJumpCmdsReady =
              allCmds.includes(PREV_CMD) && allCmds.includes(NEXT_CMD);
            if (!this._agyTurnJumpCmdsReady) {
              if (!this._agyTurnJumpReloadHinted) {
                this._agyTurnJumpReloadHinted = true;
                Promise.resolve(
                  vscode.window.showInformationMessage(
                    "Multi-Harness Hub: Reload Window once to activate Antigravity in-chat turn jumping.",
                    "Reload Window"
                  )
                )
                  .then((choice) => {
                    if (choice === "Reload Window") {
                      vscode.commands.executeCommand("workbench.action.reloadWindow");
                    }
                  })
                  .catch(() => {});
              }
              return { ok: false, navigatedInPlace: false, reason: failureReason };
            }
          }
        } catch {}
      }

      try {
        const fromStart = safeIdx <= stepsFromLatest;
        return await runNativeSteps(fromStart
          ? [[PREV_CMD, safeTotal + 2], [NEXT_CMD, safeIdx]]
          : [[NEXT_CMD, safeTotal + 2], [PREV_CMD, 1], [NEXT_CMD, 1], [PREV_CMD, stepsFromLatest]], 24);
      } catch { failureReason = "navigation_error"; }
    } else if (harness === "claude") {
      const FOCUS_LAST = "claude-vscode.focusLastMessage";
      const PREV_PROMPT = "claude-vscode.previousPrompt";
      try {
        // 末端可用一个命令定位；从开头重置需要遍历整段历史。
        return await runNativeSteps([[FOCUS_LAST, 1], [PREV_PROMPT, stepsFromLatest, 24]], 5);
      } catch { failureReason = "navigation_error"; }
    } else if (harness === "codex") {
      if (instant && process.platform !== "darwin") return local;
      const lostFocus = () => vscode.window.state?.focused === false;
      const focusFailure = { ok: false, navigatedInPlace: false, reason: "focus_failed" };
      if (lostFocus()) return focusFailure;
      const nativeFocus = () => {
        try {
          if (typeof readNativeSessionId !== "function") return "mismatch";
          const observed = readNativeSessionId();
          const id = typeof observed === "string" ? observed : observed?.sessionId;
          if (observed?.navigationContextChanged || observed?.isHomeScreen || (id && id !== sessionId)) return "mismatch";
          return id === sessionId ? "match" : "unknown";
        } catch { return "mismatch"; }
      };
      const unconfirmed = { ok: false, navigatedInPlace: false, reason: "session_unconfirmed" };
      if (nativeFocus() === "mismatch") return unconfirmed;
      let focused = false;
      // openSidebar swallows errors inside Codex. Use the contributed view focus commands directly.
      for (const cmd of ["chatgpt.sidebarSecondaryView.focus", "chatgpt.sidebarView.focus"]) {
        try {
          await vscode.commands.executeCommand(cmd);
          focused = true;
          break;
        } catch {}
      }
      if (!isCurrentJump()) return { ok: false, cancelled: true };
      if (!focused || lostFocus()) return focusFailure;
      const initial = nativeFocus();
      if (initial === "mismatch") return unconfirmed;
      const requireSessionMatch = initial === "unknown";
      const cancel = () => { if (isCurrentJump()) this._bumpHarnessJumpGen("codex"); };
      const abort = new AbortController();
      // 步进器结束时只撤销本批按键的取消回调，保留后续视口复查的中止信号。
      let killBatch = null;
      this._activeCodexStepKill = () => {
        abort.abort();
        killBatch?.();
      };
      // A different thread can take focus without changing the VS Code window or active text editor.
      const guard = setInterval(() => {
        const focus = nativeFocus();
        if (lostFocus() || focus === "mismatch" || (!requireSessionMatch && focus !== "match")) cancel();
      }, 350);
      const listener = vscode.window.onDidChangeWindowState?.(state => {
        if (!state.focused) cancel();
      });
      const editorListener = vscode.window.onDidChangeActiveTextEditor?.(editor => {
        if (editor) cancel();
      });
      const deliver = async (steps, progress, token) => {
        const subscription = token?.onCancellationRequested(cancel);
        try {
          for (let i = 0; i < steps.length; i += 16) {
            if (token?.isCancellationRequested || !isCurrentJump()) return { reason: "cancelled" };
            if (i > 0) await delay(CODEX_STEP_DELAY_MS);
            if (!isCurrentJump()) return { reason: "cancelled" };
            if (lostFocus() || nativeFocus() !== "match") return focusFailure;
            const batch = steps.slice(i, i + 16);
            progress?.report({ message: `${i} / ${steps.length}` });
            const result = await runCodexTurnStepSequence(batch, {
              sessionId,
              registerKill: fn => { killBatch = fn; },
            });
            if (!result.ok) return result;
          }
          return { ok: true };
        } finally {
          subscription?.dispose();
        }
      };
      let stepRes;
      try {
        // macOS 由辅助功能按实际焦点等待，其他平台仍需给原生输入控件留出聚焦时间。
        if (process.platform !== "darwin") await delay(65);
        if (!isCurrentJump() || lostFocus()) return { ok: false, cancelled: true };
        const before = nativeFocus();
        if (before === "mismatch" || (!requireSessionMatch && before !== "match")) return unconfirmed;
        const axRequest = {
          turnIndex: safeIdx, totalTurns: safeTotal, prompt, promptIsUnique, sessionId, sessionTitle, sessionEvidence, referenceTurns,
          requireSessionMatch, editorPid: process.platform === "darwin" ? resolveHostIdeAppPid() : undefined,
          signal: abort.signal, instant,
        };
        const ax = await navigateCodexAxTurn(axRequest);
        const after = nativeFocus();
        if (!isCurrentJump() || lostFocus() || after === "mismatch" || (!requireSessionMatch && after !== "match")) {
          return { ok: false, cancelled: true };
        }
        if (requireSessionMatch && !ax.sessionVerified && ax.reason !== "accessibility_permission") return unconfirmed;
        if (ax.dispatched && !ax.ok && ax.reason && ax.reason !== "ax_unverified_viewport") {
          return { ok: false, navigatedInPlace: false, reason: ax.reason };
        }
        if (ax.ok || ax.dispatched) {
          return { ok: true, navigationStatus: ax.ok ? "confirmed" : "dispatched",
            navigatedInPlace: Boolean(ax.ok), reason: ax.ok ? "" : "unverified_viewport",
            harness, sessionId, turnIndex: safeIdx, turnNumber: safeNum };
        }
        // Pane identity is evidence for the single AX action. Keyboard sequences require a live thread observation.
        if (requireSessionMatch && ax.reason !== "accessibility_permission") return unconfirmed;
        if (!ax.keyboardSafe && ax.reason !== "unsupported_platform") {
          stepRes = { ok: false, reason: ax.reason || "focus_failed" };
        } else {
          if (instant) return local;
          const plan = planCodexTurnKeySteps({ turnIndex: safeIdx, totalTurns: safeTotal });
          if (!plan.complete) return { ok: false, navigatedInPlace: false, reason: "invalid_turn" };
          stepRes = plan.steps.length > 16 && vscode.window.withProgress
            ? await vscode.window.withProgress({
              location: vscode.ProgressLocation.Notification,
              title: `Navigating to Codex turn #${safeNum}`,
              cancellable: true,
            }, (progress, token) => deliver(plan.steps, progress, token))
            : await deliver(plan.steps);
          if (stepRes.ok && process.platform === "darwin" && ax.keyboardSafe &&
              isCurrentJump() && !lostFocus() && nativeFocus() === "match") {
            const reading = await navigateCodexAxTurn({ ...axRequest, probeOnly: true });
            if (reading.targetVisible && isCurrentJump() && !lostFocus() && nativeFocus() === "match") {
              return { ok: true, navigationStatus: "confirmed", navigatedInPlace: true,
                harness, sessionId, turnIndex: safeIdx, turnNumber: safeNum };
            }
          }
        }
      } finally {
        clearInterval(guard);
        if (isCurrentJump()) this._activeCodexStepKill = null;
        editorListener?.dispose();
        listener?.dispose();
      }
      if (!isCurrentJump() || stepRes.reason === "cancelled") return { ok: false, cancelled: true };
      if (stepRes.ok) {
        // OS delivery has no native viewport acknowledgement.
        return { ok: true, navigationStatus: "dispatched", navigatedInPlace: false,
          reason: "unverified_viewport", harness, sessionId, turnIndex: safeIdx, turnNumber: safeNum };
      } else {
        failureReason = stepRes.reason || "exec_failed";
        shortcutHint = process.platform === "darwin" ? "⌥↑/⌥↓" : "Alt+↑/↓";
        if (
          stepRes.reason === "accessibility_permission" &&
          process.platform === "darwin" &&
          Date.now() - this._codexAxHintAt > 25000
        ) {
          this._codexAxHintAt = Date.now();
          const ideName = vscode.env?.appName || "Visual Studio Code";
          Promise.resolve(
            vscode.window.showInformationMessage(
              `Multi-Harness Hub: Allow "${ideName}" in macOS System Settings -> Privacy & Security -> Accessibility to enable 1-click Codex Turn Rail jumping.`,
              "Open Accessibility Settings"
            )
          )
            .then((choice) => {
              if (choice === "Open Accessibility Settings") {
                this._codexAxHintAt = 0;
                vscode.env.openExternal(
                  vscode.Uri.parse(
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
                  )
                );
              }
            })
            .catch(() => {});
        }
      }
    }

    const shortPrompt = String(prompt || sessionTitle || "").replace(/\s+/g, " ").trim().slice(0, 46);
    const codexHint =
      harness === "codex" && shortcutHint
        ? failureReason === "accessibility_permission"
          ? ` · Allow Accessibility in Settings (or press ${shortcutHint})`
          : ` · Try ${shortcutHint} in Codex`
        : "";
    vscode.window.setStatusBarMessage(
      `⦿ Turn #${safeNum}/${safeTotal}${shortPrompt ? ` · ${shortPrompt}` : ""}${codexHint}`,
      3000
    );
    return {
      ok: false,
      navigatedInPlace: false,
      shortcutHint,
      reason: failureReason,
      harness,
      sessionId,
      turnIndex: safeIdx,
      turnNumber: safeNum,
    };
  }

  // 释放虚拟文档提供器、已打开的复用集成终端及轮次游标资源
  dispose() {
    this.invalidateTurnCursor();
    for (const d of this._disposables) {
      try {
        d.dispose();
      } catch {}
    }
    this._disposables = [];
    for (const term of this._terminals.values()) {
      try {
        term.dispose();
      } catch {}
    }
    this._terminals.clear();
    this._sideAnswers.clear();
  }
}

module.exports = {
  WorkspaceBridge,
  readHubConfig,
  resolveActiveProjectWorkspaceFolder,
  resolveEffectiveWorkspaceStateDb,
  detectActiveSideChatHarness,
};
