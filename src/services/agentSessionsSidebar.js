/**
 * 左侧 Agent Sessions 侧边栏控制器
 * 负责连接左侧会话/项目树 Webview、模型注册表（ProviderRegistry）与工作区桥接服务（WorkspaceBridge）。
 */
"use strict";

const vscode = require("vscode");
const {
  captureAttachmentTarget,
  claimDrop,
  createPendingDropTracker,
  getSerialQueueFor,
  deliverSideChatDrop,
  localFilePath,
  showAttachmentTimeoutWarning,
} = require("./sideChatAttachments");
const { isTrustedLocalWorkspace, useResourceProject } = require("./workspaceProjects");
const { evaluateSessionFocus, resolveSessionFocus } = require("../core/sessionFocus");
const { isSafeSessionId } = require("../core/workspacePaths");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { listDirectoryEntries, statToken, createBoundedCoalescer } = require("../core/fileChangeCache");
const { buildAgentSessionsSidebarHtml } = require("../ui/agentSessionsSidebarTemplate");
const {
  CODE_REVIEW_SESSION_TITLE,
  createPersistentSessionCoordinator,
} = require("../core/dedicatedChatSessions");
const {
  findGitRoot,
  resolveProjectBucketDir,
  enrichHubDataWithGit,
  gitReviewForSession,
  enrichDirEntriesWithGit,
  collectGitDiff,
  invalidateGitCache,
  findOrphanedRecords,
} = require("../core/gitWorkspace");
const {
  invalidateRelocationScanCache,
  getRelocationMismatches,
  readPathRemapStore,
  isBroadUserDirectory,
  detachSessionFile,
  getSessionExtraFiles,
  missingSessionLinks,
  recordSessionExtraFiles,
  getRevealInOsLabel,
  revealInFinder,
  renameFileSystemEntry,
  createFileSystemEntry,
  deleteFileSystemEntry,
  transferFileSystemEntries,
  writeUploadedDropEntries,
} = require("../core/fileTreeSync");
const { sameHandoffProject } = require("../core/handoffRouting");
const { assignSessionToProject, moveProjectIntoFolder, readProjectTopology, forgetUnavailableProject } = require("../core/projectMemory");
const { hasProjectPrefix, readDirectoryIdentity } = require("../core/projectFolderStore");
const {
  readHubConfig,
  resolveActiveProjectWorkspaceFolder,
  resolveEffectiveWorkspaceStateDb,
} = require("./workspaceBridge");

const { readSessionGroups, readGroupsForNavigation, resolveSessionGroupsPath, sameGroupMembers } = require("../core/sessionGroups");
const { withFileLockSync } = require("../core/fileStore");
const { supportsSessionHistory } = require("../core/nativePublicHistory");
const { projectSessionGroups, sidebarFileView } = require("../core/sessionGroupProjection");
const { listStudioArtifacts } = require("../core/studioArtifacts");
const foldProjectPaths = process.platform === "darwin" || process.platform === "win32";

// 通过宿主的稳定 ID 查找可继续的原生会话，包括已经离开最近列表的会话。
function availableNativeSession(registry, key) {
  const colon = key.indexOf(":");
  const harness = key.slice(0, colon);
  const sessionId = key.slice(colon + 1);
  if (colon < 1 || !isSafeSessionId(sessionId) || sessionId !== sessionId.trim()) return null;
  const provider = registry.get(harness);
  const entry = provider?.findHistoryThread?.(sessionId);
  if (entry && (entry.id !== sessionId || entry.harness !== harness)) return null;
  if (!entry && (harness === "codex" || !provider?.hasSessionOnDisk?.(sessionId))) return null;
  return { harness, sessionId, projectPath: entry?.projectPath || "" };
}

// 重载与点击遵守同一条归组规则。目标已归档时，仍可从重新出现的来源行继续。
function resolveGroupTarget(registry, group, key) {
  return availableNativeSession(registry, group.targetKey) ||
    (key !== group.targetKey && availableNativeSession(registry, key));
}

class AgentSessionsSidebarProvider {
  // 初始化左侧 Agent Sessions 视图控制器：连接模型注册表、工作区桥接、磁盘防抖监听与代码审查持久会话
  constructor(
    extensionUri,
    registry,
    bridge,
    getActiveHarness = null,
    codeReviewStore = null,
    seenStore = null,
    sideChatHud = null,
    focusStore = null,
    windowKey = "window"
  ) {
    this._extensionUri = extensionUri;
    this._registry = registry;
    this._bridge = bridge;
    this._getActiveHarness = getActiveHarness;
    this._seenStore = seenStore;
    this._sideChatHud = sideChatHud;

    this._view = null;
    this._activeHarness = registry.resolveDefaultHarness(vscode, readHubConfig().enabledHarnesses);
    this._focusStore = focusStore;
    // 手动选择在工作区内按窗口槽位恢复。原生焦点只对本次启动的这一窗口有效。
    const slot = String(windowKey).match(/[\\/](window\d+)$/i)?.[1] || windowKey;
    this._selectionStorageKey = "hubSelection." + slot;
    this._windowKey = windowKey;
    this._focusStoragePrefix = "sessionFocus." + slot + ".";
    this._manualSelection = focusStore?.get(this._selectionStorageKey) || focusStore?.get("hubSelection." + windowKey)
      || { sessionKey: "", projectId: "", projectPath: "" };
    // 保存本次启动的选择。Webview 重建、日志更新和后台任务都不能重新安排恢复。
    const key = this._manualSelection.sessionKey;
    this._startupRestore = typeof key === "string" && key ? { key } : null;
    this._focusByHarness = new Map();
    this._currentOpenSessionKey = this.getOpenSessionState(this._activeHarness).openSessionKey;
    this._launchInFlightCount = 0;
    this._pendingLeftSelectedKey = "";
    this._pendingLeftSelectedUntil = 0;
    this._lastUnmatchedFocusProbeKey = "";
    this._storageDbPath = "";
    this._globalStorageDbPath = "";
    this._pollTickCount = 0;
    this._onSessionFocusChanged = null;
    this._onInternalFileDragState = null;
    this._pendingStandaloneLaunchByHarness = new Map();
    this._clientExpandedDirs = new Set();
    this._watchedDiskRoots = new Map();
    this._viewDisposables = [];
    this._dropTracker = createPendingDropTracker();
    this._diskCoalescer = createBoundedCoalescer(() => this.onExternalFsMutated(), {
      debounceMs: 120,
      maxWaitMs: 320,
    });
    this._lastSwitchAt = 0;
    this._lastObservedSideChatHarness = "";
    this._pendingVendorSwitchHarness = "";
    this._provisionalSwitchSessionKey = "";
    this._pendingSwitchProjectContext = null;
    this._refreshTimer = null;
    this._pollTimer = null;
    this._hasPushedOnce = false;
    this._hasLiveRunning = false;
    this._lastFingerprint = "";
    this._lastPayloadJson = "";
    this._notifiedRelocationMismatches = new Set();
    this._reviewCoord = createPersistentSessionCoordinator(codeReviewStore, CODE_REVIEW_SESSION_TITLE);
  }

  // 注入当前窗口与全局的 VS Code `state.vscdb` 数据库路径，供焦点会话实时探测使用
  setStoragePaths({ storageDbPath = "", globalStorageDbPath = "" } = {}) {
    this._storageDbPath = storageDbPath || "";
    this._globalStorageDbPath = globalStorageDbPath || "";
    try {
      for (const hid of ["claude", "antigravity"]) {
        const prov = this._registry?.get?.(hid);
        if (prov && typeof prov.setVscodeStoragePaths === "function") {
          prov.setVscodeStoragePaths({
            storageDbPath: this._storageDbPath,
            globalStorageDbPath: this._globalStorageDbPath,
          });
        }
      }
    } catch {}
  }

  // 注册外部交互回调（如临时 `/side` 旁路提问处理器与无文件夹独立对话工作区兜底挂载器）
  setActionHandlers({ onEnsureStandaloneWorkspace = null, captureVisibleReader = null } = {}) {
    if (captureVisibleReader) this._captureVisibleReader = captureVisibleReader;
    if (typeof onEnsureStandaloneWorkspace === "function") {
      this._onEnsureStandaloneWorkspace = onEnsureStandaloneWorkspace;
    }
  }

  // 当磁盘文件/文件夹发生任何改名、移动嵌套、新建或删除（含 Finder / VS Code Explorer / 终端 / 侧栏）时，实时刷新全部文件树
  // Real-time refresh pipeline whenever files or folders change on disk from any source
  onExternalFsMutated() {
    invalidateRelocationScanCache();
    invalidateGitCache();
    this._registry.invalidateAll();
    // 本轮会重读全部展开目录。重新采样时间戳时无需为同一次磁盘变化再排队。
    this._expandedDirectoryStats?.clear();
    this.pushState(false, true);
    this._pushExpandedDirsToClient();
  }

  // 把客户端当前已展开的所有文件夹最新子项（含实时 Git 增删改状态）重新推送给前端树
  _pushExpandedDirsToClient() {
    if (!this._view) return;
    for (const dir of this._clientExpandedDirs) this._sendDirectory(dir, true);
  }

  // 只有侧栏主动展开才订阅。刷新复用本轮项目快照，避免每个子目录都运行一次 git status。
  _sendDirectory(dirPath, refresh = false) {
    const res = listDirectoryEntries(dirPath);
    if (!refresh && res.ok && res.dirPath && !this._clientExpandedDirs.has(res.dirPath)) {
      this._clientExpandedDirs.add(res.dirPath);
      this._syncLiveRootWatchers(this._lastWatchData);
    }
    this._view?.webview.postMessage({
      type: "dirEntries", dirPath: res.dirPath || dirPath || "", ok: res.ok,
      entries: res.ok ? enrichDirEntriesWithGit(res.dirPath, res.entries) : res.entries,
      truncated: res.truncated, error: res.error || "",
    });
  }

  // 动态为当前活跃项目与会话代码根目录挂载原生文件系统监听（macOS/Windows 原生递归 FSEvents，CPU 零开销）
  // Dynamically watch active project & session file roots so Finder / CLI file edits & renames reflect live
  _syncLiveRootWatchers(data) {
    this._lastWatchData = data;
    this._pollExpandedDirChanges();
    const desired = new Map();
    const recursive = process.platform === "darwin" || process.platform === "win32";
    // 记录监听模式和节点身份，以便同路径更换目录时重新绑定。
    const add = (dir, descend) => {
      if (!dir || !path.isAbsolute(dir)) return;
      let stat;
      try { stat = fs.statSync(dir, { bigint: true }); } catch { return; }
      if (!stat.isDirectory()) return;
      const recurse = Boolean(desired.get(dir)?.recurse || (descend && recursive && !isBroadUserDirectory(dir)));
      desired.set(dir, { recurse, node: stat.dev + ":" + stat.ino });
    };
    const roots = new Set(data?.projectWatchPaths || []);
    for (const p of data?.projects || []) if (!p.isVirtual && p.path) roots.add(p.path);
    for (const dir of roots) {
      add(dir, true);
      let parent = path.dirname(dir);
      while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
      add(parent, false);
    }
    for (const s of data?.sessions || []) {
      add(s.filesRootPath, true);
      for (const file of s.files || []) if (file.isDir) add(file.path, true);
    }
    for (const dir of this._clientExpandedDirs) add(dir, false);

    // Recursive project watchers already cover nested expanded directories. Linux needs each expanded directory.
    for (const dir of desired.keys()) {
      let parent = path.dirname(dir);
      while (parent !== dir) {
        if (desired.get(parent)?.recurse) { desired.delete(dir); break; }
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
    for (const [dir, watcher] of this._watchedDiskRoots) {
      const next = desired.get(dir);
      if (!next || next.node !== watcher.node || next.recurse !== watcher.recurse) {
        watcher.close();
        this._watchedDiskRoots.delete(dir);
      }
    }
    for (const [dir, info] of desired) {
      if (this._watchedDiskRoots.has(dir)) continue;
      // 汇总连续文件事件后刷新一次。
      const refresh = () => this._diskCoalescer.trigger();
      // 原生监听资源不足时改为监听目录时间戳。
      const fallback = () => {
        fs.watchFile(dir, { persistent: false, interval: 900 }, refresh);
        // 停止指定目录的轮询监听。
        this._watchedDiskRoots.set(dir, { ...info, close: () => fs.unwatchFile(dir, refresh) });
      };
      try {
        const watcher = fs.watch(dir, { recursive: info.recurse }, (_event, filename) => {
          const parts = String(filename || "").split(/[/\\]/u);
          if (!parts.some(part => [".git", "node_modules", ".DS_Store"].includes(part))) refresh();
        });
        watcher.once("error", () => {
          watcher.close();
          if (this._watchedDiskRoots.get(dir)?.handle !== watcher) return;
          fallback();
          refresh();
        });
        // 释放目录的原生监听句柄。
        this._watchedDiskRoots.set(dir, { ...info, handle: watcher, close: () => watcher.close() });
      } catch { fallback(); }
    }
  }

  // 用纳秒级目录时间戳补偿原生监听启动、挂载或系统事件合并期间丢失的通知。
  _pollExpandedDirChanges() {
    const previous = this._expandedDirectoryStats || new Map();
    const next = new Map();
    let changed = false;
    for (const dir of this._clientExpandedDirs) {
      let token = "";
      try {
        const st = fs.statSync(dir, { bigint: true });
        token = [st.dev, st.ino, st.ctimeNs, st.mtimeNs].join(":");
      } catch {}
      next.set(dir, token);
      if (previous.has(dir) && previous.get(dir) !== token) changed = true;
    }
    this._expandedDirectoryStats = next;
    if (changed) this._diskCoalescer.trigger();
  }

  // 将其他窗口或关闭期间发现的路径变更同步到展开状态。
  _syncExpandedPathRemaps(data) {
    const { remaps } = readPathRemapStore(this._registry._baseHome);
    if (this._lastExpandedRemaps === remaps) return;
    const live = new Set((data.projects || []).map(p => p.path));
    for (const [oldPath, rec] of Object.entries(remaps)) {
      if (!rec?.to || this._lastExpandedRemaps?.[oldPath]?.to === rec.to || live.has(oldPath)) continue;
      this._notifyPathChange(oldPath, rec.to);
    }
    this._lastExpandedRemaps = remaps;
  }

  // 解析当前窗口对应的 `workspaceStorage/*/state.vscdb`（复用 workspaceBridge 共享实现）
  _resolveEffectiveStorageDbPath() {
    return resolveEffectiveWorkspaceStateDb({
      storageDbPath: this._storageDbPath,
      globalStorageDbPath: this._globalStorageDbPath,
    });
  }

  // 本窗改名、跨窗同步与拖动共用同一条路径变更，保持已选项目及其子目录的身份。
  _notifyPathChange(oldPath, newPath, targetProjectRoot) {
    if (!oldPath || !newPath) return;
    if (oldPath !== newPath) {
      for (const dir of [...this._clientExpandedDirs]) {
        if (!hasProjectPrefix(dir, oldPath)) continue;
        this._clientExpandedDirs.delete(dir);
        this._clientExpandedDirs.add(newPath + dir.slice(oldPath.length));
      }
      const selected = this._manualSelection;
      if (selected?.projectId?.startsWith("proj:path:") && selected.projectPath &&
          hasProjectPrefix(selected.projectPath, oldPath)) {
        const folder = newPath + selected.projectPath.slice(oldPath.length);
        this.selectHubRow("", "proj:path:" + (foldProjectPaths ? folder.toLowerCase() : folder), folder);
      }
    }
    this._view?.webview.postMessage({ type: "fsEntryRenamed", foldProjectPaths, oldPath, newPath, targetProjectRoot });
  }

  // 原生面板探测仅驱动 HUD 和 Turn Rail；若刚发生厂商切换且焦点尚未确认，焦点就绪后（且用户未做新手选）再确认持久化或遇 Home 清除临时展示
  _syncActiveSessionFromSideChat(data, observation) {
    const activeH = this._activeHarness || "antigravity";
    const validIds = new Set(
      (data?.sessions || []).filter((s) => s.harness === activeH).map((s) => s.id)
    );
    let detected = observation ?? this._registry.detectFocusedSession(activeH, {
      storageDbPath: this._resolveEffectiveStorageDbPath(),
      globalStorageDbPath: this._globalStorageDbPath,
      validSessionIds: null,
    });
    const rawDetectedId = detected?.sessionId || "";
    const isConfirmedInList = Boolean(rawDetectedId && validIds.has(rawDetectedId));
    if (rawDetectedId && !isConfirmedInList) {
      const probeKey = activeH + ":" + rawDetectedId;
      if (this._lastUnmatchedFocusProbeKey !== probeKey) {
        this._lastUnmatchedFocusProbeKey = probeKey;
        this._registry.get(activeH)?.invalidateCache();
        this.scheduleRefresh(80);
      }
      detected = null;
    } else {
      this._lastUnmatchedFocusProbeKey = "";
    }

    const previous = this._currentOpenSessionKey;
    const state = this.getOpenSessionState(activeH);
    const focusEval = evaluateSessionFocus(activeH, state, detected);
    const key = focusEval.key;

    let selectionResolved = false;
    if (this._pendingVendorSwitchHarness === activeH) {
      if (focusEval.accepted && detected?.isHomeScreen && key === "") {
        this._pendingVendorSwitchHarness = "";
        this._provisionalSwitchSessionKey = "";
        this._pendingSwitchProjectContext = null;
        if (this._manualSelection.sessionKey) {
          this._manualSelection = {
            sessionKey: "",
            projectId: this._manualSelection.projectId || "",
            projectPath: this._manualSelection.projectPath || "",
          };
          if (this._focusStore) {
            Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
          }
          this._onHubSelectionChanged?.();
        }
        selectionResolved = true;
      } else if (focusEval.accepted && isConfirmedInList && key === `${activeH}:${rawDetectedId}`) {
        const confirmedKey = `${activeH}:${rawDetectedId}`;
        this._pendingVendorSwitchHarness = "";
        this._provisionalSwitchSessionKey = "";
        this._pendingSwitchProjectContext = null;
        if (this._manualSelection.sessionKey !== confirmedKey) {
          this._manualSelection = { sessionKey: confirmedKey, projectId: "", projectPath: "" };
          if (this._focusStore) {
            Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
          }
          this._onHubSelectionChanged?.();
          selectionResolved = true;
        }
      } else {
        const nextProvisional = this._computeProvisionalSwitchFallback(activeH, data, detected);
        if (nextProvisional !== this._provisionalSwitchSessionKey) {
          this._provisionalSwitchSessionKey = nextProvisional;
          selectionResolved = true;
        }
      }
    }
    const nativeKey = detected?.sessionId ? activeH + ":" + detected.sessionId : "";
    if (nativeKey && nativeKey === this._pendingLeftSelectedKey) {
      this._pendingLeftSelectedKey = "";
      this._pendingLeftSelectedUntil = 0;
    }
    if (focusEval.accepted && (detected?.isHomeScreen || nativeKey) && nativeKey === key) {
      this._rememberFocus(activeH, key, Math.max(state.selectedAt, Number(detected.focusedAt || 0)));
    }
    this._currentOpenSessionKey = key;
    if (previous === key) return selectionResolved;
    this._onSessionFocusChanged?.(activeH, key.slice(activeH.length + 1));
    return true;
  }

  observeSideChatFocus(harness, sessions, detected) {
    if (harness !== this._activeHarness || !detected) return;
    if (this._syncActiveSessionFromSideChat({ sessions }, detected)) this.scheduleRefresh(0);
  }

  refreshFocusWhenSidebarHidden() {
    if (!this._view?.visible && this._probeSideChatFocusFast()) this.pushState(false, false);
  }

  getManualSelection() {
    return this._manualSelection;
  }

  // 外部命令可能先于 Webview 初始化完成。等前端已接收最新项目列表后再定位。
  revealProject(projectId, projectPath) {
    this.selectHubRow("", projectId, projectPath);
    this._pendingProjectReveal = projectId;
    if (this._viewReady) this.pushState(false, true);
  }

  selectHubRow(sessionKey = "", projectId = "", projectPath = "") {
    this.cancelSessionRestore();
    this._pendingVendorSwitchHarness = "";
    this._provisionalSwitchSessionKey = "";
    this._pendingSwitchProjectContext = null;
    const current = this._manualSelection;
    if (current.sessionKey === sessionKey && current.projectId === projectId && current.projectPath === projectPath) return;
    this._manualSelection = { sessionKey, projectId, projectPath };
    if (this._focusStore) Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
    this._onHubSelectionChanged?.();
    this.scheduleRefresh(0);
  }

  setOnHubSelectionChanged(callback) {
    this._onHubSelectionChanged = callback;
  }

  openNativeSession(harness, sessionId, projectPath = "") {
    return this._handleMessage({ type: "openSession", harness, sessionId, projectPath, forceScroll: true });
  }

  // 新操作即使再次点中原行，也要取消尚未完成的自动导航。
  cancelSessionRestore() {
    this._startupRestore?.focusListener?.dispose();
    this._startupRestore = null;
  }

  // 每次启动最多恢复一次，只打开已存在的原生会话。后台窗口首次获得焦点时再执行。
  async restoreSelectedSession() {
    const pending = this._startupRestore;
    if (!pending || pending.started) return;
    if (vscode.window.state?.focused === false) {
      pending.focusListener ??= vscode.window.onDidChangeWindowState(state => {
        if (state.focused) void this.restoreSelectedSession();
      });
      return;
    }
    pending.started = true;
    try {
      const cfg = readHubConfig();
      if (!isTrustedLocalWorkspace(vscode) || !["auto", "extension"].includes(cfg.launchMode)) return;
      const { key } = pending;
      const group = readSessionGroups(this._registry._baseHome)
        .find(g => g.targetKey === key || g.sourceKeys.includes(key));
      const member = group ? resolveGroupTarget(this._registry, group, key) : availableNativeSession(this._registry, key);
      if (!member || !cfg.enabledHarnesses.includes(member.harness)) return;
      const canRestore = () => this._startupRestore === pending && vscode.window.state?.focused !== false;
      const result = await this._launchInOrder(member.harness, {
        mode: "extension", nativeSessionOnly: true, sessionId: member.sessionId,
        projectPath: member.projectPath, isNew: false, canRestore,
      });
      if (result?.ok) this.scheduleRefresh(0);
    } catch (error) {
      console.warn("Hub could not restore the selected conversation:", error.message);
    } finally {
      this.cancelSessionRestore();
    }
  }

  // 保留调用方的文件或子项目范围，只在无选择时使用当前工作区。
  async reviewGitDiffWithActiveAi({ repoRoot = "", filePaths = [], label = "", sourceHarness = "" } = {}) {
    if (!isTrustedLocalWorkspace(vscode)) {
      const error = "Select a trusted local workspace before reviewing Git changes.";
      vscode.window.showWarningMessage(error);
      return { ok: false, error };
    }
    const targetHarness = (this._getActiveHarness && this._getActiveHarness()) || this._activeHarness || "antigravity";
    this.clearPendingStandaloneLaunch(targetHarness);
    const harnessName = this._registry.getLabel(targetHarness);

    const effectiveRoot = repoRoot || (filePaths.length ? "" : resolveActiveProjectWorkspaceFolder(vscode));

    const diffRes = await collectGitDiff({ repoRoot: effectiveRoot, filePaths });
    if (!diffRes.ok) {
      vscode.window.showInformationMessage(diffRes.error || "No Git changes found to review.");
      return { ok: false, error: diffRes.error };
    }

    const scopeLabel = label || diffRes.repoName || "Current Changes";
    const crossHint =
      sourceHarness && sourceHarness !== targetHarness
        ? ` (authored by ${this._registry.getLabel(sourceHarness)}, cross-reviewed by ${harnessName})`
        : "";

    const promptLines = [
      `Act as a senior staff engineer and provide a high-density, no-fluff Code Review of the following Git changes${crossHint}:`,
      `1. **Bugs, Edge Cases & Regression Risks** (cite exact files and hunks; state "None" directly if clean);`,
      `2. **Security, Performance & Maintainability Concerns** (with minimal concrete fix suggestions);`,
      `3. **Suggested Conventional Commit Message** (single concise line).`,
      ``,
      `Repository: ${diffRes.repoName} (Branch: ${diffRes.branch}${diffRes.isWorktree ? " · Worktree" : ""})`,
      `Scope: ${scopeLabel}${diffRes.fallbackLatestCommit ? " (working tree clean; fell back to latest commit HEAD)" : ""}`,
    ];
    if (diffRes.filesSummary.length > 0) {
      promptLines.push(`Changed files: ${diffRes.filesSummary.join(", ")}`);
    }
    promptLines.push(``, diffRes.diffText);
    const prompt = promptLines.join("\n");

    let res;
    try {
      res = await this._reviewCoord.enqueue(targetHarness, () =>
        vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `${harnessName} reviewing Git Diff for "${scopeLabel.slice(0, 32)}${scopeLabel.length > 32 ? "…" : ""}"…`,
            cancellable: false,
          },
          async () => {
            const persistentId = this._reviewCoord.resolveSessionId(this._registry, targetHarness);
            return this._registry.sendPrompt(targetHarness, vscode, this._bridge, {
              prompt,
              title: scopeLabel,
              sessionId: persistentId,
              deepReadTitle: CODE_REVIEW_SESSION_TITLE,
              mode: readHubConfig().launchMode,
              allowWorkspaceWrite: false,
              projectPath: effectiveRoot || diffRes.repoRoot,
              onSessionCreated: (createdId) => {
                if (createdId) this._reviewCoord.saveSessionId(targetHarness, createdId);
                this._registry.invalidateAll();
                this.pushState(false, true);
              },
            });
          }
        )
      );

      if (res?.ok) {
        if (res.sessionId) this._reviewCoord.saveSessionId(targetHarness, res.sessionId);
        this._registry.invalidateAll();
        this.pushState(false, true);
        let hint = `Review request sent to ${harnessName}`;
        if (res.via === "clipboard-fallback") {
          hint = `Opened ${harnessName}; Diff Review prompt copied — press ⌘V to send`;
        } else if (res.via === "prefill") {
          hint = `Prefilled Diff Review in ${harnessName} "${CODE_REVIEW_SESSION_TITLE}" — press Enter to send`;
        }
        vscode.window.setStatusBarMessage(hint, 4500);
      } else {
        vscode.window.showWarningMessage(res?.error || `Could not send the Git diff to ${harnessName}`);
      }
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
      vscode.window.showWarningMessage(`Failed to send Diff to ${harnessName}: ${res.error}`);
    }
    return res;
  }

  // Feature 4: 选中编辑器或 Diff 视图中的具体代码行，附加修改批注一键打回当前右侧 AI 精准返工
  // Send annotated code/diff line selection directly to the active right Side Chat (reusing open coding session if matched)
  async sendSelectionFeedbackToActiveAi() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Open a file or Diff editor and select code lines first.");
      return { ok: false };
    }

    const doc = editor.document;
    let filePath = "";
    if (doc.uri.scheme === "file") {
      filePath = doc.uri.fsPath;
    } else if (doc.uri.scheme === "harness-hub-git") {
      const q = new URLSearchParams(doc.uri.query || "");
      const repo = q.get("repo") || "";
      const rel = q.get("rel") || "";
      if (repo && rel) filePath = path.join(repo, rel);
    }

    const sel = editor.selection;
    const startLine = sel.start.line + 1;
    const endLine = sel.end.line + 1;
    const selectedText = sel.isEmpty
      ? doc.lineAt(sel.active.line).text
      : doc.getText(sel);

    if (!selectedText.trim()) {
      vscode.window.showInformationMessage("Select one or more non-empty lines to annotate.");
      return { ok: false };
    }

    const targetHarness =
      (this._getActiveHarness && this._getActiveHarness()) || this._activeHarness || "antigravity";
    this.clearPendingStandaloneLaunch(targetHarness);
    const harnessName = this._registry.getLabel(targetHarness);
    const repoRoot = filePath ? findGitRoot(filePath) : "";
    const displayPath =
      repoRoot && filePath
        ? path.relative(repoRoot, filePath).replace(/\\/g, "/")
        : filePath || doc.fileName || "selection";
    const lineTag = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;

    const note = await vscode.window.showInputBox({
      title: `Annotate ${displayPath}:${lineTag} → ${harnessName}`,
      prompt: "Describe what to change, fix, or refactor on these exact lines",
      placeHolder: "e.g. Avoid polling here; handle null response and add unit test",
    });
    if (!note || !note.trim()) return { ok: false };

    let diffSnippet = "";
    if (repoRoot && filePath) {
      const diffRes = await collectGitDiff({ repoRoot, filePaths: [filePath], maxChars: 3600 });
      if (diffRes.ok && !diffRes.fallbackLatestCommit) {
        diffSnippet = diffRes.diffText;
      }
    }

    const lang = doc.languageId || "";
    const promptLines = [
      `Apply the following targeted modification to this exact code location (minimal surgical edit, preserve all surrounding behavior):`,
      ``,
      `**Change Note**: ${note.trim()}`,
      `**Target File**: \`${filePath || displayPath}\` (${lineTag})`,
      ``,
      `\`\`\`${lang}`,
      selectedText.slice(0, 4000),
      `\`\`\``,
    ];
    if (diffSnippet) {
      promptLines.push(``, `Uncommitted Git Diff context for this file:`, diffSnippet);
    }
    const prompt = promptLines.join("\n");

    // 若左侧当前正选中的对话就属于该目标 Harness 且仍存活，直接续聊回原开发对话精准返工
    // Reuse the currently selected coding session for this harness if alive so edits stay in context
    const wsPath = repoRoot || (filePath && vscode.workspace.getWorkspaceFolder?.(doc.uri)?.uri.fsPath) || "";
    let resumeId = "";
    if (this._currentOpenSessionKey.startsWith(`${targetHarness}:`)) {
      const candidateId = this._currentOpenSessionKey.slice(targetHarness.length + 1);
      const provider = this._registry.get(targetHarness);
      if (provider && candidateId) {
        provider.invalidateCache();
        const snap = provider.getSnapshot({ maxSessionsPerHarness: 200, hideAutomatedReviews: true });
        const candidate = snap.sessions.find((s) => s.id === candidateId);
        if (sameHandoffProject(wsPath, candidate?.projectPath)) {
          resumeId = candidateId;
        }
      }
    }

    const cfg = readHubConfig();

    const res = await this._reviewCoord.enqueue(targetHarness, () =>
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Sending ${displayPath}:${lineTag} feedback to ${harnessName}…`,
          cancellable: false,
        },
        () =>
          this._registry.sendPrompt(targetHarness, vscode, this._bridge, {
            prompt,
            title: `${displayPath}:${lineTag}`,
            sessionId: resumeId,
            deepReadTitle: "",
            mode: cfg.launchMode,
            projectPath: wsPath,
            onSessionCreated: () => {
              this._registry.invalidateAll();
              this.pushState(false, true);
            },
          })
      )
    );

    if (res?.ok) {
      vscode.window.setStatusBarMessage(`Sent ${displayPath}:${lineTag} feedback to ${harnessName}`, 4000);
    } else {
      vscode.window.showWarningMessage(res?.error || `Failed to send feedback to ${harnessName} (copied to clipboard)`);
    }
    return res;
  }

  // Feature 5b: 交互式扫描并安全清理指向已删除本地目录的孤儿项目与会话记录
  // Scan & safely clean orphaned project/session records whose local workspace directories no longer exist
  async cleanOrphanedRecordsInteractive() {
    const codex = this._registry.get("codex");
    const catalogIds = codex?.listOrphanedCatalogEntries?.() || [];
    const cfg = readHubConfig();
    // 重新加载项目与会话，找出工作目录已不存在的记录。
    const scan = () => {
      this._registry.invalidateAll();
      return findOrphanedRecords(this._registry.loadAll({ ...cfg, maxSessionsPerHarness: 200 }));
    };
    const { orphanedProjects, orphanedSessions } = scan();

    if (!orphanedProjects.length && !orphanedSessions.length && !catalogIds.length) {
      vscode.window.showInformationMessage(
        "All project and session workspace paths exist on disk — 0 orphaned records found."
      );
      return { cleaned: 0 };
    }

    const picks = [
      ...catalogIds.map((id) => ({
        label: id,
        description: "Stale Codex catalog entry",
        kindType: "catalog",
        item: id,
        picked: true,
      })),
      ...orphanedProjects.map((p) => ({
        label: `$(folder) [${this._registry.getLabel(p.harness)}] ${p.name}`,
        description: `Orphaned Project (${p.sessionCount} chats)`,
        detail: `Missing folder: ${p.path}`,
        picked: true,
        kindType: "project",
        item: p,
      })),
      ...orphanedSessions.map((s) => ({
        label: `$(comment) [${this._registry.getLabel(s.harness)}] ${s.title}`,
        description: "Orphaned Session",
        detail: `Missing folder: ${s.projectPath}`,
        picked: true,
        kindType: "session",
        item: s,
      })),
    ];

    const selected = await vscode.window.showQuickPick(picks, {
      canPickMany: true,
      title: `Clean Orphaned Records (${picks.length} found)`,
      placeHolder: "Uncheck any record you want to keep; confirmed records will be removed from harness storage",
    });
    if (!selected || selected.length === 0) return { cleaned: 0 };

    let cleaned = 0;
    const failures = [];
    const ids = selected.filter((entry) => entry.kindType === "catalog").map((entry) => entry.item);
    if (ids.length) {
      const result = codex.reconcileOrphanedCatalogEntries(ids);
      cleaned += result.prunedIds?.length || 0;
      if (!result.ok) failures.push(result.error);
    }
    for (const entry of selected) {
      if (entry.kindType === "project") {
        const p = scan().orphanedProjects.find((item) =>
          item.id === entry.item.id && item.harness === entry.item.harness && item.path === entry.item.path
        );
        if (!p || fs.existsSync(p.path)) continue;
        const approved = new Set(entry.item.sessions.map((s) => s.harness + ":" + s.id));
        if (p.sessions.some((s) => !approved.has(s.harness + ":" + s.id))) continue;
        const r = await this._registry.deleteProject(vscode, {
          harness: p.harness,
          rawId: p.rawId,
          name: p.name,
          projectPath: p.path,
          sessionAction: "delete",
          backingProjects: [p],
          onlySelectedBacking: true,
          sessions: Array.isArray(p.sessions) ? p.sessions : [],
        });
        for (const child of r.sessionResults || []) {
          if (child.ok) this._clearRemovedSessionRefs(child.harness, child.id);
        }
        if (r.ok) cleaned++;
        else failures.push(r.error);
      } else if (entry.kindType === "session") {
        const s = scan().orphanedSessions.find((item) =>
          item.id === entry.item.id && item.harness === entry.item.harness && item.projectPath === entry.item.projectPath
        );
        if (!s || fs.existsSync(s.projectPath)) continue;
        let r;
        try {
          r = await this._registry.deleteSession(vscode, {
            harness: s.harness,
            sessionId: s.id,
            filePath: s.filePath || "",
          });
        } catch (err) {
          r = { ok: false, error: err.message };
        }
        if (r?.ok) {
          cleaned++;
          this._clearRemovedSessionRefs(s.harness, s.id);
        } else failures.push(s.id + ": " + r.error);
      }
    }

    this._registry.invalidateAll();
    this.pushState(false, true);
    this._onDataMutated?.();
    vscode.window.setStatusBarMessage(`Cleaned ${cleaned} orphaned record(s)`, 4000);
    if (failures.length) vscode.window.showWarningMessage(failures.join("\n"));
    return { cleaned, failures };
  }

  // 先解除当前视图的归属，再释放监听。排队中的旧回调不能操作下一次挂载。
  _detachView() {
    this._viewReady = false;
    this._dropTracker.cancelAll();
    const listeners = this._viewDisposables;
    this._viewDisposables = [];
    this._view = null;
    this._stopVisibilityPolling();
    // 新视图会按保存的展开状态重新请求，旧视图不能替它继续订阅目录。
    this._diskCoalescer.cancel();
    this._clientExpandedDirs.clear();
    this._expandedDirectoryStats?.clear();
    for (const watcher of this._watchedDiskRoots.values()) {
      try { watcher.close(); } catch {}
    }
    this._watchedDiskRoots.clear();
    for (const listener of listeners) {
      try { listener.dispose(); } catch {}
    }
  }

  // VS Code 挂载左侧 Agent Sessions Webview 面板时初始化 HTML、消息通道与可见性轮询
  resolveWebviewView(webviewView) {
    this._detachView();
    const listeners = this._viewDisposables;
    this._view = webviewView;
    this._hasPushedOnce = false;
    this._hasLiveRunning = false;
    this._lastFingerprint = "";
    this._lastPayloadJson = "";

    // 目录只注入一次。实时启用名单随 state 下发，重新启用的助手无需重载窗口。
    const catalog = this._registry.getCatalog();

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")],
    };
    webviewView.webview.html = buildAgentSessionsSidebarHtml(webviewView.webview, this._extensionUri, catalog);

    listeners.push(
      webviewView.webview.onDidReceiveMessage((msg) => {
        if (this._viewDisposables !== listeners) return;
        Promise.resolve(this._handleMessage(msg)).catch((error) => {
          vscode.window.showErrorMessage(`Hub action failed: ${error.message || String(error)}`);
        });
      }),
      webviewView.onDidChangeVisibility(() => {
        if (this._viewDisposables !== listeners) return;
        if (webviewView.visible) {
          this.checkFingerprintAndRefresh(true);
          this._startVisibilityPolling();
        } else {
          this._stopVisibilityPolling();
        }
      }),
      webviewView.onDidDispose(() => {
        if (this._viewDisposables === listeners) this._detachView();
      })
    );
  }

  // 从文件区或其他树中的同一目录改名时，都先展示完整的新旧路径，再复核目录身份。
  async _confirmProjectFolderRename(project, identity, proposedName) {
    const folder = project.path;
    const original = path.basename(folder);
    const validateInput = value => {
      const name = value.trim();
      return !name || name === "." || name === ".." || /[\\/\0]/.test(name) || path.isAbsolute(name)
        ? "Enter a single folder name" : undefined;
    };
    const input = proposedName ?? await vscode.window.showInputBox({
      title: "Rename Linked Folder on Disk",
      prompt: "This changes the folder path. To change the project name, press F2 on its heading.",
      value: original,
      validateInput,
    });
    if (typeof input !== "string" || validateInput(input) || input.trim() === original) return;
    const name = input.trim();
    const destination = path.join(path.dirname(folder), name);
    const confirm = "Rename on Disk";
    const choice = await vscode.window.showWarningMessage(
      `Rename the folder linked to “${project.name}” on disk?`,
      { modal: true, detail: `From\n${folder}\n\nTo\n${destination}` },
      confirm
    );
    if (choice !== confirm) return;
    const stillLinked = this._registry.loadAll(readHubConfig()).projects.some(p =>
      !p.isVirtual && p.id === project.id && p.path === folder && p.canOpenFolder);
    if (!stillLinked || readDirectoryIdentity(folder) !== identity) {
      vscode.window.showErrorMessage("The folder changed during confirmation. Refresh the project list and try again.");
      return;
    }
    return name;
  }

  // 统一分发处理来自左侧 Agent Sessions 前端 Webview 的所有用户交互消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const cfg = readHubConfig();

    switch (msg.type) {
      case "ready":
        this._viewReady = true;
        this.pushState(true, true);
        this._startVisibilityPolling();
        break;

      case "openWelcome":
        await vscode.commands.executeCommand("harnessHub.openWelcome");
        break;

      case "openOmniSearch":
        await vscode.commands.executeCommand("harnessHub.omniSearch");
        break;

      case "openSetup": {
        const snap = this._registry.loadAll(cfg);
        await this._bridge.showSetupWizard(this._registry, {
          sessions: snap.sessions,
          onCleanOrphans: () => this.cleanOrphanedRecordsInteractive(),
        });
        this.pushState(false, true);
        break;
      }

      case "collaborate":
        await this._bridge.runCollaborativeAction(this._registry, {
          intent: msg.intent || "",
          targetHarness: msg.targetHarness || "",
          targetKind: msg.targetKind || "",
          projectId: msg.projectId || "",
          projectPath: msg.projectPath || "",
          projectName: msg.projectName || "",
          sessionId: msg.sessionId || "",
          sourceHarness: msg.sourceHarness || "",
          filePath: msg.filePath || "",
          setActiveHarness: (h) => {
            this.clearPendingStandaloneLaunch(h);
            this.setActiveHarness(h);
          },
          onCompleted: () => {
            invalidateGitCache();
            this._registry.invalidateAll();
            this.pushState(false, true);
            if (this._onDataMutated) this._onDataMutated();
          },
        });
        break;

      case "openProjectMemory":
        await this._bridge.openProjectSharedMemory(this._registry, {
          projectId: msg.projectId || "",
          projectPath: msg.projectPath || "",
          projectName: msg.projectName || "",
        });
        break;

      case "markAllRead":
        if (this._seenStore) {
          const snap = this._registry.loadAll(cfg);
          await this._seenStore.markManySeen(snap.sessions);
          this.pushState(false, true);
        }
        break;

      case "switchHarness":
      case "newSession":
      case "openSession":
      case "openInTerminal": {
        this.cancelSessionRestore();
        let targetHarness = msg.harness || "antigravity";
        const isExternalLaunch = msg.type === "openInTerminal";
        let nativeSessionOnly = false;
        let closeReader = null;
        if (msg.clickSequence) this._clickSequence = msg.clickSequence;
        if (msg.type === "openSession") {
          if (!msg.sessionId) break;
          const key = targetHarness + ":" + msg.sessionId;
          const group = readGroupsForNavigation(this._registry._baseHome)
            .find(g => g.targetKey === key || g.sourceKeys.includes(key));
          if (group) {
            const member = resolveGroupTarget(this._registry, group, key);
            if (!member) {
              this.selectHubRow(key);
              this.pushState(false, true);
              await vscode.window.showWarningMessage("The target conversation is unavailable: " + group.targetKey);
              break;
            }
            const selectedKey = member.harness + ":" + member.sessionId;
            // 最近列表中可见的来源行仍代表本次点击，续聊目标可以在列表外。
            this.selectHubRow(this._visibleSessions?.has(key) ? key : selectedKey);
            targetHarness = member.harness;
            msg = { ...msg, ...member, projectPath: member.projectPath || (selectedKey === key ? msg.projectPath : "") || "" };
            nativeSessionOnly = true;
            if (selectedKey === group.targetKey) closeReader = this._captureVisibleReader?.(group.targetKey);
          } else this.selectHubRow(key);
        }
        if (msg.type === "newSession") this.selectHubRow();
        if (
          !isExternalLaunch &&
          typeof this._onEnsureStandaloneWorkspace === "function" &&
          (targetHarness === "codex" || (msg.type === "newSession" && !msg.projectPath)) &&
          (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0)
        ) {
          if (
            await this._onEnsureStandaloneWorkspace({
              type: msg.type,
              harness: targetHarness,
              sessionId: msg.sessionId || "",
              projectPath: msg.projectPath || "",
              modelLabel: msg.modelLabel || "",
              nativeSessionOnly,
            })
          ) {
            break;
          }
        }
        const now = Date.now();
        if (!isExternalLaunch) {
          this._lastSwitchAt = now;
          if (msg.type === "newSession") {
            this._pendingLeftSelectedKey = "";
            this._pendingLeftSelectedUntil = 0;
            if (!msg.projectPath) {
              this._recordPendingStandaloneLaunch(targetHarness, now);
            } else {
              this._pendingStandaloneLaunchByHarness.delete(targetHarness);
            }
          } else if (msg.sessionId) {
            this.clearPendingStandaloneLaunch(targetHarness);
            const sKey = `${targetHarness}:${msg.sessionId}`;
            this._pendingLeftSelectedKey = sKey;
            this._pendingLeftSelectedUntil = now + 4200;
            if (msg.forceScroll) this._view?.webview.postMessage({
              type: "selectSession", userSelected: true, harness: targetHarness, sessionId: msg.sessionId,
              forceScroll: true, clickSequence: this._clickSequence || 0,
            });
            this.pushState(false, true);
            if (this._seenStore) {
              Promise.resolve(this._seenStore.markSeen(sKey, now)).catch(() => {});
            }
          }
        } else if (msg.sessionId && this._seenStore) {
          Promise.resolve(this._seenStore.markSeen(`${targetHarness}:${msg.sessionId}`, now)).catch(() => {});
        }
        const provider = this._registry.get(targetHarness);
        const hasExt = provider ? provider.detectCapabilities(vscode).hasExtension : false;
        const mode =
          msg.type === "openInTerminal"
            ? "terminal"
            : nativeSessionOnly || (msg.type === "switchHarness" && hasExt)
              ? "extension"
              : cfg.launchMode;
        const launchOptions = {
          mode, sessionId: msg.sessionId || null, isNew: msg.type === "newSession",
          projectPath: msg.projectPath || "", modelLabel: msg.modelLabel || "", nativeSessionOnly,
        };
        const res = await this._launchInOrder(targetHarness, launchOptions, isExternalLaunch);
        if (!res) break;
        if (!isExternalLaunch && (!res.ok || (res.via && res.via !== "extension"))) {
          this._pendingLeftSelectedKey = "";
          this._pendingLeftSelectedUntil = 0;
          this.pushState(false, true);
        }
        if (res.ok) closeReader?.();
        if (!res.ok) {
          if (msg.type === "newSession" && !msg.projectPath) {
            this.clearPendingStandaloneLaunch(targetHarness);
          }
          const picked = await vscode.window.showWarningMessage(
            res.error || `Unable to launch ${this._registry.getLabel(targetHarness)}`,
            "Open Setup"
          );
          if (picked === "Open Setup") {
            await this._bridge.showSetupWizard(this._registry);
          }
        }
        if (msg.type === "newSession") {
          this.scheduleRefresh(900);
          if (this._onDataMutated) this._onDataMutated();
        } else if (msg.type === "switchHarness") {
          this.pushState(false, false);
          if (this._onDataMutated) this._onDataMutated();
        }
        break;
      }

      case "selectProjectRow":
        this._clickSequence = msg.clickSequence || this._clickSequence;
        this.selectHubRow("", msg.projectId || "", msg.projectPath || "");
        this.pushState(false, true);
        break;

      case "openProjectFolder":
        await this._bridge.openProjectFolder(msg.path);
        break;

      case "openOutputFolder": {
        // 仅会话快捷入口可以启动文件管理器。项目根展开走 listFiles。
        const folder = msg.folderPath;
        const link = this._outputDirectories?.get(folder);
        if (!link?.identity || !link.sessions.has(msg.sessionKey) || readDirectoryIdentity(folder) !== link.identity) {
          vscode.window.showWarningMessage("This folder is no longer available. Refresh Agent Sessions.");
          break;
        }
        try {
          // VS Code 部分桌面版本会再次编码 URI 中的 # 和 ?，在这些路径上直接传递完整的文件 URL。
          const uri = /[#?]/.test(folder) ? pathToFileURL(folder).href : vscode.Uri.file(folder);
          if (!await vscode.env.openExternal(uri)) throw Error("The system file manager did not open.");
        } catch (error) {
          vscode.window.showWarningMessage("Could not open " + folder + " · " + error.message);
        }
        break;
      }

      case "listFiles":
        this._sendDirectory(msg.dirPath);
        break;

      case "collapseDir":
        if (this._clientExpandedDirs.delete(msg.dirPath)) this._syncLiveRootWatchers(this._lastWatchData);
        break;

      case "revealInFinder": {
        const rev = await revealInFinder(vscode, msg.targetPath);
        if (!rev.ok) {
          vscode.window.showWarningMessage(rev.error || "Unable to reveal item in Finder");
        }
        break;
      }

      case "renameProjectFolder":
      case "renameFsEntry": {
        const requestedRoot = msg.type === "renameProjectFolder";
        const identity = readDirectoryIdentity(msg.oldPath);
        const project = identity && this._registry.loadAll(cfg).projects.find(p =>
          !p.isVirtual && p.path && (p.path === msg.oldPath ||
            (p.path.toLowerCase() === msg.oldPath.toLowerCase() && sameHandoffProject(p.path, msg.oldPath))));
        if (requestedRoot && (!project || project.id !== msg.projectId || !project.canOpenFolder)) {
          vscode.window.showErrorMessage("This project folder is no longer available. Refresh the project list.");
          break;
        }
        let newName = msg.newName;
        if (project) {
          newName = await this._confirmProjectFolderRename(project, identity, requestedRoot ? undefined : newName);
          if (!newName) break;
        }
        const res = await renameFileSystemEntry(vscode, {
          oldPath: project?.path || msg.oldPath,
          newName,
          baseHome: this._registry._baseHome,
        });
        if (!res.ok) {
          vscode.window.showErrorMessage(`Rename failed: ${res.error || "Unknown error"}`);
          this.pushState(false, true);
          break;
        }
        if (!res.unchanged) {
          this._notifyPathChange(res.oldPath, res.newPath);
          this.onExternalFsMutated();
          if (this._onDataMutated) this._onDataMutated();
          vscode.window.setStatusBarMessage(`Renamed to "${res.newName}" and synced tree`, 3200);
        }
        break;
      }

      case "createFsEntry": {
        const kindWord = msg.isDir ? "Folder" : "File";
        const parentName = path.basename(msg.parentDir || "") || "Folder";
        const entered =
          msg.name ||
          (await vscode.window.showInputBox({
            title: `New ${kindWord} in "${parentName}"`,
            prompt: `Enter ${kindWord.toLowerCase()} name (supports nested subpaths like sub/item.py)`,
            placeHolder: msg.isDir ? "e.g. experiments" : "e.g. notes.md",
          }));
        if (!entered || !entered.trim()) break;
        const created = await createFileSystemEntry(vscode, {
          baseHome: this._registry._baseHome,
          parentDir: msg.parentDir,
          name: entered.trim(),
          isDir: Boolean(msg.isDir),
          sessionKey: msg.sessionKey || "",
        });
        if (!created.ok) {
          vscode.window.showErrorMessage(`Create ${kindWord.toLowerCase()} failed: ${created.error}`);
          break;
        }
        this.onExternalFsMutated();
        if (!created.isDir) {
          // 新建的 0 字节空白文件直接打开源码编辑器方便立刻输入；已有内容文件按全局阅读/浏览器模式打开
          // Open freshly created 0-byte empty files in source editor for immediate typing
          let isEmptyNew = false;
          try {
            isEmptyNew = fs.statSync(created.path).size === 0;
          } catch {}
          await this._bridge.openCodeFile(created.path, { forceSource: isEmptyNew });
        }
        vscode.window.setStatusBarMessage(
          `Created ${kindWord.toLowerCase()} "${path.basename(created.path)}"`,
          3000
        );
        break;
      }

      case "deleteFsEntry": {
        const targetPath = msg.targetPath;
        const base = path.basename(targetPath || "") || "item";
        const identity = readDirectoryIdentity(targetPath);
        const confirm = await vscode.window.showWarningMessage(
          `Move "${base}" to Trash?`,
          { modal: true, detail: targetPath },
          "Move to Trash"
        );
        if (confirm !== "Move to Trash") break;
        // 跨窗口移动、重新登记或替换过的目录都不能沿用旧菜单的删除请求。
        if (identity !== readDirectoryIdentity(targetPath)) {
          vscode.window.showErrorMessage("The folder changed during confirmation. Refresh the project list and try again.");
          break;
        }
        if (identity && this._registry.loadAll(cfg).projects.some(p =>
          !p.isVirtual && p.path && hasProjectPrefix(p.path, targetPath))) {
          vscode.window.showErrorMessage("This folder contains a registered project. Manage it from the project heading.");
          break;
        }
        const del = await deleteFileSystemEntry(vscode, { targetPath });
        if (!del.ok) {
          vscode.window.showErrorMessage(`Delete failed: ${del.error}`);
          break;
        }
        for (const dir of this._clientExpandedDirs) {
          if (hasProjectPrefix(dir, targetPath)) this._clientExpandedDirs.delete(dir);
        }
        this.onExternalFsMutated();
        vscode.window.setStatusBarMessage(`Moved "${base}" to Trash`, 3000);
        break;
      }

      case "dropFsEntries": {
        const res = await transferFileSystemEntries(vscode, {
          baseHome: this._registry._baseHome,
          sourcePaths: Array.isArray(msg.sourcePaths) ? msg.sourcePaths : [],
          targetDir: msg.targetDir || "",
          targetProjectRoot: msg.targetProjectRoot || "",
          targetSessionKey: msg.targetSessionKey || "",
          mode: msg.mode || "auto",
          sourceOrigin: msg.sourceOrigin || "external",
        });
        if (!res.ok) {
          vscode.window.showErrorMessage(`Drag & drop failed: ${res.error || "Unable to transfer"}`);
          break;
        }
        for (const r of res.results || []) {
          if (r.action === "moved" && r.oldPath && r.newPath && r.oldPath !== r.newPath) {
            this._notifyPathChange(r.oldPath, r.newPath);
          }
        }
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        if (res.error) {
          vscode.window.showWarningMessage(`Partial transfer warning: ${res.error}`);
        } else {
          const verb =
            res.results[0]?.action === "moved"
              ? "Moved"
              : res.results[0]?.action === "copied"
                ? "Added"
                : "Attached";
          const destLabel = msg.targetDir && msg.mode !== "linkSessionOnly"
            ? `"${path.basename(msg.targetDir)}"`
            : "session";
          vscode.window.setStatusBarMessage(
            `${verb} ${res.results.length} item(s) to ${destLabel}`,
            3200
          );
        }
        break;
      }

      case "uploadDroppedEntries": {
        const failedList = Array.isArray(msg.failedPaths) ? msg.failedPaths : [];
        const up = writeUploadedDropEntries({
          baseHome: this._registry._baseHome,
          targetDir: msg.targetDir || "",
          entries: Array.isArray(msg.entries) ? msg.entries : [],
          targetSessionKey: msg.targetSessionKey || "",
        });
        const issues = [...failedList.slice(0, 3)];
        if (up.error && msg.entries?.length) issues.push(up.error);
        if (!up.ok) {
          const reason = issues.join("; ") || up.error || "Unable to write files";
          vscode.window.showErrorMessage(`Drop import failed: ${reason}`);
          break;
        }
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        if (issues.length) {
          vscode.window.showWarningMessage(`Imported ${up.written.length} item(s). Skipped: ${issues.join("; ")}`);
        } else {
          vscode.window.setStatusBarMessage(
            `Imported ${up.written.length} dropped item(s) into "${path.basename(msg.targetDir || "")}"`,
            3200
          );
        }
        break;
      }

      case "detachSessionFile": {
        const key = msg.sessionKey || "";
        const session = this._visibleSessions?.get(key);
        if (!session || !msg.chooseLinked) break;
        const home = this._registry._baseHome;
        const members = session.mergedSourceKeys || [];
        const missing = missingSessionLinks(home);
        // 来源折叠后仍可在合并行管理各自的关联。相同路径按原会话分别列出。
        const items = [key, ...members].flatMap(owner => {
          const row = owner === key ? session : this._lastWatchData?.sessions?.find(s => s.harness + ":" + s.id === owner);
          const detail = members.length ? [row?.title, owner].filter(Boolean).join(" · ") : undefined;
          return [
            ...(missing.get(owner) || []).map(ref => ({
              owner, missing: ref, label: "Missing · " + path.basename(ref.path), description: ref.path, detail,
            })),
            ...getSessionExtraFiles(owner, { baseHome: home, projectPath: row?.projectPath }).map(file => ({
              owner, label: path.basename(file), description: file, detail,
            })),
          ];
        });
        if (!items.length) break;
        const picked = await vscode.window.showQuickPick(items, {
          title: "Links · " + session.title, placeHolder: "Locate missing links or unlink a file. Files stay on disk.",
          matchOnDescription: true, matchOnDetail: true,
        });
        if (!picked || !items.includes(picked)) break;
        const { description: targetPath, owner } = picked;
        let replacement;
        if (picked.missing) {
          const action = await vscode.window.showWarningMessage("This link is unavailable.", {
            modal: true, detail: targetPath + "\n\nOnly the selected conversation link will change.",
          }, "Locate…", "Unlink");
          if (action === "Locate…") {
            const [uri] = await vscode.window.showOpenDialog({
              canSelectFiles: true, canSelectFolders: true, canSelectMany: false, openLabel: "Relink",
            }) || [];
            if (!uri) break;
            replacement = localFilePath(uri);
            if (!isTrustedLocalWorkspace(vscode) || !replacement) {
              vscode.window.showWarningMessage("Select a local file or folder in a trusted window.");
              break;
            }
          } else if (action !== "Unlink") break;
        }
        const removed = withFileLockSync(resolveSessionGroupsPath(home), () => {
          const group = readSessionGroups(home).find(g => g.targetKey === key || g.sourceKeys.includes(key));
          if ((group || members.length) && !sameGroupMembers(group, { targetKey: key, sourceKeys: members })) return false;
          if (picked.missing) return recordSessionExtraFiles(owner, replacement ? [replacement] : [], home, picked.missing);
          return detachSessionFile(owner, targetPath, home, { linkOnly: true }).ok;
        });
        if (removed) {
          this.onExternalFsMutated();
          if (this._onDataMutated) this._onDataMutated();
          vscode.window.setStatusBarMessage(
            replacement ? "Linked " + replacement : `Unlinked "${path.basename(targetPath)}" (kept on disk)`,
            3200
          );
        } else if (picked.missing) vscode.window.showWarningMessage("The link changed or the selected location is unavailable. Check the link again.");
        break;
      }

      case "pickAndAddFsEntries": {
        const attach = Boolean(msg.targetSessionKey && msg.mode !== "copy");
        const defaultUri =
          msg.targetDir && fs.existsSync(msg.targetDir)
            ? vscode.Uri.file(msg.targetDir)
            : undefined;
        const uris = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: true,
          defaultUri,
          openLabel: attach ? "Link to Session" : "Copy to Folder",
        });
        if (!uris || uris.length === 0) break;
        const pickedPaths = uris.map(localFilePath).filter(Boolean);
        if (pickedPaths.length !== uris.length) {
          vscode.window.showWarningMessage("Skipped " + (uris.length - pickedPaths.length) + " non-local resource(s).");
          if (!pickedPaths.length) break;
        }
        const res = await transferFileSystemEntries(vscode, {
          baseHome: this._registry._baseHome,
          sourcePaths: pickedPaths,
          targetDir: attach ? "" : msg.targetDir || "",
          targetProjectRoot: msg.targetProjectRoot || "",
          targetSessionKey: msg.targetSessionKey || "",
          mode: attach ? "linkSessionOnly" : "copy",
          sourceOrigin: "external",
        });
        if (!res.ok) {
          vscode.window.showErrorMessage(`Add failed: ${res.error || "Unable to add items"}`);
          break;
        }
        if (res.error) vscode.window.showWarningMessage(res.error);
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        vscode.window.setStatusBarMessage(
          `${attach ? "Linked" : "Copied"} ${res.results.length} item(s)`,
          3200
        );
        break;
      }

      case "dropOpenProject":
      case "addLocalFolderProject": {
        let folders;
        if (msg.type === "dropOpenProject") {
          if (msg.missingPaths) {
            vscode.window.showWarningMessage("Some items have no local path. Use the Projects + button to select their folders.");
          }
          folders = (Array.isArray(msg.sourcePaths) ? msg.sourcePaths : []).filter(Boolean);
        } else {
          const uris = await vscode.window.showOpenDialog({
            title: "Add a Global Project Folder",
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: true,
            openLabel: "Add Project",
          });
          if (!uris?.length) break;
          folders = uris.map((u) => u.scheme && u.scheme !== "file" ? "" : u.fsPath);
        }
        const added = [];
        const failures = [];
        for (const folder of new Set(folders)) {
          try {
            const result = await useResourceProject(vscode, { scheme: "file", fsPath: folder }, this._registry._baseHome);
            if (result.ok) {
              if (!added.some(p => p.projectId === result.projectId)) added.push(result);
            } else if (!result.cancelled) failures.push(result.error);
          } catch (error) {
            failures.push(`${folder}: ${error.message}`);
          }
        }
        if (added.length) {
          this.onExternalFsMutated();
          if (this._onDataMutated) this._onDataMutated();
          this._view?.webview.postMessage({ type: "projectAdded", projectId: added[0].projectId });
          vscode.window.setStatusBarMessage(`${added.length} project(s) available in Projects`, 3200);
        }
        if (failures.length) vscode.window.showErrorMessage(failures.join("\n"));
        break;
      }

      case "promoteToProject": {
        let folderPath = String(msg.folderPath || "").trim();
        if (!folderPath || !fs.existsSync(folderPath)) {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: "Select Folder for Independent Project",
          });
          if (!picked || !picked[0]) break;
          folderPath = picked[0].fsPath;
        }
        const defaultName =
          String(msg.suggestedName || "").trim() || path.basename(folderPath) || "Project";
        const chosenName = msg.skipPrompt
          ? defaultName
          : await vscode.window.showInputBox({
              title: "Promote to Independent Project",
              prompt: `Project display name for "${folderPath}"`,
              value: defaultName,
            });
        if (chosenName === undefined) break;
        const res = await this._registry.promoteIndependentProject(vscode, {
          projectPath: folderPath,
          name: chosenName.trim() || defaultName,
          session:
            msg.harness && msg.sessionId
              ? { harness: msg.harness, id: msg.sessionId }
              : null,
        });
        if (!res.ok) {
          vscode.window.showErrorMessage(`Promote failed: ${res.error}`);
          break;
        }
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        this._view?.webview.postMessage({ type: "projectAdded", projectId: res.projectId });
        vscode.window.setStatusBarMessage(
          `Extracted "${res.name}" as an independent Project`,
          3400
        );
        break;
      }

      case "moveProjectIntoFolder": {
        const projects = this._registry.loadAll(readHubConfig()).projects.filter((p) =>
          !p.isVirtual && !p.id.startsWith("proj:broad:") && p.canOpenFolder && p.path
        );
        const source = projects.find((p) => p.path === msg.projectPath);
        if (!source) {
          vscode.window.showErrorMessage("The project folder is no longer available.");
          break;
        }
        let targetProjectRoot = msg.targetProjectRoot;
        let targetDir = msg.targetDir;
        if (targetProjectRoot === undefined && targetDir === undefined) {
          const destinations = projects.filter((p) => {
            const relative = path.relative(source.path, p.path);
            return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
          });
          const pick = await vscode.window.showQuickPick([
            ...destinations.map((p) => ({ label: p.name, description: p.path, folder: p.path })),
            { label: "$(folder-opened) Choose a Subfolder inside a Project…" },
          ], { title: `Move "${source.name}" folder on disk`, placeHolder: "Choose the folder that will contain this project" });
          if (!pick) break;
          targetProjectRoot = targetDir = pick.folder;
          if (!targetDir) {
            const uris = await vscode.window.showOpenDialog({
              title: "Move into a Project Subfolder", openLabel: "Move Here",
              canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            });
            if (!uris?.length) break;
            targetDir = uris[0].scheme === "file" ? uris[0].fsPath : "";
            targetProjectRoot = destinations.filter((p) => {
              if (!targetDir) return false;
              const relative = path.relative(p.path, targetDir);
              return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
            }).sort((a, b) => b.path.length - a.path.length)[0]?.path;
          }
        }
        const target = projects.find((p) => p.path === targetProjectRoot && p.id !== source.id);
        if (!targetDir || !target) {
          vscode.window.showErrorMessage("Choose a destination inside another registered project.");
          break;
        }
        const result = await moveProjectIntoFolder({
          projectPath: source.path, projectName: source.name, targetProjectRoot, targetDir,
          targetProjectName: target.name,
          baseHome: this._registry._baseHome,
        });
        if (!result.ok) {
          vscode.window.showErrorMessage(`Move project failed: ${result.error}`);
          break;
        }
        this._notifyPathChange(result.oldPath, result.newPath, targetProjectRoot);
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        vscode.window.setStatusBarMessage(`Moved project folder to "${result.newPath}"`, 3200);
        break;
      }

      case "moveSessionToProject": {
        if (!this._visibleSessions?.has(msg.harness + ":" + msg.sessionId)) break;
        let targetPath = msg.targetProjectPath;
        let targetName = msg.targetProjectName || "";
        if (targetPath === undefined) {
          const snap = this._registry.loadAll(readHubConfig());
          const picks = [
            ...snap.projects
              .filter((p) => !p.isVirtual && p.path)
              .map((p) => ({
                label: `$(folder) ${p.name}`,
                description: p.path,
                projectPath: p.path,
                projectName: p.name,
              })),
            {
              label: "$(new-folder) Select Another Local Folder as New Project…",
              description: "Pick any directory on this computer",
              action: "pickFolder",
            },
            {
              label: "$(comment-discussion) Move to Standalone Conversations",
              description: "Detach from project without deleting files",
              projectPath: "",
              projectName: "",
            },
          ];
          const chosen = await vscode.window.showQuickPick(picks, {
            title: `Move "${msg.title || "Session"}" to Project`,
            placeHolder: "Choose target independent project or pick a local folder",
          });
          if (!chosen) break;
          if (chosen.action === "pickFolder") {
            const uris = await vscode.window.showOpenDialog({
              canSelectFiles: false,
              canSelectFolders: true,
              canSelectMany: false,
              openLabel: "Move Session to This Project Folder",
            });
            if (!uris || !uris[0]) break;
            targetPath = uris[0].fsPath;
            targetName = path.basename(targetPath);
          } else {
            targetPath = chosen.projectPath;
            targetName = chosen.projectName;
          }
        }
        const mv = await this._registry.moveSessionToProject(vscode, {
          harness: msg.harness,
          sessionId: msg.sessionId,
          projectPath: targetPath,
          projectName: targetName,
          reviewOutputs: true,
          getConfig: readHubConfig,
        });
        if (mv.cancelled) break;
        if (!mv.ok) {
          vscode.window.showErrorMessage(`Move session failed: ${mv.error}`);
          break;
        }
        this.onExternalFsMutated();
        if (this._onDataMutated) this._onDataMutated();
        vscode.window.setStatusBarMessage(
          targetPath
            ? `Moved session to project "${mv.projectName}"` + (mv.movedFiles ? " · Files moved: " + mv.movedFiles : "")
            : "Moved session to Standalone Conversations",
          3200
        );
        break;
      }

      case "openTerminalAt": {
        this._bridge.openIntegratedTerminalAt(msg.targetPath, msg.label || "");
        break;
      }

      case "beginSideChatDrop": {
        if (!msg.dropId || this._dropTracker.has(msg.dropId)) break;
        const captured = this.captureSideChatAttachment(msg.targetHarness, msg.explicitHarness);
        const enqueueDelivery = getSerialQueueFor(this._bridge, captured.harness);
        this._dropTracker.register(msg.dropId, {
          queue: enqueueDelivery,
          value: { ...captured, enqueueDelivery },
          isTargetValid: () => Boolean(captured.isCurrent?.()),
          onTimeout: () => showAttachmentTimeoutWarning(vscode.window, captured.harness),
        });
        break;
      }

      case "attachToSideChat": {
        const consumed = msg.dropId === undefined ? null : this._dropTracker.consume(msg.dropId);
        if (consumed?.status === "expired") {
          break;
        }
        const target = msg.dropId === undefined
          ? this.captureSideChatAttachment(msg.targetHarness)
          : consumed.value;
        const targetHarness = target?.harness || msg.targetHarness;
        const isCurrent = () => target && (!msg.targetHarness || msg.targetHarness === target.harness) && target.isCurrent();
        let deliveryMsg = consumed?.status === "missing" && msg.previewOnly ? { ...msg, previewOnly: false } : msg;
        // 重试确认弹窗必须先于串行队列完成，避免等待人工点击期间阻塞其他正常拖放批次
        if (deliveryMsg.offerRetry) {
          if (!await claimDrop(vscode.window, targetHarness, deliveryMsg)) {
            consumed?.slot?.cancel?.();
            break;
          }
          deliveryMsg = { ...deliveryMsg, offerRetry: false, dragId: undefined };
        }
        const enqueueDelivery = target?.enqueueDelivery || getSerialQueueFor(this._bridge, targetHarness);
        const runDelivery = () =>
          deliverSideChatDrop(
            vscode,
            this._bridge,
            this._registry,
            targetHarness,
            deliveryMsg,
            isCurrent,
            undefined,
            enqueueDelivery
          );
        if (consumed?.slot) {
          await consumed.slot.fulfill(runDelivery);
        } else if (msg.dropId === undefined) {
          await enqueueDelivery(runDelivery);
        } else {
          await runDelivery();
        }
        break;
      }

      case "previewFileDrag":
        this._onInternalFileDragState?.(Boolean(msg.active), true);
        break;

      case "internalFileDragState": {
        if (this._onInternalFileDragState) {
          this._onInternalFileDragState(Boolean(msg.active));
        }
        break;
      }

      case "openFile":
        await this._bridge.openCodeFile(msg.filePath, {
          forceSource: Boolean(msg.forceSource),
        });
        break;

      case "openInExternalBrowser":
        await this._bridge.openHtmlInExternalBrowser(msg.filePath);
        break;

      case "openFileDiff":
        await this._bridge.openFileDiff(msg.filePath, {
          gitStatus: msg.gitStatus || "",
          repoRoot: msg.repoRoot || "",
        });
        break;

      case "openFileHistory":
        await this._bridge.openFileHistory(msg.filePath);
        break;

      case "openWorktree":
        await this._bridge.openWorktreeFolder(msg.path, { newWindow: Boolean(msg.newWindow) });
        break;

      case "reviewGitDiff":
        if ("sessionKey" in msg) {
          const session = this._visibleSessions?.get(msg.sessionKey);
          if (session?.gitRepoRoot) await this.reviewGitDiffWithActiveAi(gitReviewForSession(session));
          break;
        }
        await this.reviewGitDiffWithActiveAi({
          repoRoot: msg.repoRoot || "",
          filePaths: Array.isArray(msg.filePaths) ? msg.filePaths : [],
          label: msg.label || "",
          sourceHarness: msg.sourceHarness || "",
        });
        break;

      case "mergeSessionHistories":
      case "viewMergedHistory":
      case "viewMergedMemory":
      case "dissolveHistoryGroup":
        if (typeof msg.harness === "string" && typeof msg.sessionId === "string" && msg.sessionId) {
          const targetKey = msg.harness + ":" + msg.sessionId;
          let options;
          if (msg.type === "mergeSessionHistories" && Object.hasOwn(msg, "sourceKey")) {
            // 只接受当前侧栏展示且有原生历史的行。拖拽消息不能指定文件、项目或隐藏组员。
            if (typeof msg.sourceKey !== "string" || msg.sourceKey === targetKey ||
                !this._visibleSessions?.get(msg.sourceKey)?.historyMergeAvailable ||
                !this._visibleSessions.get(targetKey)?.historyMergeAvailable) break;
            options = { sourceKey: msg.sourceKey };
          }
          if (msg.type === "viewMergedHistory") {
            this._clickSequence = msg.clickSequence || this._clickSequence;
            this.selectHubRow(targetKey);
            this.pushState(false, true);
            options = { userGesture: false };
          }
          if (msg.type === "viewMergedMemory") {
            // 记忆链接可位于来源项目。打开它不改变选中会话或筛选标签。
            if (!this._visibleSessions?.get(targetKey)?.mergedSourceKeys?.length) break;
            options = { userGesture: false };
          }
          await vscode.commands.executeCommand("harnessHub." + msg.type, targetKey, options);
        }
        break;

      case "renameSession":
        await this._runMutation(
          () => this._registry.renameSession(vscode, msg),
          `Renamed and synced to ${this._registry.getLabel(msg.harness)}`,
          `Failed to rename ${this._registry.getLabel(msg.harness)} chat`
        );
        break;

      case "togglePinSession":
        await this._runMutation(
          () => this._registry.togglePinSession(vscode, msg),
          `${msg.pinned ? "Pinned" : "Unpinned"} and synced to ${this._registry.getLabel(msg.harness)}`,
          "Pin toggle failed"
        );
        break;

      case "archiveSession":
        await this._runMutation(
          async () => {
            const r = await this._registry.archiveSession(vscode, msg);
            if (r?.ok) this._clearRemovedSessionRefs(msg.harness, msg.sessionId);
            return r;
          },
          `Archived and synced to ${this._registry.getLabel(msg.harness)}`,
          `Failed to archive ${this._registry.getLabel(msg.harness)} chat`
        );
        break;

      case "deleteSession":
        await this._handleDeleteSession(msg);
        break;

      case "renameProject": {
        const backing = Array.isArray(msg.backingProjects) && msg.backingProjects.length > 0
          ? msg.backingProjects
          : [{ harness: msg.harness }];
        const labels = Array.from(
          new Set(backing.map((b) => b?.harness && this._registry.getLabel(b.harness)).filter(Boolean))
        ).join(" & ");
        await this._runMutation(
          () => this._registry.renameProject(vscode, msg),
          `Project renamed to "${msg.newName}" and cascaded across ${labels || "Workspace"} & Shared Memory`,
          "Failed to rename project"
        );
        break;
      }

      case "forgetOfflineProject": {
        const baseHome = this._registry._baseHome;
        const offline = this._lastWatchData?.unavailableProjects?.find(p => p.path === msg.projectPath);
        if (!offline) break;
        const record = Object.values(readProjectTopology(baseHome).customProjects).find(p => p.path === offline.path);
        if (!record?.diskIdentity) break;
        const remove = "Remove from List";
        const choice = await vscode.window.showWarningMessage(
          `Remove offline project “${offline.name}” from Agent Sessions?`,
          { modal: true, detail: `${offline.path}\n\nFiles, conversations and project memory will be kept.` }, remove);
        if (choice === remove) {
          await this._runMutation(
            () => forgetUnavailableProject({ baseHome, projectPath: record.path, diskIdentity: record.diskIdentity }),
            "Removed offline project from the list", "Could not remove project"
          );
        }
        break;
      }

      case "deleteProject":
        await this._handleDeleteProject(msg);
        break;

      default:
        break;
    }
  }

  // 模型适配器负责写入原生记录。只更新 Hub 的视图，避免全局重载中断其他面板的草稿和跳转。
  async _runMutation(fn, okMsg, errPrefix) {
    let res;
    try {
      res = await fn();
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (res.ok) {
      vscode.window.setStatusBarMessage(okMsg, 3500);
    } else if (res.retryable) {
      const action = await vscode.window.showErrorMessage(`${errPrefix}: ${res.error}`, "Retry");
      if (action === "Retry") return this._runMutation(fn, okMsg, errPrefix);
    } else {
      vscode.window.showErrorMessage(`${errPrefix}: ${res.error || "Unknown error"}`);
    }
    this._registry.invalidateAll();
    this.pushState(false, true);
    if (this._onDataMutated) {
      this._onDataMutated();
    }
    this.scheduleRefresh(650);
  }

  // 当某条会话被归档或彻底删除时，同步清除选中焦点、右栏观察快照、轮次游标与持久精读/代码审查缓存引用
  _clearRemovedSessionRefs(harness, sessionId) {
    if (!harness || !sessionId) return;
    const removedKey = `${harness}:${sessionId}`;
    if (this._manualSelection.sessionKey === removedKey) this.selectHubRow();
    if (this._currentOpenSessionKey === removedKey) {
      this._currentOpenSessionKey = "";
    }
    if (this.getOpenSessionState(harness).openSessionKey === removedKey) {
      this._rememberFocus(harness, "", Date.now());
    }
    if (this._reviewCoord && typeof this._reviewCoord.clearIfMatch === "function") {
      this._reviewCoord.clearIfMatch(harness, sessionId);
    }
    const drCoord =
      this._bridge && typeof this._bridge.getDeepReadCoordinator === "function"
        ? this._bridge.getDeepReadCoordinator()
        : null;
    if (drCoord && typeof drCoord.clearIfMatch === "function") {
      drCoord.clearIfMatch(harness, sessionId);
    }
  }

  // 用户确认后归档或删除原生记录，并清理 Hub 对该会话的引用。
  async _handleDeleteSession(msg) {
    const label = this._registry.getLabel(msg.harness);
    const title = String(msg.title || msg.sessionId || "this chat").slice(0, 60);

    const choice = await vscode.window.showWarningMessage(
      `Delete "${title}"?\n"Delete Permanently" removes the chat log (to Trash where supported), or choose "Archive Only" to hide it safely.`,
      { modal: true },
      "Delete Permanently",
      "Archive Only"
    );
    if (!choice) return;

    const isArchive = choice === "Archive Only";
    await this._runMutation(
      async () => {
        const r = isArchive
          ? await this._registry.archiveSession(vscode, msg)
          : await this._registry.deleteSession(vscode, msg);
        if (r?.ok) this._clearRemovedSessionRefs(msg.harness, msg.sessionId);
        return r;
      },
      `${isArchive ? "Archived" : "Deleted"} and synced to ${label}`,
      `Failed to ${isArchive ? "archive" : "delete"} ${label} chat`
    );
  }

  // 弹出项目移除确认框（保留本地磁盘源码目录不动），支持一并删除或归档该项目下的会话记录
  async _handleDeleteProject(msg) {
    // Freeze the native membership before showing the dialog. A merged row
    // may represent multiple native chats, and another window can move one.
    const snapshot = this._registry.loadAll({ maxSessionsPerHarness: 200 });
    const matched = snapshot.projects.find(project => msg.projectId ? project.id === msg.projectId :
      msg.projectPath && project.path === msg.projectPath);
    if (!matched) {
      await vscode.window.showWarningMessage("This project is no longer available. Refresh the project list.");
      return;
    }
    const rawBacking = matched.backingProjects || [];
    const labels = [...new Set(rawBacking.map(b => this._registry.getLabel(b.harness)).filter(Boolean))].join(" & ") || "Workspace";
    const name = String(matched.name || msg.name || "this project").slice(0, 60);
    const approvedSessions = (matched.sessions || []).map(({ harness, id }) => ({ harness, id }));
    const sessCnt = approvedSessions.length;

    let sessionAction = "";
    if (sessCnt > 0) {
      const deleteAllLabel = `Delete Project & Chats (${sessCnt})`;
      const archiveAllLabel = "Archive Chats & Hide Project";
      const grouped = new Set(readGroupsForNavigation(this._registry._baseHome)
        .flatMap(g => [g.targetKey, ...g.sourceKeys]));
      const mergedCount = approvedSessions.filter(s => grouped.has(s.harness + ":" + s.id)).length;
      const detail = mergedCount
        ? `\n${mergedCount} of these native chats belong to merged histories. This includes chats folded into other rows. Chats in other projects will stay in place.`
        : "";
      const choice = await vscode.window.showWarningMessage(
        `Remove project "${name}" (${labels})?${detail}\nYour local source code folder on disk will NOT be touched.`,
        { modal: true },
        deleteAllLabel,
        archiveAllLabel
      );
      if (!choice) return;
      sessionAction = choice === archiveAllLabel ? "archive" : "delete";
    } else {
      const choice = await vscode.window.showWarningMessage(
        `Remove empty project "${name}" from ${labels}?\nYour local source code folder on disk will NOT be touched.`,
        { modal: true },
        "Remove Project"
      );
      if (choice !== "Remove Project") return;
    }

    await this._runMutation(
      async () => {
        const r = await this._registry.deleteProject(vscode, {
          projectId: matched.id,
          projectPath: matched.path || "",
          name,
          backingProjects: rawBacking,
          sessionAction,
          sessions: approvedSessions,
          requireUnchangedProject: true,
        });
        for (const child of r.sessionResults || []) {
          if (child.ok) this._clearRemovedSessionRefs(child.harness, child.id);
        }
        return r;
      },
      sessionAction === "archive"
        ? `Archived ${sessCnt} chat(s) and hid project "${name}"`
        : `Removed project "${name}" and synced to ${labels}`,
      `Failed to remove ${labels} project`
    );
  }

  // 侧边栏可见时开启轻量定时指纹检查（每 900ms），实时感知各家会话与右栏焦点变化
  _startVisibilityPolling() {
    if (this._pollTimer || !this._view?.visible) return;
    this._pollTimer = setInterval(() => {
      if (!this._view?.visible) return;
      this._pollExpandedDirChanges();
      this._pollTickCount = (this._pollTickCount || 0) + 1;
      this.checkFingerprintAndRefresh(false);
    }, 900);
  }

  // 侧边栏隐藏或销毁时停止可见性轮询定时器，确保后台零空闲消耗
  _stopVisibilityPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  // 计算窗口级与全局 `state.vscdb`（含 `-wal`/`-shm`）文件状态签名，用于快速感知面板或焦点切换
  _computeVscdbTokens() {
    const effStorageDb = this._resolveEffectiveStorageDbPath();
    return [
      statToken(effStorageDb),
      statToken(effStorageDb ? `${effStorageDb}-wal` : ""),
      statToken(effStorageDb ? `${effStorageDb}-shm` : ""),
      statToken(this._globalStorageDbPath),
      statToken(this._globalStorageDbPath ? `${this._globalStorageDbPath}-wal` : ""),
      statToken(this._globalStorageDbPath ? `${this._globalStorageDbPath}-shm` : ""),
    ].join(":");
  }

  // 即便 SQLite WAL 原地页写入未改变文件字节数，每 ~1.8s 轻量探测一次右栏当前活跃模型与焦点会话，有切换立即驱动左栏同步
  // Lightweight Side Chat focus probe so in-place SQLite WAL page writes still trigger instant left-tree Project/Session switching
  _probeSideChatFocusFast() {
    if (this._isSessionLaunchLocked()) {
      return false;
    }
    const nextH = this._getActiveHarness ? this._getActiveHarness() : this._activeHarness;
    if (nextH && nextH !== this._activeHarness) return true;
    const activeH = nextH || this._activeHarness || "antigravity";
    const detected = this._registry.detectFocusedSession(activeH, {
      storageDbPath: this._resolveEffectiveStorageDbPath(),
      globalStorageDbPath: this._globalStorageDbPath,
      validSessionIds: null,
    });
    return resolveSessionFocus(activeH, this.getOpenSessionState(activeH), detected) !== this._currentOpenSessionKey;
  }

  // 比对底层会话文件与数据库指纹，仅在数据或焦点确实变化时才触发 `pushState` 刷新
  checkFingerprintAndRefresh(force = false) {
    if (!this._view) return;
    const cfg = readHubConfig();
    const liveTick = this._hasLiveRunning ? `|t=${Math.floor(Date.now() / 5000)}` : "";
    const fp =
      this._registry.computeFingerprint(cfg.enabledHarnesses) +
      `|vsc=${this._computeVscdbTokens()}` +
      liveTick;
    const focusDrifted =
      !force && fp === this._lastFingerprint && this._pollTickCount % 2 === 0
        ? this._probeSideChatFocusFast()
        : false;
    if (force || fp !== this._lastFingerprint || focusDrifted) {
      this._lastFingerprint = fp;
      this.pushState(false, false);
    }
  }

  // 注册焦点会话切换回调，用于联动中央 Nexus 看板与右侧微缩轮次条同步聚焦
  setOnSessionFocusChanged(fn) {
    this._onSessionFocusChanged = typeof fn === "function" ? fn : null;
  }

  // 注册数据变更回调，当会话/项目发生增删改时通知中央看板与轮次条同步刷新
  setOnDataMutated(fn) {
    this._onDataMutated = typeof fn === "function" ? fn : null;
  }

  // 注册左侧栏内部文件拖拽状态回调，用于在拖拽文件时同步展开右侧 Side Chat 附件投递层
  setOnInternalFileDragState(fn) {
    this._onInternalFileDragState = typeof fn === "function" ? fn : null;
  }

  // 模型图标允许明确投给未选中的模型，通用入口还必须核对当前活动模型。
  captureSideChatAttachment(targetHarness, explicitHarness = false) {
    const active = () => this._getActiveHarness?.() || this._activeHarness || "codex";
    const harness = targetHarness || active();
    const launch = this._launchReqSeq;
    const isCurrent = captureAttachmentTarget(() => {
      // 原生导航已发出但日志尚未反映切换时，旧会话 ID 还可能看起来匹配。
      if (this._nativeLaunchInFlight || launch !== this._launchReqSeq) return null;
      if (!explicitHarness && active() !== harness) return null;
      const focus = this._registry.detectFocusedSession(harness, {
        storageDbPath: this._resolveEffectiveStorageDbPath(),
        globalStorageDbPath: this._globalStorageDbPath,
      });
      if (this.getOpenSessionState(harness).launchLocked &&
          this._pendingLeftSelectedKey !== harness + ":" + focus?.sessionId) return null;
      return focus;
    });
    return { harness, isCurrent };
  }

  // 资源管理器与选择器共用投递路径，切换对话后不得将剩余文件发给新的输入框。
  async pickAndAttachFilesToSideChat({ targetHarness = "", resourceUri, selectedUris, previewOnly = false } = {}) {
    const { harness, isCurrent } = this.captureSideChatAttachment(targetHarness);
    const label = this._registry.getLabel(harness);
    // Explorer 的第二个参数是整个选区，首参数只是触发右键菜单的资源。
    const selection = Array.isArray(selectedUris) && selectedUris.length ? selectedUris : resourceUri ? [resourceUri] : null;
    const uris = selection || await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: true,
      openLabel: previewOnly ? "Preview" : `Attach to ${label}`,
      title: previewOnly ? "Preview Attachments" : `Attach Files or Folders to ${label} Side Chat`,
    });
    if (!uris || uris.length === 0) return { ok: false, cancelled: true };
    const enqueueDelivery = getSerialQueueFor(this._bridge, harness);
    return enqueueDelivery(() =>
      deliverSideChatDrop(vscode, this._bridge, this._registry, harness, { uris, previewOnly }, isCurrent, undefined, enqueueDelivery)
    );
  }

  // 记录用户刚刚通过独立对话入口发起的新建会话基线，确保随后落盘的第一条新会话留在 CONVERSATIONS 而绝不误并入已打开的 Project
  _recordPendingStandaloneLaunch(harnessId, now = Date.now()) {
    if (!harnessId) return;
    let knownIds = new Set();
    try {
      const prov = this._registry.get(harnessId);
      if (prov) {
        prov.invalidateCache();
        const snap = prov.getSnapshot({ maxSessionsPerHarness: 200, hideAutomatedReviews: false });
        knownIds = new Set((snap.sessions || []).map((s) => s.id));
      }
    } catch {}
    this._pendingStandaloneLaunchByHarness.set(harnessId, {
      launchedAt: now,
      knownIds,
    });
  }

  // 当用户随后改点真实 Project 动作（项目内新建、接力、打开既有会话或派发 DAG）时，清除未发送的独立新建挂起标记，绝不误把后续项目对话拔入 CONVERSATIONS
  clearPendingStandaloneLaunch(harnessId = "") {
    if (harnessId) {
      this._pendingStandaloneLaunchByHarness.delete(harnessId);
    } else {
      this._pendingStandaloneLaunchByHarness.clear();
    }
  }

  // 检查近期独立新建入口产生的新会话：若因窗口当前打开了某个工程目录而被底层扩展顺带打上了工程路径，自动钉回独立对话区（CONVERSATIONS）
  _adoptPendingStandaloneSessions(rawData) {
    if (this._pendingStandaloneLaunchByHarness.size === 0) return false;
    const now = Date.now();
    let mutated = false;
    for (const [harnessId, entry] of Array.from(this._pendingStandaloneLaunchByHarness.entries())) {
      if (!entry || now - entry.launchedAt > 180000) {
        this._pendingStandaloneLaunchByHarness.delete(harnessId);
        continue;
      }
      const newlyCreated = (rawData?.sessions || []).filter(
        (s) =>
          s.harness === harnessId &&
          !entry.knownIds.has(s.id) &&
          (!s.updatedAt || s.updatedAt >= entry.launchedAt - 5000)
      );
      if (newlyCreated.length === 0) continue;
      // 全局会话表也会收到其他窗口的新记录，只能认领本次点击后由当前面板实际打开的会话。
      const focused = this._registry.detectFocusedSession(harnessId, {
        storageDbPath: this._resolveEffectiveStorageDbPath(),
        globalStorageDbPath: this._globalStorageDbPath,
      });
      if (!focused?.sessionId || focused.isHomeScreen || !(focused.focusedAt >= entry.launchedAt)) continue;
      const s = newlyCreated.find(candidate => candidate.id === focused.sessionId);
      if (!s) continue;
      if (s.belongsToRealProject) {
        const changed = assignSessionToProject({
          harness: harnessId, sessionId: s.id, onlyIfUnassigned: true,
          baseHome: this._registry._baseHome,
        });
        if (changed.ok && !changed.unchanged) mutated = true;
      }
      this._pendingStandaloneLaunchByHarness.delete(harnessId);
    }
    return mutated;
  }

  // 判断当前是否处于用户主动点击切换历史会话的在途唤醒或落盘稳定保护期内
  _isSessionLaunchLocked() {
    return Boolean(
      this._launchInFlightCount > 0 ||
        (this._pendingLeftSelectedKey && Date.now() < Number(this._pendingLeftSelectedUntil || 0))
    );
  }

  // 恢复、点击和搜索共用一个原生导航队列。旧请求只等已发出的动作结束，不能回写新焦点。
  async _launchInOrder(harness, options, external = false) {
    const { sessionId, isNew, canRestore } = options;
    const token = external ? 0 : (this._launchReqSeq = (this._launchReqSeq || 0) + 1);
    const current = () => external || (token === this._launchReqSeq && (!canRestore || canRestore()));
    const run = () => this._registry.launch(harness, vscode, this._bridge, options);
    const dispatch = () => {
      if (!external && sessionId && !current()) return null;
      return !external && sessionId ? this.runWithSessionLaunchLock(harness, sessionId, run) : run();
    };
    const previous = !external && this._nativeLaunchInFlight;
    let launch, result;
    try {
      launch = previous ? previous.then(dispatch, dispatch) : dispatch();
      if (!external) this._nativeLaunchInFlight = launch;
      result = await launch;
    } catch (error) {
      result = { ok: false, error: error.message };
    } finally {
      if (this._nativeLaunchInFlight === launch) this._nativeLaunchInFlight = null;
    }
    if (canRestore && token === this._launchReqSeq && (!current() || !result?.ok) &&
        this._pendingLeftSelectedKey === harness + ":" + sessionId) {
      this._pendingLeftSelectedKey = "";
      this._pendingLeftSelectedUntil = 0;
    }
    if (!current()) return null;
    if (!external && result?.ok && (!result.via || result.via === "extension")) {
      this._activeHarness = harness;
      this._lastObservedSideChatHarness = harness;
      if (isNew || sessionId) {
        const openedKey = sessionId ? harness + ":" + sessionId : "";
        this._currentOpenSessionKey = openedKey;
        this._rememberFocus(harness, openedKey, Date.now());
        this._onSessionFocusChanged?.(harness, sessionId || "");
      }
    }
    return result;
  }

  // 在从左栏、中央看板或全局速搜打开指定历史会话期间加锁保护目标高亮，彻底消除异步唤醒期的 B -> A -> B 回弹闪烁
  async runWithSessionLaunchLock(harness, sessionId, launchFn) {
    if (!harness || !sessionId || typeof launchFn !== "function") {
      return typeof launchFn === "function" ? launchFn() : undefined;
    }
    const sKey = `${harness}:${sessionId}`;
    const startNow = Date.now();
    this._pendingLeftSelectedKey = sKey;
    this._pendingLeftSelectedUntil = Math.max(
      Number(this._pendingLeftSelectedUntil || 0),
      startNow + 4500
    );
    this._launchInFlightCount++;
    try {
      return await launchFn();
    } finally {
      this._launchInFlightCount = Math.max(0, this._launchInFlightCount - 1);
      const settledNow = Date.now();
      if (this._pendingLeftSelectedKey === sKey) {
        this._lastSwitchAt = settledNow;
        this._pendingLeftSelectedUntil = settledNow + 2600;
      }
    }
  }

  // 返回当前左栏记录的活跃焦点会话 Key（`harness:sessionId`）、最近一次手动选中时间戳与在途切换锁定状态
  _rememberFocus(harness, openSessionKey, selectedAt) {
    const previous = this._focusByHarness.get(harness);
    if (previous?.openSessionKey === openSessionKey && previous.selectedAt === selectedAt) return;
    const value = { openSessionKey, selectedAt, windowKey: this._windowKey };
    this._focusByHarness.set(harness, value);
    if (this._focusStore) Promise.resolve(this._focusStore.update(this._focusStoragePrefix + harness, value)).catch(() => {});
  }

  getSessionScope(key) {
    // 取分组投影前的归属，包含手动移入项目的会话，不触发全量磁盘扫描。
    const session = this._lastWatchData?.sessions?.find(s => s.harness + ":" + s.id === key);
    if (!session) return undefined;
    const { projectId, projectPath, projectName, belongsToRealProject, gitBranch, gitRepoRoot, gitRepoDirtyCount } = session;
    return { projectId, projectPath, projectName, belongsToRealProject, gitBranch, gitRepoRoot, gitRepoDirtyCount };
  }

  // 由记忆面板完成读取后统一回执，通知、菜单和侧栏按钮共用同一条路径。
  markMergeReviewed(key, at) {
    void this._view?.webview.postMessage({ type: "mergeReviewed", key, at });
  }

  getOpenSessionState(harness = this._activeHarness) {
    const record = this._focusByHarness.get(harness) || this._focusStore?.get(this._focusStoragePrefix + harness);
    const saved = record?.windowKey === this._windowKey ? record : null;
    return {
      openSessionKey: saved?.openSessionKey ?? (this._currentOpenSessionKey?.startsWith(harness + ":") ? this._currentOpenSessionKey : ""),
      selectedAt: saved?.selectedAt || 0,
      hasBaseline: Boolean(saved),
      launchLocked: Boolean(this._pendingLeftSelectedKey?.startsWith(harness + ":") && this._isSessionLaunchLocked()),
    };
  }

  // 返回当前活跃模型 ID 与最近一次手动切换模型的时间戳（切换历史会话锁定期间优先固定为目标会话所属模型）
  getActiveHarnessState() {
    let harness = this._activeHarness || "antigravity";
    if (this._isSessionLaunchLocked() && this._pendingLeftSelectedKey.includes(":")) {
      harness = this._pendingLeftSelectedKey.split(":")[0] || harness;
    }
    return {
      harness,
      lastSwitchAt: this._lastSwitchAt || 0,
    };
  }

  // 切换当前活跃模型筛选状态并刷新左侧树
  setActiveHarness(harnessId) {
    this.cancelSessionRestore();
    this._pendingVendorSwitchHarness = "";
    this._provisionalSwitchSessionKey = "";
    this._pendingSwitchProjectContext = null;
    this._activeHarness = harnessId;
    this._lastObservedSideChatHarness = harnessId;
    this._lastSwitchAt = Date.now();
    this.pushState(false, false);
  }

  // 为尚未确认原生焦点的厂商切换计算仅用于界面临时高亮的候选会话（优先复用该厂商已确认的最新活跃线程，绝不写入持久化手选）
  _computeProvisionalSwitchFallback(harnessId, data, detected) {
    const harnessSessions = (data?.sessions || []).filter((s) => s && s.harness === harnessId && !s.archived);
    if (!harnessSessions.length) return "";
    const knownState = this.getOpenSessionState(harnessId);
    if (detected?.isHomeScreen) {
      const focusEval = evaluateSessionFocus(harnessId, knownState, detected);
      if (focusEval.accepted && !focusEval.key) return "";
    }
    if ((knownState?.hasBaseline || knownState?.selectedAt > 0) && !knownState.openSessionKey) {
      return "";
    }
    if (knownState?.openSessionKey && knownState.openSessionKey.startsWith(`${harnessId}:`)) {
      const knownId = knownState.openSessionKey.slice(harnessId.length + 1);
      if (harnessSessions.some((s) => s.id === knownId)) {
        return knownState.openSessionKey;
      }
    }
    const ctx = this._pendingSwitchProjectContext || {};
    const targetProjId = ctx.projectId || this._manualSelection.projectId || "";
    const targetProjPath = ctx.projectPath || this._manualSelection.projectPath || "";
    const mountedSet =
      Array.isArray(detected?.mountedSessionIds) && detected.mountedSessionIds.length > 0
        ? new Set(detected.mountedSessionIds)
        : null;
    const mountedPool = mountedSet ? harnessSessions.filter((s) => mountedSet.has(s.id)) : [];
    const inSameProject = (pool) =>
      pool.find(
        (s) =>
          (targetProjId && s.projectId === targetProjId) ||
          (targetProjPath && s.projectPath && sameHandoffProject(s.projectPath, targetProjPath))
      );
    const fallbackSession =
      inSameProject(mountedPool) ||
      mountedPool[0] ||
      inSameProject(harnessSessions) ||
      harnessSessions[0] ||
      null;
    return fallbackSession?.id ? `${harnessId}:${fallbackSession.id}` : "";
  }

  _applySideChatHarnessSwitchSelection(harnessId, preloadedData = null) {
    if (!harnessId) return false;
    const cfg = readHubConfig();
    let data =
      preloadedData ||
      (typeof this._registry.loadAll === "function" ? this._registry.loadAll(cfg) : null) ||
      { sessions: [] };
    let harnessSessions = (data.sessions || []).filter((s) => s && s.harness === harnessId && !s.archived);
    let validIds = new Set(harnessSessions.map((s) => s.id));
    let detected = typeof this._registry.detectFocusedSession === "function"
      ? this._registry.detectFocusedSession(harnessId, {
          storageDbPath: this._resolveEffectiveStorageDbPath(),
          globalStorageDbPath: this._globalStorageDbPath,
          validSessionIds: null,
        })
      : null;
    if (detected?.sessionId && !validIds.has(detected.sessionId)) {
      this._registry.get?.(harnessId)?.invalidateCache?.();
      data = (typeof this._registry.loadAll === "function" ? this._registry.loadAll(cfg) : null) || data;
      harnessSessions = (data.sessions || []).filter((s) => s && s.harness === harnessId && !s.archived);
      validIds = new Set(harnessSessions.map((s) => s.id));
    }

    const prevSel = this._manualSelection;
    const prevSession = prevSel.sessionKey
      ? (data.sessions || []).find((s) => `${s.harness}:${s.id}` === prevSel.sessionKey)
      : null;
    const projectCtx = {
      projectId: prevSel.projectId || prevSession?.projectId || "",
      projectPath: prevSel.projectPath || prevSession?.projectPath || "",
    };

    const focusState = this.getOpenSessionState(harnessId);
    const focusEval = evaluateSessionFocus(harnessId, focusState, detected);
    const resolvedFocusKey = focusEval.key;
    const baselineTs = Number(focusState.selectedAt || 0);
    const detectedTs = Number(detected?.focusedAt || 0);
    const rawDetectedId = detected?.sessionId || "";
    const candidateKey = rawDetectedId ? `${harnessId}:${rawDetectedId}` : "";
    const isFreshConfirmedSession = Boolean(
      focusEval.accepted && rawDetectedId && validIds.has(rawDetectedId) && resolvedFocusKey === candidateKey
    );
    const isFreshConfirmedHome = Boolean(focusEval.accepted && detected?.isHomeScreen && resolvedFocusKey === "");

    if (isFreshConfirmedSession) {
      this._pendingVendorSwitchHarness = "";
      this._provisionalSwitchSessionKey = "";
      this._pendingSwitchProjectContext = null;
      this._rememberFocus(harnessId, candidateKey, Math.max(baselineTs, detectedTs));
      const nextSel = { sessionKey: candidateKey, projectId: "", projectPath: "" };
      if (
        nextSel.sessionKey === prevSel.sessionKey &&
        nextSel.projectId === prevSel.projectId &&
        nextSel.projectPath === prevSel.projectPath
      ) {
        return false;
      }
      this._manualSelection = nextSel;
      if (this._focusStore) {
        Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
      }
      this._onHubSelectionChanged?.();
      return true;
    }

    if (isFreshConfirmedHome) {
      this._pendingVendorSwitchHarness = "";
      this._provisionalSwitchSessionKey = "";
      this._pendingSwitchProjectContext = null;
      this._rememberFocus(harnessId, "", Math.max(baselineTs, detectedTs));
      if (prevSel.sessionKey) {
        this._manualSelection = {
          sessionKey: "",
          projectId: prevSel.projectId || "",
          projectPath: prevSel.projectPath || "",
        };
        if (this._focusStore) {
          Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
        }
        this._onHubSelectionChanged?.();
        return true;
      }
      return false;
    }

    // 焦点或列表尚未就绪：清除异厂商持久化选中，仅保留内存级临时候选展示，待焦点或 Home 确认后再落盘
    this._pendingVendorSwitchHarness = harnessId;
    this._pendingSwitchProjectContext = projectCtx;
    this._provisionalSwitchSessionKey = this._computeProvisionalSwitchFallback(harnessId, data, detected);
    if (prevSel.sessionKey && !prevSel.sessionKey.startsWith(`${harnessId}:`)) {
      this._manualSelection = {
        sessionKey: "",
        projectId: prevSel.projectId || "",
        projectPath: prevSel.projectPath || "",
      };
      if (this._focusStore) {
        Promise.resolve(this._focusStore.update(this._selectionStorageKey, this._manualSelection)).catch(() => {});
      }
      this._onHubSelectionChanged?.();
    }
    return true;
  }

  handleSideChatHarnessSwitched(harnessId) {
    if (!harnessId || this._isSessionLaunchLocked()) return;
    if (this._lastObservedSideChatHarness === harnessId && this._activeHarness === harnessId) return;
    this.cancelSessionRestore();
    this._lastObservedSideChatHarness = harnessId;
    this._activeHarness = harnessId;
    this._lastSwitchAt = Date.now();
    this._applySideChatHarnessSwitchSelection(harnessId);
    this.pushState(false, false);
  }

  // 限流刷新：连续流式输出时最多延迟 160ms 就强制刷新一次，避免高频写入期间界面一直不更新
  scheduleRefresh(delayMs = 60) {
    const now = Date.now();
    if (!this._refreshFirstPendingAt) this._refreshFirstPendingAt = now;
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    const wait = Math.max(0, Math.min(delayMs, this._refreshFirstPendingAt + 160 - now));
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this._refreshFirstPendingAt = 0;
      this.pushState(false, false);
    }, wait);
  }

  // 计算每条会话的实时运行态/待确认/未读红点，并汇总全局状态计数与 Token 消耗摘要
  _decorateActivityAndUnread(data) {
    if (this._seenStore) {
      this._seenStore.seedIfUninitialized(data.sessions || []);
    }
    const { listAllPromptQueues } = require("../core/promptQueueStore");
    const promptQueuesByKey = listAllPromptQueues({ baseHome: this._registry?._baseHome });

    const seenAtFor = this._seenStore?.readTimes?.() || (key => this._seenStore?.get(key));
    const activityCounts = { running: 0, needsYou: 0, unread: 0, total: 0 };
    // 结合磁盘检测状态与未读回复记忆，解析单条会话最终展示的呼吸灯状态并累加统计
    const resolveState = (s) => {
      let st = s.activityState || "";
      const key = `${s.harness}:${s.id}`;
      if (!st && this._seenStore && key !== this._currentOpenSessionKey) {
        const seenAt = seenAtFor(key);
        if (s.updatedAt > 0 && s.updatedAt > seenAt + 1000) {
          st = "unread";
        }
      }
      return st;
    };

    const detailsByKey = new Map();
    const sessions = (data.sessions || []).map((s) => {
      const key = `${s.harness}:${s.id}`;
      const st = resolveState(s);
      const qArr = Array.isArray(promptQueuesByKey[key]) ? promptQueuesByKey[key] : [];
      const details = {
        activityState: st,
        historyMergeAvailable: supportsSessionHistory(s),
        queuedPromptCount: qArr.length,
      };
      detailsByKey.set(key, details);
      if (st === "running") activityCounts.running++;
      else if (st === "needs_you") activityCounts.needsYou++;
      else if (st === "unread") activityCounts.unread++;
      return { ...s, ...details };
    });
    activityCounts.total = activityCounts.running + activityCounts.needsYou + activityCounts.unread;

    // 将解析后的最新运行/未读活动状态无损回填到会话快照对象上
    const patchSession = (s) => {
      const details = detailsByKey.get(`${s.harness}:${s.id}`);
      return details ? { ...s, ...details } : s;
    };

    return {
      ...data,
      sessions,
      standaloneSessions: (data.standaloneSessions || []).map(patchSession),
      projects: (data.projects || []).map((p) => ({
        ...p,
        sessions: (p.sessions || []).map(patchSession),
      })),
      activityCounts,
    };
  }

  // Studio 的原子保存会更新目录时间。刷新活动状态时仅复用导出路径，不缓存文档正文。
  _sidebarFiles(data, nativeSessions) {
    const baseHome = this._registry._baseHome;
    const cache = new Map();
    const view = sidebarFileView(data, nativeSessions, project => {
      try {
        const { studioDir } = resolveProjectBucketDir(project.path, project.name, baseHome);
        const token = statToken(studioDir);
        if (token === "0") return [];
        const cached = this._studioOutputs?.get(studioDir);
        const rows = cached?.token === token ? cached.rows :
          listStudioArtifacts({ projectPath: project.path, projectName: project.name, baseHome })
            .filter(a => a.workspaceOutputPath)
            .map(({ workspaceOutputPath, title }) => ({ workspaceOutputPath, title }));
        cache.set(studioDir, { token, rows });
        return rows;
      } catch { return []; } // 资料库临时不可用时，会话和工作目录仍可正常打开。
    });
    this._studioOutputs = cache;
    this._outputDirectories = new Map();
    const rows = view.projects.filter(p => !p.isVirtual).flatMap(p => p.sessions);
    const missing = missingSessionLinks(baseHome);
    for (const row of rows.concat(view.standaloneSessions)) {
      row.hasMissingLinks = [row.harness + ":" + row.id, ...(row.mergedSourceKeys || [])].some(key => missing.has(key));
      for (const folder of row.outputFolders) {
        // 多个会话可以引用同一目录。刷新后即使路径仍在，来自已解除关联会话的点击也要失效。
        let link = this._outputDirectories.get(folder.path);
        if (!link) {
          link = { identity: readDirectoryIdentity(folder.path), sessions: new Set() };
          this._outputDirectories.set(folder.path, link);
        }
        link.sessions.add(row.harness + ":" + row.id);
      }
    }
    return view;
  }

  // 对已检测到的跨项目移动映射目标身份失配展示一次非阻塞提示，保留原映射记录且不猜测或扫描用户磁盘
  _notifyRelocationMismatches() {
    if (!vscode?.window?.showWarningMessage) return;
    const mismatches = getRelocationMismatches(this._registry?._baseHome);
    if (!mismatches.length) return;
    const fresh = [];
    for (const item of mismatches) {
      const sig = `${item.expectedProjectRoot || item.mappedPath}\0${item.expectedProjectIdentity}\0${item.actualProjectIdentity}`;
      if (this._notifiedRelocationMismatches.has(sig)) continue;
      this._notifiedRelocationMismatches.add(sig);
      fresh.push(item);
    }
    if (!fresh.length) return;
    const sample = fresh[0];
    const targetName = path.basename(sample.expectedProjectRoot || path.dirname(sample.mappedPath) || sample.mappedPath);
    const suffix = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : "";
    void vscode.window.showWarningMessage(
      `Mapped project folder "${targetName}" identity changed${suffix}. Original history mapping was preserved without binding the replacement path; relocate the original project folder to restore links.`
    );
  }

  // 推送最新列表到 Webview；可见数据未变化时直接跳过，避免引起界面抖动
  // Push state snapshot to webview, skipping identical payloads to keep hover/scroll rock-steady
  pushState(isInitial = false, force = false, retryFolders = false) {
    const cfg = readHubConfig();
    let loaded = this._registry.loadAll(cfg);
    if (this._adoptPendingStandaloneSessions(loaded)) {
      loaded = this._registry.loadAll(cfg);
    }
    this._notifyRelocationMismatches();
    // 复用项目移动和原生锁释放的刷新事件，普通重绘不启动进程。
    if (cfg.enabledHarnesses?.includes("codex") && isTrustedLocalWorkspace(vscode)) {
      const scan = this._registry.get?.("codex")?.sessionFolders?.sync(vscode, undefined, retryFolders);
      scan?.then(result => {
        if (result.moved.length) this.scheduleRefresh(0);
        if (!result.ok) {
          const count = result.pending.length ? `${result.pending.length} pending. ` : "";
          void vscode.window.showWarningMessage(`Codex · ${count}${result.error}`);
        }
      }).catch(() => console.warn("Hub could not check moved Codex sessions."));
    }
    const gitEnriched = enrichHubDataWithGit(loaded, { force });
    if (this._isSessionLaunchLocked() && this._pendingLeftSelectedKey.includes(":")) {
      const lockedH = this._pendingLeftSelectedKey.split(":")[0];
      if (lockedH) {
        this._activeHarness = lockedH;
        this._lastObservedSideChatHarness = lockedH;
      }
    } else if (this._getActiveHarness) {
      const detected = this._getActiveHarness();
      if (detected) {
        const hadPrevObserved = Boolean(this._lastObservedSideChatHarness);
        const switchedExternally = hadPrevObserved && detected !== this._lastObservedSideChatHarness;
        this._lastObservedSideChatHarness = detected;
        this._activeHarness = detected;
        if (switchedExternally) {
          this.cancelSessionRestore();
          this._applySideChatHarnessSwitchSelection(detected, gitEnriched);
        }
      }
    }
    this._syncActiveSessionFromSideChat(gitEnriched);
    this._syncExpandedPathRemaps(gitEnriched);
    this._syncLiveRootWatchers(gitEnriched);
    const nativeData = this._decorateActivityAndUnread(gitEnriched);
    if (this._sideChatHud) {
      this._sideChatHud.update({
        sessions: nativeData.sessions,
        catalog: this._registry.getCatalog(vscode, cfg.enabledHarnesses),
        activeHarness: this._activeHarness,
        openSessionKey: this._currentOpenSessionKey,
      });
    }
    if (!this._view) return;
    let groups = [];
    try {
      groups = readSessionGroups(this._registry._baseHome);
      this._reportedGroupError = "";
    } catch (error) {
      if (this._reportedGroupError !== error.message) {
        this._reportedGroupError = error.message;
        vscode.window.showWarningMessage("Hub could not load merged histories: " + error.message);
      }
    }
    const effectiveSelectedKey =
      this._manualSelection.sessionKey ||
      (this._pendingVendorSwitchHarness === this._activeHarness ? this._provisionalSwitchSessionKey || "" : "");
    const { data, activeSessionKey } = projectSessionGroups(nativeData, groups, effectiveSelectedKey);
    const { projects, standaloneSessions } = this._sidebarFiles(data, nativeData.sessions);
    this._visibleSessions = new Map(data.sessions.map(s => [s.harness + ":" + s.id, s]));
    this._hasLiveRunning = Boolean(
      (data.activityCounts?.running || 0) + (data.activityCounts?.needsYou || 0) > 0
    );
    const liveTick = this._hasLiveRunning ? `|t=${Math.floor(Date.now() / 5000)}` : "";
    this._lastFingerprint =
      this._registry.computeFingerprint(cfg.enabledHarnesses) +
      `|vsc=${this._computeVscdbTokens()}` +
      liveTick;
    const capabilities = this._registry.detectAllCapabilities(vscode);
    const hasGitLens = this._bridge.hasGitLens();
    const revealLabel = getRevealInOsLabel();
    const initialLoad = isInitial || !this._hasPushedOnce;

    // 文件明细只保留在宿主。侧栏只需要产出目录、解绑标志和会话元信息。
    const withoutFiles = ({ files, ...session }) => session;
    const payload = {
      projects: projects.map(p => ({ ...p, sessions: (p.sessions || []).map(withoutFiles) })),
      unavailableProjects: data.unavailableProjects || [],
      standaloneSessions: standaloneSessions.map(withoutFiles),
      counts: data.counts,
      projectCounts: data.projectCounts,
      activityCounts: data.activityCounts,
      activeHarness: this._activeHarness,
      manualSelection: { ...this._manualSelection, sessionKey: activeSessionKey },
      clickSequence: this._clickSequence || 0,
      capabilities,
      hasGitLens,
      enabledHarnesses: cfg.enabledHarnesses,
    };
    const dedupKey = JSON.stringify(payload);
    if (!initialLoad && !force && dedupKey === this._lastPayloadJson) {
      return;
    }

    this._lastPayloadJson = dedupKey;
    this._hasPushedOnce = true;
    this._view.webview.postMessage({
      type: "state",
      foldProjectPaths,
      ...payload,
      sessions: data.sessions.map(withoutFiles),
      revealLabel,
      initialLoad,
    });
    if (this._viewReady && this._pendingProjectReveal) {
      const projectId = this._pendingProjectReveal;
      this._pendingProjectReveal = "";
      this._view.webview.postMessage({ type: "projectAdded", projectId });
    }
  }

  // 销毁侧边栏控制器，清理全部定时器、事件订阅与本地目录监听器
  dispose() {
    this.cancelSessionRestore();
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._detachView();
    this._diskCoalescer.dispose();
  }
}

module.exports = { AgentSessionsSidebarProvider };
