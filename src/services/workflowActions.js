// Nexus 只提交动作名和版本；编队推荐、角色契约、工作区授权与会话召唤均由宿主统一核验执行。
"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { isTrustedLocalWorkspace, isVerifiedRegisteredProjectPath } = require("./workspaceProjects");
const { resolveStandaloneWorkspaceDir } = require("../core/workspacePaths");
const { sameHandoffProject } = require("../core/handoffRouting");
const { hasProjectPrefix, readDirectoryIdentity } = require("../core/projectFolderStore");
const { getProjectTaskBoard, proposeGoalTaskDag, resolveLoopFeedbackState } = require("../core/taskBoard");
const { ProjectWorkflow } = require("../core/projectWorkflow");
const { ENGINES } = require("../core/workflowCli");
const {
  HARNESS_DISPLAY,
  HARNESS_SHORT,
  listCollaborationPresets,
  saveCollaborationPreset,
  deleteCollaborationPreset,
  recommendProjectSquad,
  readProjectCharterRevision,
  getProjectCollaborationCharter,
  readConsistentSquadSnapshot,
  saveProjectCollaborationCharter,
  markCharterRolesNotified,
  clearProjectCollaborationCharter,
  commitCharterWithTaskDag,
  executeValidatedStepDispatch,
  buildRoleSummonsPrompt,
} = require("../core/collaborationCharter");
const { syncProjectSharedMemory, recordProjectCoordinationEvent } = require("../core/projectMemory");
const { sendSideChatHandoff } = require("./codexHandoff");

// 校验目标项目目录是否位于当前受信任本地工作区（含 Monorepo 子项目，或独立 Hub 窗口中通过磁盘节点与卷身份核验的已登记项目）
function trustedRoot(vscode, folder, baseHome) {
  if (!isTrustedLocalWorkspace(vscode) || !folder) return false;
  let targetReal;
  try {
    targetReal = fs.realpathSync(folder);
    if (!fs.statSync(targetReal).isDirectory()) return false;
  } catch {
    return false;
  }
  const folders = vscode.workspace.workspaceFolders || [];
  const inMountedFolder = folders.some(({ uri }) => {
    try {
      if (uri?.scheme !== "file" || !uri.fsPath) return false;
      const wsReal = fs.realpathSync(uri.fsPath);
      return targetReal === wsReal || hasProjectPrefix(targetReal, wsReal);
    } catch {
      return false;
    }
  });
  if (inMountedFolder) return true;
  const isStandaloneWindow =
    !vscode.workspace.workspaceFile &&
    folders.length === 1 &&
    folders[0]?.uri?.scheme === "file" &&
    sameHandoffProject(folders[0].uri.fsPath, resolveStandaloneWorkspaceDir(baseHome));
  if (!isStandaloneWindow) return false;
  return isVerifiedRegisteredProjectPath(targetReal, baseHome);
}

// 格式化单条任务节点的角色、执行引擎、依赖与结果摘要
function taskDetails(task) {
  const roleTag = task.roleTitle ? ` [${task.roleTitle}]` : task.role ? ` [${task.role}]` : "";
  const sessionTag = task.targetSessionId
    ? ` · bound:${task.targetSessionTitle || task.targetSessionId.slice(0, 8)}`
    : "";
  return [
    task.id +
      roleTag +
      " · " +
      task.assignee +
      " · " +
      (task.permission || "review") +
      (task.checkpointRequired ? " · checkpoint" : "") +
      sessionTag,
    task.title,
    task.description,
    task.artifactId ? "Artifact · " + task.artifactId : "",
    task.dependsOn?.length ? "After " + task.dependsOn.join(", ") : "",
    task.resultSummary && "Result · " + (task.completedBy || task.assignee) + "\n" + task.resultSummary,
  ]
    .filter(Boolean)
    .join("\n");
}

// 统一校验闭环 lastReviewFeedback 是否拥有合法已确认来源（直接复用核心单一判定器，消除跨模块重复推断）
function resolveAuthorizedLoopFeedback(board) {
  return resolveLoopFeedbackState(board).authorizedLoopFeedback;
}

// 汇总项目编队契约、任务看板与工作流事件日志供只读审查面板展示（包含已授权的纯 MCP 闭环完整反馈，屏蔽未验收残留草稿）
function report(scope, board, charter = null) {
  const charterBlock = charter?.roles?.length
    ? [
        `Active Squad · ${charter.presetName} (rev ${charter.revision})`,
        ...charter.roles.map((r) => {
          const sess = r.sessionId ? ` [${r.sessionTitle || r.sessionId}]` : " [unbound]";
          const syncTag = r.sessionId ? ((r.notifiedRevision || 0) >= charter.revision ? " · synced" : " · pending role sync") : "";
          return `  - ${r.title} -> ${HARNESS_DISPLAY[r.harness] || r.harness}${sess}${syncTag}`;
        }),
      ].join("\n")
    : "";
  const steps = board.tasks.map((t) => "[" + t.status + "] " + taskDetails(t));
  const events = (board.workflow?.log || []).map((e) =>
    [new Date(e.at).toISOString(), e.taskId, e.engine, e.action, e.detail].filter(Boolean).join(" · ")
  );
  const authorizedLoopFeedback = resolveAuthorizedLoopFeedback(board);
  const wfFeedback = String(board.workflow?.feedback || "").trim();
  const loopFeedbackBlock =
    authorizedLoopFeedback && authorizedLoopFeedback !== wfFeedback
      ? `Review Loop Feedback (R${board.reviewLoop?.round || 1}/${board.reviewLoop?.maxRounds || 1}):\n${authorizedLoopFeedback}`
      : "";
  return [
    scope.projectPath,
    charterBlock,
    board.goal,
    ...steps,
    board.workflow?.pendingResult,
    board.workflow?.feedback,
    loopFeedbackBlock,
    events.join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// 快速起草一次性两阶段任务图（保留原版契约与测试路径）
async function draft(vscode, scope, board, enabled) {
  const goal = await vscode.window.showInputBox({
    title: "Workflow · What should these assistants accomplish?",
    ignoreFocusOut: true,
  });
  if (!goal?.trim()) return;
  const pick = (title, ids) => vscode.window.showQuickPick(ids, { title, ignoreFocusOut: true });
  const lead = await pick("Choose the first assistant", enabled);
  if (!lead) return;
  const reviewer = await pick(
    "Choose an independent reviewer",
    enabled.filter((id) => id !== lead)
  );
  if (!reviewer) return;
  const mode =
    lead === "codex" ? await pick("First step permissions", ["Review only", "Edit workspace with checkpoints"]) : "Review only";
  if (!mode) return;
  const id = randomUUID().slice(0, 8);
  const edit = mode !== "Review only";
  proposeGoalTaskDag({
    ...scope,
    expectedVersion: board.version,
    goal: goal.trim(),
    tasks: [
      {
        id: "work-" + id,
        title: edit ? "Implement and verify" : "Investigate and propose",
        role: "builder",
        roleTitle: edit ? "Implementer" : "Lead Investigator",
        assignee: lead,
        description: goal.trim(),
        permission: edit ? "workspace-write" : "review",
      },
      {
        id: "review-" + id,
        title: "Independent review",
        role: "reviewer",
        roleTitle: "Independent Reviewer",
        assignee: reviewer,
        dependsOn: ["work-" + id],
        description: "Check the preceding work against the goal. Verify evidence and report gaps, risks and next steps.",
      },
    ],
  });
}

// 采集指定项目当前已加载的全部可用对话，供编队自动绑定与交互式选择复用
function loadProjectSessions(registry, configFn, scope) {
  if (!registry || typeof registry.loadAll !== "function") return [];
  try {
    const cfg = typeof configFn === "function" ? configFn() : {};
    const snap = registry.loadAll(cfg);
    return (snap?.sessions || []).filter(
      (s) =>
        s &&
        s.belongsToRealProject !== false &&
        ((scope.projectId && s.projectId === scope.projectId) ||
          (scope.projectPath && s.projectPath === scope.projectPath))
    );
  } catch {
    return [];
  }
}

// 交互式定制一套编队中的各个角色模型及其持久绑定的历史会话
async function customizeSquadRolesInteractive(vscode, baseRoles, enabled, projectSessions) {
  const pool = enabled.length > 0 ? enabled : ENGINES;
  const customized = [];
  for (let i = 0; i < baseRoles.length; i++) {
    const role = baseRoles[i];
    const orderedHarnesses = [
      role.harness,
      ...pool.filter((h) => h !== role.harness),
    ].filter((h) => pool.includes(h));
    const harnessChoice = await vscode.window.showQuickPick(
      orderedHarnesses.map((h) => ({
        label: HARNESS_DISPLAY[h] || h,
        harness: h,
        description: h === role.harness ? "Recommended for this role" : "Switch harness",
      })),
      {
        title: `Role ${i + 1}/${baseRoles.length} · ${role.title} — Choose Assistant`,
        ignoreFocusOut: true,
      }
    );
    if (!harnessChoice) return null;
    const chosenHarness = harnessChoice.harness;
    const candidates = projectSessions.filter((s) => s.harness === chosenHarness && !s.archived);
    let sessionId = "";
    let sessionTitle = "";
    if (candidates.length > 0) {
      const sessionItems = [
        ...candidates.slice(0, 15).map((s) => ({
          label: s.title || s.id,
          description:
            (s.id === role.sessionId ? "Currently matched · " : "") +
            `${HARNESS_SHORT[chosenHarness] || chosenHarness} · ${s.id.slice(0, 8)}`,
          sessionId: s.id,
          sessionTitle: s.title || "",
        })),
        {
          label: "$(add) Unbound (start or adopt thread on dispatch)",
          description: "Do not lock a fixed conversation ID yet",
          sessionId: "",
          sessionTitle: "",
        },
      ];
      const pickedSession = await vscode.window.showQuickPick(sessionItems, {
        title: `${role.title} (${HARNESS_DISPLAY[chosenHarness] || chosenHarness}) — Bind Project Conversation`,
        ignoreFocusOut: true,
      });
      if (!pickedSession) return null;
      sessionId = pickedSession.sessionId;
      sessionTitle = pickedSession.sessionTitle;
    }
    customized.push({
      ...role,
      harness: chosenHarness,
      sessionId,
      sessionTitle,
    });
  }
  return customized;
}

class WorkflowActions {
  constructor(vscode, registry, config, changed, bridge = null) {
    this.vscode = vscode;
    this.registry = registry;
    this.config = config;
    this.bridge = bridge;
    this.changed = changed;
    this.enabled = () => {
      const raw = config()?.enabledHarnesses;
      const list = Array.isArray(raw) ? raw : ENGINES;
      return ENGINES.filter((e) => list.includes(e));
    };
    this.runner = new ProjectWorkflow({
      changed,
      authorize: (scope, engine) => {
        if (!trustedRoot(vscode, scope.projectPath) || !this.enabled().includes(engine)) return "";
        return registry.get(engine)?.resolveCliBinary(vscode);
      },
    });
  }

  // 精确核验指定模型下的绑定会话是否真实存在于当前项目（绕过最近会话分页截断）
  verifyProjectBoundSession(projectPath, harness, sessionId) {
    if (!sessionId) return true;
    const provider = this.registry?.get?.(harness);
    if (!provider) return false;
    if (typeof provider.findHandoffThread === "function") {
      const found = provider.findHandoffThread(sessionId);
      return Boolean(found && sameHandoffProject(found.projectPath, projectPath));
    }
    if (typeof provider.hasSessionOnDisk === "function") {
      return Boolean(provider.hasSessionOnDisk(sessionId));
    }
    return false;
  }

  // 同步项目 SHARED_MEMORY.md 并向所有已绑定的编队会话广播职责变更或通过统一闸门投递首步任务
  async syncAndSummonBoundSessions(scope, charter, { goal = "", tasks = [], dispatchFirstStep = false, forceAll = false } = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to summon or notify squad sessions.");
    }
    const expectedIdentity = readDirectoryIdentity(scope.projectPath);
    const expectedRevision = charter.revision;
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    const homeOpt = scope.baseHome ? { baseHome: scope.baseHome } : {};
    const mem = syncProjectSharedMemory({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      projectSessions,
      ...homeOpt,
    });
    recordProjectCoordinationEvent(
      scope.projectPath,
      {
        intent: "milestone",
        targetKind: "project",
        targetLabel: charter.presetName || "Squad Charter",
        fromHarness: charter.roles[0]?.harness || "antigravity",
        toHarness: charter.roles[1]?.harness || charter.roles[0]?.harness || "codex",
        note: goal
          ? `Squad summoned (${charter.chainLabel}): ${goal.slice(0, 120)}`
          : `Squad charter synced (${charter.chainLabel} · rev ${charter.revision})`,
      },
      { projectName: scope.projectName, ...homeOpt }
    );

    const versionedBoard = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const versionedById = new Map(versionedBoard.tasks.map((t) => [t.id, t]));
    const rawFirstTask = dispatchFirstStep
      ? tasks.find((t) => (!t.dependsOn || t.dependsOn.length === 0) && t.status !== "done") || null
      : null;
    const resolvedFirstTask = rawFirstTask ? versionedById.get(rawFirstTask.id) || rawFirstTask : null;
    const firstTaskEligible =
      resolvedFirstTask &&
      resolvedFirstTask.permission !== "workspace-write" &&
      (!resolvedFirstTask.checkpointRequired || resolvedFirstTask.status === "approved");
    const firstTask = firstTaskEligible ? resolvedFirstTask : null;

    const targets = charter.roles.filter((role) => {
      if (!role.sessionId && !(firstTask && firstTask.role === role.id)) return false;
      if (firstTask && firstTask.role === role.id) return true;
      return forceAll || (role.notifiedRevision || 0) < charter.revision;
    });

    if (!targets.length) {
      if (dispatchFirstStep && rawFirstTask && !firstTaskEligible) {
        vscode.window.setStatusBarMessage?.(
          `Harness Hub · ${scope.projectName || "Project"} · Step 1 requires checkpoint approval in Nexus before dispatch`,
          7000
        );
      } else {
        vscode.window.setStatusBarMessage?.(
          `Harness Hub · ${scope.projectName || "Project"} · Squad synced to SHARED_MEMORY.md (${charter.chainLabel})`,
          6000
        );
      }
      return { notified: [], errors: [] };
    }

    const previewPromptsByRole = new Map();
    const previewBlocks = targets.map((role) => {
      const stepTask = firstTask && firstTask.role === role.id ? firstTask : null;
      const rolePrompt = buildRoleSummonsPrompt({
        projectName: scope.projectName,
        projectPath: scope.projectPath,
        charter,
        targetRole: role,
        memoryFile: mem.memoryFile,
        goal: stepTask?.goal || goal,
        task: stepTask,
        reviewLoop: versionedBoard.reviewLoop || null,
        promptBoardVersion: stepTask ? versionedBoard.version || "" : "",
        promptTaskVersion: stepTask ? stepTask.cardVersion || "" : "",
        includeRoleTransition: stepTask
          ? !role.sessionId || (role.notifiedRevision || 0) < charter.revision
          : true,
      });
      previewPromptsByRole.set(role.id, rolePrompt);
      return [
        `Target · ${HARNESS_DISPLAY[role.harness] || role.harness} (${role.sessionTitle || role.sessionId || "new thread"})`,
        rolePrompt,
      ].join("\n");
    });

    const buttonLabel = firstTask ? "Summon squad & send" : "Notify squad sessions";
    const agreed = await confirmAction(
      vscode,
      buttonLabel,
      "Shared memory is updated. Review the role summons before sending to Side Chat conversations.",
      previewBlocks.join("\n\n---\n\n")
    );
    if (agreed !== buttonLabel) return { notified: [], errors: [], cancelled: true };

    if (!trustedRoot(vscode, scope.projectPath) || readDirectoryIdentity(scope.projectPath) !== expectedIdentity) {
      throw new Error("Project folder or workspace trust changed before dispatch. Review and try again.");
    }
    const latestCharter = getProjectCollaborationCharter(scope);
    if (!latestCharter || latestCharter.revision !== expectedRevision) {
      throw new Error("Squad charter changed in another window. Review the updated roles before sending.");
    }

    const confirmedDeliveries = [];
    const errors = [];
    for (const role of targets) {
      if (!trustedRoot(vscode, scope.projectPath) || readDirectoryIdentity(scope.projectPath) !== expectedIdentity) {
        errors.push("Workspace trust or directory changed during dispatch.");
        break;
      }
      const liveCharterNow = getProjectCollaborationCharter(scope);
      const liveRole = liveCharterNow?.roles?.find((r) => r.id === role.id);
      if (
        !liveCharterNow ||
        liveCharterNow.revision !== expectedRevision ||
        !liveRole ||
        liveRole.harness !== role.harness ||
        liveRole.sessionId !== role.sessionId
      ) {
        errors.push(`${role.title}: role binding changed in another window; skipped stale target.`);
        continue;
      }
      if (!this.enabled().includes(role.harness)) {
        errors.push(`${HARNESS_DISPLAY[role.harness] || role.harness} is disabled in settings.`);
        continue;
      }
      if (role.sessionId && !this.verifyProjectBoundSession(scope.projectPath, role.harness, role.sessionId)) {
        errors.push(`${HARNESS_DISPLAY[role.harness] || role.harness} (${role.title}): bound session ${role.sessionId} not found in this project.`);
        continue;
      }
      const stepTask = firstTask && firstTask.role === role.id ? firstTask : null;
      if (stepTask) {
        const stepRes = await executeValidatedStepDispatch({
          projectPath: scope.projectPath,
          projectName: scope.projectName,
          ...homeOpt,
          taskId: stepTask.id,
          expectedTaskVersion: stepTask.cardVersion || "",
          requireTaskVersion: true,
          expectedAssignee: stepTask.assignee || role.harness,
          expectedSessionId: role.sessionId || "",
          expectedPrompt: previewPromptsByRole.get(role.id) || "",
          charter: liveCharterNow,
          memoryFile: mem.memoryFile,
          verifyBoundSession: (h, sid) => this.verifyProjectBoundSession(scope.projectPath, h, sid),
          sendFn: ({ task, targetSessionId, prompt: stepPrompt }) =>
            sendSideChatHandoff(
              { registry: this.registry, vscode, bridge: this.bridge, ...homeOpt },
              {
                projectPath: scope.projectPath,
                targetHarness: task.assignee,
                targetSessionId: targetSessionId || undefined,
                mode: targetSessionId ? "continue" : "auto",
                taskId: task.id,
                prompt: stepPrompt,
              }
            ),
        });
        if (stepRes?.accepted === true && stepRes?.sessionId) {
          confirmedDeliveries.push({ roleId: role.id, harness: role.harness, sessionId: stepRes.sessionId });
        } else {
          errors.push(`${HARNESS_DISPLAY[role.harness] || role.harness} (${role.title}): ${stepRes?.error || "Delivery not confirmed"}`);
        }
        continue;
      }

      const prompt = buildRoleSummonsPrompt({
        projectName: scope.projectName,
        projectPath: scope.projectPath,
        charter: liveCharterNow,
        targetRole: liveRole,
        memoryFile: mem.memoryFile,
        goal,
        task: null,
        includeRoleTransition: true,
      });
      const res = await sendSideChatHandoff(
        { registry: this.registry, vscode, bridge: this.bridge, ...homeOpt },
        {
          projectPath: scope.projectPath,
          targetHarness: role.harness,
          targetSessionId: role.sessionId || undefined,
          mode: role.sessionId ? "continue" : "auto",
          taskId: `charter-${liveCharterNow.presetId}-rev-${liveCharterNow.revision}-${role.id}`,
          prompt,
        }
      );
      const exactMatch = !role.sessionId || res?.sessionId === role.sessionId;
      if (res?.accepted === true && Boolean(res?.sessionId) && exactMatch) {
        confirmedDeliveries.push({ roleId: role.id, harness: role.harness, sessionId: res.sessionId });
      } else {
        errors.push(`${HARNESS_DISPLAY[role.harness] || role.harness} (${role.title}): ${res?.error || "Delivery not confirmed"}`);
      }
    }

    if (confirmedDeliveries.length > 0) {
      markCharterRolesNotified({
        projectPath: scope.projectPath,
        projectName: scope.projectName,
        revision: expectedRevision,
        deliveries: confirmedDeliveries,
        ...homeOpt,
      });
    }
    const notifiedRoleIds = confirmedDeliveries.map((d) => d.roleId);
    if (errors.length > 0) {
      vscode.window.showWarningMessage(`Squad summons partial: ${errors.join(" · ")}`);
    } else if (notifiedRoleIds.length > 0) {
      vscode.window.setStatusBarMessage?.(
        `Harness Hub · Notified ${notifiedRoleIds.length} squad session(s) (${charter.chainLabel})`,
        7000
      );
    }
    return { notified: notifiedRoleIds, errors };
  }

  // 主界面内联发起任务召唤：原子更新契约与看板、同步共享记忆并按选定启动模式通知或派发首步
  async summonSquadInline(scope, payload = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to summon a squad.");
    }
    const cleanGoal = String(payload.goal || "").trim();
    if (!cleanGoal) throw new Error("Enter a task objective before summoning the squad.");
    const snap = readConsistentSquadSnapshot({ ...scope, includeCardVersion: true });
    const latestBoard = snap.board;
    if (payload.version && payload.version !== latestBoard.version) {
      throw new Error("Task board changed in another window. Review the latest board first.");
    }
    if (latestBoard.tasks.some((t) => t.dispatch || t.status === "in_progress" || t.status === "review_gate")) {
      throw new Error("Resolve active deliveries before summoning a new task cycle.");
    }
    const currentCharter = snap.charter;
    const currentRevision = snap.charterRevision;
    if (
      payload.expectedRevision !== undefined &&
      payload.expectedRevision !== null &&
      Number(payload.expectedRevision) !== currentRevision
    ) {
      const err = new Error("Squad charter changed in another window. Review the latest roles first.");
      err.code = "CHARTER_VERSION_CONFLICT";
      throw err;
    }
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    const enabled = this.enabled();
    const rawFormationId = String(payload.formationId || payload.presetId || "").trim();
    const presetSource = String(payload.presetSource || "").trim();
    const expectedPresetDigest = String(payload.expectedPresetDigest || "").trim();
    const hasExplicitRoles = Array.isArray(payload.roles) && payload.roles.length > 0;
    const useActive = Boolean(payload.useActiveCharter && currentCharter);
    const isLibraryPreset = presetSource === "preset";
    if (isLibraryPreset && rawFormationId) {
      const livePreset = listCollaborationPresets(scope.baseHome).find((p) => p.id === rawFormationId);
      if (!livePreset) {
        const err = new Error(`Squad preset not found: ${rawFormationId}`);
        err.code = "PRESET_NOT_FOUND";
        throw err;
      }
      if (expectedPresetDigest && livePreset.presetDigest && expectedPresetDigest !== livePreset.presetDigest) {
        const err = new Error(
          `Squad template "${livePreset.name}" changed in another window. Reload the latest template before queueing.`
        );
        err.code = "PRESET_VERSION_CONFLICT";
        throw err;
      }
    }
    const isDirectCustom =
      !isLibraryPreset &&
      hasExplicitRoles &&
      (!rawFormationId || rawFormationId === "custom");
    const matched =
      useActive || isDirectCustom
        ? null
        : recommendProjectSquad({
            goal: cleanGoal,
            formationId: rawFormationId,
            enabledHarnesses: enabled,
            projectSessions,
            currentCharter: isLibraryPreset ? null : currentCharter,
            verifySession: (h, sid) => this.verifyProjectBoundSession(scope.projectPath, h, sid),
          });
    const rolesToUse = hasExplicitRoles
      ? payload.roles
      : useActive
        ? currentCharter.roles
        : matched.roles;
    const presetIdToUse = useActive
      ? currentCharter.presetId
      : payload.presetId || matched?.presetId || "custom";
    const presetNameToUse = useActive
      ? currentCharter.presetName
      : payload.presetName || matched?.presetName || "Custom Squad";
    const hasUnfinished = latestBoard.tasks.some((t) => t.status !== "done");
    const committed = commitCharterWithTaskDag({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      goal: cleanGoal,
      presetId: presetIdToUse,
      presetName: presetNameToUse,
      protocolNote: payload.protocolNote,
      roles: rolesToUse,
      ...(payload.reviewLoop !== undefined ? { reviewLoop: payload.reviewLoop } : {}),
      enabledHarnesses: enabled,
      expectedRevision:
        payload.expectedRevision !== undefined && payload.expectedRevision !== null
          ? Number(payload.expectedRevision)
          : currentRevision,
      expectedBoardVersion: latestBoard.version,
      replaceExisting: !hasUnfinished,
      requestId: payload.requestId || "",
    });
    this.changed();
    const launchMode = payload.launchMode || "summon_and_start";
    const latestBoardAfter = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    if (launchMode === "board_only") {
      syncProjectSharedMemory({
        projectPath: scope.projectPath,
        projectName: scope.projectName,
        projectSessions,
      });
      return {
        charter: committed.charter,
        charterRevision: committed.charter.revision,
        boardVersion: latestBoardAfter.version || "",
      };
    }
    await this.syncAndSummonBoundSessions(scope, committed.charter, {
      goal: cleanGoal,
      tasks: committed.tasks,
      dispatchFirstStep: launchMode === "summon_and_start",
    });
    return {
      charter: committed.charter,
      charterRevision: committed.charter.revision,
      boardVersion: getProjectTaskBoard({ ...scope, includeCardVersion: true }).version || latestBoardAfter.version || "",
    };
  }

  // 主界面内联保存项目专属编队角色、会话绑定与协作协议，按需立即通知发生职责变更的会话
  async saveCharterInline(scope, payload = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to configure squad roles.");
    }
    const presetSource = String(payload.presetSource || "").trim();
    const incomingPresetId = String(payload.presetId || "").trim();
    const expectedPresetDigest = String(payload.expectedPresetDigest || "").trim();
    if (presetSource === "preset" && incomingPresetId) {
      const livePreset = listCollaborationPresets(scope.baseHome).find((p) => p.id === incomingPresetId);
      if (!livePreset) {
        const err = new Error(`Squad preset not found: ${incomingPresetId}`);
        err.code = "PRESET_NOT_FOUND";
        throw err;
      }
      if (expectedPresetDigest && livePreset.presetDigest && expectedPresetDigest !== livePreset.presetDigest) {
        const err = new Error(
          `Squad template "${livePreset.name}" changed in another window. Reload the latest template before saving.`
        );
        err.code = "PRESET_VERSION_CONFLICT";
        throw err;
      }
    }
    const currentCharter = getProjectCollaborationCharter(scope);
    const currentRevision = currentCharter?.revision || readProjectCharterRevision(scope);
    const expectedRevision =
      payload.expectedRevision !== undefined && payload.expectedRevision !== null
        ? Number(payload.expectedRevision)
        : currentRevision;
    const charter = saveProjectCollaborationCharter({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      presetId: payload.presetId || currentCharter?.presetId || "custom",
      presetName: payload.presetName || currentCharter?.presetName || "Project Squad",
      protocolNote: payload.protocolNote,
      roles: payload.roles || [],
      ...(payload.reviewLoop !== undefined ? { reviewLoop: payload.reviewLoop } : {}),
      enabledHarnesses: this.enabled(),
      expectedRevision,
    });
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    syncProjectSharedMemory({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      projectSessions,
    });
    this.changed();
    if (payload.notifyChanged && charter.pendingNotifications.length > 0) {
      await this.syncAndSummonBoundSessions(scope, charter);
    }
    return { charter, charterRevision: charter.revision };
  }

  // 主界面内联清除当前项目的专属编队配置，强制校验乐观锁版本以防止旧窗口静默清空新契约
  clearCharterInline(scope, payload = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to reset squad roles.");
    }
    const cleared = clearProjectCollaborationCharter({
      ...scope,
      expectedRevision: payload?.expectedRevision,
    });
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    syncProjectSharedMemory({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      projectSessions,
    });
    this.changed();
    return { charterRevision: cleared?.revision ?? readProjectCharterRevision(scope) };
  }

  // 主界面内联将一套角色模板显式收藏到跨项目模板库（自动剥离当前项目会话 ID）
  savePresetInline(scope, payload = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to save a squad template.");
    }
    const name = String(payload.name || "").trim();
    if (!name) throw new Error("Enter a template name first.");
    const saved = saveCollaborationPreset({
      name,
      summary: String(payload.summary || "").trim(),
      roles: payload.roles || [],
    });
    this.changed();
    vscode.window.setStatusBarMessage?.(`Harness Hub · Saved squad template "${saved.name}"`, 5000);
    return saved;
  }

  // 主界面内联从跨项目模板库删除用户自定义模板（透传预览摘要 expectedPresetDigest 防旧窗口误删同名重建模板）
  deletePresetInline(scope, payload = {}) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to manage squad templates.");
    }
    deleteCollaborationPreset({
      presetId: payload.presetId,
      expectedPresetDigest: String(payload.expectedPresetDigest || "").trim(),
    });
    this.changed();
  }

  // 根据用户输入的任务目标，智能匹配最理想的待命编队、更新共享记忆并按需召唤角色会话
  async summonSquadInteractive(scope, board, enabled) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to summon a squad.");
    }
    if (board.tasks.some((t) => t.dispatch || t.status === "in_progress")) {
      throw new Error("Resolve active deliveries before summoning a new task cycle.");
    }
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    const currentCharter = getProjectCollaborationCharter(scope);
    const goal = await vscode.window.showInputBox({
      title: `Summon Squad · ${scope.projectName || "Project"} — What task are we initiating?`,
      placeHolder: "e.g. Redesign multi-agent workflow UI, review regressions and ship release",
      ignoreFocusOut: true,
    });
    if (!goal?.trim()) return;
    const cleanGoal = goal.trim();

    const matched = recommendProjectSquad({
      goal: cleanGoal,
      enabledHarnesses: enabled,
      projectSessions,
      currentCharter,
    });
    const activeMatch = currentCharter
      ? {
          presetId: currentCharter.presetId,
          presetName: currentCharter.presetName,
          roles: currentCharter.roles,
          chainLabel: currentCharter.chainLabel,
        }
      : null;

    const describeRoles = (roles) =>
      roles
        .map(
          (r) =>
            `${r.title}: ${HARNESS_SHORT[r.harness] || r.harness}${r.sessionTitle ? ` (${r.sessionTitle.slice(0, 26)})` : ""}`
        )
        .join("  ->  ");

    const formationChoices = [];
    if (activeMatch) {
      formationChoices.push({
        kind: "active",
        label: `(Recommended) Active Project Squad · ${activeMatch.presetName} (${activeMatch.chainLabel})`,
        detail: describeRoles(activeMatch.roles),
        squad: activeMatch,
      });
    }
    if (!activeMatch || matched.presetId !== activeMatch.presetId) {
      formationChoices.push({
        kind: "matched",
        label: `${activeMatch ? "Task-Matched Squad" : "(Recommended) Task-Matched Ideal Squad"} · ${matched.presetName} (${matched.chainLabel})`,
        detail: describeRoles(matched.roles),
        squad: matched,
      });
    }
    formationChoices.push(
      {
        kind: "pick_preset",
        label: "$(library) Choose Another Squad Formation / Saved Preset…",
        detail: "Select from built-in task archetypes or your saved reusable team presets",
      },
      {
        kind: "customize",
        label: "$(organization) Customize Roles & Bound Conversations…",
        detail: "Assign specific assistants and bind existing project chats before starting",
        squad: activeMatch || matched,
      }
    );

    const chosen = await vscode.window.showQuickPick(formationChoices, {
      title: "Select Squad Formation for This Task",
      ignoreFocusOut: true,
    });
    if (!chosen) return;

    let selectedSquad = chosen.squad;
    if (chosen.kind === "pick_preset") {
      const presets = listCollaborationPresets();
      const pickedPreset = await vscode.window.showQuickPick(
        presets.map((p) => ({
          label: p.name,
          description: p.builtin ? `Built-in · ${p.taskType}` : "Saved Preset",
          detail: p.summary,
          preset: p,
        })),
        { title: "Choose Squad Formation Preset", ignoreFocusOut: true }
      );
      if (!pickedPreset) return;
      selectedSquad = recommendProjectSquad({
        goal: cleanGoal,
        formationId: pickedPreset.preset.id,
        enabledHarnesses: enabled,
        projectSessions,
        currentCharter,
      });
    } else if (chosen.kind === "customize") {
      const customRoles = await customizeSquadRolesInteractive(vscode, selectedSquad.roles, enabled, projectSessions);
      if (!customRoles) return;
      selectedSquad = { ...selectedSquad, roles: customRoles };
    }

    const launchChoice = await vscode.window.showQuickPick(
      [
        {
          mode: "summon_and_start",
          label: "(Recommended) Sync Memory, Notify Role Changes & Dispatch Step 1 to Side Chat",
          description: selectedSquad.chainLabel,
        },
        {
          mode: "notify_only",
          label: "Sync Memory, Notify Bound Sessions of Role Changes & Queue Task Board",
          description: "Align squad roles now without auto-submitting Step 1",
        },
        {
          mode: "board_only",
          label: "Save Squad Charter & Task DAG Only",
          description: "Update SHARED_MEMORY.md and Nexus board without sending chat messages yet",
        },
      ],
      { title: `Launch Mode · ${selectedSquad.presetName}`, ignoreFocusOut: true }
    );
    if (!launchChoice) return;

    const latestBoard = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const latestCharter = getProjectCollaborationCharter(scope);
    const hasUnfinished = latestBoard.tasks.some((t) => t.status !== "done");
    const committed = commitCharterWithTaskDag({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      goal: cleanGoal,
      presetId: selectedSquad.presetId,
      presetName: selectedSquad.presetName,
      protocolNote: undefined,
      roles: selectedSquad.roles,
      enabledHarnesses: enabled,
      expectedRevision: currentCharter?.revision || 0,
      expectedBoardVersion: latestBoard.version,
      replaceExisting: !hasUnfinished,
    });
    if (latestCharter && latestCharter.revision !== (currentCharter?.revision || 0)) {
      throw new Error("Squad charter changed in another window.");
    }
    this.changed();

    if (launchChoice.mode === "board_only") {
      syncProjectSharedMemory({
        projectPath: scope.projectPath,
        projectName: scope.projectName,
        projectSessions,
      });
      return;
    }
    await this.syncAndSummonBoundSessions(scope, committed.charter, {
      goal: cleanGoal,
      tasks: committed.tasks,
      dispatchFirstStep: launchChoice.mode === "summon_and_start",
    });
  }

  // 交互式配置项目常驻编队角色与会话绑定，支持一键保存为跨项目预设
  async configureCharterInteractive(scope, enabled) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to configure squad roles.");
    }
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    const currentCharter = getProjectCollaborationCharter(scope);
    const presets = listCollaborationPresets();
    const picked = await vscode.window.showQuickPick(
      presets.map((p) => ({
        label: p.name,
        description:
          (currentCharter?.presetId === p.id ? "Active · " : "") +
          (p.builtin ? `Built-in · ${p.taskType}` : "Saved Preset"),
        detail: p.summary,
        preset: p,
      })),
      {
        title: `Configure Project Squad · ${scope.projectName || "Project"}`,
        ignoreFocusOut: true,
      }
    );
    if (!picked) return;
    const seeded = recommendProjectSquad({
      formationId: picked.preset.id,
      enabledHarnesses: enabled,
      projectSessions,
      currentCharter,
    });
    const roles = await customizeSquadRolesInteractive(vscode, seeded.roles, enabled, projectSessions);
    if (!roles) return;
    const protocolNote = await vscode.window.showInputBox({
      title: "Optional Team Protocol Note (written to SHARED_MEMORY.md)",
      value: currentCharter?.protocolNote || "",
      placeHolder: "e.g. Agy authors code & unit tests; Codex reviews diffs, runs QA and pushes releases.",
      ignoreFocusOut: true,
    });
    if (protocolNote === undefined) return;

    const charter = saveProjectCollaborationCharter({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      presetId: picked.preset.id,
      presetName: picked.preset.name,
      protocolNote,
      roles,
      enabledHarnesses: enabled,
      expectedRevision: currentCharter?.revision || 0,
    });
    syncProjectSharedMemory({
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      projectSessions,
    });
    this.changed();

    if (charter.pendingNotifications.length > 0) {
      await this.syncAndSummonBoundSessions(scope, charter);
    }
  }

  // 打开顶栏统一编队与工作流控制面板菜单
  async openSquadHubMenu(scope, board, enabled) {
    const vscode = this.vscode;
    if (!trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to manage squad roles and workflows.");
    }
    const projectSessions = loadProjectSessions(this.registry, this.config, scope);
    const charter = getProjectCollaborationCharter(scope);
    const standingBy = recommendProjectSquad({
      enabledHarnesses: enabled,
      projectSessions,
      currentCharter: charter,
    });
    const run = board.workflow;
    const active = run && !["completed", "stopped"].includes(run.phase);
    const pendingTasks = board.tasks.filter((t) => t.status !== "done");
    const items = [];

    if (!active) {
      items.push({
        id: "summon",
        label: "$(sparkle) Summon Squad for a Task…",
        description: charter ? `Active: ${charter.chainLabel}` : `Ready: ${standingBy.chainLabel}`,
        detail: charter
          ? `${charter.presetName} — auto-sync SHARED_MEMORY.md, notify role changes & dispatch`
          : `Auto-matched on-call squad: ${standingBy.presetName}`,
      });
    }

    if (charter && charter.roles.some((r) => r.sessionId)) {
      const pendingCount = charter.pendingNotifications.length;
      items.push({
        id: "notifyRoles",
        label: pendingCount
          ? `$(bell-dot) Sync Shared Memory & Notify ${pendingCount} Changed Role Session(s)`
          : "$(bell) Broadcast Role Alignment to Bound Squad Sessions",
        description: charter.chainLabel,
        detail: "Ensure bound Antigravity / Codex / Claude conversations know their current role & boundaries",
      });
    }

    items.push({
      id: "configureCharter",
      label: "$(organization) Configure Project Squad Roles & Bind Conversations…",
      description: charter ? `${charter.presetName} · rev ${charter.revision}` : "Choose formation & bind chats",
      detail: "Assign roles across models and bind persistent project conversations",
    });

    if (charter) {
      items.push({
        id: "savePreset",
        label: "$(bookmark) Save Current Squad as Reusable Preset…",
        description: charter.chainLabel,
        detail: "Reuse this role division across any project in 1 click",
      });
    }

    if (board.tasks.length > 0) {
      items.push({
        id: "details",
        label: "$(list-tree) View Squad Charter, Tasks & Workflow Log",
        description: `${board.tasks.length} task(s)` + (run ? ` · ${run.phase}` : ""),
      });
    }

    if (!active && pendingTasks.length > 0) {
      items.push(
        {
          id: "start",
          label: "$(run-all) Run Pending Plan in Headless CLI Sandbox…",
          description: `${pendingTasks.length} pending step(s)`,
          detail: "Execute steps sequentially via sandboxed local CLIs with human checkpoints",
        },
        {
          id: "discard",
          label: "$(trash) Discard Unfinished Tasks…",
          description: "Keep completed tasks and conversations intact",
        }
      );
    } else if (active) {
      if (run.phase === "approval") items.push({ id: "approve", label: "$(check) Review & Approve Current Step…" });
      if (run.phase === "review") {
        items.push(
          { id: "accept", label: "$(check-all) Accept Step Result & Continue…" },
          { id: "revise", label: "$(RequestChanges) Request Changes…" }
        );
      }
      if (run.phase === "running") items.push({ id: "pause", label: "$(debug-pause) Pause Running Step" });
      if (["paused", "failed"].includes(run.phase)) {
        items.push({ id: "retry", label: "$(debug-restart) Review & Retry Step…" });
        if (board.tasks.some((t) => t.id === run.taskId && t.permission === "review")) {
          items.push({ id: "transfer", label: "$(arrow-swap) Change Assistant for This Step…" });
        }
      }
      items.push({ id: "stop", label: "$(debug-stop) Stop Active Workflow…" });
    }

    if (!active && pendingTasks.length === 0 && enabled.length >= 2) {
      items.push({
        id: "draft",
        label: "$(add) Quick Two-Step Headless Plan…",
        detail: "Draft a lightweight lead + reviewer checkpoint plan without updating the project charter",
      });
    }

    if (charter && !active) {
      items.push({
        id: "clearCharter",
        label: "$(clear-all) Reset Project Squad to Automatic Matchmaking",
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: `Multi-Agent Squad & Workflow · ${scope.projectName || "Project"}`,
      ignoreFocusOut: true,
    });
    if (!picked) return;

    if (picked.id === "summon") {
      return this.summonSquadInteractive(scope, getProjectTaskBoard({ ...scope, includeCardVersion: true }), enabled);
    }
    if (picked.id === "configureCharter") {
      return this.configureCharterInteractive(scope, enabled);
    }
    if (picked.id === "notifyRoles" && charter) {
      if (!trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Open this project folder as a trusted local workspace to notify squad sessions.");
      }
      const freshCharter = getProjectCollaborationCharter(scope);
      if (!freshCharter || freshCharter.revision !== charter.revision) {
        throw new Error("Squad charter changed in another window. Review the latest roles first.");
      }
      return this.syncAndSummonBoundSessions(scope, freshCharter, {
        forceAll: freshCharter.pendingNotifications.length === 0,
      });
    }
    if (picked.id === "savePreset" && charter) {
      if (!trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Open this project folder as a trusted local workspace to save a squad preset.");
      }
      const presetName = await vscode.window.showInputBox({
        title: "Save Reusable Squad Preset — Enter Preset Name",
        value: charter.presetName,
        ignoreFocusOut: true,
      });
      if (!presetName?.trim()) return;
      const saved = saveCollaborationPreset({
        name: presetName.trim(),
        summary: charter.protocolNote || `${charter.chainLabel} role formation`,
        roles: charter.roles,
      });
      vscode.window.setStatusBarMessage?.(`Harness Hub · Saved reusable squad preset "${saved.name}"`, 6000);
      return;
    }
    if (picked.id === "clearCharter") {
      if (!trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Open this project folder as a trusted local workspace to reset squad roles.");
      }
      clearProjectCollaborationCharter({ ...scope, expectedRevision: charter?.revision || readProjectCharterRevision(scope) });
      syncProjectSharedMemory({
        projectPath: scope.projectPath,
        projectName: scope.projectName,
        projectSessions,
      });
      this.changed();
      return;
    }

    const freshBoard = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    return this.handle(scope, { action: picked.id, version: freshBoard.version });
  }

  async handle(scope, msg) {
    const vscode = this.vscode;
    const { action } = msg;
    const board = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const charter = getProjectCollaborationCharter(scope);
    if (action === "menu") {
      return this.openSquadHubMenu(scope, board, this.enabled());
    }
    if (action === "summon") {
      return this.summonSquadInteractive(scope, board, this.enabled());
    }
    if (action === "configureCharter") {
      return this.configureCharterInteractive(scope, this.enabled());
    }
    if (action === "notifyRoles") {
      if (!trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Open this project folder as a trusted local workspace to notify squad sessions.");
      }
      if (!charter) throw new Error("Configure a project squad charter first.");
      return this.syncAndSummonBoundSessions(scope, charter, {
        forceAll: charter.pendingNotifications.length === 0,
      });
    }
    if (msg.version !== board.version) throw new Error("Workflow changed. Review the latest board.");
    const run = board.workflow;
    if (action === "details") {
      const document = await vscode.workspace.openTextDocument({
        language: "plaintext",
        content: report(scope, board, charter),
      });
      return vscode.window.showTextDocument(document, { preview: true });
    }
    const enabled = this.enabled();
    if (action === "draft") {
      if (!trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Open this project folder as a trusted local workspace to draft a workflow.");
      }
      if (enabled.length < 2) throw new Error("Enable at least two assistants for a new workflow.");
      if (board.tasks.some((t) => t.status !== "done")) throw new Error("Resolve pending tasks first.");
      return draft(vscode, scope, board, enabled);
    }
    const identity = readDirectoryIdentity(scope.projectPath);
    if (!["stop", "pause", "discard"].includes(action) && !trustedRoot(vscode, scope.projectPath)) {
      throw new Error("Open this project folder as a trusted local workspace to run the workflow.");
    }
    const options = { identity, enabled };
    const task = board.tasks.find((t) => t.id === run?.taskId);
    if (action === "transfer") {
      options.engine = await vscode.window.showQuickPick(
        enabled.filter((id) => id !== run?.engine),
        {
          title: "Change assistant for this step · review and approve before sending",
        }
      );
      if (!options.engine) return;
    }
    if (action === "start") {
      const policy = await vscode.window.showQuickPick(
        [
          { label: "Review every step", gateAll: true, description: "Approve each start and each result" },
          { label: "Run the plan", description: "Stop at checkpoints, edits or errors" },
          {
            label: "Run with quota handoff",
            fallback: true,
            description: "Allow one alternate plan provider for eligible read-only steps",
          },
        ],
        { title: "Workflow permissions · " + scope.projectPath, ignoreFocusOut: true }
      );
      if (!policy) return;
      options.gateAll = policy.gateAll;
      options.fallback = policy.fallback;
      if (board.reviewLoop?.enabled || charter?.reviewLoop?.enabled) {
        const cfgRounds = Number.parseInt(board.reviewLoop?.maxRounds || charter?.reviewLoop?.maxRounds, 10);
        if (Number.isFinite(cfgRounds) && cfgRounds > 0) {
          options.maxReviewRounds = Math.min(8, cfgRounds);
        }
      }
    }
    if (action === "revise") {
      options.feedback = await vscode.window.showInputBox({
        title: "Request changes · this will wait for approval before rerunning",
      });
      if (!options.feedback?.trim()) return;
    }
    const buttons = {
      start: "Authorize plan",
      transfer: "Change assistant",
      discard: "Discard pending tasks",
      approve: "Approve step",
      accept: "Accept result and continue",
      retry: "Retry step",
      stop: "Stop workflow",
      pause: "Pause",
      revise: "Return for changes",
    };
    if (!Object.hasOwn(buttons, action)) throw new Error("Invalid workflow action");
    if (action !== "pause" && action !== "revise") {
      const detail = ["start", "discard"].includes(action)
        ? report(scope, board, charter)
        : [
            scope.projectPath,
            task?.goal || board.goal,
            "Actual provider · " + (options.engine || run?.engine),
            task && taskDetails(task),
            ...board.tasks.filter((t) => task?.dependsOn?.includes(t.id)).map(taskDetails),
            run?.pendingResult,
            run?.feedback,
            run?.error,
          ]
            .filter(Boolean)
            .join("\n\n");
      const info =
        action === "discard"
          ? "All unfinished tasks will be removed. Completed tasks, files and conversations will stay in place."
          : action === "stop"
            ? "No completed edits will be rolled back."
            : "Local CLIs can read project files. Task details and upstream results go to the selected providers. Model usage may incur costs." +
              (options.fallback ? " Quota handoff is enabled." : "") +
              (options.maxReviewRounds
                ? ` Auto review-fix loop (up to ${options.maxReviewRounds} rounds, final human release gate) is enabled.`
                : "") +
              (task?.permission === "workspace-write"
                ? " This step can edit files and run local commands in the Codex workspace sandbox."
                : "");
      const button = buttons[action];
      const agreed = await confirmAction(vscode, button, info, detail);
      if (agreed !== button) return;
      if (!["stop", "pause", "discard"].includes(action) && !trustedRoot(vscode, scope.projectPath)) {
        throw new Error("Workspace trust or project folder changed before running the workflow.");
      }
    }
    const result = await this.runner.decide(scope, board.version, action, options);
    if (action === "discard") return;
    const status = result.workflow;
    if (status.phase === "failed") vscode.window.showWarningMessage("Workflow paused · " + status.error);
    else if (["completed", "approval", "review"].includes(status.phase)) {
      vscode.window.setStatusBarMessage("Harness Hub · " + scope.projectName + " · Workflow " + status.phase, 8000);
    }
  }
}

// 长文本放在独立的只读输出通道内，不让平台模态框截去真实的交接内容。
async function confirmAction(vscode, button, info, detail) {
  if (detail.length < 1800)
    return vscode.window.showWarningMessage(button + "?", { modal: true, detail: info + "\n\n" + detail }, button);
  const channel = vscode.window.createOutputChannel("Harness Hub · Review");
  try {
    channel.appendLine(detail);
    channel.show(true);
    const choice = await vscode.window.showQuickPick(["Cancel", button], {
      title: info,
      placeHolder: "Review the read-only Output panel before choosing",
      ignoreFocusOut: true,
    });
    return choice;
  } finally {
    channel.dispose();
  }
}

module.exports = { WorkflowActions, taskDetails, trustedRoot, confirmAction, report, resolveAuthorizedLoopFeedback };
