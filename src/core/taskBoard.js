// 任务看板的唯一写入入口。手动派单、MCP 和已授权的工作流共用同一份图和跨窗口锁。
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { HOME } = require("./workspacePaths");
const { cleanTitle } = require("./sessionRecords");
const { resolveProjectBucketDir } = require("./gitWorkspace");
const { atomicWriteTextSync, withFileLockSync, isFileLockHeldInProcess, readJsonStore } = require("./fileStore");
const { recordHandoff } = require("./handoffRouting");

// 始终在持有 tasksFile 锁的前提下恢复上次双文件提交中途进程中断遗留的事务日志；若调用时尚未持锁且桶目录存在则先拿锁再核验，绝不破坏在途写事务
function recoverPendingSquadCommit(bucketDir) {
  if (!bucketDir || !fs.existsSync(bucketDir)) return;
  const tasksFile = path.join(bucketDir, "tasks.json");
  if (!isFileLockHeldInProcess(tasksFile)) {
    return withFileLockSync(tasksFile, () => recoverPendingSquadCommit(bucketDir));
  }
  const pendingFile = path.join(bucketDir, "squad-commit.pending.json");
  const fallbackReceiptFile = path.join(bucketDir, "squad-receipt-fallback.json");
  const charterFile = path.join(bucketDir, "charter.json");
  const grantFile = path.join(bucketDir, "loop-prompt-version.json");
  if (fs.existsSync(pendingFile)) {
    const journal = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
    const curTasksText = fs.existsSync(tasksFile) ? fs.readFileSync(tasksFile, "utf8") : null;
    if (journal && typeof journal.targetTasksText === "string" && curTasksText === journal.targetTasksText) {
      if (typeof journal.targetGrantText === "string") {
        atomicWriteTextSync(grantFile, journal.targetGrantText, { defaultMode: 0o600 });
      }
      if (typeof journal.targetCharterText === "string") {
        atomicWriteTextSync(charterFile, journal.targetCharterText, { defaultMode: 0o600 });
      }
    } else if (
      journal &&
      journal.commitDeliveredReceipt === true &&
      typeof journal.targetTasksText === "string" &&
      typeof journal.previousTasksText === "string" &&
      curTasksText === journal.previousTasksText
    ) {
      // 已真实发出的回执在主看板与 uncertain 双写均失败后通过事务日志完整前滚，避免丢失真实收件会话 ID
      atomicWriteTextSync(tasksFile, journal.targetTasksText, { defaultMode: 0o600 });
      if (typeof journal.targetGrantText === "string") {
        atomicWriteTextSync(grantFile, journal.targetGrantText, { defaultMode: 0o600 });
      }
      if (typeof journal.targetCharterText === "string") {
        atomicWriteTextSync(charterFile, journal.targetCharterText, { defaultMode: 0o600 });
      }
    } else {
      if (journal && typeof journal.hadCharterFile === "boolean") {
        if (journal.hadCharterFile && typeof journal.previousCharterText === "string") {
          atomicWriteTextSync(charterFile, journal.previousCharterText, { defaultMode: 0o600 });
        } else {
          fs.rmSync(charterFile, { force: true });
        }
      }
      if (journal && typeof journal.hadGrantFile === "boolean") {
        if (journal.hadGrantFile && typeof journal.previousGrantText === "string") {
          atomicWriteTextSync(grantFile, journal.previousGrantText, { defaultMode: 0o600 });
        } else {
          fs.rmSync(grantFile, { force: true });
        }
      }
    }
    fs.rmSync(pendingFile, { force: true });
  }
  if (fs.existsSync(fallbackReceiptFile)) {
    try {
      const receipts = _readFallbackUncertainReceipts(fallbackReceiptFile);
      if (!receipts.length) {
        fs.rmSync(fallbackReceiptFile, { force: true });
      } else if (fs.existsSync(tasksFile)) {
        const curBoard = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
        let boardMutated = false;
        if (Array.isArray(curBoard?.tasks)) {
          for (const receipt of receipts) {
            const tIdx = curBoard.tasks.findIndex(
              (t) =>
                t &&
                t.id === receipt.taskId &&
                t.dispatch &&
                t.dispatch.token === receipt.token &&
                (t.dispatch.state === "sending" ||
                  t.dispatch.phase === "pending" ||
                  t.dispatch.phase === "sending" ||
                  (!t.dispatch.sessionId && Boolean(receipt.sessionId)))
            );
            if (tIdx >= 0) {
              curBoard.tasks[tIdx] = {
                ...curBoard.tasks[tIdx],
                dispatch: {
                  ...curBoard.tasks[tIdx].dispatch,
                  state: "uncertain",
                  phase: receipt.phase || "uncertain",
                  updatedAt: Number(receipt.updatedAt) || Date.now(),
                  ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
                },
              };
              boardMutated = true;
            }
          }
        }
        if (boardMutated) {
          atomicWriteTextSync(tasksFile, JSON.stringify(curBoard, null, 2) + "\n", { defaultMode: 0o600 });
        }
        fs.rmSync(fallbackReceiptFile, { force: true });
      }
    } catch {}
  }
}

// 读取紧急待核对回执兜底文件，兼容旧版单条对象（version: 1）与多任务并发列表（version: 2）
function _readFallbackUncertainReceipts(fallbackReceiptFile) {
  if (!fallbackReceiptFile || !fs.existsSync(fallbackReceiptFile)) return [];
  const parsed = JSON.parse(fs.readFileSync(fallbackReceiptFile, "utf8"));
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.receipts)
      ? parsed.receipts
      : parsed && typeof parsed === "object" && parsed.taskId && parsed.token
        ? [parsed]
        : [];
  const byKey = new Map();
  for (const item of rawList) {
    const taskId = String(item?.taskId || "").trim();
    const token = String(item?.token || "").trim();
    if (!taskId || !token) continue;
    const key = `${taskId}\0${token}`;
    const prev = byKey.get(key);
    const sessionId = String(item?.sessionId || prev?.sessionId || "").trim();
    const phase = String(item?.phase || prev?.phase || "uncertain").trim() || "uncertain";
    const updatedAt = Math.max(Number(item?.updatedAt) || 0, Number(prev?.updatedAt) || 0) || Date.now();
    byKey.set(key, { taskId, token, sessionId, phase, updatedAt });
  }
  return [...byKey.values()];
}

// 读取任务关联 Studio 制品的实时内容哈希（覆盖元数据 JSON 与导出文件字节；非 Studio 外部标识返回空串）
function resolveTaskArtifactContentDigest(artifactId, bucket) {
  const rawId = String(artifactId || "").trim();
  if (!rawId || !bucket?.studioDir) return "";
  const cleanId = rawId.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleanId) return "";
  const metaFile = path.join(bucket.studioDir, `${cleanId}.json`);
  if (!fs.existsSync(metaFile)) return "";
  try {
    const rawJson = fs.readFileSync(metaFile, "utf8");
    const hash = createHash("sha256").update("studio-meta:").update(rawJson);
    try {
      const parsed = JSON.parse(rawJson);
      if (typeof parsed?.exportPath === "string" && parsed.exportPath && fs.existsSync(parsed.exportPath)) {
        hash.update("|studio-export:").update(fs.readFileSync(parsed.exportPath));
      }
    } catch {}
    return hash.digest("hex").slice(0, 24);
  } catch {
    return "unreadable-studio-artifact";
  }
}

// 统一的闭环阶段转换规则：集中管理 Builder 交付、打回返工、等待重审、待人签放行、熔断、人签放行、人工重开与失效撤回的状态/时间戳/清理语义
function applyReviewLoopTransition(loop, event, payload = {}) {
  if (!loop || typeof loop !== "object") return loop;
  const now = Number.isFinite(payload.now) ? payload.now : Date.now();
  const next = { ...loop };
  if (payload.round !== undefined) next.round = payload.round;

  const appendHistory = (entry) => {
    if (!entry) return;
    const prevHist = Array.isArray(next.history) ? next.history : [];
    next.history = [...prevHist.slice(-23), entry];
  };
  const revokeApprovalFeedback = () => {
    next.lastReviewFeedback = "";
    next.lastVerdict = "revoked_by_change";
    delete next.lastFeedbackUnaccepted;
  };
  const clearApprovalVerdictIfStale = () => {
    const prevHist = Array.isArray(loop.history) ? loop.history : [];
    const lastHist = prevHist.length ? prevHist[prevHist.length - 1] : null;
    if (
      loop.lastVerdict === "approved" ||
      lastHist?.verdict === "approved" ||
      ["awaiting_release_gate", "released"].includes(loop.phase)
    ) {
      revokeApprovalFeedback();
      return true;
    }
    return false;
  };
  const applyReviewFeedback = (acceptedVerdict) => {
    if (payload.summary !== undefined) next.lastReviewFeedback = payload.summary;
    if (payload.reportPath !== undefined) next.lastReportPath = payload.reportPath;
    if (payload.unaccepted) {
      next.lastFeedbackUnaccepted = true;
    } else {
      delete next.lastFeedbackUnaccepted;
      if (acceptedVerdict) next.lastVerdict = acceptedVerdict;
      appendHistory(payload.historyEntry);
    }
  };
  const finalizePhase = (phase, { stampReleased = false, stampCircuit = false, updatedAt = now } = {}) => {
    next.phase = phase;
    if (phase === "released") {
      delete next.circuitBrokenAt;
      if (stampReleased) next.releasedAt = now;
    } else if (phase === "circuit_broken") {
      delete next.releasedAt;
      if (stampCircuit) next.circuitBrokenAt = now;
    } else {
      delete next.releasedAt;
      delete next.circuitBrokenAt;
    }
    next.updatedAt = updatedAt;
    return next;
  };

  if (event === "builder_submitted") {
    delete next.lastFeedbackUnaccepted;
    if (payload.incrementDeliverySeq) next.deliverySeq = Number(next.deliverySeq || 0) + 1;
    if (payload.summary !== undefined) next.lastBuilderSummary = payload.summary;
    if (payload.artifactId !== undefined) next.lastBuilderArtifactId = String(payload.artifactId || "");
    appendHistory(payload.historyEntry);
    return finalizePhase("awaiting_reviewer");
  }

  if (event === "request_changes") {
    if (payload.nextRound !== undefined) next.round = payload.nextRound;
    applyReviewFeedback("request_changes");
    return finalizePhase("awaiting_builder");
  }

  if (event === "await_release_gate") {
    applyReviewFeedback("approved");
    return finalizePhase("awaiting_release_gate");
  }

  if (event === "circuit_break") {
    applyReviewFeedback("circuit_broken");
    return finalizePhase("circuit_broken", { stampCircuit: true });
  }

  if (event === "await_re_review") {
    if (payload.unaccepted) {
      applyReviewFeedback("");
    } else if (payload.revokeApprovalFeedback) {
      revokeApprovalFeedback();
    }
    return finalizePhase("awaiting_reviewer");
  }

  if (event === "human_release") {
    delete next.lastFeedbackUnaccepted;
    if (payload.verdict !== undefined) next.lastVerdict = payload.verdict;
    if (payload.summary !== undefined) next.lastReviewFeedback = payload.summary;
    return finalizePhase("released", { stampReleased: payload.stampReleasedAt !== false });
  }

  if (event === "human_reopen_builder") {
    clearApprovalVerdictIfStale();
    delete next.lastFeedbackUnaccepted;
    if (payload.revokedEntry) {
      const prevRevoked = Array.isArray(next.revokedDeliverables) ? next.revokedDeliverables : [];
      next.revokedDeliverables = [...prevRevoked.slice(-15), payload.revokedEntry];
    }
    return finalizePhase("awaiting_builder");
  }

  if (event === "reconcile_from_tasks") {
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    const bTask = tasks.find((t) => t && t.id === next.builderTaskId) || null;
    const rTask = tasks.find((t) => t && t.id === next.reviewerTaskId) || null;
    const builderDone = Boolean(
      bTask && bTask.status === "done" && (!payload.requireNonBlocking || !isBlockingVerdictSummary(bTask.resultSummary))
    );
    const reviewerDone = Boolean(
      rTask && rTask.status === "done" && (!payload.requireNonBlocking || !isBlockingVerdictSummary(rTask.resultSummary))
    );
    let nextPhase = next.phase;
    if (payload.allowReleased && builderDone && reviewerDone) {
      nextPhase = "released";
    } else if (!builderDone) {
      nextPhase = "awaiting_builder";
    } else if (!rTask || rTask.status === "proposed" || payload.forceAwaitingReviewerWhenBuilderDone) {
      nextPhase = "awaiting_reviewer";
    }
    if (payload.revokePriorApproval && nextPhase !== "released") {
      clearApprovalVerdictIfStale();
    }
    const updatedAt = Number.isFinite(payload.preserveUpdatedAt) ? payload.preserveUpdatedAt : now;
    return finalizePhase(nextPhase, { updatedAt });
  }

  throw new Error(`Unknown reviewLoop transition event: ${event}`);
}

// 建立任务映射与去重反向依赖邻接表（depId -> 直接下游 taskId 列表），消除存储顺序依赖与重复多轮扫描
function _buildTaskGraphIndex(tasks) {
  const byId = new Map();
  const indexById = new Map();
  const dependentsOf = new Map();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t || typeof t.id !== "string") continue;
    byId.set(t.id, t);
    indexById.set(t.id, i);
    for (const depId of new Set(t.dependsOn || [])) {
      if (!depId || depId === t.id) continue;
      let children = dependentsOf.get(depId);
      if (!children) {
        children = [];
        dependentsOf.set(depId, children);
      }
      children.push(t.id);
    }
  }
  return { byId, indexById, dependentsOf };
}

// 从给定根任务集合出发沿反向依赖边做有界广度遍历，收集全部直接与间接下游任务 ID（不含根自身）
function _collectReachableDependents(dependentsOf, rootIds) {
  const roots = new Set((rootIds || []).filter(Boolean));
  const queue = [...roots];
  const affected = new Set();
  for (let i = 0; i < queue.length; i++) {
    for (const childId of dependentsOf.get(queue[i]) || []) {
      if (!roots.has(childId) && !affected.has(childId)) {
        affected.add(childId);
        queue.push(childId);
      }
    }
  }
  return affected;
}

// 统一 Kahn 拓扑排序核心：计算全集或指定子集的父前子后下标序列与入队放置数，供图校验与单趟对账共用
function _computeTopologicalOrder(tasks, subsetIds = null, graph = _buildTaskGraphIndex(tasks)) {
  const { byId, indexById, dependentsOf } = graph;
  const targetIds = subsetIds ? new Set([...subsetIds].filter((id) => indexById.has(id))) : new Set(indexById.keys());
  const inDegree = new Map();
  for (const id of targetIds) {
    const t = byId.get(id);
    let deg = 0;
    for (const depId of new Set(t?.dependsOn || [])) {
      if (depId !== id && targetIds.has(depId)) deg++;
    }
    inDegree.set(id, deg);
  }
  const queue = [];
  for (let i = 0; i < tasks.length; i++) {
    const id = tasks[i]?.id;
    if (targetIds.has(id) && inDegree.get(id) === 0) queue.push(id);
  }
  const orderedIndices = [];
  const placed = new Set();
  for (let i = 0; i < queue.length; i++) {
    const curr = queue[i];
    placed.add(curr);
    orderedIndices.push(indexById.get(curr));
    for (const childId of dependentsOf.get(curr) || []) {
      if (!targetIds.has(childId)) continue;
      const nextDeg = inDegree.get(childId) - 1;
      inDegree.set(childId, nextDeg);
      if (nextDeg === 0) queue.push(childId);
    }
  }
  if (placed.size < targetIds.size) {
    for (let i = 0; i < tasks.length; i++) {
      const id = tasks[i]?.id;
      if (targetIds.has(id) && !placed.has(id)) orderedIndices.push(i);
    }
  }
  return { orderedIndices, placedCount: placed.size, targetCount: targetIds.size };
}

// 计算全集或指定子集的父前子后拓扑下标序列，使逆序存储（如 [C,B,A]）、分叉与汇合图始终先更新上游再判定下游；异常环路有界兜底
function _computeTopologicalIndices(tasks, subsetIds = null, graph = _buildTaskGraphIndex(tasks)) {
  return _computeTopologicalOrder(tasks, subsetIds, graph).orderedIndices;
}

// 统一撤回任务的旧执行/审批状态或失效派单授权，保留触发原因、已完成交付撤回快照及在途/待核查派单保护
function _revokeTaskApprovalState(
  task,
  {
    demoteExec = true,
    reason = "upstream_changed",
    recordAllDeliverables = false,
    clearIdleDispatch = false,
    now,
  } = {}
) {
  const keepRevokedDeliverable = demoteExec && (recordAllDeliverables || task.status === "done");
  const prevSummary = String(task.resultSummary || "").trim();
  const prevArtifactId = String(task.artifactId || "").trim();
  const copy = {
    ...task,
    ...(demoteExec ? { status: "proposed", resultSummary: "", approvedSubject: "" } : {}),
    reapprovalRequired: true,
    revocationReason: reason,
    ...(keepRevokedDeliverable && prevSummary ? { revokedSummary: prevSummary } : {}),
    ...(keepRevokedDeliverable && prevArtifactId ? { revokedArtifactId: prevArtifactId } : {}),
    ...(now !== undefined ? { updatedAt: now } : {}),
  };
  delete copy.pendingSubject;
  delete copy.completedBy;
  delete copy.upstreamSubject;
  delete copy.promptTaskGrant;
  if (demoteExec && clearIdleDispatch && copy.dispatch && !hasLiveDispatch(copy) && !copy.dispatch.deliveredWhileBlocked) {
    delete copy.dispatch;
  }
  return copy;
}

// 判断指定前置任务是否存在在途派发或已离开起始态的直接下游任务
function _hasActiveDependentTasks(tasks, taskId, includeApproved = false) {
  const idleStatuses = includeApproved ? ["proposed"] : ["proposed", "approved"];
  return tasks.some((t) => t?.dependsOn?.includes(taskId) && (t.dispatch || !idleStatuses.includes(t.status)));
}

// 仅允许在非运行/非停机静止阶段重定位失效工作流，绝不在 running / stopping 期间提前切阶段、改任务指针或清 PID
const QUIESCENT_WORKFLOW_PHASES = new Set(["review", "approval", "paused", "failed"]);

// 从工作流当前节点回溯祖先链，选取拓扑序最先就绪的下一个人工授权节点（不改变任务状态，不触碰无关分支）
function resolveWorkflowApprovalTarget(
  tasks,
  workflowTaskId,
  demotedIds = null,
  graph = _buildTaskGraphIndex(tasks),
  order = _computeTopologicalIndices(tasks, null, graph)
) {
  if (!workflowTaskId || !Array.isArray(tasks) || !tasks.length) return null;
  const wfIdx = graph.indexById.get(workflowTaskId);
  if (wfIdx === undefined) return null;
  const currentTask = tasks[wfIdx];
  const ancestors = new Set([currentTask.id]);
  const queue = [currentTask.id];
  for (let i = 0; i < queue.length; i++) {
    const nodeIdx = graph.indexById.get(queue[i]);
    const node = nodeIdx !== undefined ? tasks[nodeIdx] : null;
    for (const depId of node?.dependsOn || []) {
      if (graph.indexById.has(depId) && !ancestors.has(depId)) {
        ancestors.add(depId);
        queue.push(depId);
      }
    }
  }
  if (demotedIds && ![...ancestors].some((id) => demotedIds.has(id))) return null;
  let fallback = null;
  for (const idx of order) {
    const cand = tasks[idx];
    if (!cand || !ancestors.has(cand.id) || cand.status === "done" || blockedBy(tasks, cand).length > 0) continue;
    if (demotedIds?.has(cand.id)) return cand;
    if (!fallback) fallback = cand;
  }
  return fallback || currentTask;
}

// 将工作流安全重定位至指定人工确认节点：切回 approval、对齐目标任务与引擎并清除过期草稿/临时授权/进程标记
function parkWorkflowForApproval(workflow, targetTask, error = "") {
  if (!workflow || !targetTask) return workflow;
  const switchedTask = targetTask.id !== workflow.taskId;
  const next = {
    ...workflow,
    phase: "approval",
    taskId: targetTask.id,
    engine: targetTask.assignee || "",
    error,
  };
  delete next.pendingResult;
  delete next.pendingSubject;
  delete next.manualEngine;
  delete next.prevLoopSnapshot;
  delete next.afterStop;
  delete next.pid;
  if (switchedTask) delete next.feedback;
  return next;
}

// 当已批准（done）、待人工确认（review_gate）或执行中（in_progress）任务关联的自身制品或上游制品变更后，按拓扑序单趟撤回过期状态并级联标记下游需重审
function _reconcileStaleTaskApprovals(state, bucket) {
  if (!state || !Array.isArray(state.tasks) || !state.tasks.length) return state;
  const nextTasks = [...state.tasks];
  const graph = _buildTaskGraphIndex(nextTasks);
  const order = _computeTopologicalIndices(nextTasks, null, graph);
  const demotedIds = new Set();
  const subjectDemotedIds = new Set();
  let mutated = false;
  let nextWorkflow = state.workflow;

  for (const idx of order) {
    const task = nextTasks[idx];
    if (!task) continue;
    const isDoneWithSubject = task.status === "done" && Boolean(task.approvedSubject);
    const isPendingGateWithSubject = task.status === "review_gate" && Boolean(task.pendingSubject);
    const selfSubjectInvalid =
      (isDoneWithSubject || isPendingGateWithSubject) &&
      !matchesTaskApprovalSubject(task, isDoneWithSubject ? task.approvedSubject : task.pendingSubject, bucket);
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    const depDemoted = deps.some((depId) => demotedIds.has(depId));
    const depSubjectDemoted = deps.some((depId) => subjectDemotedIds.has(depId));
    const isExec = ["in_progress", "review_gate", "done"].includes(task.status);
    const needUpstreamCheck = !selfSubjectInvalid && !depDemoted && deps.length > 0 && (Boolean(task.upstreamSubject) || Boolean(task.dispatch));
    const liveUpstream = needUpstreamCheck ? computeTaskUpstreamSubject(nextTasks, task, bucket, graph.indexById) : "";
    const upstreamExecInvalid =
      !selfSubjectInvalid &&
      isExec &&
      (depDemoted || (deps.length > 0 && Boolean(task.upstreamSubject) && (!liveUpstream || liveUpstream !== task.upstreamSubject)));
    if (selfSubjectInvalid || upstreamExecInvalid) {
      mutated = true;
      demotedIds.add(task.id);
      const bySubject = selfSubjectInvalid || depSubjectDemoted;
      if (bySubject) subjectDemotedIds.add(task.id);
      const reason = bySubject ? "subject_changed" : task.revocationReason || "upstream_changed";
      nextTasks[idx] = _revokeTaskApprovalState(task, {
        demoteExec: true,
        reason,
        recordAllDeliverables: selfSubjectInvalid,
      });
      continue;
    }
    const dispatchInvalid =
      !isExec &&
      Boolean(task.dispatch) &&
      deps.length > 0 &&
      (depDemoted ||
        Boolean(task.dispatch.deliveredWhileBlocked) ||
        !liveUpstream ||
        Boolean(task.dispatch.upstreamSubject && task.dispatch.upstreamSubject !== liveUpstream));
    if (dispatchInvalid) {
      const reason = depSubjectDemoted ? "subject_changed" : task.revocationReason || "upstream_changed";
      if (
        !task.reapprovalRequired ||
        task.revocationReason !== reason ||
        task.promptTaskGrant ||
        task.pendingSubject ||
        task.upstreamSubject ||
        task.completedBy
      ) {
        mutated = true;
        nextTasks[idx] = _revokeTaskApprovalState(task, { demoteExec: false, reason });
      }
    }
  }

  if (!mutated) return state;
  if (nextWorkflow && QUIESCENT_WORKFLOW_PHASES.has(nextWorkflow.phase) && demotedIds.size > 0) {
    const targetRoot = resolveWorkflowApprovalTarget(nextTasks, nextWorkflow.taskId, demotedIds, graph, order);
    if (targetRoot) {
      nextWorkflow = parkWorkflowForApproval(
        nextWorkflow,
        targetRoot,
        nextWorkflow.phase === "review"
          ? "Artifact or task content changed before review sign-off; re-run required."
          : "Upstream artifact or task content changed; re-approval required."
      );
    }
  }
  let nextReviewLoop = state.reviewLoop;
  if (
    nextReviewLoop?.enabled &&
    (demotedIds.has(nextReviewLoop.builderTaskId) || demotedIds.has(nextReviewLoop.reviewerTaskId))
  ) {
    const prevFeedback = String(state.reviewLoop.lastReviewFeedback || "").trim();
    nextReviewLoop = applyReviewLoopTransition(nextReviewLoop, "reconcile_from_tasks", {
      tasks: nextTasks,
      revokePriorApproval: true,
      preserveUpdatedAt: Number(state.reviewLoop.updatedAt || state.updatedAt || 0),
    });
    if (
      nextReviewLoop.lastVerdict === "revoked_by_change" &&
      nextWorkflow?.feedback &&
      String(nextWorkflow.feedback).trim() === prevFeedback
    ) {
      nextWorkflow = { ...nextWorkflow };
      delete nextWorkflow.feedback;
    }
  }
  return {
    ...state,
    tasks: nextTasks,
    ...(nextWorkflow ? { workflow: nextWorkflow } : {}),
    ...(nextReviewLoop ? { reviewLoop: nextReviewLoop } : {}),
  };
}

// 从磁盘读取指定项目的多模型目标与子任务（Task DAG）状态文件
function _readTaskState(
  projectPath = "",
  projectName = "",
  baseHome = HOME,
  forUpdate = false,
  bucket = resolveProjectBucketDir(projectPath, projectName, baseHome)
) {
  if (bucket?.dir) recoverPendingSquadCommit(bucket.dir);
  const { tasksFile } = bucket;
  const rawState = readJsonStore(
    tasksFile,
    { goal: "", updatedAt: 0, tasks: [] },
    {
      forUpdate,
      validate: (state) =>
        state &&
        Array.isArray(state.tasks) &&
        state.tasks.every(
          (task) => task && typeof task.id === "string" && (!("dependsOn" in task) || Array.isArray(task.dependsOn))
        ),
    }
  );
  const state = _reconcileStaleTaskApprovals(rawState, bucket);
  if (forUpdate === true && workflowActive(state)) throw new Error("Stop the workflow in Nexus before editing this board.");
  return state;
}

function workflowActive(board) {
  return board.workflow && !["completed", "stopped"].includes(board.workflow.phase);
}

function blockedBy(tasks, task) {
  const done = new Set(
    tasks
      .filter((t) => t.status === "done" && !t.dispatch && !isBlockingVerdictSummary(t.resultSummary))
      .map((t) => t.id)
  );
  return (task.dependsOn || []).filter((id) => !done.has(id));
}

// 用共享拓扑排序检验整批节点。先加入所有 ID，因此同一批中允许先引用后声明。
function validateTaskGraph(tasks) {
  const seen = new Set();
  for (const task of tasks) {
    if (seen.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);
    seen.add(task.id);
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn || []) {
      if (!seen.has(dependency)) throw new Error(`Unknown dependency ${dependency} for task ${task.id}`);
      if (dependency === task.id) throw new Error("Task dependencies contain a cycle");
    }
  }
  const graph = _buildTaskGraphIndex(tasks);
  const { placedCount } = _computeTopologicalOrder(tasks, null, graph);
  if (placedCount !== tasks.length) throw new Error("Task dependencies contain a cycle");
  const finished = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
  for (const task of tasks) {
    if (["in_progress", "review_gate", "done"].includes(task.status) && task.dependsOn?.some((id) => !finished.has(id)))
      throw new Error("Complete the prerequisites first");
  }
}

// 记录已结束、被丢弃或已清空的历史闭环周期 ID，防止旧周期无上下文迟到回报写进后续新召集周期
function recordRetiredCycleId(state, cycleId) {
  const cleanId = String(cycleId || "").trim();
  if (!state || typeof state !== "object" || !cleanId) return state;
  const existing = Array.isArray(state.priorCycleIds) ? [...state.priorCycleIds] : [];
  if (!existing.includes(cleanId)) {
    existing.push(cleanId);
  }
  state.priorCycleIds = existing.slice(-40);
  return state;
}

// 当上游已完成节点因发送失败回滚、返工打回或人工撤回而退出 done 状态时，按反向依赖有界遍历级联重置全部可达下游任务并撤回旧执行资格（与存储顺序无关）
function cascadeResetTransitiveDependents(tasks, reopenedRootIds = [], now = Date.now(), reason = "upstream_changed") {
  if (!Array.isArray(tasks) || !reopenedRootIds.length) return tasks;
  const graph = _buildTaskGraphIndex(tasks);
  const unfinishedRoots = reopenedRootIds.filter((id) => {
    const t = graph.byId.get(id);
    return !t || t.status !== "done";
  });
  if (!unfinishedRoots.length) return tasks;
  const affected = _collectReachableDependents(graph.dependentsOf, unfinishedRoots);
  if (!affected.size) return tasks;
  for (const id of affected) {
    const idx = graph.indexById.get(id);
    if (idx === undefined) continue;
    const t = tasks[idx];
    const isExec = ["in_progress", "review_gate", "done"].includes(t.status);
    if (!isExec) {
      if (t.dispatch) {
        tasks[idx] = _revokeTaskApprovalState(t, { demoteExec: false, reason, now });
      }
      continue;
    }
    tasks[idx] = _revokeTaskApprovalState(t, {
      demoteExec: true,
      reason,
      clearIdleDispatch: true,
      now,
    });
  }
  return tasks;
}

// 当上游任务提交或替换为新的交付内容时，按反向依赖拓扑序（父前子后，不受 [C,B,A] 逆序存储影响）仅撤回仍绑定旧上游快照的下游分支，保留未变化分支
function invalidateDependentsOnUpstreamChange(
  tasks,
  upstreamIds = [],
  bucket = null,
  now = Date.now(),
  reason = "upstream_changed"
) {
  if (!Array.isArray(tasks) || !upstreamIds.length) return tasks;
  const graph = _buildTaskGraphIndex(tasks);
  const affected = _collectReachableDependents(graph.dependentsOf, upstreamIds);
  if (!affected.size) return tasks;
  for (const idx of _computeTopologicalIndices(tasks, affected, graph)) {
    const t = tasks[idx];
    const liveUpstream = computeTaskUpstreamSubject(tasks, t, bucket, graph.indexById);
    const staleExec =
      ["in_progress", "review_gate", "done"].includes(t.status) &&
      (!liveUpstream || (t.upstreamSubject && t.upstreamSubject !== liveUpstream));
    const staleDispatch =
      Boolean(t.dispatch) &&
      (Boolean(t.dispatch.deliveredWhileBlocked) ||
        !liveUpstream ||
        Boolean(t.dispatch.upstreamSubject && t.dispatch.upstreamSubject !== liveUpstream));
    if (!staleExec && !staleDispatch) continue;
    tasks[idx] = _revokeTaskApprovalState(t, {
      demoteExec: staleExec,
      reason,
      now,
    });
  }
  return tasks;
}

// 计算剥离瞬态 updatedAt、投递预留与执行授权后的全看板及关联 Studio 制品实质内容摘要，供首次续绑与人工确认送达核验外部变更
function computeBoardContentDigest(state, bucket = null) {
  if (!state || typeof state !== "object") return "";
  const canonicalTasks = (Array.isArray(state.tasks) ? state.tasks : []).map((t) => {
    const {
      updatedAt: _u,
      dispatch: _d,
      dispatchSeq: _ds,
      cardVersion: _cv,
      promptTaskGrant: _pg,
      upstreamSubject: _us,
      targetSessionTitle: _tst,
      ...rest
    } = t || {};
    const artDigest = rest.artifactId && bucket ? resolveTaskArtifactContentDigest(rest.artifactId, bucket) : "";
    return { ...rest, _artifactDigest: artDigest };
  });
  let canonicalLoop = null;
  if (state.reviewLoop && typeof state.reviewLoop === "object") {
    const { updatedAt: _lu, ...restLoop } = state.reviewLoop;
    canonicalLoop = restLoop;
  }
  return createHash("sha256")
    .update(JSON.stringify([String(state.goal || ""), canonicalTasks, canonicalLoop]))
    .digest("hex");
}

// 构造待写入磁盘的标准 tasks.json 载荷与文本（供单步提交及双文件崩溃恢复日志共用）
function _serializeTaskState(state, options = {}) {
  validateTaskGraph(state.tasks);
  const preservedTs = Number(options?.preserveUpdatedAt);
  const updatedAt = Number.isFinite(preservedTs) && preservedTs > 0 ? preservedTs : Date.now();
  const next = {
    goal: String(state.goal || ""),
    updatedAt,
    tasks: Array.isArray(state.tasks) ? state.tasks : [],
    ...(state.workflow ? { workflow: state.workflow } : {}),
    ...(state.reviewLoop && typeof state.reviewLoop === "object" ? { reviewLoop: state.reviewLoop } : {}),
    ...(Array.isArray(state.recentRequestIds) && state.recentRequestIds.length
      ? { recentRequestIds: state.recentRequestIds.slice(-40) }
      : {}),
    ...(Array.isArray(state.priorCycleIds) && state.priorCycleIds.length
      ? { priorCycleIds: state.priorCycleIds.slice(-40) }
      : {}),
  };
  return { next, text: JSON.stringify(next, null, 2) + "\n" };
}

// 将项目的总目标与子任务 DAG 列表跨进程原子持久化写回 `tasks.json`
function _writeTaskState(projectPath, projectName, state, baseHome = HOME, options = {}) {
  const { dir, tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(dir, { recursive: true });
  const { next, text } = _serializeTaskState(state, options);
  atomicWriteTextSync(tasksFile, text, { defaultMode: 0o600 });
  return next;
}

// 目标、任务、指派、投递预留及关联 Studio 制品实时内容摘要共同确定卡片版本；无 Studio 制品时保持与双元素结构完全一致以保证跨处调用契约统一
function taskCardVersion(goal, task, bucket = null) {
  if (bucket && task && typeof task === "object") {
    if (Array.isArray(task.tasks)) {
      const artifactDigests = task.tasks
        .map((t) => {
          const d = t?.artifactId ? resolveTaskArtifactContentDigest(t.artifactId, bucket) : "";
          return d ? [t.id, t.artifactId, d] : null;
        })
        .filter(Boolean);
      if (artifactDigests.length > 0) {
        return createHash("sha256")
          .update(JSON.stringify([goal, task, artifactDigests]))
          .digest("hex");
      }
    } else if (task.artifactId) {
      const artifactDigest = resolveTaskArtifactContentDigest(task.artifactId, bucket);
      if (artifactDigest) {
        return createHash("sha256")
          .update(JSON.stringify([goal, task, artifactDigest]))
          .digest("hex");
      }
    }
  }
  return createHash("sha256")
    .update(JSON.stringify([goal, task]))
    .digest("hex");
}

// 人工授权绑定整张任务图。禁止在锁内等待网络、子进程或用户选择。
function editWorkflow({ projectPath, projectName = "", baseHome = HOME }, expectedVersion, mutate) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(bucket.tasksFile, () => {
    const state = _readTaskState(projectPath, projectName, baseHome, "workflow", bucket);
    if (expectedVersion !== null && taskCardVersion(projectPath, state, bucket) !== expectedVersion)
      throw new Error("Workflow changed. Review the latest board.");
    validateTaskGraph(state.tasks);
    mutate(state);
    const next = _writeTaskState(projectPath, projectName, state, baseHome);
    return { ...next, version: taskCardVersion(projectPath, next, bucket) };
  });
}

// 获取项目完整的目标与多模型任务看板对象（含 goal、updatedAt 与 tasks；若项目目录已存在则与跨进程事务锁对齐读取，未建档空读保持零副作用）
function getProjectTaskBoard({ projectPath = "", projectName = "", baseHome = HOME, includeCardVersion = false } = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const formatState = (state) => {
    if (includeCardVersion) {
      state.version = taskCardVersion(projectPath, state, bucket);
      state.tasks = state.tasks.map((task) => ({ ...task, cardVersion: taskCardVersion(state.goal, task, bucket) }));
      return bucket.recoveryDir ? { ...state, recoveryDir: bucket.recoveryDir } : state;
    }
    return sharedBoard(bucket.recoveryDir ? { ...state, recoveryDir: bucket.recoveryDir } : state);
  };
  const readOnce = () => formatState(_readTaskState(projectPath, projectName, baseHome, false, bucket));
  // 并发读取保护：首查 bucket.dir 不存在后，另一进程可能在探测 tasksFile 期间已建目录并持锁写入 journal/charter（tasks 尚未落盘）。
  // 探测 tasksFile 后必须复查一次 bucket.dir 以进入等锁读取，绝不可当作等价重复简化，真正无目录时仍保持零副作用不建目录。
  if (fs.existsSync(bucket.dir)) {
    return withFileLockSync(bucket.tasksFile, readOnce);
  }
  const tasksExists = fs.existsSync(bucket.tasksFile);
  if (tasksExists || fs.existsSync(bucket.dir)) {
    return withFileLockSync(bucket.tasksFile, readOnce);
  }
  return formatState({ goal: "", updatedAt: 0, tasks: [] });
}

// 共享记忆、MCP 与房间只需要任务进度和已验收的内容；任何未通过人工确认的 CLI 待审草稿均不得泄漏到公共视图。
function sharedBoard(state) {
  const tasks = state.tasks.map((task) => {
    const {
      revokedSummary: _rs,
      revokedArtifactId: _ra,
      revocationReason: _rr,
      pendingSubject: _ps,
      upstreamSubject: _us,
      promptTaskGrant: _pg,
      dispatchSeq: _ds,
      ...clean
    } = task;
    if (clean.dispatch && typeof clean.dispatch === "object") {
      const {
        loopRollback: _lr,
        boardUpdatedAt: _bu,
        promptBoardVersion: _pb,
        promptTaskVersion: _pt,
        preSendContentDigest: _pc,
        upstreamSubject: _dus,
        taskSubject: _dts,
        ...publicDispatch
      } = clean.dispatch;
      clean.dispatch = publicDispatch;
    }
    if (!clean.checkpointRequired || clean.status === "done") return clean;
    return { ...clean, resultSummary: "", artifactId: "" };
  });
  let publicReviewLoop;
  if (state.reviewLoop && typeof state.reviewLoop === "object") {
    const { authorizedLoopFeedback } = resolveLoopFeedbackState(state);
    const pendingDraft =
      state.workflow?.phase === "review" ? String(state.workflow.pendingResult || "").trim() : "";
    const { lastFeedbackUnaccepted: _lfu, ...cleanLoop } = state.reviewLoop;
    cleanLoop.lastReviewFeedback = authorizedLoopFeedback;
    if (Array.isArray(cleanLoop.history)) {
      cleanLoop.history = cleanLoop.history.filter((entry) => {
        if (!entry || entry.unaccepted) return false;
        const entrySummary = String(entry.summary || "").trim();
        if (pendingDraft && entrySummary && pendingDraft.startsWith(entrySummary)) return false;
        return true;
      });
    }
    publicReviewLoop = cleanLoop;
  }
  const base = {
    ...state,
    tasks,
    ...(publicReviewLoop ? { reviewLoop: publicReviewLoop } : {}),
  };
  if (!state.workflow) return base;
  const { phase, taskId, engine, error } = state.workflow;
  return { ...base, workflow: { phase, taskId, engine, error } };
}

const VALID_TASK_HARNESSES = new Set(["antigravity", "codex", "claude"]);
const MAX_TASK_GOAL_CHARS = 16000;
const ZERO_ISSUE_PHRASE_RE =
  /(?:\b(?:0|zero|no)\s+(?:unresolved|remaining|open|blocking|failing|failed)\s+(?:issues?|blockers?|bugs?|errors?|tests?|checks?|suites?|cases?|items?|failures?)\b|\b(?:0|zero|no)\s+(?:tests?|checks?|suites?|cases?|items?|issues?|blockers?|bugs?|errors?|failures?)\s+(?:fail(?:ed|ing)?|broken|unresolved|remaining|open|blocked)\b|(?<![0-9.])(?:0(?![0-9])|零)\s*(?:个|项|处|条)?\s*(?:未解决|遗留|阻断|失败|报错|未通过)(?:问题|项|阻断|用例|测试)?|(?:无|没有|不存在)\s*(?:未解决|遗留|阻断|失败|报错|未通过)(?:问题|项|阻断|用例|测试)?)/giu;
const BLOCKING_VERDICT_RE =
  /\b(?:request\s+changes|changes\s+requested|not\s+approved|unapproved|rejected?|do\s+not\s+(?:merge|release|publish|ship|deploy)|cannot\s+(?:merge|release|publish|ship|deploy|edit)|can't\s+(?:merge|release|publish|ship|deploy|edit)|not\s+ready(?:\s+(?:to|for)\s+(?:merge|release|publish|ship|deploy|production))?|[1-9]\d*\s+(?:unresolved|remaining|open|blocking|failing|failed)\s+(?:issues?|blockers?|bugs?|errors?|tests?|checks?|failures?)|[1-9]\d*\s+(?:tests?|checks?|issues?|items?|cases?)\s+(?:fail(?:ed|ing)?|unresolved|broken)|test(?:s)?\s+(?:fail(?:ed|ing)?|broken)|(?:build|check|ci|qa|verification|suite)\s+fail(?:ed|ing)?|failing\s+tests?|blocked|in\s+progress|pending\s+review|review\s+in\s+progress|unable\s+to\s+make\s+changes|no\s+files\s+changed|no\s+tests\s+executed|(?:patch|changes?|fix)\s+remains?\s+unapplied|only\s+the\s+plan\s+is\s+ready)\b|(?:测试|用例|构建|检查|验收|回归|审核|审批|评审|复审)(?:失败|不通过|未通过|未全部通过|没有通过|报错|未过|拒绝|驳回|退回)|(?:测试|回归|用例)(?:尚未|未|没有)(?:执行|运行)|(?:代码|文件|改动|补丁)(?:尚未|未|没有)(?:写入|修改|应用|落盘)|(?:不能|不可|不得|禁止|暂不|暂缓|延期|推迟|不建议|尚未|未)(?:上线|发布|发版|合入|合并|推送|放行)|拒绝(?:放行|通过|上线|发布|合入)|不放行|不通过|未通过|未全部通过|验收退回|打回|退回|退审|驳回|仍有阻断|存在阻断|阻断项|未解决|验收中|进行中|待整改|待修复|不支持写文件|未修改任何代码|未能写入|未运行测试|未执行测试|回归没有执行|回归未执行/iu;

function _hashApprovalTuple(tuple) {
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex").slice(0, 24);
}

// 单次提取任务审批绑定的规范化字段与 Studio 制品实时哈希，避免同一校验周期对同一制品重复读盘且绝不跨事务缓存
function _readTaskApprovalFields(task, bucket = null) {
  const artifactId = String(task?.artifactId || "").trim();
  return {
    title: String(task?.title || "").trim(),
    description: String(task?.description || "").trim(),
    goal: String(task?.goal || "").trim(),
    artifactId,
    artifactDigest: artifactId && bucket ? resolveTaskArtifactContentDigest(artifactId, bucket) : "",
    permission: String(task?.permission || "review"),
    dependsOn: Array.isArray(task?.dependsOn) ? task.dependsOn.map(String) : [],
  };
}

// 计算已完成或待审任务所绑定实质内容与 Studio 制品实时内容摘要的校验指纹；无 Studio 制品时保持六元组兼容旧版记录
function computeTaskApprovalSubject(task, bucket = null) {
  const f = _readTaskApprovalFields(task, bucket);
  return _hashApprovalTuple([
    f.title,
    f.description,
    f.goal,
    f.artifactDigest ? `${f.artifactId}@${f.artifactDigest}` : f.artifactId,
    f.permission,
    f.dependsOn,
  ]);
}

// 校验已持久化的批准或待审指纹是否与当前任务及制品摘要匹配（单次读盘同时核对当前六元组与旧版第七轮七元组签名）
function matchesTaskApprovalSubject(task, expectedSubject, bucket = null) {
  if (!expectedSubject) return false;
  const f = _readTaskApprovalFields(task, bucket);
  const current = _hashApprovalTuple([
    f.title,
    f.description,
    f.goal,
    f.artifactDigest ? `${f.artifactId}@${f.artifactDigest}` : f.artifactId,
    f.permission,
    f.dependsOn,
  ]);
  if (expectedSubject === current) return true;
  return (
    expectedSubject ===
    _hashApprovalTuple([f.title, f.description, f.goal, f.artifactId, f.artifactDigest, f.permission, f.dependsOn])
  );
}

// 计算任务所有直接前置依赖当前已完成交付物与摘要的稳定校验指纹；若存在未完成或阻断前置则返回空串
function computeTaskUpstreamSubject(tasks, task, bucket = null, indexById = null) {
  const deps = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
  if (!deps.length || !Array.isArray(tasks)) return "";
  const items = [];
  for (const depId of deps) {
    const depIdx = indexById ? indexById.get(depId) : undefined;
    const dep = indexById ? (depIdx !== undefined ? tasks[depIdx] : null) : tasks.find((t) => t && t.id === depId);
    if (!dep || dep.status !== "done" || dep.dispatch || isBlockingVerdictSummary(dep.resultSummary)) {
      return "";
    }
    items.push([
      String(dep.id),
      computeTaskApprovalSubject(dep, bucket),
      String(dep.resultSummary || "").trim(),
    ]);
  }
  return createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 24);
}

// 在任务进入人工待审阶段（review_gate / workflow review）时记录产生该审查结论时的内容指纹，防止待审期间篡改制品后仍沿用旧结论过审
function stampPendingReviewSubject(
  task,
  run = null,
  { projectPath = "", projectName = "", baseHome = HOME, bucket = null, tasks = null } = {}
) {
  if (!task || typeof task !== "object") return "";
  const resolvedBucket = bucket || resolveProjectBucketDir(projectPath, projectName, baseHome);
  const subject = computeTaskApprovalSubject(task, resolvedBucket);
  task.pendingSubject = subject;
  if (Array.isArray(tasks) && Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
    const up = computeTaskUpstreamSubject(tasks, task, resolvedBucket);
    if (up) task.upstreamSubject = up;
  }
  if (run && typeof run === "object") {
    run.pendingSubject = subject;
  }
  return subject;
}

// 统一将任务推进为已验收完成态：清理待重审、待审指纹与旧撤回痕迹，并写入绑定当前制品与上游摘要哈希的指纹
function finalizeTaskApproval(
  task,
  { projectPath = "", projectName = "", baseHome = HOME, bucket = null, tasks = null } = {}
) {
  if (!task || typeof task !== "object") return task;
  const resolvedBucket = bucket || resolveProjectBucketDir(projectPath, projectName, baseHome);
  delete task.reapprovalRequired;
  delete task.revokedSummary;
  delete task.revokedArtifactId;
  delete task.revocationReason;
  delete task.pendingSubject;
  delete task.promptTaskGrant;
  task.status = "done";
  task.approvedSubject = computeTaskApprovalSubject(task, resolvedBucket);
  if (Array.isArray(tasks) && Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
    const up = computeTaskUpstreamSubject(tasks, task, resolvedBucket);
    if (up) task.upstreamSubject = up;
  }
  task.updatedAt = Date.now();
  return task;
}

// 判断任务摘要是否表达拒绝放行、测试失败、阻断或未完成（先剔除「0 个未解决问题 / 0 unresolved blockers」等零问题正向表述）
function isBlockingVerdictSummary(summary) {
  const raw = String(summary || "").trim();
  if (!raw) return false;
  const cleaned = raw.replace(ZERO_ISSUE_PHRASE_RE, " ");
  return BLOCKING_VERDICT_RE.test(cleaned);
}
const DELIVERY_GATED_ROLE_RE =
  /^(?:builder|dev|developer|fixer|implementer|reviewer|qa|tester|verifier|release|publisher|lead)(?:$|[-_])/i;

// 判断任务是否属于需要明确交付/验收结论的开发、测试、审查或发布类角色
function isDeliveryGatedTask(task) {
  if (!task || typeof task !== "object") return false;
  if (task.role && DELIVERY_GATED_ROLE_RE.test(String(task.role))) return true;
  if (
    task.roleTitle &&
    /\b(?:builder|architect|developer|engineer|implementer|fixer|reviewer|qa|tester|verifier|gatekeeper|release|publish)\b|开发|实现|修复|审查|验收|测试|发布/iu.test(
      String(task.roleTitle)
    )
  ) {
    return true;
  }
  return false;
}

// 规范化单个 DAG 子任务的标题、目标、指派模型、角色契约绑定、状态枚举、前置依赖与产出摘要
function _normalizeTask(t, idx = 0, bucket = null) {
  const validStatuses = new Set(["proposed", "approved", "in_progress", "review_gate", "done"]);
  const st = String(t?.status || "proposed").toLowerCase();
  const normalizedStatus = validStatuses.has(st) ? st : "proposed";
  const rawAssignee = String(t?.assignee || "codex").trim().toLowerCase();
  const assignee = VALID_TASK_HARNESSES.has(rawAssignee) ? rawAssignee : rawAssignee || "codex";
  const role = String(t?.role || "").trim().toLowerCase();
  const roleTitle = cleanTitle(t?.roleTitle || "", "", 80);
  const rawTaskGoal = String(t?.goal || "").trim();
  if (rawTaskGoal.length > MAX_TASK_GOAL_CHARS) {
    throw new Error(`Task goal exceeds ${MAX_TASK_GOAL_CHARS} characters; summarize or split the objective first.`);
  }
  const taskGoal = rawTaskGoal;
  const targetSessionId = String(t?.targetSessionId || "").trim();
  const targetSessionTitle = cleanTitle(t?.targetSessionTitle || "", "", 120);
  const cycleId = String(t?.cycleId || "").trim().slice(0, 80);
  const statusSource = String(t?.statusSource || "").trim().slice(0, 32);
  const revokedSummary = String(t?.revokedSummary || "").trim();
  const revokedArtifactId = String(t?.revokedArtifactId || "").trim();
  const revocationReason = String(t?.revocationReason || "").trim().slice(0, 40);
  const upstreamSubject = String(t?.upstreamSubject || "").trim().slice(0, 40);
  const promptTaskGrant =
    t?.promptTaskGrant && typeof t.promptTaskGrant === "object" && t.promptTaskGrant.promptVersion
      ? {
          promptVersion: String(t.promptTaskGrant.promptVersion),
          taskSubject: String(t.promptTaskGrant.taskSubject || ""),
          upstreamSubject: String(t.promptTaskGrant.upstreamSubject || ""),
        }
      : null;
  const dispatchSeq = Number.isInteger(t?.dispatchSeq) && t.dispatchSeq > 0 ? t.dispatchSeq : 0;
  const base = {
    id: String(t?.id || `task-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`),
    title: cleanTitle(t?.title || `Subtask ${idx + 1}`, `Subtask ${idx + 1}`, 120),
    description: String(t?.description || ""),
    assignee,
    status: normalizedStatus,
    dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map((d) => String(d)) : [],
    checkpointRequired: Boolean(t?.checkpointRequired || t?.permission === "workspace-write"),
    permission: t?.permission === "workspace-write" ? "workspace-write" : "review",
    artifactId: String(t?.artifactId || ""),
    resultSummary: String(t?.resultSummary || ""),
    ...(taskGoal ? { goal: taskGoal } : {}),
    ...(role ? { role } : {}),
    ...(roleTitle ? { roleTitle } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(targetSessionTitle ? { targetSessionTitle } : {}),
    ...(cycleId ? { cycleId } : {}),
    ...(statusSource ? { statusSource } : {}),
    ...(dispatchSeq > 0 ? { dispatchSeq } : {}),
    ...(t?.reapprovalRequired && normalizedStatus !== "done" ? { reapprovalRequired: true } : {}),
    ...(revokedSummary && normalizedStatus !== "done" ? { revokedSummary } : {}),
    ...(revokedArtifactId && normalizedStatus !== "done" ? { revokedArtifactId } : {}),
    ...(revocationReason && normalizedStatus !== "done" ? { revocationReason } : {}),
    ...(upstreamSubject && ["in_progress", "review_gate", "done"].includes(normalizedStatus) ? { upstreamSubject } : {}),
    ...(promptTaskGrant && normalizedStatus !== "done" ? { promptTaskGrant } : {}),
    ...(normalizedStatus === "done" && t?.completedBy ? { completedBy: String(t.completedBy).trim().toLowerCase() } : {}),
    updatedAt: Date.now(),
  };
  if (normalizedStatus === "done") {
    base.approvedSubject = String(t?.approvedSubject || computeTaskApprovalSubject(base, bucket));
  } else if (normalizedStatus === "review_gate") {
    base.pendingSubject = String(t?.pendingSubject || computeTaskApprovalSubject(base, bucket));
  }
  return base;
}

// 在已持有 tasksFile 锁的前提下校验整批任务提案，不写入磁盘（供单步提交与双锁原子提交共用）
function _prepareGoalTaskDagUnlocked({
  projectPath = "",
  projectName = "",
  goal = "",
  tasks = [],
  replaceExisting = false,
  expectedVersion,
  requestId = "",
  baseHome = HOME,
} = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const prev = _readTaskState(projectPath, projectName, baseHome, true, bucket);
  if (expectedVersion && expectedVersion !== taskCardVersion(projectPath, prev, bucket)) {
    throw new Error("Workflow changed. Review the latest board.");
  }
  const cleanReqId = String(requestId || "").trim();
  if (cleanReqId && Array.isArray(prev.recentRequestIds) && prev.recentRequestIds.includes(cleanReqId)) {
    throw new Error(`Duplicate summon request rejected: ${cleanReqId}`);
  }
  const cleanGoal = String(goal || "").trim();
  if (cleanGoal.length > MAX_TASK_GOAL_CHARS) {
    throw new Error(`Task goal exceeds ${MAX_TASK_GOAL_CHARS} characters; summarize or split the objective first.`);
  }
  const incoming = (Array.isArray(tasks) ? tasks : []).map((t, i) =>
    _normalizeTask({ ...t, ...(cleanGoal && !t?.goal ? { goal: cleanGoal } : {}) }, i, bucket)
  );
  const badAssignee = incoming.find((t) => !VALID_TASK_HARNESSES.has(t.assignee));
  if (badAssignee) throw new Error(`Unsupported task assignee: ${badAssignee.assignee}`);
  if (incoming.some((t) => t.permission === "workspace-write" && t.assignee !== "codex")) {
    throw new Error("Editing requires Codex");
  }
  if (incoming.some((t) => t.checkpointRequired && t.status !== "proposed")) {
    throw new Error("Checkpoints require human approval in Nexus");
  }
  const hasUnresolvedLoopTasks = Boolean(
    prev.reviewLoop?.enabled &&
      prev.reviewLoop.phase !== "released" &&
      prev.tasks.some(
        (t) =>
          (t.id === prev.reviewLoop.builderTaskId || t.id === prev.reviewLoop.reviewerTaskId) &&
          t.status !== "done"
      )
  );
  if (hasUnresolvedLoopTasks) {
    const err = new Error("Resolve or clear the active review-fix loop before proposing or summoning a new task cycle.");
    err.code = "ACTIVE_LOOP_UNRESOLVED";
    throw err;
  }
  if (prev.tasks.some((t) => t.checkpointRequired && t.status !== "done") && (replaceExisting || (goal && goal !== prev.goal))) {
    throw new Error("Resolve existing checkpoints before changing the goal");
  }
  if (
    replaceExisting &&
    prev.tasks.some((t) => t.dispatch || t.status === "in_progress" || t.status === "review_gate")
  ) {
    throw new Error("Resolve active, in-progress, or pending-review tasks before replacing the board");
  }
  const incomingIds = new Set(incoming.map((t) => t.id));
  if (incomingIds.size !== incoming.length) throw new Error("Duplicate task IDs in proposal");
  const existingIds = new Set(prev.tasks.map((t) => t.id));
  // 追加新一轮目标前，为旧任务永久固定其原周期目标，防止 CLI 执行旧任务时混入新一轮 board.goal
  const preservedPrevTasks =
    !replaceExisting && prev.goal
      ? prev.tasks.map((t) => (t.goal ? t : { ...t, goal: prev.goal }))
      : prev.tasks;
  // 相同显式 ID 的提案可安全重试，已完成的任务不能退回到起始状态。
  const merged = replaceExisting
    ? incoming
    : [...preservedPrevTasks, ...incoming.filter((t) => !existingIds.has(t.id))];
  validateTaskGraph(merged);
  const recentRequestIds = cleanReqId
    ? [...(Array.isArray(prev.recentRequestIds) ? prev.recentRequestIds.slice(-39) : []), cleanReqId]
    : prev.recentRequestIds;
  const basePriorCycles = Array.isArray(prev.priorCycleIds) ? [...prev.priorCycleIds] : [];
  if (
    prev.reviewLoop?.cycleId &&
    (replaceExisting || prev.reviewLoop.phase === "released" || prev.reviewLoop.enabled === false) &&
    !basePriorCycles.includes(prev.reviewLoop.cycleId)
  ) {
    basePriorCycles.push(prev.reviewLoop.cycleId);
  }
  return {
    workflow: prev.workflow,
    goal: goal || prev.goal,
    tasks: merged,
    ...(!replaceExisting && prev.reviewLoop ? { reviewLoop: prev.reviewLoop } : {}),
    ...(Array.isArray(recentRequestIds) && recentRequestIds.length ? { recentRequestIds } : {}),
    ...(basePriorCycles.length ? { priorCycleIds: basePriorCycles.slice(-40) } : {}),
  };
}

// 批量写入或替换项目的总目标与拆解出的多模型分工子任务 DAG（全程持有文件互斥锁，防止并发覆盖）
function proposeGoalTaskDag({
  projectPath = "",
  projectName = "",
  goal = "",
  tasks = [],
  replaceExisting = false,
  expectedVersion,
  requestId = "",
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const nextState = _prepareGoalTaskDagUnlocked({
      projectPath,
      projectName,
      goal,
      tasks,
      replaceExisting,
      expectedVersion,
      requestId,
      baseHome,
    });
    return _writeTaskState(projectPath, projectName, nextState, baseHome);
  });
}

// 新增单条项目子任务或按 task.id 更新已有子任务详情（全程持有文件互斥锁，防止并发覆盖）
function upsertProjectTask({ projectPath = "", projectName = "", task = {}, goal = "", baseHome = HOME } = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { tasksFile } = bucket;
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true, bucket);
    const list = [...prev.tasks];
    const idx = task.id ? list.findIndex((x) => x.id === task.id) : -1;
    let saved;
    if (idx >= 0) {
      if (list[idx].dispatch) return { ok: false, error: "Resolve pending task dispatch before editing this task" };
      if (list[idx].checkpointRequired) return { ok: false, error: "Use Nexus to review a protected checkpoint" };
      if (String(task.status || "").toLowerCase() === "done" && list[idx].status !== "done") {
        return {
          ok: false,
          error: "Use status update with verified delivery evidence instead of upsert to mark an existing task done",
        };
      }
      const hasAssigneeProp = Object.prototype.hasOwnProperty.call(task, "assignee");
      const trimmedIncomingAssignee = hasAssigneeProp ? String(task.assignee ?? "").trim().toLowerCase() : "";
      const nextAssigneeRaw = trimmedIncomingAssignee || list[idx].assignee;
      const assigneeChanged = nextAssigneeRaw !== list[idx].assignee;
      const explicitNewSession =
        Object.prototype.hasOwnProperty.call(task, "targetSessionId") && String(task.targetSessionId || "").trim() !== "";
      // 若调用方将已有任务的 assignee 显式置空，保持原 assignee 并绝不因空字符串回落成 codex 而误继承其他模型会话 ID
      const clearedByEmptyAssignee = hasAssigneeProp && trimmedIncomingAssignee === "";
      saved = _normalizeTask(
        {
          ...list[idx],
          ...task,
          id: list[idx].id,
          assignee: nextAssigneeRaw,
          ...(assigneeChanged && !explicitNewSession
            ? { targetSessionId: "", targetSessionTitle: "" }
            : {}),
          ...(clearedByEmptyAssignee && !explicitNewSession
            ? { targetSessionId: "", targetSessionTitle: "" }
            : {}),
        },
        idx,
        bucket
      );
      if (list[idx].status === "done") {
        const prevSubject = list[idx].approvedSubject || computeTaskApprovalSubject(list[idx], bucket);
        const subjectChanged = !matchesTaskApprovalSubject(saved, prevSubject, bucket) || assigneeChanged;
        const summaryInvalid =
          isBlockingVerdictSummary(saved.resultSummary) ||
          (isDeliveryGatedTask(saved) && !String(saved.resultSummary || "").trim());
        if (subjectChanged || summaryInvalid) {
          if (_hasActiveDependentTasks(list, saved.id)) {
            return { ok: false, error: "Resolve dependent tasks before modifying an approved task." };
          }
          if (subjectChanged) {
            saved = _normalizeTask(
              {
                ...saved,
                status: "proposed",
                resultSummary: "",
                completedBy: "",
                approvedSubject: "",
                upstreamSubject: "",
                promptTaskGrant: null,
                reapprovalRequired: true,
                revocationReason: "subject_changed",
                revokedSummary: String(list[idx].resultSummary || "").trim(),
                revokedArtifactId: String(list[idx].artifactId || "").trim(),
              },
              idx,
              bucket
            );
          } else {
            saved = _normalizeTask(
              {
                ...saved,
                status: "review_gate",
                completedBy: "",
                approvedSubject: "",
              },
              idx,
              bucket
            );
          }
        }
      }
      list[idx] = saved;
    } else {
      const explicitAssignee = String(task.assignee ?? "").trim().toLowerCase();
      if (!explicitAssignee && String(task.targetSessionId || "").trim()) {
        return {
          ok: false,
          error: "Specifying targetSessionId requires an explicit assignee harness.",
        };
      }
      saved = _normalizeTask(
        {
          ...task,
          ...(goal && !task.goal ? { goal } : {}),
        },
        list.length,
        bucket
      );
      list.push(saved);
    }
    if (!VALID_TASK_HARNESSES.has(saved.assignee))
      return { ok: false, error: `Unsupported task assignee: ${saved.assignee}` };
    if (saved.permission === "workspace-write" && saved.assignee !== "codex")
      return { ok: false, error: "Editing requires Codex" };
    if (saved.checkpointRequired && saved.status !== "proposed")
      return { ok: false, error: "Checkpoints require human approval in Nexus" };
    const board = _writeTaskState(
      projectPath,
      projectName,
      {
        workflow: prev.workflow,
        goal: goal || prev.goal,
        tasks: list,
        ...(prev.reviewLoop ? { reviewLoop: prev.reviewLoop } : {}),
        ...(prev.recentRequestIds ? { recentRequestIds: prev.recentRequestIds } : {}),
        ...(prev.priorCycleIds ? { priorCycleIds: prev.priorCycleIds } : {}),
      },
      baseHome
    );
    return { ok: true, task: saved, board };
  });
}

// 供用户在 Nexus 工作流看板内原地临时改派模型（如改由 Claude 审查或编写代码）、修改步骤内容、调整先后依赖或临时追加后续步骤
function editWorkflowTaskFromNexus({
  projectPath = "",
  projectName = "",
  mode = "edit",
  taskId = "",
  expectedTaskVersion = "",
  assignee = "",
  title,
  dependsOn,
  targetSessionId,
  targetSessionTitle,
  baseHome = HOME,
} = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { tasksFile } = bucket;
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, "workflow", bucket);
    if (prev.workflow && ["running", "stopping"].includes(prev.workflow.phase)) {
      return { ok: false, error: "Pause the running workflow step before reassigning or editing steps." };
    }
    const list = [...prev.tasks];
    const cleanAssignee = String(assignee || "").trim().toLowerCase();
    if (cleanAssignee && !VALID_TASK_HARNESSES.has(cleanAssignee)) {
      return { ok: false, error: `Unsupported assistant: ${cleanAssignee}` };
    }
    const activeCycleId = String(
      prev.reviewLoop?.cycleId ||
        list.filter((t) => t && t.status !== "done").at(-1)?.cycleId ||
        list.at(-1)?.cycleId ||
        ""
    ).trim();

    if (mode === "add") {
      const nextAssignee = cleanAssignee || "claude";
      const cleanStepTitle = cleanTitle(String(title ?? ""), "", 120);
      if (!cleanStepTitle) {
        return { ok: false, error: "Enter what this step should do." };
      }
      const fallbackDep = list.length > 0 ? [list[list.length - 1].id] : [];
      const rawDeps = Array.isArray(dependsOn) ? dependsOn : fallbackDep;
      const cleanSid = String(targetSessionId || "").trim();
      const created = _normalizeTask(
        {
          id: `step-${list.length + 1}-${randomUUID().slice(0, 6)}`,
          title: cleanStepTitle,
          assignee: nextAssignee,
          permission: "review",
          checkpointRequired: false,
          status: "proposed",
          dependsOn: rawDeps,
          targetSessionId: cleanSid,
          targetSessionTitle: cleanSid ? String(targetSessionTitle || "").trim() : "",
          ...(activeCycleId ? { cycleId: activeCycleId } : {}),
        },
        list.length,
        bucket
      );
      list.push(created);
      try {
        validateTaskGraph(list);
      } catch (err) {
        const msg = String(err?.message || err);
        return { ok: false, ...( /cycle/i.test(msg) ? { code: "TASK_CYCLE" } : {}), error: msg };
      }
      const board = _writeTaskState(
        projectPath,
        projectName,
        {
          workflow: prev.workflow,
          goal: prev.goal,
          tasks: list,
          ...(prev.reviewLoop ? { reviewLoop: prev.reviewLoop } : {}),
          ...(prev.recentRequestIds ? { recentRequestIds: prev.recentRequestIds } : {}),
          ...(prev.priorCycleIds ? { priorCycleIds: prev.priorCycleIds } : {}),
        },
        baseHome
      );
      const cardVersion = taskCardVersion(board.goal, created, bucket);
      return { ok: true, created: true, task: { ...created, cardVersion }, cardVersion, board };
    }

    const idx = taskId ? list.findIndex((x) => x.id === taskId) : -1;
    if (idx < 0) return { ok: false, error: `Workflow step not found: ${taskId}` };
    const existing = list[idx];
    const currentCardVer = taskCardVersion(prev.goal, existing, bucket);
    if (expectedTaskVersion && expectedTaskVersion !== currentCardVer) {
      return { ok: false, error: "This step changed in another window. Review the refreshed workflow board." };
    }
    if (existing.dispatch) {
      return { ok: false, error: "Confirm or clear the pending Side Chat delivery before editing this step." };
    }

    const nextAssignee = cleanAssignee || existing.assignee;
    const assigneeChanged = nextAssignee !== existing.assignee;
    const nextTitle = title !== undefined ? cleanTitle(String(title ?? ""), "", 120) : existing.title;
    if (!nextTitle) {
      return { ok: false, error: "Step description cannot be empty." };
    }
    const nextDependsOn = Array.isArray(dependsOn)
      ? [...new Set(dependsOn.map((d) => String(d || "").trim()).filter((d) => d))]
      : existing.dependsOn;
    if (nextDependsOn.includes(existing.id)) {
      return { ok: false, code: "TASK_CYCLE", error: "Task dependencies contain a cycle" };
    }
    const depsChanged = JSON.stringify(nextDependsOn) !== JSON.stringify(existing.dependsOn || []);
    const titleChanged = nextTitle !== existing.title;

    let nextSessionId = existing.targetSessionId || "";
    let nextSessionTitle = existing.targetSessionTitle || "";
    if (targetSessionId !== undefined) {
      nextSessionId = String(targetSessionId || "").trim();
      nextSessionTitle = nextSessionId ? String(targetSessionTitle || "").trim() : "";
    } else if (assigneeChanged) {
      nextSessionId = "";
      nextSessionTitle = "";
    }
    const sessionChanged = nextSessionId !== (existing.targetSessionId || "");
    const nextPermission =
      existing.permission === "workspace-write" && nextAssignee !== "codex" ? "review" : existing.permission;

    const subjectMutated = assigneeChanged || titleChanged || depsChanged || sessionChanged;
    const wasExecutedOrApproved = ["approved", "in_progress", "review_gate", "done"].includes(existing.status);

    const saved = _normalizeTask(
      {
        ...existing,
        title: nextTitle,
        assignee: nextAssignee,
        permission: nextPermission,
        dependsOn: nextDependsOn,
        targetSessionId: nextSessionId,
        targetSessionTitle: nextSessionTitle,
        ...(subjectMutated && wasExecutedOrApproved
          ? {
              status: "proposed",
              resultSummary: "",
              completedBy: "",
              approvedSubject: "",
              upstreamSubject: "",
              promptTaskGrant: null,
              ...(existing.status === "done"
                ? {
                    reapprovalRequired: true,
                    revocationReason: assigneeChanged ? "assignee_changed" : "subject_changed",
                    revokedSummary: String(existing.resultSummary || "").trim(),
                    revokedArtifactId: String(existing.artifactId || "").trim(),
                  }
                : {}),
            }
          : {}),
      },
      idx,
      bucket
    );
    list[idx] = saved;

    // 先校验有向无环拓扑结构（防止存在环时级联降级异常），再级联失效下游依赖，最后校验完整状态前置约束
    const checkGraph = _buildTaskGraphIndex(list);
    const { placedCount } = _computeTopologicalOrder(list, null, checkGraph);
    if (placedCount !== list.length) {
      return { ok: false, code: "TASK_CYCLE", error: "Task dependencies contain a cycle" };
    }

    if (subjectMutated && existing.status === "done") {
      invalidateDependentsOnUpstreamChange(list, [saved.id], bucket, Date.now(), "upstream_changed");
    }

    try {
      validateTaskGraph(list);
    } catch (err) {
      const msg = String(err?.message || err);
      return { ok: false, ...( /cycle/i.test(msg) ? { code: "TASK_CYCLE" } : {}), error: msg };
    }

    let nextLoop = prev.reviewLoop;
    if (subjectMutated && nextLoop?.enabled) {
      if (saved.id === nextLoop.reviewerTaskId && ["awaiting_release_gate", "released"].includes(nextLoop.phase)) {
        nextLoop = applyReviewLoopTransition(nextLoop, "await_re_review", { now: Date.now() });
      } else if (saved.id === nextLoop.builderTaskId && existing.status === "done") {
        nextLoop = { ...nextLoop, phase: "awaiting_builder", updatedAt: Date.now() };
      }
    }

    let nextWorkflow = prev.workflow;
    if (
      nextWorkflow &&
      nextWorkflow.taskId === saved.id &&
      ["approval", "paused", "failed"].includes(nextWorkflow.phase) &&
      assigneeChanged
    ) {
      nextWorkflow = { ...nextWorkflow, engine: nextAssignee };
    }

    const board = _writeTaskState(
      projectPath,
      projectName,
      {
        workflow: nextWorkflow,
        goal: prev.goal,
        tasks: list,
        ...(nextLoop ? { reviewLoop: nextLoop } : {}),
        ...(prev.recentRequestIds ? { recentRequestIds: prev.recentRequestIds } : {}),
        ...(prev.priorCycleIds ? { priorCycleIds: prev.priorCycleIds } : {}),
      },
      baseHome
    );
    const cardVersion = taskCardVersion(board.goal, saved, bucket);
    return {
      ok: true,
      task: { ...saved, cardVersion },
      cardVersion,
      assigneeChanged,
      sessionChanged,
      board,
    };
  });
}

// 在磁盘锁中预留一次外部派单，跨窗口共享；同时快照当前看板版本、任务版本与上游交付指纹供结清与回传校验
function claimProjectTaskDispatch({ projectPath, projectName = "", taskId, expectedTaskVersion, baseHome = HOME }) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { tasksFile } = bucket;
  return withFileLockSync(tasksFile, () => {
    const board = _readTaskState(projectPath, projectName, baseHome, true, bucket);
    validateTaskGraph(board.tasks);
    const task = board.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    const preDispatchTaskVersion = taskCardVersion(board.goal, task, bucket);
    // 旧窗口的「核对」按钮不能在另一窗口已解除预留后变成「发送」，也不能确认新一轮投递。
    if (expectedTaskVersion !== preDispatchTaskVersion) {
      return { ok: false, error: "This task or goal changed in another window. Check the refreshed task board." };
    }
    if (task.dispatch && !hasLiveDispatch(task)) return { ok: false, unresolved: task.dispatch };
    if (task.permission === "workspace-write")
      return { ok: false, error: "Run this editing step through Workflow for scoped approval" };
    if (task.dispatch || !["proposed", "approved"].includes(task.status)) {
      return { ok: false, error: `Task "${task.title}" is already active, completed, or awaiting dispatch confirmation.` };
    }
    if (task.checkpointRequired && task.status !== "approved")
      return { ok: false, error: "Approve this checkpoint in Nexus first" };
    const blocked = blockedBy(board.tasks, task);
    if (blocked.length) return { ok: false, error: `Complete the prerequisites first: ${blocked.join(", ")}` };
    const doneSet = new Set(board.tasks.filter((t) => t.status === "done" && !t.dispatch).map((t) => t.id));
    const upstreamResults = (task.dependsOn || [])
      .map((depId) => board.tasks.find((t) => t.id === depId))
      .filter((t) => t && doneSet.has(t.id) && t.resultSummary);
    const preDispatchBoardVersion = taskCardVersion(projectPath, board, bucket);
    const preSendContentDigest = computeBoardContentDigest(board, bucket);
    const upstreamSubject = computeTaskUpstreamSubject(board.tasks, task, bucket);
    const taskSubject = computeTaskApprovalSubject(task, bucket);
    const now = Date.now();
    const token = randomUUID();
    delete task.promptTaskGrant;
    task.dispatchSeq = (Number(task.dispatchSeq) || 0) + 1;
    task.dispatch = {
      token,
      phase: "pending",
      state: "sending",
      pid: process.pid,
      at: now,
      previousStatus: task.status,
      boardUpdatedAt: Number(board.updatedAt || now),
      promptBoardVersion: preDispatchBoardVersion,
      promptTaskVersion: preDispatchTaskVersion,
      preSendContentDigest,
      ...(upstreamSubject ? { upstreamSubject } : {}),
      taskSubject,
    };
    _writeTaskState(projectPath, projectName, board, baseHome);
    return {
      ok: true,
      goal: task.goal || board.goal,
      task,
      token,
      upstreamResults,
      promptBoardVersion: preDispatchBoardVersion,
      promptTaskVersion: preDispatchTaskVersion,
    };
  });
}

const MANUAL_CONFIRM_VIAS = new Set(["clipboard-fallback", "prefill", "terminal"]);
const AWAITING_CONFIRM_OUTCOMES = new Set(["unknown", "uncertain", "prefill", "clipboard-fallback", "terminal"]);

// 单一纯函数判定单步任务派发回执：要求明确具备收件会话 ID 且与预期绑定一致方可判为 sent；缺少会话 ID、绑定不符或仅预填一律保留待核对
function classifyTaskDeliveryReceipt(receipt, expectedSessionId = "", { requireSessionId = false } = {}) {
  const expectedSid = String(expectedSessionId || "").trim();
  const actualSid = String(receipt?.sessionId || "").trim();
  const sessionMatched = !expectedSid || (Boolean(actualSid) && actualSid === expectedSid);
  const effectiveSid = sessionMatched ? actualSid || expectedSid : "";
  const sessionMismatch = Boolean(expectedSid && actualSid && actualSid !== expectedSid);
  const manualVia = MANUAL_CONFIRM_VIAS.has(receipt?.via);
  if (receipt?.ok && manualVia) {
    return {
      outcome: receipt.via,
      deliveredSid: effectiveSid,
      exactMatch: sessionMatched,
      sessionMismatch: false,
    };
  }
  if (receipt?.accepted === true && !receipt?.uncertain && !manualVia) {
    if (sessionMatched && (!requireSessionId || Boolean(effectiveSid))) {
      return {
        outcome: "sent",
        deliveredSid: effectiveSid,
        exactMatch: true,
        sessionMismatch: false,
      };
    }
    return {
      outcome: "unknown",
      deliveredSid: "",
      exactMatch: false,
      sessionMismatch,
    };
  }
  if (receipt?.dispatched === false && !receipt?.uncertain && receipt?.accepted !== true) {
    return {
      outcome: "not_sent",
      deliveredSid: "",
      exactMatch: sessionMatched,
      sessionMismatch: false,
    };
  }
  return {
    outcome: "unknown",
    deliveredSid: sessionMatched ? actualSid : "",
    exactMatch: sessionMatched,
    sessionMismatch,
  };
}

// 纯计算：按编队角色契约对齐任务卡的模型、会话、写权限、检查点与角色依赖映射，并按调用方失效策略处理旧批准状态（供契约保存与派发回滚共用）
function alignTaskWithCharterRole(
  task,
  matchedRole,
  {
    allTasks = [],
    latestTaskIdByRole = new Map(),
    isLoopReviewer = false,
    revokeStatuses = ["approved", "in_progress"],
    clearEmptySessionFields = false,
  } = {}
) {
  if (!matchedRole) {
    return { task, actorOrGateChanged: true, changed: false, revokedApproval: false, wasReviewGate: false };
  }
  const nextPerm = matchedRole.permission === "workspace-write" ? "workspace-write" : "review";
  const nextCheckpoint = Boolean(isLoopReviewer || matchedRole.checkpointRequired || nextPerm === "workspace-write");
  const nextSessionId = matchedRole.sessionId || "";
  const nextSessionTitle = matchedRole.sessionTitle || "";
  const nonRoleDeps = (task.dependsOn || []).filter((depId) => {
    const depTask = allTasks.find((x) => x && x.id === depId);
    return depTask && !depTask.role;
  });
  const roleDeps = (matchedRole.dependsOn || [])
    .map((depRoleId) => latestTaskIdByRole.get(depRoleId))
    .filter((depTaskId) => depTaskId && depTaskId !== task.id);
  const nextDependsOn = [...new Set([...nonRoleDeps, ...roleDeps])];
  const prevDepSet = new Set(task.dependsOn || []);
  const nextDepSet = new Set(nextDependsOn);
  const depsChanged =
    prevDepSet.size !== nextDepSet.size || [...nextDepSet].some((depId) => !prevDepSet.has(depId));
  const resolvedDependsOn = depsChanged ? nextDependsOn : task.dependsOn || [];
  const actorOrGateChanged =
    task.assignee !== matchedRole.harness ||
    (task.targetSessionId || "") !== nextSessionId ||
    task.permission !== nextPerm ||
    Boolean(task.checkpointRequired) !== nextCheckpoint ||
    depsChanged;
  const changed = actorOrGateChanged || (task.targetSessionTitle || "") !== nextSessionTitle;
  if (!changed && !clearEmptySessionFields) {
    return { task, actorOrGateChanged: false, changed: false, revokedApproval: false, wasReviewGate: false };
  }
  const wasReviewGate = task.status === "review_gate";
  const revokedApproval = actorOrGateChanged && revokeStatuses.includes(task.status);
  const updated = {
    ...task,
    assignee: matchedRole.harness,
    permission: nextPerm,
    checkpointRequired: nextCheckpoint,
    dependsOn: resolvedDependsOn,
  };
  if (clearEmptySessionFields) {
    if (nextSessionId) updated.targetSessionId = nextSessionId;
    else delete updated.targetSessionId;
    if (nextSessionTitle) updated.targetSessionTitle = nextSessionTitle;
    else delete updated.targetSessionTitle;
  } else {
    updated.targetSessionId = nextSessionId;
    updated.targetSessionTitle = nextSessionTitle;
  }
  if (revokedApproval) {
    updated.status = "proposed";
    if (wasReviewGate) updated.resultSummary = "";
    updated.approvedSubject = "";
    updated.reapprovalRequired = true;
    updated.revocationReason = "subject_changed";
    delete updated.completedBy;
    delete updated.pendingSubject;
    delete updated.upstreamSubject;
    delete updated.promptTaskGrant;
  }
  return { task: updated, actorOrGateChanged, changed, revokedApproval, wasReviewGate };
}

// 在已持有 tasksFile -> charterFile 双锁内通过崩溃恢复日志原子落盘看板与契约双文件，异常时立即执行恢复日志回滚或前滚；charterFirst 仅用于建组/替换提交点保持 tasks 为最终提交点
function commitTasksAndCharterWithJournal({
  bucketDir,
  tasksFile,
  charterFile,
  nextTaskState,
  targetCharterText,
  serializeOptions,
  charterFirst = false,
}) {
  const hadCharterFile = fs.existsSync(charterFile);
  const previousCharterText = hadCharterFile ? fs.readFileSync(charterFile, "utf8") : null;
  const { next: savedBoard, text: targetTasksText } = _serializeTaskState(nextTaskState, serializeOptions);
  const pendingFile = path.join(bucketDir, "squad-commit.pending.json");
  atomicWriteTextSync(
    pendingFile,
    JSON.stringify({
      version: 1,
      hadCharterFile,
      previousCharterText,
      targetCharterText,
      targetTasksText,
    }) + "\n",
    { defaultMode: 0o600 }
  );
  try {
    if (charterFirst) {
      atomicWriteTextSync(charterFile, targetCharterText, { defaultMode: 0o600 });
      atomicWriteTextSync(tasksFile, targetTasksText, { defaultMode: 0o600 });
    } else {
      atomicWriteTextSync(tasksFile, targetTasksText, { defaultMode: 0o600 });
      atomicWriteTextSync(charterFile, targetCharterText, { defaultMode: 0o600 });
    }
  } catch (err) {
    try {
      recoverPendingSquadCommit(bucketDir);
    } catch {}
    throw err;
  }
  fs.rmSync(pendingFile, { force: true });
  return savedBoard;
}

// 在锁内将闭环回滚快照与最新编队契约同步恢复（供手动/自动投递未送达回滚单一路径复用）
function _applyLoopRollbackUnlocked(state, loopRollback, curCharter) {
  const roleById = new Map(
    !curCharter?.cleared && Array.isArray(curCharter?.roles) ? curCharter.roles.map((r) => [r.id, r]) : []
  );
  const activeCycleId = String(loopRollback.prevReviewLoop?.cycleId || state.reviewLoop?.cycleId || "").trim();
  const taggedCycleTasks = activeCycleId ? state.tasks.filter((t) => t && t.cycleId === activeCycleId) : [];
  const untaggedTasks = activeCycleId ? state.tasks.filter((t) => t && !t.cycleId) : state.tasks;
  const latestTaskIdByRole = new Map();
  if (taggedCycleTasks.length > 0) {
    const untaggedByRole = new Map();
    for (const t of untaggedTasks) {
      if (!t?.role || !t.id) continue;
      untaggedByRole.set(t.role, (untaggedByRole.get(t.role) || []).concat(t.id));
    }
    for (const [rId, ids] of untaggedByRole.entries()) {
      if (ids.length === 1) latestTaskIdByRole.set(rId, ids[0]);
    }
    for (const t of taggedCycleTasks) {
      if (t?.role && t.id) latestTaskIdByRole.set(t.role, t.id);
    }
  } else {
    for (const t of untaggedTasks) {
      if (t?.role && t.id) latestTaskIdByRole.set(t.role, t.id);
    }
  }
  const syncRestored = (restored, liveBeforeRestore, isLoopReviewer = false) => {
    const copy = JSON.parse(JSON.stringify(restored));
    if (
      liveBeforeRestore &&
      copy.id === loopRollback.builderTaskId &&
      typeof loopRollback.submittedBuilderSummary === "string" &&
      String(liveBeforeRestore.resultSummary || "").trim() &&
      liveBeforeRestore.resultSummary !== loopRollback.submittedBuilderSummary
    ) {
      copy.resultSummary = liveBeforeRestore.resultSummary;
    }
    const matchedRole = copy.role ? roleById.get(copy.role) : null;
    if (!matchedRole) return copy;
    return alignTaskWithCharterRole(copy, matchedRole, {
      allTasks: state.tasks,
      latestTaskIdByRole,
      isLoopReviewer,
      revokeStatuses: ["approved", "in_progress"],
      clearEmptySessionFields: true,
    }).task;
  };
  const reopenedIds = [];
  for (const [prevSnap, targetId, isReviewer] of [
    [loopRollback.prevBuilderTask, loopRollback.builderTaskId, false],
    [loopRollback.prevReviewerTask, loopRollback.reviewerTaskId, Boolean(loopRollback.prevReviewLoop?.enabled)],
  ]) {
    if (!prevSnap || !targetId) continue;
    const tIdx = state.tasks.findIndex((t) => t.id === targetId);
    if (tIdx >= 0) {
      const wasDone = state.tasks[tIdx].status === "done";
      state.tasks[tIdx] = syncRestored(prevSnap, state.tasks[tIdx], isReviewer);
      if (wasDone && state.tasks[tIdx].status !== "done") reopenedIds.push(state.tasks[tIdx].id);
    }
  }
  if (loopRollback.prevReviewLoop) {
    state.reviewLoop = JSON.parse(JSON.stringify(loopRollback.prevReviewLoop));
  } else {
    delete state.reviewLoop;
  }
  if (reopenedIds.length > 0) {
    cascadeResetTransitiveDependents(state.tasks, reopenedIds, Date.now(), "delivery_rollback");
  }
}

// 写入多任务紧急待核对回执兜底（按 taskId+token 合并保留，兼容旧单条格式），确保主看板落盘故障后下次读取仍能恢复全部待核对锁与收件会话 ID
function _writeFallbackUncertainReceipt(bucketDir, task, sessionId, updatedAt = Date.now(), phase = "uncertain") {
  const fallbackReceiptFile = path.join(bucketDir, "squad-receipt-fallback.json");
  const token = String(task?.dispatch?.token || "").trim();
  const taskId = String(task?.id || "").trim();
  if (!taskId || !token) return;
  try {
    let existing = [];
    try {
      existing = _readFallbackUncertainReceipts(fallbackReceiptFile);
    } catch {}
    const byKey = new Map(existing.map((r) => [`${r.taskId}\0${r.token}`, r]));
    const key = `${taskId}\0${token}`;
    const prev = byKey.get(key);
    byKey.set(key, {
      taskId,
      token,
      sessionId: String(sessionId || prev?.sessionId || "").trim(),
      phase: String(phase || prev?.phase || "uncertain").trim() || "uncertain",
      updatedAt: Number(updatedAt) || Date.now(),
    });
    atomicWriteTextSync(
      fallbackReceiptFile,
      JSON.stringify({ version: 2, receipts: [...byKey.values()] }) + "\n",
      { defaultMode: 0o600 }
    );
  } catch {}
}

// 统一同步同角色未绑定任务卡的首次会话绑定（对已批准/执行中的同伴卡同步撤回旧批准状态，供收件结清与角色通知共用）
function syncUnboundRoleTasks(tasks, boundRoleSessions, { excludeTaskId = "" } = {}) {
  let mutated = false;
  const nextTasks = (Array.isArray(tasks) ? tasks : []).map((t) => {
    const boundInfo = t?.role && boundRoleSessions ? boundRoleSessions.get(t.role) : null;
    if (
      !boundInfo ||
      (excludeTaskId && t.id === excludeTaskId) ||
      t.dispatch ||
      t.targetSessionId ||
      t.assignee !== boundInfo.harness ||
      !["proposed", "approved", "in_progress"].includes(t.status)
    ) {
      return t;
    }
    mutated = true;
    const revokeApproval = ["approved", "in_progress"].includes(t.status);
    if (!revokeApproval) {
      return { ...t, targetSessionId: boundInfo.sessionId };
    }
    return _revokeTaskApprovalState(
      { ...t, targetSessionId: boundInfo.sessionId },
      { demoteExec: true, reason: "subject_changed" }
    );
  });
  return { tasks: nextTasks, mutated };
}

// 通过崩溃恢复事务日志将已确认收件（含正常收件与上游变更/受阻收件）的 tasks.json、提示版本授权与契约续绑统一原子落盘；失败降级绝不污染同伴任务
function _commitDeliveredTaskReceiptUnlocked(
  scope,
  baseState,
  nextState,
  prevTask,
  settledTask,
  { cleanSid = "", updatedCharter = null, grantPromptVersion = "", clearStaleGrant = false, preserveUpdatedAt = 0 } = {}
) {
  const { projectPath, projectName, baseHome, bucket } = scope;
  const { dir: bucketDir, tasksFile } = bucket;
  const charterFile = path.join(bucketDir, "charter.json");
  const grantFile = path.join(bucketDir, "loop-prompt-version.json");
  const pendingFile = path.join(bucketDir, "squad-commit.pending.json");
  const serializeOpts = preserveUpdatedAt > 0 ? { preserveUpdatedAt } : {};
  const { next: savedBoard, text: targetTasksText } = _serializeTaskState(nextState, serializeOpts);
  const settledBoardVersion = taskCardVersion(projectPath, savedBoard, bucket);
  const hadCharterFile = fs.existsSync(charterFile);
  const previousCharterText = hadCharterFile ? fs.readFileSync(charterFile, "utf8") : null;
  const targetCharterText = updatedCharter ? JSON.stringify(updatedCharter, null, 2) + "\n" : null;
  const hadGrantFile = fs.existsSync(grantFile);
  const previousGrantText = hadGrantFile ? fs.readFileSync(grantFile, "utf8") : null;
  const targetGrantText =
    grantPromptVersion && settledBoardVersion !== grantPromptVersion
      ? JSON.stringify(
          {
            cycleId: savedBoard.reviewLoop?.cycleId || "",
            round: savedBoard.reviewLoop?.round || 0,
            taskId: settledTask.id,
            promptBoardVersion: grantPromptVersion,
            settledBoardVersion,
          },
          null,
          2
        ) + "\n"
      : null;
  const previousTasksText = fs.existsSync(tasksFile) ? fs.readFileSync(tasksFile, "utf8") : null;
  const idx = baseState.tasks.findIndex((t) => t.id === prevTask.id);
  const persistUncertainFallback = () => {
    const fallbackTasks = [...baseState.tasks];
    if (idx >= 0) {
      fallbackTasks[idx] = {
        ...prevTask,
        dispatch: {
          ...prevTask.dispatch,
          state: "uncertain",
          phase: "uncertain",
          updatedAt: Date.now(),
          ...(cleanSid ? { sessionId: cleanSid } : {}),
        },
      };
    }
    _writeTaskState(projectPath, projectName, { ...baseState, tasks: fallbackTasks }, baseHome);
  };

  try {
    atomicWriteTextSync(
      pendingFile,
      JSON.stringify({
        version: 1,
        commitDeliveredReceipt: true,
        deliveredTaskId: settledTask.id,
        deliveredRecipientSessionId: cleanSid,
        previousTasksText,
        hadCharterFile,
        previousCharterText,
        hadGrantFile,
        previousGrantText,
        targetTasksText,
        ...(targetGrantText ? { targetGrantText } : {}),
        ...(targetCharterText ? { targetCharterText } : {}),
      }) + "\n",
      { defaultMode: 0o600 }
    );
  } catch (pendingErr) {
    try {
      persistUncertainFallback();
    } catch {
      _writeFallbackUncertainReceipt(bucketDir, prevTask, cleanSid);
    }
    throw pendingErr;
  }

  try {
    atomicWriteTextSync(tasksFile, targetTasksText, { defaultMode: 0o600 });
    if (targetGrantText) {
      atomicWriteTextSync(grantFile, targetGrantText, { defaultMode: 0o600 });
    } else if (hadGrantFile && clearStaleGrant) {
      fs.rmSync(grantFile, { force: true });
    }
    if (targetCharterText) atomicWriteTextSync(charterFile, targetCharterText, { defaultMode: 0o600 });
    fs.rmSync(pendingFile, { force: true });
  } catch (writeErr) {
    const diskTasksNow = fs.existsSync(tasksFile) ? fs.readFileSync(tasksFile, "utf8") : null;
    if (diskTasksNow !== targetTasksText) {
      try {
        persistUncertainFallback();
        fs.rmSync(pendingFile, { force: true });
      } catch {}
    }
    throw writeErr;
  }

  if (projectPath && cleanSid) {
    try {
      recordHandoff({
        projectPath,
        targetHarness: prevTask.assignee,
        targetSessionId: prevTask.targetSessionId || undefined,
        sessionId: cleanSid,
        taskId: prevTask.id,
        mode: prevTask.targetSessionId ? "continue" : "auto",
        baseHome,
      });
    } catch {}
  }

  return {
    settled: true,
    board: sharedBoard(savedBoard),
    boardVersion: settledBoardVersion,
    charter: updatedCharter,
  };
}

// 在收件确认时计算编队角色首次会话续绑、版本通知时间戳与同角色待执行卡目标会话的新列表（不原地修改原状态，防止失败降级污染同伴卡）
function _syncDeliveredRoleBindingUnlocked(curCharter, tasks, curTask, cleanRole, cleanSid, charterRevision) {
  const activeRoles = !curCharter?.cleared && Array.isArray(curCharter?.roles) ? curCharter.roles : [];
  const liveRole = cleanRole ? activeRoles.find((r) => String(r?.id || "").trim().toLowerCase() === cleanRole) || null : null;
  let updatedCharter = null;
  let newlyBoundRoleSid = "";
  if (curCharter && !curCharter.cleared && liveRole && (cleanSid || liveRole.sessionId)) {
    const now = Date.now();
    const revMatches = charterRevision === undefined || Number(charterRevision) === (curCharter.revision || 1);
    let charterMutated = false;
    const nextRoles = activeRoles.map((r) => {
      if (String(r?.id || "").trim().toLowerCase() !== cleanRole) return r;
      if (r.sessionId && cleanSid && r.sessionId !== cleanSid) return r;
      const boundSid = r.sessionId || cleanSid;
      if (!r.sessionId && cleanSid) newlyBoundRoleSid = cleanSid;
      const nextRoleObj = {
        ...r,
        ...(boundSid ? { sessionId: boundSid } : {}),
        ...(revMatches ? { notifiedRevision: curCharter.revision || 1, notifiedAt: now } : {}),
      };
      if (JSON.stringify(nextRoleObj) !== JSON.stringify(r)) charterMutated = true;
      return nextRoleObj;
    });
    if (charterMutated) {
      updatedCharter = { ...curCharter, roles: nextRoles };
    }
  }
  const nextTasks =
    newlyBoundRoleSid && cleanRole
      ? syncUnboundRoleTasks(
          tasks,
          new Map([[cleanRole, { harness: curTask.assignee, sessionId: newlyBoundRoleSid }]]),
          { excludeTaskId: curTask.id }
        ).tasks
      : [...tasks];
  return { updatedCharter, newlyBoundRoleSid, nextTasks };
}

// 单一权威任务收件结清事务：在 tasksFile -> charterFile 双锁内统一处理回执落盘、未绑定角色续绑、提示版本授权与上游换件校验
function settleProjectTaskDelivery({
  projectPath = "",
  projectName = "",
  roleId = "",
  taskId = "",
  charterRevision,
  token = "",
  outcome = "not_sent",
  sessionId = "",
  baseHome = HOME,
} = {}) {
  const awaitingConfirmation = AWAITING_CONFIRM_OUTCOMES.has(outcome);
  if (!token || (!projectPath && !projectName) || (!awaitingConfirmation && outcome !== "sent" && outcome !== "not_sent")) {
    return null;
  }
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { dir: bucketDir, tasksFile } = bucket;
  const charterFile = path.join(bucketDir, "charter.json");
  const scope = { projectPath, projectName, baseHome, bucket };

  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () => {
      const state = _readTaskState(projectPath, projectName, baseHome, false, bucket);
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      const curTask = idx >= 0 ? state.tasks[idx] : null;
      if (!curTask || curTask.dispatch?.token !== token) {
        return { settled: false, board: sharedBoard(state), charter: null };
      }
      const curCharter = readJsonStore(charterFile, null, {
        forUpdate: true,
        validate: (d) => Boolean(d && typeof d === "object" && Array.isArray(d.roles)),
      });
      const loopRollback = curTask.dispatch.loopRollback;
      const cleanSid = String(sessionId || curTask.dispatch.sessionId || "").trim();
      const writeTasksOnly = (extra = {}) => {
        const savedBoard = _writeTaskState(projectPath, projectName, state, baseHome);
        return {
          settled: true,
          board: sharedBoard(savedBoard),
          boardVersion: taskCardVersion(projectPath, savedBoard, bucket),
          charter: null,
          ...extra,
        };
      };
      const settleAsUncertain = (nextPhase) => {
        const updatedAt = Date.now();
        state.tasks[idx] = {
          ...curTask,
          dispatch: {
            ...curTask.dispatch,
            state: "uncertain",
            phase: nextPhase,
            updatedAt,
            ...(cleanSid ? { sessionId: cleanSid } : {}),
          },
        };
        try {
          return writeTasksOnly();
        } catch (writeErr) {
          _writeFallbackUncertainReceipt(bucketDir, curTask, cleanSid, updatedAt, nextPhase);
          throw writeErr;
        }
      };

      if (outcome === "not_sent") {
        if (loopRollback && typeof loopRollback === "object") {
          _applyLoopRollbackUnlocked(state, loopRollback, curCharter);
          return writeTasksOnly({ rolledBack: true });
        }
        delete curTask.dispatch;
        return writeTasksOnly();
      }

      if (awaitingConfirmation) {
        return settleAsUncertain(outcome === "uncertain" || loopRollback ? "uncertain" : outcome);
      }

      const cleanRole = String(roleId || curTask.role || "").trim().toLowerCase();
      const activeRoles = !curCharter?.cleared && Array.isArray(curCharter?.roles) ? curCharter.roles : [];
      const liveRole = cleanRole ? activeRoles.find((r) => String(r?.id || "").trim().toLowerCase() === cleanRole) || null : null;
      if (
        (curTask.targetSessionId && cleanSid && curTask.targetSessionId !== cleanSid) ||
        (liveRole &&
          (liveRole.harness !== curTask.assignee || (liveRole.sessionId && cleanSid && liveRole.sessionId !== cleanSid)))
      ) {
        return settleAsUncertain("uncertain");
      }

      const preBindPreview = JSON.parse(JSON.stringify(state));
      delete preBindPreview.tasks[idx].dispatch;
      const reservedUpdatedAt = Number(curTask.dispatch?.boardUpdatedAt || 0);
      const reservedPromptVersion = String(curTask.dispatch?.promptBoardVersion || "");
      const reservedPromptTaskVersion = String(curTask.dispatch?.promptTaskVersion || "");
      const reservedContentDigest = String(curTask.dispatch?.preSendContentDigest || "");
      const timestampUnchanged = Boolean(reservedUpdatedAt > 0 && state.updatedAt === reservedUpdatedAt);
      const contentUnchanged = reservedContentDigest
        ? computeBoardContentDigest(preBindPreview, bucket) === reservedContentDigest
        : timestampUnchanged;

      const prereqsBlocked = blockedBy(state.tasks, curTask).length > 0;
      const hadUpstreamDeps = Array.isArray(curTask.dependsOn) && curTask.dependsOn.length > 0;
      const liveUpstreamSubject = hadUpstreamDeps ? computeTaskUpstreamSubject(state.tasks, curTask, bucket) : "";
      const upstreamSuperseded = Boolean(
        !prereqsBlocked &&
          hadUpstreamDeps &&
          (curTask.dispatch?.deliveredWhileBlocked ||
            (curTask.dispatch?.upstreamSubject && curTask.dispatch.upstreamSubject !== liveUpstreamSubject))
      );

      const { updatedCharter, newlyBoundRoleSid, nextTasks } = _syncDeliveredRoleBindingUnlocked(
        curCharter,
        state.tasks,
        curTask,
        cleanRole,
        cleanSid,
        charterRevision
      );

      // 仅当任务最终会话 ID、角色 ID 与模型厂商全部与当前契约匹配时同步最新会话显示名，绝不跨会话改绑
      const syncMatchedSessionTitle = (targetTask) => {
        const finalSid = String(targetTask?.targetSessionId || "").trim();
        const taskRole = String(targetTask?.role || "").trim().toLowerCase();
        if (!finalSid || !liveRole || !taskRole || taskRole !== String(liveRole.id || "").trim().toLowerCase()) {
          return false;
        }
        if (liveRole.harness !== targetTask.assignee || liveRole.sessionId !== finalSid) return false;
        const nextTitle = cleanTitle(liveRole.sessionTitle || "", "", 120);
        const prevTitle = String(targetTask.targetSessionTitle || "");
        if (nextTitle === prevTitle) return false;
        if (nextTitle) targetTask.targetSessionTitle = nextTitle;
        else delete targetTask.targetSessionTitle;
        return true;
      };

      if (prereqsBlocked || upstreamSuperseded) {
        const blockedCopy = {
          ...curTask,
          status: "proposed",
          ...(cleanSid && !curTask.targetSessionId ? { targetSessionId: cleanSid } : {}),
          reapprovalRequired: true,
          revocationReason: prereqsBlocked ? curTask.revocationReason || "upstream_changed" : "upstream_changed",
        };
        if (prereqsBlocked) {
          blockedCopy.dispatch = {
            ...curTask.dispatch,
            phase: "unknown",
            state: "uncertain",
            deliveredWhileBlocked: true,
            updatedAt: Date.now(),
            ...(cleanSid ? { sessionId: cleanSid } : {}),
          };
        } else {
          // 新上游 B 已就绪且旧件 A 确认送达：同一事务结清旧预留并续绑真实会话，卡停 proposed / reapprovalRequired 等人审后再主动派发 B
          delete blockedCopy.dispatch;
        }
        syncMatchedSessionTitle(blockedCopy);
        delete blockedCopy.upstreamSubject;
        delete blockedCopy.promptTaskGrant;
        nextTasks[idx] = blockedCopy;
        return _commitDeliveredTaskReceiptUnlocked(scope, state, { ...state, tasks: nextTasks }, curTask, blockedCopy, {
          cleanSid,
          updatedCharter,
          clearStaleGrant: Boolean(reservedPromptVersion),
        });
      }

      const autoBoundNewSession = Boolean(!curTask.targetSessionId && cleanSid);
      const copy = { ...curTask };
      delete copy.dispatch;
      if (autoBoundNewSession) copy.targetSessionId = cleanSid;
      const titleSynced = syncMatchedSessionTitle(copy);
      if (!loopRollback && !copy.checkpointRequired && copy.status === curTask.dispatch.previousStatus) {
        copy.status = "in_progress";
      }
      if (hadUpstreamDeps && liveUpstreamSubject) copy.upstreamSubject = liveUpstreamSubject;
      const taskSelfUnchanged =
        !curTask.dispatch?.taskSubject || computeTaskApprovalSubject(curTask, bucket) === curTask.dispatch.taskSubject;
      const taskUpstreamUnchanged =
        !hadUpstreamDeps ||
        (Boolean(liveUpstreamSubject) &&
          (!curTask.dispatch?.upstreamSubject || curTask.dispatch.upstreamSubject === liveUpstreamSubject));
      if (reservedPromptTaskVersion && taskSelfUnchanged && taskUpstreamUnchanged) {
        copy.promptTaskGrant = {
          promptVersion: reservedPromptTaskVersion,
          taskSubject: computeTaskApprovalSubject(copy, bucket),
          upstreamSubject: liveUpstreamSubject,
        };
      }
      nextTasks[idx] = copy;
      const preserveUpdatedAt =
        loopRollback && contentUnchanged && timestampUnchanged && !autoBoundNewSession && !newlyBoundRoleSid && !titleSynced
          ? reservedUpdatedAt
          : 0;
      return _commitDeliveredTaskReceiptUnlocked(scope, state, { ...state, tasks: nextTasks }, curTask, copy, {
        cleanSid,
        updatedCharter,
        grantPromptVersion: contentUnchanged ? reservedPromptVersion : "",
        clearStaleGrant: Boolean(reservedPromptVersion),
        preserveUpdatedAt,
      });
    })
  );
}

// 原生回执只更新自己的预留，迟到回执不能覆盖另一个窗口或模型已经推进的状态。
function finishProjectTaskDispatch({
  projectPath,
  projectName = "",
  taskId,
  token,
  outcome,
  sessionId = "",
  charterRevision,
  baseHome = HOME,
}) {
  const res = settleProjectTaskDelivery({
    projectPath,
    projectName,
    taskId,
    token,
    outcome,
    sessionId,
    charterRevision,
    baseHome,
  });
  return Boolean(res?.settled);
}

// 涉及已派发任务的重写需要等回执；仅在不确定或持有进程已退出时允许显式解除。
function hasLiveDispatch(task) {
  if (task.dispatch?.phase !== "pending") return false;
  try {
    process.kill(task.dispatch.pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// 人工回退或释放门禁变更后同步更新闭环阶段、撤回制品列表与下游级联状态
function _syncReviewLoopAfterStatusMutation({ prev, list, taskId, nextStatus, human, bucket }) {
  let nextReviewLoop = prev.reviewLoop;
  if (!nextReviewLoop?.enabled) return nextReviewLoop;
  const now = Date.now();
  if (human && nextStatus === "done" && nextReviewLoop.reviewerTaskId === taskId && nextReviewLoop.phase === "awaiting_release_gate") {
    return applyReviewLoopTransition(nextReviewLoop, "human_release", { now });
  }
  if (
    human &&
    nextReviewLoop.reviewerTaskId === taskId &&
    nextStatus === "proposed" &&
    ["awaiting_release_gate", "circuit_broken", "released"].includes(nextReviewLoop.phase)
  ) {
    const bIdx = list.findIndex((t) => t.id === nextReviewLoop.builderTaskId);
    let revokedEntry = null;
    if (bIdx >= 0 && list[bIdx].status === "done") {
      const prevBSum = String(list[bIdx].resultSummary || "").trim();
      const prevBArt = String(list[bIdx].artifactId || "").trim();
      if (prevBSum || prevBArt) {
        revokedEntry = {
          round: Number(nextReviewLoop.round || 1),
          summary: prevBSum,
          artifactId: prevBArt,
          revokedAt: now,
        };
      }
      const resetB = _normalizeTask(
        {
          ...list[bIdx],
          status: "proposed",
          resultSummary: "",
          approvedSubject: "",
          pendingSubject: "",
          upstreamSubject: "",
          promptTaskGrant: null,
          completedBy: "",
          reapprovalRequired: true,
          revocationReason: "human_reopened",
          ...(prevBSum ? { revokedSummary: prevBSum } : {}),
          ...(prevBArt ? { revokedArtifactId: prevBArt } : {}),
        },
        bIdx,
        bucket
      );
      list[bIdx] = resetB;
      cascadeResetTransitiveDependents(list, [resetB.id], now, "human_reopened");
    }
    return applyReviewLoopTransition(nextReviewLoop, "human_reopen_builder", { revokedEntry, now });
  }
  const bNow = list.find((t) => t.id === nextReviewLoop.builderTaskId);
  const rNow = list.find((t) => t.id === nextReviewLoop.reviewerTaskId);
  const wasGateOrReleased = ["awaiting_release_gate", "released"].includes(nextReviewLoop.phase);
  if (!bNow || bNow.status !== "done") {
    return applyReviewLoopTransition(nextReviewLoop, "reconcile_from_tasks", {
      tasks: list,
      revokePriorApproval: true,
      now,
    });
  }
  // Builder 通过普通任务状态更新或人工标记完成交付时，校验当前周期、前置依赖与有效产出后统一进入 awaiting_reviewer（绝不自动签字放行）
  if (
    nextReviewLoop.builderTaskId === taskId &&
    nextStatus === "done" &&
    nextReviewLoop.phase === "awaiting_builder" &&
    rNow &&
    rNow.status !== "done"
  ) {
    const summaryText = String(bNow.resultSummary || "").trim();
    const artifactId = String(bNow.artifactId || "").trim();
    const sameCycle = !nextReviewLoop.cycleId || !bNow.cycleId || bNow.cycleId === nextReviewLoop.cycleId;
    const deps = Array.isArray(bNow.dependsOn) ? bNow.dependsOn : [];
    const depsSatisfied = deps.every((depId) => {
      const dep = list.find((item) => item && item.id === depId);
      return dep && dep.status === "done" && !isBlockingVerdictSummary(dep.resultSummary);
    });
    if (sameCycle && depsSatisfied && (summaryText || artifactId) && !isBlockingVerdictSummary(summaryText)) {
      return applyReviewLoopTransition(nextReviewLoop, "builder_submitted", {
        incrementDeliverySeq: true,
        summary: summaryText,
        artifactId,
        historyEntry: {
          round: Number(nextReviewLoop.round || 1),
          actor: "builder",
          action: human ? "builder_human_completed" : "builder_status_completed",
          summary: summaryText.slice(0, 400),
          at: now,
        },
        now,
      });
    }
  }
  if (rNow && rNow.status === "proposed" && wasGateOrReleased) {
    return applyReviewLoopTransition(nextReviewLoop, "await_re_review", {
      revokeApprovalFeedback: true,
      now,
    });
  }
  return nextReviewLoop;
}

// 更新指定子任务的执行状态（如 `in_progress` / `done`）、指派模型或阶段结论摘要
function updateProjectTaskStatus({
  projectPath = "",
  projectName = "",
  taskId,
  status = "",
  assignee = "",
  expectedStatus,
  expectedTaskVersion,
  humanDecision = false,
  source = "",
  resultSummary,
  artifactId,
  baseHome = HOME,
} = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { tasksFile } = bucket;
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true, bucket);
    const list = [...prev.tasks];
    const idx = list.findIndex((t) => t.id === taskId);
    if (idx < 0) return { ok: false, error: `Task not found: ${taskId}` };
    const current = list[idx];
    const hasUpstreamDeps = Array.isArray(current.dependsOn) && current.dependsOn.length > 0;
    const liveUpstream = hasUpstreamDeps ? computeTaskUpstreamSubject(list, current, bucket) : "";
    const liveCardVersion = taskCardVersion(prev.goal, current, bucket);
    const matchesPromptGrant = Boolean(
      expectedTaskVersion &&
        current.promptTaskGrant &&
        expectedTaskVersion === current.promptTaskGrant.promptVersion &&
        computeTaskApprovalSubject(current, bucket) === current.promptTaskGrant.taskSubject &&
        liveUpstream === (current.promptTaskGrant.upstreamSubject || "")
    );
    if (
      (expectedStatus && current.status !== expectedStatus) ||
      (expectedTaskVersion !== undefined && expectedTaskVersion !== liveCardVersion && !matchesPromptGrant)
    ) {
      return { ok: false, error: "This task or goal changed in another window. Check the refreshed task board." };
    }
    const dispatch = current.dispatch;
    const human = Boolean(humanDecision && expectedTaskVersion && expectedStatus === current.status);
    if (status === "done" && prev.reviewLoop?.enabled && prev.reviewLoop.reviewerTaskId === taskId) {
      if (!human) return { ok: false, error: "Final release gate requires human confirmation in Nexus" };
      if (prev.reviewLoop.phase !== "awaiting_release_gate") {
        return {
          ok: false,
          error: "Final release gate cannot be signed off before Reviewer records an approved verdict for the current deliverable.",
        };
      }
    }
    if (current.checkpointRequired) {
      const reporting = ["approved", "in_progress"].includes(current.status) && ["in_progress", "review_gate"].includes(status);
      if (
        (!human && !reporting) ||
        (assignee && assignee !== current.assignee) ||
        (status === "done" && current.status !== "review_gate")
      ) {
        return { ok: false, error: "This checkpoint requires a human decision in Nexus" };
      }
    }
    if (status && status !== "proposed" && blockedBy(list, current).length) {
      return { ok: false, error: "Complete the prerequisites first" };
    }
    if (current.status === "done" && status && status !== "done" && _hasActiveDependentTasks(list, taskId)) {
      return { ok: false, error: "Resolve dependent tasks first" };
    }
    if (!human && dispatch && ["in_progress", "review_gate", "done"].includes(status)) {
      if (
        dispatch.deliveredWhileBlocked ||
        (hasUpstreamDeps && dispatch.upstreamSubject && dispatch.upstreamSubject !== liveUpstream)
      ) {
        return {
          ok: false,
          code: "STALE_UPSTREAM_DELIVERABLE",
          error: "Upstream deliverable changed since this task was dispatched; dispatch and verify against the latest upstream deliverable first.",
        };
      }
    }
    if (!human && ["review_gate", "done"].includes(status) && hasUpstreamDeps) {
      if (!liveUpstream || (current.upstreamSubject && current.upstreamSubject !== liveUpstream)) {
        return {
          ok: false,
          code: "STALE_UPSTREAM_DELIVERABLE",
          error: "Upstream deliverable changed since execution started; verify the current upstream deliverable first.",
        };
      }
    }

    const effectiveSummary =
      resultSummary !== undefined ? String(resultSummary).trim() : String(current.resultSummary || "").trim();
    const nextArtifactId = artifactId !== undefined ? String(artifactId || "") : String(current.artifactId || "");
    const artifactChanged = artifactId !== undefined && nextArtifactId !== String(current.artifactId || "");
    const summaryClearedOnGated = resultSummary !== undefined && !effectiveSummary && isDeliveryGatedTask(current);
    const summaryIsBlocking = Boolean(effectiveSummary && isBlockingVerdictSummary(effectiveSummary));
    const effectiveTargetStatus = status || current.status;
    if (
      status === "done" &&
      current.status === "done" &&
      artifactChanged &&
      (resultSummary === undefined || !effectiveSummary || effectiveSummary === String(current.resultSummary || "").trim())
    ) {
      return { ok: false, error: "Changing artifactId on a completed task requires a fresh verified resultSummary." };
    }
    if (["review_gate", "done"].includes(status) && current.reapprovalRequired && !human) {
      if (!["in_progress", "review_gate"].includes(current.status)) {
        return {
          ok: false,
          error: "Task subject or artifact changed since prior approval; start fresh execution on the current version before reporting completion.",
        };
      }
      if (!expectedTaskVersion) {
        return {
          ok: false,
          error: "Completing a re-opened task after subject or artifact changes requires expectedTaskVersion from the current execution.",
        };
      }
      if (resultSummary === undefined || !effectiveSummary) {
        return { ok: false, error: "Re-approving a modified task or artifact requires an explicit fresh verified resultSummary." };
      }
      if (current.revokedSummary && effectiveSummary === current.revokedSummary) {
        return { ok: false, error: "Stale completion summary from a revoked artifact or subject cannot approve the updated task." };
      }
      if (
        artifactId !== undefined &&
        current.artifactId &&
        nextArtifactId !== String(current.artifactId) &&
        (!current.revokedArtifactId || nextArtifactId === current.revokedArtifactId)
      ) {
        return { ok: false, error: "Stale artifact completion report does not match the current task artifact." };
      }
    }
    if (effectiveTargetStatus === "done" && (summaryIsBlocking || summaryClearedOnGated)) {
      if (status === "done" || current.status !== "done") {
        return { ok: false, error: "Cannot mark task done while resultSummary indicates work is in progress, failed, or not approved." };
      }
      if (_hasActiveDependentTasks(list, taskId)) {
        return { ok: false, error: "Resolve dependent tasks before revoking an approved summary." };
      }
    }
    if (current.status === "done" && artifactChanged && _hasActiveDependentTasks(list, taskId)) {
      return { ok: false, error: "Resolve dependent tasks before changing an approved task's artifact." };
    }
    if (status === "done" && current.status !== "done" && isDeliveryGatedTask(current) && !human) {
      if (resultSummary === undefined || !effectiveSummary) {
        return { ok: false, error: "Completing a build, test, or review task requires an explicit verified delivery summary." };
      }
    }
    if (
      dispatch &&
      (expectedStatus !== undefined ||
        (assignee && assignee !== current.assignee) ||
        (status && !["in_progress", "review_gate", "done"].includes(status)))
    ) {
      return { ok: false, error: "Check delivery on the task board before changing or retrying this task." };
    }
    let nextAssignee = current.assignee;
    if (assignee !== undefined && assignee !== null && String(assignee).trim() !== "") {
      nextAssignee = String(assignee).trim().toLowerCase();
      if (!VALID_TASK_HARNESSES.has(nextAssignee)) return { ok: false, error: `Unsupported task assignee: ${assignee}` };
      if (current.permission === "workspace-write" && nextAssignee !== "codex") {
        return { ok: false, error: "Editing requires Codex" };
      }
    }
    const assigneeChanged = nextAssignee !== current.assignee;
    if (current.status === "done" && assigneeChanged && _hasActiveDependentTasks(list, taskId)) {
      return { ok: false, error: "Resolve dependent tasks before changing an approved task's assignee." };
    }
    const retargetedWithoutReapproval = status !== "done" && current.status === "done" && (artifactChanged || assigneeChanged);
    const demotedByBlockingSummary = !status && current.status === "done" && (summaryIsBlocking || summaryClearedOnGated);
    const nextStatus = retargetedWithoutReapproval
      ? "proposed"
      : demotedByBlockingSummary
        ? "review_gate"
        : status || current.status;
    const humanRejectedGate = Boolean(human && current.status === "review_gate" && nextStatus === "proposed");
    const nextResultSummary =
      (retargetedWithoutReapproval || humanRejectedGate) && resultSummary === undefined
        ? ""
        : resultSummary !== undefined
          ? resultSummary
          : current.resultSummary;
    const normalizedCandidate = _normalizeTask(
      {
        ...current,
        status: nextStatus,
        assignee: nextAssignee,
        ...(assigneeChanged ? { targetSessionId: "", targetSessionTitle: "" } : {}),
        resultSummary: nextResultSummary,
        artifactId: nextArtifactId,
        statusSource: source || (human ? "nexus-ui" : "api"),
        promptTaskGrant: nextStatus === current.status && !artifactChanged && !assigneeChanged ? current.promptTaskGrant : null,
        ...(retargetedWithoutReapproval
          ? {
              reapprovalRequired: true,
              revocationReason: "subject_changed",
              approvedSubject: "",
              upstreamSubject: "",
              revokedSummary: String(current.resultSummary || "").trim(),
              revokedArtifactId: String(current.artifactId || "").trim(),
            }
          : {}),
        ...(nextStatus === "done"
          ? {
              completedBy: current.completedBy || nextAssignee,
              approvedSubject: "",
              pendingSubject: "",
              reapprovalRequired: false,
              revokedSummary: "",
              revokedArtifactId: "",
              revocationReason: "",
            }
          : { completedBy: "", approvedSubject: "", pendingSubject: "" }),
      },
      idx,
      bucket
    );
    if (["in_progress", "review_gate", "done"].includes(nextStatus) && hasUpstreamDeps && liveUpstream) {
      normalizedCandidate.upstreamSubject = liveUpstream;
    }
    list[idx] = normalizedCandidate;
    if (dispatch && nextStatus !== "done") {
      list[idx].dispatch = dispatch;
    }
    if (current.status === "done" && nextStatus !== "done") {
      cascadeResetTransitiveDependents(list, [taskId], Date.now(), humanRejectedGate ? "human_reopened" : "subject_changed");
    } else if (nextStatus === "done") {
      invalidateDependentsOnUpstreamChange(list, [taskId], bucket, Date.now(), "upstream_changed");
    }
    const nextReviewLoop = _syncReviewLoopAfterStatusMutation({ prev, list, taskId, nextStatus, human, bucket });
    const board = _writeTaskState(
      projectPath,
      projectName,
      { ...prev, tasks: list, ...(nextReviewLoop ? { reviewLoop: nextReviewLoop } : {}) },
      baseHome
    );
    return { ok: true, task: list[idx], board };
  });
}

// 从项目任务看板中跨进程加锁原子删除指定 taskId 的子任务
function deleteProjectTask({ projectPath = "", projectName = "", taskId, baseHome = HOME } = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    if (prev.tasks.find((t) => t.id === taskId)?.dispatch)
      return { ok: false, error: "Resolve pending dispatch before removing this task" };
    if (prev.tasks.some((t) => t.id === taskId && t.checkpointRequired && t.status !== "done"))
      return { ok: false, error: "Resolve this checkpoint in Nexus first" };
    if (
      prev.reviewLoop?.enabled &&
      prev.reviewLoop.phase !== "released" &&
      (prev.reviewLoop.builderTaskId === taskId || prev.reviewLoop.reviewerTaskId === taskId)
    ) {
      return { ok: false, error: "Resolve or clear the active review-fix loop before removing loop tasks" };
    }
    if (_hasActiveDependentTasks(prev.tasks, taskId, false)) {
      return { ok: false, error: "Resolve active or pending-review dependent tasks before removing this prerequisite" };
    }
    const nextTasks = prev.tasks
      .filter((t) => t.id !== taskId)
      .map((t) => (t.dependsOn?.includes(taskId) ? { ...t, dependsOn: t.dependsOn.filter((id) => id !== taskId) } : t));
    const board = _writeTaskState(projectPath, projectName, { ...prev, tasks: nextTasks }, baseHome);
    return { ok: true, board };
  });
}

// 判断任务是否因自身制品/目标实质变更而处于批准撤回待重验态（严格区分 Reviewer 主动打回返工 request_changes）
function isTaskSubjectRevoked(task, rawLoop = null) {
  if (!task || task.status !== "proposed" || !task.reapprovalRequired) return false;
  if (task.revocationReason) {
    return task.revocationReason === "subject_changed";
  }
  if (!task.revokedSummary && !task.revokedArtifactId) return false;
  const loopEnabled = Boolean(rawLoop?.enabled);
  const history = Array.isArray(rawLoop?.history) ? rawLoop.history : [];
  const lastHistory = history.length ? history[history.length - 1] : null;
  const sameArtifact =
    !task.revokedArtifactId || !task.artifactId || String(task.artifactId) === String(task.revokedArtifactId);
  const isLegacyRequestChanges = Boolean(
    loopEnabled &&
      ["awaiting_builder", "rework_pending"].includes(rawLoop?.phase) &&
      sameArtifact &&
      (rawLoop?.lastVerdict === "request_changes" ||
        lastHistory?.verdict === "request_changes" ||
        lastHistory?.action === "request_changes")
  );
  return !isLegacyRequestChanges;
}

// 单一权威闭环反馈与返工/撤销状态解析器：供 CLI 运行器、View plan 报告、Nexus 宿主投影共用，消除多处分叉推断
function resolveLoopFeedbackState(board) {
  const tasks = Array.isArray(board?.tasks) ? board.tasks : [];
  const rawWorkflow = board?.workflow && typeof board.workflow === "object" ? board.workflow : null;
  const rawLoop = board?.reviewLoop && typeof board.reviewLoop === "object" ? board.reviewLoop : null;
  const activeWf = rawWorkflow && !["completed", "stopped"].includes(rawWorkflow.phase) ? rawWorkflow : null;
  const loopEnabled = Boolean(rawLoop?.enabled);
  const builderTask =
    loopEnabled && rawLoop.builderTaskId ? tasks.find((t) => t && t.id === rawLoop.builderTaskId) || null : null;
  const reviewerTask =
    loopEnabled && rawLoop.reviewerTaskId ? tasks.find((t) => t && t.id === rawLoop.reviewerTaskId) || null : null;
  const history = Array.isArray(rawLoop?.history) ? rawLoop.history : [];
  const lastHistory = history.length ? history[history.length - 1] : null;
  const revokedTask = tasks.find((t) => isTaskSubjectRevoked(t, rawLoop)) || null;

  const cleanLoopFeedback = String(rawLoop?.lastReviewFeedback || "").trim();
  const cleanWfFeedback = String(activeWf?.feedback || "").trim();
  const rawPendingResult = String(activeWf?.pendingResult || "").trim();
  const hasUnacceptedCliReview = Boolean(activeWf && activeWf.phase === "review");

  let authorizedLoopFeedback = "";
  if (loopEnabled && cleanLoopFeedback && !rawLoop.lastFeedbackUnaccepted) {
    const blockedByActiveCliReview = Boolean(
      hasUnacceptedCliReview &&
        ((activeWf.taskId && activeWf.taskId === rawLoop.reviewerTaskId) ||
          (rawPendingResult && rawPendingResult === cleanLoopFeedback))
    );
    const blockedByStoppedPendingGate = Boolean(
      rawWorkflow?.phase === "stopped" &&
        rawLoop.phase === "awaiting_release_gate" &&
        reviewerTask?.status !== "review_gate"
    );
    const lastVerdictKind = String(
      rawLoop.lastVerdict || lastHistory?.verdict || lastHistory?.action || ""
    ).trim();
    const isRevokedApproval = Boolean(
      lastVerdictKind === "revoked_by_change" ||
        (lastVerdictKind === "approved" &&
          (Boolean(revokedTask) || !reviewerTask || !["review_gate", "done"].includes(reviewerTask.status)))
    );
    if (!blockedByActiveCliReview && !blockedByStoppedPendingGate && !isRevokedApproval) {
      const histSummary = String(lastHistory?.summary || "").trim();
      const histMatches = Boolean(
        histSummary &&
          !lastHistory?.unaccepted &&
          (cleanLoopFeedback === histSummary || cleanLoopFeedback.startsWith(histSummary))
      );
      if (histMatches) {
        if (lastHistory.verdict === "approved") {
          if (reviewerTask && ["review_gate", "done"].includes(reviewerTask.status)) {
            authorizedLoopFeedback = cleanLoopFeedback;
          }
        } else if (lastHistory.verdict === "request_changes" || lastHistory.action === "request_changes") {
          authorizedLoopFeedback = cleanLoopFeedback;
        } else if (lastHistory.verdict === "circuit_broken") {
          authorizedLoopFeedback = cleanLoopFeedback;
        } else if (lastHistory.action === "circuit_broken" && reviewerTask?.status === "review_gate") {
          authorizedLoopFeedback = cleanLoopFeedback;
        }
      } else if (rawLoop.lastVerdict === "request_changes") {
        authorizedLoopFeedback = cleanLoopFeedback;
      } else if (rawLoop.lastVerdict === "approved" && reviewerTask && ["review_gate", "done"].includes(reviewerTask.status)) {
        authorizedLoopFeedback = cleanLoopFeedback;
      } else if (rawLoop.lastVerdict === "circuit_broken" && reviewerTask?.status === "review_gate") {
        authorizedLoopFeedback = cleanLoopFeedback;
      } else if (!hasUnacceptedCliReview && cleanWfFeedback && cleanWfFeedback === cleanLoopFeedback) {
        authorizedLoopFeedback = cleanLoopFeedback;
      }
    }
  }

  const lastVerdictKind = String(rawLoop?.lastVerdict || lastHistory?.verdict || lastHistory?.action || "").trim();
  const isActiveLoopRework = Boolean(
    loopEnabled &&
      ["awaiting_builder", "rework_pending"].includes(rawLoop.phase) &&
      builderTask &&
      builderTask.status !== "done" &&
      !revokedTask &&
      (Boolean(cleanWfFeedback) || (lastVerdictKind === "request_changes" && Boolean(authorizedLoopFeedback)))
  );
  const isActiveWorkflowRework = Boolean(
    activeWf &&
      !hasUnacceptedCliReview &&
      !revokedTask &&
      cleanWfFeedback &&
      (!loopEnabled || !["awaiting_reviewer", "awaiting_release_gate", "released"].includes(rawLoop.phase))
  );
  const isActiveRework = isActiveLoopRework || isActiveWorkflowRework;
  const activeReworkFeedback = isActiveRework ? cleanWfFeedback || authorizedLoopFeedback : "";

  return {
    revokedTask,
    authorizedLoopFeedback,
    isActiveLoopRework,
    isActiveWorkflowRework,
    isActiveRework,
    activeReworkFeedback,
  };
}

module.exports = {
  BLOCKING_VERDICT_RE,
  isBlockingVerdictSummary,
  isDeliveryGatedTask,
  isTaskSubjectRevoked,
  resolveLoopFeedbackState,
  resolveWorkflowApprovalTarget,
  parkWorkflowForApproval,
  blockedBy,
  applyReviewLoopTransition,
  resolveTaskArtifactContentDigest,
  computeTaskApprovalSubject,
  computeTaskUpstreamSubject,
  matchesTaskApprovalSubject,
  stampPendingReviewSubject,
  finalizeTaskApproval,
  recordRetiredCycleId,
  cascadeResetTransitiveDependents,
  invalidateDependentsOnUpstreamChange,
  computeBoardContentDigest,
  recoverPendingSquadCommit,
  alignTaskWithCharterRole,
  syncUnboundRoleTasks,
  commitTasksAndCharterWithJournal,
  taskCardVersion,
  sharedBoard,
  editWorkflow,
  getProjectTaskBoard,
  proposeGoalTaskDag,
  _readTaskState,
  _prepareGoalTaskDagUnlocked,
  _serializeTaskState,
  _writeTaskState,
  upsertProjectTask,
  editWorkflowTaskFromNexus,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  classifyTaskDeliveryReceipt,
  settleProjectTaskDelivery,
  finishProjectTaskDispatch,
  hasLiveDispatch,
  deleteProjectTask,
};
