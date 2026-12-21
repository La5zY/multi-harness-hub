/**
 * 中央工作台面板控制器：当编辑区没有打开代码标签页时，自动展示「Nexus 多模型任务看板」与「每日 AI 情报」
 */
"use strict";

const vscode = require("vscode");
const { claimDrop, deliverSideChatDrop, getSerialQueueFor } = require("./sideChatAttachments");
const { buildNexusDashboardHtml } = require("../ui/nexusDashboardTemplate");
const { NewsBriefingService, fetchArticleExcerpt } = require("../core/newsFeed");
const { enrichHubDataWithGit } = require("../core/gitWorkspace");
const {
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
} = require("../core/sessionMonitor");
const { syncProjectSharedMemory } = require("../core/projectMemory");
const {
  inspectProjectGovernance,
  planContinuityMerger,
  executeContinuityMerger,
} = require("../core/continuityMergerEngine");
const {
  listStudioArtifacts,
  getProjectTaskBoard,
  editWorkflowTaskFromNexus,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
} = require("../core/studioArtifacts");
const {
  hasLiveDispatch,
  isBlockingVerdictSummary,
  isDeliveryGatedTask,
  classifyTaskDeliveryReceipt,
} = require("../core/taskBoard");
const { projectTaskBoardForNexus } = require("../core/taskBoardProjection");
const { readActiveRoomConfig } = require("../daemon/liveRoomDaemon");
const { readHubConfig, resolveActiveProjectWorkspaceFolder } = require("./workspaceBridge");
const { DEEP_READ_SESSION_TITLE, createPersistentSessionCoordinator } = require("../core/dedicatedChatSessions");
const {
  buildPapersWithCodeUrl,
  buildPaperGuidedStudyPrompt,
} = require("../core/papersWithCodeLoop");
const { isOpenableFolder } = require("../core/workspacePaths");
const {
  WorkflowActions,
  taskDetails,
  trustedRoot,
  confirmAction,
} = require("./workflowActions");
const {
  listCollaborationPresets,
  recommendProjectSquad,
  getProjectCollaborationCharter,
  saveProjectCollaborationCharter,
  readConsistentSquadSnapshot,
  computeUpstreamResultsDigest,
  buildRoleSummonsPrompt,
} = require("../core/collaborationCharter");
const { readDirectoryIdentity } = require("../core/projectFolderStore");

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
    this._workflows = new WorkflowActions(vscode, registry, readHubConfig, () => this.pushNexusState(true), bridge);
    this._bridge = bridge;
    this._getActiveHarness = getActiveHarness;
    this._onSessionsChanged = onSessionsChanged;
    this._getViewProvider = getViewProvider;
    this._news = new NewsBriefingService();

    this._panel = null;
    this._pendingMode = null;
    this._refreshSequence = 0;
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
    if (this._panel || !this._hadRealCodeTabSinceManualClose) return;
    this.show(preserveFocus);
  }

  // 监听标签页开关变化：当用户关掉最后一个代码标签页时，自动重新唤起中央 Nexus 看板
  onTabsChanged() {
    return this.showIfEmpty().catch(error => vscode.window.showErrorMessage(`Harness Hub: ${error.message}`));
  }

  // 创建或聚焦中央 Nexus Command 看板面板，并可按需切到 `nexus` 或 `briefing` 模式
  show(preserveFocus = false, mode = "") {
    this._hadRealCodeTabSinceManualClose = true;
    if (this._panel) {
      this._panel.reveal(vscode.ViewColumn.One, preserveFocus);
      if (this._pendingMode !== null) {
        if (mode) this._pendingMode = mode;
        return;
      }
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
    panel.onDidDispose(() => {
      if (panel !== this._panel) return;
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
      if (panel === this._panel && this._pendingMode === null && e.webviewPanel.visible) {
        this.pushNexusState(true);
        this.refresh(false);
      }
    });

    panel.webview.onDidReceiveMessage((msg) => {
      if (panel !== this._panel) return;
      return this._handleMessage(msg).catch((error) => {
        vscode.window.showErrorMessage(`Harness Hub: ${error.message || error}`);
      });
    });

    this._panel = panel;
    // 先绑定接收器再启动页面。加载期间连续打开多个模式时只送达最后一次选择。
    this._pendingMode = mode;
    panel.webview.html = buildNexusDashboardHtml(panel.webview, this._extensionUri);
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
      const { projectId: focusedProjectId, projectPath: focusedProjectPath } = selection;

      // 1 秒轮询快速短路：会话指纹、当前焦点与视图筛选均未变化时，每 4 秒才重扫一次 Git/任务看板，减少空闲 CPU 开销
      const preSig = [
        this._registry.computeFingerprint(cfg.enabledHarnesses),
        activeHarness,
        selection.sessionKey,
        focusedProjectId,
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
        focusedProjectId,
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
      const projectSessionsForSquad = (gitData.sessions || []).filter(
        (s) => s.belongsToRealProject !== false && (id ? s.projectId === id : effectiveProj && s.projectPath === effectiveProj)
      );
      const squadSnap = effectiveProj
        ? readConsistentSquadSnapshot({ projectPath: effectiveProj, projectName: projName, includeCardVersion: true })
        : { charter: null, charterRevision: 0, board: getProjectTaskBoard({ projectPath: effectiveProj, projectName: projName, includeCardVersion: true }) };
      const rawCharter = squadSnap.charter;
      const charterRevision = squadSnap.charterRevision;
      const rawRecommended = effectiveProj
        ? recommendProjectSquad({
            enabledHarnesses: cfg.enabledHarnesses,
            projectSessions: projectSessionsForSquad,
            currentCharter: rawCharter,
            verifySession: (h, sid) => this._workflows?.verifyProjectBoundSession?.(effectiveProj, h, sid) ?? true,
          })
        : null;
      const collaborationCharter = rawCharter
        ? {
            revision: rawCharter.revision,
            presetId: rawCharter.presetId,
            presetName: rawCharter.presetName,
            protocolNote: rawCharter.protocolNote || "",
            chainLabel: rawCharter.chainLabel,
            harnesses: rawCharter.harnesses,
            pendingCount: rawCharter.pendingNotifications.length,
            ...(rawCharter.reviewLoop ? { reviewLoop: rawCharter.reviewLoop } : {}),
            roles: rawCharter.roles.map((r) => ({
              id: r.id,
              title: r.title,
              harness: r.harness,
              permission: r.permission,
              checkpointRequired: Boolean(r.checkpointRequired),
              dependsOn: r.dependsOn || [],
              responsibilities: r.responsibilities || "",
              boundaries: r.boundaries || "",
              sessionId: r.sessionId,
              sessionTitle: r.sessionTitle,
              notified: !r.sessionId || (r.notifiedRevision || 0) >= rawCharter.revision,
            })),
          }
        : null;
      const recommendedSquad = rawRecommended
        ? {
            presetId: rawRecommended.presetId,
            presetName: rawRecommended.presetName,
            summary: rawRecommended.summary || "",
            chainLabel: rawRecommended.chainLabel,
            harnesses: rawRecommended.harnesses,
            roles: rawRecommended.roles.map((r) => ({
              id: r.id,
              title: r.title,
              harness: r.harness,
              permission: r.permission || "review",
              checkpointRequired: Boolean(r.checkpointRequired),
              dependsOn: r.dependsOn || [],
              responsibilities: r.responsibilities || "",
              boundaries: r.boundaries || "",
              sessionId: r.sessionId,
              sessionTitle: r.sessionTitle,
            })),
          }
        : null;
      const projectSessionsSummary = [...projectSessionsForSquad]
        .filter((s) => s && s.id && !s.archived)
        .sort((a, b) => {
          if (Boolean(b.isMergedGroup) !== Boolean(a.isMergedGroup)) return b.isMergedGroup ? 1 : -1;
          if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
          return (b.updatedAt || 0) - (a.updatedAt || 0);
        })
        .slice(0, 36)
        .map((s) => ({
          id: s.id,
          harness: s.harness,
          title: s.title || s.id,
          pinned: Boolean(s.pinned),
          updatedAt: s.updatedAt || 0,
        }));
      const squadPresets = effectiveProj
        ? listCollaborationPresets().map((p) => ({
            id: p.id,
            name: p.name,
            builtin: Boolean(p.builtin),
            presetDigest: p.presetDigest || "",
            taskType: p.taskType || "custom",
            summary: p.summary || "",
            keywords: Array.isArray(p.keywords) ? p.keywords : [],
            roles: (p.roles || []).map((r) => ({
              id: r.id,
              title: r.title,
              harness: r.harness || "",
              preferredHarnesses: r.preferredHarnesses || [],
              permission: r.permission || "review",
              checkpointRequired: Boolean(r.checkpointRequired),
              dependsOn: r.dependsOn || [],
              responsibilities: r.responsibilities || "",
              boundaries: r.boundaries || "",
            })),
          }))
        : [];

      const taskBoard = projectTaskBoardForNexus(squadSnap.board, { charter: rawCharter });
      const studioArtifacts = listStudioArtifacts({ projectPath: effectiveProj, projectName: projName });
      const activeRoom = effectiveProj ? readActiveRoomConfig(undefined, effectiveProj) : null;
      const studioDeliverables = studioArtifacts.slice(0, 4).map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        openPath: a.workspaceOutputPath || a.exportPath || "",
        updatedAt: a.updatedAt || 0,
      }));

      board.enabledHarnesses = cfg.enabledHarnesses;
      board.projectSessions = projectSessionsSummary;
      board.squadPresets = squadPresets;
      board.needsActionSessions = needsActionSessions;
      board.taskBoard = taskBoard;
      board.charterRevision = charterRevision;
      board.collaborationCharter = collaborationCharter;
      board.recommendedSquad = recommendedSquad;
      board.studioDeliverables = studioDeliverables;
      board.continuityGovernance = effectiveProj
        ? inspectProjectGovernance({ projectPath: effectiveProj, projectName: projName })
        : null;
      board.liveRoom = activeRoom
        ? { roomId: activeRoom.roomId, mode: activeRoom.mode, url: activeRoom.lanUrl || activeRoom.localUrl }
        : null;
      board.effectiveProjectPath = effectiveProj;
      board.effectiveProjectName = projName;
      board.isProjectPinned = Boolean(focusedProjectId || focusedProjectPath);
      board.focusedProject = visualSnap.focusedProject;
      board.focusedProjectCards = visualSnap.focusedProjectCards;
      board.focusedParallelFlow = visualSnap.parallelFlow;
      board.gitRadar = visualSnap.gitRadar;
      board.resumeCards = visualSnap.resumeCards;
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
        computePulse: board.computePulse,
        needsActionSessions,
        taskBoard,
        charterRevision,
        collaborationCharter,
        recommendedSquad,
        projectSessionsSummary,
        squadPresets,
        enabledHarnesses: cfg.enabledHarnesses,
        studioDeliverables,
        liveRoom: board.liveRoom,
      });
      if (!force && dedup === this._lastNexusJson) return;
      this._lastNexusJson = dedup;
      this._panel.webview.postMessage({ type: "nexusState", board });
      this._taskScope = {
        projectId: id, projectPath: effectiveProj, projectName: projName,
        selection: { ...selection }, workspacePath,
      };
    } catch {}
  }

  // 手动从 Nexus 看板派发单步 DAG 节点：复用统一版本提示词构造与双锁收件结清，确保首发角色可靠续绑与换件后回传一致
  async _handleDispatchDagTask(msg, cfg, vp) {
    const { projectId, projectPath: projPath, projectName: projName } = this._taskScope;
    if (!isOpenableFolder(projPath)) {
      vscode.window.showWarningMessage("Select an available project folder before dispatching a task.");
      return;
    }
    const scope = { projectPath: projPath, projectName: projName, taskId: msg.taskId };
    const claim = claimProjectTaskDispatch({ ...scope, expectedTaskVersion: msg.expectedTaskVersion });
    if (!claim.ok) {
      if (claim.unresolved) {
        const action = await vscode.window.showWarningMessage(
          "Check the native chat or terminal. Was this task actually submitted?",
          { modal: true },
          "Mark as sent",
          "Allow retry"
        );
        if (action === "Mark as sent" || action === "Allow retry") {
          const confirmed = finishProjectTaskDispatch({
            ...scope,
            token: claim.unresolved.token,
            outcome: action === "Mark as sent" ? "sent" : "not_sent",
          });
          if (!confirmed) vscode.window.showWarningMessage("Delivery changed in another window. Check the refreshed task board.");
        }
      } else {
        vscode.window.showWarningMessage(claim.error);
      }
      this.pushNexusState(true);
      return;
    }

    const task = claim.task;
    let outcome = "not_sent";
    let deliveredSid = "";
    let settledCharterRev;
    try {
      if (!trustedRoot(vscode, projPath) || !cfg.enabledHarnesses.includes(task.assignee)) {
        vscode.window.showWarningMessage("Open this trusted project and enable the selected assistant first.");
        return;
      }
      const expectedIdentity = readDirectoryIdentity(projPath);
      const preCharter = getProjectCollaborationCharter({ projectPath: projPath, projectName: projName });
      const preBoundRole =
        preCharter?.roles?.find((r) => task.role && r.id === task.role && r.harness === task.assignee) ||
        preCharter?.roles?.find((r) => !task.role && r.harness === task.assignee) ||
        null;
      const requiredSessionId = String(task.targetSessionId || preBoundRole?.sessionId || "").trim();
      const preUpstreamDigest = computeUpstreamResultsDigest(claim.upstreamResults || []);
      if (
        requiredSessionId &&
        this._workflows?.verifyProjectBoundSession &&
        !this._workflows.verifyProjectBoundSession(projPath, task.assignee, requiredSessionId)
      ) {
        vscode.window.showWarningMessage(
          `Bound conversation ${requiredSessionId} could not be found in this project. Rebind the role before dispatching.`
        );
        return;
      }
      const permission = "Send to native chat";
      const accepted = await confirmAction(
        vscode,
        permission,
        "The native chat uses its own permissions and receives the shared memory path. Use Run plan for workflow restrictions.",
        [projPath, claim.goal, taskDetails(task)].join("\n\n")
      );
      if (
        accepted !== permission ||
        !trustedRoot(vscode, projPath) ||
        readDirectoryIdentity(projPath) !== expectedIdentity ||
        !readHubConfig().enabledHarnesses.includes(task.assignee)
      ) {
        return;
      }
      const liveBoardCheck = getProjectTaskBoard({ projectPath: projPath, projectName: projName });
      const liveUpstreamResults = (task.dependsOn || [])
        .map((depId) => liveBoardCheck.tasks.find((t) => t.id === depId))
        .filter((t) => t && t.status === "done" && !t.dispatch && t.resultSummary);
      if (computeUpstreamResultsDigest(liveUpstreamResults) !== preUpstreamDigest) {
        vscode.window.showWarningMessage(
          "Upstream task deliverables changed while confirming dispatch. Review the latest summary and retry."
        );
        return;
      }
      const liveCharter = getProjectCollaborationCharter({ projectPath: projPath, projectName: projName });
      if ((preCharter?.revision || 0) !== (liveCharter?.revision || 0)) {
        vscode.window.showWarningMessage("Squad charter changed in another window. Review the refreshed board before sending.");
        return;
      }
      settledCharterRev = liveCharter?.revision;
      const boundRole =
        liveCharter?.roles?.find((r) => task.role && r.id === task.role && r.harness === task.assignee) ||
        liveCharter?.roles?.find((r) => !task.role && r.harness === task.assignee) ||
        null;
      const snap = this._registry.loadAll(cfg);
      const projectSessions = (snap.sessions || []).filter(
        (s) => s.belongsToRealProject !== false && (projectId ? s.projectId === projectId : s.projectPath === projPath)
      );
      const mem = syncProjectSharedMemory({
        projectPath: projPath,
        projectName: projName,
        projectSessions,
      });
      const promptBoardVersion = String(claim.promptBoardVersion || "");
      const promptTaskVersion = String(claim.promptTaskVersion || "");
      const prompt =
        liveCharter && boundRole
          ? buildRoleSummonsPrompt({
              projectName: projName,
              projectPath: projPath,
              charter: liveCharter,
              targetRole: boundRole,
              memoryFile: mem.memoryFile,
              goal: claim.goal,
              task,
              reviewLoop: liveBoardCheck.reviewLoop || null,
              promptBoardVersion,
              promptTaskVersion,
              upstreamResults: liveUpstreamResults,
              includeRoleTransition: !requiredSessionId || (boundRole.notifiedRevision || 0) < liveCharter.revision,
            })
          : [
              `Execute Task DAG Node \`${task.id}\` for project **${projName}**:`,
              claim.goal ? `- **Overall Project Goal**: ${claim.goal}` : "",
              `- **Assigned Subtask**: ${task.title}`,
              task.description ? `- **Details**: ${task.description}` : "",
              ...liveUpstreamResults.map(
                (u) => `- **Upstream Completed (${u.title} · ${u.completedBy || u.assignee})**: ${u.resultSummary}`
              ),
              `- **Shared Project Memory**: \`${mem.memoryFile}\` (also accessible via MCP \`hub_read_project_memory\` and \`hub_task_update_status\`)`,
              "",
              `When completed, update task status via \`hub_task_update_status\` (\`taskId: "${task.id}"\`${promptTaskVersion ? `, \`expectedTaskVersion: "${promptTaskVersion}"\`` : ""}, \`status: "done"\`, \`resultSummary\`) or summarize deliverables clearly.`,
            ]
              .filter(Boolean)
              .join("\n");

      if (vp) {
        vp.clearPendingStandaloneLaunch?.(task.assignee);
        vp.setActiveHarness(task.assignee);
      }
      outcome = "unknown";
      const response = await this._registry.sendPrompt(task.assignee, vscode, this._bridge, {
        prompt,
        title: `DAG: ${task.title}`,
        mode: cfg.launchMode === "terminal" ? "terminal" : "extension",
        projectPath: projPath,
        ...(requiredSessionId ? { sessionId: requiredSessionId } : {}),
        taskDispatch: true,
      });
      const classified = classifyTaskDeliveryReceipt(response, requiredSessionId, {
        requireSessionId: Boolean(boundRole || task?.role),
      });
      outcome = classified.outcome;
      deliveredSid = classified.deliveredSid;

      if (outcome !== "sent") {
        const mismatchMsg = classified.sessionMismatch
          ? `Expected bound conversation ${requiredSessionId} but received ${response?.sessionId || "none"}.`
          : "";
        const hint = {
          "clipboard-fallback": "Paste the copied task in the native chat and send it, then confirm on the task board.",
          prefill: "Press Enter in the native chat to send the task, then confirm on the task board.",
          terminal: "Check that the terminal accepted the task, then confirm on the task board.",
        };
        vscode.window.showWarningMessage(
          mismatchMsg || response?.error || hint[outcome] || "Check the native conversation before retrying this task."
        );
      }
    } catch (error) {
      vscode.window.showWarningMessage(String(error.message || error));
    } finally {
      finishProjectTaskDispatch({
        ...scope,
        token: claim.token,
        outcome,
        ...(deliveredSid ? { sessionId: deliveredSid } : {}),
        ...(settledCharterRev !== undefined ? { charterRevision: settledCharterRev } : {}),
      });
    }
    if (this._onSessionsChanged) this._onSessionsChanged();
    this.pushNexusState(true);
  }

  // 将每日 AI 情报文章发送至当前激活模型的专属固定精读会话
  async _handleAskAiReadMessage(msg, cfg) {
    const title = String(msg.title || "").trim();
    const url = String(msg.url || "").trim();
    const source = String(msg.sourceName || "").trim();
    const summary = String(msg.summary || "").trim();
    const itemId = String(msg.itemId || "");

    const targetHarness = (this._getActiveHarness && this._getActiveHarness()) || "antigravity";
    const harnessName = this._registry.getLabel(targetHarness);
    const isQueued = this._deepReadCoord.isBusy(targetHarness);

    const pwcUrl = buildPapersWithCodeUrl({ query: title, title, sourceUrl: url });
    void Promise.resolve(this._bridge?.openPapersWithCodeInCenter?.(pwcUrl, { preserveFocus: true })).catch(() => {});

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
            const persistentSessionId = this._deepReadCoord.resolveSessionId(this._registry, targetHarness);
            const allKnownSessions =
              (typeof this._registry.loadAll === "function" && this._registry.loadAll(cfg)?.sessions) || [];
            const existingDeepRead = persistentSessionId
              ? allKnownSessions.find((s) => s.harness === targetHarness && s.id === persistentSessionId)
              : null;
            const deepReadProjectPath = existingDeepRead?.belongsToRealProject
              ? existingDeepRead.projectPath || ""
              : "";

            const excerpt = await fetchArticleExcerpt(url, 3800);
            const prompt = buildPaperGuidedStudyPrompt({
              title,
              query: title,
              sourceUrl: url,
              sourceName: source,
              summary,
              excerpt: excerpt && excerpt.length > Math.max(120, summary.length) ? excerpt : "",
              papersWithCodeUrl: pwcUrl,
            });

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
        vscode.window.setStatusBarMessage(`Sent Deep Read to ${harnessName} (${DEEP_READ_SESSION_TITLE})`, 4500);
      } else {
        vscode.window.showWarningMessage(res?.error || `Failed to send to ${harnessName}`);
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
  }

  // 处理来自中央 Nexus / Briefing 前端面板的点击跳转、跨模型接力、DAG 派发与文章精读消息
  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const cfg = readHubConfig();
    const vp = this._getViewProvider ? this._getViewProvider() : null;

    if ([
      "workflowAction",
      "editWorkflowTaskInline",
      "cycleDagTaskStatus",
      "setDagTaskStatus",
      "dispatchDagTask",
      "resolveTaskDispatch",
      "openProjectMemory",
      "openProjectTerminal",
    ].includes(msg.type)) {
      const scope = this._taskScope;
      const selected = vp?.getManualSelection?.() || {};
      // 切换项目的通知可能先于下一次渲染。旧面板的操作必须同时匹配已发送的看板和当前选择。
      if (!scope || scope.projectPath !== msg.projectPath || (msg.projectId !== undefined && msg.projectId !== scope.projectId) ||
          (!scope.projectPath && scope.projectName !== msg.projectName) ||
          scope.workspacePath !== resolveActiveProjectWorkspaceFolder(vscode) ||
          ["projectId", "projectPath", "sessionKey"].some(key => (scope.selection[key] || "") !== (selected[key] || ""))) {
        vscode.window.showWarningMessage("The selected project changed. Try again in the current project.");
        return;
      }
    }

    switch (msg.type) {
      case "ready":
        if (this._pendingMode) this._panel.webview.postMessage({ type: "switchMode", mode: this._pendingMode });
        this._pendingMode = null;
        this._startTimers();
        this.pushNexusState(true);
        this.refresh(false);
        break;

      case "focusDashboardProject":
        {
          const projectPath = String(msg.projectPath || "");
          const projects = this._registry.loadAll(cfg).projects;
          const project = msg.projectId
            ? projects.find(p => p.id === msg.projectId)
            : projectPath && projects.find(p => p.path === projectPath);
          if (msg.projectId && !project) return;
          vp?.selectHubRow?.("", project?.id || "", project?.path || projectPath);
        }
        this.pushNexusState(true);
        break;

      case "openProjectTerminal":
        if (isOpenableFolder(this._taskScope.projectPath)) {
          this._bridge.openIntegratedTerminalAt(this._taskScope.projectPath, this._taskScope.projectName);
        }
        break;

      case "reviewFileDiff":
        if (msg.filePath && vp && typeof vp.reviewGitDiffWithActiveAi === "function") {
          await vp.reviewGitDiffWithActiveAi({ filePaths: [msg.filePath] });
        }
        break;

      case "collaborate":
        await this._bridge.runCollaborativeAction(this._registry, {
          intent: msg.intent || "",
          targetHarness: msg.targetHarness || "",
          targetKind: msg.targetKind || (msg.sessionId ? "session" : msg.filePath ? "file" : "project"),
          projectId: msg.projectId || "",
          projectPath: msg.projectPath || "",
          projectName: msg.projectName || "",
          sessionId: msg.sessionId || "",
          sourceHarness: msg.sourceHarness || msg.fromHarness || "",
          filePath: msg.filePath || (Array.isArray(msg.filePaths) && msg.filePaths.length === 1 ? msg.filePaths[0] : ""),
          setActiveHarness: (h) => {
            vp?.clearPendingStandaloneLaunch?.(h);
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
          projectId: this._taskScope.projectId,
          projectPath: this._taskScope.projectPath,
          projectName: this._taskScope.projectName,
        });
        this.pushNexusState(true);
        break;

      case "openMergerCenter": {
        const tgtPath = String(msg.projectPath || this._taskScope.projectPath || "");
        const tgtName = String(msg.projectName || this._taskScope.projectName || "Workspace");
        if (!tgtPath) break;
        const hubData = this._registry.loadAll(cfg);
        const picks = [];
        for (const p of hubData.projects || []) {
          if (!p.isVirtual && p.path && p.path !== tgtPath) {
            picks.push({
              label: `Project Merger: ${p.name}`,
              description: `${(p.sessions || []).length} sessions · ${p.path}`,
              mode: "project_into_project",
              sourceProjectPath: p.path,
              sourceProjectName: p.name,
            });
          }
        }
        for (const s of (hubData.sessions || []).slice(0, 20)) {
          if (s.projectPath === tgtPath) continue;
          picks.push({
            label: `Session Transfer: [${s.harness}] ${s.title}`,
            description: s.projectName || "Standalone",
            mode: "session_into_project",
            sourceSessionKey: `${s.harness}:${s.id}`,
          });
        }
        const chosen = await vscode.window.showQuickPick(picks, {
          title: `4D Continuity & Department Merger · ${tgtName}`,
          placeHolder: "Select a project or conversation to preview 7-dimension merger impact",
        });
        if (!chosen) break;
        const plan = planContinuityMerger({
          mode: chosen.mode,
          sourceSessionKey: chosen.sourceSessionKey || "",
          sourceProjectPath: chosen.sourceProjectPath || "",
          sourceProjectName: chosen.sourceProjectName || "",
          targetProjectPath: tgtPath,
          targetProjectName: tgtName,
          hubData,
        });
        if (!plan.ok) {
          vscode.window.showWarningMessage(plan.error || "Unable to plan merger.");
          break;
        }
        const summaryDetail = (plan.dimensions || []).map((d) => `${d.label}: ${d.summary}`).join(" | ");
        const stratPick = await vscode.window.showQuickPick(
          (plan.options || []).map((o) => ({ label: o.label, detail: summaryDetail, id: o.id })),
          {
            title: plan.title,
            placeHolder: plan.subtitle,
          }
        );
        if (!stratPick) break;
        const execRes = executeContinuityMerger({
          mode: chosen.mode,
          strategy: stratPick.id,
          sourceSessionKey: chosen.sourceSessionKey || "",
          sourceProjectPath: chosen.sourceProjectPath || "",
          sourceProjectName: chosen.sourceProjectName || "",
          targetProjectPath: tgtPath,
          targetProjectName: tgtName,
          hubData,
        });
        if (execRes.ok) {
          this._registry.invalidateAll();
          if (this._onSessionsChanged) this._onSessionsChanged();
          this.pushNexusState(true);
          vscode.window.showInformationMessage(execRes.toast || "Merger completed with provenance receipt.");
        } else {
          vscode.window.showWarningMessage(execRes.error || "Merger failed.");
        }
        break;
      }

      case "openOmniSearch":
        await vscode.commands.executeCommand("harnessHub.omniSearch");
        break;

      case "workflowAction": {
        const { projectId, projectPath, projectName } = this._taskScope;
        try { await this._workflows.handle({ projectId, projectPath, projectName }, msg); }
        finally { this.pushNexusState(true); }
        break;
      }
      case "editWorkflowTaskInline": {
        const { projectId, projectPath, projectName } = this._taskScope;
        const clientActionId = String(msg.clientActionId || "");
        if (projectPath && !trustedRoot(vscode, projectPath)) {
          const message = "Open this project as a trusted local workspace before editing workflow steps.";
          vscode.window.showWarningMessage(message);
          this._panel?.webview.postMessage({
            type: "workflowEditResult",
            ok: false,
            error: message,
            clientActionId,
            projectId,
            projectPath,
            taskId: msg.taskId || "",
          });
          this.pushNexusState(true);
          break;
        }
        const editRes = editWorkflowTaskFromNexus({
          projectPath,
          projectName,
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
          vscode.window.showWarningMessage(editRes.error);
          this._panel?.webview.postMessage({
            type: "workflowEditResult",
            ok: false,
            error: editRes.error,
            clientActionId,
            projectId,
            projectPath,
            taskId: msg.taskId || "",
          });
          this.pushNexusState(true);
          break;
        }
        // 后台静默同步角色契约与 SHARED_MEMORY.md，无需用户手动点开角色设置抽屉
        try {
          const editedTask = editRes.task;
          const curCharter = projectPath ? getProjectCollaborationCharter({ projectPath, projectName }) : null;
          if (curCharter && editedTask?.role) {
            const hasMatchingRole = curCharter.roles.some((r) => r.id === editedTask.role);
            if (hasMatchingRole) {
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
                presetId: curCharter.presetId,
                presetName: curCharter.presetName,
                protocolNote: curCharter.protocolNote,
                roles: updatedRoles,
                ...(curCharter.reviewLoop ? { reviewLoop: curCharter.reviewLoop } : {}),
                expectedRevision: curCharter.revision,
              });
            }
          }
          if (projectPath) {
            const snap = this._registry.loadAll(cfg);
            const projectSessions = (snap.sessions || []).filter(
              (s) =>
                s.belongsToRealProject !== false &&
                (projectId ? s.projectId === projectId : s.projectPath === projectPath)
            );
            syncProjectSharedMemory({ projectPath, projectName, projectSessions });
          }
        } catch {}

        const freshTask = getProjectTaskBoard({ projectPath, projectName, includeCardVersion: true }).tasks.find(
          (t) => t.id === editRes.task.id
        );
        this._panel?.webview.postMessage({
          type: "workflowEditResult",
          ok: true,
          clientActionId,
          projectId,
          projectPath,
          taskId: editRes.task.id,
          cardVersion: freshTask?.cardVersion || editRes.cardVersion,
        });
        this.pushNexusState(true);
        if (msg.dispatchNow && freshTask && projectPath) {
          await this._handleDispatchDagTask(
            {
              projectId,
              projectPath,
              projectName,
              taskId: freshTask.id,
              expectedTaskVersion: freshTask.cardVersion,
            },
            cfg,
            vp
          );
        }
        break;
      }
      case "setDagTaskStatus":
      case "cycleDagTaskStatus": {
        const { projectPath, projectName } = this._taskScope;
        if (projectPath && !trustedRoot(vscode, projectPath)) {
          vscode.window.showWarningMessage("Open this project as a trusted local workspace first.");
          this.pushNexusState(true);
          break;
        }
        const order = ["proposed", "approved", "in_progress", "review_gate", "done"];
        const curIdx = order.indexOf(String(msg.currentStatus || "proposed"));
        const nextStatus =
          msg.type === "setDagTaskStatus" && order.includes(String(msg.nextStatus || ""))
            ? String(msg.nextStatus)
            : order[(curIdx + 1) % order.length];
        const task = getProjectTaskBoard({projectPath,projectName,includeCardVersion:true}).tasks.find(t => t.id === msg.taskId);
        let humanDecision = false;
        if (nextStatus === "done" && task?.resultSummary && isBlockingVerdictSummary(task.resultSummary)) {
          vscode.window.showWarningMessage(
            "Cannot mark task done while resultSummary indicates work is in progress, failed, or not approved."
          );
          this.pushNexusState(true);
          break;
        }
        if (task?.checkpointRequired || (nextStatus === "done" && isDeliveryGatedTask(task))) {
          const decision = "Confirm " + nextStatus;
          if (
            task.cardVersion !== msg.expectedTaskVersion ||
            (await confirmAction(
              vscode,
              decision,
              task.checkpointRequired
                ? "Change a protected checkpoint?"
                : "Confirm completion of this build, test, or review step?",
              projectPath + "\n" + taskDetails(task)
            )) !== decision
          ) {
            this.pushNexusState(true);
            break;
          }
          humanDecision = true;
        }
        const result = updateProjectTaskStatus({
          humanDecision,
          source: "nexus-ui",
          projectPath, projectName, taskId: msg.taskId, expectedStatus: msg.currentStatus, status: nextStatus,
          expectedTaskVersion: msg.expectedTaskVersion || "",
        });
        if (!result.ok) vscode.window.showWarningMessage(result.error);
        this.pushNexusState(true);
        break;
      }

      case "resolveTaskDispatch": {
        const { projectPath: projPath, projectName: projName } = this._taskScope;
        if (!trustedRoot(vscode, projPath)) {
          vscode.window.showWarningMessage("Open this project as a trusted local workspace first.");
          break;
        }
        const scope = { projectPath: projPath, projectName: projName, taskId: msg.taskId };
        const claim = claimProjectTaskDispatch({ ...scope, expectedTaskVersion: msg.expectedTaskVersion });
        if (!claim.ok && claim.unresolved) {
          const outcome = msg.outcome === "sent" ? "sent" : "not_sent";
          const confirmed = finishProjectTaskDispatch({
            ...scope,
            token: claim.unresolved.token,
            outcome,
          });
          if (!confirmed) {
            vscode.window.showWarningMessage("Delivery changed in another window. Check the refreshed task board.");
          }
        } else if (!claim.ok && claim.error) {
          vscode.window.showWarningMessage(claim.error);
        }
        this.pushNexusState(true);
        break;
      }

      case "dispatchDagTask":
        await this._handleDispatchDagTask(msg, cfg, vp);
        break;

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
        const targetHarness = target?.harness || msg.targetHarness;
        let deliveryMsg = msg;
        if (deliveryMsg.offerRetry) {
          if (!await claimDrop(vscode.window, targetHarness, deliveryMsg)) break;
          deliveryMsg = { ...deliveryMsg, offerRetry: false, dragId: undefined };
        }
        const enqueueDelivery = getSerialQueueFor(this._bridge, targetHarness);
        await enqueueDelivery(() =>
          deliverSideChatDrop(
            vscode,
            this._bridge,
            this._registry,
            targetHarness,
            deliveryMsg,
            () => target?.isCurrent(),
            undefined,
            enqueueDelivery
          )
        );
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

      case "askAiRead":
        await this._handleAskAiReadMessage(msg, cfg);
        break;

      case "openPapersWithCode": {
        const targetUrl = buildPapersWithCodeUrl({
          query: String(msg.query || "").trim(),
          title: String(msg.title || "").trim(),
          sourceUrl: String(msg.url || "").trim(),
        });
        await this._bridge?.openPapersWithCodeInCenter?.(targetUrl, { preserveFocus: false });
        break;
      }

      case "revealExplorer":
        try {
          await vscode.commands.executeCommand("workbench.view.explorer");
        } catch {}
        break;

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
    const panel = this._panel;
    if (!panel || this._pendingMode !== null) return;
    const request = ++this._refreshSequence;
    const { customFeeds } = readHubConfig();
    const cached = this._news.getCachedEdition(customFeeds);
    const loading = force || !this._news.isFresh(cached, customFeeds);
    panel.webview.postMessage({ type: "briefingState", edition: cached, loading });
    if (!loading) return;
    // 已关闭的面板和被后续刷新取代的请求都不能回写当前画面。
    this._news.getEdition({ force, customFeeds }).catch(() => cached).then(edition => {
      if (this._panel === panel && request === this._refreshSequence) {
        panel.webview.postMessage({ type: "briefingState", edition, loading: false });
      }
    });
  }

  // 销毁中央面板并清理后台轮询定时器
  dispose() {
    this._workflows.runner.dispose();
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

module.exports = { NexusDashboardController, projectTaskBoardForNexus };
