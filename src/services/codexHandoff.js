// 为 Codex 交接选择目标并处理派发与确认
"use strict";

const { randomUUID } = require("node:crypto");
const {
  resolveHandoff,
  recordHandoff,
  sameHandoffProject,
  withHandoffReservation,
  computeHandoffActionId,
  listUncertainHandoffs,
  findUncertainHandoff,
  recordUncertainHandoff,
  clearUncertainHandoff,
  resolveUncertainHandoff,
} = require("../core/handoffRouting");
const { HARNESS_DISPLAY } = require("../core/collaborationCharter");

// 只接受完整显示名或明确的版本标签前缀，相同版本多个线程时交由调用者选择。
function namedCandidates(threads, name) {
  const wanted = name.trim().toLowerCase();
  const exact = threads.filter((item) => item.title.toLowerCase() === wanted);
  if (exact.length || !/^v?\d+(?:\.\d+)+$/.test(wanted)) return exact;
  return threads.filter((item) => item.title.split(/\s+/u, 1)[0].toLowerCase() === wanted);
}

// 将候选列表限制到可供当前侧栏或 MCP 选择的大小。
function choices(threads) {
  return threads.slice(0, 25).map(({ id, title }) => ({ sessionId: id, title }));
}

// 列举指定模型在目标工程目录下的可接续会话列表（优先使用原生精确查询，通用适配三端存储）
function listHarnessProjectThreads(provider, targetHarness, projectPath) {
  if (!provider) return [];
  if (typeof provider.listHandoffThreads === "function") {
    return provider.listHandoffThreads(projectPath);
  }
  const sessions = provider.readStorage?.({ limit: 120 })?.sessions || [];
  return sessions
    .filter((s) => s && s.id && !s.archived && sameHandoffProject(s.projectPath || s.folderPath || "", projectPath))
    .map((s) => ({
      id: s.id,
      harness: targetHarness,
      title: String(s.title || s.id),
      projectPath: s.projectPath || s.folderPath || projectPath,
    }));
}

// 查找指定模型与会话 ID 的接续目标记录
function findHarnessThread(provider, targetHarness, projectPath, sessionId) {
  if (!provider || !sessionId) return null;
  if (typeof provider.findHandoffThread === "function") {
    return provider.findHandoffThread(sessionId);
  }
  return listHarnessProjectThreads(provider, targetHarness, projectPath).find((s) => s.id === sessionId) || null;
}

// 绑定选择和实际发送在同一临界区完成，支持向任意模型（Antigravity / Codex / Claude Code）投递侧聊接力或职责变更召唤
async function sendSideChatHandoff({ registry, vscode, bridge, baseHome }, request) {
  if (!vscode.workspace.isTrusted) return { ok: false, accepted: false, error: "Side Chat handoff requires a trusted workspace" };
  const targetHarness = String(request.targetHarness || "codex").trim().toLowerCase();
  const provider = registry.get(targetHarness);
  if (!provider) return { ok: false, accepted: false, error: `Unknown target harness: ${targetHarness}` };
  const harnessLabel = HARNESS_DISPLAY[targetHarness] || targetHarness;
  const { projectPath, sourceHarness, sourceSessionId, targetSessionId, targetTitle, prompt, mode = "continue" } = request;
  const taskId = request.taskId || (sourceSessionId ? undefined : randomUUID());
  const checkCancelled = () => {
    if (request.signal?.aborted) {
      return { ok: false, accepted: false, dispatched: false, code: "HANDOFF_ABORTED", error: `${harnessLabel} handoff cancelled before dispatch`, taskId };
    }
    if (Number.isFinite(request.deadline) && request.deadline > 0 && Date.now() >= request.deadline) {
      return { ok: false, accepted: false, dispatched: false, code: "HANDOFF_EXPIRED", error: `${harnessLabel} handoff deadline expired before dispatch`, taskId };
    }
    return null;
  };
  const preCancel = checkCancelled();
  if (preCancel) return preCancel;
  const route = {
    baseHome,
    projectPath,
    sourceHarness,
    sourceSessionId,
    targetHarness,
    targetSessionId,
    mode,
    taskId,
    lookupTarget: (id) => findHarnessThread(provider, targetHarness, projectPath, id),
  };
  const explicitTaskId = String(request.taskId || "").trim();
  const effectiveTaskId = String(taskId || "").trim();
  let receipt;
  let dispatching = false;
  let currentActionId = "";
  let currentAttemptId = "";
  let currentResolvedSessionId = "";
  try {
    return await withHandoffReservation(route, async () => {
      const innerCancel = checkCancelled();
      if (innerCancel) return innerCancel;
      if (targetTitle) {
        if (targetSessionId || mode === "new") {
          return { ok: false, accepted: false, error: "Specify a target title, target ID, or new task separately" };
        }
        const matches = namedCandidates(listHarnessProjectThreads(provider, targetHarness, projectPath), targetTitle);
        if (matches.length !== 1) {
          return {
            ok: false,
            accepted: false,
            taskId,
            code: matches.length ? "HANDOFF_AMBIGUOUS" : "HANDOFF_TARGET_UNAVAILABLE",
            error: `No unique matching ${harnessLabel} conversation title in this workspace`,
            candidates: choices(matches),
          };
        }
        route.targetSessionId = matches[0].id;
      }
      let sessionId;
      try {
        ({ sessionId } = resolveHandoff(route));
      } catch (error) {
        if (!["HANDOFF_UNBOUND", "HANDOFF_AMBIGUOUS", "HANDOFF_TARGET_UNAVAILABLE"].includes(error.code)) throw error;
        return {
          ok: false,
          accepted: false,
          code: error.code,
          error: error.message,
          taskId,
          candidates: choices(listHarnessProjectThreads(provider, targetHarness, projectPath)),
        };
      }
      if (
        sessionId &&
        sourceSessionId &&
        sessionId === sourceSessionId &&
        (!sourceHarness || String(sourceHarness).trim().toLowerCase() === targetHarness)
      ) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          code: "SELF_HANDOFF_BLOCKED",
          error: "Source and resolved target refer to the same Side Chat session; self-handoff is blocked.",
          taskId,
        };
      }
      const beforeSendCancel = checkCancelled();
      if (beforeSendCancel) return beforeSendCancel;

      currentResolvedSessionId = sessionId || "";
      currentActionId =
        String(request.actionId || "").trim() ||
        computeHandoffActionId({
          projectPath,
          taskId: explicitTaskId,
          sourceHarness,
          sourceSessionId,
          targetHarness,
          sessionId: currentResolvedSessionId,
          mode,
          prompt,
        });

      const anonymousActionId =
        !request.actionId && explicitTaskId
          ? computeHandoffActionId({
              projectPath,
              taskId: "",
              sourceHarness,
              sourceSessionId,
              targetHarness,
              sessionId: currentResolvedSessionId,
              mode,
              prompt,
            })
          : "";

      // 1) 严格核查台账：损坏或已有未确认投递记录（含携带上次自动生成 taskId 重按同一请求）时直接阻断，绝不重发
      const existingUncertain = findUncertainHandoff({
        ...route,
        actionId: currentActionId,
        anonymousActionId,
        returnedTaskIdCandidate: explicitTaskId,
      });
      if (existingUncertain) {
        return {
          ok: false,
          accepted: null,
          dispatched: true,
          uncertain: true,
          duplicateBlocked: true,
          code: "HANDOFF_UNCERTAIN_PENDING",
          actionId: existingUncertain.actionId || currentActionId,
          ...(existingUncertain.attemptId ? { attemptId: existingUncertain.attemptId } : {}),
          sessionId: existingUncertain.observedSessionId || existingUncertain.targetSessionId || currentResolvedSessionId,
          taskId: existingUncertain.taskId || taskId,
          error: `${harnessLabel} handoff already has an unconfirmed delivery for this exact request. Verify the target conversation before retrying.`,
        };
      }

      // 2) 先在持久化回执台账中以本次唯一 attemptId 预留动作身份并标记在途 PID，再执行真实发送；在途期间禁止人工提前解开防重锁
      currentAttemptId = randomUUID();
      try {
        recordUncertainHandoff({
          ...route,
          actionId: currentActionId,
          attemptId: currentAttemptId,
          taskId: effectiveTaskId,
          sessionId: currentResolvedSessionId,
          error: "Dispatch in flight; delivery outcome not yet confirmed.",
        });
      } catch (reserveErr) {
        return {
          ok: false,
          accepted: false,
          dispatched: false,
          code: reserveErr.code || "HANDOFF_RECEIPT_WRITE_FAILED",
          error: "Could not persist handoff receipt reservation before dispatch: " + reserveErr.message,
          actionId: currentActionId,
          attemptId: currentAttemptId,
          taskId,
        };
      }

      dispatching = true;
      receipt = await registry.sendPrompt(targetHarness, vscode, bridge, {
        sideChatHandoff: true,
        taskDispatch: true,
        mode: "extension",
        projectPath,
        prompt,
        sessionId,
        deadline: request.deadline,
        signal: request.signal,
      });
      const exactTargetMatched = !sessionId || receipt?.sessionId === sessionId;
      const accepted =
        receipt?.ok === true &&
        receipt?.accepted === true &&
        !receipt?.uncertain &&
        Boolean(receipt?.sessionId) &&
        exactTargetMatched &&
        !["prefill", "clipboard-fallback", "terminal"].includes(receipt?.via);
      if (!accepted) {
        const mismatchErr =
          receipt?.accepted === true && !exactTargetMatched
            ? `${harnessLabel} responded on unexpected conversation ${receipt?.sessionId || "unknown"} instead of ${sessionId}`
            : undefined;
        // 凡已派发但未按预期目标确认（含错目标回执）或显式 uncertain，均无法证明未送达，必须保留持久化防重记录且不得误绑
        const isUncertainDelivery = Boolean(
          receipt?.uncertain === true || receipt?.dispatched === true || (receipt?.accepted === true && !exactTargetMatched)
        );
        let ledgerWarning;
        if (isUncertainDelivery) {
          try {
            recordUncertainHandoff({
              ...route,
              actionId: currentActionId,
              attemptId: currentAttemptId,
              taskId: effectiveTaskId,
              sessionId: currentResolvedSessionId,
              observedSessionId: receipt?.sessionId || "",
              error: mismatchErr || receipt?.error || "",
            });
          } catch (ledgerErr) {
            // 发送前预留记录已安全落盘，此处仅附带告警，绝不吞掉原始回执
            ledgerWarning = "Delivery outcome uncertain and receipt ledger update failed: " + ledgerErr.message;
          }
        } else {
          // 明确未外发（如发送前被拒/忙）时仅解除本次尝试的预留，保持可重试
          try {
            clearUncertainHandoff({ ...route, actionId: currentActionId, attemptId: currentAttemptId });
          } catch (clearErr) {
            ledgerWarning = "Delivery rejected before dispatch, but clearing receipt reservation failed: " + clearErr.message;
          }
        }
        return {
          ...(receipt && typeof receipt === "object" ? receipt : { ok: false }),
          ok: false,
          accepted: mismatchErr ? false : isUncertainDelivery ? null : false,
          ...(isUncertainDelivery ? { dispatched: true, uncertain: true } : {}),
          ...(mismatchErr ? { error: mismatchErr } : {}),
          ...(ledgerWarning ? { warning: ledgerWarning } : {}),
          actionId: currentActionId,
          attemptId: currentAttemptId,
          taskId,
        };
      }
      const warnings = [];
      try {
        clearUncertainHandoff({ ...route, actionId: currentActionId, attemptId: currentAttemptId });
      } catch (clearErr) {
        warnings.push("Turn accepted. Could not clear receipt reservation: " + clearErr.message);
      }
      try {
        recordHandoff({ ...route, sessionId: receipt.sessionId });
      } catch (error) {
        // 发送已确认，落盘错误只报告给调用方，避免为了修复绑定重复发消息。
        warnings.push("Turn accepted. Could not save its task binding: " + error.message);
      }
      return {
        ...receipt,
        actionId: currentActionId,
        attemptId: currentAttemptId,
        taskId,
        ...(warnings.length ? { warning: warnings.join(" ") } : {}),
      };
    });
  } catch (error) {
    if (dispatching && !receipt && currentActionId) {
      try {
        recordUncertainHandoff({
          ...route,
          actionId: currentActionId,
          attemptId: currentAttemptId,
          taskId: effectiveTaskId,
          sessionId: currentResolvedSessionId,
          error: error.message,
        });
      } catch {}
    }
    if (receipt) {
      return {
        ...receipt,
        ...(currentActionId ? { actionId: currentActionId } : {}),
        ...(currentAttemptId ? { attemptId: currentAttemptId } : {}),
        taskId,
        warning: error.message,
      };
    }
    return {
      ok: false,
      accepted: dispatching ? null : false,
      ...(dispatching ? { dispatched: true, uncertain: true } : {}),
      ...(currentActionId ? { actionId: currentActionId } : {}),
      ...(currentAttemptId ? { attemptId: currentAttemptId } : {}),
      code: error.code,
      error: error.message,
      taskId,
    };
  }
}

// 通过真实 VS Code 宿主交互由用户逐项核实未确认手动交接：
// 核实已送达时选择并绑定实际收件对话；核实未发送时经二次模态确认后才解除防重锁允许重试
async function resolveUncertainHandoffInteractive({ vscode, registry, baseHome, projectPath, targetHarness = "", actionId = "" }) {
  if (!vscode?.workspace?.isTrusted) {
    return { ok: false, resolved: false, error: "Resolving handoff receipts requires a trusted workspace." };
  }
  const pending = listUncertainHandoffs({ baseHome, projectPath, targetHarness, actionId, ensureAttemptIds: true });
  if (!pending.length) {
    return { ok: false, resolved: false, reason: "no_pending" };
  }
  let selected = pending[0];
  if (pending.length > 1) {
    const pick = await vscode.window.showQuickPick(
      pending.map((entry) => {
        const label = HARNESS_DISPLAY[entry.targetHarness] || entry.targetHarness;
        return {
          label: `${label} · ${entry.taskId || entry.actionId.slice(0, 12)}`,
          description: entry.observedSessionId || entry.targetSessionId || entry.mode,
          detail: entry.error || "Unconfirmed manual Side Chat delivery",
          entry,
        };
      }),
      {
        title: "Select unconfirmed manual handoff delivery to verify",
        placeHolder: "Verify whether the target conversation actually received the message before retrying",
      }
    );
    if (!pick?.entry) return { ok: false, resolved: false, cancelled: true };
    selected = pick.entry;
  }

  // 在打开人工确认对话框时固定本次投递尝试的唯一标识；完成确认时在锁内严格比对，杜绝过期弹窗解开或覆盖新一轮投递
  const expectedAttemptId = String(selected.attemptId || "").trim();
  const targetLabel = HARNESS_DISPLAY[selected.targetHarness] || selected.targetHarness;
  const actionPick = await vscode.window.showQuickPick(
    [
      {
        label: `$(check) Confirm sent to ${targetLabel} & bind conversation`,
        description: selected.observedSessionId || selected.targetSessionId || "Choose receiving conversation",
        detail: "Record the actual conversation that received this handoff and clear the duplicate-send lock",
        outcome: "confirmed_sent",
      },
      {
        label: `$(refresh) Confirm NOT sent to ${targetLabel} & unlock retry`,
        description: "Requires checking target Side Chat first",
        detail: "Clear the duplicate-send lock only after verifying the message did not arrive",
        outcome: "confirmed_not_sent",
      },
    ],
    {
      title: `Verify ${targetLabel} handoff (${selected.taskId || selected.actionId.slice(0, 10)})`,
      placeHolder: selected.error || "Check the target Side Chat before choosing an action",
    }
  );
  if (!actionPick?.outcome) return { ok: false, resolved: false, cancelled: true };

  const provider = registry?.get?.(selected.targetHarness);
  if (actionPick.outcome === "confirmed_sent") {
    const threads = listHarnessProjectThreads(provider, selected.targetHarness, selected.project);
    const preferredIds = [selected.observedSessionId, selected.targetSessionId].filter(Boolean);
    const items = threads.map((t) => ({
      label: t.title || t.id,
      description: t.id + (t.id === selected.observedSessionId ? " · observed" : t.id === selected.targetSessionId ? " · requested" : ""),
      sessionId: t.id,
    }));
    for (const fallbackId of preferredIds) {
      if (!items.some((item) => item.sessionId === fallbackId)) {
        items.unshift({
          label: fallbackId,
          description: fallbackId === selected.observedSessionId ? "observed in receipt" : "requested target",
          sessionId: fallbackId,
        });
      }
    }
    if (!items.length) {
      return {
        ok: false,
        resolved: false,
        error: `No ${targetLabel} conversation found in this project to bind.`,
      };
    }
    const chosen = await vscode.window.showQuickPick(items, {
      title: `Choose the ${targetLabel} conversation that received the handoff`,
      placeHolder: "Select the exact conversation to bind for follow-up handoffs",
    });
    if (!chosen?.sessionId) return { ok: false, resolved: false, cancelled: true };
    const resolved = resolveUncertainHandoff({
      baseHome,
      projectPath: selected.project,
      targetHarness: selected.targetHarness,
      actionId: selected.actionId,
      attemptId: expectedAttemptId,
      requireAttemptId: true,
      outcome: "confirmed_sent",
      sessionId: chosen.sessionId,
      ...(provider
        ? { lookupTarget: (id) => findHarnessThread(provider, selected.targetHarness, selected.project, id) }
        : {}),
    });
    if (!resolved.ok) return { ...resolved, resolved: false };
    return { ...resolved, resolved: true };
  }

  const confirmBtn = "Unlock Retry";
  const confirmChoice = await vscode.window.showWarningMessage(
    `Confirm the ${targetLabel} handoff was NOT received before unlocking retry?`,
    {
      modal: true,
      detail: `Task: ${selected.taskId || "(direct)"}\nTarget: ${selected.observedSessionId || selected.targetSessionId || selected.mode}\n${selected.error || ""}`.trim(),
    },
    confirmBtn
  );
  if (confirmChoice !== confirmBtn) return { ok: false, resolved: false, cancelled: true };
  const resolved = resolveUncertainHandoff({
    baseHome,
    projectPath: selected.project,
    targetHarness: selected.targetHarness,
    actionId: selected.actionId,
    attemptId: expectedAttemptId,
    requireAttemptId: true,
    outcome: "confirmed_not_sent",
  });
  if (!resolved.ok) return { ...resolved, resolved: false };
  return { ...resolved, resolved: true };
}

const _activeReviewPrompts = new Set();

// 在宿主窗口内以非阻塞告警提示用户核实未确认手动交接（点击按钮后进入真实人工核验流）
function notifyUncertainHandoffForReview({ vscode, registry, baseHome, projectPath, targetHarness, actionId }) {
  if (!vscode?.window?.showWarningMessage || !actionId || _activeReviewPrompts.has(actionId)) return;
  const targetLabel = HARNESS_DISPLAY[targetHarness] || targetHarness;
  _activeReviewPrompts.add(actionId);
  const action = "Verify Delivery…";
  void Promise.resolve(
    vscode.window.showWarningMessage(
      `${targetLabel} handoff delivery is unconfirmed. Check the target conversation before retrying.`,
      action
    )
  )
    .then(async (choice) => {
      if (choice === action) {
        const res = await resolveUncertainHandoffInteractive({
          vscode,
          registry,
          baseHome,
          projectPath,
          targetHarness,
          actionId,
        });
        if (res.resolved && res.outcome === "confirmed_sent") {
          vscode.window.setStatusBarMessage?.(`${targetLabel} handoff bound to ${res.sessionId}`, 4000);
        } else if (res.resolved && res.outcome === "confirmed_not_sent") {
          vscode.window.setStatusBarMessage?.(`${targetLabel} handoff unlocked for explicit retry`, 4000);
        } else if (res.error) {
          vscode.window.showWarningMessage(res.error);
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      _activeReviewPrompts.delete(actionId);
    });
}

// 兼容既有 Codex 专用交接调用入口
async function sendCodexHandoff(deps, request) {
  return sendSideChatHandoff(deps, { ...request, targetHarness: "codex" });
}

module.exports = {
  sendCodexHandoff,
  sendSideChatHandoff,
  resolveUncertainHandoffInteractive,
  notifyUncertainHandoffForReview,
};
