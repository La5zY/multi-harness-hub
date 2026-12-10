/**
 * 插件主入口：负责初始化三大模型适配器、左侧会话面板、中央 Nexus 看板、状态栏与全局快捷键。
 */
"use strict";

const { syncGlassImports, isHubManagedGlass, wrapGlassStyle } = require("./core/glassImports");
const { atomicWriteTextSync } = require("./core/types");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const vscode = require("vscode");
const { ProviderRegistry } = require("./providers/registry");
const { WorkspaceBridge, readHubConfig, detectActiveSideChatHarness } = require("./services/workspaceBridge");
const { registerSideChatWindow } = require("./core/sideChatTransport");
const { sendCodexHandoff } = require("./services/codexHandoff");
const { SessionGroupController } = require("./services/sessionGroupController");
const { SessionsViewProvider } = require("./services/sessionsViewProvider");
const { SideChatTurnRailProvider } = require("./services/sideChatTurnRailProvider");
const { WelcomePanelController } = require("./services/welcomePanel");
const {
  HTML_BROWSER_VIEW_TYPE,
  HtmlBrowserEditorProvider,
} = require("./services/htmlBrowserEditor");
const {
  SideChatTelemetryHud,
  showOmniSearchPalette,
  showTurnDirectoryPalette,
} = require("./services/hudAndSearch");
const { invalidateGitCache } = require("./core/git");
const { recordPathRemap } = require("./core/fileTreeSync");
const { normalizePath, resolveStandaloneWorkspaceDir, ensureStandaloneWorkspaceDir } = require("./core/types");
const {
  VIBRANCY_TURN_RAIL_MARKER,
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
  recordVibrancyTurnRailStamp,
  readVibrancyTurnRailStamp,
  getProcessStartTimeMs,
  evaluateVibrancyMarkerLiveState,
  evaluateVibrancyTurnRailLiveState,
} = require("./core/mcpSync");

// 在 Antigravity 扩展执行 `registerStaticCommandsFromPackageJson()` 之前，向其内存态清单补齐原生轮次上下跳转命令：
// 原因：Antigravity 启动早期调用 `ListCommands` 时前端 React 尚未完成挂载，导致未写入静态清单的 `jumpToPreviousTurn` / `jumpToNextTurn` 漏注册。
function ensureAntigravityDynamicTurnCommandsSeeded(vscodeApi = vscode) {
  try {
    const getExt = vscodeApi?.extensions?.getExtension;
    if (typeof getExt !== "function") return false;
    const agyExt =
      getExt.call(vscodeApi.extensions, "Google.google-antigravity") ||
      getExt.call(vscodeApi.extensions, "google.google-antigravity");
    const pkgJson = agyExt?.packageJSON;
    if (!pkgJson || typeof pkgJson !== "object") return false;
    if (!pkgJson.contributes || typeof pkgJson.contributes !== "object") {
      pkgJson.contributes = {};
    }
    if (!Array.isArray(pkgJson.contributes.commands)) {
      pkgJson.contributes.commands = [];
    }
    const cmds = pkgJson.contributes.commands;
    let seeded = false;
    for (const [command, title] of [
      ["antigravity.dynamic.conversationView.jumpToPreviousTurn", "Jump to Previous Prompt"],
      ["antigravity.dynamic.conversationView.jumpToNextTurn", "Jump to Next Prompt"],
    ]) {
      if (!cmds.some((c) => c && c.command === command)) {
        cmds.push({ command, title, category: "Antigravity" });
        seeded = true;
      }
    }
    return seeded;
  } catch {
    return false;
  }
}

// 模块加载阶段立即同步补齐，确保与 `onView:antigravity.panel` 同批加载时百分百早于 Antigravity 的 `activate()` 执行
ensureAntigravityDynamicTurnCommandsSeeded();

// 监听插件覆盖重装（同版本号 `--force` VSIX 安装）与 CLI 部署信号（~/.multi-harness-hub/reload-signal.json）：
// 为什么监听父级 extensions 目录而不是 context.extensionPath 本身：
// `code --install-extension --force` 会解压到临时目录后原子替换原目录 inode，直接 watch 旧目录句柄会在替换后失效；
// 监听父目录 `extensions.json` / `multi-harness-hub` 事件配合 450ms 防抖合并，可在安装彻底落盘后精准弹出一次重启确认框。
// Watch parent extensions dir & `~/.multi-harness-hub/reload-signal.json` so same-version VSIX reinstalls and CLI deploys auto-pop a Reload prompt.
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

// 持久化每家模型专属长驻会话（如「AI 情报精读」和「AI 代码审查」）的会话 ID：
// 同时维护进程内同步内存镜像 `memMap`，避免连续点击时因 `globalState.update` 异步落盘延迟而读到空 ID 误开新对话框
// Persist dedicated long-lived session IDs per harness with a synchronous in-memory mirror to prevent back-to-back race conditions
function makeSessionStore(globalState, storageKey) {
  const initial = globalState.get(storageKey, {});
  const memMap = initial && typeof initial === "object" ? { ...initial } : {};
  return {
    get: (harnessId) => {
      if (memMap[harnessId]) return String(memMap[harnessId]);
      const map = globalState.get(storageKey, {});
      return map && typeof map === "object" ? String(map[harnessId] || "") : "";
    },
    set: async (harnessId, sessionId) => {
      const clean = String(sessionId || "").trim();
      memMap[harnessId] = clean;
      const prev = globalState.get(storageKey, {});
      const next = { ...(prev && typeof prev === "object" ? prev : {}), [harnessId]: clean };
      await globalState.update(storageKey, next);
    },
  };
}

// 维护每条会话的“最后已读时间戳”（自动裁剪保留最近 400 条），用于准确计算左侧栏未读圆点提醒
function makeSeenSessionStore(globalState) {
  const KEY = "harnessHub.seenSessions";
  const INIT_KEY = "harnessHub.seenSessionsInitialized";
  const rawInitial = globalState.get(KEY, {});
  let memMap = rawInitial && typeof rawInitial === "object" ? { ...rawInitial } : {};
  let initialized = Boolean(globalState.get(INIT_KEY, false));

  // 按时间戳保留最近活跃的前 N 条记录，防止全局持久化字典无限膨胀
  const capEntries = (obj, max = 400) => {
    const entries = Object.entries(obj);
    return entries.length > max
      ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, max))
      : obj;
  };

  return {
    get: (sessionKey) => Number(memMap[sessionKey] || 0),
    seedIfUninitialized: (sessions) => {
      if (initialized) return;
      initialized = true;
      const seeded = {};
      const now = Date.now();
      for (const s of sessions || []) {
        if (s?.harness && s?.id) {
          seeded[`${s.harness}:${s.id}`] = Math.max(now, Number(s.updatedAt) || 0);
        }
      }
      memMap = capEntries(seeded);
      Promise.resolve(globalState.update(KEY, memMap)).catch(() => {});
      Promise.resolve(globalState.update(INIT_KEY, true)).catch(() => {});
    },
    markSeen: async (sessionKey, ts = Date.now()) => {
      memMap = capEntries({ ...memMap, [sessionKey]: ts });
      await globalState.update(KEY, memMap);
    },
    markManySeen: async (sessions) => {
      const next = { ...memMap };
      const now = Date.now();
      for (const s of sessions || []) {
        if (s?.harness && s?.id) {
          next[`${s.harness}:${s.id}`] = Math.max(now, Number(s.updatedAt) || 0);
        }
      }
      memMap = capEntries(next);
      await globalState.update(KEY, memMap);
    },
  };
}

// VS Code 扩展激活主入口：装配三大模型注册表、左侧会话树、右侧微缩轮次轨、中央 Nexus 看板、主题自愈与全局命令
function activate(context) {
  // 独立目录的视图工具栏由宿主创建，折叠状态下也能为 CSS 提供稳定的身份标记。
  const syncStandaloneContext = () => {
    const folders = vscode.workspace.workspaceFolders || [];
    const standalone = !vscode.env.remoteName && folders.length === 1 &&
      folders[0].uri.scheme === "file" && folders[0].uri.fsPath === resolveStandaloneWorkspaceDir();
    return vscode.commands.executeCommand("setContext", "harnessHub.isStandaloneWorkspace", standalone);
  };
  syncStandaloneContext();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(syncStandaloneContext));
  ensureAntigravityDynamicTurnCommandsSeeded();
  const registry = new ProviderRegistry();
  registry.get("codex").setWindowLogDirectory(context.logUri?.fsPath);
  const deepReadStore = makeSessionStore(context.globalState, "harnessHub.deepReadSessions");
  const codeReviewStore = makeSessionStore(context.globalState, "harnessHub.codeReviewSessions");
  const bridge = new WorkspaceBridge(deepReadStore);
  // 仅向本机 MCP 暴露当前可信窗口中已打开的本地工作目录。
  const getHandoffProjects = () => {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) return [];
    return (vscode.workspace.workspaceFolders || []).filter((folder) => folder.uri.scheme === "file")
      .map((folder) => folder.uri.fsPath);
  };
  // 在目标窗口接收接续请求，传输层每次都重新检查工作区归属。
  const onHandoff = (request) => sendCodexHandoff({ registry, vscode, bridge }, request);
  try {
    const handoffWindow = registerSideChatWindow({
      // 读取窗口焦点，供跨窗口任务分派选择目标。
      getProjects: getHandoffProjects, isFocused: () => vscode.window.state.focused, onDispatch: onHandoff,
    });
    context.subscriptions.push(handoffWindow);
    handoffWindow.ready.catch((error) => console.warn("Side Chat handoff unavailable:", error.message));
  } catch (error) {
    console.warn("Side Chat handoff unavailable:", error.message);
  }
  const htmlBrowserProvider = new HtmlBrowserEditorProvider(bridge);
  bridge.setHtmlBrowserProvider(htmlBrowserProvider);
  const seenStore = makeSeenSessionStore(context.globalState);
  const sharedRulesPath = normalizePath(resolveConfigPaths().sharedRules);

  let viewProvider = null;
  const initialDefaultHarness = registry.resolveDefaultHarness(vscode, readHubConfig().enabledHarnesses);

  // 综合左侧用户最近切换与右侧面板实际可见状态，解析当前活跃的 AI 模型标识
  const resolveActiveHarness = () => {
    const { harness, lastSwitchAt } = viewProvider
      ? viewProvider.getActiveHarnessState()
      : { harness: initialDefaultHarness, lastSwitchAt: 0 };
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

  viewProvider = new SessionsViewProvider(
    context.extensionUri,
    registry,
    bridge,
    resolveActiveHarness,
    codeReviewStore,
    seenStore,
    sideChatHud,
    context.workspaceState,
    context.logUri?.fsPath?.match(/[\\/]logs[\\/]([^\\/]+[\\/]window\d+)(?:[\\/]|$)/i)?.[1] || vscode.env.sessionId
  );
  viewProvider.setStoragePaths({
    storageDbPath,
    globalStorageDbPath,
  });

  const turnRails = ["antigravity", "codex", "claude"].map(
    (harnessId) =>
      new SideChatTurnRailProvider({
        harnessId,
        extensionUri: context.extensionUri,
        registry,
        bridge,
        getViewProvider: () => viewProvider,
        storageDbPath,
        globalStorageDbPath,
      })
  );
  // 同步刷新三家 Side Chat 左侧边界挂载的对话轮次悬浮追踪条状态
  const refreshTurnRails = (force = false) => {
    for (const rail of turnRails) {
      rail.refresh(force);
    }
  };
  // 当左侧栏或中央看板开始/结束拖拽本地文件时，同步展开或收起右侧可见及活跃 Side Chat 的全屏附件投递区
  const syncTurnRailsExternalDrag = (active = false) => {
    const activeH = resolveActiveHarness();
    for (const rail of turnRails) {
      const shouldExpand = Boolean(
        active && (rail._view?.visible || !activeH || rail._harness === activeH)
      );
      rail.setExternalDragActive(shouldExpand);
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
  // 检测各家扩展安装状态与毛玻璃悬浮轨 CSS 内存生效状态，同步更新视图 `when` 上下文键
  const syncSideChatTurnRailContexts = () => {
    const hasAgy = Boolean(vscode.extensions.getExtension("google.google-antigravity"));
    const hasCodex = Boolean(vscode.extensions.getExtension("openai.chatgpt"));
    const hasClaude = Boolean(vscode.extensions.getExtension("Anthropic.claude-code"));
    let vibrancyActive = false;
    try {
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      const appRoot = vscode.env.appRoot || "";
      const mainJsPath = appRoot ? path.join(appRoot, "out", "main.js") : "";
      if (vibExt && mainJsPath && fs.existsSync(mainJsPath)) {
        const mtimeMs = Math.floor(fs.statSync(mainJsPath).mtimeMs || 0);
        if (mtimeMs !== cachedMainJsCheck.mtimeMs) {
          cachedMainJsCheck = {
            mtimeMs,
            mainTxt: fs.readFileSync(mainJsPath, "utf8"),
          };
        }
        const stamp = readVibrancyTurnRailStamp();
        const liveState = evaluateVibrancyTurnRailLiveState({
          mainJsText: cachedMainJsCheck.mainTxt,
          mainJsMtimeMs: mtimeMs,
          electronPid: electronRootPid,
          electronBootMs,
          stamp,
        });
        vibrancyActive = liveState.liveInMemory;
        const explorerStamp = readVibrancyMarkerStamp(VIBRANCY_EXPLORER_SCRATCH_MARKER);
        const explorerLiveState = evaluateVibrancyMarkerLiveState({
          marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
          mainJsText: cachedMainJsCheck.mainTxt,
          mainJsMtimeMs: mtimeMs,
          electronPid: electronRootPid,
          electronBootMs,
          stamp: explorerStamp,
        });
        if (liveState.needsElectronRestart) {
          const patchKey = `${stamp?.marker || VIBRANCY_TURN_RAIL_MARKER}:${stamp?.patchedAtMs || mtimeMs}:${electronRootPid}`;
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
  };
  syncSideChatTurnRailContexts();

  const welcomePanel = new WelcomePanelController(
    context.extensionUri,
    registry,
    bridge,
    resolveActiveHarness,
    () => {
      invalidateGitCache();
      registry.invalidateAll();
      viewProvider.pushState(false, true);
      refreshTurnRails(true);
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
    onAskSideQuestion: handleQuickSideQuestion,
    onEnsureStandaloneWorkspace: (pendingAction = null) =>
      ensureStandaloneWorkspaceMounted({ force: true, pendingAction }),
  });

  viewProvider.setOnSessionFocusChanged((harness, sessionId) => {
    bridge.invalidateTurnCursor(harness);
    refreshTurnRails(false);
  });
  viewProvider.setOnHubSelectionChanged(() => welcomePanel.pushNexusState(true));
  viewProvider.setOnDataMutated(() => {
    welcomePanel.pushNexusState(true);
    refreshTurnRails(true);
  });
  viewProvider.setOnInternalFileDragState((active) => {
    syncTurnRailsExternalDrag(active);
  });
  welcomePanel.setOnInternalFileDragState((active) => {
    syncTurnRailsExternalDrag(active);
  });

  // 切换活跃模型并按用户首选启动模式打开对应的右侧 Side Chat 或终端 CLI
  const launchHarness = async (harnessId, options = {}) => {
    const { launchMode } = readHubConfig();
    if (
      (harnessId === "codex" || (options?.isNew && !options?.projectPath)) &&
      (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0)
    ) {
      if (
        ensureStandaloneWorkspaceMounted({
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
    refreshTurnRails(false);
    if (!res.ok) {
      vscode.window.showWarningMessage(res.error || `Unable to launch ${registry.getLabel(harnessId)}`);
    }
  };

  // 一站式刷新左侧会话树、中央 Nexus 看板、右侧轮次追踪条与底部状态栏遥测
  const refreshAllViews = (force = false) => {
    viewProvider.pushState(false, force);
    welcomePanel.pushNexusState(force);
    welcomePanel.refresh(force);
    refreshTurnRails(force);
  };

  const sessionGroups = new SessionGroupController({
    vscode, registry, getConfig: readHubConfig,
    selectTarget: key => viewProvider.selectHubRow(key),
    refresh: () => refreshAllViews(true),
    continueTarget: async session => {
      viewProvider.notifySessionSelectedFromSearch(session.harness, session.id);
      await viewProvider.runWithSessionLaunchLock(session.harness, session.id,
        () => launchHarness(session.harness, {
          mode: "extension", sessionId: session.id, projectPath: session.projectPath || "",
        }));
    },
  });

  let tabIdleTimer = null;
  let configReloadTimer = null;
  let autoSyncingVibrancyAt = 0;
  const activatedAt = Date.now();
  const reloadWatcher = createReloadPromptWatcher(context, bridge);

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

  // 确保直接从 VS Code 官方 Marketplace 点击 Install 的用户（即使没运行过 install.sh）也能获得 100% 一致的开箱效果：
  // 1) 自动同步内置 `themes/glass.css` 到 `~/.multi-harness-hub/glass.css`，并补齐深浅色弹窗防透字 colorCustomizations 与右侧栏偏好；
  // 2) 若用户已装 `vscode-vibrancy-continued` 则自动绑定 `glass.css`；若首次安装尚未装毛玻璃引擎，则提供非阻塞的一键开启提示（含 macOS App 管理权限引导）。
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

      const claudeCfg = vscode.workspace.getConfiguration("claudeCode");
      if (!claudeCfg.inspect("preferredLocation")?.globalValue) {
        Promise.resolve(
          claudeCfg.update("preferredLocation", "sidebar", vscode.ConfigurationTarget.Global)
        ).catch(() => {});
      }

      const hasVibrancyNow =
        interactiveInstall ||
        Boolean(vscode.extensions.getExtension("illixion.vscode-vibrancy-continued"));
      if (hasVibrancyNow && fs.existsSync(srcSettings)) {
        const glassSpec = JSON.parse(fs.readFileSync(srcSettings, "utf8"));
        const wbCfg = vscode.workspace.getConfiguration("workbench");
        const curColors = wbCfg.get("colorCustomizations") || {};
        const specColors = glassSpec["workbench.colorCustomizations"] || {};
        let colorNeedsSeed = false;
        const mergedColors = { ...curColors };
        for (const [scopeKey, tokens] of Object.entries(specColors)) {
          if (!mergedColors[scopeKey] || typeof mergedColors[scopeKey] !== "object") {
            mergedColors[scopeKey] = tokens;
            colorNeedsSeed = true;
          } else if (tokens && typeof tokens === "object") {
            for (const [tokKey, tokVal] of Object.entries(tokens)) {
              if (mergedColors[scopeKey][tokKey] === undefined) {
                mergedColors[scopeKey][tokKey] = tokVal;
                colorNeedsSeed = true;
              }
            }
          }
        }
        if (colorNeedsSeed) {
          Promise.resolve(
            wbCfg.update("colorCustomizations", mergedColors, vscode.ConfigurationTarget.Global)
          ).catch(() => {});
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
        if (interactiveInstall && mainJsPath && fs.existsSync(mainJsPath)) {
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
          } catch {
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

        const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
        const curImports = Array.isArray(vibCfg.get("imports")) ? [...vibCfg.get("imports")] : [];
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
        if (interactiveInstall) {
          const prevMainTxt =
            mainJsPath && fs.existsSync(mainJsPath) ? fs.readFileSync(mainJsPath, "utf8") : "";
          const hadMarkerBefore = prevMainTxt.includes(VIBRANCY_TURN_RAIL_MARKER);
          const hadExplorerMarkerBefore = prevMainTxt.includes(VIBRANCY_EXPLORER_SCRATCH_MARKER);
          await vscode.commands.executeCommand("extension.updateVibrancy");
          recordVibrancyTurnRailStamp({
            hadMarkerBefore,
            patchedDuringPid: electronRootPid,
          });
          recordVibrancyMarkerStamp({
            marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
            hadMarkerBefore: hadExplorerMarkerBefore,
            patchedDuringPid: hadExplorerMarkerBefore ? 0 : electronRootPid,
          });
          cachedMainJsCheck = { mtimeMs: -1, mainTxt: "" };
          syncSideChatTurnRailContexts();
        }
      } else if (!context.globalState.get("harnessHub.glassOnboardingPrompted", false)) {
        await context.globalState.update("harnessHub.glassOnboardingPrompted", true);
        vscode.window
          .showInformationMessage(
            "Multi-Harness Hub: Enable Apple Liquid Glass frosted translucency & auto Sunrise/Sunset themes (1-click)?",
            "Enable Frosted Glass",
            "Later"
          )
          .then((choice) => {
            if (choice === "Enable Frosted Glass") {
              ensureOutOfBoxWorkbenchParity({ interactiveInstall: true }).catch(() => {});
            }
          });
      }
    } catch {}
  };
  // 若用户安装了 `vscode-vibrancy-continued`：
  // 1) 当 VS Code 版本升级覆盖了 `out/main.js`（导致 `VSCODE-VIBRANCY-START` 丢失、窗口彻底失去原生 macOS 毛玻璃）时，自动调用 `extension.updateVibrancy` 恢复；
  // 2) 当 `glass.css` 升级了新的 Apple Liquid Glass 规则时，同样自动重编译一次（以 `mainMtime:glassMtime` 记入 globalState 防死循环）。
  // Auto-restore macOS native Vibrancy after VS Code updates wipe `main.js`, and re-bundle once whenever `glass.css` is upgraded on disk.
  const maybeRefreshVibrancyBundle = () => {
    try {
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      if (!vibExt) return;
      const vibCfg = vscode.workspace.getConfiguration("vscode_vibrancy");
      const imports = vibCfg.get("imports", []);
      const srcGlass = path.join(context.extensionPath, "themes", "glass.css");
      const destGlass = path.join(resolveConfigPaths().hubStateDir, "glass.css");
      const glassImportPath = Array.isArray(imports)
        ? imports.map(normalizePath).find((fp) => isHubManagedGlass(fp, destGlass, srcGlass))
        : "";
      if (!glassImportPath && !vibCfg.get("type")) return;

      const appRoot = vscode.env.appRoot || "";
      const mainJsPath = appRoot ? path.join(appRoot, "out", "main.js") : "";
      if (!mainJsPath || !fs.existsSync(mainJsPath)) return;

      const mainMtime = Math.floor(fs.statSync(mainJsPath).mtimeMs || 0);
      const glassMtime =
        glassImportPath && fs.existsSync(glassImportPath)
          ? Math.floor(fs.statSync(glassImportPath).mtimeMs || 0)
          : 0;
      const desiredTheme = String(vibCfg.get("theme", "") || "");
      const desiredOpacity = Number(vibCfg.get("opacity", -1));
      const desiredAuto = Boolean(vibCfg.get("enableAutoTheme", false));
      const mainTxt = fs.readFileSync(mainJsPath, "utf8");
      const hasVibrancy = mainTxt.includes("VSCODE-VIBRANCY-START");
      const bundledStyle = glassImportPath && wrapGlassStyle(fs.readFileSync(srcGlass, "utf8"));
      const hasHubRule = bundledStyle && mainTxt.includes(JSON.stringify(bundledStyle).slice(1, -1));
      const hadMarkerBefore = mainTxt.includes(VIBRANCY_TURN_RAIL_MARKER);
      const hadExplorerMarkerBefore = mainTxt.includes(VIBRANCY_EXPLORER_SCRATCH_MARKER);
      const themeOutOfSync =
        hasVibrancy &&
        desiredTheme &&
        !mainTxt.includes(`"theme":${JSON.stringify(desiredTheme)}`);

      const attemptKey = `${mainMtime}:${glassMtime}:${hasVibrancy ? 1 : 0}:${desiredTheme}:${desiredOpacity}:${desiredAuto ? 1 : 0}`;
      const lastAttemptKey = context.globalState.get("harnessHub.vibrancySyncKey", "");
      const lastGlassMtime = Number(context.globalState.get("harnessHub.vibrancyGlassMtime", 0));

      const needsVibrancyRestore = !hasVibrancy || Boolean(glassImportPath && !hasHubRule) || themeOutOfSync;
      const glassCssUpgraded = Boolean(glassMtime > 0 && glassMtime !== lastGlassMtime);

      if ((needsVibrancyRestore || glassCssUpgraded) && attemptKey !== lastAttemptKey) {
        Promise.resolve(vscode.commands.executeCommand("extension.updateVibrancy"))
          .then(() => {
            recordVibrancyTurnRailStamp({
              hadMarkerBefore,
              patchedDuringPid: hadMarkerBefore ? 0 : electronRootPid,
            });
            recordVibrancyMarkerStamp({
              marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
              hadMarkerBefore: hadExplorerMarkerBefore,
              patchedDuringPid: hadExplorerMarkerBefore ? 0 : electronRootPid,
            });
            cachedMainJsCheck = { mtimeMs: -1, mainTxt: "" };
            syncSideChatTurnRailContexts();
            Promise.resolve(
              context.globalState.update("harnessHub.vibrancySyncKey", attemptKey)
            ).catch(() => {});
            Promise.resolve(
              context.globalState.update("harnessHub.vibrancyGlassMtime", glassMtime)
            ).catch(() => {});
          })
          .catch(() => {});
      }
    } catch {}
  };

  let lastAutoThemeCheckAt = 0;

  // 自动跟随系统日出日落（macOS Auto Appearance / Windows System Theme）切换浅色与深色毛玻璃主题：
  // 1) 开启 `window.autoDetectColorScheme: true` 并清除锁死的 `window.systemColorTheme`，让 Electron `nativeTheme` 实时跟随系统日出日落；
  // 2) 自愈被意外覆写的 `workbench.preferredLightColorTheme`（`Liquid Glass Light`）与 `workbench.preferredDarkColorTheme`（`Liquid Glass Dark`）；
  // 3) 当配置了 `glass.css` 时统一采用 `Custom theme (use imports)`，使日出日落切换在渲染层 0ms 无感完成，绝不触发 Vibrancy 重启弹窗。
  // Ensure zero-restart automatic Sunrise/Sunset Light <-> Dark theme switching synced with OS appearance.
  const ensureSunriseSunsetAutoTheme = () => {
    try {
      const hubCfg = vscode.workspace.getConfiguration("harnessHub");
      if (hubCfg.get("autoFollowSystemTheme", true) === false) return;

      const now = Date.now();
      if (now - lastAutoThemeCheckAt < 8000) return;
      lastAutoThemeCheckAt = now;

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

      const wbCfg = vscode.workspace.getConfiguration("workbench");
      const currentTheme = String(wbCfg.get("colorTheme") || "");
      const vibExt = vscode.extensions.getExtension("illixion.vscode-vibrancy-continued");
      const usesLiquidGlass =
        currentTheme.startsWith("Liquid Glass") ||
        String(wbCfg.get("preferredLightColorTheme") || "").startsWith("Liquid Glass") ||
        String(wbCfg.get("preferredDarkColorTheme") || "").startsWith("Liquid Glass");
      if (!vibExt && !usesLiquidGlass) {
        return;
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

      // 仅当用户当前使用的是 Liquid Glass 或默认主题（未主动切换成 One Dark Pro 等第三方主题）时才自动跟随日出日落切换
      const canAutoManageActiveTheme = (themeName) =>
        !themeName ||
        themeName.startsWith("Liquid Glass") ||
        (Boolean(vibExt) &&
          (themeName.startsWith("Default ") || themeName === "Light+" || themeName === "Dark+"));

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
  // 2) 挂载 `~/.multi-harness-hub/Conversations` 单文件夹后，Codex / Antigravity / Claude Code 均可免选项目直接发起纯独立对话与上传附件，所有该目录下的对话严格归入 `CONVERSATIONS`（绝不混入 `PROJECTS`），且 Explorer 顶部的占位 `> Conversations` 折叠栏由 `glass.css`（`hub-standalone-explorer-hide-v1`）精准隐去；
  // 3) 若多根工作区中同时存在真实项目目录与该中立草稿目录，则自动原地移除草稿目录保持多根工作区纯净。
  const ensureStandaloneWorkspaceMounted = ({ force = false, pendingAction = null } = {}) => {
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
        context.globalState.get("harnessHub.lastStandaloneAutoMountAt", 0) || 0
      );
      if (Date.now() - lastMountAt < cooldownMs) return false;

      const standaloneDir = ensureStandaloneWorkspaceDir();
      if (!standaloneDir || !fs.existsSync(standaloneDir)) return false;

      if (pendingAction && typeof pendingAction === "object") {
        Promise.resolve(
          context.globalState.update("harnessHub.pendingPostMountAction", {
            ...pendingAction,
            savedAt: Date.now(),
          })
        ).catch(() => {});
      }
      Promise.resolve(
        context.globalState.update("harnessHub.lastStandaloneAutoMountAt", Date.now())
      ).catch(() => {});
      Promise.resolve(
        vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(standaloneDir), {
          forceNewWindow: false,
          forceReuseWindow: true,
        })
      ).catch(() => {
        Promise.resolve(
          context.globalState.update("harnessHub.pendingPostMountAction", null)
        ).catch(() => {});
      });
      return true;
    } catch {
      return false;
    }
  };

  const earlySidebarTimer = setTimeout(revealPrimarySidebarHub, 60);
  const startupTimer = setTimeout(() => {
    if (ensureStandaloneWorkspaceMounted({ force: false })) return;
    revealPrimarySidebarHub();
    ensureOutOfBoxWorkbenchParity({ interactiveInstall: false })
      .catch(() => {})
      .finally(() => {
        ensureSunriseSunsetAutoTheme();
        maybeRefreshVibrancyBundle();
      });
    ensureNativeThinkingEnabled();
    if (context.extensionPath) {
      registerBuiltinHubMcpServer({
        serverScriptPath: path.join(context.extensionPath, "src", "mcp", "hubMcpServer.js"),
      });
    }
    ensureMcpToolGuidanceInHarnesses();
    bridge.ensureGlobalReaderModeConfigured().catch(() => {});
    sideChatHud.refreshFromCache();
    welcomePanel.showIfEmpty(true).catch(() => {});
    const pendingAct = context.globalState.get("harnessHub.pendingPostMountAction", null);
    if (pendingAct && typeof pendingAct === "object") {
      Promise.resolve(context.globalState.update("harnessHub.pendingPostMountAction", null)).catch(() => {});
      if (Date.now() - Number(pendingAct.savedAt || 0) < 30000 && pendingAct.harness) {
        registry
          .launch(pendingAct.harness, vscode, bridge, {
            mode: "extension",
            sessionId: pendingAct.sessionId || null,
            isNew: pendingAct.type === "newSession",
            projectPath: pendingAct.projectPath || "",
            modelLabel: pendingAct.modelLabel || "",
          })
          .catch(() => {});
      }
    }
  }, 250);

  context.subscriptions.push(
    registry,
    bridge,
    sideChatHud,
    viewProvider,
    sessionGroups,
    ...turnRails,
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
    ...turnRails.map((rail) =>
      vscode.window.registerWebviewViewProvider(`harnessHub.sideTurnRail.${rail._harness}`, rail, {
        webviewOptions: { retainContextWhenHidden: true },
      })
    ),
    vscode.extensions.onDidChange(() => {
      syncSideChatTurnRailContexts();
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
      // 文件变化已在 Registry 内做过 60ms~180ms 合并防抖，这里直接通知左侧栏、右侧目录条和中央看板刷新
      viewProvider.scheduleRefresh(20);
      welcomePanel.pushNexusState(false);
      refreshTurnRails(false);
    }),
    vscode.window.onDidChangeWindowState((winState) => {
      if (!winState.focused) {
        syncTurnRailsExternalDrag(false);
      }
      if (winState.focused) {
        ensureSunriseSunsetAutoTheme();
        reloadWatcher.scheduleCheck(250);
        invalidateGitCache();
        viewProvider.pushState(false, false);
        welcomePanel.pushNexusState(false);
        welcomePanel.refresh(false);
        refreshTurnRails(false);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      invalidateGitCache();
      viewProvider.scheduleRefresh(120);
      if (doc?.uri?.fsPath && normalizePath(doc.uri.fsPath) === sharedRulesPath) {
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
      for (const item of ev.files || []) {
        if (item.oldUri?.fsPath && item.newUri?.fsPath) {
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
        viewProvider.pushState(false, true);
        refreshTurnRails(true);
        if (e.affectsConfiguration("harnessHub.customFeeds")) {
          welcomePanel.refresh(true);
        }
      }
      if (e.affectsConfiguration("workbench.colorTheme")) {
        syncVibrancyWithActiveTheme(vscode.window.activeColorTheme);
      }
      // 当用户在设置页修改了需要重启窗口才彻底生效的宿主级配置时，防抖后自动弹出重启提示框（跳过启动前 2.5s 初始化与主题自动同步产生的 vibrancy 写入）
      // Prompt to reload window (debounced) when workbench/harness-level settings change after initial boot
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
    vscode.commands.registerCommand("harnessHub.openTurnDirectory", () =>
      showTurnDirectoryPalette({
        registry,
        bridge,
        viewProvider,
        resolveActiveHarness,
        storageDbPath,
        globalStorageDbPath,
      })
    ),
    vscode.commands.registerCommand("harnessHub.reviewGitDiff", () => {
      const activeFile = vscode.window.activeTextEditor?.document?.uri?.fsPath || "";
      return viewProvider.reviewGitDiffWithActiveAi({
        filePaths: activeFile ? [activeFile] : [],
      });
    }),
    vscode.commands.registerCommand("harnessHub.sendSelectionToAi", () =>
      viewProvider.sendSelectionFeedbackToActiveAi()
    ),
    vscode.commands.registerCommand("harnessHub.collaborateOnResource", async (resourceUri) => {
      const targetUri = resourceUri || vscode.window.activeTextEditor?.document?.uri;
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
        onCompleted: () => {
          invalidateGitCache();
          registry.invalidateAll();
          refreshAllViews(true);
        },
      });
    }),
    vscode.commands.registerCommand("harnessHub.openProjectMemory", () =>
      bridge.openProjectSharedMemory(registry)
    ),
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
    vscode.commands.registerCommand("harnessHub.attachFilesToSideChat", async (resourceUri) => {
      const fsPath = resourceUri?.scheme === "file" ? resourceUri.fsPath : "";
      if (fsPath) {
        return bridge.attachFilesToSideChat({
          filePaths: [fsPath],
          targetHarness: resolveActiveHarness(),
          registry,
        });
      }
      return viewProvider.pickAndAttachFilesToSideChat({
        targetHarness: resolveActiveHarness(),
      });
    }),
    vscode.commands.registerCommand("harnessHub.switchAntigravity", () =>
      launchHarness("antigravity")
    ),
    vscode.commands.registerCommand("harnessHub.switchCodex", () => launchHarness("codex")),
    vscode.commands.registerCommand("harnessHub.switchClaude", () => launchHarness("claude")),
    vscode.commands.registerCommand("harnessHub.mergeSessionHistories", key => sessionGroups.merge(key)),
    vscode.commands.registerCommand("harnessHub.mergeCodexSessions", id => sessionGroups.merge(id ? "codex:" + id : undefined)),
    vscode.commands.registerCommand("harnessHub.viewMergedHistory", (id, options) => sessionGroups.open(id, options)),
    vscode.commands.registerCommand("harnessHub.dissolveHistoryGroup", id => sessionGroups.ungroup(id)),
    vscode.commands.registerCommand("harnessHub.refreshSessions", () => {
      invalidateGitCache();
      registry.invalidateAll();
      refreshAllViews(true);
    }),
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

// VS Code 扩展卸载钩子（所有资源均已注册至 context.subscriptions 自动销毁）
function deactivate() {}

module.exports = {
  activate,
  deactivate,
  ensureAntigravityDynamicTurnCommandsSeeded,
};
