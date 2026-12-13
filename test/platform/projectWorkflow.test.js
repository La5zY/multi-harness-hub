// 在独立项目和真实看板文件上验证权限、跨窗口抢占、结果交接及三个 CLI 协议。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
const api = require("../../src/core/taskBoard");
const { ProjectWorkflow } = require("../../src/core/projectWorkflow");
const { ENGINES, runWorkflowCli } = require("../../src/core/workflowCli");
const { WorkflowActions } = require("../../src/services/workflowActions");

function setup(t, tasks, execute) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-flow-"));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const scope = { projectPath: path.join(home, "project"), baseHome: home };
  fs.mkdirSync(scope.projectPath);
  api.proposeGoalTaskDag({ ...scope, goal: "Goal", tasks });
  const options = { enabled: ENGINES, identity: readDirectoryIdentity(scope.projectPath) };
  const view = () => api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
  const calls = [];
  const runner = new ProjectWorkflow({
    authorize: () => "/fixture",
    execute: async (req) => {
      calls.push(req);
      return execute ? execute(req) : { answer: req.engine + " answer" };
    },
  });
  const act = (action, extra = {}) => runner.decide(scope, view().version, action, { ...options, ...extra });
  return { scope, view, options, runner, act, calls };
}

const graph = [
  { id: "A", assignee: "antigravity" },
  { id: "B", assignee: "codex", dependsOn: ["A"] },
  { id: "C", assignee: "claude", dependsOn: ["B"] },
];

test("manual and MCP checkpoint decisions cannot bypass a predecessor or imitate a human", (t) => {
  const { scope, view } = setup(t, [{ ...graph[0], checkpointRequired: true }, ...graph.slice(1)]);
  const key = { ...scope, taskId: "A", expectedTaskVersion: view().tasks[0].cardVersion, expectedStatus: "proposed" };
  assert.equal(api.claimProjectTaskDispatch(key).ok, false);
  assert.equal(api.updateProjectTaskStatus({ ...scope, taskId: "B", status: "done" }).ok, false);
  assert.equal(api.upsertProjectTask({ ...scope, task: { id: "A", checkpointRequired: false } }).ok, false);
  assert.equal(api.deleteProjectTask(key).ok, false);
  const code =
    'const m=require(process.argv[1]);m.executeMcpTool("hub_task_update_status",JSON.parse(process.argv[2])).then(r=>console.log(JSON.stringify(r)))';
  const attempt = { ...key, status: "approved", humanDecision: true };
  const result = JSON.parse(
    execFileSync(process.execPath, ["-e", code, require.resolve("../../src/mcp/hubMcpServer"), JSON.stringify(attempt)], {
      encoding: "utf8",
      env: { ...process.env, MHH_HOME: scope.baseHome, HOME: scope.baseHome, USERPROFILE: scope.baseHome },
    })
  );
  assert.equal(result.ok, false);
  assert.equal(api.updateProjectTaskStatus(attempt).ok, true);
  assert.equal(api.updateProjectTaskStatus({ ...scope, taskId: "A", status: "done" }).ok, false);
  assert.equal(
    api.updateProjectTaskStatus({ ...scope, taskId: "A", status: "review_gate", resultSummary: "draft result" }).ok,
    true
  );
  assert.doesNotMatch(JSON.stringify(api.getProjectTaskBoard(scope)), /draft result/);
  assert.equal(
    api.updateProjectTaskStatus({
      ...key,
      expectedTaskVersion: view().tasks[0].cardVersion,
      expectedStatus: "review_gate",
      humanDecision: true,
      status: "done",
    }).ok,
    true
  );
  assert.equal(api.updateProjectTaskStatus({ ...scope, taskId: "B", status: "done" }).ok, true);
  assert.equal(api.getProjectTaskBoard(scope).tasks[0].resultSummary, "draft result");
});

test("rejecting a checkpoint leaves no draft in published state and preserves completed predecessors", async (t) => {
  const { act, view, scope } = setup(t, [graph[0], { ...graph[1], checkpointRequired: true }, graph[2]]);
  await act("start");
  await act("approve");
  await assert.rejects(act("discard"), /Stop/);
  await act("stop");
  assert.equal(view().tasks[1].status, "proposed");
  assert.doesNotMatch(JSON.stringify(api.getProjectTaskBoard(scope)), /codex answer/);
  await act("discard");
  assert.deepEqual(
    view().tasks.map((t) => t.id),
    ["A"]
  );
});

test("only direct dependency results flow to the next provider, in dependency order", async (t) => {
  const { act, calls, view } = setup(t, [graph[2], graph[1], graph[0]]);
  await act("start");
  assert.deepEqual(
    calls.map((r) => r.engine),
    ["antigravity", "codex", "claude"]
  );
  assert.match(calls[1].prompt, /antigravity answer/);
  assert.match(calls[2].prompt, /codex answer/);
  assert.doesNotMatch(calls[2].prompt, /antigravity answer/);
  assert.equal(view().workflow.phase, "completed");
  assert.equal(
    view().tasks.every((t) => t.status === "done"),
    true
  );
});

test("approval, editing, revision and signoff persist across restarts and reject stale clicks", async (t) => {
  const { act, calls, scope, runner, view, options } = setup(t, [
    graph[0],
    { ...graph[1], permission: "workspace-write" },
    graph[2],
  ]);
  await act("start");
  assert.equal(view().workflow.phase, "approval");
  assert.equal(calls.length, 1);
  assert.throws(() => api.updateProjectTaskStatus({ ...scope, taskId: "B", status: "done" }), /Stop the workflow/);
  const before = view().version;
  await act("approve");
  assert.equal(calls[1].writable, true);
  assert.equal(view().workflow.phase, "review");
  assert.equal(view().workflow.pendingResult, "codex answer");
  assert.doesNotMatch(JSON.stringify(api.getProjectTaskBoard(scope)), /codex answer/);
  assert.equal(view().tasks[1].resultSummary, "");
  await assert.rejects(runner.decide(scope, before, "approve", options), /changed/);
  await act("revise", { feedback: "retest" });
  assert.equal(calls.length, 2);
  await act("approve");
  assert.match(calls[2].prompt, /retest/);
  const resumed = new ProjectWorkflow({ authorize: () => "fixture", execute: async () => ({ answer: "reviewer" }) });
  await resumed.decide(scope, view().version, "accept", options);
  assert.equal(view().workflow.phase, "completed");
  assert.equal(view().tasks[2].resultSummary, "reviewer");
  api.upsertProjectTask({ ...scope, task: { id: "side" } });
  assert.ok(view().workflow.log.some((r) => r.action === "revision requested"));
});

test("only an authorized quota failure changes providers, and no write is retried automatically", async (t) => {
  for (const [fallback, write, quota] of [
    [false, false, true],
    [true, false, true],
    [true, true, true],
    [true, false, false],
  ]) {
    const { act, calls, view } = setup(
      t,
      [
        { id: "A", assignee: "codex", permission: write ? "workspace-write" : "review" },
        { id: "B", assignee: "claude", dependsOn: ["A"] },
      ],
      async (req) => (req.engine === "codex" ? { quota, error: "stopped" } : { answer: "ok" })
    );
    await act("start", { fallback });
    if (write) await act("approve");
    if (fallback && !write && quota) {
      assert.equal(view().workflow.phase, "completed");
      assert.equal(view().tasks[0].completedBy, "claude");
      assert.equal(calls.length, 3);
    } else {
      assert.equal(view().workflow.phase, "failed");
      assert.equal(calls.length, 1);
      await act("stop");
      assert.equal(view().workflow.phase, "stopped");
    }
  }
});

test("manual reassignment needs fresh approval and acceptance before downstream work", async (t) => {
  const { act, calls, view } = setup(t, [{ id: "a", assignee: "codex" }], async (req) =>
    req.engine === "codex" ? { error: "offline" } : { answer: "recovered" }
  );
  await act("start");
  await act("transfer", { engine: "claude" });
  assert.equal(calls.length, 1);
  assert.equal(view().workflow.phase, "approval");
  await act("approve");
  assert.equal(view().workflow.phase, "review");
  await act("accept");
  assert.equal(view().tasks[0].completedBy, "claude");
});

test("simultaneous windows never double-dispatch, pausing invalidates even a late successful reply", async (t) => {
  let finish;
  const { act, view, options, scope, calls } = setup(
    t,
    graph,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const other = new ProjectWorkflow({ authorize: () => "fixture", execute: () => assert.fail("duplicate") });
  const before = view().version;
  const pending = act("start");
  await assert.rejects(other.decide(scope, before, "start", options), /changed/);
  await other.decide(scope, view().version, "pause", options);
  finish({ answer: "late" });
  await pending;
  assert.equal(view().workflow.phase, "paused");
  assert.equal(view().tasks[0].resultSummary, "");
  assert.equal(calls.length, 1);
  await act("stop");
});

test("workspace trust, folder identity, consent and stale plans are checked before dispatch", async (t) => {
  const { scope, act, view, calls } = setup(t, graph);
  const vscode = {
    workspace: { isTrusted: false, workspaceFolders: [{ uri: { scheme: "file", fsPath: scope.projectPath } }] },
    window: { showQuickPick: async () => ({ gateAll: false }), showWarningMessage: async () => undefined },
  };
  const actions = new WorkflowActions(
    vscode,
    {},
    () => ({ enabledHarnesses: ENGINES }),
    () => {}
  );
  const msg = { version: view().version, action: "start" };
  await assert.rejects(actions.handle(scope, msg), /trusted/);
  vscode.workspace.isTrusted = true;
  await actions.handle(scope, msg);
  assert.equal(view().workflow, undefined);
  vscode.window.showWarningMessage = async () => {
    api.upsertProjectTask({ ...scope, task: { id: "new" } });
    return "Authorize plan";
  };
  await assert.rejects(actions.handle(scope, msg), /changed/);
  fs.renameSync(scope.projectPath, scope.projectPath + "-old");
  fs.mkdirSync(scope.projectPath);
  await assert.rejects(act("start"), /folder changed/);
  assert.equal(calls.length, 0);
});

test("all CLI adapters use stdin and require final success, with no unapproved edits", async () => {
  for (const engine of ENGINES) {
    const input = { binary: "fixture", engine, projectPath: __dirname, prompt: "private text", writable: false };
    const output = {
      codex: '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}\n{"type":"turn.completed"}',
      claude: '{"type":"result","subtype":"success","result":"OK"}',
      antigravity: '{"event":"result","result":{"status":"SUCCESS","response":"OK"}}',
    };
    const result = await runWorkflowCli(input, async (file, args, timeout, opts) => {
      assert.equal(opts.cwd, __dirname);
      assert.match(opts.input, /private text/);
      assert.doesNotMatch(args.join(" "), /private text|bypass|skip-permissions|workspace-write/);
      assert.ok(args.includes({ codex: "read-only", claude: "Read,Grep,Glob", antigravity: "plan" }[engine]));
      return { ok: true, stdout: output[engine] };
    });
    assert.equal(result.answer, "OK");
    const partial = await runWorkflowCli(input, async () => ({
      ok: true,
      stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}',
    }));
    assert.ok(partial.error);
    if (engine !== "codex") await assert.rejects(runWorkflowCli({ ...input, writable: true }), /Codex/);
  }
});

test("a filename, model answer or timeout mentioning quota never authorizes transfer", async () => {
  const call = (result) => runWorkflowCli({ binary: "fixture", engine: "codex", prompt: "ask" }, async () => result);
  const stdout = JSON.stringify({ type: "turn.failed", error: { code: "usage_limit_reached" } });
  assert.equal((await call({ ok: false, stdout })).quota, true);
  assert.ok(!(await call({ ok: false, stdout, killed: true })).quota);
  assert.ok(!(await call({ ok: false, stdout: "{}", stderr: "quota_exhausted.txt" })).quota);
  assert.ok(!(await call({ ok: false, stdout: JSON.stringify({ type: "error", message: stdout }) })).quota);
});

test("the Nexus draft, plan authorization and two-stage run use native choices and host-owned prompts", async (t) => {
  const { scope, view } = setup(t, []);
  const choices = ["codex", "claude", "Review only", { label: "Review every step", gateAll: true }];
  const confirmations = [],
    prompts = [];
  const vscode = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: scope.projectPath } }] },
    window: {
      showInputBox: async () => "Check a deterministic sample",
      showQuickPick: async () => choices.shift(),
      showWarningMessage: async (_label, dialog, button) => {
        confirmations.push(dialog.detail);
        return button;
      },
      setStatusBarMessage() {},
    },
  };
  const actions = new WorkflowActions(
    vscode,
    { get: (id) => ({ resolveCliBinary: () => id }) },
    () => ({ enabledHarnesses: ENGINES }),
    () => {}
  );
  actions.runner.execute = async (req) => {
    prompts.push(req);
    return { answer: req.engine + " verified" };
  };
  const act = (action) => actions.handle(scope, { action, version: view().version, provider: "unapproved", writable: true });
  await act("draft");
  await act("start");
  assert.equal(prompts.length, 0);
  await act("approve");
  assert.equal(view().workflow.phase, "review");
  assert.equal(prompts.length, 1);
  await act("accept");
  assert.equal(view().workflow.phase, "approval");
  await act("approve");
  await act("accept");
  assert.deepEqual(
    prompts.map((p) => [p.binary, p.writable]),
    [
      ["codex", false],
      ["claude", false],
    ]
  );
  assert.match(prompts[1].prompt, /codex verified/);
  assert.equal(view().workflow.phase, "completed");
  assert.equal(confirmations.length, 5);
});

test("a real child aborts on Pause and no step starts before explicit retry", async (t) => {
  const { execFileAsync } = require("../../src/core/cliProcesses");
  let exits = 0;
  const { act, view, calls } = setup(t, graph, async (req) => {
    const result = await execFileAsync(process.execPath, ["-e", "setTimeout(()=>{},60000)"], 5000, { signal: req.signal });
    assert.equal(result.ok, false);
    exits++;
    return { error: "cancelled" };
  });
  const pending = act("start");
  await act("pause");
  await pending;
  assert.equal(exits, 1);
  assert.equal(view().workflow.phase, "paused");
  assert.equal(calls.length, 1);
});
