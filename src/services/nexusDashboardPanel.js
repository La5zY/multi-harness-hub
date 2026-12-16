/**
 * 中央工作台面板控制器：当编辑区没有打开代码标签页时，自动展示「Nexus 多模型任务看板」与「每日 AI 情报」
 */
"use strict";

const { createHash } = require("node:crypto");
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
  listStudioArtifacts,
  getProjectTaskBoard,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
} = require("../core/studioArtifacts");
const {
  hasLiveDispatch,
  isBlockingVerdictSummary,
  isDeliveryGatedTask,
  resolveLoopFeedbackState,
  classifyTaskDeliveryReceipt,
} = require("../core/taskBoard");
const { readActiveRoomConfig } = require("../daemon/liveRoomDaemon");
const { readHubConfig, resolveActiveProjectWorkspaceFolder } = require("./workspaceBridge");
const { DEEP_READ_SESSION_TITLE, createPersistentSessionCoordinator } = require("../core/dedicatedChatSessions");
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
  readConsistentSquadSnapshot,
  computeUpstreamResultsDigest,
  buildRoleSummonsPrompt,
} = require("../core/collaborationCharter");
const { readDirectoryIdentity } = require("../core/projectFolderStore");

const NEXUS_HARNESS_SHORT = { antigravity: "AGY", codex: "Codex", claude: "Claude" };
const NEXUS_HARNESS_FULL = { antigravity: "Antigravity", codex: "Codex", claude: "Claude" };
const MAX_CARD_DETAIL_CHARS = 12000;
const MAX_HERO_SUMMARY_CHARS = 260;

// 提取首条非空行用于主屏紧凑摘要，并限制过长单行
function firstLineOf(text, maxLen = MAX_HERO_SUMMARY_CHARS) {
  const line =
    String(text || "")
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean) || "";
  if (!line || line.length <= maxLen) return line;
  return line.slice(0, maxLen - 1) + "\u2026";
}

// 为授权可读长文本施加合理体积上限：常规长反馈完整保留；超限时同时保留开头与结尾阻断段并明确提示使用 View plan
function boundAuthorizedText(raw, limit = MAX_CARD_DETAIL_CHARS) {
  const text = String(raw || "").trim();
  if (!text) return { text: "", truncated: false, totalChars: 0 };
  if (text.length <= limit) return { text, truncated: false, totalChars: text.length };
  const headLen = Math.floor(limit * 0.58);
  const tailLen = Math.max(1200, limit - headLen - 160);
  const omitted = Math.max(1, text.length - headLen - tailLen);
  const bounded =
    text.slice(0, headLen).trimEnd() +
    `\n\n\u2026 [${omitted} characters omitted \u2014 open "View plan" for full text] \u2026\n\n` +
    text.slice(text.length - tailLen).trimStart();
  return { text: bounded, truncated: true, totalChars: text.length };
}

// 格式化责任助手标签；仅在写入任务尚未完成且作为当前受控节点时附加 CLI Write Gate 标识
function formatNexusOwnerBadge(task, engineOverride = "") {
  const rawHarness = String(engineOverride || task?.assignee || "").trim().toLowerCase();
  const short = NEXUS_HARNESS_SHORT[rawHarness] || String(engineOverride || task?.assignee || "").trim();
  if (!short) return "";
  if (task && task.permission === "workspace-write" && task.status !== "done") {
    return `${short} \u00b7 CLI Write Gate`;
  }
  return short;
}

// 一次算出看板当前有效阶段、授权反馈、配额当前/历史语义与徽标，避免多处重复推断与未验收草稿泄漏
function computeProjectionContext(source) {
  const rawTasks = Array.isArray(source.tasks) ? source.tasks : [];
  const rawWorkflow = source.workflow && typeof source.workflow === "object" ? source.workflow : null;
  const rawLoop = source.reviewLoop && typeof source.reviewLoop === "object" ? source.reviewLoop : null;
  const activeWf = rawWorkflow && !["completed", "stopped"].includes(rawWorkflow.phase) ? rawWorkflow : null;
  const activeWfTask = activeWf?.taskId ? rawTasks.find((t) => t && t.id === activeWf.taskId) || null : null;
  const stoppedWfTask =
    rawWorkflow?.phase === "stopped" && rawWorkflow.taskId
      ? rawTasks.find((t) => t && t.id === rawWorkflow.taskId) || null
      : null;

  const loopEnabled = Boolean(rawLoop?.enabled);
  const builderTask = loopEnabled && rawLoop.builderTaskId ? rawTasks.find((t) => t && t.id === rawLoop.builderTaskId) || null : null;
  const reviewerTask = loopEnabled && rawLoop.reviewerTaskId ? rawTasks.find((t) => t && t.id === rawLoop.reviewerTaskId) || null : null;
  const explicitCycleId = String(
    source.cycleId || rawLoop?.cycleId || rawTasks.find((t) => t && t.cycleId)?.cycleId || ""
  ).trim();
  const effectiveCycleId =
    explicitCycleId ||
    (rawLoop?.builderTaskId ? `cycle-${rawLoop.builderTaskId}` : rawTasks[0]?.id ? `cycle-${rawTasks[0].id}` : "c0");

  const cleanWfError = String(rawWorkflow?.error || "").trim();
  const cleanWfFeedback = String(rawWorkflow?.feedback || "").trim();
  const hasUnacceptedCliReview = Boolean(activeWf && activeWf.phase === "review");
  const isStoppedWorkflow = rawWorkflow?.phase === "stopped";
  const {
    revokedTask,
    authorizedLoopFeedback,
    isActiveRework,
    activeReworkFeedback,
  } = resolveLoopFeedbackState(source);

  // 区分当前失败是否结构化额度耗尽与历史上曾触发过额度接力，避免接手方普通失败被旧事件覆盖为 QUOTA
  const runLog = Array.isArray(rawWorkflow?.log) ? rawWorkflow.log : [];
  const quotaLogEntries = runLog.filter(
    (entry) =>
      entry &&
      entry.action === "quota exhausted" &&
      (!rawWorkflow?.taskId || !entry.taskId || entry.taskId === rawWorkflow.taskId)
  );
  const isCurrentQuotaFailure = Boolean(
    activeWf &&
      (activeWf.quota === true ||
        cleanWfError === "Provider quota exhausted" ||
        /^provider quota exhausted\b/i.test(cleanWfError))
  );
  const quotaFallbackEnabled = Boolean(rawWorkflow?.fallback);
  const quotaHandoffOccurred = Boolean(
    quotaLogEntries.length > 0 &&
      rawWorkflow?.engine &&
      (quotaLogEntries.some((entry) => entry.engine && entry.engine !== rawWorkflow.engine) ||
        Boolean(activeWfTask && rawWorkflow.engine !== activeWfTask.assignee))
  );

  const reviewerHasUnacceptedCliOutput = Boolean(
    hasUnacceptedCliReview && loopEnabled && activeWf.taskId && activeWf.taskId === rawLoop.reviewerTaskId
  );
  // 新交付合法待签（reviewerTask 处于已授权 review_gate）优先于历史 stopped 记录；已停止的未审 CLI 草稿在停止时已撤去 review_gate
  const isMcpApprovedReleaseGate = Boolean(
    loopEnabled &&
      rawLoop.phase === "awaiting_release_gate" &&
      !hasUnacceptedCliReview &&
      reviewerTask?.status === "review_gate" &&
      Boolean(
        authorizedLoopFeedback ||
          (!activeWf?.pendingResult && !isStoppedWorkflow && String(reviewerTask.resultSummary || "").trim())
      )
  );
  const isFinalReleaseGate = Boolean(
    loopEnabled &&
      rawLoop.phase === "awaiting_release_gate" &&
      reviewerTask?.status === "review_gate" &&
      (isMcpApprovedReleaseGate || reviewerHasUnacceptedCliOutput)
  );

  const boundedReworkFeedback = boundAuthorizedText(activeReworkFeedback);
  const boundedLoopFeedback = boundAuthorizedText(authorizedLoopFeedback);

  // 统一有效闭环阶段与标题徽标，确保主卡与顶栏状态永远一致
  let effectiveLoopPhase = "";
  let loopBadge = "";
  if (loopEnabled) {
    const rNum = Number(rawLoop.round) || Number(rawWorkflow?.loopRound) || 1;
    const rMax = Number(rawLoop.maxRounds) || Number(rawWorkflow?.maxReviewRounds) || 3;
    if (rawLoop.phase === "circuit_broken" && (reviewerTask?.status === "review_gate" || !isStoppedWorkflow)) {
      effectiveLoopPhase = "circuit_broken";
      loopBadge = `Circuit Broken R${rNum}/${rMax}`;
    } else if (isFinalReleaseGate) {
      effectiveLoopPhase = "awaiting_release_gate";
      loopBadge = `Release Gate R${rNum}/${rMax}`;
    } else if (rawLoop.phase === "released" && !revokedTask) {
      effectiveLoopPhase = "released";
      loopBadge = `Released R${rNum}/${rMax}`;
    } else if (isStoppedWorkflow && !isActiveRework && !revokedTask) {
      effectiveLoopPhase = "stopped";
      loopBadge = `Stopped R${rNum}/${rMax}`;
    } else {
      effectiveLoopPhase = rawLoop.phase === "awaiting_release_gate" ? "awaiting_reviewer" : rawLoop.phase;
      loopBadge = `R${rNum}/${rMax}`;
    }
  }

  return {
    rawTasks,
    rawWorkflow,
    rawLoop,
    activeWf,
    activeWfTask,
    stoppedWfTask,
    loopEnabled,
    builderTask,
    reviewerTask,
    effectiveCycleId,
    cleanWfError,
    cleanWfFeedback,
    hasUnacceptedCliReview,
    isStoppedWorkflow,
    reviewerHasUnacceptedCliOutput,
    isMcpApprovedReleaseGate,
    isFinalReleaseGate,
    isCurrentQuotaFailure,
    quotaFallbackEnabled,
    quotaHandoffOccurred,
    revokedTask,
    isActiveRework,
    boundedReworkFeedback,
    boundedLoopFeedback,
    effectiveLoopPhase,
    loopBadge,
  };
}

// 构造精简统一的主屏状态横幅对象，仅输出前端真实消费的字段
function makePrimaryBlocker(kind, kicker, task, summary, extra = {}) {
  const { engineOverride = "", boundedDetail = null, ...rest } = extra;
  return {
    kind,
    kicker,
    taskId: task?.id || "",
    ownerLabel: formatNexusOwnerBadge(task, engineOverride),
    artifactId: extra.artifactId !== undefined ? extra.artifactId : task?.artifactId || "",
    summary,
    detail: boundedDetail ? boundedDetail.text : extra.detail || "",
    ...(boundedDetail?.truncated ? { detailTruncated: true, totalDetailChars: boundedDetail.totalChars } : {}),
    permission: task?.permission || "",
    ...rest,
  };
}

// 按权威优先级生成单一主屏状态（覆盖未确认、熔断、额度/暂停/失败、终审放行、步骤验收、制品重验、返工、审批、已停止、运行中、待审/重审）
function buildPrimaryBlocker(ctx, projectedTasks) {
  const byId = new Map(projectedTasks.map((t) => [t.id, t]));
  const activeTask = ctx.activeWf?.taskId ? byId.get(ctx.activeWf.taskId) || null : null;
  const builder = ctx.builderTask ? byId.get(ctx.builderTask.id) || null : null;
  const reviewer = ctx.reviewerTask ? byId.get(ctx.reviewerTask.id) || null : null;
  const unconfirmed = projectedTasks.find((t) => t.dispatch && t.dispatch.canResolve !== false) || null;
  if (unconfirmed) {
    return makePrimaryBlocker(
      "unconfirmed",
      "UNCONFIRMED",
      unconfirmed,
      firstLineOf(unconfirmed.dispatch?.error) || "Unconfirmed delivery — check target chat before retrying",
      { detail: unconfirmed.dispatch?.error || "" }
    );
  }
  if (ctx.loopEnabled && ctx.effectiveLoopPhase === "circuit_broken") {
    const owner = activeTask || reviewer || builder;
    const bounded = ctx.reviewerHasUnacceptedCliOutput
      ? { text: "", truncated: false, totalChars: 0 }
      : boundAuthorizedText([ctx.cleanWfError, ctx.boundedLoopFeedback.text].filter(Boolean).join("\n\n"));
    const summary = ctx.reviewerHasUnacceptedCliOutput
      ? "Max review rounds reached — inspect result in Nexus before deciding"
      : firstLineOf(ctx.boundedLoopFeedback.text || ctx.cleanWfError) ||
        `Review loop reached max rounds (${ctx.rawLoop.round}/${ctx.rawLoop.maxRounds}) — human decision required`;
    return makePrimaryBlocker("circuit_broken", "CIRCUIT BROKEN", owner, summary, { boundedDetail: bounded });
  }
  if (ctx.activeWf && ["paused", "failed"].includes(ctx.activeWf.phase)) {
    const bounded = boundAuthorizedText(
      [ctx.cleanWfError, ctx.isActiveRework ? ctx.boundedReworkFeedback.text : ""].filter(Boolean).join("\n\n")
    );
    const engineOverride = ctx.activeWf.engine;
    if (ctx.isCurrentQuotaFailure) {
      return makePrimaryBlocker("quota", "QUOTA", activeTask, firstLineOf(ctx.cleanWfError) || "Provider quota exhausted", {
        engineOverride,
        boundedDetail: bounded,
        quotaFallbackEnabled: ctx.quotaFallbackEnabled,
        quotaHandoffOccurred: ctx.quotaHandoffOccurred,
      });
    }
    if (ctx.activeWf.phase === "paused") {
      return makePrimaryBlocker(
        "paused",
        "PAUSED",
        activeTask,
        firstLineOf(ctx.cleanWfError || ctx.boundedReworkFeedback.text) || "Workflow paused — review before resuming",
        { engineOverride, boundedDetail: bounded }
      );
    }
    return makePrimaryBlocker(
      "failed",
      "BLOCKED",
      activeTask,
      firstLineOf(ctx.cleanWfError) || "Workflow interrupted — review before retrying",
      {
        engineOverride,
        boundedDetail: bounded,
        ...(ctx.quotaHandoffOccurred ? { quotaHandoffOccurred: true } : {}),
      }
    );
  }
  if (ctx.isFinalReleaseGate) {
    const approvedVerdict = ctx.reviewerHasUnacceptedCliOutput
      ? { text: "", truncated: false, totalChars: 0 }
      : boundAuthorizedText(reviewer?.resultSummary || ctx.boundedLoopFeedback.text);
    const summary = ctx.reviewerHasUnacceptedCliOutput
      ? "Reviewer finished — inspect result in Nexus before final sign-off"
      : firstLineOf(approvedVerdict.text) || "Review passed — awaiting your final release sign-off";
    return makePrimaryBlocker("release_gate", "RELEASE GATE", reviewer, summary, { boundedDetail: approvedVerdict });
  }
  const nonFinalGate = projectedTasks.find(
    (t) => t.status === "review_gate" && !(ctx.isFinalReleaseGate && t.id === reviewer?.id)
  ) || null;
  if (ctx.hasUnacceptedCliReview || nonFinalGate) {
    const gateTask = activeTask || nonFinalGate;
    return makePrimaryBlocker(
      "step_review",
      "STEP REVIEW",
      gateTask,
      "Step completed — inspect result in Nexus before continuing",
      { engineOverride: ctx.activeWf?.engine || "" }
    );
  }
  if (ctx.revokedTask && (!ctx.activeWf || ctx.activeWf.phase === "approval")) {
    const revTask = byId.get(ctx.revokedTask.id) || activeTask;
    return makePrimaryBlocker(
      "reapproval",
      "RE-VERIFY",
      revTask,
      "Deliverable changed after prior approval — re-run and re-verify required",
      {
        artifactId: revTask?.artifactId || ctx.revokedTask.revokedArtifactId || "",
        ...(ctx.activeWf?.phase === "approval" ? { requiresApproval: true, engineOverride: ctx.activeWf.engine } : {}),
      }
    );
  }
  if (ctx.activeWf?.phase === "approval" && ctx.isActiveRework) {
    const target = activeTask || builder;
    return makePrimaryBlocker(
      "rework_approval",
      "REWORK",
      target,
      firstLineOf(ctx.boundedReworkFeedback.text) || "Rework requested — review step before continuing",
      { engineOverride: ctx.activeWf.engine, boundedDetail: ctx.boundedReworkFeedback, requiresApproval: true }
    );
  }
  if (ctx.isActiveRework) {
    const target = builder || activeTask;
    return makePrimaryBlocker(
      "rework",
      "REWORK",
      target,
      firstLineOf(ctx.boundedReworkFeedback.text) || "Rework requested — Builder update required",
      { boundedDetail: ctx.boundedReworkFeedback }
    );
  }
  if (ctx.activeWf?.phase === "approval") {
    const isWrite = activeTask?.permission === "workspace-write";
    return makePrimaryBlocker(
      "approval",
      isWrite ? "WRITE GATE" : "APPROVAL",
      activeTask,
      isWrite ? "Awaiting write permission approval before executing" : "Awaiting checkpoint approval before continuing",
      { engineOverride: ctx.activeWf.engine, requiresApproval: true }
    );
  }
  if (ctx.isStoppedWorkflow && projectedTasks.some((t) => t.status !== "done")) {
    const stoppedTask = (ctx.stoppedWfTask && byId.get(ctx.stoppedWfTask.id)) || projectedTasks.find((t) => t.status !== "done") || null;
    return makePrimaryBlocker(
      "stopped",
      "STOPPED",
      stoppedTask,
      "Workflow stopped — run plan when ready to resume",
      { engineOverride: ctx.rawWorkflow?.engine || "" }
    );
  }
  const liveSending = projectedTasks.find((t) => t.dispatch && t.dispatch.canResolve === false) || null;
  const inProgress = projectedTasks.find((t) => t.status === "in_progress") || null;
  if (ctx.activeWf?.phase === "running" || inProgress || liveSending) {
    const runTask = activeTask || inProgress || liveSending;
    const summary = ctx.quotaHandoffOccurred
      ? `Switched to ${NEXUS_HARNESS_SHORT[ctx.activeWf.engine] || ctx.activeWf.engine} after quota limit`
      : runTask?.title
        ? `In progress: ${runTask.title}`
        : "Workflow step in progress";
    return makePrimaryBlocker("running", "RUNNING", runTask, summary, {
      engineOverride: ctx.activeWf?.engine || "",
      ...(ctx.quotaHandoffOccurred ? { quotaHandoffOccurred: true } : {}),
    });
  }
  if (ctx.loopEnabled && ctx.effectiveLoopPhase === "awaiting_reviewer" && builder?.status === "done" && reviewer && reviewer.status !== "done") {
    const isReReview = Number(ctx.rawLoop.round) > 1;
    return makePrimaryBlocker(
      isReReview ? "re_review" : "awaiting_review",
      isReReview ? "RE-REVIEW" : "AWAITING REVIEW",
      reviewer,
      isReReview ? "Builder resubmitted fixes — awaiting Reviewer re-audit" : "Builder submitted — awaiting Reviewer audit"
    );
  }
  return null;
}

// 为单张任务卡生成权威展示数据与对象版本感知的身份键（同周期他卡变化保持不变，同名换件或内容变更立即更新）
function buildTaskCardDisplay(pt, ctx, primaryBlocker, charterRoles) {
  const matchedRole =
    charterRoles.find((r) => (pt.role && r.id === pt.role) || (!pt.role && r.harness === pt.assignee)) || null;
  const isCurrentRunStep = Boolean(ctx.activeWf && ctx.activeWf.taskId === pt.id);
  const isReworkTarget = Boolean(
    ctx.isActiveRework && (pt.id === primaryBlocker?.taskId || pt.id === ctx.builderTask?.id)
  );
  const cardErrorText =
    (pt.dispatch?.error ? String(pt.dispatch.error).trim() : "") ||
    (isCurrentRunStep && ctx.cleanWfError ? ctx.cleanWfError : "");
  const cardResultText = String(pt.resultSummary || "").trim();
  const cardRoleNote = String(matchedRole?.responsibilities || "").trim();

  const candidateSummary = isReworkTarget
    ? firstLineOf(ctx.boundedReworkFeedback.text)
    : cardErrorText
      ? firstLineOf(cardErrorText)
      : cardResultText
        ? firstLineOf(cardResultText)
        : pt.status === "review_gate"
          ? "Awaiting review decision in Nexus."
          : "";
  const duplicatesHero = Boolean(
    primaryBlocker && primaryBlocker.taskId === pt.id && candidateSummary && candidateSummary === primaryBlocker.summary
  );
  const inlineSummary = duplicatesHero ? "" : candidateSummary;

  const details = [];
  if (isReworkTarget && ctx.boundedReworkFeedback.text) {
    details.push({
      label: "Feedback",
      text: ctx.boundedReworkFeedback.text,
      ...(ctx.boundedReworkFeedback.truncated
        ? { truncated: true, totalChars: ctx.boundedReworkFeedback.totalChars }
        : {}),
    });
  }
  if (cardErrorText && cardErrorText !== ctx.boundedReworkFeedback.text) {
    details.push({ label: "Blocker", text: cardErrorText });
  }
  if (cardResultText && (cardResultText.length > 90 || cardResultText.includes("\n") || isReworkTarget || duplicatesHero)) {
    details.push({
      label: ctx.isMcpApprovedReleaseGate && pt.id === ctx.reviewerTask?.id ? "Review verdict" : "Summary",
      text: cardResultText,
      ...(pt.resultSummaryTruncated ? { truncated: true, totalChars: pt.resultSummaryTotalChars } : {}),
    });
  }
  if (cardRoleNote && cardRoleNote !== inlineSummary) {
    details.push({ label: "Role scope", text: cardRoleNote });
  }
  if (pt.checkpointRequired && pt.status === "proposed") {
    const fullHarness = NEXUS_HARNESS_FULL[pt.assignee] || pt.assignee;
    details.push({
      label: "Approval gate",
      text:
        pt.permission === "workspace-write"
          ? `Requires explicit human approval before ${fullHarness} can edit workspace files.`
          : "Requires explicit human checkpoint approval before execution.",
    });
  }
  if (pt.status === "review_gate" && !cardResultText) {
    details.push({
      label: "Review gate",
      text: "Output is held until you inspect and decide in Nexus (Accept result / Request changes or View plan).",
    });
  }

  const detailDigest = details.length
    ? createHash("sha256").update(JSON.stringify(details)).digest("hex").slice(0, 12)
    : "";
  return {
    detailIdentity: [pt.cycleId || ctx.effectiveCycleId, pt.cardVersion || "", pt.title || "", pt.assignee || "", pt.artifactId || "", detailDigest].join("|"),
    isReworkTarget,
    ...(inlineSummary ? { inlineSummary } : {}),
    ...(details.length > 0 ? { toggleLabel: isReworkTarget ? "View feedback" : "Details", details } : {}),
  };
}

// 单一权威宿主投影入口：串联上下文解析、草稿隔离、主屏横幅与卡内显示数据
function projectTaskBoardForNexus(rawBoard, { charter = null } = {}) {
  const source = rawBoard && typeof rawBoard === "object" ? rawBoard : {};
  const ctx = computeProjectionContext(source);

  const projectedTasks = ctx.rawTasks.map((task) => {
    const canExposeResult = Boolean(
      task.resultSummary &&
        (task.status === "done" ||
          (!task.checkpointRequired && task.status !== "review_gate") ||
          (ctx.isMcpApprovedReleaseGate && task.id === ctx.reviewerTask?.id))
    );
    const boundedSummary = canExposeResult ? boundAuthorizedText(task.resultSummary) : { text: "", truncated: false, totalChars: 0 };
    return {
      id: task.id,
      title: task.title,
      ...(task.role ? { role: task.role } : {}),
      ...(task.roleTitle ? { roleTitle: task.roleTitle } : {}),
      assignee: task.assignee,
      ...(task.targetSessionId ? { targetSessionId: task.targetSessionId } : {}),
      ...(task.targetSessionTitle ? { targetSessionTitle: task.targetSessionTitle } : {}),
      status: task.status,
      permission: task.permission,
      dependsOn: task.dependsOn,
      checkpointRequired: task.checkpointRequired,
      ...(task.artifactId ? { artifactId: task.artifactId } : {}),
      ...(task.cycleId ? { cycleId: task.cycleId } : {}),
      ...(boundedSummary.text ? { resultSummary: boundedSummary.text } : {}),
      ...(boundedSummary.truncated ? { resultSummaryTruncated: true, resultSummaryTotalChars: boundedSummary.totalChars } : {}),
      ...(task.completedBy ? { completedBy: task.completedBy } : {}),
      cardVersion: task.cardVersion,
      dispatch: task.dispatch && {
        phase: task.dispatch.phase,
        canResolve: !hasLiveDispatch({ dispatch: task.dispatch }),
        ...(task.dispatch.error ? { error: String(task.dispatch.error).slice(0, 400) } : {}),
      },
    };
  });

  const boundedWfFeedback = !ctx.hasUnacceptedCliReview && ctx.cleanWfFeedback ? boundAuthorizedText(ctx.cleanWfFeedback) : { text: "", truncated: false, totalChars: 0 };
  const projectedWorkflow = ctx.rawWorkflow
    ? {
        phase: ctx.rawWorkflow.phase,
        taskId: ctx.rawWorkflow.taskId,
        engine: ctx.rawWorkflow.engine,
        ...(ctx.cleanWfError ? { error: ctx.cleanWfError.slice(0, 600) } : {}),
        ...(boundedWfFeedback.text ? { feedback: boundedWfFeedback.text } : {}),
        ...(boundedWfFeedback.truncated ? { feedbackTruncated: true, feedbackTotalChars: boundedWfFeedback.totalChars } : {}),
        ...(Number.isInteger(ctx.rawWorkflow.loopRound) ? { loopRound: ctx.rawWorkflow.loopRound } : {}),
        ...(Number.isInteger(ctx.rawWorkflow.maxReviewRounds) ? { maxReviewRounds: ctx.rawWorkflow.maxReviewRounds } : {}),
        ...(ctx.quotaFallbackEnabled ? { quotaFallbackEnabled: true } : {}),
        ...(ctx.quotaHandoffOccurred ? { quotaHandoffOccurred: true } : {}),
      }
    : null;

  const projectedLoop = ctx.rawLoop
    ? {
        enabled: ctx.loopEnabled,
        ...(ctx.rawLoop.cycleId ? { cycleId: ctx.rawLoop.cycleId } : {}),
        round: ctx.rawLoop.round,
        maxRounds: ctx.rawLoop.maxRounds,
        builderRoleId: ctx.rawLoop.builderRoleId,
        reviewerRoleId: ctx.rawLoop.reviewerRoleId,
        ...(ctx.rawLoop.builderTaskId ? { builderTaskId: ctx.rawLoop.builderTaskId } : {}),
        ...(ctx.rawLoop.reviewerTaskId ? { reviewerTaskId: ctx.rawLoop.reviewerTaskId } : {}),
        phase: ctx.effectiveLoopPhase || ctx.rawLoop.phase,
        releaseGate: ctx.rawLoop.releaseGate,
        ...(ctx.rawLoop.lastVerdict && ctx.boundedLoopFeedback.text ? { lastVerdict: ctx.rawLoop.lastVerdict } : {}),
        ...(ctx.boundedLoopFeedback.text ? { lastReviewFeedback: ctx.boundedLoopFeedback.text } : {}),
        ...(ctx.boundedLoopFeedback.truncated
          ? { lastReviewFeedbackTruncated: true, lastReviewFeedbackTotalChars: ctx.boundedLoopFeedback.totalChars }
          : {}),
      }
    : null;

  const primaryBlocker = buildPrimaryBlocker(ctx, projectedTasks);
  const charterRoles = Array.isArray(charter?.roles) ? charter.roles : [];
  for (const pt of projectedTasks) {
    pt.cardDisplay = buildTaskCardDisplay(pt, ctx, primaryBlocker, charterRoles);
  }

  return {
    ...source,
    cycleId: ctx.effectiveCycleId,
    ...(ctx.loopBadge ? { loopBadge: ctx.loopBadge } : {}),
    tasks: projectedTasks,
    ...(projectedWorkflow ? { workflow: projectedWorkflow } : {}),
    ...(projectedLoop ? { reviewLoop: projectedLoop } : {}),
    primaryBlocker,
  };
}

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

  // 统一处理内联编队动作结果回推，消除五处重复 postMessage/catch/finally 模板
  async _runInlineSquadCommand(action, msg, runner, notifySessions = false) {
    const { projectId, projectPath, projectName } = this._taskScope;
    const clientActionId = String(msg.clientActionId || "");
    try {
      const out = await runner({ projectId, projectPath, projectName });
      if (notifySessions && this._onSessionsChanged) this._onSessionsChanged();
      this._panel?.webview.postMessage({
        type: "squadActionResult",
        action,
        ok: true,
        projectId,
        projectPath,
        projectName,
        clientActionId,
        ...(out?.charterRevision !== undefined ? { charterRevision: out.charterRevision } : {}),
        ...(out?.boardVersion !== undefined ? { boardVersion: out.boardVersion } : {}),
      });
    } catch (err) {
      const message = String(err?.message || err);
      vscode.window.showWarningMessage(message);
      this._panel?.webview.postMessage({
        type: "squadActionResult",
        action,
        ok: false,
        error: message,
        projectId,
        projectPath,
        projectName,
        clientActionId,
      });
    } finally {
      this.pushNexusState(true);
    }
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
      "cycleDagTaskStatus",
      "setDagTaskStatus",
      "dispatchDagTask",
      "resolveTaskDispatch",
      "summonSquadInline",
      "saveCharterInline",
      "clearCharterInline",
      "savePresetInline",
      "deletePresetInline",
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

      case "openOmniSearch":
        await vscode.commands.executeCommand("harnessHub.omniSearch");
        break;

      case "workflowAction": {
        const { projectId, projectPath, projectName } = this._taskScope;
        try { await this._workflows.handle({ projectId, projectPath, projectName }, msg); }
        finally { this.pushNexusState(true); }
        break;
      }
      case "summonSquadInline":
        await this._runInlineSquadCommand("summonSquadInline", msg, (s) => this._workflows.summonSquadInline(s, msg), true);
        break;
      case "saveCharterInline":
        await this._runInlineSquadCommand("saveCharterInline", msg, (s) => this._workflows.saveCharterInline(s, msg), true);
        break;
      case "clearCharterInline":
        await this._runInlineSquadCommand("clearCharterInline", msg, (s) => this._workflows.clearCharterInline(s, msg));
        break;
      case "savePresetInline":
        await this._runInlineSquadCommand("savePresetInline", msg, (s) => {
          this._workflows.savePresetInline(s, msg);
        });
        break;
      case "deletePresetInline":
        await this._runInlineSquadCommand("deletePresetInline", msg, (s) => {
          this._workflows.deletePresetInline(s, msg);
        });
        break;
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
