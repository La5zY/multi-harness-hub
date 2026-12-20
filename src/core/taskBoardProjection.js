/**
 * Nexus 任务看板单一权威宿主投影（无 vscode 依赖，供 VS Code 扩展与 Orca 插件双端共用）
 * Authoritative host-side task board projection shared across VS Code and Orca hosts.
 */
"use strict";

const { createHash } = require("node:crypto");
const { hasLiveDispatch, resolveLoopFeedbackState } = require("./taskBoard");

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

// 为授权可读长文本施加合理体积上限：常规长反馈完整保留；超限时同时保留开头与结尾阻断段并提示打开完整日志
function boundAuthorizedText(raw, limit = MAX_CARD_DETAIL_CHARS) {
  const text = String(raw || "").trim();
  if (!text) return { text: "", truncated: false, totalChars: 0 };
  if (text.length <= limit) return { text, truncated: false, totalChars: text.length };
  const headLen = Math.floor(limit * 0.58);
  const tailLen = Math.max(1200, limit - headLen - 160);
  const omitted = Math.max(1, text.length - headLen - tailLen);
  const bounded =
    text.slice(0, headLen).trimEnd() +
    `\n\n\u2026 [${omitted} characters omitted \u2014 click "Open full text" below for complete output] \u2026\n\n` +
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
  const builderTask =
    loopEnabled && rawLoop.builderTaskId ? rawTasks.find((t) => t && t.id === rawLoop.builderTaskId) || null : null;
  const reviewerTask =
    loopEnabled && rawLoop.reviewerTaskId ? rawTasks.find((t) => t && t.id === rawLoop.reviewerTaskId) || null : null;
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
  const { revokedTask, authorizedLoopFeedback, isActiveRework, activeReworkFeedback } =
    resolveLoopFeedbackState(source);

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
  const nonFinalGate =
    projectedTasks.find((t) => t.status === "review_gate" && !(ctx.isFinalReleaseGate && t.id === reviewer?.id)) || null;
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
    const stoppedTask =
      (ctx.stoppedWfTask && byId.get(ctx.stoppedWfTask.id)) || projectedTasks.find((t) => t.status !== "done") || null;
    return makePrimaryBlocker("stopped", "STOPPED", stoppedTask, "Workflow stopped — run plan when ready to resume", {
      engineOverride: ctx.rawWorkflow?.engine || "",
    });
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
  if (
    ctx.loopEnabled &&
    ctx.effectiveLoopPhase === "awaiting_reviewer" &&
    builder?.status === "done" &&
    reviewer &&
    reviewer.status !== "done"
  ) {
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
      text: "Output is held until you inspect and decide in Nexus (Accept result / Request changes).",
    });
  }

  const detailDigest = details.length
    ? createHash("sha256").update(JSON.stringify(details)).digest("hex").slice(0, 12)
    : "";
  return {
    detailIdentity: [
      pt.cycleId || ctx.effectiveCycleId,
      pt.cardVersion || "",
      pt.title || "",
      pt.assignee || "",
      pt.artifactId || "",
      detailDigest,
    ].join("|"),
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
    const boundedSummary = canExposeResult
      ? boundAuthorizedText(task.resultSummary)
      : { text: "", truncated: false, totalChars: 0 };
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
      ...(boundedSummary.truncated
        ? { resultSummaryTruncated: true, resultSummaryTotalChars: boundedSummary.totalChars }
        : {}),
      ...(task.completedBy ? { completedBy: task.completedBy } : {}),
      cardVersion: task.cardVersion,
      dispatch: task.dispatch && {
        phase: task.dispatch.phase,
        canResolve: !hasLiveDispatch({ dispatch: task.dispatch }),
        ...(task.dispatch.error ? { error: String(task.dispatch.error).slice(0, 400) } : {}),
      },
    };
  });

  const boundedWfFeedback =
    !ctx.hasUnacceptedCliReview && ctx.cleanWfFeedback
      ? boundAuthorizedText(ctx.cleanWfFeedback)
      : { text: "", truncated: false, totalChars: 0 };
  const projectedWorkflow = ctx.rawWorkflow
    ? {
        phase: ctx.rawWorkflow.phase,
        taskId: ctx.rawWorkflow.taskId,
        engine: ctx.rawWorkflow.engine,
        ...(ctx.cleanWfError ? { error: ctx.cleanWfError.slice(0, 600) } : {}),
        ...(boundedWfFeedback.text ? { feedback: boundedWfFeedback.text } : {}),
        ...(boundedWfFeedback.truncated
          ? { feedbackTruncated: true, feedbackTotalChars: boundedWfFeedback.totalChars }
          : {}),
        ...(Number.isInteger(ctx.rawWorkflow.loopRound) ? { loopRound: ctx.rawWorkflow.loopRound } : {}),
        ...(Number.isInteger(ctx.rawWorkflow.maxReviewRounds)
          ? { maxReviewRounds: ctx.rawWorkflow.maxReviewRounds }
          : {}),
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

module.exports = {
  projectTaskBoardForNexus,
  boundAuthorizedText,
};
