// Nexus 只提交动作名和版本。权限、工作区、任务内容和实际 CLI 均由宿主重新读取。
"use strict";
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { isTrustedLocalWorkspace } = require("./workspaceProjects");
const { readDirectoryIdentity } = require("../core/projectFolderStore");
const { getProjectTaskBoard, proposeGoalTaskDag } = require("../core/taskBoard");
const { ProjectWorkflow } = require("../core/projectWorkflow");
const { ENGINES } = require("../core/workflowCli");

function trustedRoot(vscode, folder) {
  if (!isTrustedLocalWorkspace(vscode) || !folder) return false;
  return vscode.workspace.workspaceFolders?.some(({ uri }) => {
    try {
      return uri.scheme === "file" && fs.realpathSync(uri.fsPath) === fs.realpathSync(folder);
    } catch {
      return false;
    }
  });
}

function taskDetails(task) {
  return [
    task.id + " · " + task.assignee + " · " + (task.permission || "review") + (task.checkpointRequired ? " · checkpoint" : ""),
    task.title,
    task.description,
    task.dependsOn?.length ? "After " + task.dependsOn.join(", ") : "",
    task.resultSummary && "Result · " + (task.completedBy || task.assignee) + "\n" + task.resultSummary,
  ]
    .filter(Boolean)
    .join("\n");
}

function report(scope, board) {
  const steps = board.tasks.map((t) => "[" + t.status + "] " + taskDetails(t));
  const events = (board.workflow?.log || []).map((e) =>
    [new Date(e.at).toISOString(), e.taskId, e.engine, e.action, e.detail].filter(Boolean).join(" · ")
  );
  return [scope.projectPath, board.goal, ...steps, board.workflow?.pendingResult, board.workflow?.feedback, events.join("\n")]
    .filter(Boolean)
    .join("\n\n");
}

// 不依赖模型生成权限。没有现成任务图时，用户可从两个独立角色开始。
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
        assignee: lead,
        description: goal.trim(),
        permission: edit ? "workspace-write" : "review",
      },
      {
        id: "review-" + id,
        title: "Independent review",
        assignee: reviewer,
        dependsOn: ["work-" + id],
        description: "Check the preceding work against the goal. Verify evidence and report gaps, risks and next steps.",
      },
    ],
  });
}

class WorkflowActions {
  constructor(vscode, registry, config, changed) {
    this.vscode = vscode;
    this.enabled = () => ENGINES.filter((e) => config().enabledHarnesses.includes(e));
    this.runner = new ProjectWorkflow({
      changed,
      authorize: (scope, engine) => {
        if (!trustedRoot(vscode, scope.projectPath) || !this.enabled().includes(engine)) return "";
        return registry.get(engine)?.resolveCliBinary(vscode);
      },
    });
  }

  async handle(scope, msg) {
    const vscode = this.vscode;
    const { action } = msg;
    const board = getProjectTaskBoard({ ...scope, includeCardVersion: true });
    if (msg.version !== board.version) throw new Error("Workflow changed. Review the latest board.");
    const run = board.workflow;
    if (action === "details") {
      const document = await vscode.workspace.openTextDocument({ language: "plaintext", content: report(scope, board) });
      return vscode.window.showTextDocument(document, { preview: true });
    }
    const enabled = this.enabled();
    if (action === "draft") {
      if (enabled.length < 2) throw new Error("Enable at least two assistants for a new workflow.");
      if (board.tasks.some((t) => t.status !== "done")) throw new Error("Resolve pending tasks first.");
      return draft(vscode, scope, board, enabled);
    }
    const identity = readDirectoryIdentity(scope.projectPath);
    if (!["stop", "pause"].includes(action) && !trustedRoot(vscode, scope.projectPath)) {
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
        ? report(scope, board)
        : [
            scope.projectPath,
            board.goal,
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
              (task?.permission === "workspace-write"
                ? " This step can edit files and run local commands in the Codex workspace sandbox."
                : "");
      const button = buttons[action];
      const agreed = await confirmAction(vscode, button, info, detail);
      if (agreed !== button) return;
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

module.exports = { WorkflowActions, taskDetails, trustedRoot, confirmAction };
