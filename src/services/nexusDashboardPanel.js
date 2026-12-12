/**
 * 中央工作台面板控制器：当编辑区没有打开代码标签页时，自动展示「Nexus 多模型任务看板」与「每日 AI 情报」
 */
"use strict";

const vscode = require("vscode");
const { deliverSideChatDrop } = require("./sideChatAttachments");
const { buildNexusDashboardHtml } = require("../ui/nexusDashboardTemplate");
const { NewsBriefingService, fetchArticleExcerpt } = require("../core/newsFeed");
const { enrichHubDataWithGit } = require("../core/gitWorkspace");
const {
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
} = require("../core/sessionMonitor");
const { syncProjectSharedMemory } = require("../core/projectMemory");
const {
  listStudioArtifacts,
  getProjectTaskBoard,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
} = require("../core/studioArtifacts");
const { readActiveRoomConfig } = require("../daemon/liveRoomDaemon");
const { readHubConfig, resolveActiveProjectWorkspaceFolder } = require("./workspaceBridge");
const { DEEP_READ_SESSION_TITLE, createPersistentSessionCoordinator } = require("../core/dedicatedChatSessions");
const { isOpenableFolder } = require("../core/workspacePaths");

class NexusDashboardController {
  // 初始化中央工作台控制器：连接情报源服务、精读会话协调器与多模型实时看板状态
  constructor(
    extensionUri,
    registry,
    bridge,
    getActiveHarness = null,
    onSessionsChanged = null,
    deepReadCoordOrStore = null,
    getViewProvider = null
  ) {
    this._extensionUri = extensionUri;
    this._registry = registry;
    this._bridge = bridge;
    this._getActiveHarness = getActiveHarness;
    this._onSessionsChanged = onSessionsChanged;
    this._getViewProvider = getViewProvider;
    this._news = new NewsBriefingService();

    this._panel = null;
    this._taskScope = null;
    this._lastPreSig = "";
    this._lastNexusJson = "";
    this._briefingTimer = null;
    this._nexusPollTimer = null;
    this._hadRealCodeTabSinceManualClose = true;
    this._onInternalFileDragState = null;
    this._deepReadCoord =
      deepReadCoordOrStore && typeof deepReadCoordOrStore.enqueue === "function"
        ? deepReadCoordOrStore
        : (bridge && typeof bridge.getDeepReadCoordinator === "function" && !deepReadCoordOrStore
            ? bridge.getDeepReadCoordinator()
            : createPersistentSessionCoordinator(deepReadCoordOrStore, DEEP_READ_SESSION_TITLE));
  }

  // 注册当中央看板开始或结束拖拽本地文件胶囊时的回调，联动展开右侧活跃 Side Chat 的附件投递层
  setOnInternalFileDragState(fn) {
    this._onInternalFileDragState = typeof fn === "function" ? fn : null;
  }

  // 统计当前编辑区打开的真实代码/文档标签页数量（排除 Welcome 与 Nexus Command 自身）
  _countRealCodeTabs() {
    const allTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs || []);
    let count = 0;
    for (const t of allTabs) {
      if (!t.input) continue;
      const vt = String(t.input?.viewType || "");
      if (vt.includes("harnessHub.welcomeHome")) continue;
      const label = String(t.label || "").toLowerCase();
      if (label === "welcome" || label === "\u6b22\u8fce" || label === "get started" || label === "nexus command") {
        continue;
      }
      count++;
    }
    return count;
  }

  // 启动或关闭最后一个代码标签页进入空闲状态时，自动在中央区域打开 Nexus 看板
  async showIfEmpty(preserveFocus = true) {
    const cfg = readHubConfig();
    if (!cfg.showWelcomeOnStartup) return;

    const realCount = this._countRealCodeTabs();
    if (realCount > 0) {
      this._hadRealCodeTabSinceManualClose = true;
      return;
    }
    if (!this._hadRealCodeTabSinceManualClose) return;
    this.show(preserveFocus);
  }

  // 监听标签页开关变化：当用户关掉最后一个代码标签页时，自动重新唤起中央 Nexus 看板
  onTabsChanged() {
    const realCount = this._countRealCodeTabs();
    if (realCount > 0) {
      this._hadRealCodeTabSinceManualClose = true;
      return;
    }
    if (!this._panel && this._hadRealCodeTabSinceManualClose) {
      this.show(true);
    }
  }

  // 创建或聚焦中央 Nexus Command 看板面板，并可按需切到 `nexus` 或 `briefing` 模式
  show(preserveFocus = false, mode = "") {
    this._hadRealCodeTabSinceManualClose = true;
    if (this._panel) {
      this._panel.reveal(vscode.ViewColumn.One, preserveFocus);
      if (mode) this._panel.webview.postMessage({ type: "switchMode", mode });
      this.pushNexusState(true);
      this.refresh(false);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "harnessHub.welcomeHome",
      "Nexus Command",
      { viewColumn: vscode.ViewColumn.One, preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(this._extensionUri, "media", "hub-icon.svg");
    panel.webview.html = buildNexusDashboardHtml(panel.webview, this._extensionUri);

    panel.onDidDispose(() => {
      this._panel = null;
      this._taskScope = null;
      this._lastPreSig = "";
      this._lastNexusJson = "";
      this._stopTimers();
      // 若用户在没有任何代码标签时手动点 × 关掉面板，则暂不自动弹回，直到下次打开再关闭代码文件
      if (this._countRealCodeTabs() === 0) {
        this._hadRealCodeTabSinceManualClose = false;
      }
    });

    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) {
        this.pushNexusState(true);
        this.refresh(false);
      }
    });

    panel.webview.onDidReceiveMessage((msg) =>
      this._handleMessage(msg).catch((error) => {
        vscode.window.showErrorMessage(`Harness Hub: ${error.message || error}`);
      })
    );

    this._panel = panel;
    this._startTimers();
    if (mode) {
      setTimeout(() => this._panel?.webview.postMessage({ type: "switchMode", mode }), 120);
    }
  }

  // 启动中央面板的后台定时器：每 1 秒轻量同步一次 Nexus 看板，每 30 分钟自动刷新一次 AI 简报
  _startTimers() {
    if (!this._briefingTimer) {
      this._briefingTimer = setInterval(() => {
        if (this._panel?.visible) this.refresh(false);
      }, 30 * 60 * 1000);
    }
    if (!this._nexusPollTimer) {
      this._nexusPollTimer = setInterval(() => {
        if (this._panel?.visible) this.pushNexusState(false);
      }, 1000);
    }
  }

  // 停止中央面板的全部后台轮询定时器
  _stopTimers() {
    if (this._briefingTimer) {
      clearInterval(this._briefingTimer);
      this._briefingTimer = null;
    }
    if (this._nexusPollTimer) {
      clearInterval(this._nexusPollTimer);
      this._nexusPollTimer = null;
    }
  }

  // 汇总当前焦点项目、并行多模型流向、Git 改动雷达、常用恢复卡片与任务 DAG，并在有变化时推送给中央看板
  pushNexusState(force = false) {
    if (!this._panel || (!this._panel.visible && !force)) return;
    try {
      const cfg = readHubConfig();
      const activeHarness = (this._getActiveHarness && this._getActiveHarness()) || "antigravity";
      const workspacePath = resolveActiveProjectWorkspaceFolder(vscode);
      const vp = this._getViewProvider ? this._getViewProvider() : null;
      vp?.refreshFocusWhenSidebarHidden?.();
      const selection = vp?.getManualSelection?.() || { sessionKey: "", projectId: "", projectPath: "" };
      const focusedProjectPath = selection.projectPath || (selection.projectId ? "id:" + selection.projectId : "");

      // 1 秒轮询快速短路：会话指纹、当前焦点与视图筛选均未变化时，每 4 秒才重扫一次 Git/任务看板，减少空闲 CPU 开销
      const preSig = [
        this._registry.computeFingerprint(cfg.enabledHarnesses),
        activeHarness,
        selection.sessionKey,
        focusedProjectPath,
        workspacePath,
        Math.floor(Date.now() / 4000),
      ].join("|");
      if (!force && preSig === this._lastPreSig) return;
      this._lastPreSig = preSig;

      const rawData = this._registry.loadAll(cfg);
      const gitData = enrichHubDataWithGit(rawData, { force: false });

      const board = buildCrossHarnessBoard({
        sessions: gitData.sessions,
        activeHarness,
        openSessionKey: selection.sessionKey,
        allowFocusFallback: false,
        filterMode: "cross",
        workspacePath,
      });

      const visualSnap = buildVisualDashboardSnapshot({
        gitData,
        board,
        focusedProjectPath,
        workspacePath,
      });

      // 快照已经完成项目选择。无目录的命名项目和匿名工作区均不能再借用窗口目录。
      const { id, path: effectiveProj, name } = visualSnap.focusedProject;
      const projName = id || effectiveProj ? name : "";
      const needsActionSessions = (gitData.sessions || [])
        .filter((s) => s.activityState === "needs_you")
        .slice(0, 6)
        .map((s) => ({
          id: s.id,
          harness: s.harness,
          harnessName: this._registry.getLabel(s.harness),
          title: s.title,
          projectName: s.projectName,
          projectPath: s.projectPath,
        }));
      const taskBoard = getProjectTaskBoard({ projectPath: effectiveProj, projectName: projName, includeCardVersion: true });
      const studioArtifacts = listStudioArtifacts({ projectPath: effectiveProj, projectName: projName });
      const activeRoom = effectiveProj ? readActiveRoomConfig(undefined, effectiveProj) : null;
      const studioDeliverables = studioArtifacts.slice(0, 4).map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        openPath: a.workspaceOutputPath || a.exportPath || "",
        updatedAt: a.updatedAt || 0,
      }));

      board.needsActionSessions = needsActionSessions;
      board.taskBoard = taskBoard;
      board.studioDeliverables = studioDeliverables;
      board.liveRoom = activeRoom
        ? { roomId: activeRoom.roomId, mode: activeRoom.mode, url: activeRoom.lanUrl || activeRoom.localUrl }
        : null;
      board.effectiveProjectPath = effectiveProj;
      board.effectiveProjectName = projName;
      board.isProjectPinned = Boolean(focusedProjectPath);
      board.focusedProject = visualSnap.focusedProject;
      board.focusedProjectCards = visualSnap.focusedProjectCards;
      board.focusedParallelFlow = visualSnap.parallelFlow;
      board.gitRadar = visualSnap.gitRadar;
      board.resumeCards = visualSnap.resumeCards;
      const selectedProjectId = selection.projectId;
      const selectedProjectPath = selection.projectPath;
      board.projectDock = visualSnap.projectDock.map(project => ({
        ...project,
        isFocused: selectedProjectId ? project.id === selectedProjectId : Boolean(selectedProjectPath && project.path === selectedProjectPath),
      }));
      board.totalProjectCount = visualSnap.totalProjectCount;
      board.computePulse = visualSnap.computePulse;

      const dedup = JSON.stringify({
        activeHarness,
        selection,
        workspacePath,
        filterMode: board.filterMode,
        isProjectPinned: board.isProjectPinned,
        sideChat: board.sideChat,
        liveCards: board.liveCards,
        parallelFlow: board.parallelFlow,
        focusedParallelFlow: board.focusedParallelFlow,
        focusedProject: board.focusedProject,
        focusedProjectCards: board.focusedProjectCards,
        gitRadar: board.gitRadar,
        resumeCards: board.resumeCards,
        projectDock: board.projectDock,
        totalProjectCount: board.totalProjectCount,
        computePulse: board.computePulse,
        needsActionSessions,
        taskBoard,
        studioDeliverables,
        liveRoom: board.liveRoom,
      });
      if (!force && dedup === this._lastNexusJson) return;
      this._lastNexusJson = dedup;
      this._panel.webview.postMessage({ type: "nexusState", board });
      this._taskScope = {
        projectPath: effectiveProj, projectName: projName,
        selection: { ...selection }, workspacePath,
      };
    } catch {}
  }

  // 处理来自中央 Nexus / Briefing 前端面板的点击跳转、跨模型接力、DAG 派发与文章精读消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const cfg = readHubConfig();
    const vp = this._getViewProvider ? this._getViewProvider() : null;

    if (msg.type === "cycleDagTaskStatus" || msg.type === "dispatchDagTask") {
      const scope = this._taskScope;
      const selected = vp?.getManualSelection?.() || {};
      // 切换项目的通知可能先于下一次渲染。旧面板的操作必须同时匹配已发送的看板和当前选择。
      if (!scope || scope.projectPath !== msg.projectPath ||
          (!scope.projectPath && scope.projectName !== msg.projectName) ||
          scope.workspacePath !== resolveActiveProjectWorkspaceFolder(vscode) ||
          ["projectId", "projectPath", "sessionKey"].some(key => (scope.selection[key] || "") !== (selected[key] || ""))) {
        vscode.window.showWarningMessage("The selected project changed. Select the task again.");
        return;
      }
    }

    switch (msg.type) {
      case "ready":
        this.pushNexusState(true);
        this.refresh(false);
        break;

      case "focusDashboardProject":
        {
          const projectPath = String(msg.projectPath || "");
          const project = projectPath && this._registry.loadAll(cfg).projects.find(p =>
            p.path === projectPath || "id:" + p.id === projectPath);
          vp?.selectHubRow?.("", project?.id || "", project?.path || (projectPath.startsWith("id:") ? "" : projectPath));
        }
        this.pushNexusState(true);
        break;

      case "openProjectTerminal":
        if (isOpenableFolder(msg.projectPath)) {
          this._bridge.openIntegratedTerminalAt(msg.projectPath, msg.projectName || "");
        }
        break;

      case "reviewFileDiff":
        if (msg.filePath && vp && typeof vp.reviewGitDiffWithActiveAi === "function") {
          await vp.reviewGitDiffWithActiveAi({ filePaths: [msg.filePath] });
        }
        break;

      case "collaborate":
        if (vp && typeof vp.clearPendingStandaloneLaunch === "function") {
          vp.clearPendingStandaloneLaunch(msg.targetHarness || "");
        }
        await this._bridge.runCollaborativeAction(this._registry, {
          intent: msg.intent || "",
          targetHarness: msg.targetHarness || "",
          targetKind: msg.targetKind || (msg.sessionId ? "session" : msg.filePath ? "file" : "project"),
          projectPath: msg.projectPath || "",
          projectName: msg.projectName || "",
          sessionId: msg.sessionId || "",
          sourceHarness: msg.sourceHarness || msg.fromHarness || "",
          filePath: msg.filePath || (Array.isArray(msg.filePaths) && msg.filePaths.length === 1 ? msg.filePaths[0] : ""),
          setActiveHarness: (h) => {
            if (vp) vp.setActiveHarness(h);
          },
          onCompleted: () => {
            if (this._onSessionsChanged) this._onSessionsChanged();
            this.pushNexusState(true);
          },
        });
        break;

      case "openProjectMemory":
        await this._bridge.openProjectSharedMemory(this._registry, {
          projectPath: msg.projectPath || "",
          projectName: msg.projectName || "",
        });
        this.pushNexusState(true);
        break;

      case "openOmniSearch":
        await vscode.commands.executeCommand("harnessHub.omniSearch");
        break;

      case "cycleDagTaskStatus": {
        const { projectPath, projectName } = this._taskScope;
        const order = ["proposed", "approved", "in_progress", "review_gate", "done"];
        const curIdx = order.indexOf(String(msg.currentStatus || "proposed"));
        const nextStatus = order[(curIdx + 1) % order.length];
        const result = updateProjectTaskStatus({
          projectPath, projectName, taskId: msg.taskId, expectedStatus: msg.currentStatus, status: nextStatus,
          expectedTaskVersion: msg.expectedTaskVersion || "",
        });
        if (!result.ok) vscode.window.showWarningMessage(result.error);
        this.pushNexusState(true);
        break;
      }

      case "dispatchDagTask": {
        const { projectPath: projPath, projectName: projName } = this._taskScope;
        if (!isOpenableFolder(projPath)) {
          vscode.window.showWarningMessage("Select an available project folder before dispatching a task.");
          break;
        }
        const scope = { projectPath: projPath, projectName: projName, taskId: msg.taskId };
        const claim = claimProjectTaskDispatch({ ...scope, expectedTaskVersion: msg.expectedTaskVersion });
        if (!claim.ok) {
          if (claim.unresolved) {
            const action = await vscode.window.showWarningMessage(
              "Check the native chat or terminal. Was this task actually submitted?",
              { modal: true }, "Mark as sent", "Allow retry"
            );
            if (action === "Mark as sent" || action === "Allow retry") {
              const confirmed = finishProjectTaskDispatch({
                ...scope, token: claim.unresolved.token, outcome: action === "Mark as sent" ? "sent" : "not_sent",
              });
              if (!confirmed) vscode.window.showWarningMessage("Delivery changed in another window. Check the refreshed task board.");
            }
          } else vscode.window.showWarningMessage(claim.error);
          this.pushNexusState(true);
          break;
        }
        const task = claim.task;
        let outcome = "not_sent";
        try {
          const snap = this._registry.loadAll(cfg);
          const mem = syncProjectSharedMemory({
            projectPath: projPath,
            projectName: projName,
            projectSessions: (snap.sessions || []).filter(
              (s) => s.belongsToRealProject !== false && s.projectPath === projPath
            ),
          });
          const prompt = [
            `Execute Task DAG Node \`${task.id}\` for project **${projName}**:`,
            claim.goal ? `- **Overall Project Goal**: ${claim.goal}` : "",
            `- **Assigned Subtask**: ${task.title}`,
            task.description ? `- **Details**: ${task.description}` : "",
            `- **Shared Project Memory**: \`${mem.memoryFile}\` (also accessible via MCP \`hub_read_project_memory\` and \`hub_task_update_status\`)`,
            "",
            "When completed, update task status via `hub_task_update_status` (or summarize deliverables clearly).",
          ]
            .filter(Boolean)
            .join("\n");
          if (vp) {
            vp.clearPendingStandaloneLaunch?.(task.assignee);
            vp.setActiveHarness(task.assignee);
          }
          outcome = "unknown";
          const response = await this._registry.sendPrompt(task.assignee, vscode, this._bridge, {
            prompt, title: `DAG: ${task.title}`, mode: cfg.launchMode, projectPath: projPath, taskDispatch: true,
          });
          if (response?.ok && ["clipboard-fallback", "prefill", "terminal"].includes(response.via)) outcome = response.via;
          else if (response?.accepted === true) outcome = "sent";
          else if (response?.dispatched === false) outcome = "not_sent";
          if (outcome !== "sent") {
            const hint = {
              "clipboard-fallback": "Paste the copied task in the native chat and send it, then confirm on the task board.",
              prefill: "Press Enter in the native chat to send the task, then confirm on the task board.",
              terminal: "Check that the terminal accepted the task, then confirm on the task board.",
            };
            vscode.window.showWarningMessage(response?.error || hint[outcome] || "Check the native conversation before retrying this task.");
          }
        } catch (error) {
          vscode.window.showWarningMessage(String(error.message || error));
        } finally {
          finishProjectTaskDispatch({ ...scope, token: claim.token, outcome });
        }
        if (this._onSessionsChanged) this._onSessionsChanged();
        this.pushNexusState(true);
        break;
      }

      case "openSession":
        if (msg.harness && msg.sessionId) {
          if (vp) await vp.openNativeSession(msg.harness, msg.sessionId, msg.projectPath);
          else await this._registry.launch(msg.harness, vscode, this._bridge, {
            mode: cfg.launchMode, sessionId: msg.sessionId, projectPath: msg.projectPath || "",
          });
          this.pushNexusState(true);
        }
        break;

      case "openFile":
        if (msg.filePath) await this._bridge.openCodeFile(msg.filePath);
        break;

      case "previewFileDrag":
        this._onInternalFileDragState?.(Boolean(msg.active), true);
        break;

      case "internalFileDragState":
        if (this._onInternalFileDragState) {
          this._onInternalFileDragState(Boolean(msg.active));
        }
        break;

      case "attachToSideChat": {
        const target = vp?.captureSideChatAttachment(msg.targetHarness);
        await deliverSideChatDrop(vscode, this._bridge, this._registry, target?.harness, msg, () => target?.isCurrent());
        break;
      }

      case "openFileDiff":
        if (msg.filePath) {
          await this._bridge.openFileDiff(msg.filePath, {
            gitStatus: msg.gitStatus || "",
            repoRoot: msg.repoRoot || "",
          });
        }
        break;

      case "refreshBriefing":
        this.pushNexusState(true);
        this.refresh(true);
        break;

      case "openExternal": {
        if (typeof msg.url !== "string" || !/^https?:\/\//i.test(msg.url)) break;
        let url;
        try { url = new URL(msg.url); } catch { break; }
        if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
          await vscode.env.openExternal(vscode.Uri.parse(url.href));
        }
        break;
      }

      case "askAiRead": {
        const title = String(msg.title || "").trim();
        const url = String(msg.url || "").trim();
        const source = String(msg.sourceName || "").trim();
        const summary = String(msg.summary || "").trim();
        const itemId = String(msg.itemId || "");

        const targetHarness = (this._getActiveHarness && this._getActiveHarness()) || "antigravity";
        const harnessName = this._registry.getLabel(targetHarness);
        const isQueued = this._deepReadCoord.isBusy(targetHarness);

        this._panel?.webview.postMessage({
          type: "aiReadStarted",
          itemId,
          harnessName,
          queued: isQueued,
        });

        let res;
        try {
          res = await this._deepReadCoord.enqueue(targetHarness, () => {
            if (isQueued) {
              this._panel?.webview.postMessage({
                type: "aiReadStarted",
                itemId,
                harnessName,
                queued: false,
              });
            }
            return vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `${harnessName} reading "${title.slice(0, 34)}${title.length > 34 ? "…" : ""}"`,
                cancellable: false,
              },
              async () => {
                const persistentSessionId = this._deepReadCoord.resolveSessionId(
                  this._registry,
                  targetHarness
                );
                // 情报精读默认作为独立对话（CONVERSATIONS）存在，不再强行绑定当前 VS Code 打开的工程目录；
                // 若用户已手动把某条精读会话归入特定项目（如专属情报文件夹），则保留该项目归属。
                const allKnownSessions =
                  (typeof this._registry.loadAll === "function" && this._registry.loadAll(cfg)?.sessions) ||
                  [];
                const existingDeepRead = persistentSessionId
                  ? allKnownSessions.find((s) => s.harness === targetHarness && s.id === persistentSessionId)
                  : null;
                const deepReadProjectPath = existingDeepRead?.belongsToRealProject
                  ? existingDeepRead.projectPath || ""
                  : "";

                const excerpt = await fetchArticleExcerpt(url, 3800);
                const promptLines = [
                  `Provide a high-signal, no-fluff deep read of this AI article/paper covering the following three points:`,
                  `1. Core technical breakthrough or key thesis (specific mechanisms, data, or architecture);`,
                  `2. Evolution and trend signals compared with prior approaches;`,
                  `3. Most actionable takeaways for engineering adoption or follow-up research.`,
                  ``,
                  `Title: ${title}`,
                  `Source: ${source}`,
                  `URL: ${url}`,
                ];
                if (excerpt && excerpt.length > Math.max(120, summary.length)) {
                  promptLines.push(``, `Article Excerpt:`, excerpt);
                } else if (summary) {
                  promptLines.push(`Summary: ${summary}`);
                }
                const prompt = promptLines.join("\n");

                return this._registry.sendPrompt(targetHarness, vscode, this._bridge, {
                  prompt,
                  title,
                  sessionId: persistentSessionId,
                  deepReadTitle: DEEP_READ_SESSION_TITLE,
                  mode: cfg.launchMode,
                  projectPath: deepReadProjectPath,
                  onSessionCreated: (createdId) => {
                    if (createdId) {
                      this._deepReadCoord.saveSessionId(targetHarness, createdId);
                      if (!deepReadProjectPath && typeof this._registry.moveSessionToProject === "function") {
                        Promise.resolve(
                          this._registry.moveSessionToProject(vscode, {
                            harness: targetHarness,
                            sessionId: createdId,
                            projectPath: "",
                            projectName: "",
                          })
                        ).catch(() => {});
                      }
                    }
                    if (this._onSessionsChanged) this._onSessionsChanged();
                    this.pushNexusState(true);
                  },
                });
              }
            );
          });

          if (res?.ok && res.via === "clipboard-fallback") {
            vscode.window.setStatusBarMessage(`Deep Read prompt copied. Paste it into ${harnessName} to send.`, 4500);
          } else if (res?.ok) {
            const activeId = res.sessionId || this._deepReadCoord.resolveSessionId(this._registry, targetHarness);
            if (activeId) {
              this._deepReadCoord.saveSessionId(targetHarness, activeId);
            }
            if (this._onSessionsChanged) this._onSessionsChanged();
            this.pushNexusState(true);
            vscode.window.setStatusBarMessage(
              `Sent Deep Read to ${harnessName} (${DEEP_READ_SESSION_TITLE})`,
              4500
            );
          } else {
            vscode.window.showWarningMessage(
              res?.error || `Failed to send to ${harnessName}`
            );
          }
        } catch (err) {
          res = { ok: false, error: err?.message || String(err) };
          vscode.window.showWarningMessage(`Failed to send to ${harnessName}: ${res.error}`);
        } finally {
          this._panel?.webview.postMessage({
            type: "aiReadResult",
            itemId,
            ok: Boolean(res?.ok),
            copied: res?.via === "clipboard-fallback",
            harnessName,
          });
        }
        break;
      }

      case "openFeedSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "harnessHub.customFeeds");
        break;

      case "openSetup":
        await this._bridge.showSetupWizard(this._registry);
        break;

      default:
        break;
    }
  }

  // 刷新每日全球 AI 简报数据（先秒回本地磁盘缓存，过期或强制刷新时后台拉取最新订阅源）
  refresh(force = false) {
    if (!this._panel) return;
    const cfg = readHubConfig();

    const cached = this._news.getCachedEdition();
    const needsFetch = force || !this._news.isFresh(cached, cfg.customFeeds);

    if (cached) {
      this._panel.webview.postMessage({
        type: "briefingState",
        edition: cached,
        loading: needsFetch,
      });
    } else {
      this._panel.webview.postMessage({
        type: "briefingState",
        edition: null,
        loading: true,
      });
    }

    if (!needsFetch) return;

    this._news
      .getEdition({ force, customFeeds: cfg.customFeeds })
      .then((edition) => {
        if (!this._panel) return;
        this._panel.webview.postMessage({
          type: "briefingState",
          edition,
          loading: false,
        });
      })
      .catch(() => {
        if (!this._panel) return;
        this._panel.webview.postMessage({
          type: "briefingState",
          edition: cached || null,
          loading: false,
        });
      });
  }

  // 销毁中央面板并清理后台轮询定时器
  dispose() {
    this._stopTimers();
    this._taskScope = null;
    if (this._panel) {
      try {
        this._panel.dispose();
      } catch {}
      this._panel = null;
    }
  }
}

module.exports = { NexusDashboardController };
