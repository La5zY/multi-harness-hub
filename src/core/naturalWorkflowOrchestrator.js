/**
 * [ZH] 零配置自然语言多智能体工作流编排引擎（跨 Orca 与 VS Code 共享核心）
 * - 在任意会话的自然对话输入中实时识别分工与编排意图（如「你先实现 X，让 Codex 做 code review，再发起一个 Claude 新对话写文档」）；
 * - 自动在后台物化有序 Workflow DAG（`task-board.json`）、同步 `SHARED_MEMORY.md`，并提取需要立即后台拉起的新会话/并行委派步骤。
 *
 * [EN] Zero-Config Natural-Language Multi-Agent Workflow Orchestrator (shared across Orca & VS Code):
 * - Detects natural-language task assignments & new-conversation spawn intents inside any chat turn;
 * - Automatically materializes the ordered Workflow DAG (`taskBoard`), syncs `SHARED_MEMORY.md`, and returns background spawn dispatches.
 */
"use strict";

const { getProjectTaskBoard, proposeGoalTaskDag, updateProjectTaskStatus } = require("./taskBoard");
const { syncProjectSharedMemory, recordProjectCoordinationEvent } = require("./projectMemory");
const { HOME } = require("./workspacePaths");

const HARNESS_PATTERNS = [
  { id: "codex", label: "Codex", re: /\b(?:codex|openai|gpt(?:-[0-9a-z.]+)?|astra)\b/i },
  { id: "claude", label: "Claude", re: /\b(?:claude(?:\s*code)?|anthropic|sonnet|opus)\b/i },
  { id: "antigravity", label: "Antigravity", re: /\b(?:antigravity|agy|gemini|neon|carbon)\b/i },
];

const SELF_PRONOUN_RE = /(?:^(?:你|您|当前(?:会话|模型|agent)|本(?:会话|对话))\s*(?:先|来|负责|去|帮我|实现|修改|完成|写|做)|^\s*you\s+(?:first\s+)?(?:implement|build|fix|write|handle|refactor|update)\b)/i;

const DELEGATION_TRIGGER_RE =
  /(?:让|由|交给|派给|委派(?:给)?|转给|安排|请|叫)\s*(?:codex|openai|gpt|astra|claude(?:\s*code)?|anthropic|sonnet|opus|antigravity|agy|gemini|neon|carbon)\b|\b(?:have|let|ask|assign|delegate(?:\s+to)?|hand\s*off(?:\s+to)?)\s+(?:codex|openai|gpt|claude(?:\s*code)?|antigravity|gemini)\b/i;

const NEW_SESSION_TRIGGER_RE =
  /(?:发起|新建|另开|再开|单开|拉起|开启|开一个|创建一个)\s*(?:一个|一条|新的)?\s*(?:codex|claude|antigravity|gemini|gpt|agent)?\s*(?:新)?(?:对话|会话|窗口|线程|session|chat)|\b(?:start|spawn|open|create|fork)\s+(?:a\s+)?new\s+(?:(?:codex|claude|antigravity|gemini|parallel)\s+)?(?:chat|conversation|session|thread)\b/i;

const SEQUENTIAL_CONNECTOR_RE = /^(?:然后|接着|之后|随后|完成后|最后|再|同时|另外|并且|then|next|after\s+that|finally|meanwhile|also)\s*/i;

function detectMentionedHarness(clause, fallbackHarness = "") {
  const text = String(clause || "");
  for (const h of HARNESS_PATTERNS) {
    if (h.re.test(text)) return h.id;
  }
  if (SELF_PRONOUN_RE.test(text.trim())) return fallbackHarness || "antigravity";
  return "";
}

function inferStepPermission(clause) {
  const text = String(clause || "");
  if (/(?:review|audit|check|verify|inspect|审查|审阅|检查|核查|评审|测试验收)/i.test(text) && !/(?:fix|implement|write|build|修复|实现|编写)/i.test(text)) {
    return "read-only";
  }
  return "workspace-write";
}

function cleanStepTitleFromClause(clause, harnessId) {
  let cleaned = String(clause || "")
    .replace(SEQUENTIAL_CONNECTOR_RE, "")
    .replace(/^(?:你|您)\s*(?:先|来|负责|去)?\s*/i, "")
    .replace(/^(?:请|麻烦)?\s*(?:让|由|交给|派给|委派给?)\s*(?:codex|openai|gpt(?:-[0-9a-z.]+)?|astra|claude(?:\s*code)?|anthropic|sonnet|opus|antigravity|agy|gemini|neon|carbon)\s*(?:去|来|负责|帮我)?\s*/i, "")
    .replace(/^\s*(?:have|let|ask|assign)\s+(?:codex|openai|gpt|claude(?:\s*code)?|antigravity|gemini)\s+(?:to\s+)?/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    cleaned = `${harnessId.toUpperCase()} Task`;
  }
  return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
}

/**
 * 解析用户输入是否包含自然语言多智能体工作流编排或显式「发起新对话」指令
 * Parse a user prompt for natural-language multi-agent workflow assignments or new-session orchestration
 */
function parseNaturalWorkflowIntent(rawPrompt, { currentHarness = "antigravity" } = {}) {
  const text = String(rawPrompt || "").trim();
  if (!text || text.length < 8 || text.length > 6000) return null;
  // 忽略粘贴的代码块或系统信封头部，只分析用户的首段自然语言指令
  const userParagraph = text
    .split(/\n(?:## Attached Files|<prior_conversation_context|```)/)[0]
    .trim();
  if (!userParagraph) return null;

  const hasDelegation = DELEGATION_TRIGGER_RE.test(userParagraph);
  const hasNewSession = NEW_SESSION_TRIGGER_RE.test(userParagraph);
  if (!hasDelegation && !hasNewSession) return null;

  const rawClauses = userParagraph
    .split(/(?:[；;。!\n]+|，(?=\s*(?:然后|接着|之后|最后|同时|另外|再让|再由|让|由|交给|派给|发起|新建|另开|再开|开一个|then\b|next\b|and\s+have\b|and\s+let\b|meanwhile\b|spawn\b|start\s+a\s+new\b))|,(?=\s*(?:then\b|and\s+have\b|and\s+let\b|have\s+(?:codex|claude|antigravity)\b|start\s+a\s+new\b|spawn\s+a\s+new\b)))/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const steps = [];
  for (const clause of rawClauses) {
    const clauseNewSess = NEW_SESSION_TRIGGER_RE.test(clause);
    const mentioned = detectMentionedHarness(clause, currentHarness);
    const clauseDelegated = DELEGATION_TRIGGER_RE.test(clause);
    const isParallel = /(?:同时|并行|另外|meanwhile|in\s+parallel|separately)/i.test(clause) || clauseNewSess;

    if (mentioned || clauseNewSess || (steps.length === 0 && SELF_PRONOUN_RE.test(clause))) {
      const assignee = mentioned || currentHarness || "antigravity";
      const title = cleanStepTitleFromClause(clause, assignee);
      const isCurrentSessionStep =
        steps.length === 0 &&
        assignee === currentHarness &&
        !clauseNewSess &&
        !clauseDelegated;
      steps.push({
        title,
        clause,
        assignee,
        permission: inferStepPermission(clause),
        isCurrentSessionStep,
        spawnNewSession: Boolean(clauseNewSess || (!isCurrentSessionStep && (isParallel || assignee !== currentHarness))),
        isParallel: Boolean(isParallel || isCurrentSessionStep),
      });
    } else if (steps.length === 0 && (hasDelegation || hasNewSession)) {
      // 首句未点名但后续子句有委派（如「先把搜索框居中可拖动，然后让 Codex 跑回归审查」）
      steps.push({
        title: cleanStepTitleFromClause(clause, currentHarness),
        clause,
        assignee: currentHarness,
        permission: "workspace-write",
        isCurrentSessionStep: true,
        spawnNewSession: false,
        isParallel: true,
      });
    }
  }

  if (steps.length === 0) return null;
  if (steps.length === 1 && steps[0].isCurrentSessionStep && !hasNewSession) return null;

  const goalLine = userParagraph.split(/[\r\n。；;]/)[0].trim();
  const goal = goalLine.length > 84 ? `${goalLine.slice(0, 83)}…` : goalLine;

  return {
    matched: true,
    goal,
    hasNewSession,
    steps,
  };
}

/**
 * 将识别到的自然语言任务编排自动写入项目 Workflow DAG 与共享记忆，并返回需要后台立即拉起的新对话任务列表
 * Materialize parsed NL workflow into project Task DAG + SHARED_MEMORY.md and return immediate background spawn descriptors
 */
function materializeNaturalWorkflow({
  prompt = "",
  currentHarness = "antigravity",
  currentSessionId = "",
  projectPath = "",
  projectName = "",
  baseHome = HOME,
} = {}) {
  const parsed = parseNaturalWorkflowIntent(prompt, { currentHarness });
  if (!parsed || !projectPath) return { matched: false, tasks: [], immediateSpawns: [] };

  const runNonce = Math.random().toString(36).slice(2, 6);
  const stepIds = parsed.steps.map((_, i) => `nl-${i + 1}-${runNonce}`);
  const dagDrafts = [];
  for (let i = 0; i < parsed.steps.length; i += 1) {
    const st = parsed.steps[i];
    const prevStepId = i > 0 && !st.isParallel ? stepIds[i - 1] : "";
    dagDrafts.push({
      id: stepIds[i],
      title: st.title,
      description: st.clause,
      assignee: st.assignee,
      permission: "review",
      dependsOn: prevStepId ? [prevStepId] : [],
      ...(st.isCurrentSessionStep && currentSessionId ? { targetSessionId: currentSessionId } : {}),
    });
  }

  let canReplace = true;
  try {
    const existing = getProjectTaskBoard({ projectPath, projectName, baseHome });
    const prevTasks = Array.isArray(existing?.tasks) ? existing.tasks : [];
    const hasBlockingActive = prevTasks.some(
      (t) =>
        t?.dispatch ||
        t?.status === "in_progress" ||
        t?.status === "review_gate" ||
        (t?.checkpointRequired && t?.status !== "done")
    );
    const hasActiveLoop = Boolean(
      existing?.reviewLoop?.enabled && existing.reviewLoop.phase !== "released"
    );
    if (hasBlockingActive || hasActiveLoop) canReplace = false;
  } catch {}

  const board = proposeGoalTaskDag({
    projectPath,
    projectName,
    goal: parsed.goal,
    replaceExisting: canReplace,
    tasks: dagDrafts,
    baseHome,
  });

  const createdTasks = (Array.isArray(board?.tasks) ? board.tasks : []).filter((t) =>
    stepIds.includes(t.id)
  );
  let updatedBoard = board;
  if (createdTasks.length > 0 && parsed.steps[0]?.isCurrentSessionStep) {
    try {
      const upd = updateProjectTaskStatus({
        humanDecision: true,
        source: "natural-workflow",
        projectPath,
        projectName,
        taskId: createdTasks[0].id,
        status: "in_progress",
        baseHome,
      });
      if (upd?.board) updatedBoard = upd.board;
    } catch {}
  }

  let sharedMemoryPath = "";
  try {
    recordProjectCoordinationEvent(
      projectPath,
      {
        intent: "branch",
        targetKind: "workflow",
        targetLabel: parsed.goal.slice(0, 48),
        fromHarness: currentHarness,
        toHarness: [...new Set(parsed.steps.map((s) => s.assignee))].join("+"),
        note: `Natural-language workflow materialized (${parsed.steps.length} step(s)): ${parsed.goal}`,
      },
      { projectName, baseHome }
    );
    const memRes = syncProjectSharedMemory({ projectPath, projectName, baseHome });
    sharedMemoryPath = String(memRes?.memoryFile || "");
  } catch {}

  const finalTasks = (Array.isArray(updatedBoard?.tasks) ? updatedBoard.tasks : createdTasks).filter((t) =>
    stepIds.includes(t.id)
  );
  const immediateSpawns = [];
  for (let i = 0; i < parsed.steps.length; i += 1) {
    const st = parsed.steps[i];
    const taskCard = finalTasks.find((t) => t.id === stepIds[i]) || null;
    if (st.isCurrentSessionStep || !st.spawnNewSession) continue;
    // 无前置依赖（并行新对话或首步即委派他厂）的任务立即后台拉起；有前置依赖的步骤在看板就位待前序完成后顺延接力
    const hasBlockingDep = Array.isArray(taskCard?.dependsOn) && taskCard.dependsOn.length > 0;
    if (!hasBlockingDep) {
      immediateSpawns.push({
        taskId: taskCard?.id || "",
        targetHarness: st.assignee,
        title: st.title,
        permission: st.permission,
        prompt: [
          `# Multi-Agent Workflow Step: ${st.title}`,
          `Overall Goal: ${parsed.goal}`,
          `Assigned Role: ${st.assignee.toUpperCase()} (${st.permission})`,
          "",
          `Instruction: ${st.clause}`,
          "",
          "Coordinate via SHARED_MEMORY.md and update your workflow task status via `hub_task_update_status` when complete.",
        ].join("\n"),
      });
    }
  }

  return {
    matched: true,
    goal: parsed.goal,
    board: updatedBoard,
    tasks: finalTasks,
    immediateSpawns,
    sharedMemoryPath,
  };
}

module.exports = {
  parseNaturalWorkflowIntent,
  materializeNaturalWorkflow,
};
