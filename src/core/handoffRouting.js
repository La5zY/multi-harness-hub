// 根据项目、任务和目标会话定位跨模型交接
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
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

// 将成功返回的会话登记为任务成员，保留反向接续所需的来源身份。
function recordHandoff(options) {
  const ctx = context(options);
  if (!ctx.sessionId || (ctx.targetSessionId && ctx.targetSessionId !== ctx.sessionId)) {
    fail("HANDOFF_INVALID", "登记需要与实际目标一致的成功会话 ID。");
  }
  if (!ctx.taskId && !ctx.sourceSessionId) return;
  return withFileLockSync(ctx.file, () => {
    const groups = readGroups(ctx.file);
    const matches = matchingGroups(groups, ctx);
    let group = matches.length === 1 ? matches[0] : null;
    if (matches.length > 1) {
      const selected = matches.filter(g => g.members.some(m => m.harness === ctx.targetHarness && m.id === ctx.sessionId));
      if (selected.length === 1) group = selected[0];
    }
    if (!group) {
      group = { taskId: ctx.taskId || "", members: [] };
      groups.push(group);
    }
    for (const [harness, id] of [[ctx.sourceHarness, ctx.sourceSessionId], [ctx.targetHarness, ctx.sessionId]]) {
      if (id && !group.members.some(m => m.harness === harness && m.id === id)) group.members.push({ harness, id });
    }
    if (ctx.mode === "new" || ctx.targetSessionId || ctx.sourceHarness === ctx.targetHarness) {
      group.preferred = (group.preferred || []).filter(m => m.harness !== ctx.targetHarness);
      group.preferred.push({ harness: ctx.targetHarness, id: ctx.sessionId });
    }
    atomicWriteTextSync(ctx.file, JSON.stringify(groups) + "\n", { defaultMode: 0o600 });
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

module.exports = { resolveHandoff, recordHandoff, sameHandoffProject, withHandoffReservation };
