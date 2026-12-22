/**
 * 插件主入口：负责初始化三大模型适配器、左侧会话面板、中央 Nexus 看板、状态栏与全局快捷键。
 */
"use strict";

const { syncGlassImports, isHubManagedGlass, containsGlassStyle, ensureGlassBundle } = require("./core/glassImports");
const { withRegularFile, readUtf8Range } = require("./core/fileChangeCache");
const { atomicWriteTextSync } = require("./core/fileStore");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const vscode = require("vscode");
const { ProviderRegistry } = require("./providers/harnessProviderRegistry");
const { isTrustedLocalWorkspace, useResourceProject, listVerifiedRegisteredProjectRoots } = require("./services/workspaceProjects");
const { trackGitFileRenames } = require("./services/gitFileRenames");
const { WorkspaceBridge, readHubConfig, detectActiveSideChatHarness } = require("./services/workspaceBridge");
const { registerSideChatWindow } = require("./core/sideChatTransport");
const { sameHandoffProject } = require("./core/handoffRouting");
const { sendSideChatHandoff, notifyUncertainHandoffForReview } = require("./services/codexHandoff");
const { SessionGroupController } = require("./services/sessionGroupController");
const { makeSessionStore, makeSeenSessionStore, createPostMountActions } = require("./core/windowSessionStores");
const { AgentSessionsSidebarProvider } = require("./services/agentSessionsSidebar");
const { FinderDropController } = require("./services/finderDropController");
const { SideChatDropzoneProvider } = require("./services/sideChatDropzoneProvider");
const { NexusDashboardController } = require("./services/nexusDashboardPanel");
const {
  HTML_BROWSER_VIEW_TYPE,
  HtmlBrowserEditorProvider,
} = require("./services/htmlBrowserEditor");
const {
  SideChatTelemetryHud,
  showOmniSearchPalette,
} = require("./services/hudAndSearch");
const { invalidateGitCache, invalidateGitCacheForPath } = require("./core/gitWorkspace");
const { ensureRustCoreDaemon } = require("./core/rustBridge");
const { onLegacyProjectBucket } = require("./core/projectFolderStore");
const { recordPathRemap } = require("./core/fileTreeSync");
const {
  normalizePath,
  resolveStandaloneWorkspaceDir,
  ensureStandaloneWorkspaceDir,
} = require("./core/workspacePaths");
const {
  VIBRANCY_SIDE_DROPZONE_MARKER,
  VIBRANCY_EXPLORER_SCRATCH_MARKER,
  resolveConfigPaths,
  syncGlobalRulesToHarnesses,
  ensureMcpToolGuidanceInHarnesses,
  ensureNativeThinkingEnabled,
  registerBuiltinHubMcpServer,
  readReloadSignal,
  readInstalledExtensionStamp,
  recordVibrancyMarkerStamp,
  readVibrancyMarkerStamp,
  recordVibrancySideDropzoneStamp,
  readVibrancySideDropzoneStamp,
  getProcessStartTimeMs,
  evaluateVibrancyMarkerLiveState,
  evaluateVibrancySideDropzoneLiveState,
} = require("./core/mcpSync");

// 覆盖安装会替换扩展目录。监听父目录和部署信号，合并同一次安装产生的多个事件。
function createReloadPromptWatcher(context, bridge) {
  const extensionPath = context.extensionPath || "";
  const { hubStateDir } = resolveConfigPaths();
  let currentStamp = readInstalledExtensionStamp(extensionPath);
  let lastSignalId = readReloadSignal()?.signalId || "";
  let settleTimer = null;
  const watchers = [];

  // 比对磁盘重载信号文件与已安装扩展版本戳，发现外部部署更新时自动提示重载窗口
  const checkDiskUpdates = () => {
    settleTimer = null;
    const nextSignal = readReloadSignal();
    const nextStamp = readInstalledExtensionStamp(extensionPath);
    const signalChanged = Boolean(
      nextSignal && nextSignal.signalId && nextSignal.signalId !== lastSignalId
    );
    const stampChanged = Boolean(
      nextStamp &&
        ((currentStamp && nextStamp !== currentStamp) ||
          (!currentStamp && nextStamp.includes("build:")))
    );
    if (!signalChanged && !stampChanged) return;

    const prevStamp = currentStamp;
    const prevSignal = lastSignalId;
    if (nextStamp) currentStamp = nextStamp;
    if (nextSignal?.signalId) lastSignalId = nextSignal.signalId;

    const reason =
      signalChanged && nextSignal?.reason
        ? nextSignal.reason
        : "A newly packaged Multi-Harness Hub build was installed on disk.";
    const dedupKey = `${nextStamp || prevStamp}::${nextSignal?.signalId || prevSignal}`;
    bridge.promptReloadWindow(reason, { dedupKey }).catch(() => {});
  };

  // 对磁盘信号文件变更事件做防抖合并，避免部署过程中连续多次弹窗
  const scheduleCheck = (delayMs = 450) => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(checkDiskUpdates, delayMs);
  };

  // 安全纳管 `fs.watch` 句柄并在异常时自动关闭，防止未捕获监听器错误
  const registerSafeWatcher = (w) => {
    if (!w) return;
    w.on("error", () => {
      try {
        w.close();
      } catch {}
    });
    watchers.push(w);
  };

  try {
    fs.mkdirSync(hubStateDir, { recursive: true });
    registerSafeWatcher(
      fs.watch(hubStateDir, (_evt, filename) => {
        if (!filename || String(filename).includes("reload-signal")) {
          scheduleCheck(350);
        }
      })
    );
  } catch {}

  try {
    const extParent = extensionPath ? path.dirname(extensionPath) : "";
    if (extParent && fs.existsSync(extParent)) {
      registerSafeWatcher(
        fs.watch(extParent, (_evt, filename) => {
          const name = String(filename || "").toLowerCase();
          if (!name || name === "extensions.json" || name.includes("multi-harness-hub")) {
            scheduleCheck(500);
          }
        })
      );
    }
  } catch {}

  return {
    scheduleCheck,
    dispose: () => {
      if (settleTimer) clearTimeout(settleTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
    },
  };
}

// VS Code 扩展激活主入口：装配三大模型注册表、左侧会话树、右侧无感拖放接收层、中央 Nexus 看板、主题自愈与全局命令
function activate(context) {
  // 旧资料没有可验证的项目根时，显示原目录，允许用户检查并手动合并所需内容。
  const recoveryNotices = new Set();
  context.subscriptions.push(onLegacyProjectBucket(({ previous, current, project }) => {
    const key = previous + "\n" + current;
    if (recoveryNotices.has(key)) return;
    recoveryNotices.add(key);
    const message = `Previous Hub files may belong to ${project}. Previous folder: ${previous}. Current folder: ${current}. Review the previous files before copying or merging them.`;
    Promise.resolve(vscode.window.showWarningMessage(message, "Reveal Previous Folder"))
      .then(choice => choice === "Reveal Previous Folder" && vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(previous)))
      .catch(() => {});
  }));

  // 独立目录的视图工具栏由宿主创建，折叠状态下也能为 CSS 提供稳定的身份标记。
  const syncStandaloneContext = () => {
    const folders = vscode.workspace.workspaceFolders || [];
    const standalone = !vscode.env.remoteName && !vscode.workspace.workspaceFile && folders.length === 1 &&
      folders[0].uri.scheme === "file" && folders[0].uri.fsPath === resolveStandaloneWorkspaceDir();
    return vscode.commands.executeCommand("setContext", "harnessHub.isStandaloneWorkspace", standalone);
  };
  // 工作区仅决定窗口状态。打开、切换和授权目录不代表要把它登记为项目。
  syncStandaloneContext();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(syncStandaloneContext));
  const registry = new ProviderRegistry();
  registry.get("codex").setWindowLogDirectory(context.logUri?.fsPath);
  const profileDirectory = context.globalStorageUri?.fsPath;
  const deepReadStore = makeSessionStore(context.globalState, "harnessHub.deepReadSessions", profileDirectory);
  const codeReviewStore = makeSessionStore(context.globalState, "harnessHub.codeReviewSessions", profileDirectory);
  const bridge = new WorkspaceBridge(deepReadStore, context.globalState);
  let viewProvider = null;
  // 本机接力和助手配置只在本地启动。受限窗口等待用户授予信任。
  const whenLocalWorkspaceTrusted = (start) => {
    if (isTrustedLocalWorkspace(vscode)) {
      void ensureRustCoreDaemon({ searchRoot: context.extensionPath || "" }).catch(() => {});
      start();
    } else if (!vscode.env.remoteName) {
      context.subscriptions.push(
        vscode.workspace.onDidGrantWorkspaceTrust(() => {
          void ensureRustCoreDaemon({ searchRoot: context.extensionPath || "" }).catch(() => {});
          start();
        })
      );
    }
  };
  const getHandoffProjects = () => {
    if (!isTrustedLocalWorkspace(vscode)) return [];
    return (vscode.workspace.workspaceFolders || [])
      .filter((folder) => folder.uri.scheme === "file")
      .map((folder) => folder.uri.fsPath);
  };
  const getStandaloneRegisteredProjects = () => {
    if (!isTrustedLocalWorkspace(vscode) || vscode.workspace.workspaceFile) return [];
    const folders = getHandoffProjects();
    if (folders.length !== 1 || !sameHandoffProject(folders[0], resolveStandaloneWorkspaceDir())) return [];
    return listVerifiedRegisteredProjectRoots();
  };
  // 在目标窗口接收接续请求，传输层每次都重新检查工作区归属。
  const onHandoff = async (request) => {
    viewProvider?.cancelSessionRestore();
    const res = await sendSideChatHandoff({ registry, vscode, bridge }, request);
    if ((res?.uncertain === true || res?.code === "HANDOFF_UNCERTAIN_PENDING") && res?.actionId) {
      notifyUncertainHandoffForReview({
        vscode,
        registry,
        projectPath: request.projectPath,
        targetHarness: String(request.targetHarness || "codex").trim().toLowerCase(),
        actionId: res.actionId,
      });
    }
    return res;
  };
  whenLocalWorkspaceTrusted(() => {
    try {
      const handoffWindow = registerSideChatWindow({
        getProjects: getHandoffProjects,
        getRegisteredProjects: getStandaloneRegisteredProjects,
        isFocused: () => vscode.window.state.focused,
        onDispatch: onHandoff,
      });
      context.subscriptions.push(handoffWindow);
      handoffWindow.ready.catch((error) => console.warn("Side Chat handoff unavailable:", error.message));
    } catch (error) {
      console.warn("Side Chat handoff unavailable:", error.message);
    }
  });
  const htmlBrowserProvider = new HtmlBrowserEditorProvider(bridge);
  bridge.setHtmlBrowserProvider(htmlBrowserProvider);
  const seenStore = makeSeenSessionStore(context.globalState, profileDirectory);
  const sharedRulesPath = normalizePath(resolveConfigPaths().sharedRules);

  const initialDefaultHarness = registry.resolveDefaultHarness(vscode, readHubConfig().enabledHarnesses);
  let sideDropzones = [];

  // 综合右侧实时可见面板、左侧用户最近切换与状态库记录，解析当前活跃的 AI 模型标识
  const resolveActiveHarness = () => {
    const { harness, lastSwitchAt } = viewProvider
      ? viewProvider.getActiveHarnessState()
      : { harness: initialDefaultHarness, lastSwitchAt: 0 };
    if (viewProvider?._isSessionLaunchLocked?.()) {
      return harness;
    }
    const visibleDropzone = sideDropzones.find((r) => r._view?.visible);
    if (visibleDropzone && (!lastSwitchAt || Date.now() - lastSwitchAt >= 1200 || visibleDropzone._harness === harness)) {
      return visibleDropzone._harness;
    }
    return detectActiveSideChatHarness({
      storageFsPath: context.storageUri?.fsPath || "",
      globalStorageFsPath: context.globalStorageUri?.fsPath || "",
      fallback: harness,
      lastSwitchAt,
    });
  };

  const sideChatHud = new SideChatTelemetryHud(
    registry,
    resolveActiveHarness,
    () => viewProvider?.getOpenSessionState()?.openSessionKey || ""
  );
  const storageDbPath = context.storageUri?.fsPath
    ? path.join(path.dirname(context.storageUri.fsPath), "state.vscdb")
    : "";
  const globalStorageDbPath = context.globalStorageUri?.fsPath
    ? path.join(path.dirname(context.globalStorageUri.fsPath), "state.vscdb")
    : "";

  const windowIdentity = context.logUri?.fsPath?.match(/[\\/]logs[\\/]([^\\/]+[\\/]window\d+)(?:[\\/]|$)/i)?.[1] || vscode.env.sessionId;
  viewProvider = new AgentSessionsSidebarProvider(
    context.extensionUri,
    registry,
    bridge,
    resolveActiveHarness,
    codeReviewStore,
    seenStore,
    sideChatHud,
    context.workspaceState,
    windowIdentity
  );
  viewProvider.setStoragePaths({
    storageDbPath,
    globalStorageDbPath,
  });
  whenLocalWorkspaceTrusted(() => {
    context.subscriptions.push(trackGitFileRenames(vscode, () => viewProvider.scheduleRefresh(30)));
  });

  const finderDrops = new FinderDropController({
    unavailable: () => vscode.window.showWarningMessage(
      "Finder drop detection is unavailable. Drop files on a model icon in Agent Sessions or use Attach Files to Side Chat."
    ),
  });
  // 只在实际运行本地桌面扩展的 Mac 上接收拖拽信号，不向远程主机发送拖动信息。
  const configureFinderDrops = () => finderDrops.configure(
    process.platform === "darwin" && !vscode.env.remoteName
      ? vscode.workspace.getConfiguration("harnessHub").get("finderFileDrops", "all") : "off"
  );
  configureFinderDrops();
  sideDropzones = ["antigravity", "codex", "claude"].map(
    (harnessId) =>
      new SideChatDropzoneProvider({
        finderDrops,
        harnessId,
        extensionUri: context.extensionUri,
        registry,
        bridge,
        getViewProvider: () => viewProvider,
        storageDbPath,
        globalStorageDbPath,
      })
  );
  // 同步刷新三家 Side Chat 挂载的焦点与拖放感应状态
  const refreshSideDropzones = (force = false) => {
    for (const dropzone of sideDropzones) {
      dropzone.refresh(force);
    }
  };
  // 当左侧栏或中央看板开始/结束拖拽本地文件时，同步展开或收起右侧可见及活跃 Side Chat 的全屏附件投递区
  const syncSideDropzonesExternalDrag = (active = false, preview = false) => {
    // 预热仅通知可见侧栏，避免拖拽时反复查询原生窗口的状态数据库。
    if (preview) {
      for (const dropzone of sideDropzones) dropzone.previewFileDrag(active);
      return;
    }
    const activeH = active && !sideDropzones.some(dropzone => dropzone._view?.visible) ? resolveActiveHarness() : "";
    for (const dropzone of sideDropzones) {
      dropzone.setExternalDragActive(Boolean(active && (dropzone._view?.visible || dropzone._harness === activeH)));
    }
  };

  const TITLEBAR_RESTART_SENTINEL_KEY = "harnessHub.titleBarRestartSentinel";
  // 在 Electron 重启完成后自动恢复此前为唤醒原生重启提示而临时切换的标题栏样式
  const healStrandedTitleBarRestartToggle = async () => {
    try {
      const pending = context.globalState.get(TITLEBAR_RESTART_SENTINEL_KEY);
      if (!pending || typeof pending !== "object") return;
      const winCfg = vscode.workspace.getConfiguration("window");
      const orig = pending.value === null ? undefined : pending.value;
      await winCfg.update("titleBarStyle", orig, vscode.ConfigurationTarget.Global);
      await context.globalState.update(TITLEBAR_RESTART_SENTINEL_KEY, undefined);
    } catch {}
  };
  healStrandedTitleBarRestartToggle();

  let restartToggleInFlight = false;
  // 当首次向 `main.js` 注入悬浮轨 CSS 后，触发一次 VS Code 原生重启横幅使主进程样式生效
  const triggerNativeElectronRestartPromptOnce = async (patchKey) => {
    if (!patchKey || restartToggleInFlight) return;
    if (readHubConfig().autoPromptReload === false) return;
    const promptedKey = String(
      context.globalState.get("harnessHub.vibrancyElectronRestartPromptedKey", "") || ""
    );
    if (promptedKey === String(patchKey)) return;
    restartToggleInFlight = true;
    try {
      await context.globalState.update(
        "harnessHub.vibrancyElectronRestartPromptedKey",
        String(patchKey)
      );
      const winCfg = vscode.workspace.getConfiguration("window");
      const pending = context.globalState.get(TITLEBAR_RESTART_SENTINEL_KEY);
      let original;
      if (pending && typeof pending === "object") {
        original = pending.value === null ? undefined : pending.value;
      } else {
        original = winCfg.inspect("titleBarStyle")?.globalValue;
        await context.globalState.update(TITLEBAR_RESTART_SENTINEL_KEY, {
          value: original === undefined ? null : original,
        });
      }
      const effective = original !== undefined ? original : winCfg.get("titleBarStyle");
      const flipped = effective === "native" ? "custom" : "native";
      try {
        await winCfg.update("titleBarStyle", flipped, vscode.ConfigurationTarget.Global);
        await winCfg.update("titleBarStyle", original, vscode.ConfigurationTarget.Global);
        await context.globalState.update(TITLEBAR_RESTART_SENTINEL_KEY, undefined);
      } catch {
        try {
          await winCfg.update("titleBarStyle", original, vscode.ConfigurationTarget.Global);
          await context.globalState.update(TITLEBAR_RESTART_SENTINEL_KEY, undefined);
        } catch {}
      }
    } catch {
    } finally {
      restartToggleInFlight = false;
    }
  };

  const electronRootPid = Number(process.env.VSCODE_PID) || 0;
  const electronBootMs = getProcessStartTimeMs(electronRootPid);
  let cachedMainJsCheck = { mtimeMs: -1, mainTxt: "" };
  // 激活后只读一次包内样式，避免同名旧标记把已升级的侧聊入口提前打开。
  const bundledGlassCss = context.extensionPath && withRegularFile(
    path.join(context.extensionPath, "themes", "glass.css"), (fd, st) => readUtf8Range(fd, 0, st.size)
  );
  // 检测各家扩展安装状态与毛玻璃悬浮轨 CSS 内存生效状态，同步更新视图 `when` 上下文键
  // 安装更新可能原子替换 main.js，同一文件描述符提供缓存身份、时间和实际内容。
  const readInstalledMain = mainPath => withRegularFile(mainPath, (fd, st) => {
    const revision = [st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size].join(":");
    if (cachedMainJsCheck.revision !== revision) {
      cachedMainJsCheck = { revision, mtimeMs: Math.floor(st.mtimeMs || 0), mainTxt: readUtf8Range(fd, 0, st.size) };
    }
    return cachedMainJsCheck;
  });
  const syncSideChatDropzoneContexts = () => {
    const hasAgy = Boolean(vscode.extensions.getExtension("google.google-antigravity"));
    const hasCodex = Boolean(vscode.extensions.getExtension("openai.chatgpt"));
    const hasClaude = Boolean(vscode.extensions.getExtension("Anthropic.claude-code"));
    let vibrancyActive = false;
    try {
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      const appRoot = vscode.env.appRoot || "";
      const mainJsPath = appRoot ? path.join(appRoot, "out", "main.js") : "";
      const installed = vibExt && mainJsPath && readInstalledMain(mainJsPath);
      if (installed && containsGlassStyle(installed.mainTxt, bundledGlassCss)) {
        const {mtimeMs} = installed;
        const stamp = readVibrancySideDropzoneStamp();
        const liveState = evaluateVibrancySideDropzoneLiveState({
          mainJsText: installed.mainTxt,
          mainJsMtimeMs: mtimeMs,
          electronPid: electronRootPid,
          electronBootMs,
          stamp,
        });
        vibrancyActive = liveState.liveInMemory;
        const explorerStamp = readVibrancyMarkerStamp(VIBRANCY_EXPLORER_SCRATCH_MARKER);
        const explorerLiveState = evaluateVibrancyMarkerLiveState({
          marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
          mainJsText: installed.mainTxt,
          mainJsMtimeMs: mtimeMs,
          electronPid: electronRootPid,
          electronBootMs,
          stamp: explorerStamp,
        });
        if (liveState.needsElectronRestart) {
          const patchKey = `${stamp?.marker || VIBRANCY_SIDE_DROPZONE_MARKER}:${stamp?.patchedAtMs || mtimeMs}:${electronRootPid}`;
          triggerNativeElectronRestartPromptOnce(patchKey).catch(() => {});
        } else if (explorerLiveState.needsElectronRestart) {
          const patchKey = `${VIBRANCY_EXPLORER_SCRATCH_MARKER}:${explorerStamp?.patchedAtMs || mtimeMs}:${electronRootPid}`;
          triggerNativeElectronRestartPromptOnce(patchKey).catch(() => {});
        }
      }
    } catch {}
    Promise.resolve(
      vscode.commands.executeCommand("setContext", "harnessHub.hasAntigravityExt", hasAgy)
    ).catch(() => {});
    Promise.resolve(
      vscode.commands.executeCommand("setContext", "harnessHub.hasCodexExt", hasCodex)
    ).catch(() => {});
    Promise.resolve(
      vscode.commands.executeCommand("setContext", "harnessHub.hasClaudeExt", hasClaude)
    ).catch(() => {});
    Promise.resolve(
      vscode.commands.executeCommand("setContext", "harnessHub.vibrancyCssActive", vibrancyActive)
    ).catch(() => {});
    bridge.sideChatSetup.glassActive = vibrancyActive;
    if (hasClaude && vibrancyActive) void bridge.sideChatSetup.offerClaudeLook();
  };
  syncSideChatDropzoneContexts();

  const welcomePanel = new NexusDashboardController(
    context.extensionUri,
    registry,
    bridge,
    resolveActiveHarness,
    () => {
      invalidateGitCache();
      registry.invalidateAll();
      viewProvider.pushState(false, true);
      refreshSideDropzones(true);
    },
    bridge.getDeepReadCoordinator(),
    () => viewProvider
  );

  // 发起不污染当前会话历史的跨模型 `/side` 临时旁路咨询
  const handleQuickSideQuestion = (opts = {}) =>
    bridge.askQuickSideQuestion(registry, {
      ...opts,
      preferredHarness: resolveActiveHarness(),
    });

  viewProvider.setActionHandlers({
    captureVisibleReader: key => sessionGroups.captureVisibleReader(key),
    onEnsureStandaloneWorkspace: (pendingAction = null) =>
      ensureStandaloneWorkspaceMounted({ force: true, pendingAction }),
  });

  viewProvider.setOnSessionFocusChanged(() => {
    refreshSideDropzones(false);
  });
  viewProvider.setOnHubSelectionChanged(() => welcomePanel.pushNexusState(true));
  viewProvider.setOnDataMutated(() => {
    welcomePanel.pushNexusState(true);
    refreshSideDropzones(true);
  });
  viewProvider.setOnInternalFileDragState(syncSideDropzonesExternalDrag);
  welcomePanel.setOnInternalFileDragState(syncSideDropzonesExternalDrag);

  // 切换活跃模型并按用户首选启动模式打开对应的右侧 Side Chat 或终端 CLI
  const launchHarness = async (harnessId, options = {}) => {
    const { launchMode } = readHubConfig();
    if (
      (harnessId === "codex" || (options?.isNew && !options?.projectPath)) &&
      (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0)
    ) {
      if (
        await ensureStandaloneWorkspaceMounted({
          force: true,
          pendingAction: {
            type: options?.isNew ? "newSession" : "openSession",
            harness: harnessId,
            sessionId: options?.sessionId || "",
            projectPath: options?.projectPath || "",
          },
        })
      ) {
        return;
      }
    }
    viewProvider.setActiveHarness(harnessId);
    const res = await registry.launch(harnessId, vscode, bridge, { mode: launchMode, ...options });
    welcomePanel.pushNexusState(true);
    refreshSideDropzones(false);
    if (!res.ok) {
      vscode.window.showWarningMessage(res.error || `Unable to launch ${registry.getLabel(harnessId)}`);
    }
  };

  // 本地会话和文件变动只更新工作状态。订阅源由简报自己的刷新按钮和计时器管理。
  const refreshSessions = (retryFolders = false) => {
    invalidateGitCache();
    registry.invalidateAll();
    viewProvider.pushState(false, true, retryFolders);
    welcomePanel.pushNexusState(true);
    refreshSideDropzones(true);
  };

  const sessionGroups = new SessionGroupController({
    vscode, registry, getConfig: readHubConfig,
    selectTarget: key => viewProvider.selectHubRow(key),
    getSessionScope: key => viewProvider.getSessionScope(key),
    onReviewed: (key, at) => viewProvider.markMergeReviewed(key, at),
    // 合并提示只说明实际的文件操作。用户主动查看时才读取历史，保留当前聊天和输入焦点。
    onMerged: (title, group) => {
      const { added, moved } = group.lastMerge;
      const message = `Merged into “${title}” · +${added} ${added === 1 ? "chat" : "chats"} · ${moved} ${moved === 1 ? "file" : "files"} moved · No Git merge`;
      void vscode.window.showInformationMessage(message, "View progress").then(choice => {
        if (choice) return sessionGroups.openMemory(group.targetKey, group);
      }).catch(error => vscode.window.showWarningMessage(error.message));
    },
    refresh: refreshSessions,
    continueTarget: session => viewProvider.openNativeSession(session.harness, session.id, session.projectPath),
  });

  let tabIdleTimer = null;
  let configReloadTimer = null;
  let autoSyncingVibrancyAt = 0;
  const activatedAt = Date.now();
  const reloadWatcher = createReloadPromptWatcher(context, bridge);
  const { readPaperDeepReadSignal } = require("./core/papersWithCodeLoop");
  let lastHandledPaperSignalId = readPaperDeepReadSignal()?.id || "";
  const checkPaperDeepReadSignal = () => {
    const sig = readPaperDeepReadSignal();
    if (!sig || !sig.id || sig.id === lastHandledPaperSignalId) return;
    if (sig.timestamp && sig.timestamp < activatedAt - 2000) {
      lastHandledPaperSignalId = sig.id;
      return;
    }
    lastHandledPaperSignalId = sig.id;
    void bridge.openPapersWithCodeInCenter?.(sig.papersWithCodeUrl, { preserveFocus: true });
  };

  // 启动时自动聚焦挂载在原生 Explorer 栏内的 Agent Sessions 视图，使无文件夹窗口与常规项目窗口都直接在 Explorer 中呈现完整多模型会话树
  const revealPrimarySidebarHub = () => {
    if (readHubConfig().takeOverPrimarySidebar === false) return;
    Promise.resolve(
      vscode.commands.executeCommand("harnessHub.sessionsView.focus", { preserveFocus: true })
    ).catch(() => {
      Promise.resolve(
        vscode.commands.executeCommand("workbench.view.explorer")
      ).catch(() => {});
    });
  };

  // 仅维护用户已启用的 Hub 样式。机器上已有别的 Vibrancy 主题时，先提供相同的启用入口。
  const hasHubGlassImport = () => {
    const imports = vscode.workspace.getConfiguration("vscode_vibrancy").inspect("imports")?.globalValue;
    if (!Array.isArray(imports)) return false;
    const dest = path.join(resolveConfigPaths().hubStateDir, "glass.css");
    const source = path.join(context.extensionPath, "themes", "glass.css");
    return imports.some(fp => isHubManagedGlass(fp, dest, source));
  };

  const ensureOutOfBoxWorkbenchParity = async ({ interactiveInstall = false } = {}) => {
    try {
      const extRoot = context.extensionPath || "";
      if (!extRoot) return;
      const srcGlass = path.join(extRoot, "themes", "glass.css");
      const srcSettings = path.join(extRoot, "themes", "settings.glass.json");
      const { hubStateDir } = resolveConfigPaths();
      const destGlass = path.join(hubStateDir, "glass.css");

      if (fs.existsSync(srcGlass)) {
        fs.mkdirSync(hubStateDir, { recursive: true, mode: 0o700 });
        const needCopy =
          !fs.existsSync(destGlass) ||
          fs.readFileSync(srcGlass, "utf8") !== fs.readFileSync(destGlass, "utf8");
        if (needCopy) {
          atomicWriteTextSync(destGlass, fs.readFileSync(srcGlass, "utf8"));
        }
      }

      if (!interactiveInstall && !hasHubGlassImport()) {
        if (!context.globalState.get("harnessHub.glassOnboardingPrompted", false)) {
          await context.globalState.update("harnessHub.glassOnboardingPrompted", true);
          vscode.window
            .showInformationMessage(
              "Enable Liquid Glass for seamless Side Chat layout and automatic themes? Vibrancy updates VS Code application files and requires a restart.",
              "Enable Frosted Glass",
              "Later"
            )
            .then((choice) => {
              if (choice === "Enable Frosted Glass") {
                ensureOutOfBoxWorkbenchParity({ interactiveInstall: true }).catch(() => {});
              }
            });
        }
        return;
      }

      let vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      if (!vibExt && interactiveInstall) {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Multi-Harness Hub: Installing frosted-glass engine (Vibrancy Continued)…",
          },
          async () => {
            await vscode.commands.executeCommand(
              "workbench.extensions.installExtension",
              "illixion.vscode-vibrancy-continued"
            );
          }
        );
        vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      }

      if (vibExt) {
        // 预检 macOS「隐私与安全性 -> App 管理」对 VS Code app/out/main.js 的写权限，被拦截时一键引导打开系统权限面板
        const appRoot = vscode.env.appRoot || "";
        const mainJsPath = appRoot ? path.join(appRoot, "out", "main.js") : "";
        if (interactiveInstall && mainJsPath) {
          if (
            process.platform === "darwin" &&
            (mainJsPath.startsWith("/Volumes/") || mainJsPath.includes("/AppTranslocation/"))
          ) {
            await vscode.window.showWarningMessage(
              "Visual Studio Code is running from a read-only DMG or AppTranslocation mount. Drag 'Visual Studio Code.app' into /Applications and relaunch before enabling Liquid Glass."
            );
            return;
          }
          try {
            const fd = fs.openSync(mainJsPath, "r+");
            fs.closeSync(fd);
          } catch (error) {
            if (error.code !== "ENOENT") {
              if (process.platform === "darwin") {
                const btn = await vscode.window.showWarningMessage(
                  "macOS requires 'App Management' permission for Visual Studio Code to apply Liquid Glass translucency. Enable Visual Studio Code in System Settings -> Privacy & Security -> App Management, then run this again.",
                  "Open Privacy Settings"
                );
                if (btn === "Open Privacy Settings") {
                  await vscode.env.openExternal(
                    vscode.Uri.parse(
                      "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles"
                    )
                  );
                }
                return;
              }
              await vscode.window.showWarningMessage(
                `Visual Studio Code installation directory (${path.dirname(mainJsPath)}) is read-only. Grant write permission to your user account or run VS Code once with elevated privileges to apply Liquid Glass.`
              );
              return;
            }
          }
        }

        if (fs.existsSync(srcSettings)) {
          const glassSpec = JSON.parse(fs.readFileSync(srcSettings, "utf8"));
          const wbCfg = vscode.workspace.getConfiguration("workbench");
          const curColors = wbCfg.inspect("colorCustomizations")?.globalValue || {};
          const specColors = glassSpec["workbench.colorCustomizations"] || {};
          let colorNeedsSeed = false;
          const mergedColors = { ...curColors };
          for (const [scopeKey, tokens] of Object.entries(specColors)) {
            if (!mergedColors[scopeKey] || typeof mergedColors[scopeKey] !== "object") {
              mergedColors[scopeKey] = tokens;
              colorNeedsSeed = true;
            } else if (tokens && typeof tokens === "object") {
              mergedColors[scopeKey] = { ...mergedColors[scopeKey] };
              for (const [tokKey, tokVal] of Object.entries(tokens)) {
                if (mergedColors[scopeKey][tokKey] === undefined) {
                  mergedColors[scopeKey][tokKey] = tokVal;
                  colorNeedsSeed = true;
                }
              }
            }
          }
          if (colorNeedsSeed) {
            await wbCfg.update("colorCustomizations", mergedColors, vscode.ConfigurationTarget.Global);
          }
        }

        if (interactiveInstall) {
          const winCfg = vscode.workspace.getConfiguration("window");
          await winCfg.update("autoDetectColorScheme", true, vscode.ConfigurationTarget.Global);
          if (winCfg.inspect("systemColorTheme")?.globalValue !== undefined) {
            await winCfg.update("systemColorTheme", undefined, vscode.ConfigurationTarget.Global);
          }
          const wbCfg = vscode.workspace.getConfiguration("workbench");
          await wbCfg.update(
            "preferredLightColorTheme",
            "Liquid Glass Light",
            vscode.ConfigurationTarget.Global
          );
          await wbCfg.update(
            "preferredDarkColorTheme",
            "Liquid Glass Dark",
            vscode.ConfigurationTarget.Global
          );
          const curKind = vscode.window.activeColorTheme?.kind;
          const isLightNow =
            curKind === vscode.ColorThemeKind?.Light ||
            curKind === vscode.ColorThemeKind?.HighContrastLight;
          await wbCfg.update(
            "colorTheme",
            isLightNow ? "Liquid Glass Light" : "Liquid Glass Dark",
            vscode.ConfigurationTarget.Global
          );
        }

        const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
        const userImports = vibCfg.inspect("imports")?.globalValue;
        const curImports = Array.isArray(userImports) ? userImports : [];
        const nextImports = syncGlassImports(curImports, destGlass, srcGlass);
        if (JSON.stringify(nextImports) !== JSON.stringify(curImports)) {
          autoSyncingVibrancyAt = Date.now();
          await vibCfg.update("imports", nextImports, vscode.ConfigurationTarget.Global);
        }
        const desiredType = process.platform === "win32" ? "acrylic" : "under-window";
        if (!vibCfg.get("type")) {
          autoSyncingVibrancyAt = Date.now();
          await vibCfg.update("type", desiredType, vscode.ConfigurationTarget.Global);
        }
        for (const [k, v] of [
          ["theme", "Custom theme (use imports)"],
          ["preferredLightTheme", "Custom theme (use imports)"],
          ["preferredDarkTheme", "Custom theme (use imports)"],
          ["enableAutoTheme", true],
          ["disableColorCustomizations", true],
          ["fixChecksums", true],
        ]) {
          if (vibCfg.get(k) !== v) {
            autoSyncingVibrancyAt = Date.now();
            await vibCfg.update(k, v, vscode.ConfigurationTarget.Global);
          }
        }
        if (interactiveInstall) await maybeRefreshVibrancyBundle(true);
      } else if (interactiveInstall) {
        vscode.window.showWarningMessage(
          "Vibrancy is unavailable. Check the extension is enabled, reload the window and run Harness Hub: Enable Liquid Glass again."
        );
      }
    } catch {
      if (interactiveInstall) showGlassUpdateWarning();
    }
  };

  // 拒绝授权或其他窗口正在更新时，保留不依赖悬浮层的附件入口。
  const showGlassUpdateWarning = () => vscode.window.showWarningMessage(
    "Hub could not verify the Liquid Glass update. Retry with Harness Hub: Enable Liquid Glass. " +
    "The Attach Files or Folders command is still available."
  );

  // 首次安装、升级和手动修复共用回读校验。相同进程内的失败只提示一次，手动重试始终可用。
  let updatingGlass = false;
  const maybeRefreshVibrancyBundle = async (force = false) => {
    const hasVibrancy = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
    if (!hasVibrancy || updatingGlass) return;
    const warningKey = "harnessHub.glassUpdateWarning";
    const processKey = electronRootPid || vscode.env.sessionId;
    const warningId = `${processKey}:${context.extension?.packageJSON?.version}`;
    if (!force && context.globalState.get(warningKey) === warningId) return;

    updatingGlass = true;
    try {
      const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
      const managed = hasHubGlassImport();
      if (!managed && !force) return;
      const mainJsPath = vscode.env.appRoot && path.join(vscode.env.appRoot, "out", "main.js");
      if (!managed || !mainJsPath || !bundledGlassCss) throw new Error("Missing Liquid Glass resources");

      const verified = await ensureGlassBundle({
        css: bundledGlassCss,
        theme: vibCfg.get("theme", ""),
        force,
        readMain: () => readInstalledMain(mainJsPath)?.mainTxt,
        update: async () => {
          const result = await vscode.commands.executeCommand("extension.updateVibrancy");
          cachedMainJsCheck = { mtimeMs: -1, mainTxt: "" };
          return result;
        },
        recordChange: () => {
          // 标记名不变也可能更新了规则，旧时间戳无法证明当前 Electron 已加载新样式。
          recordVibrancySideDropzoneStamp({ patchedDuringPid: electronRootPid });
          recordVibrancyMarkerStamp({
            marker: VIBRANCY_EXPLORER_SCRATCH_MARKER, patchedDuringPid: electronRootPid,
          });
        },
      });
      if (!verified) throw new Error("Vibrancy did not apply the current Hub stylesheet");
      if (context.globalState.get(warningKey)) await context.globalState.update(warningKey, undefined);
    } catch {
      Promise.resolve(context.globalState.update(warningKey, warningId)).catch(() => {});
      showGlassUpdateWarning();
    } finally {
      updatingGlass = false;
      syncSideChatDropzoneContexts();
    }
  };

  let lastAutoThemeCheckAt = 0;

  // 启用跟随系统外观后，检查浅色与深色主题及 Vibrancy 的导入设置。
  const ensureSunriseSunsetAutoTheme = () => {
    try {
      const hubCfg = vscode.workspace.getConfiguration("harnessHub");
      if (hubCfg.get("autoFollowSystemTheme", true) === false) return;
      const skinPref = String(hubCfg.get("frostedGlassTheme", "auto") || "auto").toLowerCase();
      if (skinPref === "adaptive") return;

      const now = Date.now();
      if (now - lastAutoThemeCheckAt < 8000) return;
      lastAutoThemeCheckAt = now;

      const wbCfg = vscode.workspace.getConfiguration("workbench");
      const currentTheme = String(wbCfg.get("colorTheme") || "");
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      const activeIsLiquidGlass = !currentTheme || currentTheme.startsWith("Liquid Glass");
      // 若用户已主动切换到任何非 Liquid Glass 主题（包括 VS Code 默认主题或第三方主题），尊重用户选择并自动由自适应主题引擎无缝承接，绝不强行改回 Liquid Glass
      if (!activeIsLiquidGlass && skinPref !== "frosted") {
        return;
      }
      const usesLiquidGlass =
        activeIsLiquidGlass ||
        String(wbCfg.get("preferredLightColorTheme") || "").startsWith("Liquid Glass") ||
        String(wbCfg.get("preferredDarkColorTheme") || "").startsWith("Liquid Glass");
      if (!usesLiquidGlass && !(vibExt && hasHubGlassImport())) {
        return;
      }

      const winCfg = vscode.workspace.getConfiguration("window");
      if (winCfg.get("autoDetectColorScheme") !== true) {
        autoSyncingVibrancyAt = Date.now();
        Promise.resolve(
          winCfg.update("autoDetectColorScheme", true, vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }
      const sysThemeInspected = winCfg.inspect("systemColorTheme");
      if (
        sysThemeInspected?.globalValue === "light" ||
        sysThemeInspected?.globalValue === "dark"
      ) {
        autoSyncingVibrancyAt = Date.now();
        Promise.resolve(
          winCfg.update("systemColorTheme", undefined, vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }

      let prefLight = String(wbCfg.get("preferredLightColorTheme") || "");
      let prefDark = String(wbCfg.get("preferredDarkColorTheme") || "");

      if (
        !prefLight ||
        /dark/i.test(prefLight) ||
        prefLight === "Light+" ||
        prefLight === "Default Light+" ||
        prefLight === "Default Light Modern"
      ) {
        prefLight = "Liquid Glass Light";
        Promise.resolve(
          wbCfg.update("preferredLightColorTheme", prefLight, vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }
      if (
        !prefDark ||
        /light/i.test(prefDark) ||
        prefDark === "Dark+" ||
        prefDark === "Default Dark+" ||
        prefDark === "Default Dark Modern"
      ) {
        prefDark = "Liquid Glass Dark";
        Promise.resolve(
          wbCfg.update("preferredDarkColorTheme", prefDark, vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }

      if (vibExt) {
        const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
        const hasGlassImport = (vibCfg.get("imports") || []).some((p) =>
          String(p || "").endsWith("glass.css")
        );
        if (hasGlassImport) {
          const customImportTheme = "Custom theme (use imports)";
          for (const key of ["theme", "preferredLightTheme", "preferredDarkTheme"]) {
            if (vibCfg.get(key) !== customImportTheme) {
              autoSyncingVibrancyAt = Date.now();
              Promise.resolve(
                vibCfg.update(key, customImportTheme, vscode.ConfigurationTarget.Global)
              ).catch(() => {});
            }
          }
        }
      }

      // 仅当用户当前使用的是 Liquid Glass（或显式设为 frosted 模式）时才自动跟随日出日落切换，其他任何主题一律原样保留并无感自动适配
      const canAutoManageActiveTheme = (themeName) =>
        !themeName ||
        themeName.startsWith("Liquid Glass") ||
        skinPref === "frosted";

      if (process.platform === "darwin") {
        execFile(
          "/usr/bin/defaults",
          ["read", "-g", "AppleInterfaceStyle"],
          { timeout: 1200 },
          (err, stdout) => {
            const osIsDark = !err && /dark/i.test(String(stdout || ""));
            const targetTheme = osIsDark ? prefDark : prefLight;
            const liveTheme = String(wbCfg.get("colorTheme") || "");
            if (targetTheme && liveTheme !== targetTheme && canAutoManageActiveTheme(liveTheme)) {
              Promise.resolve(
                wbCfg.update("colorTheme", targetTheme, vscode.ConfigurationTarget.Global)
              ).catch(() => {});
            }
          }
        );
      } else {
        const curKind = vscode.window.activeColorTheme?.kind;
        const isLightNow =
          curKind === vscode.ColorThemeKind?.Light ||
          curKind === vscode.ColorThemeKind?.HighContrastLight;
        const targetTheme = isLightNow ? prefLight : prefDark;
        if (targetTheme && currentTheme !== targetTheme && canAutoManageActiveTheme(currentTheme)) {
          Promise.resolve(
            wbCfg.update("colorTheme", targetTheme, vscode.ConfigurationTarget.Global)
          ).catch(() => {});
        }
      }
    } catch {}
  };

  // 在 VS Code 切换深浅色主题时保持 Vibrancy 自定义导入配置与当前配色模式一致
  const syncVibrancyWithActiveTheme = (activeColorTheme = vscode.window.activeColorTheme) => {
    try {
      if (!hasHubGlassImport()) return;
      const kind = activeColorTheme?.kind;
      const isLight =
        kind === vscode.ColorThemeKind.Light ||
        kind === vscode.ColorThemeKind.HighContrastLight;
      const winCfg = vscode.workspace.getConfiguration("window");
      const targetSys = isLight ? "light" : "dark";
      if (!winCfg.get("autoDetectColorScheme") && winCfg.get("systemColorTheme") !== targetSys) {
        autoSyncingVibrancyAt = Date.now();
        Promise.resolve(
          winCfg.update("systemColorTheme", targetSys, vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      if (vibExt) {
        const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
        const currentVibTheme = String(vibCfg.get("theme") || "");
        if (currentVibTheme === "Custom theme (use imports)") {
          return;
        }
        if (vibCfg.get("type") || (vibCfg.get("imports") || []).length > 0) {
          const targetVib = String(
            (isLight ? vibCfg.get("preferredLightTheme") : vibCfg.get("preferredDarkTheme")) ||
              (isLight ? "Default Light" : "Default Dark")
          );
          if (currentVibTheme !== targetVib) {
            autoSyncingVibrancyAt = Date.now();
            Promise.resolve(
              vibCfg.update("theme", targetVib, vscode.ConfigurationTarget.Global)
            ).catch(() => {});
          }
        }
      }
    } catch {}
  };

  // 当 VS Code 处于无文件夹空白窗口（`workspaceFolders` 为空）时，自动挂载中立独立对话目录 `~/.multi-harness-hub/Conversations`：
  // 1) OpenAI Codex 侧栏扩展在 VS Code 中硬编码 `canUseProjectlessThreads: false`，一旦 `workspaceFolders` 为空就会弹窗报错 "Unable to send message — Please open a folder or workspace to continue"；
  // 2) 独立聊天与附件继续使用该目录。glass.css 根据独立工作区标记收起原生目录栏。
  // 3) 若多根工作区中同时存在真实项目目录与该中立草稿目录，则自动原地移除草稿目录保持多根工作区纯净。
  const pendingMount = createPostMountActions(
    context.globalState, windowIdentity, resolveStandaloneWorkspaceDir()
  );
  const mountTimeKey = "harnessHub.lastStandaloneAutoMountAt." + windowIdentity;
  const ensureStandaloneWorkspaceMounted = async ({ force = false, pendingAction = null } = {}) => {
    try {
      if (!force && readHubConfig().autoMountStandaloneWorkspace === false) return false;
      if (vscode.env?.remoteName) return false;
      if (vscode.workspace.workspaceFile) return false;
      const folders = vscode.workspace.workspaceFolders;
      if (Array.isArray(folders) && folders.length > 1) {
        const hasRealFolder = folders.some((f) => {
          const fp = f?.uri?.fsPath || "";
          return fp && fp !== resolveStandaloneWorkspaceDir();
        });
        if (hasRealFolder && typeof vscode.workspace.updateWorkspaceFolders === "function") {
          for (let idx = folders.length - 1; idx >= 0; idx--) {
            const fp = folders[idx]?.uri?.fsPath || "";
            if (fp && fp === resolveStandaloneWorkspaceDir()) {
              try {
                vscode.workspace.updateWorkspaceFolders(idx, 1);
              } catch {}
            }
          }
        }
        return false;
      }
      if (Array.isArray(folders) && folders.length > 0) return false;

      const hasDirtyTab = (vscode.window.tabGroups?.all || []).some((g) =>
        (g?.tabs || []).some((t) => Boolean(t?.isDirty))
      );
      if (hasDirtyTab) return false;

      const cooldownMs = force ? 2500 : 8000;
      const lastMountAt = Number(
        context.globalState.get(mountTimeKey, 0) || 0
      );
      if (Date.now() - lastMountAt < cooldownMs) return false;

      const standaloneDir = ensureStandaloneWorkspaceDir();
      if (!standaloneDir || !fs.existsSync(standaloneDir)) return false;

      if (pendingAction && typeof pendingAction === "object") {
        if (!await pendingMount.save(pendingAction)) return false;
      }
      await context.globalState.update(mountTimeKey, Date.now());
      try {
        await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(standaloneDir), {
          forceNewWindow: false,
          forceReuseWindow: true,
        });
      } catch {
        await pendingMount.clear();
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const earlySidebarTimer = setTimeout(revealPrimarySidebarHub, 60);
  const startupTimer = setTimeout(async () => {
    if (await ensureStandaloneWorkspaceMounted({ force: false })) return;
    revealPrimarySidebarHub();
    ensureOutOfBoxWorkbenchParity({ interactiveInstall: false })
      .catch(() => {})
      .finally(() => {
        ensureSunriseSunsetAutoTheme();
        maybeRefreshVibrancyBundle();
      });
    whenLocalWorkspaceTrusted(() => {
      ensureNativeThinkingEnabled();
      // 即使侧栏收起，也要在启动时发现上次关闭期间的目录移动。
      viewProvider.pushState(false, false);
      if (context.extensionPath) {
        registerBuiltinHubMcpServer({
          serverScriptPath: path.join(context.extensionPath, "src", "mcp", "hubMcpServer.js"),
        });
      }
      ensureMcpToolGuidanceInHarnesses();
    });
    bridge.ensureGlobalReaderModeConfigured().catch(() => {});
    sideChatHud.refreshFromCache();
    welcomePanel.showIfEmpty(true).catch(() => {});
    const pendingAct = await pendingMount.consume(vscode.workspace.workspaceFolders).catch(() => null);
    // 切换工作区前已明确指定的目标优先。普通重载只恢复本窗口上次选中的会话。
    if (!pendingAct) {
      await viewProvider.restoreSelectedSession();
    } else if (pendingAct.type === "openSession" && pendingAct.sessionId) {
      await viewProvider.openNativeSession(pendingAct.harness, pendingAct.sessionId, pendingAct.projectPath);
    } else {
      viewProvider.cancelSessionRestore();
      registry
        .launch(pendingAct.harness, vscode, bridge, {
          mode: "extension",
          sessionId: pendingAct.sessionId || null,
          nativeSessionOnly: Boolean(pendingAct.nativeSessionOnly),
          isNew: pendingAct.type === "newSession",
          projectPath: pendingAct.projectPath || "",
          modelLabel: pendingAct.modelLabel || "",
        })
        .catch(() => {});
    }
  }, 250);

  context.subscriptions.push(
    registry,
    bridge,
    sideChatHud,
    viewProvider,
    sessionGroups,
    ...sideDropzones,
    finderDrops,
    welcomePanel,
    htmlBrowserProvider,
    reloadWatcher,
    {
      dispose: () => {
        clearTimeout(earlySidebarTimer);
        clearTimeout(startupTimer);
        if (tabIdleTimer) clearTimeout(tabIdleTimer);
        if (configReloadTimer) clearTimeout(configReloadTimer);
      },
    },
    vscode.window.registerWebviewViewProvider("harnessHub.sessionsView", viewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    ...sideDropzones.map((dropzone) =>
      vscode.window.registerWebviewViewProvider(`harnessHub.sideDropzone.${dropzone._harness}`, dropzone, {
        webviewOptions: { retainContextWhenHidden: true },
      })
    ),
    vscode.extensions.onDidChange(() => {
      // 插件可在 Hub 启动后才安装。重新发现命令、能力和视图，无需等到下次打开工作区。
      syncSideChatDropzoneContexts();
      refreshSessions();
    }),
    vscode.window.registerCustomEditorProvider(HTML_BROWSER_VIEW_TYPE, htmlBrowserProvider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.tabGroups.onDidChangeTabs(() => {
      if (tabIdleTimer) clearTimeout(tabIdleTimer);
      tabIdleTimer = setTimeout(() => {
        tabIdleTimer = null;
        welcomePanel.onTabsChanged();
      }, 240);
    }),
    registry.createWatchers(() => {
      // 文件变化已在 Registry 内做过 60ms~180ms 合并防抖，这里直接通知左侧栏、右侧投递层和中央看板刷新
      checkPaperDeepReadSignal();
      viewProvider.scheduleRefresh(20);
      welcomePanel.pushNexusState(false);
      refreshSideDropzones(false);
    }),
    vscode.window.onDidChangeWindowState((winState) => {
      if (!winState.focused) {
        // Finder 保持前台时也能把文件拖入。失焦只结束由本窗口发起的拖动。
        for (const dropzone of sideDropzones) if (dropzone._externalDragActive) dropzone.setExternalDragActive(false);
      }
      if (winState.focused) {
        void bridge.sideChatSetup.offerClaudeLook();
        ensureSunriseSunsetAutoTheme();
        reloadWatcher.scheduleCheck(250);
        invalidateGitCache();
        viewProvider.pushState(false, false);
        welcomePanel.pushNexusState(false);
        refreshSideDropzones(false);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc?.uri?.scheme === "file" && doc.uri.fsPath) {
        invalidateGitCacheForPath(doc.uri.fsPath);
      } else {
        invalidateGitCache();
      }
      viewProvider.scheduleRefresh(120);
      if (isTrustedLocalWorkspace(vscode) && doc?.uri?.scheme === "file" && normalizePath(doc.uri.fsPath) === sharedRulesPath) {
        const res = syncGlobalRulesToHarnesses({ sourceFile: sharedRulesPath });
        if (res.ok) {
          vscode.window.setStatusBarMessage(
            `Global rules synced to ${res.syncedHarnesses.join(", ")}`,
            4000
          );
          bridge
            .promptReloadWindow(
              `Saved & synced shared global rules across ${res.syncedHarnesses.join(", ")}.`
            )
            .catch(() => {});
        }
      }
    }),
    vscode.workspace.onDidRenameFiles((ev) => {
      if (!isTrustedLocalWorkspace(vscode)) return;
      for (const item of ev.files || []) {
        if (item.oldUri?.scheme === "file" && item.newUri?.scheme === "file") {
          recordPathRemap(item.oldUri.fsPath, item.newUri.fsPath);
        }
      }
      viewProvider.onExternalFsMutated();
      welcomePanel.pushNexusState(true);
    }),
    vscode.workspace.onDidCreateFiles(() => {
      viewProvider.onExternalFsMutated();
      welcomePanel.pushNexusState(false);
    }),
    vscode.workspace.onDidDeleteFiles(() => {
      viewProvider.onExternalFsMutated();
      welcomePanel.pushNexusState(false);
    }),
    vscode.window.onDidChangeActiveColorTheme((ct) => {
      syncVibrancyWithActiveTheme(ct);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("harnessHub")) {
        registry.invalidateAll();
        if (e.affectsConfiguration("harnessHub.finderFileDrops")) configureFinderDrops();
        if (e.affectsConfiguration("harnessHub.enabledHarnesses")) void bridge.sideChatSetup.offerClaudeLook();
        viewProvider.pushState(false, true);
        refreshSideDropzones(true);
        if (e.affectsConfiguration("harnessHub.customFeeds")) {
          welcomePanel.refresh(true);
        }
      }
      if (e.affectsConfiguration("workbench.colorTheme")) {
        syncVibrancyWithActiveTheme(vscode.window.activeColorTheme);
      }
      // 跳过启动初始化和主题同步产生的配置事件，合并用户修改后的重启提醒。
      const nonVibrancyHostChanged =
        e.affectsConfiguration("harnessHub.enabledHarnesses") ||
        e.affectsConfiguration("claudeCode.preferredLocation");
      const manualVibrancyChanged =
        e.affectsConfiguration("vscode_vibrancy") && Date.now() - autoSyncingVibrancyAt > 1500;
      if (Date.now() - activatedAt > 2500 && (nonVibrancyHostChanged || manualVibrancyChanged)) {
        if (configReloadTimer) clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => {
          configReloadTimer = null;
          bridge
            .promptReloadWindow("Workbench or AI harness settings changed.")
            .catch(() => {});
        }, 600);
      }
    }),
    vscode.window.registerUriHandler({
      // 响应 `vscode://open-harness.multi-harness-hub/reload` 外部部署通知并弹出重载确认框
      handleUri(uri) {
        if (uri?.path === "/reload") {
          const params = new URLSearchParams(uri.query || "");
          const reason =
            params.get("reason") ||
            "Multi-Harness Hub configuration or extension package was updated.";
          bridge.promptReloadWindow(reason, { force: true }).catch(() => {});
        }
      },
    }),
    vscode.commands.registerCommand("harnessHub.enableLiquidGlass", () =>
      ensureOutOfBoxWorkbenchParity({ interactiveInstall: true })
    ),
    vscode.commands.registerCommand("harnessHub.toggleFrostedGlassTheme", async () => {
      const hubCfg = vscode.workspace.getConfiguration("harnessHub");
      const curMode = String(hubCfg.get("frostedGlassTheme", "auto") || "auto");
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: `${curMode === "auto" ? "$(check) " : ""}Auto Adapt (Recommended)`,
            description: "Liquid Glass mist on Liquid Glass themes; seamless native adaptation on any other theme",
            mode: "auto",
          },
          {
            label: `${curMode === "adaptive" ? "$(check) " : ""}Pure Host Theme Palette`,
            description: "Keep 100% of Multi-Harness Hub UI/UX & features while inheriting your active theme colors",
            mode: "adaptive",
          },
          {
            label: `${curMode === "frosted" ? "$(check) " : ""}Signature Frosted Glass Palette`,
            description: "Always use Liquid Glass Light / Dark frosted translucency",
            mode: "frosted",
          },
        ],
        { placeHolder: "Decouple Frosted Glass palette from Multi-Harness Hub UI/UX features" }
      );
      if (!picked) return;
      await hubCfg.update("frostedGlassTheme", picked.mode, vscode.ConfigurationTarget.Global);
      if (picked.mode === "frosted") {
        lastAutoThemeCheckAt = 0;
        ensureSunriseSunsetAutoTheme();
      }
      viewProvider.pushState(false, true);
      welcomePanel.pushNexusState(true);
      refreshSideDropzones(true);
    }),
    vscode.commands.registerCommand("harnessHub.reloadWorkbench", () =>
      bridge.promptReloadWindow("Reload window to apply the latest Multi-Harness Hub updates.", {
        force: true,
      })
    ),
    vscode.commands.registerCommand("harnessHub.openWelcome", () => welcomePanel.show(false)),
    vscode.commands.registerCommand("harnessHub.orchestrateAgents", () =>
      welcomePanel.show(false, "nexus")
    ),
    vscode.commands.registerCommand("harnessHub.omniSearch", () =>
      showOmniSearchPalette({ registry, bridge, viewProvider })
    ),
    vscode.commands.registerCommand("harnessHub.reviewGitDiff", () => {
      const uri = vscode.window.activeTextEditor?.document?.uri;
      if (uri && uri.scheme !== "file") return vscode.window.showWarningMessage("Select a local file to review.");
      return viewProvider.reviewGitDiffWithActiveAi({
        filePaths: uri ? [uri.fsPath] : [],
      });
    }),
    vscode.commands.registerCommand("harnessHub.sendSelectionToAi", () =>
      viewProvider.sendSelectionFeedbackToActiveAi()
    ),
    vscode.commands.registerCommand("harnessHub.collaborateOnResource", async (resourceUri) => {
      const targetUri = resourceUri || vscode.window.activeTextEditor?.document?.uri;
      if (targetUri && (targetUri.scheme !== "file" || !targetUri.fsPath)) {
        vscode.window.showWarningMessage("Select a local file or folder to collaborate.");
        return;
      }
      const fsPath = targetUri?.scheme === "file" ? targetUri.fsPath : "";
      let isDir = false;
      try {
        isDir = Boolean(fsPath && fs.statSync(fsPath).isDirectory());
      } catch {}
      await bridge.runCollaborativeAction(registry, {
        targetKind: isDir ? "project" : fsPath ? "file" : "project",
        projectPath: isDir ? fsPath : "",
        filePath: !isDir && fsPath ? fsPath : "",
        setActiveHarness: (h) => viewProvider.setActiveHarness(h),
        onCompleted: refreshSessions,
      });
    }),
    vscode.commands.registerCommand("harnessHub.openProjectMemory", () =>
      bridge.openProjectSharedMemory(registry)
    ),
    vscode.commands.registerCommand("harnessHub.useAsProject", async resource => {
      const result = await useResourceProject(vscode, resource || vscode.window.activeTextEditor?.document.uri);
      if (result.ok) {
        await vscode.commands.executeCommand("harnessHub.sessionsView.focus");
        viewProvider.revealProject(result.projectId, result.projectPath);
      } else if (!result.cancelled) {
        vscode.window.showWarningMessage(result.error);
      }
      return result;
    }),
    vscode.commands.registerCommand("harnessHub.newIsolatedWorktree", () =>
      bridge.promptAndCreateWorktree(registry).then((res) => {
        if (res?.ok) viewProvider.pushState(false, true);
      })
    ),
    vscode.commands.registerCommand("harnessHub.syncMcpAndRules", () =>
      bridge.showMcpAndRulesSyncMenu()
    ),
    vscode.commands.registerCommand("harnessHub.cleanOrphanedRecords", () =>
      viewProvider.cleanOrphanedRecordsInteractive()
    ),
    vscode.commands.registerCommand("harnessHub.askSideQuestion", () => {
      const activeFile = vscode.window.activeTextEditor?.document?.uri?.fsPath || "";
      return handleQuickSideQuestion({
        targetKind: activeFile ? "file" : "workspace",
        targetPath: activeFile,
        label: activeFile ? path.basename(activeFile) : "Workspace",
      });
    }),
    vscode.commands.registerCommand("harnessHub.previewAttachments", (resourceUri, selectedUris) => {
      if (!resourceUri && !selectedUris?.length && bridge.attachmentPreviews.openLatest()) return;
      return viewProvider.pickAndAttachFilesToSideChat({ resourceUri, selectedUris, previewOnly: true });
    }),
    vscode.commands.registerCommand("harnessHub.attachFilesToSideChat", (resourceUri, selectedUris) =>
      viewProvider.pickAndAttachFilesToSideChat({ resourceUri, selectedUris })
    ),
    vscode.commands.registerCommand("harnessHub.switchAntigravity", () =>
      launchHarness("antigravity")
    ),
    vscode.commands.registerCommand("harnessHub.switchCodex", () => launchHarness("codex")),
    vscode.commands.registerCommand("harnessHub.switchClaude", () => launchHarness("claude")),
    vscode.commands.registerCommand("harnessHub.mergeSessionHistories", (key, options) => sessionGroups.merge(key, options)),
    vscode.commands.registerCommand("harnessHub.mergeCodexSessions", id => sessionGroups.merge(id ? "codex:" + id : undefined)),
    vscode.commands.registerCommand("harnessHub.viewMergedHistory", (id, options) => sessionGroups.open(id, options)),
    vscode.commands.registerCommand("harnessHub.viewMergedMemory", key => sessionGroups.openMemory(key)),
    vscode.commands.registerCommand("harnessHub.dissolveHistoryGroup", id => sessionGroups.ungroup(id)),
    vscode.commands.registerCommand("harnessHub.refreshSessions", () => refreshSessions(true)),
    vscode.commands.registerCommand("harnessHub.setupWorkbench", () => {
      const snap = registry.loadAll();
      return bridge.showSetupWizard(registry, {
        sessions: snap.sessions,
        onCleanOrphans: () => viewProvider.cleanOrphanedRecordsInteractive(),
      });
    }),
    vscode.commands.registerCommand("harnessHub.quickSwitch", async () => {
      const { enabledHarnesses } = readHubConfig();
      const picks = [];
      for (const h of registry.getCatalog(vscode, enabledHarnesses)) {
        const caps = h.capabilities || {};
        const tag = caps.hasExtension ? "Side Chat" : caps.hasCli ? "CLI Terminal" : "Desktop";
        for (const m of h.models) {
          picks.push({
            label: m.label,
            description: `${h.name} · ${tag}`,
            harness: h.id,
            modelLabel: m.label,
          });
        }
      }
      const picked = await vscode.window.showQuickPick(picks, {
        placeHolder: "Select flagship model / harness (center editor stays on code)",
      });
      if (!picked) return;
      await launchHarness(picked.harness, { modelLabel: picked.modelLabel });
    })
  );
}

// VS Code 通过 context.subscriptions 统一释放窗口资源。
module.exports = {
  activate,
};
