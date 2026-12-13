// 任务看板的唯一写入入口。手动派单、MCP 和已授权的工作流共用同一份图和跨窗口锁。
"use strict";
const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { HOME } = require("./workspacePaths");
const { cleanTitle } = require("./sessionRecords");
const { resolveProjectBucketDir } = require("./gitWorkspace");
const { atomicWriteTextSync, withFileLockSync, readJsonStore } = require("./fileStore");

// 从磁盘读取指定项目的多模型目标与子任务（Task DAG）状态文件
function _readTaskState(
  projectPath = "",
  projectName = "",
  baseHome = HOME,
  forUpdate = false,
  { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome)
) {
  const state = readJsonStore(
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
  if (forUpdate === true && workflowActive(state)) throw new Error("Stop the workflow in Nexus before editing this board.");
  return state;
}

function workflowActive(board) {
  return board.workflow && !["completed", "stopped"].includes(board.workflow.phase);
}

function blockedBy(tasks, task) {
  const done = new Set(tasks.filter((t) => t.status === "done" && !t.dispatch).map((t) => t.id));
  return (task.dependsOn || []).filter((id) => !done.has(id));
}

// 用拓扑排序检验整批节点。先加入所有 ID，因此同一批中允许先引用后声明。
function validateTaskGraph(tasks) {
  const remaining = new Map();
  const followers = new Map();
  for (const task of tasks) {
    if (remaining.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);
    remaining.set(task.id, (task.dependsOn || []).length);
    followers.set(task.id, []);
  }
  const ready = [];
  for (const task of tasks) {
    if (!remaining.get(task.id)) ready.push(task.id);
    for (const dependency of task.dependsOn || []) {
      if (!followers.has(dependency)) throw new Error(`Unknown dependency ${dependency} for task ${task.id}`);
      followers.get(dependency).push(task.id);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const id of followers.get(ready[i])) {
      const count = remaining.get(id) - 1;
      remaining.set(id, count);
      if (count === 0) ready.push(id);
    }
  }
  if (ready.length !== tasks.length) throw new Error("Task dependencies contain a cycle");
  const finished = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
  for (const task of tasks) {
    if (["in_progress", "review_gate", "done"].includes(task.status) && task.dependsOn?.some((id) => !finished.has(id)))
      throw new Error("Complete the prerequisites first");
  }
}

// 将项目的总目标与子任务 DAG 列表跨进程原子持久化写回 `tasks.json`
function _writeTaskState(projectPath, projectName, state, baseHome = HOME) {
  const { dir, tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(dir, { recursive: true });
  validateTaskGraph(state.tasks);
  const next = {
    goal: String(state.goal || ""),
    updatedAt: Date.now(),
    tasks: Array.isArray(state.tasks) ? state.tasks : [],
    ...(state.workflow ? { workflow: state.workflow } : {}),
  };
  atomicWriteTextSync(tasksFile, JSON.stringify(next, null, 2) + "\n", { defaultMode: 0o600 });
  return next;
}

// 目标、任务、指派和投递预留共同确定卡片版本。只在界面快照附加，避免写回磁盘或传入模型。
function taskCardVersion(goal, task) {
  return createHash("sha256")
    .update(JSON.stringify([goal, task]))
    .digest("hex");
}

// 人工授权绑定整张任务图。禁止在锁内等待网络、子进程或用户选择。
function editWorkflow({ projectPath, projectName = "", baseHome = HOME }, expectedVersion, mutate) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(bucket.tasksFile, () => {
    const state = _readTaskState(projectPath, projectName, baseHome, "workflow", bucket);
    if (taskCardVersion(projectPath, state) !== expectedVersion) throw new Error("Workflow changed. Review the latest board.");
    validateTaskGraph(state.tasks);
    mutate(state);
    const next = _writeTaskState(projectPath, projectName, state, baseHome);
    return { ...next, version: taskCardVersion(projectPath, next) };
  });
}

// 获取项目完整的目标与多模型任务看板对象（含 goal、updatedAt 与 tasks）
function getProjectTaskBoard({ projectPath = "", projectName = "", baseHome = HOME, includeCardVersion = false } = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const state = _readTaskState(projectPath, projectName, baseHome, false, bucket);
  if (includeCardVersion) {
    state.version = taskCardVersion(projectPath, state);
    state.tasks = state.tasks.map((task) => ({ ...task, cardVersion: taskCardVersion(state.goal, task) }));
  } else return sharedBoard(bucket.recoveryDir ? { ...state, recoveryDir: bucket.recoveryDir } : state);
  return bucket.recoveryDir ? { ...state, recoveryDir: bucket.recoveryDir } : state;
}

// 共享记忆、MCP 与房间只需要任务进度和已验收的内容。
function sharedBoard(state) {
  const tasks = state.tasks.map((task) => {
    if (!task.checkpointRequired || task.status === "done") return task;
    return { ...task, resultSummary: "", artifactId: "" };
  });
  if (!state.workflow) return { ...state, tasks };
  const { phase, taskId, engine, error } = state.workflow;
  return { ...state, tasks, workflow: { phase, taskId, engine, error } };
}

// 规范化单个 DAG 子任务的标题、指派模型、状态枚举、前置依赖与产出摘要
function _normalizeTask(t, idx = 0) {
  const validStatuses = new Set(["proposed", "approved", "in_progress", "review_gate", "done"]);
  const st = String(t?.status || "proposed").toLowerCase();
  return {
    id: String(t?.id || `task-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`),
    title: cleanTitle(t?.title || `Subtask ${idx + 1}`, `Subtask ${idx + 1}`, 120),
    description: String(t?.description || ""),
    assignee: String(t?.assignee || "codex"),
    status: validStatuses.has(st) ? st : "proposed",
    dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map((d) => String(d)) : [],
    checkpointRequired: Boolean(t?.checkpointRequired || t?.permission === "workspace-write"),
    permission: t?.permission === "workspace-write" ? "workspace-write" : "review",
    artifactId: String(t?.artifactId || ""),
    resultSummary: String(t?.resultSummary || ""),
    updatedAt: Date.now(),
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
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    if (expectedVersion && expectedVersion !== taskCardVersion(projectPath, prev))
      throw new Error("Workflow changed. Review the latest board.");
    const incoming = (Array.isArray(tasks) ? tasks : []).map((t, i) => _normalizeTask(t, i));
    if (incoming.some((t) => t.checkpointRequired && t.status !== "proposed"))
      throw new Error("Checkpoints require human approval in Nexus");
    if (prev.tasks.some((t) => t.checkpointRequired && t.status !== "done") && (replaceExisting || (goal && goal !== prev.goal)))
      throw new Error("Resolve existing checkpoints before changing the goal");
    if (replaceExisting && prev.tasks.some((t) => t.dispatch))
      throw new Error("Resolve pending task dispatch before replacing the board");
    const incomingIds = new Set(incoming.map((t) => t.id));
    if (incomingIds.size !== incoming.length) throw new Error("Duplicate task IDs in proposal");
    const existingIds = new Set(prev.tasks.map((t) => t.id));
    // 相同显式 ID 的提案可安全重试，已完成的任务不能退回到起始状态。
    const merged = replaceExisting ? incoming : [...prev.tasks, ...incoming.filter((t) => !existingIds.has(t.id))];
    return _writeTaskState(
      projectPath,
      projectName,
      {
        workflow: prev.workflow,
        goal: goal || prev.goal,
        tasks: merged,
      },
      baseHome
    );
  });
}

// 新增单条项目子任务或按 task.id 更新已有子任务详情（全程持有文件互斥锁，防止并发覆盖）
function upsertProjectTask({ projectPath = "", projectName = "", task = {}, goal = "", baseHome = HOME } = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    const list = [...prev.tasks];
    const idx = task.id ? list.findIndex((x) => x.id === task.id) : -1;
    let saved;
    if (idx >= 0) {
      if (list[idx].dispatch) return { ok: false, error: "Resolve pending task dispatch before editing this task" };
      if (list[idx].checkpointRequired) return { ok: false, error: "Use Nexus to review a protected checkpoint" };
      saved = _normalizeTask({ ...list[idx], ...task, id: list[idx].id }, idx);
      list[idx] = saved;
    } else {
      saved = _normalizeTask(task, list.length);
      list.push(saved);
    }
    if (saved.checkpointRequired && saved.status !== "proposed")
      return { ok: false, error: "Checkpoints require human approval in Nexus" };
    const board = _writeTaskState(
      projectPath,
      projectName,
      { workflow: prev.workflow, goal: goal || prev.goal, tasks: list },
      baseHome
    );
    return { ok: true, task: saved, board };
  });
}

// 在磁盘锁中预留一次外部派单，跨窗口共享；不把锁持有到模型响应结束。
function claimProjectTaskDispatch({ projectPath, projectName = "", taskId, expectedTaskVersion, baseHome = HOME }) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const board = _readTaskState(projectPath, projectName, baseHome, true);
    validateTaskGraph(board.tasks);
    const task = board.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    // 旧窗口的「核对」按钮不能在另一窗口已解除预留后变成「发送」，也不能确认新一轮投递。
    if (expectedTaskVersion !== taskCardVersion(board.goal, task)) {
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
    const token = randomUUID();
    task.dispatch = { token, phase: "pending", pid: process.pid, at: Date.now(), previousStatus: task.status };
    _writeTaskState(projectPath, projectName, board, baseHome);
    return { ok: true, goal: board.goal, task, token };
  });
}

// 原生回执只更新自己的预留，迟到回执不能覆盖另一个窗口或模型已经推进的状态。
function finishProjectTaskDispatch({ projectPath, projectName = "", taskId, token, outcome, baseHome = HOME }) {
  const awaitingConfirmation = ["unknown", "prefill", "clipboard-fallback", "terminal"].includes(outcome);
  if (!token || (!awaitingConfirmation && outcome !== "sent" && outcome !== "not_sent")) return false;
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const board = _readTaskState(projectPath, projectName, baseHome, true);
    const task = board.tasks.find((t) => t.id === taskId);
    if (!task || task.dispatch?.token !== token) return false;
    if (awaitingConfirmation && task.status === task.dispatch.previousStatus) {
      task.dispatch.phase = outcome;
    } else {
      if (outcome === "sent" && task.status === task.dispatch.previousStatus) task.status = "in_progress";
      delete task.dispatch;
    }
    _writeTaskState(projectPath, projectName, board, baseHome);
    return true;
  });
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
  resultSummary,
  artifactId,
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    const list = [...prev.tasks];
    const idx = list.findIndex((t) => t.id === taskId);
    if (idx < 0) return { ok: false, error: `Task not found: ${taskId}` };
    if (
      (expectedStatus && list[idx].status !== expectedStatus) ||
      (expectedTaskVersion !== undefined && expectedTaskVersion !== taskCardVersion(prev.goal, list[idx]))
    ) {
      return { ok: false, error: "This task or goal changed in another window. Check the refreshed task board." };
    }
    const dispatch = list[idx].dispatch;
    const current = list[idx];
    const human = humanDecision && expectedTaskVersion && expectedStatus === current.status;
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
    if (status && status !== "proposed" && blockedBy(list, current).length)
      return { ok: false, error: "Complete the prerequisites first" };
    if (
      current.status === "done" &&
      status &&
      status !== "done" &&
      list.some((t) => t.dependsOn?.includes(taskId) && (t.dispatch || !["proposed", "approved"].includes(t.status)))
    ) {
      return { ok: false, error: "Resolve dependent tasks first" };
    }
    // 旧窗口只能看到业务状态，无法证明上一次投递未送达。只允许模型补充结果或推进执行。
    if (
      dispatch &&
      (expectedStatus !== undefined ||
        (assignee && assignee !== list[idx].assignee) ||
        (status && !["in_progress", "review_gate", "done"].includes(status)))
    ) {
      return { ok: false, error: "Check delivery on the task board before changing or retrying this task." };
    }
    list[idx] = _normalizeTask(
      {
        ...list[idx],
        status: status || list[idx].status,
        assignee: assignee || list[idx].assignee,
        resultSummary: resultSummary !== undefined ? resultSummary : list[idx].resultSummary,
        artifactId: artifactId !== undefined ? artifactId : list[idx].artifactId,
      },
      idx
    );
    if (dispatch) list[idx].dispatch = dispatch;
    const board = _writeTaskState(projectPath, projectName, { ...prev, tasks: list }, baseHome);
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
    const nextTasks = prev.tasks
      .filter((t) => t.id !== taskId)
      .map((t) => (t.dependsOn?.includes(taskId) ? { ...t, dependsOn: t.dependsOn.filter((id) => id !== taskId) } : t));
    const board = _writeTaskState(projectPath, projectName, { ...prev, tasks: nextTasks }, baseHome);
    return { ok: true, board };
  });
}

module.exports = {
  sharedBoard,
  editWorkflow,
  getProjectTaskBoard,
  proposeGoalTaskDag,
  upsertProjectTask,
  updateProjectTaskStatus,
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
  deleteProjectTask,
};
