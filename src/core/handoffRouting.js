// 根据项目、任务和目标会话定位跨模型交接
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { normalizePath } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync } = require("./fileStore");
const { isPidAlive } = require("./cliProcesses");

// 为调用方提供稳定的错误代码和可直接显示的说明。
function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

// 仅接受绝对工作目录，保留不同 Git 工作树的独立身份。
function projectKey(value) {
  const dir = normalizePath(value);
  if (!path.isAbsolute(dir)) return "";
  try {
    return fs.realpathSync.native(dir);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return path.resolve(dir);
    throw error;
  }
}

// 使用与绑定存储相同的真实路径规则判断候选会话的工作目录。
function sameHandoffProject(a, b) {
  const project = projectKey(a);
  return Boolean(project && project === projectKey(b));
}

// 同时校验读取与登记入口，避免不完整的会话身份退化为全局匹配。
function context(options) {
  const project = projectKey(options.projectPath);
  const { targetHarness, sourceHarness, sourceSessionId, mode = "auto" } = options;
  if (!project || !targetHarness || (sourceSessionId && !sourceHarness) || !["auto", "continue", "new"].includes(mode)) {
    fail("HANDOFF_INVALID", "接续需要绝对项目路径、目标 Harness 以及有效的来源和模式。");
  }
  if (mode === "new" && options.targetSessionId) fail("HANDOFF_INVALID", "新建模式与指定目标会话冲突。");
  const hash = createHash("sha256").update(project).digest("hex");
  return { ...options, project, mode, file: path.join(options.baseHome || os.homedir(), ".multi-harness-hub", "handoffs", hash + ".json") };
}

// 只有文件不存在时才初始化空状态，读取失败时保留已有绑定。
function readGroups(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data)) fail("HANDOFF_INVALID_STORE", "会话绑定文件格式无效。");
    return data;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// 有任务标识时严格按任务匹配，否则从来源会话查找其所属任务。
function matchingGroups(groups, ctx) {
  if (ctx.taskId) return groups.filter(group => group.taskId === ctx.taskId);
  if (!ctx.sourceSessionId) return [];
  return groups.filter(group => group.members.some(member => member.harness === ctx.sourceHarness && member.id === ctx.sourceSessionId));
}

// 对原生会话索引复核目标所属工作树，索引中身份冲突也拒绝继续。
function verifyTarget(ctx, id) {
  const index = ctx.lookupTarget ? [ctx.lookupTarget(id)] : ctx.sessions || [];
  const sessions = index.filter(s => s && s.id === id && s.harness === ctx.targetHarness);
  if (!sessions.length || sessions.some(s => projectKey(s.projectPath) !== ctx.project)) {
    fail("HANDOFF_TARGET_UNAVAILABLE", "目标会话不存在，或无法确认其属于当前项目和目标 Harness。");
  }
}

// 按明确目标、任务或来源会话解析接续方向，新建时返回空会话 ID。
function resolveHandoff(options) {
  const ctx = context(options);
  if (ctx.mode === "new") return { sessionId: "", reason: "new" };
  if (ctx.targetSessionId) {
    verifyTarget(ctx, ctx.targetSessionId);
    return { sessionId: ctx.targetSessionId, reason: "explicit" };
  }
  const groups = matchingGroups(readGroups(ctx.file), ctx);
  const ids = new Set(groups.flatMap(group => {
    const preferred = group.preferred?.find(m => m.harness === ctx.targetHarness);
    if (preferred) return [preferred.id];
    return group.members.filter(m => m.harness === ctx.targetHarness).map(m => m.id);
  }));
  if (groups.length > 1 || ids.size > 1) fail("HANDOFF_AMBIGUOUS", "来源关联多个任务或目标会话，请指定目标会话。");
  if (ids.size) {
    const [sessionId] = ids;
    verifyTarget(ctx, sessionId);
    return { sessionId, reason: "bound" };
  }
  if (ctx.mode === "continue") fail("HANDOFF_UNBOUND", "没有已绑定的目标会话，请指定接续会话。");
  return { sessionId: "", reason: "unbound" };
}

// 在同一绑定文件锁内写入并可选核实落盘绑定：避免省略 taskId 的重复确认为多任务来源不断追加空任务组，且失败不留脏组
function _writeHandoffBindingLocked(ctx, { verifyPersisted = false } = {}) {
  return withFileLockSync(ctx.file, () => {
    const groups = readGroups(ctx.file);
    const matches = matchingGroups(groups, ctx);
    let group = matches.length === 1 ? matches[0] : null;
    let alreadyBoundAcrossTasks = false;
    if (matches.length > 1) {
      const selected = matches.filter((g) => g.members.some((m) => m.harness === ctx.targetHarness && m.id === ctx.sessionId));
      if (selected.length === 1) {
        group = selected[0];
      } else if (!ctx.taskId && selected.length > 1) {
        const taskless = selected.find((g) => !g.taskId) || null;
        if (taskless) group = taskless;
        else alreadyBoundAcrossTasks = true;
      } else if (!ctx.taskId) {
        group = matches.find((g) => !g.taskId) || null;
      }
    }
    let mutated = false;
    if (!group && !alreadyBoundAcrossTasks) {
      group = { taskId: ctx.taskId || "", members: [] };
      groups.push(group);
      mutated = true;
    }
    if (group) {
      for (const [harness, id] of [
        [ctx.sourceHarness, ctx.sourceSessionId],
        [ctx.targetHarness, ctx.sessionId],
      ]) {
        if (id && !group.members.some((m) => m.harness === harness && m.id === id)) {
          group.members.push({ harness, id });
          mutated = true;
        }
      }
      if (ctx.mode === "new" || ctx.targetSessionId || ctx.sourceHarness === ctx.targetHarness) {
        const prevPref = (group.preferred || []).find((m) => m.harness === ctx.targetHarness)?.id || "";
        if (prevPref !== ctx.sessionId) {
          group.preferred = (group.preferred || []).filter((m) => m.harness !== ctx.targetHarness);
          group.preferred.push({ harness: ctx.targetHarness, id: ctx.sessionId });
          mutated = true;
        }
      }
    }
    if (mutated) {
      atomicWriteTextSync(ctx.file, JSON.stringify(groups) + "\n", { defaultMode: 0o600 });
    }
    if (verifyPersisted) {
      const persisted = readGroups(ctx.file);
      const verifiedMatches = matchingGroups(persisted, ctx);
      const hasTarget = (g) => {
        const pref = g.preferred?.find((m) => m.harness === ctx.targetHarness);
        if (pref) return pref.id === ctx.sessionId;
        return g.members.some((m) => m.harness === ctx.targetHarness && m.id === ctx.sessionId);
      };
      const ok = ctx.taskId
        ? verifiedMatches.length === 1 && hasTarget(verifiedMatches[0])
        : verifiedMatches.some((g) => hasTarget(g));
      if (!ok) {
        fail("HANDOFF_BIND_VERIFY_FAILED", "补记会话绑定后持久层校验不一致，请重新核实目标会话。");
      }
    }
  });
}

// 将成功返回的会话登记为任务成员，保留反向接续所需的来源身份。
function recordHandoff(options) {
  const ctx = context(options);
  if (!ctx.sessionId || (ctx.targetSessionId && ctx.targetSessionId !== ctx.sessionId)) {
    fail("HANDOFF_INVALID", "登记需要与实际目标一致的成功会话 ID。");
  }
  if (!ctx.taskId && !ctx.sourceSessionId) return;
  return _writeHandoffBindingLocked(ctx, { verifyPersisted: false });
}

// 为单次手动侧聊交接计算稳定动作身份（由项目、显式任务标识、来源、目标、模式与正文摘要共同确定）
function computeHandoffActionId({
  projectPath,
  taskId = "",
  sourceHarness = "",
  sourceSessionId = "",
  targetHarness = "",
  sessionId = "",
  mode = "continue",
  prompt = "",
} = {}) {
  const project = projectKey(projectPath);
  const promptDigest = createHash("sha256").update(String(prompt || "")).digest("hex");
  return createHash("sha256")
    .update(
      JSON.stringify([
        project,
        String(taskId || "").trim(),
        String(sourceHarness || "").trim().toLowerCase(),
        String(sourceSessionId || "").trim(),
        String(targetHarness || "").trim().toLowerCase(),
        String(sessionId || "").trim(),
        String(mode || "continue").trim().toLowerCase(),
        promptDigest,
      ])
    )
    .digest("hex");
}

// 检查目标项目与目标 Harness 当前是否有正在活跃执行中的接力发送窗口（以 withHandoffReservation 维护的 .pending 锁文件为单一权威依据）
function isHandoffDispatchInFlight(options, targetHarnessOverride = "") {
  try {
    const targetHarness = String(targetHarnessOverride || options?.targetHarness || "").trim().toLowerCase();
    if (!targetHarness) return false;
    const ctx = context({ ...options, targetHarness });
    const targetKey = createHash("sha256").update(ctx.targetHarness).digest("hex");
    const reservation = ctx.file + "." + targetKey + ".pending";
    if (!fs.existsSync(reservation)) return false;
    const owner = Number(fs.readFileSync(reservation, "utf8"));
    return Boolean(owner > 0 && (owner === process.pid || isPidAlive(owner)));
  } catch {
    return false;
  }
}

const MAX_UNRESOLVED_UNCERTAIN_HANDOFFS = 256;

// 返回指定项目手动交接未确认回执台账文件路径
function resolveHandoffReceiptStorePath(options) {
  const project = projectKey(options?.projectPath);
  if (!project) fail("HANDOFF_INVALID", "核对回执需要绝对项目路径。");
  const hash = createHash("sha256").update(project).digest("hex");
  return path.join(options.baseHome || os.homedir(), ".multi-harness-hub", "handoffs", hash + ".receipts.json");
}

// 读取项目手动交接未确认回执列表：仅在文件不存在时视为空；JSON 损坏或非数组对象时保留原件并报错阻断重发
function _readReceiptList(receiptFile) {
  let rawText;
  try {
    rawText = fs.readFileSync(receiptFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    fail("HANDOFF_RECEIPT_STORE_CORRUPT", "Cannot read manual handoff receipt ledger: " + error.message);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    fail("HANDOFF_RECEIPT_STORE_CORRUPT", "Manual handoff receipt ledger contains invalid JSON; inspect or repair it before retrying.");
  }
  if (!Array.isArray(parsed)) {
    fail("HANDOFF_RECEIPT_STORE_CORRUPT", "Manual handoff receipt ledger has unexpected structure; inspect or repair it before retrying.");
  }
  for (const item of parsed) {
    if (!item || typeof item !== "object" || typeof item.actionId !== "string" || !item.actionId.trim()) {
      fail("HANDOFF_RECEIPT_STORE_CORRUPT", "Manual handoff receipt ledger contains malformed entries; inspect or repair it before retrying.");
    }
  }
  return parsed;
}

// 列举指定项目尚未人工核实的未确认手动交接记录；ensureAttemptIds=true 时在锁内为缺少 attemptId 的旧格式记录补齐唯一尝试标识
function listUncertainHandoffs(options) {
  const receiptFile = resolveHandoffReceiptStorePath(options);
  if (!fs.existsSync(receiptFile)) return [];
  const harnessFilter = String(options?.targetHarness || "").trim().toLowerCase();
  const actionFilter = String(options?.actionId || "").trim();
  const filterFn = (r) =>
    r.status === "uncertain" &&
    (!harnessFilter || r.targetHarness === harnessFilter) &&
    (!actionFilter || r.actionId === actionFilter);
  if (options?.ensureAttemptIds) {
    return withFileLockSync(receiptFile, () => {
      if (!fs.existsSync(receiptFile)) return [];
      const list = _readReceiptList(receiptFile);
      let upgraded = false;
      for (const item of list) {
        if (item && item.status === "uncertain" && !String(item.attemptId || "").trim()) {
          item.attemptId = `legacy-${randomUUID()}`;
          upgraded = true;
        }
      }
      if (upgraded) {
        atomicWriteTextSync(receiptFile, JSON.stringify(list, null, 2) + "\n", { defaultMode: 0o600 });
      }
      return list.filter(filterFn);
    });
  }
  const list = _readReceiptList(receiptFile);
  return list.filter(filterFn);
}

// 查找相同动作身份（或回传首次自动生成的未决 taskId）是否已有待人工核实的未确认手动交接回执
function findUncertainHandoff(options) {
  const actionId = String(options?.actionId || "").trim();
  const anonymousActionId = String(options?.anonymousActionId || "").trim();
  const returnedTaskIdCandidate = String(options?.returnedTaskIdCandidate || "").trim();
  if (!actionId && !anonymousActionId) return null;
  const receiptFile = resolveHandoffReceiptStorePath(options);
  if (!fs.existsSync(receiptFile)) return null;
  const list = _readReceiptList(receiptFile);
  return (
    list.find(
      (r) =>
        r.status === "uncertain" &&
        ((actionId && r.actionId === actionId) ||
          (anonymousActionId &&
            returnedTaskIdCandidate &&
            r.actionId === anonymousActionId &&
            r.taskId === returnedTaskIdCandidate))
    ) || null
  );
}

// 登记一次在途或结果不明的手动交接回执：每次投递尝试绑定唯一 attemptId；绝不滚动挤出尚未解决的旧记录，超限时明确拒绝新发送
function recordUncertainHandoff(options) {
  const actionId = String(options?.actionId || "").trim();
  if (!actionId) return null;
  const receiptFile = resolveHandoffReceiptStorePath(options);
  return withFileLockSync(receiptFile, () => {
    const existingList = _readReceiptList(receiptFile);
    const prev = existingList.find((r) => r.actionId === actionId);
    const list = existingList.filter((r) => r.actionId !== actionId);
    const replacing = list.length !== existingList.length;
    if (!replacing && list.filter((r) => r.status === "uncertain").length >= MAX_UNRESOLVED_UNCERTAIN_HANDOFFS) {
      fail(
        "HANDOFF_UNCERTAIN_LIMIT",
        `Project has ${MAX_UNRESOLVED_UNCERTAIN_HANDOFFS} unresolved manual handoff deliveries. Verify existing deliveries before sending more.`
      );
    }
    const attemptId = String(options.attemptId || prev?.attemptId || "").trim() || randomUUID();
    const entry = {
      actionId,
      attemptId,
      project: projectKey(options.projectPath),
      taskId: String(options.taskId || "").trim(),
      sourceHarness: String(options.sourceHarness || "").trim().toLowerCase(),
      sourceSessionId: String(options.sourceSessionId || "").trim(),
      targetHarness: String(options.targetHarness || "").trim().toLowerCase(),
      targetSessionId: String(options.sessionId || options.targetSessionId || "").trim(),
      observedSessionId: String(options.observedSessionId || "").trim(),
      mode: String(options.mode || "continue").trim().toLowerCase(),
      status: "uncertain",
      error: String(options.error || "").slice(0, 300),
      at: Date.now(),
    };
    list.push(entry);
    atomicWriteTextSync(receiptFile, JSON.stringify(list, null, 2) + "\n", { defaultMode: 0o600 });
    return entry;
  });
}

// 清除指定动作身份（及可选精确尝试标识）的未确认手动交接记录，避免迟到的旧尝试清理新一轮投递锁
function clearUncertainHandoff(options) {
  const actionId = String(options?.actionId || "").trim();
  if (!actionId) return false;
  const expectedAttemptId = String(options?.attemptId || "").trim();
  const receiptFile = resolveHandoffReceiptStorePath(options);
  if (!fs.existsSync(receiptFile)) return false;
  return withFileLockSync(receiptFile, () => {
    const prev = _readReceiptList(receiptFile);
    const next = prev.filter((r) => {
      if (r.actionId !== actionId) return true;
      if (expectedAttemptId && r.attemptId !== expectedAttemptId) return true;
      return false;
    });
    if (next.length === prev.length) return false;
    atomicWriteTextSync(receiptFile, JSON.stringify(next, null, 2) + "\n", { defaultMode: 0o600 });
    return true;
  });
}

// 人工核实未确认手动交接的最终结果（在回执锁内原子核对 attemptId，防止迟到旧对话框解开或覆盖新一轮投递）：
// confirmed_not_sent 解除防重锁允许重试；confirmed_sent 按实际核实的目标会话落盘绑定（含 mode=new 首次新建场景）并解除
function resolveUncertainHandoff(options) {
  const outcome = String(options?.outcome || "").trim().toLowerCase();
  if (!["confirmed_sent", "confirmed_not_sent"].includes(outcome)) {
    fail("HANDOFF_INVALID", "核实未确认交接需要指定 confirmed_sent 或 confirmed_not_sent。");
  }
  const actionId = String(options?.actionId || "").trim();
  if (!actionId) return { ok: false, cleared: false };
  const expectedAttemptId = String(options?.attemptId || "").trim();
  const requireAttemptId = Boolean(options?.requireAttemptId);
  if (requireAttemptId && !expectedAttemptId) {
    return {
      ok: false,
      cleared: false,
      stale: true,
      code: "HANDOFF_ATTEMPT_STALE",
      error: "This verification dialog is missing a valid delivery attempt identifier.",
    };
  }
  const receiptFile = resolveHandoffReceiptStorePath(options);
  if (!fs.existsSync(receiptFile)) {
    return {
      ok: false,
      cleared: false,
      stale: true,
      code: "HANDOFF_ATTEMPT_STALE",
      error: "This unconfirmed handoff was already resolved or no longer exists.",
    };
  }
  return withFileLockSync(receiptFile, () => {
    const list = _readReceiptList(receiptFile);
    const existing = list.find((r) => r.actionId === actionId && r.status === "uncertain") || null;
    if (!existing) {
      return {
        ok: false,
        cleared: false,
        stale: true,
        code: "HANDOFF_ATTEMPT_STALE",
        error: "This unconfirmed handoff was already resolved or superseded.",
      };
    }
    if (isHandoffDispatchInFlight(options, existing.targetHarness)) {
      return {
        ok: false,
        cleared: false,
        inFlight: true,
        code: "HANDOFF_IN_FLIGHT",
        actionId: existing.actionId,
        currentAttemptId: String(existing.attemptId || ""),
        error: "Handoff dispatch is still in progress; wait for the active send attempt to settle before verifying.",
      };
    }
    const existingAttemptId = String(existing.attemptId || "").trim();
    if ((expectedAttemptId && existingAttemptId !== expectedAttemptId) || (requireAttemptId && !existingAttemptId)) {
      return {
        ok: false,
        cleared: false,
        stale: true,
        code: "HANDOFF_ATTEMPT_STALE",
        actionId: existing.actionId,
        expectedAttemptId,
        currentAttemptId: existingAttemptId,
        error: "This verification dialog belongs to an earlier delivery attempt and cannot alter the newer unconfirmed delivery.",
      };
    }
    let resolvedSid = "";
    if (outcome === "confirmed_sent") {
      resolvedSid = String(options.sessionId || existing.observedSessionId || existing.targetSessionId || "").trim();
      if (!resolvedSid) {
        fail("HANDOFF_INVALID", "确认已发送时必须指定实际收件的目标会话 ID。");
      }
      const targetHarness = options.targetHarness || existing.targetHarness;
      const isNewMode = existing.mode === "new";
      const effectiveTaskId = String(options.taskId || existing.taskId || "").trim();
      const effectiveSourceSid = String(options.sourceSessionId || existing.sourceSessionId || "").trim();
      const bindBase = {
        ...options,
        taskId: effectiveTaskId,
        sourceHarness: options.sourceHarness || existing.sourceHarness,
        sourceSessionId: effectiveSourceSid,
        targetHarness,
        sessionId: resolvedSid,
      };
      if (options.lookupTarget || options.sessions) {
        verifyTarget(context({ ...bindBase, mode: "continue", targetSessionId: undefined }), resolvedSid);
      }
      // mode=new 补记绑定时不传 targetSessionId，在同一绑定锁下写入并按确切目标与本次尝试核实落盘结果
      if (effectiveTaskId || effectiveSourceSid) {
        const bindCtx = context({
          ...bindBase,
          mode: isNewMode ? "new" : "continue",
          targetSessionId: isNewMode ? undefined : resolvedSid,
        });
        if (!bindCtx.sessionId || (bindCtx.targetSessionId && bindCtx.targetSessionId !== bindCtx.sessionId)) {
          fail("HANDOFF_INVALID", "登记需要与实际目标一致的成功会话 ID。");
        }
        _writeHandoffBindingLocked(bindCtx, { verifyPersisted: true });
      }
    }
    const next = list.filter(
      (r) => !(r.actionId === actionId && (!expectedAttemptId || String(r.attemptId || "").trim() === expectedAttemptId))
    );
    atomicWriteTextSync(receiptFile, JSON.stringify(next, null, 2) + "\n", { defaultMode: 0o600 });
    return {
      ok: true,
      cleared: true,
      outcome,
      actionId: existing.actionId,
      ...(existing.attemptId ? { attemptId: existing.attemptId } : {}),
      ...(resolvedSid ? { sessionId: resolvedSid } : {}),
    };
  });
}

// 以项目与目标 Harness 预留投递窗口，跨进程锁只保护登记操作，收到 ACK 后释放预留。
async function withHandoffReservation(options, asyncFn) {
  const ctx = context(options);
  const targetKey = createHash("sha256").update(ctx.targetHarness).digest("hex");
  const reservation = ctx.file + "." + targetKey + ".pending";
  withFileLockSync(reservation, () => {
    if (fs.existsSync(reservation)) {
      const owner = Number(fs.readFileSync(reservation, "utf8"));
      if (owner === process.pid || isPidAlive(owner)) {
        fail("HANDOFF_BUSY", "该项目已有发往目标 Harness 的接力正在等待确认，请稍后重试。");
      }
    }
    atomicWriteTextSync(reservation, String(process.pid), { defaultMode: 0o600 });
  });
  try {
    return await asyncFn();
  } finally {
    withFileLockSync(reservation, () => fs.unlinkSync(reservation));
  }
}

module.exports = {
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
};
