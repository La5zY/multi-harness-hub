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

// 每个模拟 CLI 都使用独立入口，Windows 走与厂商 npm 包相同的 Node 启动路径。
function nodeCliFixture(home, harness, source) {
  const dir = fs.mkdtempSync(path.join(home, harness + "-cli-"));
  const windows = process.platform === "win32";
  const pkg = harness === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
  const root = windows ? path.join(dir, "node_modules", pkg) : dir;
  fs.mkdirSync(root, { recursive: true });
  const entry = path.join(root, "cli.cjs");
  fs.writeFileSync(entry, "#!/usr/bin/env node\n" + source, { mode: 0o700 });
  if (!windows) return entry;
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ bin: { [harness]: "cli.cjs" } }));
  const shim = path.join(dir, harness + ".cmd");
  fs.writeFileSync(shim, "@exit /b 9\r\n");
  return shim;
}

// 侧聊在收到 turn/start 回执后即返回，模拟服务仍须发出匹配的终态才能正常关闭管道。
function codexCliFixture(home, source) {
  return nodeCliFixture(home, "codex", `
function acknowledgeTurn(msg, id) {
  console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id } } }));
  console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed",
    params: { threadId: msg.params.threadId, turn: { id, status: "completed" } } }));
}
` + source);
}

// 测试失败或模拟进程仍在退出时，先等子进程释放工作目录，再由 t.after 清理目录。
async function disposeCliFixture(provider) {
  const { once } = require("node:events");
  const exits = [...provider._activeChildren].map(child => once(child, "close", { signal: AbortSignal.timeout(5000) }));
  provider.dispose();
  await Promise.all(exits);
}

// Windows 不允许删除仍被 SQLite 占用的文件。在同一清理回调中保证先关闭再删目录。
function databaseFixture(t, prefix) {
  const { DatabaseSync } = require("node:sqlite");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    openDb(file) {
      const db = new DatabaseSync(file);
      connections.push(db);
      return db;
    },
  };
}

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

test("real CLI quota envelopes across Codex, Claude and Antigravity trigger quotaFailure while answers and stderr stay blocked", async () => {
  const probe = (engine, stdout) => runWorkflowCli({ binary: "fixture", engine, prompt: "check" }, async () => ({ ok: false, stdout }));
  assert.equal(
    (await probe("codex", JSON.stringify({ type: "turn.failed", error: { message: "You have hit your usage limit (usage_limit_reached)." } }))).quota,
    true
  );
  assert.equal(
    (await probe("claude", JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, result: "You've hit your limit" }))).quota,
    true
  );
  assert.equal(
    (await probe("antigravity", JSON.stringify({ event: "result", result: { status: "ERROR", error: "rpc error: code = ResourceExhausted desc = You've reached your quota limit" } }))).quota,
    true
  );
  assert.ok(
    !(await probe("antigravity", JSON.stringify({ event: "result", result: { status: "SUCCESS", finished_reason: "print_timeout", response: "truncated" } }))).answer
  );
});

test("stopped or moved project folders can still stop and discard orphaned workflows, and subprojects satisfy trustedRoot", async (t) => {
  const { trustedRoot } = require("../../src/services/workflowActions");
  const { act, view, scope } = setup(t, [{ ...graph[0], checkpointRequired: true }, graph[1]]);
  const subproject = path.join(scope.projectPath, "packages", "web");
  fs.mkdirSync(subproject, { recursive: true });
  const vscodeMock = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: scope.projectPath } }] },
  };
  assert.equal(trustedRoot(vscodeMock, subproject), true);

  await act("start");
  assert.equal(view().workflow.phase, "approval");
  fs.renameSync(scope.projectPath, scope.projectPath + "-moved");
  await act("stop");
  assert.equal(view().workflow.phase, "stopped");
  await act("discard");
  assert.deepEqual(view().tasks, []);
});

test("task-adaptive squad matchmaking, reusable presets, role-change tracking and multi-harness Side Chat handoff work end-to-end", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { syncProjectSharedMemory } = require("../../src/core/projectMemory");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-squad-"));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const projectPath = path.join(home, "repo");
  fs.mkdirSync(projectPath);

  const sessions = [
    { id: "agy-main", harness: "antigravity", title: "Agy Feature Thread", projectPath, updatedAt: 200 },
    { id: "cdx-merged", harness: "codex", title: "Publish Hub", projectPath, isMergedGroup: true, updatedAt: 100 },
    { id: "cld-arch", harness: "claude", title: "Claude Spec", projectPath, updatedAt: 150 },
  ];

  // 1. Task-type classification & session auto-binding
  const featSquad = charterApi.recommendProjectSquad({
    goal: "Implement topbar squad collaboration UI",
    enabledHarnesses: ["antigravity", "codex"],
    projectSessions: sessions,
    baseHome: home,
  });
  assert.equal(featSquad.presetId, "feature-build-ship");
  assert.equal(featSquad.chainLabel, "Agy -> Codex");
  assert.equal(featSquad.roles[0].sessionId, "agy-main");
  assert.equal(featSquad.roles[1].sessionId, "cdx-merged");

  const archSquad = charterApi.recommendProjectSquad({
    goal: "Decouple DAG protocol architecture",
    enabledHarnesses: ["antigravity", "codex", "claude"],
    projectSessions: sessions,
    baseHome: home,
  });
  assert.equal(archSquad.presetId, "arch-build-review");
  assert.equal(new Set(archSquad.roles.map((r) => r.harness)).size, 3);

  // 2. Role-transition tracking across revisions & SHARED_MEMORY.md sync
  const rev1 = charterApi.saveProjectCollaborationCharter({
    projectPath,
    projectName: "Code Harness",
    presetId: featSquad.presetId,
    presetName: featSquad.presetName,
    protocolNote: "Agy builds; Codex reviews, tests and ships.",
    roles: [
      { id: "lead", title: "Primary Release Author", harness: "codex", sessionId: "cdx-merged", sessionTitle: "Publish Hub" },
    ],
    baseHome: home,
  });
  assert.equal(rev1.revision, 1);
  charterApi.markCharterRolesNotified({ projectPath, projectName: "Code Harness", revision: 1, roleIds: ["lead"], baseHome: home });

  const rev2 = charterApi.saveProjectCollaborationCharter({
    projectPath,
    projectName: "Code Harness",
    presetId: featSquad.presetId,
    presetName: featSquad.presetName,
    protocolNote: "Agy builds; Codex reviews, tests and ships.",
    roles: featSquad.roles,
    baseHome: home,
  });
  assert.equal(rev2.revision, 2);
  const reviewerRole = rev2.roles.find((r) => r.id === "reviewer");
  assert.equal(reviewerRole.previousRoleTitle, "Primary Release Author");
  assert.equal(rev2.pendingNotifications.length, 2);

  const summons = charterApi.buildRoleSummonsPrompt({
    projectName: "Code Harness",
    projectPath,
    charter: rev2,
    targetRole: reviewerRole,
    goal: "Ship squad collaboration",
  });
  assert.match(summons, /transitioned from \*\*Primary Release Author\*\* to \*\*Reviewer, QA & Release Gatekeeper\*\*/);

  const mem = syncProjectSharedMemory({ projectPath, projectName: "Code Harness", projectSessions: sessions, baseHome: home });
  assert.match(fs.readFileSync(mem.memoryFile, "utf8"), /Active Squad & Collaboration Charter/);

  // 3. Real ProviderRegistry routes Antigravity, Claude and Codex cleanly, rejecting prefill or mismatched session IDs
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const realRegistry = new ProviderRegistry(null, { baseHome: home });
  for (const targetHarness of ["antigravity", "claude", "codex"]) {
    const provider = realRegistry.get(targetHarness);
    const targetSession = { id: `${targetHarness}-1`, harness: targetHarness, projectPath, title: `${targetHarness} thread` };
    provider.findHandoffThread = (sid) => (sid === targetSession.id ? targetSession : null);
    provider.readStorage = () => ({ sessions: [targetSession] });
    let sendCalls = 0;
    provider.sendPromptInExtension = async (_vs, opts) => {
      sendCalls++;
      return { ok: true, accepted: true, sessionId: opts.sessionId, reused: true, via: "extension" };
    };
    const okRes = await sendSideChatHandoff(
      { registry: realRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home },
      { projectPath, targetHarness, targetSessionId: targetSession.id, mode: "continue", prompt: "Summon role" }
    );
    assert.equal(okRes.accepted, true);
    assert.equal(sendCalls, 1);

    provider.sendPromptInExtension = async () => ({
      ok: true,
      accepted: false,
      sessionId: targetSession.id,
      via: "prefill",
    });
    const prefillRes = await sendSideChatHandoff(
      { registry: realRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home },
      { projectPath, targetHarness, targetSessionId: targetSession.id, mode: "continue", prompt: "Prefill only" }
    );
    assert.equal(prefillRes.accepted, false);

    provider.sendPromptInExtension = async () => ({
      ok: true,
      accepted: true,
      sessionId: "wrong-other-session",
      via: "extension",
    });
    const mismatchRes = await sendSideChatHandoff(
      { registry: realRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home },
      { projectPath, targetHarness, targetSessionId: targetSession.id, mode: "continue", prompt: "Wrong thread" }
    );
    assert.equal(mismatchRes.accepted, false);
  }
});

test("QA hardening: atomic charter+DAG rollback, strict dispatch gates, disk identity trust, quota filenames and Agy cleanup ownership", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { registerCustomProject } = require("../../src/core/projectMemory");
  const { trustedRoot } = require("../../src/services/workflowActions");
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-qa-hardening-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projectPath = path.join(home, "repo-a");
  const decoyPath = path.join(home, "repo-b");
  const standaloneDir = path.join(home, ".multi-harness-hub", "Conversations");
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(decoyPath, { recursive: true });
  fs.mkdirSync(standaloneDir, { recursive: true });

  // 1. Standalone window directory identity defense against folder replacement / symlink swap
  registerCustomProject({ projectPath, baseHome: home });
  const fakeStandaloneVs = {
    env: { remoteName: "" },
    workspace: {
      isTrusted: true,
      workspaceFile: undefined,
      workspaceFolders: [{ uri: { scheme: "file", fsPath: standaloneDir } }],
    },
  };
  assert.equal(trustedRoot(fakeStandaloneVs, projectPath, home), true);
  const movedAway = path.join(home, "repo-a-moved");
  fs.renameSync(projectPath, movedAway);
  fs.mkdirSync(projectPath, { recursive: true });
  assert.equal(trustedRoot(fakeStandaloneVs, projectPath, home), false, "recreated folder with new inode must not inherit trust");
  fs.rmdirSync(projectPath);
  fs.symlinkSync(decoyPath, projectPath, process.platform === "win32" ? "junction" : "dir");
  assert.equal(trustedRoot(fakeStandaloneVs, projectPath, home), false, "symlink replacement must not inherit trust");
  fs.rmSync(projectPath, { force: true, recursive: true });
  fs.renameSync(movedAway, projectPath);
  assert.equal(trustedRoot(fakeStandaloneVs, projectPath, home), true);

  // 2. Charter revision concurrency, substantive field change detection, cross-harness session stripping & protocolNote preservation
  const c1 = charterApi.saveProjectCollaborationCharter({
    projectPath,
    projectName: "Repo A",
    protocolNote: "Keep permanent protocol",
    roles: [
      { id: "design", title: "Architect", harness: "claude", sessionId: "cld-1" },
      { id: "build", title: "Builder", harness: "codex", sessionId: "cdx-1", dependsOn: ["design"], permission: "workspace-write" },
    ],
    baseHome: home,
  });
  assert.equal(c1.revision, 1);
  charterApi.markCharterRolesNotified({
    projectPath,
    projectName: "Repo A",
    revision: 1,
    deliveries: [
      { roleId: "design", harness: "claude", sessionId: "cld-1" },
      { roleId: "build", harness: "codex", sessionId: "wrong-session" },
    ],
    baseHome: home,
  });
  const afterMismatchMark = charterApi.getProjectCollaborationCharter({ projectPath, projectName: "Repo A", baseHome: home });
  assert.deepEqual(afterMismatchMark.pendingNotifications.map((p) => p.roleId), ["build"]);

  assert.throws(
    () =>
      charterApi.saveProjectCollaborationCharter({
        projectPath,
        projectName: "Repo A",
        roles: c1.roles,
        expectedRevision: 99,
        baseHome: home,
      }),
    /changed in another window/
  );

  // Changing only permission/checkpointRequired/dependsOn increments revision and preserves protocolNote when omitted
  const c2 = charterApi.saveProjectCollaborationCharter({
    projectPath,
    projectName: "Repo A",
    expectedRevision: 1,
    roles: c1.roles.map((r) => ({ ...r, permission: "review", checkpointRequired: false, dependsOn: [] })),
    baseHome: home,
  });
  assert.equal(c2.revision, 2);
  assert.equal(c2.protocolNote, "Keep permanent protocol");
  assert.deepEqual(c2.pendingNotifications.map((p) => p.roleId), ["design", "build"]);

  // Disabling a harness never carries its sessionId onto a different harness
  const rebound = charterApi.recommendProjectSquad({
    enabledHarnesses: ["codex"],
    projectSessions: [],
    currentCharter: c2,
    baseHome: home,
  });
  assert.equal(rebound.roles.find((r) => r.id === "design").harness, "codex");
  assert.equal(rebound.roles.find((r) => r.id === "design").sessionId, "");

  // Atomic rollback: invalid summon goal leaves charter revision and roles untouched
  assert.throws(
    () =>
      charterApi.commitCharterWithTaskDag({
        projectPath,
        projectName: "Repo A",
        goal: "   ",
        roles: [{ id: "solo", title: "Solo", harness: "codex" }],
        baseHome: home,
      }),
    /goal is required/i
  );
  assert.equal(charterApi.getProjectCollaborationCharter({ projectPath, projectName: "Repo A", baseHome: home }).revision, 2);

  // 3. Separation of notify_roles vs task execution + updateProjectTaskStatus assignee validation
  const committed = charterApi.commitCharterWithTaskDag({
    projectPath,
    projectName: "Repo A",
    goal: "Gated pipeline",
    roles: [
      { id: "design", title: "Design", harness: "claude", sessionId: "cld-1" },
      { id: "build", title: "Build", harness: "codex", sessionId: "cdx-1", dependsOn: ["design"], permission: "workspace-write" },
    ],
    baseHome: home,
  });
  const buildTask = committed.rawBoard.tasks.find((item) => item.role === "build");
  const blockedDispatch = await charterApi.executeValidatedStepDispatch({
    projectPath,
    projectName: "Repo A",
    taskId: buildTask.id,
    charter: committed.charter,
    baseHome: home,
    sendFn: async () => ({ ok: true, accepted: true, sessionId: "cdx-1" }),
  });
  assert.equal(blockedDispatch.ok, false);
  assert.match(blockedDispatch.error, /Workspace-write/i);
  assert.equal(
    api.updateProjectTaskStatus({ projectPath, projectName: "Repo A", taskId: buildTask.id, assignee: "nonexistent", baseHome: home }).ok,
    false
  );

  const prevMhhHome = process.env.MHH_HOME;
  let win = null;
  try {
    process.env.MHH_HOME = home;
    win = registerSideChatWindow({
      baseHome: home,
      getProjects: () => [projectPath],
      isFocused: () => true,
      onDispatch: (r) => ({ ok: true, accepted: true, sessionId: r.targetSessionId || "s-1" }),
    });
    await win.ready;
    const rejectedMcp = await executeMcpTool("hub_squad_orchestrate", {
      operation: "notify_roles",
      projectPath,
      dispatchStepRoleId: "build",
      dispatchToSideChat: true,
    });
    assert.equal(rejectedMcp.ok, false);
  } finally {
    win?.dispose();
    if (prevMhhHome === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = prevMhhHome;
  }

  // 4. Quota filename false-positive immunity & Agy unowned session cleanup safety
  for (const [engine, ev] of [
    ["codex", { type: "turn.failed", error: { code: "invalid_file", message: "File 'quota_exhausted.txt' missing" } }],
    ["claude", { type: "result", is_error: true, errors: ["missing quota_exceeded.log"] }],
    ["antigravity", { event: "result", result: { status: "ERROR", error: { code: "not_found", message: "missing usage_limit_reached.md" } } }],
    ["antigravity", { event: "error", conversation_id: "12345678-1234-1234-1234-123456789012" }],
  ]) {
    const argvCalls = [];
    const cliOut = await runWorkflowCli(
      { binary: "mock-cli", engine, projectPath, prompt: "check" },
      async (_bin, argv) => {
        argvCalls.push(argv);
        return { ok: false, stdout: JSON.stringify(ev), stderr: "" };
      }
    );
    assert.equal(Boolean(cliOut.quota), false, `${engine} file error must not be treated as quota exhaustion`);
    assert.equal(argvCalls.some((a) => a[0] === "conversations"), false, "unowned Agy conversation must never be cleaned");
  }

  // 5. Read-only CLI run cannot auto-complete implementation or release roles without human review gate
  const { act, view } = setup(
    t,
    [
      { id: "impl", title: "Lead Architect & Builder", role: "builder", assignee: "antigravity", permission: "review" },
      { id: "ship", title: "Reviewer, QA & Release Gatekeeper", role: "reviewer", assignee: "codex", dependsOn: ["impl"], permission: "review" },
    ],
    async () => ({ answer: "In read-only mode I cannot edit files or run tests." })
  );
  await act("start");
  assert.equal(view().workflow.phase, "review");
  assert.equal(view().tasks[0].status, "review_gate");
  assert.equal(view().tasks[1].status, "proposed");
});

test("R1-R14 Round-2 QA regression suite: cross-process atomicity, transport safety, MCP coordination, CLI guards, delivery gates, and presets", async (t) => {
  const { spawn } = require("node:child_process");
  const charterApi = require("../../src/core/collaborationCharter");
  const { withFileLockSync } = require("../../src/core/fileStore");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { registerSideChatWindow, dispatchToSideChatWindow } = require("../../src/core/sideChatTransport");
  const { runWorkflowCli } = require("../../src/core/workflowCli");

  // R1: 两个独立进程并发提交契约与任务看板，失败方不得回滚或删除另一进程刚写入的新协议（覆盖已有与新建两条分支）
  for (const existingInitial of [true, false]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r1-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r1");
    fs.mkdirSync(projectPath, { recursive: true });
    const rolesA = [{ id: "builder", title: "Builder A", harness: "codex", sessionId: "a1" }];
    const rolesB = [{ id: "builder", title: "Builder B", harness: "codex", sessionId: "b1" }];
    let expRev = 0;
    let expBoard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).version;
    if (existingInitial) {
      const c1 = charterApi.saveProjectCollaborationCharter({
        projectPath,
        protocolNote: "Proto V1",
        roles: rolesA,
        expectedRevision: 0,
        baseHome: home,
      });
      expRev = c1.revision;
    }
    const { tasksFile } = resolveProjectBucketDir(projectPath, "", home);
    const workerCode = `
      const C = require(${JSON.stringify(require.resolve("../../src/core/collaborationCharter"))});
      const opts = JSON.parse(process.argv[1]);
      try {
        const res = C.commitCharterWithTaskDag(opts);
        console.log(JSON.stringify({ ok: true, rev: res.charter.revision, note: res.charter.protocolNote }));
      } catch (err) {
        console.log(JSON.stringify({ ok: false, error: err.message }));
      }
    `;
    let childAOut = "";
    let childADone;
    withFileLockSync(tasksFile, () => {
      const childA = spawn(
        process.execPath,
        [
          "-e",
          workerCode,
          JSON.stringify({
            projectPath,
            goal: "Goal A",
            protocolNote: "Proto A",
            roles: rolesA,
            expectedRevision: expRev,
            expectedBoardVersion: expBoard,
            baseHome: home,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      childA.stdout.on("data", (d) => { childAOut += String(d); });
      childADone = new Promise((resolve) => childA.once("close", resolve));
      // 在释放任务看板锁前先在当前进程内完成 B 的原子提交，确保 A 在获取锁后因看板/契约冲突失败
      const resB = charterApi.commitCharterWithTaskDag({
        projectPath,
        goal: "Goal B",
        protocolNote: "Proto B",
        roles: rolesB,
        expectedRevision: expRev,
        expectedBoardVersion: expBoard,
        baseHome: home,
      });
      assert.equal(resB.charter.protocolNote, "Proto B");
    });
    await childADone;
    const parsedA = JSON.parse(childAOut.trim());
    assert.equal(parsedA.ok, false, "Process A must lose optimistic-lock race cleanly");
    const finalCharter = charterApi.getProjectCollaborationCharter({ projectPath, baseHome: home });
    const finalBoard = api.getProjectTaskBoard({ projectPath, baseHome: home });
    assert.ok(finalCharter, "Process B charter must survive Process A failure");
    assert.equal(finalCharter.protocolNote, "Proto B");
    assert.equal(finalBoard.goal, "Goal B");
  }

  // R2 (后端): 清除契约写入单调递增墓碑版本号，旧版本号在清空及重建后均不能重新生效
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r2-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r2");
    fs.mkdirSync(projectPath, { recursive: true });
    const r = [{ id: "lead", title: "Lead", harness: "codex", sessionId: "s1" }];
    const v1 = charterApi.saveProjectCollaborationCharter({ projectPath, roles: r, expectedRevision: 0, baseHome: home });
    assert.equal(v1.revision, 1);
    assert.throws(
      () => charterApi.clearProjectCollaborationCharter({ projectPath, expectedRevision: 99, baseHome: home }),
      /another window/i
    );
    const cleared = charterApi.clearProjectCollaborationCharter({ projectPath, expectedRevision: 1, baseHome: home });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.revision, 2);
    assert.equal(charterApi.getProjectCollaborationCharter({ projectPath, baseHome: home }), null);
    assert.equal(charterApi.readProjectCharterRevision({ projectPath, baseHome: home }), 2);
    assert.throws(
      () => charterApi.saveProjectCollaborationCharter({ projectPath, roles: r, expectedRevision: 1, baseHome: home }),
      /another window/i
    );
    const v3 = charterApi.saveProjectCollaborationCharter({ projectPath, roles: r, expectedRevision: 2, baseHome: home });
    assert.equal(v3.revision, 3);
  }

  // R3, R4 & R14: Antigravity 切换会话/新建失败/跨项目新会话/取消中止、Claude/Agy 截止时间过期、手动原生派发禁切终端
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r34-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "workspace");
    fs.mkdirSync(projectPath, { recursive: true });
    const registry = new ProviderRegistry(null, { baseHome: home });
    t.after(() => { for (const prov of registry.list()) prov.dispose(); });
    const agy = registry.get("antigravity");
    const cld = registry.get("claude");
    const cdx = registry.get("codex");

    let claudeSpawns = 0;
    cld.resolveCliBinary = () => "/mock/claude";
    cld._runClaudePrintTurn = async (_cli, opts) => {
      if (opts.signal?.aborted || (opts.deadline > 0 && Date.now() >= opts.deadline)) {
        return { ok: false, accepted: false, dispatched: false, timedOut: true };
      }
      claudeSpawns++;
      return { ok: true, sessionId: opts.sessionId };
    };
    cdx.sendPromptInExtension = async () => ({ ok: false, accepted: false, dispatched: false, error: "busy" });

    let state = {};
    let mode = "";
    let abortCtrl = new AbortController();
    const mockVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: {
        executeCommand: async (cmd, arg) => {
          if (cmd === "antigravity.openConversation") {
            if (mode === "openFail") return false;
            state.current = arg;
            if (mode === "delayed") {
              state.opened?.();
              await state.delay;
            }
          }
          if (cmd === "antigravity.startNewConversation") {
            state.newAttempts = (state.newAttempts || 0) + 1;
            if (mode === "newFail") return false;
            state.current = "new";
          }
          if (cmd === "antigravity.addContext") {
            state.context = state.current;
            if (mode === "abort") abortCtrl.abort();
          }
          if (cmd === "antigravity.triggerSend") {
            state.sent = state.current;
            return true;
          }
          return true;
        },
      },
    };
    agy._sleep = async (ms) => {
      if (ms === 620 && mode === "switch") state.current = "B";
      if (ms === 160 && mode === "switchLate") state.current = "B";
    };
    agy.detectFocusedSession = () => ({ sessionId: state.current, focusedAt: Date.now() });
    agy.readStorage = () => ({
      sessions: state.sent
        ? [{ id: "other-proj-session", projectPath: path.join(home, "other"), harness: "antigravity" }]
        : [],
    });
    for (const prov of registry.list()) {
      prov.findHandoffThread = () => ({ id: "A", projectPath, harness: prov.id });
      prov.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: "/mock/cli" });
    }
    let terminalCalls = 0;
    const bridge = { runInHarnessTerminal: async () => { terminalCalls++; return true; } };

    // R3: switch during 620ms settle
    state = { current: "B" }; mode = "switch"; abortCtrl = new AbortController();
    let res = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi", signal: abortCtrl.signal,
    });
    assert.equal(res.accepted, false);
    assert.equal(state.context, undefined);
    assert.equal(state.sent, undefined);

    // R3: switchLate during 160ms pre-send
    state = { current: "B" }; mode = "switchLate"; abortCtrl = new AbortController();
    res = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi", signal: abortCtrl.signal,
    });
    assert.equal(res.accepted, false);
    assert.equal(state.sent, undefined);

    // R3: newFail stops without sending to B
    state = { current: "B" }; mode = "newFail"; abortCtrl = new AbortController();
    res = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", mode: "new", prompt: "hi", signal: abortCtrl.signal,
    });
    assert.equal(res.accepted, false);
    assert.equal(state.newAttempts, 2);
    assert.equal(state.context, undefined);
    assert.equal(state.sent, undefined);

    // R3: newOther never adopts another project's new session
    state = { current: "B" }; mode = "newOther"; abortCtrl = new AbortController();
    res = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", mode: "new", prompt: "hi", signal: abortCtrl.signal,
    });
    assert.equal(res.ok, false);
    assert.equal(res.accepted, null);
    assert.notEqual(res.sessionId, "other-proj-session");

    // R4: abort during addContext stops before triggerSend
    state = { current: "B" }; mode = "abort"; abortCtrl = new AbortController();
    res = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi", signal: abortCtrl.signal,
    });
    assert.equal(res.accepted, false);
    assert.equal(state.sent, undefined);

    // R4: expired deadline blocks both Claude and Antigravity before invoking native send
    state = { current: "B" }; mode = "ok"; claudeSpawns = 0;
    const expAgy = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi", deadline: Date.now() - 1000,
    });
    const expCld = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, {
      projectPath, targetHarness: "claude", targetSessionId: "A", mode: "continue", prompt: "hi", deadline: Date.now() - 1000,
    });
    assert.equal(expAgy.accepted, false);
    assert.equal(state.sent, undefined);
    assert.equal(expCld.accepted, false);
    assert.equal(claudeSpawns, 0);

    // R4: disposing loopback window while Antigravity is opening aborts before addContext/triggerSend
    let startOpen, resumeOpen, finishReceipt;
    let sawAbort = false;
    const openedP = new Promise((r) => { startOpen = r; });
    const receiptP = new Promise((r) => { finishReceipt = r; });
    mode = "delayed";
    state = { current: "B", opened: startOpen, delay: new Promise((r) => { resumeOpen = r; }) };
    const win = registerSideChatWindow({
      baseHome: home,
      getProjects: () => [projectPath],
      isFocused: () => true,
      onDispatch: async (r) => {
        r.signal.addEventListener("abort", () => { sawAbort = true; });
        const out = await sendSideChatHandoff({ registry, vscode: mockVscode, bridge, baseHome: home }, r);
        finishReceipt(out);
        return out;
      },
    });
    await win.ready;
    const pending = dispatchToSideChatWindow({
      baseHome: home, projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi",
    });
    await openedP;
    win.dispose();
    await pending;
    resumeOpen();
    const afterDispose = await receiptP;
    assert.equal(sawAbort, true);
    assert.equal(state.sent, undefined);
    assert.equal(afterDispose.accepted, false);

    // R14: manual extension taskDispatch must never silently fall back to terminal
    mode = "openFail";
    const manualCdx = await registry.sendPrompt("codex", mockVscode, bridge, {
      prompt: "step", sessionId: "A", taskDispatch: true, mode: "extension", projectPath,
    });
    const manualAgy = await registry.sendPrompt("antigravity", mockVscode, bridge, {
      prompt: "step", sessionId: "A", taskDispatch: true, mode: "extension", projectPath,
    });
    assert.equal(manualCdx.ok, false);
    assert.equal(manualAgy.ok, false);
    assert.equal(terminalCalls, 0);
  }

  // R5 & R6: MCP 版本字段声明、通知中途改绑跳过旧会话、跨轮同名角色仅派发新任务、覆盖执行中拒绝与重复请求去重
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r56-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r56");
    fs.mkdirSync(projectPath, { recursive: true });
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool, MCP_TOOLS } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });

    const squadTool = MCP_TOOLS.find((d) => d.name === "hub_squad_orchestrate");
    assert.ok(squadTool.inputSchema.properties.expectedRevision, "schema must declare expectedRevision");
    assert.ok(squadTool.inputSchema.properties.expectedBoardVersion, "schema must declare expectedBoardVersion");
    assert.ok(squadTool.inputSchema.properties.requestId, "schema must declare requestId");

    const roles = [
      { id: "first", harness: "codex", title: "First", sessionId: "f1" },
      { id: "second", harness: "claude", title: "Second", sessionId: "s1" },
    ];
    let scenario = "";
    const delivered = [];
    const win = registerSideChatWindow({
      baseHome: home,
      getProjects: () => [projectPath],
      isFocused: () => true,
      onDispatch: (r) => {
        if (scenario === "mid-rebind" && r.targetSessionId === "f1") {
          const cur = charterApi.getProjectCollaborationCharter({ projectPath, baseHome: home });
          charterApi.saveProjectCollaborationCharter({
            projectPath,
            baseHome: home,
            expectedRevision: cur.revision,
            roles: cur.roles.map((x) => (x.id === "second" ? { ...x, sessionId: "s2" } : x)),
          });
        }
        delivered.push({ target: r.targetSessionId, prompt: r.prompt, taskId: r.taskId });
        return { ok: true, accepted: true, sessionId: r.targetSessionId };
      },
    });
    await win.ready;
    t.after(() => win.dispose());

    await executeMcpTool("hub_squad_orchestrate", { operation: "configure", projectPath, roles });
    scenario = "mid-rebind";
    const midRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "notify_roles", projectPath, expectedRevision: 1, dispatchToSideChat: true, forceNotifyAll: true,
    });
    assert.equal(midRes.ok, true);
    assert.deepEqual(delivered.map((d) => d.target), ["f1"], "must skip stale s1 after mid-broadcast rebind");
    assert.equal(midRes.deliveries.find((d) => d.roleId === "second")?.code, "CHARTER_VERSION_CONFLICT");

    const staleNotify = await executeMcpTool("hub_squad_orchestrate", {
      operation: "notify_roles", projectPath, expectedRevision: 1, dispatchToSideChat: true, roleIds: ["second"],
    });
    assert.equal(staleNotify.ok, false);
    const staleClear = await executeMcpTool("hub_squad_orchestrate", {
      operation: "clear", projectPath, expectedRevision: 1,
    });
    assert.equal(staleClear.ok, false);

    // R5: append same-role second cycle dispatches ONLY new cycle task to f-new with NEW-GOAL
    delivered.length = 0;
    scenario = "append";
    await executeMcpTool("hub_squad_orchestrate", { operation: "summon", projectPath, roles, goal: "OLD-GOAL" });
    const appendRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "NEW-GOAL",
      replaceExisting: false,
      requestId: "req-append-1",
      roles: [{ ...roles[0], sessionId: "f-new", title: "Next" }],
      roleIds: ["first"],
      dispatchStepRoleId: "first",
      dispatchToSideChat: true,
    });
    assert.equal(appendRes.ok, true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].target, "f-new");
    assert.equal(delivered[0].prompt.includes("NEW-GOAL"), true);
    assert.equal(delivered[0].prompt.includes("OLD-GOAL"), false);
    const tasksAfterAppend = api.getProjectTaskBoard({ projectPath, baseHome: home }).tasks;
    const newTask = tasksAfterAppend.find((x) => x.targetSessionId === "f-new");
    assert.equal(newTask.status, "in_progress");

    // Replacing while in_progress is blocked; replaying same requestId is blocked
    const replaceBlocked = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon", projectPath, goal: "THIRD-GOAL", roles, replaceExisting: true,
    });
    assert.equal(replaceBlocked.ok, false);
    const replayBlocked = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon", projectPath, goal: "NEW-GOAL", roles, replaceExisting: false, requestId: "req-append-1",
    });
    assert.equal(replayBlocked.ok, false);
  }

  // R7 & R8: antigravity-cli/brain 旧会话绝不误清理；含空格的额度词文件名不触发跨模型额度接力，真实额度码仍触发
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r78-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r78");
    const oldId = "11111111-2222-3333-4444-555555555555";
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "brain", oldId), { recursive: true });
    fs.mkdirSync(projectPath, { recursive: true });

    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const cliCalls = [];
      await runWorkflowCli(
        { binary: "mock-agy", engine: "antigravity", projectPath, prompt: "check" },
        async (_bin, argv) => {
          cliCalls.push(argv);
          return {
            ok: false,
            stdout: JSON.stringify({ event: "init", conversation_id: oldId }) + "\n" +
              JSON.stringify({ event: "result", result: { status: "ERROR", error: { message: "boom" } } }),
            stderr: "",
          };
        }
      );
      assert.equal(cliCalls.some((a) => a.includes("clean")), false, "preexisting antigravity-cli session must never be cleaned");
    } finally {
      process.env.HOME = prevHome;
    }

    for (const [engine, msg] of [
      ["codex", "Failed to read 'docs/insufficient quota notes.md': ENOENT"],
      ["claude", "Cannot open out of credits reports.csv in workspace"],
    ]) {
      const out = await runWorkflowCli(
        { binary: "mock-cli", engine, projectPath, prompt: "check" },
        async () => ({
          ok: false,
          stdout: JSON.stringify(
            engine === "codex"
              ? { type: "turn.failed", error: { message: msg } }
              : { type: "result", is_error: true, errors: [msg] }
          ),
          stderr: "",
        })
      );
      assert.equal(Boolean(out.quota), false, `filename "${msg}" must not trigger quota handoff`);
    }
    const realQuota = await runWorkflowCli(
      { binary: "mock-cli", engine: "codex", projectPath, prompt: "check" },
      async () => ({
        ok: false,
        stdout: JSON.stringify({ type: "turn.failed", error: { code: "insufficient_quota", message: "Quota exceeded" } }),
        stderr: "",
      })
    );
    assert.equal(Boolean(realQuota.quota), true, "structured insufficient_quota code must still trigger handoff");
  }

  // R9: 自定义 dev/qa 及中文角色只读拒绝停在 review_gate；带「尚未放行」摘要的任务禁止通过 MCP/upsert/未确认 UI 标为 done
  {
    const { act, view } = setup(
      t,
      [
        { id: "dev", title: "功能开发", role: "dev", assignee: "antigravity", permission: "review" },
        { id: "qa", title: "质量验收", role: "qa", assignee: "codex", dependsOn: ["dev"], permission: "review" },
      ],
      async () => ({ answer: "当前权限不支持写文件，未修改任何代码，未运行测试。" })
    );
    await act("start");
    assert.equal(view().workflow.phase, "review");
    assert.equal(view().tasks[0].status, "review_gate");
    assert.equal(view().tasks[1].status, "proposed");

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r9-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r9");
    fs.mkdirSync(projectPath, { recursive: true });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "QA Gate",
      tasks: [
        { id: "rev-1", title: "Review", role: "reviewer", assignee: "codex", status: "in_progress", resultSummary: "验收中，尚未放行。" },
        { id: "next-1", title: "Next", assignee: "codex", dependsOn: ["rev-1"] },
      ],
    });
    assert.equal(api.updateProjectTaskStatus({ projectPath, baseHome: home, taskId: "rev-1", status: "done", source: "mcp" }).ok, false);
    assert.equal(api.upsertProjectTask({ projectPath, baseHome: home, task: { id: "rev-1", title: "Review", status: "done" } }).ok, false);
    const nextCard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === "next-1");
    assert.equal(api.claimProjectTaskDispatch({ projectPath, baseHome: home, taskId: "next-1", expectedTaskVersion: nextCard.cardVersion }).ok, false);
  }

  // R10: 改派模型自动清空旧会话 ID、按模型匹配角色绑定、派发使用锁内最新上游摘要并校验摘要指纹
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r10-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo-r10");
    fs.mkdirSync(projectPath, { recursive: true });
    const charter = charterApi.saveProjectCollaborationCharter({
      projectPath,
      baseHome: home,
      roles: [
        { id: "build", title: "Builder", harness: "antigravity", sessionId: "agy-1" },
        { id: "rev", title: "Reviewer", harness: "codex", sessionId: "codex-1", dependsOn: ["build"] },
      ],
    });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Ship",
      tasks: [
        { id: "t-build", title: "Builder", role: "build", assignee: "antigravity", status: "done", resultSummary: "STALE" },
        { id: "t-rev", title: "Reviewer", role: "rev", assignee: "codex", targetSessionId: "codex-1", dependsOn: ["t-build"] },
      ],
    });
    api.upsertProjectTask({ projectPath, baseHome: home, task: { id: "t-rev", title: "Reviewer", assignee: "claude" } });
    const reassigned = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === "t-rev");
    assert.equal(reassigned.assignee, "claude");
    assert.equal(reassigned.targetSessionId || "", "", "upsert assignee change must clear stale targetSessionId");

    let sentPayload = null;
    const dispatchRes = await charterApi.executeValidatedStepDispatch({
      projectPath,
      baseHome: home,
      taskId: "t-rev",
      charter,
      sendFn: async (payload) => {
        sentPayload = payload;
        return { ok: true, accepted: true, sessionId: "claude-new" };
      },
    });
    assert.equal(dispatchRes.ok, true);
    assert.equal(sentPayload.targetSessionId, "", "reassigned claude task must not inherit codex-1 from charter");

    // 另一任务带有有效目标会话：在 verifyBoundSession 期间并发改写上游结果 STALE -> REVISED，派发必须注入锁内最新 REVISED 且拒绝过期摘要指纹
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Ship 2",
      replaceExisting: false,
      tasks: [
        { id: "u1", title: "Build", role: "build", assignee: "antigravity", status: "done", resultSummary: "STALE" },
        { id: "u2", title: "Review", role: "rev", assignee: "claude", targetSessionId: "claude-1", dependsOn: ["u1"] },
        { id: "u3", title: "Review 2", role: "rev", assignee: "claude", targetSessionId: "claude-1", dependsOn: ["u1"] },
      ],
    });
    const staleDigest = charterApi.computeUpstreamResultsDigest([
      { id: "u1", status: "done", completedBy: "antigravity", resultSummary: "STALE" },
    ]);
    let revisedPayload = null;
    const liveRes = await charterApi.executeValidatedStepDispatch({
      projectPath,
      baseHome: home,
      taskId: "u2",
      charter,
      verifyBoundSession: () => {
        api.updateProjectTaskStatus({ projectPath, baseHome: home, taskId: "u1", resultSummary: "REVISED" });
        return true;
      },
      sendFn: async (payload) => {
        revisedPayload = payload;
        return { ok: true, accepted: true, sessionId: "claude-1" };
      },
    });
    assert.equal(liveRes.ok, true);
    assert.equal(revisedPayload.prompt.includes("REVISED"), true, "dispatch must inject locked REVISED upstream summary");
    assert.equal(revisedPayload.prompt.includes("STALE"), false);

    const staleDigestRes = await charterApi.executeValidatedStepDispatch({
      projectPath,
      baseHome: home,
      taskId: "u3",
      expectedUpstreamDigest: staleDigest,
      charter,
      verifyBoundSession: () => true,
      sendFn: async () => ({ ok: true, accepted: true, sessionId: "claude-1" }),
    });
    assert.equal(staleDigestRes.ok, false);
    assert.equal(staleDigestRes.code, "UPSTREAM_CHANGED");
  }

  // R11 & R12: 单模型保留全部角色、自定义 workspace-write Codex 权限不被降级、缺失预设报错、分页外绑定会话保留
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r1112-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const preset of charterApi.BUILTIN_SQUAD_FORMATIONS) {
      const rec = charterApi.recommendProjectSquad({
        formationId: preset.id,
        enabledHarnesses: ["codex"],
        baseHome: home,
      });
      assert.deepEqual(
        rec.roles.map((r) => r.id),
        preset.roles.map((r) => r.id),
        `solo-harness must keep all roles for ${preset.id}`
      );
    }
    const savedPreset = charterApi.saveCollaborationPreset({
      name: "Dual Codex Write",
      roles: [
        { id: "plan", title: "Planner", harness: "codex", permission: "review" },
        { id: "edit", title: "Editor", harness: "codex", permission: "workspace-write", dependsOn: ["plan"] },
      ],
      baseHome: home,
    });
    const rec3 = charterApi.recommendProjectSquad({
      formationId: savedPreset.id,
      enabledHarnesses: ["antigravity", "codex", "claude"],
      baseHome: home,
    });
    const editRole = rec3.roles.find((r) => r.id === "edit");
    assert.equal(editRole.harness, "codex");
    assert.equal(editRole.permission, "workspace-write");

    charterApi.deleteCollaborationPreset({ presetId: savedPreset.id, baseHome: home });
    assert.throws(
      () => charterApi.recommendProjectSquad({ formationId: savedPreset.id, baseHome: home }),
      /not found/i
    );

    const offPage = charterApi.assignIdealHarnessesAndSessions({
      templateRoles: [{ id: "rev", title: "Reviewer", harness: "codex" }],
      enabledHarnesses: ["codex"],
      projectSessions: [{ id: "recent-1", harness: "codex", title: "Recent 1", updatedAt: 200 }],
      existingRoles: [{ id: "rev", harness: "codex", sessionId: "older-offpage-1", sessionTitle: "Older Bound" }],
      verifySession: (_h, sid) => sid === "older-offpage-1",
    });
    assert.equal(offPage[0].sessionId, "older-offpage-1");
  }
});

test("R1-R12 Round-3 edge-case regressions: consistent snapshots, unreadable focus, corrupted receipts, CLI goal isolation, DB-only sessions, failure verdicts, empty assignee, disabled Codex write, and custom squad summon", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const charterApi = require("../../src/core/collaborationCharter");
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
  const { runWorkflowCli } = require("../../src/core/workflowCli");
  const { ProjectWorkflow } = require("../../src/core/projectWorkflow");

  // R1: readConsistentSquadSnapshot 与带锁读写保持角色与看板强一致
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r1-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    charterApi.commitCharterWithTaskDag({
      projectPath,
      goal: "Cycle 1",
      protocolNote: "Note 1",
      roles: [{ id: "b", title: "Builder", harness: "codex", sessionId: "c1" }],
      baseHome: home,
    });
    const snap = charterApi.readConsistentSquadSnapshot({ projectPath, includeCardVersion: true, baseHome: home });
    assert.equal(snap.charter.protocolNote, "Note 1");
    assert.equal(snap.board.goal, "Cycle 1");
    assert.equal(snap.charterRevision, 1);
  }

  // R3 & R4: 无法读取 Antigravity 焦点时严禁盲发或伪造确认；Claude 损坏回执保持 uncertain/dispatched:true 不允许重投
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r34-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "ws");
    fs.mkdirSync(projectPath, { recursive: true });
    const registry = new ProviderRegistry(null, { baseHome: home });
    t.after(() => { for (const p of registry.list()) p.dispose(); });
    const agy = registry.get("antigravity");
    const cld = registry.get("claude");

    let addContextCount = 0;
    let triggerSendCount = 0;
    const mockVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: {
        executeCommand: async (cmd) => {
          if (cmd === "antigravity.addContext") addContextCount++;
          if (cmd === "antigravity.triggerSend") triggerSendCount++;
          return true;
        },
      },
    };
    agy._sleep = async () => {};
    // 模拟焦点不可读（返回空 sessionId）
    agy.detectFocusedSession = () => ({ sessionId: "", focusedAt: 0, isHomeScreen: false });
    agy.findHandoffThread = () => ({ id: "A", projectPath, harness: "antigravity" });
    agy.detectCapabilities = () => ({ hasExtension: true, hasCli: false });

    const unreadableRes = await sendSideChatHandoff(
      { registry, vscode: mockVscode, bridge: {}, baseHome: home },
      { projectPath, targetHarness: "antigravity", targetSessionId: "A", mode: "continue", prompt: "hi" }
    );
    assert.equal(unreadableRes.ok, false);
    assert.equal(unreadableRes.accepted, false);
    assert.equal(addContextCount, 0, "unreadable focus must stop before addContext");
    assert.equal(triggerSendCount, 0, "unreadable focus must stop before triggerSend");

    // 模拟 Claude CLI 已接收 prompt 但返回损坏/截断的非 JSON 回执 -> 必须返回 uncertain:true 且 dispatched:true（禁止释放预留重投）
    const fakeCorruptClaude = nodeCliFixture(home, "claude",
      "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write('{truncated-json'); });"
    );
    cld.resolveCliBinary = () => fakeCorruptClaude;
    cld.findHandoffThread = () => ({ id: "cld-1", projectPath, harness: "claude" });
    cld.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: fakeCorruptClaude });
    const corruptReceipt = await sendSideChatHandoff(
      { registry, vscode: mockVscode, bridge: {}, baseHome: home },
      { projectPath, targetHarness: "claude", targetSessionId: "cld-1", mode: "continue", prompt: "hi" }
    );
    assert.equal(corruptReceipt.ok, false);
    assert.equal(corruptReceipt.accepted, null);
    assert.equal(corruptReceipt.uncertain, true);
    assert.equal(corruptReceipt.dispatched, true);
  }

  // R5: 追加新目标周期后，CLI 执行上一轮旧任务时 prompt 仍携带旧目标而非混入新一轮目标
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r5-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "OLD-CYCLE-GOAL",
      tasks: [{ id: "old-step", title: "Analyze", assignee: "codex", permission: "review" }],
    });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "NEW-CYCLE-GOAL",
      replaceExisting: false,
      tasks: [{ id: "new-step", title: "Followup", assignee: "codex", permission: "review", dependsOn: ["old-step"] }],
    });
    const capturedPrompts = [];
    const wf = new ProjectWorkflow({
      authorize: () => "fixture",
      execute: async (req) => {
        capturedPrompts.push(req.prompt);
        return { answer: "Analysis complete." };
      },
    });
    const boardBefore = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true });
    const identity = require("../../src/core/projectFolderStore").readDirectoryIdentity(projectPath);
    await wf.decide({ projectPath, baseHome: home }, boardBefore.version, "start", {
      identity,
      enabled: ["codex"],
      gateAll: false,
    });
    assert.equal(capturedPrompts.length, 2);
    assert.equal(capturedPrompts[0].includes("OLD-CYCLE-GOAL"), true);
    assert.equal(capturedPrompts[0].includes("NEW-CYCLE-GOAL"), false);
    assert.equal(capturedPrompts[1].includes("NEW-CYCLE-GOAL"), true);
  }

  // R6: 通知期间若目标任务被并发改派模型，步骤投递必须拦截而不是发给变更后的模型
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r6-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });

    const sentTargets = [];
    const win = registerSideChatWindow({
      baseHome: home,
      getProjects: () => [projectPath],
      isFocused: () => true,
      onDispatch: (r) => {
        sentTargets.push({ harness: r.targetHarness, sid: r.targetSessionId });
        if (r.targetSessionId === "a1") {
          // 通知第一个角色期间，并发把第二个角色对应的任务改派为 claude
          const b = api.getProjectTaskBoard({ projectPath, baseHome: home });
          const secondTask = b.tasks.find((x) => x.role === "second");
          if (secondTask) {
            api.updateProjectTaskStatus({ projectPath, baseHome: home, taskId: secondTask.id, assignee: "claude" });
          }
        }
        return { ok: true, accepted: true, sessionId: r.targetSessionId };
      },
    });
    await win.ready;
    t.after(() => win.dispose());

    const res = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Parallel roles",
      roles: [
        { id: "first", title: "First", harness: "antigravity", sessionId: "a1" },
        { id: "second", title: "Second", harness: "codex", sessionId: "c1" },
      ],
      dispatchStepRoleId: "second",
      dispatchToSideChat: true,
    });
    assert.equal(res.ok, true);
    assert.equal(sentTargets.some((x) => x.harness === "claude"), false, "must never deliver to reassigned harness mid-broadcast");
    const secondDelivery = res.deliveries.find((d) => d.roleId === "second");
    assert.equal(secondDelivery.ok, false);
  }

  // R7: 仅有 conversation_summaries.db 或 conversations/<id>.db 记录的已有会话绝不能被列入清理
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r7-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const dbOnlyId = "22222222-3333-4444-5555-666666666666";
    const convDbId = "33333333-4444-5555-6666-777777777777";
    const agyRoot = path.join(home, ".gemini", "antigravity");
    fs.mkdirSync(path.join(agyRoot, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(agyRoot, "conversations", `${convDbId}.db`), "sqlite");
    const db = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO conversation_summaries (conversation_id) VALUES (?)").run(dbOnlyId);
    db.close();

    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      for (const existingId of [dbOnlyId, convDbId]) {
        const calls = [];
        await runWorkflowCli(
          { binary: "mock-agy", engine: "antigravity", projectPath, prompt: "check" },
          async (_bin, argv) => {
            calls.push(argv);
            return {
              ok: false,
              stdout: JSON.stringify({ event: "init", conversation_id: existingId }) + "\n" +
                JSON.stringify({ event: "result", result: { status: "ERROR", error: { message: "err" } } }),
              stderr: "",
            };
          }
        );
        assert.equal(calls.some((a) => a.includes("clean")), false, `db-backed session ${existingId} must never be cleaned`);
      }
    } finally {
      process.env.HOME = prevHome;
    }
  }

  // R8: 普通错误文本（无结构化额度码或协议级额度标记）绝不触发跨模型额度接力
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r8-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const [engine, stdout] of [
      ["codex", JSON.stringify({ type: "turn.failed", error: { message: "Insufficient quota in local mock test config" } })],
      ["claude", JSON.stringify({ type: "result", is_error: true, errors: ["Usage limit reached in user fixture"] })],
      ["antigravity", JSON.stringify({ event: "result", result: { status: "ERROR", error: "Quota exceeded for model mock" } })],
    ]) {
      const out = await runWorkflowCli(
        { binary: "mock-cli", engine, projectPath: home, prompt: "check" },
        async () => ({ ok: false, stdout, stderr: "" })
      );
      assert.equal(Boolean(out.quota), false, `plain error text must not trigger quota handoff for ${engine}`);
    }
  }

  // R9: 明确表示「测试失败，不能上线」的审核结论禁止标为 done 且禁止解锁下游（涵盖任务看板与 CLI 流程）
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r9-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Release Gate",
      tasks: [
        { id: "qa-1", title: "QA", role: "qa", assignee: "codex", status: "in_progress" },
        { id: "ship-1", title: "Ship", role: "release", assignee: "codex", dependsOn: ["qa-1"] },
      ],
    });
    const rejectDone = api.updateProjectTaskStatus({
      projectPath,
      baseHome: home,
      taskId: "qa-1",
      status: "done",
      resultSummary: "测试失败，不能上线",
      source: "mcp",
    });
    assert.equal(rejectDone.ok, false);
    const shipCard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === "ship-1");
    assert.equal(api.claimProjectTaskDispatch({ projectPath, baseHome: home, taskId: "ship-1", expectedTaskVersion: shipCard.cardVersion }).ok, false);

    // 即使在 CLI 工作流中非 gated 节点返回「测试失败，不能上线」，也必须停在 review_gate 而不解锁下游
    const { act, view } = setup(
      t,
      [
        { id: "step1", title: "Check", assignee: "codex", permission: "review" },
        { id: "step2", title: "Deploy", assignee: "codex", dependsOn: ["step1"], permission: "review" },
      ],
      async () => ({ answer: "测试失败，不能上线" })
    );
    await act("start");
    assert.equal(view().workflow.phase, "review");
    assert.equal(view().tasks[0].status, "review_gate");
    assert.equal(view().tasks[1].status, "proposed");
  }

  // R10: upsert 指派模型为空时，既不得把 claude 任务静默改为 codex 并继承 claude 会话 ID，也不得给无指派新任务挂载 targetSessionId
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r10-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Assign safety",
      tasks: [{ id: "t1", title: "Review", assignee: "claude", targetSessionId: "claude-1" }],
    });
    const emptyUpdate = api.upsertProjectTask({
      projectPath,
      baseHome: home,
      task: { id: "t1", title: "Review", assignee: "" },
    });
    assert.equal(emptyUpdate.ok, true);
    assert.equal(emptyUpdate.task.assignee, "claude");
    assert.equal(emptyUpdate.task.targetSessionId || "", "", "empty assignee update must clear stale sessionId");

    const orphanCreate = api.upsertProjectTask({
      projectPath,
      baseHome: home,
      task: { id: "t2", title: "Orphan", assignee: "", targetSessionId: "agy-9" },
    });
    assert.equal(orphanCreate.ok, false, "creating task with targetSessionId and empty assignee must be rejected");
  }

  // R11 & R12: 禁用 Codex 后拒绝排入 workspace-write 任务；自定义编队可直接召集，已删除模板明确报错不被静默替换
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r3-r1112-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });

    // R11: 禁用 Codex 时排入需要 workspace-write 的任务必须报错拒绝
    const disabledWriteRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Edit code",
      enabledHarnesses: ["antigravity", "claude"],
      roles: [{ id: "edit", title: "Editor", harness: "codex", permission: "workspace-write" }],
    });
    assert.equal(disabledWriteRes.ok, false);
    assert.equal(disabledWriteRes.code, "HARNESS_DISABLED");

    // R12: 自定义编队（presetId: "custom"）配置后可直接召集
    const customCfg = await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath,
      presetId: "custom",
      presetName: "My Custom Squad",
      roles: [
        { id: "lead", title: "Lead", harness: "antigravity" },
        { id: "gate", title: "Gate", harness: "codex", dependsOn: ["lead"] },
      ],
    });
    assert.equal(customCfg.ok, true);
    const customSummon = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Run custom squad directly",
      presetId: "custom",
    });
    assert.equal(customSummon.ok, true);
    assert.equal(customSummon.charter.presetId, "custom");

    // R12: 显式指定已删除模板 ID 即使同时传了 roles 也必须报错，不得静默替换
    const deletedPresetRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Use deleted preset",
      formationId: "nonexistent-deleted-preset",
    });
    assert.equal(deletedPresetRes.ok, false);
    assert.equal(deletedPresetRes.code, "PRESET_NOT_FOUND");
  }
});

test("Round-4 regression checks (R1, R2, R3, R4, R6, R7, R8, R9, R12)", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { syncProjectSharedMemory } = require("../../src/core/projectMemory");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const { WorkflowActions } = require("../../src/services/workflowActions");
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
  const { DatabaseSync } = require("node:sqlite");
  const { runWorkflowCli } = require("../../src/core/workflowCli");
  const { ProjectWorkflow } = require("../../src/core/projectWorkflow");

  // R1: 两阶段提交崩溃恢复（首次创建回滚、更新回滚、全落盘前滚）与共享记忆锁内一致快照
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r1-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const { dir: bucketDir, tasksFile } = resolveProjectBucketDir(projectPath, "Repo", home);
    const charterFile = path.join(bucketDir, "charter.json");
    const pendingFile = path.join(bucketDir, "squad-commit.pending.json");

    // 1) 首次创建在写完 charter.json 后、写 tasks.json 前中断 -> 下次读取必须回滚清除残余 charter.json
    fs.mkdirSync(bucketDir, { recursive: true });
    const firstCharterText = JSON.stringify({
      version: 1,
      revision: 1,
      projectPath,
      projectName: "Repo",
      presetId: "custom",
      presetName: "First",
      protocolNote: "Partial-First",
      roles: [{ id: "lead", title: "Lead", harness: "antigravity" }],
    }, null, 2) + "\n";
    // 按实际提交顺序独占创建恢复日志，再原子替换契约。保留尚未完成的看板写入。
    const { atomicWriteTextSync } = require("../../src/core/fileStore");
    function interruptCommit(previousCharterText, targetCharterText, targetTasksText) {
      const journal = {
        version: 1, hadCharterFile: previousCharterText !== null,
        previousCharterText, targetCharterText, targetTasksText,
      };
      fs.writeFileSync(pendingFile, JSON.stringify(journal) + "\n", { flag: "wx" });
      atomicWriteTextSync(charterFile, targetCharterText, { expectedText: previousCharterText });
    }
    interruptCommit(null, firstCharterText, '{"version":1,"goal":"Goal-First","tasks":[]}\n');

    const afterFirstCrash = charterApi.readConsistentSquadSnapshot({ projectPath, projectName: "Repo", baseHome: home });
    assert.equal(afterFirstCrash.charter, null, "interrupted first-create commit must roll back orphan charter.json");
    assert.throws(() => fs.readFileSync(pendingFile), { code: "ENOENT" });
    assert.throws(() => fs.readFileSync(charterFile), { code: "ENOENT" });

    // 2) 正常提交第一轮，再模拟第二轮写完 charter.json 后中断 -> 必须完整回滚到第一轮，绝不出现新角色配旧任务
    const c1 = charterApi.commitCharterWithTaskDag({
      projectPath,
      projectName: "Repo",
      goal: "Goal-Round-1",
      presetId: "custom",
      presetName: "Squad-1",
      protocolNote: "Protocol-Round-1",
      roles: [
        { id: "build", title: "Builder", harness: "antigravity" },
        { id: "review", title: "Reviewer", harness: "codex", dependsOn: ["build"] },
      ],
      baseHome: home,
    });
    const prevCharterText = fs.readFileSync(charterFile, "utf8");
    const c2CharterText = JSON.stringify({
      ...JSON.parse(prevCharterText),
      revision: 2,
      protocolNote: "Protocol-Round-2",
    }, null, 2) + "\n";
    interruptCommit(prevCharterText, c2CharterText, '{"version":1,"goal":"Goal-Round-2","tasks":[]}\n');

    const afterUpdateCrash = charterApi.readConsistentSquadSnapshot({ projectPath, projectName: "Repo", baseHome: home });
    assert.equal(afterUpdateCrash.charter.revision, c1.charter.revision);
    assert.equal(afterUpdateCrash.charter.protocolNote, "Protocol-Round-1");
    assert.equal(afterUpdateCrash.board.goal, "Goal-Round-1");
    assert.throws(() => fs.readFileSync(pendingFile), { code: "ENOENT" });

    // 3) 两个目标文件均已完整落盘后进程在删 pendingFile 前中断 -> 必须前滚保留新状态
    const currentTasksText = fs.readFileSync(tasksFile, "utf8");
    interruptCommit(prevCharterText, c2CharterText, currentTasksText);
    const afterRollForward = charterApi.readConsistentSquadSnapshot({ projectPath, projectName: "Repo", baseHome: home });
    assert.equal(afterRollForward.charter.revision, 2);
    assert.equal(afterRollForward.charter.protocolNote, "Protocol-Round-2");
    assert.throws(() => fs.readFileSync(pendingFile), { code: "ENOENT" });

    // 4) 共享记忆在锁内通过一致性快照生成，字符内容严格对应同一轮提交
    const c3 = charterApi.commitCharterWithTaskDag({
      projectPath,
      projectName: "Repo",
      goal: "Goal-Round-3",
      presetId: "custom",
      presetName: "Squad-3",
      protocolNote: "Protocol-Round-3",
      roles: [{ id: "lead", title: "Lead", harness: "antigravity" }],
      baseHome: home,
    });
    const mem = syncProjectSharedMemory({ projectPath, projectName: "Repo", baseHome: home });
    const md = fs.readFileSync(mem.memoryFile, "utf8");
    assert.ok(md.includes("Protocol-Round-3") && md.includes("Goal-Round-3"), "SHARED_MEMORY.md must reflect matching charter & goal");
    assert.equal(md.includes("Goal-Round-1"), false);
    assert.equal(c3.charter.revision, 3);
  }

  // R2: 仅变更模板元数据（presetId/presetName）也必须递增 revision，拒绝旧窗口覆盖且不重复打扰未变职责的会话
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r2-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const roles = [{ id: "lead", title: "Lead", harness: "antigravity", sessionId: "agy-1" }];
    const r1 = charterApi.saveProjectCollaborationCharter({
      projectPath,
      presetId: "preset-a",
      presetName: "Preset A",
      roles,
      baseHome: home,
    });
    assert.equal(r1.revision, 1);
    charterApi.markCharterRolesNotified({
      projectPath,
      revision: 1,
      deliveries: [{ roleId: "lead", harness: "antigravity", sessionId: "agy-1" }],
      baseHome: home,
    });

    const r2 = charterApi.saveProjectCollaborationCharter({
      projectPath,
      expectedRevision: 1,
      presetId: "preset-b",
      presetName: "Preset B",
      roles,
      baseHome: home,
    });
    assert.equal(r2.revision, 2, "preset metadata change must bump charter revision");
    assert.equal(r2.roles[0].notifiedRevision, 2, "unchanged role must stay notified when only preset metadata changed");
    assert.throws(
      () =>
        charterApi.saveProjectCollaborationCharter({
          projectPath,
          expectedRevision: 1,
          presetId: "preset-stale",
          presetName: "Stale",
          roles,
          baseHome: home,
        }),
      (err) => err && err.code === "CHARTER_VERSION_CONFLICT"
    );
  }

  // R3: Antigravity mode="new" 在 160ms 内切换新会话或焦点不可读时必须中止，不得误投到新会话 B 或伪造成功回执
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r3-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "ws");
    fs.mkdirSync(projectPath, { recursive: true });
    const registry = new ProviderRegistry(null, { baseHome: home });
    t.after(() => { for (const p of registry.list()) p.dispose(); });
    const agy = registry.get("antigravity");
    agy._sleep = async () => {};
    agy.detectCapabilities = () => ({ hasExtension: true, hasCli: false });

    let activeFocus = "new-1";
    let added = false;
    let triggered = false;
    const mockVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: {
        executeCommand: async (cmd) => {
          if (cmd === "antigravity.addContext") {
            added = true;
            // 模拟填入后立即切换到另一个新会话 new-2
            activeFocus = "new-2";
            return true;
          }
          if (cmd === "antigravity.triggerSend") {
            triggered = true;
            return true;
          }
          return true;
        },
      },
    };
    agy.detectFocusedSession = () => ({ sessionId: activeFocus, focusedAt: Date.now(), isHomeScreen: false });
    const switchRes = await agy.sendPromptInExtension(mockVscode, {
      prompt: "Deliver to new-1 only",
      projectPath,
      taskDispatch: true,
    });
    assert.equal(added, true);
    assert.equal(triggered, false, "triggerSend must not fire after focus switched from new-1 to new-2");
    assert.equal(switchRes.ok, false);
    assert.equal(switchRes.accepted, false);
    assert.equal(switchRes.dispatched, false);

    // 焦点不可读且不在 Home 时，mode="new" 任务投递同样必须拒绝
    let unreadableAdded = false;
    const unreadableVscode = {
      ...mockVscode,
      commands: {
        executeCommand: async (cmd) => {
          if (cmd === "antigravity.addContext") unreadableAdded = true;
          return true;
        },
      },
    };
    agy.detectFocusedSession = () => ({ sessionId: "", focusedAt: 0, isHomeScreen: false });
    const unreadableRes = await agy.sendPromptInExtension(unreadableVscode, {
      prompt: "Must not send blindly",
      projectPath,
      taskDispatch: true,
    });
    assert.equal(unreadableAdded, false);
    assert.equal(unreadableRes.ok, false);
    assert.equal(unreadableRes.accepted, false);
    assert.equal(unreadableRes.dispatched, false);
  }

  // R4: triggerSend 抛异常与 Claude init/截断输出必须视为不确定已投递（锁定预留禁止二次发送）
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r4-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const registry = new ProviderRegistry(null, { baseHome: home });
    t.after(() => { for (const p of registry.list()) p.dispose(); });
    const agy = registry.get("antigravity");
    const cld = registry.get("claude");
    agy._sleep = async () => {};
    agy.detectFocusedSession = () => ({ sessionId: "agy-target-1", focusedAt: Date.now(), isHomeScreen: false });
    agy.findHandoffThread = () => ({ id: "agy-target-1", projectPath, harness: "antigravity" });
    agy.detectCapabilities = () => ({ hasExtension: true, hasCli: false });

    const throwVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: {
        executeCommand: async (cmd) => {
          if (cmd === "antigravity.triggerSend") throw new Error("IPC pipe dropped after send");
          return true;
        },
      },
    };

    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Uncertain triggerSend lock",
      tasks: [{ id: "step-throw", title: "Step", assignee: "antigravity", targetSessionId: "agy-target-1" }],
    });
    const firstDispatch = await charterApi.executeValidatedStepDispatch({
      projectPath,
      taskId: "step-throw",
      baseHome: home,
      sendFn: async ({ prompt, targetSessionId }) =>
        agy.sendPromptInExtension(throwVscode, { prompt, projectPath, sessionId: targetSessionId, taskDispatch: true }),
    });
    assert.equal(firstDispatch.ok, false);
    assert.equal(firstDispatch.accepted, null);
    assert.equal(firstDispatch.outcome, "unknown");
    const boardAfterThrow = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true });
    assert.equal(boardAfterThrow.tasks[0].dispatch?.phase, "unknown");

    // 第二次重复派发必须被预留锁阻止
    const secondDispatch = await charterApi.executeValidatedStepDispatch({
      projectPath,
      taskId: "step-throw",
      baseHome: home,
      sendFn: async () => {
        throw new Error("must not invoke sendFn while previous dispatch is unknown");
      },
    });
    assert.equal(secondDispatch.ok, false);
    assert.ok(secondDispatch.unresolved, "second dispatch must surface unresolved reservation");

    // Claude CLI 仅返回 init 行或尾部截断行时不得判成功、也不得释放 dispatched:false
    const mockCli = (scriptBody) => nodeCliFixture(home, "claude",
      `process.stdin.resume(); process.stdin.on('end', () => { ${scriptBody} });`
    );
    const baseVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: { executeCommand: async () => true },
    };

    const initBin = mockCli(`process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "c-init" }) + "\\n");`);
    cld.resolveCliBinary = () => initBin;
    cld.findHandoffThread = () => ({ id: "c-init", projectPath, harness: "claude" });
    cld.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: initBin });
    const initRes = await sendSideChatHandoff(
      { registry, vscode: baseVscode, bridge: {}, baseHome: home },
      { projectPath, targetHarness: "claude", targetSessionId: "c-init", mode: "continue", prompt: "Hello" }
    );
    assert.equal(initRes.ok, false);
    assert.equal(initRes.accepted, null);
    assert.equal(initRes.uncertain, true);
    assert.equal(initRes.dispatched, true);

    const truncBin = mockCli(
      `process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "c-init" }) + "\\n");` +
      `process.stdout.write('{"type":"result","session_id":"c-res"');`
    );
    cld.resolveCliBinary = () => truncBin;
    cld.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: truncBin });
    const truncRes = await sendSideChatHandoff(
      { registry, vscode: baseVscode, bridge: {}, baseHome: home },
      { projectPath, targetHarness: "claude", targetSessionId: "c-init", mode: "continue", prompt: "Hello" }
    );
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.accepted, null);
    assert.equal(truncRes.uncertain, true);
    assert.equal(truncRes.dispatched, true);

    const okBin = mockCli(
      `process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "c-init" }) + "\\n");` +
      `process.stdout.write(JSON.stringify({ type: "result", session_id: "c-final", result: "Done" }) + "\\n");`
    );
    cld.resolveCliBinary = () => okBin;
    cld.findHandoffThread = () => ({ id: "c-final", projectPath, harness: "claude" });
    cld.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: okBin });
    const okRes = await sendSideChatHandoff(
      { registry, vscode: baseVscode, bridge: {}, baseHome: home },
      { projectPath, targetHarness: "claude", targetSessionId: "c-final", mode: "continue", prompt: "Hello" }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.accepted, true);
    assert.equal(okRes.sessionId, "c-final");
  }

  // R6: 确认弹窗期间修改任务正文必须拒绝发送未预览内容，且 MCP 列表/获取接口暴露 expectedBoardVersion
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r6-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const sent = [];

    const committed = charterApi.commitCharterWithTaskDag({
      projectPath,
      projectName: "Repo",
      goal: "Verify preview lock",
      presetId: "custom",
      presetName: "Solo",
      roles: [{ id: "lead", title: "Lead", harness: "codex", sessionId: "cdx-1", sessionTitle: "Cdx 1" }],
      baseHome: home,
    });
    const stepTask = committed.tasks[0];
    api.upsertProjectTask({
      projectPath,
      baseHome: home,
      task: { id: stepTask.id, title: stepTask.title, assignee: "codex", description: "STEP_BEFORE" },
    });
    const refreshedBoard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true });
    const taskBefore = refreshedBoard.tasks[0];

    let previewSeen = "";
    const mockVscode = {
      workspace: {
        isTrusted: true,
        workspaceFolders: [{ uri: { scheme: "file", fsPath: projectPath } }],
      },
      window: {
        state: { focused: true },
        setStatusBarMessage: () => {},
        showWarningMessage: async (_msg, opts, btn) => {
          if (opts?.modal) {
            previewSeen = opts.detail || "";
            // 模拟用户在人工确认期间，另一窗口修改了该任务正文为 STEP_AFTER
            api.upsertProjectTask({
              projectPath,
              baseHome: home,
              task: { id: stepTask.id, title: stepTask.title, assignee: "codex", description: "STEP_AFTER" },
            });
          }
          return btn;
        },
        createOutputChannel: () => ({
          appendLine: (line) => { previewSeen += line; },
          show: () => {},
          dispose: () => {},
        }),
        showQuickPick: async (items) => {
          api.upsertProjectTask({
            projectPath,
            baseHome: home,
            task: { id: stepTask.id, title: stepTask.title, assignee: "codex", description: "STEP_AFTER" },
          });
          return items[items.length - 1];
        },
      },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: { executeCommand: async () => true },
    };
    const fakeProvider = {
      id: "codex",
      name: "Codex",
      findHandoffThread: (sid) => (sid === "cdx-1" ? { id: "cdx-1", projectPath, harness: "codex" } : null),
      detectCapabilities: () => ({ hasExtension: true, hasCli: false }),
      sendPromptInExtension: async (_vs, opts) => {
        sent.push(opts);
        return { ok: true, accepted: true, sessionId: opts.sessionId };
      },
    };
    const fakeRegistry = {
      get: (h) => (h === "codex" ? fakeProvider : null),
      list: () => [fakeProvider],
      getAllSessions: () => ({
        projects: [{ path: projectPath, name: "Repo", sessions: [{ harness: "codex", id: "cdx-1", title: "Cdx 1", projectPath }] }],
        sessions: [{ harness: "codex", id: "cdx-1", title: "Cdx 1", projectPath }],
      }),
    };
    const actions = new WorkflowActions(
      mockVscode,
      fakeRegistry,
      () => ({ enabledHarnesses: ["antigravity", "codex", "claude"] }),
      () => {},
      {}
    );

    const summonOut = await actions.syncAndSummonBoundSessions(
      { projectPath, projectName: "Repo", baseHome: home },
      committed.charter,
      { goal: "Verify preview lock", tasks: [taskBefore], dispatchFirstStep: true }
    );
    assert.ok(previewSeen.includes("STEP_BEFORE"), "confirmation preview must show STEP_BEFORE");
    assert.equal(sent.length, 0, "mutated task body during confirmation must never be dispatched");
    assert.ok(summonOut.errors.length >= 1);
    assert.match(summonOut.errors[0] || "", /changed|review/i);

    // 直接校验 expectedPrompt 不一致时的拦截与预留释放
    const latestCard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks[0];
    const promptMismatch = await charterApi.executeValidatedStepDispatch({
      projectPath,
      projectName: "Repo",
      taskId: latestCard.id,
      expectedTaskVersion: latestCard.cardVersion,
      requireTaskVersion: true,
      expectedPrompt: "STALE_PREVIEW_PROMPT",
      baseHome: home,
      sendFn: async () => {
        throw new Error("must not send when expectedPrompt mismatches");
      },
    });
    assert.equal(promptMismatch.ok, false);
    assert.equal(promptMismatch.code, "PROMPT_CHANGED");
    assert.equal(Boolean(api.getProjectTaskBoard({ projectPath, baseHome: home }).tasks[0].dispatch), false);

    // MCP hub_task_list 与 hub_squad_orchestrate(get) 必须暴露 board version
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });
    const listRes = await executeMcpTool("hub_task_list", { projectPath });
    const getRes = await executeMcpTool("hub_squad_orchestrate", { operation: "get", projectPath });
    assert.ok(listRes.version && typeof listRes.version === "string");
    assert.equal(getRes.boardVersion, listRes.version);
    assert.equal(getRes.board.version, listRes.version);
  }

  // R7: 未知结构的 conversation_summaries.db 必须中止清理并产生 0 条 clean 命令
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r7-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    const agyRoot = path.join(home, ".gemini", "antigravity");
    fs.mkdirSync(path.join(agyRoot, "conversations"), { recursive: true });
    const db = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (id TEXT PRIMARY KEY); INSERT INTO conversation_summaries (id) VALUES ('11111111-1111-4111-8111-111111111111');");
    db.close();

    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const calls = [];
      const newTempId = "22222222-2222-4222-8222-222222222222";
      await runWorkflowCli(
        { binary: "mock-agy", engine: "antigravity", projectPath, prompt: "check" },
        async (_bin, argv) => {
          calls.push(argv);
          fs.writeFileSync(path.join(agyRoot, "conversations", `${newTempId}.pb`), "temp");
          return {
            ok: true,
            stdout: JSON.stringify({ event: "init", conversation_id: newTempId }) + "\n" +
              JSON.stringify({ event: "result", result: { status: "OK", text: "Done" } }),
            stderr: "",
          };
        }
      );
      assert.equal(calls.some((a) => a.includes("clean")), false, "unknown SQLite schema must abort cleanup with zero clean commands");
    } finally {
      process.env.HOME = prevHome;
    }
  }

  // R8: 包含括号内额度码关键词的普通报错文本不得误触发跨模型接力，真实厂商额度错误仍正确识别
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r8-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const [engine, stdout, expectedQuota] of [
      ["claude", JSON.stringify({ type: "result", is_error: true, errors: ["Could not parse fixture (quota_exceeded) in package metadata"] }), false],
      ["codex", JSON.stringify({ type: "turn.failed", error: { message: "Fixture should include (usage_limit_reached) for coverage" } }), false],
      ["codex", JSON.stringify({ type: "turn.failed", error: { message: "You have hit your usage limit (usage_limit_reached)." } }), true],
      ["antigravity", JSON.stringify({ event: "result", result: { status: "ERROR", error: "rpc error: code = ResourceExhausted desc = quota exceeded" } }), true],
    ]) {
      const out = await runWorkflowCli(
        { binary: "mock-cli", engine, projectPath: home, prompt: "check" },
        async () => ({ ok: false, stdout, stderr: "" })
      );
      assert.equal(Boolean(out.quota), expectedQuota, `unexpected quota classification for ${engine}: ${stdout}`);
    }
  }

  // R9: 已完成节点被改写为拒绝放行时自动撤销并阻断自动工作流；只读未落盘失败停在 review_gate；零问题放行文本不误拦
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r9-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });
    api.proposeGoalTaskDag({
      projectPath,
      baseHome: home,
      goal: "Strict approval gate",
      tasks: [
        { id: "rev-1", title: "Review", assignee: "codex", permission: "review" },
        { id: "ship-1", title: "Ship", assignee: "antigravity", dependsOn: ["rev-1"], permission: "review" },
      ],
    });

    // 零问题放行文本必须通过（不误拦）
    const okZeroIssues = api.updateProjectTaskStatus({
      projectPath,
      baseHome: home,
      taskId: "rev-1",
      status: "done",
      resultSummary: "已通过，0 个未解决问题。",
    });
    assert.equal(okZeroIssues.ok, true);
    assert.equal(okZeroIssues.task.status, "done");

    // 测试未全部通过必须拦截
    const failPartial = api.updateProjectTaskStatus({
      projectPath,
      baseHome: home,
      taskId: "rev-1",
      status: "done",
      resultSummary: "测试未全部通过，延期发版。",
    });
    assert.equal(failPartial.ok, false);

    // 修改已 done 任务的 resultSummary 为拒绝放行 -> 自动降级回 review_gate，手动与自动工作流均不得继续
    const editedToReject = api.updateProjectTaskStatus({
      projectPath,
      baseHome: home,
      taskId: "rev-1",
      resultSummary: "测试失败，不能上线。",
    });
    assert.equal(editedToReject.ok, true);
    assert.equal(editedToReject.task.status, "review_gate");
    assert.equal(editedToReject.task.completedBy || "", "");

    const shipCard = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === "ship-1");
    assert.equal(
      api.claimProjectTaskDispatch({ projectPath, baseHome: home, taskId: "ship-1", expectedTaskVersion: shipCard.cardVersion }).ok,
      false
    );

    // 即使磁盘上已有 status=done 且摘要为拒绝放行，ProjectWorkflow 也必须拒绝启动/推进下游
    const { tasksFile } = resolveProjectBucketDir(projectPath, "", home);
    const rawDisk = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
    rawDisk.tasks[0].status = "done";
    rawDisk.tasks[0].resultSummary = "测试失败，不能上线。";
    fs.writeFileSync(tasksFile, JSON.stringify(rawDisk, null, 2) + "\n", "utf8");

    let ranAutoStep = false;
    const wfBlocked = new ProjectWorkflow({
      authorize: () => "fixture",
      execute: async () => {
        ranAutoStep = true;
        return { answer: "Should never run" };
      },
    });
    const boardForAuto = api.getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true });
    const identity = readDirectoryIdentity(projectPath);
    await assert.rejects(
      () =>
        wfBlocked.decide({ projectPath, baseHome: home }, boardForAuto.version, "start", {
          identity,
          enabled: ["codex", "antigravity"],
          gateAll: false,
        }),
      /blocking or unapproved/i
    );
    assert.equal(ranAutoStep, false, "auto workflow must not advance when an upstream done task carries a rejection verdict");

    // 无角色 / 维护任务只读返回「未能写入任何文件，回归没有执行。」时必须停在 review_gate
    const { act, view } = setup(
      t,
      [{ id: "maint-1", title: "Maintainer task", assignee: "codex", permission: "review" }],
      async () => ({ answer: "未能写入任何文件，回归没有执行。" })
    );
    await act("start");
    assert.equal(view().workflow.phase, "review");
    assert.equal(view().tasks[0].status, "review_gate");
  }

  // R12: 命名为 "Custom" 的用户模板不得与内置 "custom" 冲突，删除后指定 presetSource="preset" 必须报错
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r4-r12-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "repo");
    fs.mkdirSync(projectPath, { recursive: true });

    const saved = charterApi.saveCollaborationPreset({
      name: "Custom",
      roles: [{ id: "lead", title: "Lead", harness: "antigravity" }],
      baseHome: home,
    });
    assert.notEqual(saved.id, "custom", 'user preset named "Custom" must not collide with reserved id "custom"');
    assert.equal(saved.id, "preset-custom");

    // 先保存一个活跃的 custom 项目编队，再删除用户模板并用 presetSource="preset" 尝试召集（含旧 id "custom"）
    charterApi.saveProjectCollaborationCharter({
      projectPath,
      presetId: "custom",
      presetName: "Active Custom Charter",
      roles: [{ id: "lead", title: "Lead", harness: "antigravity" }],
      baseHome: home,
    });
    charterApi.deleteCollaborationPreset({ presetId: saved.id, baseHome: home });

    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });

    const deletedSavedRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Should fail because library preset was deleted",
      presetSource: "preset",
      presetId: saved.id,
    });
    assert.equal(deletedSavedRes.ok, false);
    assert.equal(deletedSavedRes.code, "PRESET_NOT_FOUND");

    const legacyCustomRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath,
      goal: "Deleted legacy custom template must not fall back to active charter",
      presetSource: "preset",
      presetId: "custom",
    });
    assert.equal(legacyCustomRes.ok, false);
    assert.equal(legacyCustomRes.code, "PRESET_NOT_FOUND");
  }
});

test("Round-5 regressions: first-read & transient recovery consistency, >200 history Agy guard, artifact-bound approval, quota vs transport, Codex URI focus, empty enabledHarnesses & MCP ledger", async (t) => {
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const { readProjectCoordinationLedger } = require("../../src/core/projectMemory");
  const charterApi = require("../../src/core/collaborationCharter");
  const taskBoardApi = require("../../src/core/taskBoard");
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { runWorkflowCli } = require("../../src/core/workflowCli");

  // 1) R1: transient EIO during recovery keeps pending journal intact and refuses mixed reads until retry succeeds
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r5-r1-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "proj-r1");
    fs.mkdirSync(projectPath, { recursive: true });
    charterApi.commitCharterWithTaskDag({
      projectPath,
      goal: "Alpha",
      protocolNote: "Alpha",
      roles: [{ id: "r1", title: "Alpha", harness: "codex" }],
      baseHome: home,
    });
    const bucket = resolveProjectBucketDir(projectPath, "", home);
    const prevCharter = fs.readFileSync(path.join(bucket.dir, "charter.json"), "utf8");
    const betaCharter = JSON.stringify({ ...JSON.parse(prevCharter), revision: 2, protocolNote: "Beta" }, null, 2) + "\n";
    fs.writeFileSync(path.join(bucket.dir, "charter.json"), betaCharter);
    const pendingPath = path.join(bucket.dir, "squad-commit.pending.json");
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        hadCharterFile: true,
        previousCharterText: prevCharter,
        targetCharterText: betaCharter,
        targetTasksText: '{"unwritten":true}\n',
      })
    );
    const origRead = fs.readFileSync;
    let threwOnce = false;
    fs.readFileSync = function (fp, ...rest) {
      if (!threwOnce && fp === pendingPath) {
        threwOnce = true;
        throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
      }
      return origRead.call(this, fp, ...rest);
    };
    try {
      assert.throws(() => charterApi.readConsistentSquadSnapshot({ projectPath, baseHome: home }), /simulated EIO/);
    } finally {
      fs.readFileSync = origRead;
    }
    assert.equal(fs.existsSync(pendingPath), true, "pending journal must remain on disk when recovery fails");
    const recovered = charterApi.readConsistentSquadSnapshot({ projectPath, baseHome: home });
    assert.equal(recovered.charter.protocolNote, "Alpha");
    assert.equal(recovered.board.goal, "Alpha");
    assert.equal(fs.existsSync(pendingPath), false);
  }

  // 2) R3 & R4: >200 historical conversations in SQLite still block switching to conversation #1; post-send void cancel returns uncertain
  {
    const { home, openDb } = databaseFixture(t, "mhh-r5-r3-");
    const projectPath = path.join(home, "proj-agy");
    const registry = new ProviderRegistry(null, { baseHome: home });
    t.after(() => { for (const p of registry.list()) p.dispose(); });
    const agy = registry.get("antigravity");
    for (const d of [projectPath, agy._rootDir]) fs.mkdirSync(d, { recursive: true });
    const stateDbPath = path.join(home, "state.vscdb");
    const stateDb = openDb(stateDbPath);
    stateDb.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)");
    agy.setVscodeStoragePaths({ storageDbPath: stateDbPath });
    const sumDb = openDb(agy._dbPath);
    sumDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, project_id TEXT, step_count INTEGER, status TEXT, not_fully_idle INTEGER, nesting_depth INTEGER, killed INTEGER)"
    );
    const ins = sumDb.prepare("INSERT INTO conversation_summaries VALUES(?,?,'',?,?,'',1,'IDLE',0,0,0)");
    const baseTs = Date.now() - 500000;
    const mkId = (i) => `00000000-0000-4000-abcd-${String(i).padStart(12, "0")}`;
    for (let i = 1; i <= 205; i++) {
      ins.run(mkId(i), `Old ${i}`, baseTs + i, JSON.stringify([`file://${projectPath}`]));
    }
    const setFocus = (id) =>
      stateDb.prepare("INSERT OR REPLACE INTO ItemTable VALUES('google.google-antigravity', ?)").run(
        JSON.stringify({ lastConversationId: id })
      );
    let sentCount = 0;
    agy._sleep = async (ms) => {
      if (ms === 160) setFocus(mkId(1));
    };
    const mockVscode = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (x) => ({ toString: () => `file://${x}` }) },
      commands: {
        executeCommand: async (cmd) => {
          if (cmd === "antigravity.startNewConversation") setFocus("");
          if (cmd === "antigravity.triggerSend") sentCount++;
          return true;
        },
      },
    };
    const r205 = await agy.sendPromptInExtension(mockVscode, {
      prompt: "Never land in #1",
      projectPath,
      taskDispatch: true,
    });
    assert.equal(sentCount, 0);
    assert.equal(r205.accepted, false);
    assert.equal(r205.dispatched, false);

    // Bound session cancel returning undefined during triggerSend must report uncertain + dispatched:true
    const ac = new AbortController();
    setFocus(mkId(2));
    agy._sleep = async () => {};
    const cancelVoidVscode = {
      ...mockVscode,
      commands: {
        executeCommand: async (cmd, arg) => {
          if (cmd === "antigravity.openConversation") { setFocus(arg); return true; }
          if (cmd === "antigravity.triggerSend") { ac.abort(); return undefined; }
          return true;
        },
      },
    };
    const rCancelVoid = await agy.sendPromptInExtension(cancelVoidVscode, {
      prompt: "Bound turn",
      sessionId: mkId(2),
      projectPath,
      taskDispatch: true,
      signal: ac.signal,
    });
    assert.equal(rCancelVoid.accepted, null);
    assert.equal(rCancelVoid.uncertain, true);
    assert.equal(rCancelVoid.dispatched, true);
  }

  // 3) R5, R8, R9, R11, R12 & MCP ledger
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r5-gates-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "proj-gates");
    fs.mkdirSync(projectPath, { recursive: true });

    // R9 verdict edges
    assert.equal(taskBoardApi.isBlockingVerdictSummary("仍有 10 个未解决问题。"), true);
    assert.equal(taskBoardApi.isBlockingVerdictSummary("10 项未通过"), true);
    assert.equal(taskBoardApi.isBlockingVerdictSummary("审核拒绝"), true);
    assert.equal(taskBoardApi.isBlockingVerdictSummary("10 unresolved issues."), true);
    assert.equal(taskBoardApi.isBlockingVerdictSummary("0 tests failed."), false);
    assert.equal(taskBoardApi.isBlockingVerdictSummary("已通过，0 个未解决问题。"), false);

    // R9 artifact retargeting invalidates old approval
    const longGoal = "Verify full scope ".padEnd(605, "X") + " SCOPE=ALPHA";
    taskBoardApi.proposeGoalTaskDag({
      projectPath,
      goal: longGoal,
      tasks: [
        { id: "gate", title: "Review A", assignee: "codex", role: "reviewer", status: "in_progress" },
        { id: "ship", title: "Ship", assignee: "claude", dependsOn: ["gate"] },
      ],
      baseHome: home,
    });
    assert.equal(taskBoardApi.getProjectTaskBoard({ projectPath, baseHome: home }).tasks[0].goal, longGoal);
    assert.equal(
      taskBoardApi.updateProjectTaskStatus({
        projectPath,
        taskId: "gate",
        status: "done",
        resultSummary: "Build A approved.",
        artifactId: "A",
        baseHome: home,
      }).ok,
      true
    );
    const retargeted = taskBoardApi.updateProjectTaskStatus({
      projectPath,
      taskId: "gate",
      artifactId: "B",
      baseHome: home,
    });
    assert.equal(retargeted.ok, true);
    assert.equal(retargeted.task.status, "proposed");
    assert.equal(retargeted.task.resultSummary, "");

    // R8 quota vs message size / disk space / millisecond timestamp
    const maxMsgRes = await runWorkflowCli(
      { engine: "codex", binary: "mock", projectPath, prompt: "qa" },
      async () => ({
        ok: false,
        stdout: JSON.stringify({
          type: "turn.failed",
          error: { code: "resource_exhausted", message: "grpc: received message larger than max (8388608 vs 4194304)" },
        }),
        stderr: "",
      })
    );
    assert.equal(Boolean(maxMsgRes.quota), false);
    const msQuotaRes = await runWorkflowCli(
      { engine: "codex", binary: "mock", projectPath, prompt: "qa" },
      async () => ({
        ok: false,
        stdout: JSON.stringify({
          type: "turn.failed",
          error: { message: "rpc error: code = ResourceExhausted desc = daily quota exceeded, retry at 10:45:02.456" },
        }),
        stderr: "",
      })
    );
    assert.equal(msQuotaRes.quota, true);

    // R11 empty enabledHarnesses=[] rejects workspace-write; R12 Custom vs Preset Custom never collide
    assert.throws(
      () =>
        charterApi.validateCharterRoles(
          [{ id: "writer", title: "Writer", harness: "codex", permission: "workspace-write" }],
          { enabledHarnesses: [] }
        ),
      (err) => err && err.code === "HARNESS_DISABLED"
    );
    const pCustom = charterApi.saveCollaborationPreset({
      name: "Custom",
      roles: [{ id: "one", title: "One", harness: "codex" }],
      baseHome: home,
    });
    const pPresetCustom = charterApi.saveCollaborationPreset({
      name: "Preset Custom",
      roles: [{ id: "two", title: "Two", harness: "codex" }],
      baseHome: home,
    });
    assert.notEqual(pCustom.id, pPresetCustom.id);

    // MCP ledger records under target projectPath
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    try {
      const mcpProj = path.join(home, "proj-ledger");
      fs.mkdirSync(mcpProj, { recursive: true });
      const sumRes = await executeMcpTool("hub_squad_orchestrate", {
        operation: "summon",
        projectPath: mcpProj,
        goal: "Verify ledger routing",
        roles: [{ id: "lead", title: "Lead", harness: "codex" }],
      });
      assert.equal(sumRes.ok, true);
      const ledger = readProjectCoordinationLedger(mcpProj, "", home);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].intent, "handoff");
    } finally {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    }

    // Codex URI focus precedence over anonymous navigation span and wallDurationMs field order
    const cp = new CodexProvider({ baseHome: home });
    t.after(() => cp.dispose());
    const logFile = path.join(home, "Codex.log");
    const t0 = Date.parse("2026-12-15T10:00:00Z");
    fs.writeFileSync(
      logFile,
      [
        `${new Date(t0).toISOString()} [info] Activating Codex extension`,
        `${new Date(t0 + 1000).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=a`,
        `${new Date(t0 + 2000).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=b`,
        `${new Date(t0 + 2070).toISOString()} [info] Handling URI path=/local/a`,
        `${new Date(t0 + 2110).toISOString()} [info] name=thread_navigation outcome=success timingQuality=foreground destination_view_entered wallDurationMs=40`,
        `${new Date(t0 + 120001).toISOString()} [info] client.performance.span durationMs=110000 hostType=extension initialSurface=home name=app_start outcome=failure reason=timeout wallDurationMs=120001`,
      ].join("\n") + "\n"
    );
    const det = cp.detectFocusedSession({ codexLogPath: logFile, validSessionIds: ["a", "b"] });
    assert.equal(det.sessionId, "a");

    // Same-millisecond URI switch & rapid unmount/remount deduplication & stale startup with currentConversationId
    const logFileR6 = path.join(home, "Codex-r6.log");
    fs.writeFileSync(
      logFileR6,
      [
        `${new Date(t0).toISOString()} [info] Activating Codex extension`,
        `${new Date(t0 + 1000).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=a`,
        `${new Date(t0 + 2000).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=b`,
        `${new Date(t0 + 2000).toISOString()} [info] Handling URI path=/local/a`,
        `${new Date(t0 + 2110).toISOString()} [info] name=thread_navigation outcome=success timingQuality=foreground destination_view_entered wallDurationMs=140`,
        `${new Date(t0 + 2190).toISOString()} [info] client.performance.span currentConversationId=b durationMs=120740.5 hostType=extension initialSurface=home name=app_start outcome=failure reason=timeout wallDurationMs=120001`,
      ].join("\n") + "\n"
    );
    assert.equal(cp.detectFocusedSession({ codexLogPath: logFileR6, validSessionIds: ["a", "b"] }).sessionId, "a");

    const logFileRemount = path.join(home, "Codex-remount.log");
    fs.writeFileSync(
      logFileRemount,
      [
        `${new Date(t0).toISOString()} [info] Activating Codex extension`,
        `${new Date(t0 + 1000).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=a`,
        `${new Date(t0 + 2000).toISOString()} [info] Handling URI path=/local/b`,
        `${new Date(t0 + 2020).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=b`,
        `${new Date(t0 + 2040).toISOString()} [info] thread_stream_view_activity_changed active=false conversationId=b`,
        `${new Date(t0 + 2060).toISOString()} [info] thread_stream_view_activity_changed active=true conversationId=b`,
        `${new Date(t0 + 2110).toISOString()} [info] name=thread_navigation outcome=success timingQuality=foreground destination_view_entered wallDurationMs=100`,
      ].join("\n") + "\n"
    );
    assert.equal(cp.detectFocusedSession({ codexLogPath: logFileRemount, validSessionIds: ["a", "b"] }).sessionId, "b");
  }
});

test("Round-6 regressions: R1 empty read purity, R3 shared window composer queue, R8 quota boundaries, R9 Studio artifact digest & late stale report, R11 empty MCP harnesses, and R12 preset digest", async (t) => {
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const charterApi = require("../../src/core/collaborationCharter");
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const {
    getProjectTaskBoard,
    proposeGoalTaskDag,
    updateProjectTaskStatus,
    claimProjectTaskDispatch,
  } = api;
  const { home, openDb } = databaseFixture(t, "mhh-r6-all-");

  // 1) R1: Empty project reads must have zero filesystem side effects and never create bucket directories
  {
    const emptyProj = path.join(home, "empty-proj");
    fs.mkdirSync(emptyProj, { recursive: true });
    const bucket = resolveProjectBucketDir(emptyProj, "Empty", home);
    assert.equal(fs.existsSync(bucket.dir), false);
    assert.equal(charterApi.readProjectCharterRevision({ projectPath: emptyProj, projectName: "Empty", baseHome: home }), 0);
    assert.equal(charterApi.getProjectCollaborationCharter({ projectPath: emptyProj, projectName: "Empty", baseHome: home }), null);
    const b0 = getProjectTaskBoard({ projectPath: emptyProj, projectName: "Empty", baseHome: home });
    assert.deepEqual(b0.tasks, []);
    const s0 = charterApi.readConsistentSquadSnapshot({ projectPath: emptyProj, projectName: "Empty", baseHome: home });
    assert.equal(s0.charter, null);
    assert.equal(fs.existsSync(bucket.dir), false, "unlocked empty reads must not create bucket directory or touch commit journal");
  }

  // 2) R3: Shared VS Code window Antigravity composer serializes concurrent cross-project new-conversation dispatches
  {
    const agyHome = fs.mkdtempSync(path.join(home, "agy-r3-"));
    const agy = new AntigravityProvider({ baseHome: agyHome });
    t.after(() => agy.dispose());
    fs.mkdirSync(agy._rootDir, { recursive: true });
    const dbp = path.join(agyHome, "state.vscdb");
    const vscDb = openDb(dbp);
    vscDb.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)");
    agy.setVscodeStoragePaths({ storageDbPath: dbp });

    const sumDb = openDb(agy._dbPath);
    sumDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, project_id TEXT, step_count INTEGER, status TEXT, not_fully_idle INTEGER, nesting_depth INTEGER, killed INTEGER)"
    );
    const ins = sumDb.prepare("INSERT INTO conversation_summaries VALUES(?, 'New', '', ?, ?, '', 1, 'IDLE', 0, 0, 0)");
    const setFocus = (cid) =>
      vscDb.prepare("INSERT OR REPLACE INTO ItemTable VALUES('google.google-antigravity', ?)").run(
        JSON.stringify({ lastConversationId: cid })
      );

    const projA = path.join(agyHome, "proj-A");
    const projB = path.join(agyHome, "proj-B");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    let currentWs = "";
    let draftBuf = [];
    let seq = 0;
    const triggers = [];
    const vscodeStub = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (p) => p },
      commands: {
        executeCommand: async (cmd, arg) => {
          if (cmd === "antigravity.startNewConversation") {
            currentWs = arg;
            draftBuf = [];
            setFocus("");
          } else if (cmd === "antigravity.addContext") {
            draftBuf.push(arg);
          } else if (cmd === "antigravity.triggerSend") {
            triggers.push({ ws: path.basename(currentWs), draft: [...draftBuf] });
            draftBuf = [];
            const sid = `00000000-0000-4000-abcd-${String(++seq).padStart(12, "0")}`;
            ins.run(sid, Date.now(), JSON.stringify([`file://${currentWs}`]));
            setFocus(sid);
          }
          return true;
        },
      },
    };

    const p1 = agy.sendPromptInExtension(vscodeStub, { prompt: "payload-A", projectPath: projA, taskDispatch: true });
    await new Promise((r) => setTimeout(r, 60));
    const p2 = agy.sendPromptInExtension(vscodeStub, { prompt: "payload-B", projectPath: projB, taskDispatch: true });
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    assert.notEqual(r1.sessionId, r2.sessionId);
    assert.deepEqual(triggers, [
      { ws: "proj-A", draft: ["payload-A"] },
      { ws: "proj-B", draft: ["payload-B"] },
    ]);
  }

  // 3) R8: Filesystem quota, context token limit, and empty resource_exhausted do not trigger cross-vendor fallback
  {
    const projR8 = path.join(home, "proj-r8");
    fs.mkdirSync(projR8, { recursive: true });
    for (const errObj of [
      { code: "resource_exhausted" },
      { code: "resource_exhausted", message: "Filesystem quota exceeded" },
      { code: "resource_exhausted", message: "Input exceeds the context token limit of 8192" },
      { message: "rpc error: code = ResourceExhausted desc = filesystem quota exceeded" },
    ]) {
      const res = await runWorkflowCli(
        { engine: "codex", binary: "fake", projectPath: projR8, prompt: "check" },
        async () => ({ ok: false, stdout: JSON.stringify({ type: "turn.failed", error: errObj }), stderr: "" })
      );
      assert.equal(Boolean(res.quota), false, `must not treat ${JSON.stringify(errObj)} as provider quota`);
    }
    const pos = await runWorkflowCli(
      { engine: "codex", binary: "fake", projectPath: projR8, prompt: "check" },
      async () => ({
        ok: false,
        stdout: JSON.stringify({ type: "turn.failed", error: { code: "resource_exhausted", message: "quota exceeded" } }),
        stderr: "",
      })
    );
    assert.equal(pos.quota, true);
  }

  // 4) R9: Mutating Studio artifact content invalidates prior approval & cardVersion; late stale completion after retargeting is rejected
  {
    const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
    const projR9 = path.join(home, "proj-r9");
    fs.mkdirSync(projR9, { recursive: true });
    proposeGoalTaskDag({
      projectPath: projR9,
      goal: "Ship scoped feature",
      replaceExisting: true,
      tasks: [
        { id: "gate", title: "Review spec", assignee: "codex", role: "reviewer", status: "in_progress" },
        { id: "next", title: "Implement", assignee: "claude", dependsOn: ["gate"] },
      ],
      baseHome: home,
    });
    const created = createRichDoc({
      projectPath: projR9,
      title: "Rollout Spec",
      sections: [{ id: "s1", heading: "Target", content: "A: staged-only" }],
      baseHome: home,
    });
    const docId = created.doc?.id || created.id;
    const okDone = updateProjectTaskStatus({
      projectPath: projR9,
      taskId: "gate",
      status: "done",
      artifactId: docId,
      resultSummary: "Approved staged-only spec.",
      baseHome: home,
    });
    assert.equal(okDone.ok, true);
    const vBefore = getProjectTaskBoard({ projectPath: projR9, includeCardVersion: true, baseHome: home }).version;

    patchDocSection({
      projectPath: projR9,
      artifactId: docId,
      sectionId: "s1",
      content: "B: all users immediately",
      baseHome: home,
    });
    const boardAfterPatch = getProjectTaskBoard({ projectPath: projR9, includeCardVersion: true, baseHome: home });
    assert.notEqual(boardAfterPatch.version, vBefore, "board version must change when referenced Studio artifact mutates");
    assert.equal(boardAfterPatch.tasks[0].status, "proposed", "stale artifact approval must be revoked automatically");
    assert.equal(boardAfterPatch.tasks[0].reapprovalRequired, true);
    const claimNext = claimProjectTaskDispatch({
      projectPath: projR9,
      taskId: "next",
      expectedTaskVersion: boardAfterPatch.tasks[1].cardVersion,
      baseHome: home,
    });
    assert.equal(claimNext.ok, false, "downstream task must remain blocked after Studio artifact content changes");

    // Late stale completion from prior run cannot mark retargeted proposed task done
    const staleLate = updateProjectTaskStatus({
      projectPath: projR9,
      taskId: "gate",
      status: "done",
      resultSummary: "Approved staged-only spec.",
      baseHome: home,
    });
    assert.equal(staleLate.ok, false);
  }

  // 5) R11 & R12: MCP explicit empty enabledHarnesses rejects workspace-write; overwritten preset digest blocks stale summon
  {
    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    try {
      const mcpProj = path.join(home, "proj-r11");
      fs.mkdirSync(mcpProj, { recursive: true });
      for (const operation of ["configure", "summon"]) {
        const res = await executeMcpTool("hub_squad_orchestrate", {
          operation,
          projectPath: mcpProj,
          goal: "Test empty harnesses",
          enabledHarnesses: [],
          roles: [{ id: "writer", title: "Writer", harness: "codex", permission: "workspace-write" }],
        });
        assert.equal(res.ok, false, `${operation} must reject workspace-write when enabledHarnesses is explicitly []`);
      }
    } finally {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    }

    const p1 = charterApi.saveCollaborationPreset({
      name: "Digest Guard",
      roles: [{ id: "r1", title: "Stale Role", harness: "codex", permission: "workspace-write" }],
      baseHome: home,
    });
    const p2 = charterApi.saveCollaborationPreset({
      name: "Digest Guard",
      roles: [{ id: "r1", title: "Updated Role", harness: "codex", permission: "review" }],
      baseHome: home,
    });
    assert.equal(p1.id, p2.id);
    assert.notEqual(p1.presetDigest, p2.presetDigest, "overwriting a preset must rotate its presetDigest");
  }
});

test("Round-7 regressions, universal peer Side Chat handoff & Builder-Reviewer automated closed-loop workflow", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const { readProjectCoordinationLedger } = require("../../src/core/projectMemory");
  const {
    getProjectTaskBoard,
    proposeGoalTaskDag,
    updateProjectTaskStatus,
    computeTaskApprovalSubject,
    _readTaskState,
  } = api;

  const { home, openDb } = databaseFixture(t, "mhh-r7-loop-");

  // 1) R3: UI "+" launchInExtension({ isNew: true }) waits behind in-flight sendPromptInExtension composer lock
  {
    const agyHome = fs.mkdtempSync(path.join(home, "agy-r7-r3-"));
    const agy = new AntigravityProvider({ baseHome: agyHome });
    t.after(() => agy.dispose());
    fs.mkdirSync(agy._rootDir, { recursive: true });
    const dbp = path.join(agyHome, "state.vscdb");
    const vscDb = openDb(dbp);
    vscDb.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)");
    agy.setVscodeStoragePaths({ storageDbPath: dbp });

    const sumDb = openDb(agy._dbPath);
    sumDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, project_id TEXT, step_count INTEGER, status TEXT, not_fully_idle INTEGER, nesting_depth INTEGER, killed INTEGER)"
    );
    const ins = sumDb.prepare("INSERT INTO conversation_summaries VALUES(?, 'New', '', ?, ?, '', 1, 'IDLE', 0, 0, 0)");
    const setFocus = (cid) =>
      vscDb.prepare("INSERT OR REPLACE INTO ItemTable VALUES('google.google-antigravity', ?)").run(
        JSON.stringify({ lastConversationId: cid })
      );

    const projA = path.join(agyHome, "proj-A");
    const projB = path.join(agyHome, "proj-B");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    let currentWs = "";
    let draftBuf = [];
    const events = [];
    const vscodeStub = {
      workspace: { isTrusted: true },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true }) },
      Uri: { file: (p) => p },
      commands: {
        executeCommand: async (cmd, arg) => {
          if (cmd === "antigravity.startNewConversation") {
            currentWs = String(arg || "standalone");
            draftBuf = [];
            setFocus("");
            events.push(`start:${path.basename(currentWs)}`);
          } else if (cmd === "antigravity.addContext") {
            draftBuf.push(arg);
            events.push(`fill:${path.basename(currentWs)}:${arg}`);
          } else if (cmd === "antigravity.triggerSend") {
            events.push(`send:${path.basename(currentWs)}:${draftBuf.join(",")}`);
            draftBuf = [];
            const sid = "00000000-0000-4000-abcd-000000000701";
            ins.run(sid, Date.now(), JSON.stringify([`file://${currentWs}`]));
            setFocus(sid);
          }
          return true;
        },
      },
    };

    const sendPromise = agy.sendPromptInExtension(vscodeStub, {
      prompt: "auto-dispatch-A",
      projectPath: projA,
      taskDispatch: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    const clickPlusPromise = agy.launchInExtension(vscodeStub, { isNew: true, projectPath: projB });
    const [sendRes, clickRes] = await Promise.all([sendPromise, clickPlusPromise]);
    assert.equal(sendRes.accepted, true);
    assert.equal(clickRes, true);
    assert.deepEqual(events, [
      "start:proj-A",
      "fill:proj-A:auto-dispatch-A",
      "send:proj-A:auto-dispatch-A",
      "start:proj-B",
    ]);
  }

  // 2) R9 & Compat: pending review version binding, re-run expectedTaskVersion, downstream replace guard & cardVersion parity
  {
    const projR9 = path.join(home, "proj-r7-r9");
    fs.mkdirSync(projR9, { recursive: true });

    // Compat: commitCharterWithTaskDag returned cardVersion === read-back cardVersion & 6-tuple subject without digest
    const committed = charterApi.commitCharterWithTaskDag({
      projectPath: projR9,
      goal: "Verify R7 parity",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
      ],
      baseHome: home,
    });
    const liveRead = getProjectTaskBoard({ projectPath: projR9, includeCardVersion: true, baseHome: home });
    assert.equal(committed.tasks[0].cardVersion, liveRead.tasks[0].cardVersion);
    assert.equal(
      computeTaskApprovalSubject(liveRead.tasks[0], { projectPath: projR9, baseHome: home }),
      computeTaskApprovalSubject({ ...liveRead.tasks[0], artifactId: "" })
    );

    // Pending review_gate invalidated when Studio doc mutates before human sign-off
    const projR9Gate = path.join(home, "proj-r7-r9-gate");
    fs.mkdirSync(projR9Gate, { recursive: true });
    const docCreated = createRichDoc({
      projectPath: projR9Gate,
      title: "Release Gate Spec",
      sections: [{ id: "sec1", heading: "Scope", content: "Safe v1" }],
      baseHome: home,
    });
    const docId = docCreated.doc?.id || docCreated.id;
    proposeGoalTaskDag({
      projectPath: projR9Gate,
      goal: "Gate pending version check",
      replaceExisting: true,
      tasks: [
        { id: "gate", title: "Audit Spec", assignee: "codex", role: "reviewer", status: "proposed", artifactId: docId, checkpointRequired: true },
        { id: "ship", title: "Deploy", assignee: "claude", dependsOn: ["gate"] },
      ],
      baseHome: home,
    });
    const proposedBoard = getProjectTaskBoard({ projectPath: projR9Gate, includeCardVersion: true, baseHome: home });
    assert.equal(
      updateProjectTaskStatus({
        projectPath: projR9Gate,
        taskId: "gate",
        status: "approved",
        humanDecision: true,
        expectedStatus: "proposed",
        expectedTaskVersion: proposedBoard.tasks[0].cardVersion,
        baseHome: home,
      }).ok,
      true
    );
    assert.equal(
      updateProjectTaskStatus({
        projectPath: projR9Gate,
        taskId: "gate",
        status: "in_progress",
        baseHome: home,
      }).ok,
      true
    );
    const atGate = updateProjectTaskStatus({
      projectPath: projR9Gate,
      taskId: "gate",
      status: "review_gate",
      resultSummary: "Reviewed Safe v1.",
      baseHome: home,
    });
    assert.equal(atGate.ok, true);

    patchDocSection({
      projectPath: projR9Gate,
      artifactId: docId,
      sectionId: "sec1",
      content: "Unreviewed v2 mutation",
      baseHome: home,
    });
    const boardAfterMutate = getProjectTaskBoard({ projectPath: projR9Gate, includeCardVersion: true, baseHome: home });
    assert.equal(boardAfterMutate.tasks[0].status, "proposed", "mutating Studio doc during review_gate must revoke pending review");
    assert.equal(boardAfterMutate.tasks[0].reapprovalRequired, true);

    const lateHumanApprove = updateProjectTaskStatus({
      projectPath: projR9Gate,
      taskId: "gate",
      status: "done",
      humanDecision: true,
      expectedStatus: "proposed",
      expectedTaskVersion: boardAfterMutate.tasks[0].cardVersion,
      baseHome: home,
    });
    assert.equal(lateHumanApprove.ok, false, "human approval must not sign off revoked proposed task directly to done");

    // Re-running a reapprovalRequired task requires expectedTaskVersion on non-human completion
    const projR9Rerun = path.join(home, "proj-r7-r9-rerun");
    fs.mkdirSync(projR9Rerun, { recursive: true });
    const rerunDoc = createRichDoc({
      projectPath: projR9Rerun,
      title: "Rerun Spec",
      sections: [{ id: "sec1", heading: "Scope", content: "v1" }],
      baseHome: home,
    });
    const rerunDocId = rerunDoc.doc?.id || rerunDoc.id;
    proposeGoalTaskDag({
      projectPath: projR9Rerun,
      goal: "Rerun version binding",
      replaceExisting: true,
      tasks: [
        { id: "gate", title: "Audit Rerun", assignee: "codex", role: "reviewer", status: "in_progress", artifactId: rerunDocId },
        { id: "ship", title: "Deploy", assignee: "claude", dependsOn: ["gate"] },
      ],
      baseHome: home,
    });
    assert.equal(
      updateProjectTaskStatus({
        projectPath: projR9Rerun,
        taskId: "gate",
        status: "done",
        resultSummary: "Approved v1.",
        baseHome: home,
      }).ok,
      true
    );
    patchDocSection({
      projectPath: projR9Rerun,
      artifactId: rerunDocId,
      sectionId: "sec1",
      content: "v2 modified",
      baseHome: home,
    });
    getProjectTaskBoard({ projectPath: projR9Rerun, includeCardVersion: true, baseHome: home });
    assert.equal(
      updateProjectTaskStatus({
        projectPath: projR9Rerun,
        taskId: "gate",
        status: "in_progress",
        baseHome: home,
      }).ok,
      true
    );
    const noVersionDone = updateProjectTaskStatus({
      projectPath: projR9Rerun,
      taskId: "gate",
      status: "done",
      resultSummary: "Re-audited v2 without version",
      baseHome: home,
    });
    assert.equal(noVersionDone.ok, false, "unversioned completion on reapprovalRequired task must be rejected");

    const liveDuringRun = getProjectTaskBoard({ projectPath: projR9Rerun, includeCardVersion: true, baseHome: home });
    const freshVersionDone = updateProjectTaskStatus({
      projectPath: projR9Rerun,
      taskId: "gate",
      status: "done",
      expectedTaskVersion: liveDuringRun.tasks[0].cardVersion,
      resultSummary: "Re-audited v2 with current cardVersion.",
      baseHome: home,
    });
    assert.equal(freshVersionDone.ok, true);

    // Once downstream dependent task is done, upstream artifactId replacement with status:"done" is blocked
    assert.equal(
      updateProjectTaskStatus({
        projectPath: projR9Rerun,
        taskId: "ship",
        status: "done",
        resultSummary: "Deployed approved v2.",
        baseHome: home,
      }).ok,
      true
    );
    const docOther = createRichDoc({
      projectPath: projR9Rerun,
      title: "Other Spec",
      sections: [{ id: "sec1", heading: "Scope", content: "Swapped" }],
      baseHome: home,
    });
    const liveAfterShip = getProjectTaskBoard({ projectPath: projR9Rerun, includeCardVersion: true, baseHome: home });
    const replaceDoneUpstream = updateProjectTaskStatus({
      projectPath: projR9Rerun,
      taskId: "gate",
      status: "done",
      artifactId: docOther.doc?.id || docOther.id,
      expectedTaskVersion: liveAfterShip.tasks[0].cardVersion,
      resultSummary: "Tried swapping upstream artifact after downstream completed",
      baseHome: home,
    });
    assert.equal(replaceDoneUpstream.ok, false, "cannot swap upstream artifact while downstream dependent task is already done");
  }

  // 3) Universal Peer Handoff (hub_handoff_to_session) + Builder ⇄ Reviewer Automated Closed-Loop (advance_loop)
  {
    const projLoop = path.join(home, "proj-closed-loop");
    const projLoopApprove = path.join(home, "proj-closed-loop-approve");
    fs.mkdirSync(projLoop, { recursive: true });
    fs.mkdirSync(projLoopApprove, { recursive: true });
    const dispatchedRequests = [];
    const win = registerSideChatWindow({
      baseHome: home,
      getProjects: async () => [projLoop, projLoopApprove],
      isFocused: async () => true,
      onDispatch: async (req) => {
        dispatchedRequests.push(req);
        return {
          ok: true,
          accepted: true,
          dispatched: true,
          harness: req.targetHarness || "codex",
          sessionId: req.targetSessionId || `${req.targetHarness || "codex"}-auto-sid`,
        };
      },
    });
    await win.ready;
    t.after(() => win.dispose());

    const prevMhhHome = process.env.MHH_HOME;
    const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
    delete require.cache[mcpPath];
    process.env.MHH_HOME = home;
    const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
    t.after(() => {
      delete require.cache[mcpPath];
      if (prevMhhHome === undefined) delete process.env.MHH_HOME;
      else process.env.MHH_HOME = prevMhhHome;
    });

    // Summon squad with 2-round auto review-fix closed loop
    const summonRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: projLoop,
      goal: "Deliver closed-loop feature",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        {
          id: "builder",
          title: "Lead Builder",
          harness: "antigravity",
          sessionId: "agy-builder-sid",
          permission: "read-only",
        },
        {
          id: "reviewer",
          title: "QA Gatekeeper",
          harness: "codex",
          sessionId: "codex-reviewer-sid",
          permission: "review",
          dependsOn: ["builder"],
          checkpointRequired: true,
        },
      ],
    });
    assert.equal(summonRes.ok, true);
    assert.equal(summonRes.charter.reviewLoop.enabled, true);
    assert.equal(summonRes.charter.reviewLoop.maxRounds, 2);

    // Bi-directional hub_handoff_to_session resolves targetRoleId in both directions and blocks self/ephemeral calls
    const codexToAgy = await executeMcpTool("hub_handoff_to_session", {
      projectPath: projLoop,
      targetRoleId: "builder",
      sourceHarness: "codex",
      sourceSessionId: "codex-reviewer-sid",
      prompt: "Ping Builder in Antigravity Side Chat",
    });
    assert.equal(codexToAgy.accepted, true);
    assert.equal(codexToAgy.sessionId, "agy-builder-sid");
    assert.equal(dispatchedRequests.at(-1).targetHarness, "antigravity");

    const agyToCodex = await executeMcpTool("hub_handoff_to_session", {
      projectPath: projLoop,
      targetRoleId: "reviewer",
      sourceHarness: "antigravity",
      sourceSessionId: "agy-builder-sid",
      prompt: "Ping Reviewer in Codex Side Chat",
    });
    assert.equal(agyToCodex.accepted, true);
    assert.equal(agyToCodex.sessionId, "codex-reviewer-sid");
    assert.equal(dispatchedRequests.at(-1).targetHarness, "codex");

    const selfBlocked = await executeMcpTool("hub_handoff_to_session", {
      projectPath: projLoop,
      targetRoleId: "builder",
      sourceHarness: "antigravity",
      sourceSessionId: "agy-builder-sid",
      prompt: "Must block self handoff",
    });
    assert.equal(selfBlocked.ok, false);

    process.env.MHH_EPHEMERAL_SIDE = "1";
    try {
      const ephBlocked = await executeMcpTool("hub_handoff_to_session", {
        projectPath: projLoop,
        targetRoleId: "reviewer",
        prompt: "Must block ephemeral side handoff",
      });
      assert.equal(ephBlocked.ok, false);
    } finally {
      delete process.env.MHH_EPHEMERAL_SIDE;
    }

    const ledgerBeforeLoop = readProjectCoordinationLedger(projLoop, "", home);
    assert.equal(ledgerBeforeLoop.length >= 3, true);

    // Round 1: Builder -> Reviewer
    dispatchedRequests.length = 0;
    const r1Submit = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoop,
      fromRole: "builder",
      summary: "Implemented Round-1 changes and unit tests.",
      dispatchToSideChat: true,
    });
    assert.equal(r1Submit.ok, true);
    assert.equal(r1Submit.transition, "builder_to_reviewer");
    assert.equal(r1Submit.round, 1);
    assert.equal(r1Submit.delivery.accepted, true);
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0].targetHarness, "codex");
    assert.equal(dispatchedRequests[0].targetSessionId, "codex-reviewer-sid");

    // Round 1: Reviewer REQUEST CHANGES -> auto-dispatches Round 2 rework back to Antigravity Builder
    const r1Reject = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoop,
      fromRole: "reviewer",
      verdict: "request_changes",
      summary: "REQUEST CHANGES: found 1 boundary race in Round 1.",
      reportPath: "/tmp/qa-r1.md",
      dispatchToSideChat: true,
    });
    assert.equal(r1Reject.ok, true);
    assert.equal(r1Reject.transition, "reviewer_to_builder");
    assert.equal(r1Reject.round, 2);
    assert.equal(r1Reject.delivery.accepted, true);
    assert.equal(dispatchedRequests.length, 2);
    assert.equal(dispatchedRequests[1].targetHarness, "antigravity");
    assert.equal(dispatchedRequests[1].targetSessionId, "agy-builder-sid");

    // Round 2: Builder -> Reviewer
    const r2Submit = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoop,
      fromRole: "builder",
      summary: "Fixed boundary race in Round 2.",
      dispatchToSideChat: true,
    });
    assert.equal(r2Submit.ok, true);
    assert.equal(r2Submit.transition, "builder_to_reviewer");
    assert.equal(r2Submit.round, 2);
    assert.equal(dispatchedRequests.length, 3);

    // Round 2: Reviewer REQUEST CHANGES hits maxRounds=2 circuit breaker -> NO further auto-dispatch!
    const r2Break = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoop,
      fromRole: "reviewer",
      verdict: "request_changes",
      expectedBoardVersion: r2Submit.boardVersion,
      summary: "REQUEST CHANGES: still reproducible at maxRounds=2.",
      dispatchToSideChat: true,
    });
    assert.equal(r2Break.ok, true);
    assert.equal(r2Break.transition, "circuit_broken");
    assert.equal(r2Break.circuitBroken, true);
    assert.equal(r2Break.phase, "circuit_broken");
    assert.equal(dispatchedRequests.length, 3, "circuit breaker must stop all automatic dispatches");

    const afterBreak = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoop,
      fromRole: "builder",
      summary: "Cannot bypass circuit breaker",
    });
    assert.equal(afterBreak.ok, false);
    assert.equal(afterBreak.code, "LOOP_CIRCUIT_BROKEN");

    // Fresh summon cycle: verify anti-bypass on blocking summary + mandatory Final Human Release Gate
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: projLoopApprove,
      goal: "Deliver release-gated feature",
      reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        {
          id: "builder",
          title: "Lead Builder",
          harness: "antigravity",
          sessionId: "agy-builder-sid",
          permission: "read-only",
        },
        {
          id: "reviewer",
          title: "QA Gatekeeper",
          harness: "codex",
          sessionId: "codex-reviewer-sid",
          permission: "review",
          dependsOn: ["builder"],
          checkpointRequired: true,
        },
      ],
    });
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoopApprove,
      fromRole: "builder",
      summary: "All fixes verified locally.",
      dispatchToSideChat: true,
    });
    const fakeApprove = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoopApprove,
      fromRole: "reviewer",
      verdict: "approved",
      summary: "REQUEST CHANGES: 2 tests failed.",
    });
    assert.equal(fakeApprove.ok, false);
    assert.equal(fakeApprove.code, "BLOCKING_SUMMARY_CONFLICT");

    const dispatchesBeforeGate = dispatchedRequests.length;
    const cleanApprove = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: projLoopApprove,
      fromRole: "reviewer",
      verdict: "approved",
      summary: "All suites green; ready for final human release sign-off.",
      dispatchToSideChat: true,
    });
    assert.equal(cleanApprove.ok, true);
    assert.equal(cleanApprove.transition, "awaiting_release_gate");
    assert.equal(cleanApprove.requiresHumanReleaseSignoff, true);
    assert.equal(dispatchedRequests.length, dispatchesBeforeGate, "awaiting_release_gate must never auto-release without human sign-off");

    const gateBoard = getProjectTaskBoard({ projectPath: projLoopApprove, includeCardVersion: true, baseHome: home });
    const reviewerCard = gateBoard.tasks.find((task) => task.role === "reviewer");
    assert.equal(reviewerCard.status, "review_gate");
    const nonHumanBypass = updateProjectTaskStatus({
      projectPath: projLoopApprove,
      taskId: reviewerCard.id,
      status: "done",
      expectedTaskVersion: reviewerCard.cardVersion,
      baseHome: home,
    });
    assert.equal(nonHumanBypass.ok, false, "MCP/non-human callers must never sign off the final release gate");

    const humanRelease = updateProjectTaskStatus({
      projectPath: projLoopApprove,
      taskId: reviewerCard.id,
      status: "done",
      humanDecision: true,
      expectedStatus: "review_gate",
      expectedTaskVersion: reviewerCard.cardVersion,
      baseHome: home,
    });
    assert.equal(humanRelease.ok, true);
    assert.equal(_readTaskState(projLoopApprove, "", home).reviewLoop.phase, "released");
  }

  // 4) ProjectWorkflow opt-in maxReviewRounds auto-reworks blocking review and parks at final human review gate
  {
    let builderCalls = 0;
    let reviewerCalls = 0;
    const { act, view } = setup(
      t,
      [
        { id: "draft-step", title: "Draft Architecture Plan", assignee: "antigravity", role: "architect", permission: "review" },
        { id: "audit-step", title: "Audit Plan", assignee: "codex", role: "reviewer", permission: "review", dependsOn: ["draft-step"] },
      ],
      async ({ engine }) => {
        if (engine === "antigravity") {
          builderCalls++;
          return { answer: `Architecture draft pass #${builderCalls} completed.` };
        }
        reviewerCalls++;
        if (reviewerCalls === 1) {
          return { answer: "REQUEST CHANGES: edge case #1 needs rework." };
        }
        return { answer: "All checks passed in Round 2." };
      }
    );
    await act("start", { maxReviewRounds: 2 });
    assert.equal(builderCalls, 2);
    assert.equal(reviewerCalls, 2);
    assert.equal(view().workflow.phase, "review", "approved closed-loop run must park at final human review gate");
    assert.equal(view().tasks[1].status, "review_gate");
    await act("accept", { maxReviewRounds: 2 });
    assert.equal(view().workflow.phase, "completed");
    assert.equal(view().tasks[1].status, "done");
  }

  // 5) Codex Side-Chat handoff releases idle open thread writer-lock via "/" route, but never interrupts an active turn
  {
    const codexHome = fs.mkdtempSync(path.join(home, "codex-lock-"));
    const projCodex = path.join(codexHome, "proj-codex");
    const sessionsDir = path.join(codexHome, ".codex", "sessions", "2026", "12", "15");
    fs.mkdirSync(projCodex, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    const idleSid = "01a25b4e-0000-4000-8000-000000000111";
    const busySid = "01a25b4e-0000-4000-8000-000000000222";
    const rolloutIdle = path.join(sessionsDir, `rollout-2026-12-15T20-00-00-${idleSid}.jsonl`);
    const rolloutBusy = path.join(sessionsDir, `rollout-2026-12-15T20-00-00-${busySid}.jsonl`);
    fs.writeFileSync(
      rolloutIdle,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      rolloutBusy,
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }) + "\n",
      "utf8"
    );

    const stateFlagFile = path.join(codexHome, "writer-lock-state.json");
    fs.writeFileSync(stateFlagFile, JSON.stringify({ locked: true }), "utf8");
    const fakeCli = codexCliFixture(codexHome, `
const fs = require("node:fs");
const readline = require("node:readline");
const stateFile = ${JSON.stringify(stateFlagFile)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake" } } }) + "\\n");
    return;
  }
  if (msg.method === "thread/resume") {
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (st.locked) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Thread " + msg.params.threadId + " already has an active writer" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    acknowledgeTurn(msg, "turn-ok");
  }
});
`);

    const cp = new CodexProvider({ baseHome: codexHome });
    cp.resolveCliBinary = () => fakeCli;
    cp._sleep = async () => {};

    let focusedSid = idleSid;
    cp.detectFocusedSession = () => ({ sessionId: focusedSid, isHomeScreen: false, focusedAt: Date.now() });
    const openedPaths = [];
    const makeRoute = (p = "/local/") => ({
      scheme: "vscode",
      authority: "openai.chatgpt",
      path: p,
      query: "windowId=1",
      with: ({ path: nextPath }) => makeRoute(nextPath ?? p),
    });
    const vscodeStub = {
      env: {
        uriScheme: "vscode",
        asExternalUri: async (u) => u,
      },
      window: { state: { focused: true } },
      extensions: { getExtension: () => ({ isActive: true, packageJSON: {} }) },
      Uri: {
        parse: (raw) => {
          const parsed = new URL(raw);
          return makeRoute(parsed.pathname);
        },
      },
      commands: {
        getCommands: async () => ["vscode.open", "chatgpt.openSidebar"],
        executeCommand: async (cmd, uri) => {
          if (cmd === "vscode.open" && uri) {
            openedPaths.push(uri.path);
            if (uri.path === "/") {
              fs.writeFileSync(stateFlagFile, JSON.stringify({ locked: false }), "utf8");
            }
          }
          return true;
        },
      },
    };

    try {
      // Idle thread releases lock via "/" and resumes cleanly
      const idleReceipt = await cp.sendPromptInExtension(vscodeStub, {
        prompt: "Audit Round 8",
        projectPath: projCodex,
        sessionId: idleSid,
        sideChatHandoff: true,
      });
      assert.equal(idleReceipt.accepted, true);
      assert.equal(idleReceipt.sessionId, idleSid);
      assert.deepEqual(openedPaths, ["/", `/local/${idleSid}`]);

      // Actively running turn must NEVER navigate away to "/"
      fs.writeFileSync(stateFlagFile, JSON.stringify({ locked: true }), "utf8");
      focusedSid = busySid;
      openedPaths.length = 0;
      const busyReceipt = await cp.sendPromptInExtension(vscodeStub, {
        prompt: "Do not interrupt active turn",
        projectPath: projCodex,
        sessionId: busySid,
        sideChatHandoff: true,
      });
      assert.equal(busyReceipt.accepted, false);
      assert.deepEqual(openedPaths, []);
    } finally {
      await disposeCliFixture(cp);
    }
  }
});

test("Round-8 regressions (R8-01..R8-13): unified loop gates, single-delivery reservation, cycle/artifact/role binding, SQLite contention, focus timestamps & workflow sync", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createHash } = require("node:crypto");
  const charterApi = require("../../src/core/collaborationCharter");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const {
    getProjectTaskBoard,
    proposeGoalTaskDag,
    updateProjectTaskStatus,
    deleteProjectTask,
    _readTaskState,
  } = api;

  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r8-all-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const projects = [];
  const sessions = [];
  const sentCalls = [];
  let replyOverride = null;
  const addProj = (name) => {
    const p = path.join(home, name);
    fs.mkdirSync(p, { recursive: true });
    projects.push(p);
    for (const h of ["antigravity", "codex", "claude"]) {
      for (const sfx of ["a", "b"]) {
        sessions.push({ projectPath: p, harness: h, id: `${h}-sid-${sfx}`, title: `${h} title ${sfx}` });
      }
    }
    return p;
  };

  const win = registerSideChatWindow({
    baseHome: home,
    getProjects: async () => projects,
    isFocused: async () => true,
    onDispatch: async (request) => {
      const list = (h) => sessions.filter((s) => s.projectPath === request.projectPath && s.harness === h);
      const registry = {
        get: (h) => ({
          findHandoffThread: (id) => list(h).find((s) => s.id === id),
          listHandoffThreads: () => list(h),
        }),
        sendPrompt: async (h, _v, _b, opt) => {
          const sessionId = opt.sessionId || `${h}-created-${sentCalls.length}`;
          sentCalls.push({ harness: h, sessionId, projectPath: request.projectPath, prompt: opt.prompt });
          if (!opt.sessionId) {
            sessions.push({ projectPath: request.projectPath, harness: h, id: sessionId, title: "created" });
          }
          const baseReceipt = { ok: true, accepted: true, dispatched: true, harness: h, sessionId, via: "extension" };
          return replyOverride ? replyOverride(baseReceipt) : baseReceipt;
        },
      };
      return sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home }, request);
    },
  });
  await win.ready;
  t.after(() => win.dispose());

  const prevMhhHome = process.env.MHH_HOME;
  const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
  delete require.cache[mcpPath];
  process.env.MHH_HOME = home;
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  t.after(() => {
    delete require.cache[mcpPath];
    if (prevMhhHome === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = prevMhhHome;
  });

  // 1) R8-01 & R8-05: Unapproved workspace-write, unmet intermediate prerequisite, disabled loop, and immutable maxRounds cap
  {
    const pWrite = addProj("r8-01-write");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pWrite,
      goal: "Write gate check",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Writer", harness: "codex", sessionId: "codex-sid-a", permission: "workspace-write" },
        { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "claude-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
      ],
    });
    const beforeCalls = sentCalls.length;
    const unapprovedSubmit = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pWrite,
      fromRole: "builder",
      summary: "Attempt unapproved write completion",
      dispatchToSideChat: true,
    });
    assert.equal(unapprovedSubmit.ok, false);
    assert.equal(unapprovedSubmit.code, "APPROVAL_REQUIRED");
    assert.equal(sentCalls.length, beforeCalls);
    assert.equal(getProjectTaskBoard({ projectPath: pWrite, baseHome: home }).tasks[0].status, "proposed");

    const pPrereq = addProj("r8-01-prereq");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pPrereq,
      goal: "Three-role chain",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "read-only" },
        { id: "tester", title: "Tester", harness: "claude", sessionId: "claude-sid-a", permission: "read-only", dependsOn: ["builder"] },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder", "tester"], checkpointRequired: true },
      ],
    });
    const unmetRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pPrereq,
      fromRole: "builder",
      summary: "Built before tester ran",
      dispatchToSideChat: true,
    });
    assert.equal(unmetRes.ok, false);
    assert.equal(unmetRes.code, "PREREQUISITES_INCOMPLETE");
    assert.equal(sentCalls.length, beforeCalls);

    const pOff = addProj("r8-05-off");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pOff,
      goal: "Disabled loop",
      reviewLoop: { enabled: false },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const offRes = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pOff,
      fromRole: "builder",
      summary: "Must not run when disabled",
      dispatchToSideChat: true,
    });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.code, "REVIEW_LOOP_DISABLED");

    const pCap = addProj("r8-05-cap");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pCap,
      goal: "Cap=1 immutable",
      reviewLoop: { enabled: true, maxRounds: 1, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
    });
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pCap,
      fromRole: "builder",
      summary: "Round 1 delivery",
    });
    const capBreak = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pCap,
      fromRole: "reviewer",
      verdict: "request_changes",
      summary: "REQUEST CHANGES",
      maxRounds: 8,
      dispatchToSideChat: true,
    });
    assert.equal(capBreak.phase, "circuit_broken");
    assert.equal(capBreak.maxRounds, 1);
  }

  // 2) R8-02, R8-03, R8-06 & R8-10: Single-delivery reservation, uncertain lock, self/role-mismatch guards, auto-bind & post-ack ledger resilience
  {
    const pRace = addProj("r8-02-race");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pRace,
      goal: "Concurrent & uncertain safety",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const [c1, c2] = await Promise.all([
      executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pRace,
        fromRole: "builder",
        summary: "Candidate A",
        dispatchToSideChat: true,
      }),
      executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pRace,
        fromRole: "builder",
        summary: "Candidate A",
        dispatchToSideChat: true,
      }),
    ]);
    assert.equal([c1.ok, c2.ok].filter(Boolean).length, 1, "concurrent advance_loop must dispatch at most once");
    const winRes = c1.ok ? c1 : c2;
    const autoBoundReviewerSid = winRes.delivery.sessionId;
    assert.ok(autoBoundReviewerSid);
    assert.equal(
      charterApi.getProjectCollaborationCharter({ projectPath: pRace, baseHome: home }).roles.find((r) => r.id === "reviewer").sessionId,
      autoBoundReviewerSid,
      "first unbound loop delivery must persist the created sessionId onto the charter role"
    );

    // Role-session conflict, self-by-title, self-by-task & unbound role handoff guards
    const pRoute = addProj("r8-06-route");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pRoute,
      goal: "Routing integrity",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const conflictHandoff = await executeMcpTool("hub_handoff_to_session", {
      projectPath: pRoute,
      targetRoleId: "builder",
      targetSessionId: "antigravity-sid-b",
      sourceHarness: "codex",
      sourceSessionId: "codex-sid-a",
      prompt: "Must fail role-session mismatch",
    });
    assert.equal(conflictHandoff.ok, false);
    assert.equal(conflictHandoff.code, "ROLE_SESSION_CONFLICT");

    const selfByTitle = await executeMcpTool("hub_handoff_to_session", {
      projectPath: pRoute,
      targetHarness: "codex",
      targetTitle: "codex title a",
      sourceHarness: "codex",
      sourceSessionId: "codex-sid-a",
      prompt: "Must block self handoff via title",
    });
    assert.equal(selfByTitle.ok, false);
    assert.equal(selfByTitle.code, "SELF_HANDOFF_BLOCKED");

    // Corrupted ledger after confirmed delivery must preserve accepted receipt with bookkeepingWarning
    const ledgerFile = resolveProjectBucketDir(pRoute, "", home).ledgerFile;
    const savedLedger = ledgerFile + ".before-test";
    let ledgerSaved = false;
    replyOverride = (r) => {
      try {
        fs.renameSync(ledgerFile, savedLedger);
        ledgerSaved = true;
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      fs.writeFileSync(ledgerFile, "[corrupted-json", { flag: "wx" });
      return r;
    };
    let resilientAck;
    try {
      resilientAck = await executeMcpTool("hub_handoff_to_session", {
        projectPath: pRoute,
        targetRoleId: "builder",
        sourceHarness: "codex",
        sourceSessionId: "codex-sid-a",
        prompt: "Deliver despite ledger error",
      });
    } finally {
      replyOverride = null;
      if (ledgerSaved) fs.renameSync(savedLedger, ledgerFile);
      else fs.rmSync(ledgerFile, { force: true });
    }
    assert.equal(resilientAck.accepted, true);
    assert.ok(resilientAck.bookkeepingWarning);
  }

  // 3) R8-04 & R8-13: Artifact A -> B rollover, released revocation resets loop phase, active-loop delete block & R7 7-tuple subject continuity
  {
    const pStudio = addProj("r8-04-studio");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pStudio,
      goal: "Studio rollover & revocation",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "read-only" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const rA = createRichDoc({ projectPath: pStudio, title: "Doc A", sections: [{ id: "s1", heading: "H", content: "v1" }], baseHome: home });
    const rB = createRichDoc({ projectPath: pStudio, title: "Doc B", sections: [{ id: "s1", heading: "H", content: "v1" }], baseHome: home });
    const docA = rA.doc?.id || rA.id;
    const docB = rB.doc?.id || rB.id;
    await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pStudio, fromRole: "builder", summary: "Built A", artifactId: docA });
    await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pStudio, fromRole: "reviewer", verdict: "request_changes", summary: "REQUEST CHANGES" });
    await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pStudio, fromRole: "builder", summary: "Built B", artifactId: docB });
    const studioBoardV2 = getProjectTaskBoard({ projectPath: pStudio, includeCardVersion: true, baseHome: home }).version;
    await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pStudio, fromRole: "reviewer", verdict: "approved", summary: "Approved B", artifactId: docB, expectedBoardVersion: studioBoardV2 });

    const bGate = getProjectTaskBoard({ projectPath: pStudio, includeCardVersion: true, baseHome: home });
    const bCard = bGate.tasks.find((task) => task.role === "builder");
    const rCard = bGate.tasks.find((task) => task.role === "reviewer");
    assert.equal(deleteProjectTask({ projectPath: pStudio, taskId: bCard.id, baseHome: home }).ok, false);
    assert.equal(
      updateProjectTaskStatus({
        projectPath: pStudio,
        taskId: rCard.id,
        status: "done",
        humanDecision: true,
        expectedStatus: "review_gate",
        expectedTaskVersion: rCard.cardVersion,
        baseHome: home,
      }).ok,
      true
    );
    const releasedBoard = getProjectTaskBoard({ projectPath: pStudio, baseHome: home });
    assert.equal(releasedBoard.reviewLoop.phase, "released");
    assert.deepEqual(releasedBoard.tasks.map((task) => task.artifactId), [docB, docB]);

    patchDocSection({ projectPath: pStudio, artifactId: docB, sectionId: "s1", content: "mutated post-release", baseHome: home });
    const revokedAfterRelease = getProjectTaskBoard({ projectPath: pStudio, baseHome: home });
    assert.equal(revokedAfterRelease.reviewLoop.phase, "awaiting_builder", "mutating released artifact must revoke released loop status");
    assert.equal(
      (await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pStudio, fromRole: "builder", summary: "Re-submitted B2", artifactId: docB })).ok,
      true
    );

    // R8-13: Round-7 7-tuple approvedSubject without Studio artifact stays done
    const pR7Compat = addProj("r8-13-compat");
    proposeGoalTaskDag({
      projectPath: pR7Compat,
      goal: "Compare docs",
      tasks: [{ id: "note", role: "reviewer", title: "Review text", assignee: "codex", status: "in_progress" }],
      baseHome: home,
    });
    updateProjectTaskStatus({ projectPath: pR7Compat, taskId: "note", status: "done", resultSummary: "Reviewed successfully.", baseHome: home });
    const tasksFile = resolveProjectBucketDir(pR7Compat, "", home).tasksFile;
    const raw = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
    const tk = raw.tasks[0];
    tk.approvedSubject = createHash("sha256")
      .update(JSON.stringify([tk.title, tk.description, tk.goal, "", "", tk.permission, tk.dependsOn]))
      .digest("hex")
      .slice(0, 24);
    fs.writeFileSync(tasksFile, JSON.stringify(raw, null, 2) + "\n", "utf8");
    assert.equal(getProjectTaskBoard({ projectPath: pR7Compat, baseHome: home }).tasks[0].status, "done");
  }

  // 4) R8-07 & R8-12: SQLite EXCLUSIVE lock contention fails closed in <500ms without "/" switch; ProjectWorkflow syncs board.reviewLoop
  {
    const codexHome = fs.mkdtempSync(path.join(home, "codex-r8-lock-"));
    const projCodex = path.join(codexHome, "proj");
    const sessionsDir = path.join(codexHome, ".codex", "sessions", "2026", "12", "15");
    fs.mkdirSync(projCodex, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sid = "01a25b4e-0000-4000-8000-000000000807";
    const rp = path.join(sessionsDir, `rollout-2026-12-15T20-00-00-${sid}.jsonl`);
    fs.writeFileSync(rp, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n");
    const cp = new CodexProvider({ baseHome: codexHome });
    t.after(() => cp.dispose());
    const db = new DatabaseSync(cp._stateDb);
    db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT); CREATE TABLE active_chat_turns (session_id TEXT, turn_id TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(sid, rp);
    db.prepare("INSERT INTO active_chat_turns VALUES (?, 't2')").run(sid);
    assert.equal(cp._isThreadActivelyRunningTurn(sid), true, "changed active_chat_turns schema (session_id) must still detect busy turn");
    db.exec("BEGIN EXCLUSIVE");
    try {
      const t0 = Date.now();
      assert.equal(cp._isThreadActivelyRunningTurn(sid), true, "SQLite EXCLUSIVE lock contention must fail closed");
      assert.ok(Date.now() - t0 < 1000, "SQLite contention probe must not block for multi-second busy_timeout");
    } finally {
      db.close();
    }

    // R8-12: ProjectWorkflow inherits charter reviewLoop.maxRounds and transitions reviewLoop -> released
    const pWf = addProj("r8-12-wf");
    charterApi.commitCharterWithTaskDag({
      projectPath: pWf,
      goal: "Sync workflow & reviewLoop",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Draft Plan", harness: "antigravity", permission: "review" },
        { id: "reviewer", title: "Audit Plan", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    let codexCount = 0;
    const wf = new ProjectWorkflow({
      authorize: () => "/mock",
      execute: async ({ engine }) => ({
        answer: engine === "codex" && ++codexCount === 1 ? "REQUEST CHANGES: fix item 1" : "All checks green.",
      }),
    });
    const wfOpts = { enabled: ENGINES, identity: readDirectoryIdentity(pWf) };
    const wfScope = { projectPath: pWf, baseHome: home };
    for (let step = 0; step < 8; step++) {
      const b = getProjectTaskBoard({ ...wfScope, includeCardVersion: true });
      const action = step === 0 ? "start" : b.workflow?.phase === "approval" ? "approve" : b.workflow?.phase === "review" ? "accept" : "";
      if (!action) break;
      await wf.decide(wfScope, b.version, action, wfOpts);
    }
    const finalWfBoard = getProjectTaskBoard(wfScope);
    assert.equal(finalWfBoard.workflow.phase, "completed");
    assert.equal(finalWfBoard.reviewLoop.round, 2);
    assert.equal(finalWfBoard.reviewLoop.phase, "released");
  }
});

test("Round-9 regressions (R9-01..R9-11): verbatim prompt boardVersion replay, surgical rollback, live retry guard, approval revocation, in-flight rebind guard, cycle/round/artifact isolation, multi-node workflow rework & Codex race guards", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const charterApi = require("../../src/core/collaborationCharter");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { createRichDoc } = require("../../src/core/studioArtifacts");
  const {
    getProjectTaskBoard,
    upsertProjectTask,
    updateProjectTaskStatus,
    claimProjectTaskDispatch,
    finishProjectTaskDispatch,
  } = api;

  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r9-all-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const projects = [];
  const sessions = [];
  const sentCalls = [];
  let replyOverride = null;
  const addProj = (name) => {
    const p = path.join(home, name);
    fs.mkdirSync(p, { recursive: true });
    projects.push(p);
    for (const h of ["antigravity", "codex", "claude"]) {
      sessions.push({ projectPath: p, harness: h, id: `${h}-sid-a`, title: `${h} A` });
    }
    return p;
  };

  const win = registerSideChatWindow({
    baseHome: home,
    getProjects: async () => projects,
    isFocused: async () => true,
    onDispatch: async (request) => {
      const list = (h) => sessions.filter((s) => s.projectPath === request.projectPath && s.harness === h);
      const registry = {
        get: (h) => ({
          findHandoffThread: (id) => list(h).find((s) => s.id === id),
          listHandoffThreads: () => list(h),
        }),
        sendPrompt: async (h, _v, _b, opt) => {
          const sessionId = opt.sessionId || `${h}-auto-${sentCalls.length}`;
          sentCalls.push({ harness: h, sessionId, projectPath: request.projectPath, prompt: opt.prompt });
          if (!opt.sessionId) {
            sessions.push({ projectPath: request.projectPath, harness: h, id: sessionId, title: "auto" });
          }
          const baseReceipt = { ok: true, accepted: true, dispatched: true, harness: h, sessionId, via: "extension" };
          return replyOverride ? replyOverride() : baseReceipt;
        },
      };
      return sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home }, request);
    },
  });
  await win.ready;
  t.after(() => win.dispose());

  const prevMhhHome = process.env.MHH_HOME;
  const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
  delete require.cache[mcpPath];
  process.env.MHH_HOME = home;
  const { executeMcpTool, handleMcpJsonRpcRequest } = require("../../src/mcp/hubMcpServer");
  t.after(() => {
    delete require.cache[mcpPath];
    if (prevMhhHome === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = prevMhhHome;
  });

  const parsePromptArgs = (prompt) =>
    Object.fromEntries(
      [...prompt.matchAll(/\b(fromRole|round|cycleId|taskId|expectedRevision|expectedBoardVersion): (?:"([^"]+)"|(\d+))/g)].map(
        (m) => [m[1], m[2] || Number(m[3])]
      )
    );

  // 1) R9-01: tools/list schema parity + verbatim prompt parameter replay across bound & unbound squads + human reject & final release
  {
    const listRpc = await handleMcpJsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const squadProps = Object.keys(listRpc.result.tools.find((tool) => tool.name === "hub_squad_orchestrate").inputSchema.properties);
    for (const key of ["cycleId", "round", "taskId", "expectedTaskVersion", "expectedRevision", "expectedBoardVersion"]) {
      assert.ok(squadProps.includes(key), `hub_squad_orchestrate schema must declare ${key}`);
    }

    for (const unbound of [false, true]) {
      const pReplay = addProj(unbound ? "r9-01-unbound" : "r9-01-bound");
      const summoned = await executeMcpTool("hub_squad_orchestrate", {
        operation: "summon",
        projectPath: pReplay,
        goal: "End-to-end verbatim prompt replay",
        reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", ...(unbound ? {} : { sessionId: "antigravity-sid-a" }), permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", ...(unbound ? {} : { sessionId: "codex-sid-a" }), permission: "review", dependsOn: ["builder"], checkpointRequired: true },
        ],
      });
      assert.equal(summoned.ok, true);

      const step1 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        fromRole: "builder",
        summary: "Initial implementation ready.",
        dispatchToSideChat: true,
      });
      assert.equal(step1.ok, true);
      const revArgs1 = parsePromptArgs(sentCalls.at(-1).prompt);
      const step2 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        ...revArgs1,
        verdict: "request_changes",
        summary: "REQUEST CHANGES: handle edge case.",
        sourceHarness: sentCalls.at(-1).harness,
        sourceSessionId: sentCalls.at(-1).sessionId,
        dispatchToSideChat: true,
      });
      assert.equal(step2.ok, true, `verbatim Reviewer reject failed (${unbound}): ${step2.code} ${step2.error}`);

      const bldArgs2 = parsePromptArgs(sentCalls.at(-1).prompt);
      const step3 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        ...bldArgs2,
        summary: "Edge case fixed and verified.",
        sourceHarness: sentCalls.at(-1).harness,
        sourceSessionId: sentCalls.at(-1).sessionId,
        dispatchToSideChat: true,
      });
      assert.equal(step3.ok, true, `verbatim Builder resubmit failed (${unbound}): ${step3.code} ${step3.error}`);

      const revArgs2 = parsePromptArgs(sentCalls.at(-1).prompt);
      const step4 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        ...revArgs2,
        verdict: "approved",
        summary: "All checks green.",
        sourceHarness: sentCalls.at(-1).harness,
        sourceSessionId: sentCalls.at(-1).sessionId,
        dispatchToSideChat: true,
      });
      assert.equal(step4.ok, true, `verbatim Reviewer approve failed (${unbound}): ${step4.code} ${step4.error}`);
      assert.equal(step4.phase, "awaiting_release_gate");

      // Human cancels/rejects release gate -> reopens awaiting_builder -> Builder & Reviewer complete -> Human signs off
      let bNow = getProjectTaskBoard({ projectPath: pReplay, includeCardVersion: true, baseHome: home });
      let revCard = bNow.tasks.find((task) => task.role === "reviewer");
      const humanCancel = updateProjectTaskStatus({
        projectPath: pReplay,
        taskId: revCard.id,
        status: "proposed",
        humanDecision: true,
        expectedStatus: "review_gate",
        expectedTaskVersion: revCard.cardVersion,
        baseHome: home,
      });
      assert.equal(humanCancel.ok, true);
      assert.equal(getProjectTaskBoard({ projectPath: pReplay, baseHome: home }).reviewLoop.phase, "awaiting_builder");

      const step5 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        fromRole: "builder",
        round: 2,
        cycleId: step4.cycleId,
        summary: "Addressed human release note.",
        dispatchToSideChat: true,
      });
      assert.equal(step5.ok, true);
      const revArgs3 = parsePromptArgs(sentCalls.at(-1).prompt);
      const step6 = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pReplay,
        ...revArgs3,
        verdict: "approved",
        summary: "Final audit approved.",
        sourceHarness: sentCalls.at(-1).harness,
        sourceSessionId: sentCalls.at(-1).sessionId,
        dispatchToSideChat: true,
      });
      assert.equal(step6.ok, true);
      bNow = getProjectTaskBoard({ projectPath: pReplay, includeCardVersion: true, baseHome: home });
      revCard = bNow.tasks.find((task) => task.role === "reviewer");
      const humanConfirm = updateProjectTaskStatus({
        projectPath: pReplay,
        taskId: revCard.id,
        status: "done",
        humanDecision: true,
        expectedStatus: "review_gate",
        expectedTaskVersion: revCard.cardVersion,
        baseHome: home,
      });
      assert.equal(humanConfirm.ok, true);
      assert.equal(getProjectTaskBoard({ projectPath: pReplay, baseHome: home }).reviewLoop.phase, "released");
    }
  }

  // 2) R9-02, R9-03 & R9-05: Surgical rollback preserves concurrent cards; live sending blocks Allow retry & mid-flight rebind; uncertain Allow retry restores awaiting_builder
  {
    for (const outcome of ["not_sent", "uncertain", "thrown"]) {
      const pConc = addProj(`r9-02-${outcome}`);
      await executeMcpTool("hub_squad_orchestrate", {
        operation: "summon",
        projectPath: pConc,
        goal: "Concurrent rollback safety",
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
        ],
      });
      let markInFlight;
      const inFlight = new Promise((resolve) => { markInFlight = resolve; });
      let releaseSend;
      const gate = new Promise((resolve) => { releaseSend = resolve; });
      replyOverride = async () => {
        markInFlight();
        await gate;
        if (outcome === "thrown") throw new Error("transient transport crash");
        if (outcome === "uncertain") return { ok: false, accepted: null, dispatched: true, uncertain: true };
        return { ok: false, accepted: false, dispatched: false };
      };
      const pendingAdvance = executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pConc,
        fromRole: "builder",
        summary: "Candidate build",
        dispatchToSideChat: true,
      });
      await inFlight;

      // R9-02: Add unrelated concurrent task while delivery is in flight
      const noteAdded = upsertProjectTask({
        projectPath: pConc,
        task: { id: "human-note", title: "Independent tracking card", assignee: "claude" },
        baseHome: home,
      });
      assert.equal(noteAdded.ok, true);

      // R9-03: Live sending dispatch must NOT expose unresolved Allow retry
      const liveBoard = getProjectTaskBoard({ projectPath: pConc, includeCardVersion: true, baseHome: home });
      const liveRev = liveBoard.tasks.find((task) => task.role === "reviewer");
      const liveClaim = claimProjectTaskDispatch({
        projectPath: pConc,
        taskId: liveRev.id,
        expectedTaskVersion: liveRev.cardVersion,
        baseHome: home,
      });
      assert.equal(liveClaim.ok, false);
      assert.equal(liveClaim.unresolved, undefined, "live in-flight delivery must not allow premature Allow retry");

      // R9-05: Mid-flight role rebind must be rejected with DISPATCH_IN_FLIGHT
      const midRebind = await executeMcpTool("hub_squad_orchestrate", {
        operation: "configure",
        projectPath: pConc,
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "claude-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
        ],
      });
      assert.equal(midRebind.ok, false);
      assert.equal(midRebind.code, "DISPATCH_IN_FLIGHT");

      releaseSend();
      const settled = await pendingAdvance;
      replyOverride = null;
      assert.equal(settled.ok, false);
      const afterBoard = getProjectTaskBoard({ projectPath: pConc, includeCardVersion: true, baseHome: home });
      assert.equal(afterBoard.tasks.length, 3, `concurrent task must survive ${outcome}`);

      if (outcome === "uncertain") {
        const uncRev = afterBoard.tasks.find((task) => task.role === "reviewer");
        const uncClaim = claimProjectTaskDispatch({
          projectPath: pConc,
          taskId: uncRev.id,
          expectedTaskVersion: uncRev.cardVersion,
          baseHome: home,
        });
        assert.ok(uncClaim.unresolved, "uncertain delivery must allow human retry confirmation");
        assert.equal(
          finishProjectTaskDispatch({
            projectPath: pConc,
            taskId: uncRev.id,
            token: uncClaim.unresolved.token,
            outcome: "not_sent",
            baseHome: home,
          }),
          true
        );
        const prematureApprove = await executeMcpTool("hub_squad_orchestrate", {
          operation: "advance_loop",
          projectPath: pConc,
          fromRole: "reviewer",
          verdict: "approved",
          summary: "Should fail because delivery was rolled back",
        });
        assert.equal(prematureApprove.ok, false);
        assert.equal(prematureApprove.code, "INVALID_LOOP_PHASE");
      }
    }
  }

  // 3) R9-04, R9-06 & R9-07: Permission escalation revokes stale approval; post-release cycle & Round-2 correlation; third-artifact D rejection; direct unbound handoff auto-bind
  {
    const pPerm = addProj("r9-04-perm");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pPerm,
      goal: "Permission escalation check",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review", checkpointRequired: true },
        { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "claude-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
      ],
    });
    const b0 = getProjectTaskBoard({ projectPath: pPerm, includeCardVersion: true, baseHome: home });
    assert.equal(
      updateProjectTaskStatus({
        projectPath: pPerm,
        taskId: b0.tasks[0].id,
        status: "approved",
        humanDecision: true,
        expectedStatus: "proposed",
        expectedTaskVersion: b0.tasks[0].cardVersion,
        baseHome: home,
      }).ok,
      true
    );
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath: pPerm,
      roles: [
        { id: "builder", title: "Builder", harness: "codex", sessionId: "codex-sid-a", permission: "workspace-write", checkpointRequired: true },
        { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "claude-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
      ],
    });
    assert.equal(getProjectTaskBoard({ projectPath: pPerm, baseHome: home }).tasks[0].status, "proposed");
    const staleApprovedTry = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pPerm,
      fromRole: "builder",
      summary: "Should require fresh write approval",
    });
    assert.equal(staleApprovedTry.ok, false);
    assert.equal(staleApprovedTry.code, "APPROVAL_REQUIRED");

    // R9-06 & R9-07: Third artifact D rejected, Round-2 generic envelope without round rejected, post-release replaceExisting requires cycle context
    const pArt = addProj("r9-06-07-art");
    const docA = createRichDoc({ projectPath: pArt, title: "A", sections: [{ id: "s1", heading: "H", content: "A" }], baseHome: home }).id;
    const docB = createRichDoc({ projectPath: pArt, title: "B", sections: [{ id: "s1", heading: "H", content: "B" }], baseHome: home }).id;
    const docD = createRichDoc({ projectPath: pArt, title: "D", sections: [{ id: "s1", heading: "H", content: "D" }], baseHome: home }).id;
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pArt,
      goal: "Artifact & round correlation",
      reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"], checkpointRequired: true },
      ],
    });
    const subA = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "builder",
      summary: "Deliver A",
      artifactId: docA,
    });
    // 收件者只使用交接提示给出的任务编号。单独核对磁盘与提示一致，避免测试从看板补齐缺失字段。
    const reviewRequest = parsePromptArgs(subA.nextPrompt);
    const revTaskId = reviewRequest.taskId;
    assert.equal(reviewRequest.fromRole, "reviewer");
    assert.equal(reviewRequest.round, 1);
    assert.equal(reviewRequest.cycleId, subA.cycleId);
    assert.ok(revTaskId);
    const persisted = getProjectTaskBoard({ projectPath: pArt, baseHome: home });
    assert.equal(revTaskId, persisted.tasks.find(task => task.role === "reviewer").id);
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "reviewer",
      verdict: "request_changes",
      summary: "REQUEST CHANGES on A",
    });
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "builder",
      summary: "Deliver B",
      artifactId: docB,
    });
    const genericNoRound = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "reviewer",
      verdict: "approved",
      summary: "Generic approval missing round",
      sourceHarness: "codex",
      sourceSessionId: "codex-sid-a",
      taskId: revTaskId,
      cycleId: subA.cycleId,
    });
    assert.equal(genericNoRound.ok, false);
    assert.equal(genericNoRound.code, "ROUND_CONTEXT_REQUIRED");

    const wrongArtifactD = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "reviewer",
      verdict: "approved",
      summary: "Approving wrong artifact D",
      round: 2,
      cycleId: subA.cycleId,
      artifactId: docD,
    });
    assert.equal(wrongArtifactD.ok, false);
    assert.equal(wrongArtifactD.code, "ARTIFACT_MISMATCH");

    const artBoardV2 = getProjectTaskBoard({ projectPath: pArt, includeCardVersion: true, baseHome: home }).version;
    assert.equal(
      (
        await executeMcpTool("hub_squad_orchestrate", {
          operation: "advance_loop",
          projectPath: pArt,
          fromRole: "reviewer",
          verdict: "approved",
          summary: "Approved B",
          round: 2,
          cycleId: subA.cycleId,
          artifactId: docB,
          expectedBoardVersion: artBoardV2,
        })
      ).ok,
      true
    );
    const gateB = getProjectTaskBoard({ projectPath: pArt, includeCardVersion: true, baseHome: home });
    const revB = gateB.tasks.find((task) => task.role === "reviewer");
    updateProjectTaskStatus({
      projectPath: pArt,
      taskId: revB.id,
      status: "done",
      humanDecision: true,
      expectedStatus: "review_gate",
      expectedTaskVersion: revB.cardVersion,
      baseHome: home,
    });

    const nextCycle = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pArt,
      goal: "Cycle 2 after release",
      requestId: "cycle-2-req",
      replaceExisting: true,
    });
    assert.equal(nextCycle.ok, true);
    const lateCycle1 = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pArt,
      fromRole: "builder",
      summary: "Late Cycle 1 submission without cycleId",
      sourceHarness: "antigravity",
      sourceSessionId: "antigravity-sid-a",
    });
    assert.equal(lateCycle1.ok, false);
    assert.equal(lateCycle1.code, "CYCLE_CONTEXT_REQUIRED");

    // Direct unbound role handoff auto-binds session for subsequent continue
    const pDirect = addProj("r9-direct-unbound");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pDirect,
      goal: "Unbound direct handoff",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const h1 = await executeMcpTool("hub_handoff_to_session", {
      projectPath: pDirect,
      targetRoleId: "reviewer",
      mode: "new",
      prompt: "First unbound role message",
    });
    assert.equal(h1.accepted, true);
    const h2 = await executeMcpTool("hub_handoff_to_session", {
      projectPath: pDirect,
      targetRoleId: "reviewer",
      mode: "continue",
      prompt: "Follow-up to auto-bound role",
    });
    assert.equal(h2.accepted, true);
    assert.equal(h2.sessionId, h1.sessionId);
  }

  // 4) R9-08 & R9-09: Multi-node Builder -> Tester -> Reviewer rework, post_review Publisher release, and discard/reset re-summon
  {
    const pMid = addProj("r9-09-middle");
    charterApi.commitCharterWithTaskDag({
      projectPath: pMid,
      goal: "Three-node rework",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
        { id: "tester", title: "Tester", harness: "claude", permission: "review", dependsOn: ["builder"] },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["tester"] },
        { id: "publisher", title: "Publisher", harness: "claude", permission: "review", dependsOn: ["reviewer"] },
      ],
      baseHome: home,
    });
    const wfCalls = [];
    let codexTurn = 0;
    const wf = new ProjectWorkflow({
      authorize: () => "/mock",
      execute: async ({ engine }) => {
        wfCalls.push(engine);
        if (engine === "codex" && ++codexTurn === 1) return { answer: "REQUEST CHANGES: rebuild & retest" };
        return { answer: `Verified by ${engine}` };
      },
    });
    const wfScope = { projectPath: pMid, baseHome: home };
    const wfOpts = { enabled: ENGINES, identity: readDirectoryIdentity(pMid) };
    for (let step = 0; step < 12; step++) {
      const b = getProjectTaskBoard({ ...wfScope, includeCardVersion: true });
      const action = step === 0 ? "start" : b.workflow?.phase === "approval" ? "approve" : b.workflow?.phase === "review" ? "accept" : "";
      if (!action) break;
      await wf.decide(wfScope, b.version, action, wfOpts);
    }
    assert.deepEqual(wfCalls, ["antigravity", "claude", "codex", "antigravity", "claude", "codex", "claude"]);
    assert.equal(getProjectTaskBoard(wfScope).reviewLoop.phase, "released");
    assert.ok(
      charterApi.commitCharterWithTaskDag({
        ...wfScope,
        goal: "Next cycle after post_review",
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
      }).board
    );
    const discBoard = getProjectTaskBoard({ ...wfScope, includeCardVersion: true });
    await wf.decide(wfScope, discBoard.version, "discard", wfOpts);
    charterApi.clearProjectCollaborationCharter(wfScope);
    assert.ok(
      charterApi.commitCharterWithTaskDag({
        ...wfScope,
        goal: "Re-summon after discard + reset",
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
      }).board
    );
  }

  // 5) R9-10 & R9-11: Codex Active_Chat_Turns case-insensitivity, structured rollout terminal state, and cancel-on-home restoration
  {
    const codexHome = fs.mkdtempSync(path.join(home, "codex-r9-10-"));
    const sessionsDir = path.join(codexHome, ".codex", "sessions", "2026", "12", "16");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sid = "01a25b4e-0000-4000-8000-000000000910";
    const rp = path.join(sessionsDir, `rollout-2026-12-16T01-00-00-${sid}.jsonl`);
    const cp = new CodexProvider({ baseHome: codexHome });
    t.after(() => cp.dispose());

    fs.writeFileSync(
      rp,
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "task_complete" }] },
      }) + "\n"
    );
    assert.equal(cp._isThreadActivelyRunningTurn(sid), true, "plain user text containing task_complete must not prove idle");

    fs.writeFileSync(
      rp,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) +
        "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "request_user_input", turn_id: "t2" } }) +
        "\n"
    );
    assert.equal(cp._isThreadActivelyRunningTurn(sid), true, "post-complete request_user_input must not prove idle");

    fs.writeFileSync(rp, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n");
    assert.equal(cp._isThreadActivelyRunningTurn(sid), false);
    const db = new DatabaseSync(cp._stateDb);
    db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT); CREATE TABLE Active_Chat_Turns (thread_id TEXT, turn_id TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(sid, rp);
    db.prepare("INSERT INTO Active_Chat_Turns VALUES (?, 't2')").run(sid);
    db.close();
    assert.equal(cp._isThreadActivelyRunningTurn(sid), true, "mixed-case Active_Chat_Turns must detect busy turn");
  }
});

test("Round-10 regressions (R10-01..R10-14): topological reviewer inference, cross-process charter/approval sync, cascade dependent rollback, crash commit replay, retired-cycle isolation, deliverySeq subject guard, deterministic artifact reconcile, Mark-sent grant, workflow resume & Codex turn/route/SQLite bounds", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const charterApi = require("../../src/core/collaborationCharter");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const {
    getProjectTaskBoard,
    updateProjectTaskStatus,
    claimProjectTaskDispatch,
    finishProjectTaskDispatch,
  } = api;

  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mhh-r10-all-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const projects = [];
  const sessions = [];
  const sentCalls = [];
  let onBeforeReply = null;
  const addProj = (name) => {
    const p = path.join(home, name);
    fs.mkdirSync(p, { recursive: true });
    projects.push(p);
    for (const h of ["antigravity", "codex", "claude"]) {
      sessions.push({ projectPath: p, harness: h, id: `${h}-sid-a`, title: `${h} A` });
      sessions.push({ projectPath: p, harness: h, id: `${h}-sid-b`, title: `${h} B` });
    }
    return p;
  };

  const win = registerSideChatWindow({
    baseHome: home,
    getProjects: async () => projects,
    isFocused: async () => true,
    onDispatch: async (request) => {
      const list = (h) => sessions.filter((s) => s.projectPath === request.projectPath && s.harness === h);
      const registry = {
        get: (h) => ({
          findHandoffThread: (id) => list(h).find((s) => s.id === id),
          listHandoffThreads: () => list(h),
        }),
        sendPrompt: async (h, _v, _b, opt) => {
          const sessionId = opt.sessionId || `${h}-auto-${sentCalls.length}`;
          sentCalls.push({ harness: h, sessionId, projectPath: request.projectPath, prompt: opt.prompt });
          if (!opt.sessionId) {
            sessions.push({ projectPath: request.projectPath, harness: h, id: sessionId, title: "auto" });
          }
          const baseReceipt = { ok: true, accepted: true, dispatched: true, harness: h, sessionId, via: "extension" };
          return onBeforeReply ? onBeforeReply(baseReceipt) : baseReceipt;
        },
      };
      return sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome: home }, request);
    },
  });
  await win.ready;
  t.after(() => win.dispose());

  const prevMhhHome = process.env.MHH_HOME;
  const mcpPath = require.resolve("../../src/mcp/hubMcpServer");
  delete require.cache[mcpPath];
  process.env.MHH_HOME = home;
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  t.after(() => {
    delete require.cache[mcpPath];
    if (prevMhhHome === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = prevMhhHome;
  });

  // 1) R10-01: deep-audit-hardening infers terminal reviewer (not upstream auditor), and disjoint/reverse reviewer topologies disable loop
  {
    const auditPreset = charterApi.BUILTIN_SQUAD_FORMATIONS.find((f) => f.id === "deep-audit-hardening");
    assert.ok(auditPreset);
    const normAudit = charterApi.normalizeReviewLoopPolicy({ enabled: true }, auditPreset.roles);
    assert.equal(normAudit.enabled, true);
    assert.equal(normAudit.builderRoleId, "builder");
    assert.equal(normAudit.reviewerRoleId, "reviewer");

    const disjointRoles = [
      { id: "auditor", title: "Auditor", harness: "codex", permission: "review" },
      { id: "builder", title: "Builder", harness: "antigravity", permission: "workspace-write" },
    ];
    assert.throws(
      () => charterApi.normalizeReviewLoopPolicy({ enabled: true }, disjointRoles),
      /downstream Reviewer role/
    );
    assert.equal(
      charterApi.normalizeReviewLoopPolicy({}, disjointRoles),
      null,
      "disconnected review role must not auto-enable Builder<->Reviewer loop"
    );
  }

  // 2) R10-02, R10-03, R10-05, R10-09 & R10-10: Charter sync revokes stale approval, concurrent Studio edit blocks stale prompt grant, crash pending replay & Mark-sent auto-bind
  {
    const pSync = addProj("r10-02-sync");
    charterApi.commitCharterWithTaskDag({
      projectPath: pSync,
      goal: "Approval & rebind safety",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "write" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    const b0 = getProjectTaskBoard({ projectPath: pSync, includeCardVersion: true, baseHome: home });
    const bTask0 = b0.tasks.find((task) => task.role === "builder");
    const rTask0 = b0.tasks.find((task) => task.role === "reviewer");
    assert.equal(rTask0.checkpointRequired, true);
    assert.equal(
      updateProjectTaskStatus({
        projectPath: pSync,
        taskId: bTask0.id,
        status: "approved",
        humanDecision: true,
        expectedStatus: "proposed",
        expectedTaskVersion: bTask0.cardVersion,
        baseHome: home,
      }).ok,
      true
    );
    // Changing builder sessionId via saveProjectCollaborationCharter must revoke "approved" -> "proposed" while keeping reviewer checkpointRequired
    charterApi.saveProjectCollaborationCharter({
      projectPath: pSync,
      goal: "Approval & rebind safety",
      reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-b", permission: "write" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    const bAfterRebind = getProjectTaskBoard({ projectPath: pSync, baseHome: home });
    assert.equal(bAfterRebind.tasks.find((task) => task.role === "builder").status, "proposed");
    assert.equal(bAfterRebind.tasks.find((task) => task.role === "reviewer").checkpointRequired, true);

    // R10-05: Pending squad commit journal replays both charter.json and loop-prompt-version.json on next read
    const { bucketDir, charterFile } = charterApi.resolveCharterFile(pSync, "", home);
    const prevCharterRaw = fs.readFileSync(charterFile, "utf8");
    const grantPath = path.join(bucketDir, "loop-prompt-version.json");
    const targetGrant = JSON.stringify({ cycleId: bAfterRebind.reviewLoop.cycleId, grants: { "9999999999": bAfterRebind.version } }) + "\n";
    const curTasksRaw = fs.readFileSync(path.join(bucketDir, "tasks.json"), "utf8");
    fs.writeFileSync(
      path.join(bucketDir, "squad-commit.pending.json"),
      JSON.stringify({
        targetTasksText: curTasksRaw,
        targetCharterText: prevCharterRaw,
        previousCharterText: prevCharterRaw,
        hadCharterFile: true,
        targetGrantText: targetGrant,
        previousGrantText: null,
        hadGrantFile: false,
      }),
      "utf8"
    );
    getProjectTaskBoard({ projectPath: pSync, baseHome: home });
    assert.equal(fs.existsSync(path.join(bucketDir, "squad-commit.pending.json")), false);
    assert.equal(fs.readFileSync(grantPath, "utf8"), targetGrant);

    // R10-09: Concurrent Studio edit while unbound delivery is in flight suppresses stale prompt version grant
    const pGrant = addProj("r10-09-grant");
    const docCreated = createRichDoc({ projectPath: pGrant, title: "Spec", sections: [{ id: "s1", heading: "H", content: "v1" }], baseHome: home });
    const docId = docCreated.doc?.id || docCreated.id;
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pGrant,
      goal: "Concurrent Studio edit guard",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
    });
    onBeforeReply = async (receipt) => {
      patchDocSection({ projectPath: pGrant, artifactId: docId, sectionId: "s1", content: "v2-mutated-in-flight", baseHome: home });
      return receipt;
    };
    let advRes;
    try {
      advRes = await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pGrant,
        fromRole: "builder",
        artifactId: docId,
        summary: "Submitted v1",
        dispatchToSideChat: true,
      });
    } finally {
      onBeforeReply = null;
    }
    assert.equal(advRes.ok, true);
    const stalePromptVer = Number(sentCalls.at(-1).prompt.match(/expectedBoardVersion: (\d+)/)?.[1] || 0);
    const staleApprove = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pGrant,
      fromRole: "reviewer",
      verdict: "approved",
      expectedBoardVersion: stalePromptVer,
      sourceHarness: "codex",
      sourceSessionId: sentCalls.at(-1).sessionId,
      summary: "Approving stale v1",
    });
    assert.equal(staleApprove.ok, false, "stale prompt boardVersion must not approve concurrently mutated Studio artifact");

    // R10-10: Mark-sent on uncertain loop delivery auto-binds recipient session and authorizes verbatim prompt reply
    const pMark = addProj("r10-10-mark-sent");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pMark,
      goal: "Manual Mark-sent recovery",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
    });
    onBeforeReply = async () => ({
      ok: false,
      accepted: null,
      uncertain: true,
      dispatched: true,
      harness: "codex",
      sessionId: "codex-sid-b",
      error: "Receipt dropped after submit",
    });
    try {
      await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pMark,
        fromRole: "builder",
        summary: "Delivered before ack drop",
        dispatchToSideChat: true,
      });
    } finally {
      onBeforeReply = null;
    }
    const markPrompt = sentCalls.at(-1).prompt;
    const markVer = Number(markPrompt.match(/expectedBoardVersion: (\d+)/)?.[1] || 0);
    const bUnc = getProjectTaskBoard({ projectPath: pMark, includeCardVersion: true, baseHome: home });
    const revUnc = bUnc.tasks.find((task) => task.role === "reviewer");
    assert.equal(revUnc.dispatch?.state, "uncertain");
    const claimUnc = claimProjectTaskDispatch({
      projectPath: pMark,
      taskId: revUnc.id,
      expectedTaskVersion: revUnc.cardVersion,
      baseHome: home,
    });
    assert.ok(claimUnc.unresolved?.token);
    finishProjectTaskDispatch({
      projectPath: pMark,
      taskId: revUnc.id,
      token: claimUnc.unresolved.token,
      outcome: "sent",
      baseHome: home,
    });
    assert.equal(Boolean(getProjectTaskBoard({ projectPath: pMark, baseHome: home }).tasks.find((task) => task.role === "reviewer").dispatch), false);
    assert.equal(
      charterApi.getProjectCollaborationCharter({ projectPath: pMark, baseHome: home }).roles.find((r) => r.id === "reviewer").sessionId,
      "codex-sid-b"
    );
    const replyAfterMark = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pMark,
      fromRole: "reviewer",
      verdict: "approved",
      expectedBoardVersion: markVer,
      sourceHarness: "codex",
      sourceSessionId: "codex-sid-b",
      summary: "Confirmed after Mark sent",
    });
    assert.equal(replyAfterMark.ok, true);
  }

  // 3) R10-04, R10-06, R10-07, R10-08 & R10-11: Retired cycles after discard/clear, deliverySeq subject guard, deterministic artifact boardVersion & workflow restart
  {
    const pIso = addProj("r10-06-08-iso");
    const docRes = createRichDoc({ projectPath: pIso, title: "Plan", sections: [{ id: "s1", heading: "H", content: "v1" }], baseHome: home });
    const planDocId = docRes.doc?.id || docRes.id;
    charterApi.commitCharterWithTaskDag({
      projectPath: pIso,
      goal: "Cycle & subject isolation",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    const oldCycleId = getProjectTaskBoard({ projectPath: pIso, baseHome: home }).reviewLoop.cycleId;
    const wf = new ProjectWorkflow({
      authorize: () => "/mock",
      execute: async ({ engine }) => ({ answer: `Done by ${engine}` }),
    });
    const wfScope = { projectPath: pIso, baseHome: home };
    const wfOpts = { enabled: ENGINES, identity: readDirectoryIdentity(pIso) };
    await wf.decide(wfScope, getProjectTaskBoard({ ...wfScope, includeCardVersion: true }).version, "discard", wfOpts);
    charterApi.clearProjectCollaborationCharter(wfScope);

    // Re-summon new cycle; unversioned report and old cycleId must both be rejected
    const secondSummon = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pIso,
      goal: "Second cycle",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "antigravity-sid-a", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "codex-sid-a", permission: "review", dependsOn: ["builder"] },
      ],
    });
    assert.equal(secondSummon.ok, true);
    assert.equal((sentCalls.at(-1).prompt.match(/operation: "advance_loop"/g) || []).length, 1, "second-cycle summon prompt must not duplicate advance_loop block");
    assert.equal(
      (await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pIso,
        fromRole: "builder",
        summary: "Unversioned stale report after discard",
      })).code,
      "CYCLE_CONTEXT_REQUIRED"
    );
    assert.equal(
      (await executeMcpTool("hub_squad_orchestrate", {
        operation: "advance_loop",
        projectPath: pIso,
        fromRole: "builder",
        cycleId: oldCycleId,
        summary: "Explicit retired cycle report",
      })).code,
      "STALE_LOOP_CYCLE"
    );

    // R10-07: After human gate return in Round 1 (deliverySeq > 1), unversioned late verdict for old delivery is rejected
    const newCycleId = getProjectTaskBoard(wfScope).reviewLoop.cycleId;
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pIso,
      fromRole: "builder",
      cycleId: newCycleId,
      artifactId: planDocId,
      summary: "Round 1 delivery A",
    });
    const bRev1 = getProjectTaskBoard({ ...wfScope, includeCardVersion: true });
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pIso,
      fromRole: "reviewer",
      cycleId: newCycleId,
      round: 1,
      expectedBoardVersion: bRev1.version,
      verdict: "approved",
      summary: "Approved A",
    });
    const bGate1 = getProjectTaskBoard({ ...wfScope, includeCardVersion: true });
    const rGate1 = bGate1.tasks.find((task) => task.role === "reviewer");
    updateProjectTaskStatus({
      ...wfScope,
      taskId: rGate1.id,
      status: "proposed",
      humanDecision: true,
      expectedStatus: "review_gate",
      expectedTaskVersion: rGate1.cardVersion,
      resultSummary: "Return for second delivery in Round 1",
    });
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pIso,
      fromRole: "builder",
      cycleId: newCycleId,
      round: 1,
      artifactId: planDocId,
      summary: "Round 1 replacement delivery B",
    });
    const unversionedLateVerdict = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pIso,
      fromRole: "reviewer",
      cycleId: newCycleId,
      round: 1,
      verdict: "approved",
      summary: "Late unversioned verdict from delivery A",
    });
    assert.equal(unversionedLateVerdict.ok, false);
    assert.equal(unversionedLateVerdict.code, "DELIVERY_VERSION_REQUIRED");

    // R10-08: Single artifact edit produces stable deterministic board.version across repeated reads
    patchDocSection({ projectPath: pIso, artifactId: planDocId, sectionId: "s1", content: "v2-deterministic", baseHome: home });
    const vRead1 = getProjectTaskBoard({ ...wfScope, includeCardVersion: true }).version;
    await new Promise((r) => setTimeout(r, 15));
    const vRead2 = getProjectTaskBoard({ ...wfScope, includeCardVersion: true }).version;
    assert.equal(vRead1, vRead2, "board.version must not drift across reads after a single artifact edit");
  }

  // 4) R10-12, R10-13 & R10-14: Codex turn-correlated rollout idle check, route serialization / early-cancel restore, and fast SQLite EXCLUSIVE focus query
  {
    const codexHome = fs.mkdtempSync(path.join(home, "codex-r10-12-"));
    const sessionsDir = path.join(codexHome, ".codex", "sessions", "2026", "12", "16");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sidA = "01a25b4e-0000-4000-8000-000000001012";
    const sidB = "01a25b4e-0000-4000-8000-000000001013";
    const rp = path.join(sessionsDir, `rollout-2026-12-16T02-00-00-${sidA}.jsonl`);
    const cp = new CodexProvider({ baseHome: codexHome });
    t.after(() => cp.dispose());

    const ev = (type, turn_id) => JSON.stringify({ type: "event_msg", payload: { type, turn_id } }) + "\n";
    fs.writeFileSync(rp, ev("task_complete", "t1") + ev("request_user_input", "t2") + ev("turn_aborted", "t1"));
    assert.equal(cp._isThreadActivelyRunningTurn(sidA), true, "late terminal event for t1 must not clear waiting t2");

    fs.writeFileSync(rp, ev("task_complete", "t1") + ev("request_user_input", "t2") + ev("turn_aborted", "t2"));
    assert.equal(cp._isThreadActivelyRunningTurn(sidA), false, "matching terminal event for t2 must clear waiting t2");

    fs.writeFileSync(
      rp,
      ev("task_complete", "t1") +
        JSON.stringify({ type: "response_item", payload: { type: "web_search_call", call_id: "w1", status: "in_progress" } }) +
        "\n"
    );
    assert.equal(cp._isThreadActivelyRunningTurn(sidA), true, "in-progress web_search_call must detect active turn");

    // R10-14: detectFocusedSession under BEGIN EXCLUSIVE finishes well within 500ms without CLI fallback hang
    const logPath = path.join(codexHome, "Codex.log");
    fs.writeFileSync(
      logPath,
      `${new Date().toISOString()} [info] Activating Codex extension\n` +
        `${new Date().toISOString()} [info] thread_stream_view_activity_changed conversationId=${sidB} active=true\n` +
        `${new Date().toISOString()} [info] thread_stream_view_activity_changed conversationId=${sidA} active=true\n` +
        `${new Date().toISOString()} [info] Handling URI path=/local/${sidA}\n`,
      "utf8"
    );
    const db = new DatabaseSync(cp._stateDb);
    db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER DEFAULT 0); CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT)");
    db.prepare("INSERT INTO threads (id, rollout_path, archived) VALUES (?, ?, 0)").run(sidA, rp);
    db.exec("BEGIN EXCLUSIVE");
    try {
      const t0 = Date.now();
      const detected = cp.detectFocusedSession({ codexLogPath: logPath });
      const elapsed = Date.now() - t0;
      assert.equal(detected.sessionId, sidA);
      assert.ok(elapsed < 500, `detectFocusedSession under SQLite EXCLUSIVE lock took ${elapsed}ms (expected < 500ms)`);
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
  }
});

test("Round-11 & B1 (R11-01..R11-07, WF1..WF3, VSIX verify-before-prune retention)", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const { quotaFailure } = require("../../src/core/workflowCli");
  const cliProcesses = require("../../src/core/cliProcesses");
  const { packageVsix, verifyPackagedVsix } = require("../../scripts/package-vsix");

  const { home, openDb } = databaseFixture(t, "mhh-r11-b1-");
  const prevHomeEnv = { MHH_HOME: process.env.MHH_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.MHH_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete require.cache[require.resolve("../../src/mcp/hubMcpServer")];
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  t.after(() => {
    for (const [k, v] of Object.entries(prevHomeEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete require.cache[require.resolve("../../src/mcp/hubMcpServer")];
  });

  const mkProj = (name) => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  // 1) R11-01: Ambiguous parallel terminal reviewers and non-review leaf roles (docs / publisher) must be rejected
  {
    const pAmb = mkProj("r11-01-amb");
    const parallelReviewers = [
      { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
      { id: "reviewer-a", title: "Security Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
      { id: "reviewer-b", title: "QA Reviewer", harness: "claude", permission: "review", dependsOn: ["builder"] },
    ];
    assert.throws(
      () =>
        charterApi.commitCharterWithTaskDag({
          projectPath: pAmb,
          goal: "Parallel audit",
          roles: parallelReviewers,
          reviewLoop: { enabled: true, maxRounds: 2 },
          baseHome: home,
        }),
      /ambiguous|reviewerRoleId/i
    );
    const explicitOk = charterApi.commitCharterWithTaskDag({
      projectPath: pAmb,
      goal: "Parallel audit explicit",
      roles: parallelReviewers,
      reviewLoop: { enabled: true, maxRounds: 2, reviewerRoleId: "reviewer-a" },
      baseHome: home,
    });
    assert.equal(explicitOk.rawBoard.reviewLoop.reviewerRoleId, "reviewer-a");

    const pDocs = mkProj("r11-01-docs");
    assert.throws(
      () =>
        charterApi.commitCharterWithTaskDag({
          projectPath: pDocs,
          goal: "Docs only leaf",
          roles: [
            { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
            { id: "docs", title: "Docs Writer", harness: "claude", permission: "review", dependsOn: ["builder"] },
          ],
          reviewLoop: { enabled: true, maxRounds: 2 },
          baseHome: home,
        }),
      /review\/QA\/gatekeeper|reviewerRoleId/i
    );
    const pPub = mkProj("r11-01-pub");
    assert.throws(
      () =>
        charterApi.commitCharterWithTaskDag({
          projectPath: pPub,
          goal: "Publisher only leaf",
          roles: [
            { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
            { id: "publisher", title: "Release Publisher", harness: "codex", permission: "review", dependsOn: ["builder"] },
          ],
          reviewLoop: { enabled: true, maxRounds: 2 },
          baseHome: home,
        }),
      /review\/QA\/gatekeeper|reviewerRoleId/i
    );
  }

  // 2) R11-02: configure cannot inject an uninstantiated prerequisite role onto an active cycle
  {
    const pAdd = mkProj("r11-02-add-tester");
    const bRole = { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b1", permission: "review" };
    const rRole = { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r1", permission: "review", dependsOn: ["builder"] };
    const tRole = { id: "tester", title: "Independent Tester", harness: "claude", sessionId: "t1", permission: "review", dependsOn: ["builder"] };
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pAdd,
      goal: "Initial 2-role cycle",
      roles: [bRole, rRole],
      reviewLoop: { enabled: true, maxRounds: 2 },
    });
    const addMidCycle = await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath: pAdd,
      roles: [bRole, tRole, { ...rRole, dependsOn: ["builder", "tester"] }],
    });
    assert.equal(addMidCycle.ok, false);
    assert.equal(addMidCycle.code, "ACTIVE_CYCLE_ROLE_MISSING");
  }

  // 3) R11-03 & WF1: Same Studio artifactId patched in-place after human return requires delivery version & blocks premature release
  {
    const pSame = mkProj("r11-03-same-artifact");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pSame,
      goal: "In-place Studio artifact revision",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b1", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r1", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 3 },
    });
    const doc = createRichDoc({
      projectPath: pSame,
      title: "Spec v1",
      sections: [{ id: "s1", heading: "Spec", content: "draft-v1" }],
      baseHome: home,
    });
    const docId = doc.doc?.id || doc.id;
    const sub1 = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pSame,
      fromRole: "builder",
      summary: "Delivered spec v1",
      artifactId: docId,
    });
    assert.equal(sub1.ok, true);
    const v1Board = api.getProjectTaskBoard({ projectPath: pSame, includeCardVersion: true, baseHome: home });
    // WF1: human cannot jump straight to released/done before reviewer reaches awaiting_release_gate
    const revBefore = v1Board.tasks.find((task) => task.role === "reviewer");
    assert.equal(
      api.updateProjectTaskStatus({
        projectPath: pSame,
        taskId: revBefore.id,
        status: "done",
        humanDecision: true,
        expectedStatus: revBefore.status,
        expectedTaskVersion: revBefore.cardVersion,
        baseHome: home,
      }).ok,
      false
    );

    const app1 = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pSame,
      fromRole: "reviewer",
      cycleId: sub1.cycleId,
      round: 1,
      verdict: "approved",
      summary: "Approved v1",
      artifactId: docId,
      expectedBoardVersion: v1Board.version,
    });
    assert.equal(app1.ok, true);
    const gateBoard = api.getProjectTaskBoard({ projectPath: pSame, includeCardVersion: true, baseHome: home });
    const revGate = gateBoard.tasks.find((task) => task.role === "reviewer");
    // Human returns from review_gate -> proposed, then Builder patches the SAME artifactId in-place and re-delivers
    assert.equal(
      api.updateProjectTaskStatus({
        projectPath: pSame,
        taskId: revGate.id,
        status: "proposed",
        humanDecision: true,
        expectedStatus: "review_gate",
        expectedTaskVersion: revGate.cardVersion,
        resultSummary: "Needs edge-case section in same doc",
        baseHome: home,
      }).ok,
      true
    );
    patchDocSection({ projectPath: pSame, artifactId: docId, sectionId: "s1", content: "draft-v2-inplace", baseHome: home });
    const sub2 = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pSame,
      fromRole: "builder",
      cycleId: sub1.cycleId,
      round: 1,
      summary: "Re-delivered spec v2 in same artifact",
      artifactId: docId,
    });
    assert.equal(sub2.ok, true);

    const staleSameIdVerdict = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pSame,
      fromRole: "reviewer",
      cycleId: sub1.cycleId,
      round: 1,
      verdict: "approved",
      summary: "Late verdict carrying same artifactId without board version",
      artifactId: docId,
      sourceHarness: "codex",
      sourceSessionId: "r1",
    });
    assert.equal(staleSameIdVerdict.ok, false);
    assert.equal(staleSameIdVerdict.code, "DELIVERY_VERSION_REQUIRED");

    const v2Board = api.getProjectTaskBoard({ projectPath: pSame, includeCardVersion: true, baseHome: home });
    const freshVerdict = await executeMcpTool("hub_squad_orchestrate", {
      operation: "advance_loop",
      projectPath: pSame,
      fromRole: "reviewer",
      cycleId: sub1.cycleId,
      round: 1,
      verdict: "approved",
      summary: "Approved v2 with version proof",
      artifactId: docId,
      expectedBoardVersion: v2Board.version,
      sourceHarness: "codex",
      sourceSessionId: "r1",
    });
    assert.equal(freshVerdict.ok, true);
  }

  // 4) WF2 & WF3: maxRounds clamping/convenience, quota classification, same-name preset digest conflict, and live pending dispatch state
  {
    const pLoop = mkProj("wf2-wf3-checks");
    const savedV1 = charterApi.saveCollaborationPreset({
      name: "Team Alpha",
      roles: [
        { id: "builder", title: "Alpha Builder v1", harness: "antigravity", permission: "review" },
        { id: "reviewer", title: "Alpha Reviewer v1", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    charterApi.deleteCollaborationPreset({ presetId: savedV1.id, baseHome: home });
    const savedV2 = charterApi.saveCollaborationPreset({
      name: "Team Alpha",
      roles: [
        { id: "builder", title: "Alpha Builder v2", harness: "claude", permission: "review" },
        { id: "reviewer", title: "Alpha Reviewer v2", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
      baseHome: home,
    });
    assert.equal(savedV1.id, savedV2.id);
    assert.notEqual(savedV1.presetDigest, savedV2.presetDigest);

    const stalePresetSummon = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pLoop,
      goal: "Should reject stale recreated template digest",
      presetSource: "preset",
      presetId: savedV1.id,
      expectedPresetDigest: savedV1.presetDigest,
      maxRounds: 99,
    });
    assert.equal(stalePresetSummon.ok, false);
    assert.equal(stalePresetSummon.code, "PRESET_VERSION_CONFLICT");

    const freshPresetSummon = await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pLoop,
      goal: "Accepts refreshed template digest with clamped maxRounds",
      presetSource: "preset",
      presetId: savedV2.id,
      expectedPresetDigest: savedV2.presetDigest,
      maxRounds: 99,
    });
    assert.equal(freshPresetSummon.ok, true);
    assert.equal(freshPresetSummon.board.reviewLoop.maxRounds, 8);

    // Quota vs non-quota error classification
    const agyErr = (code, message) => JSON.stringify({ event: "result", result: { status: "ERROR", error: { code, message } } }) + "\n";
    assert.equal(quotaFailure("antigravity", agyErr("QUOTA_EXHAUSTED", "Model usage quota exhausted")), true);
    assert.equal(quotaFailure("antigravity", agyErr("RESOURCE_EXHAUSTED", "ENOSPC: no space left on device / disk quota exceeded")), false);
    assert.equal(quotaFailure("antigravity", agyErr("RESOURCE_EXHAUSTED", "context_length_exceeded: maximum context length is 200000 tokens")), false);
    assert.equal(quotaFailure("antigravity", agyErr("INTERNAL", "Error in src/billing/quota_limit_handler.js:42 undefined is not a function")), false);

    // R11-07 live pending vs dead/uncertain dispatch resolution eligibility
    assert.equal(api.hasLiveDispatch({ dispatch: { phase: "pending", pid: process.pid, at: Date.now() } }), true);
    assert.equal(api.hasLiveDispatch({ dispatch: { phase: "unknown", pid: process.pid, at: Date.now() } }), false);
    assert.equal(api.hasLiveDispatch({ dispatch: { phase: "pending", pid: 99999999, at: Date.now() } }), false);
  }

  // 5) R11-04, R11-05 & R11-06: CodexProvider post-2nd-resume busy check, intervening native switch & refusedReturn retry, and deadline cap
  {
    const { EventEmitter } = require("node:events");
    const origSpawn = cliProcesses.spawnCliProcess;
    const origTerm = cliProcesses.terminateOwnedChild;
    const prevCodexHome = process.env.CODEX_HOME;
    const codexProvPath = require.resolve("../../src/providers/codexProvider");

    const codexHome = fs.realpathSync(fs.mkdtempSync(path.join(home, "codex-r11-nav-")));
    process.env.CODEX_HOME = path.join(codexHome, ".codex");
    const sessionsDir = path.join(codexHome, ".codex", "sessions", "2026", "12", "16");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sidA = "01a25b4e-0000-4000-8000-000000001104";
    const sidB = "01a25b4e-0000-4000-8000-000000001105";
    const rpA = path.join(sessionsDir, `rollout-2026-12-16T03-00-00-${sidA}.jsonl`);
    fs.writeFileSync(rpA, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t0" } }) + "\n");
    const logPath = path.join(codexHome, "Codex.log");
    fs.writeFileSync(
      logPath,
      `${new Date().toISOString()} [info] Activating Codex extension\n` +
        `${new Date().toISOString()} [info] thread_stream_view_activity_changed conversationId=${sidB} active=true\n` +
        `${new Date().toISOString()} [info] thread_stream_view_activity_changed conversationId=${sidA} active=true\n` +
        `${new Date().toISOString()} [info] Handling URI path=/local/${sidA}\n`
    );

    let tries = 0;
    let turnStarts = 0;
    let triggerBusyOnOpen = false;
    let simulateStalledHome = false;
    cliProcesses.terminateOwnedChild = () => {};
    cliProcesses.spawnCliProcess = () => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: { resume() {} }, stdin: new EventEmitter() });
      child.stdin.end = () => {};
      child.stdin.write = (line) => {
        const { method, id } = JSON.parse(line);
        if (!id) return;
        let body = { id, result: {} };
        if (method === "thread/resume") {
          if (++tries === 1) {
            body = { id, error: { message: "already has an active writer" } };
          } else {
            body = { id, result: { thread: { id: sidA } } };
          }
        } else if (method === "turn/start") {
          turnStarts++;
          body = { id, result: { turn: { id: "new-turn" } } };
        }
        queueMicrotask(() => child.stdout.emit("data", JSON.stringify(body) + "\n"));
      };
      return child;
    };
    delete require.cache[codexProvPath];
    const { CodexProvider: IsolatedCodexProvider } = require(codexProvPath);
    t.after(() => {
      cliProcesses.spawnCliProcess = origSpawn;
      cliProcesses.terminateOwnedChild = origTerm;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      delete require.cache[codexProvPath];
    });

    const cp = new IsolatedCodexProvider({ baseHome: codexHome });
    t.after(() => cp.dispose());
    cp._windowCodexLogPath = logPath;
    cp.resolveCliBinary = () => "/fixture-no-cli";
    cp._sleep = async () => {};

    const db = openDb(cp._stateDb);
    db.exec("CREATE TABLE active_chat_turns(thread_id TEXT, turn_id TEXT); CREATE TABLE threads(id TEXT, rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(sidA, rpA);

    const route = (p) => ({ path: p, scheme: "vscode", authority: "openai.chatgpt", query: "windowId=1", with: ({ path: np }) => route(np) });
    const appliedRoutes = [];
    const apiMock = {
      window: { state: { focused: true } },
      env: {
        uriScheme: "vscode",
        asExternalUri: async (u) => u,
        openExternal: async (uri) => {
          appliedRoutes.push("manual:" + uri.path);
          fs.appendFileSync(logPath, `${new Date().toISOString()} [info] Handling URI path=${uri.path}\n`);
          return true;
        },
      },
      Uri: { parse: (u) => route(new URL(u).pathname) },
      extensions: { getExtension: () => ({ isActive: true, packageJSON: {} }) },
      commands: {
        getCommands: async () => ["vscode.open", "chatgpt.openSidebar"],
        executeCommand: async (cmd, uri) => {
          if (cmd !== "vscode.open") return true;
          if (uri.path === "/") {
            if (simulateStalledHome) return new Promise(() => {});
            appliedRoutes.push("open:/");
            fs.appendFileSync(logPath, `${new Date().toISOString()} [info] Handling URI path=/\n`);
          } else {
            if (triggerBusyOnOpen) {
              fs.appendFileSync(rpA, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t_busy" } }) + "\n");
            } else {
              // R11-05: Native switch to B occurs while /local/A reopen is in flight
              fs.appendFileSync(logPath, `${new Date().toISOString()} [info] Handling URI path=/local/${sidB}\n`);
            }
            appliedRoutes.push("open:" + uri.path);
            fs.appendFileSync(logPath, `${new Date().toISOString()} [info] Handling URI path=${uri.path}\n`);
          }
          return true;
        },
      },
    };

    // R11-05: Intervening native switch to sidB is restored after /local/sidA completes
    const nativeSwitchRes = await cp.sendPromptInExtension(apiMock, {
      projectPath: codexHome,
      sessionId: sidA,
      sideChatHandoff: true,
      prompt: "Deliver and restore native B",
      deadline: Date.now() + 1800,
    });
    assert.equal(nativeSwitchRes.accepted, true);
    assert.equal(turnStarts, 1);
    assert.equal(appliedRoutes.at(-1), `manual:/local/${sidB}`);

    // R11-04: Thread becomes busy during /local/sidA reopen right before turn/start -> 0 new turnStarts
    fs.writeFileSync(
      logPath,
      `${new Date().toISOString()} [info] Activating Codex extension\n` +
        `${new Date().toISOString()} [info] Handling URI path=/local/${sidA}\n`
    );
    tries = 0;
    triggerBusyOnOpen = true;
    const busyOpenRes = await cp.sendPromptInExtension(apiMock, {
      projectPath: codexHome,
      sessionId: sidA,
      sideChatHandoff: true,
      prompt: "Must not start turn when busy on open",
      deadline: Date.now() + 1800,
    });
    assert.equal(busyOpenRes.accepted, false);
    assert.equal(turnStarts, 1, "turn/start must not fire when thread became busy before turn submission");

    // R11-06: Stalled Home navigation obeys absolute deadline cap
    fs.writeFileSync(rpA, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t_done" } }) + "\n");
    tries = 0;
    triggerBusyOnOpen = false;
    simulateStalledHome = true;
    const tStart = Date.now();
    const stalledRes = await cp.sendPromptInExtension(apiMock, {
      projectPath: codexHome,
      sessionId: sidA,
      sideChatHandoff: true,
      prompt: "Must abort on stalled Home",
      deadline: Date.now() + 250,
    });
    const navElapsed = Date.now() - tStart;
    assert.equal(stalledRes.accepted, false);
    assert.ok(navElapsed < 800, `stalled Home handoff must exit within deadline + recovery cap (took ${navElapsed}ms)`);
  }

  // 6) Real ZIP VSIX verification & identity-verified pruning policy (PKG01..PKG10 in isolated temp distDir)
  {
    const crypto = require("node:crypto");
    const candidateRoot = path.resolve(__dirname, "..", "..");
    const basePkg = JSON.parse(fs.readFileSync(path.join(candidateRoot, "package.json"), "utf8"));
    const sha256Of = (fp) => crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");

    const fixturePool = fs.mkdtempSync(path.join(home, "vsix-fixtures-"));
    const buildRealFixture = (fileName, pkgOverride = {}) => {
      const outPath = path.join(fixturePool, fileName);
      packageVsix({
        rootDir: candidateRoot,
        distDir: fixturePool,
        outFile: outPath,
        pkg: { ...basePkg, ...pkgOverride },
        skipTests: true,
        prune: false,
        quiet: true,
      });
      return outPath;
    };

    const fx241 = buildRealFixture("fx-2.4.1.vsix", { version: "2.4.1" });
    const fx242 = buildRealFixture("fx-2.4.2.vsix", { version: "2.4.2" });
    const fx243 = buildRealFixture("fx-2.4.3.vsix", { version: "2.4.3" });
    const fx244 = buildRealFixture("fx-2.4.4.vsix", { version: "2.4.4" });
    const currentStem = `${basePkg.name}-${basePkg.version}`;
    const currentName = currentStem + ".vsix";
    const currentFixture = buildRealFixture("fx-current.vsix");
    const fxTools = buildRealFixture("fx-tools.vsix", { name: "multi-harness-hub-tools", version: "1.0.0" });
    const fxOtherPub = buildRealFixture("fx-other-pub.vsix", { publisher: "other-publisher", version: "2.3.7" });

    // Flip 1 bit inside the compressed payload of extension/src/extension.js in a real VSIX
    const corruptCompressedJs = (zipFile) => {
      const buf = Buffer.from(fs.readFileSync(zipFile));
      // Windows tar 可把实际大小写在数据描述符中，本地头里的大小为零。以中央目录为准。
      const marker = Buffer.from("extension/src/extension.js");
      const central = buf.lastIndexOf(marker) - 46;
      assert.ok(central >= 0, "expected extension/src/extension.js central directory entry");
      assert.equal(buf.readUInt32LE(central), 0x02014b50);
      const lfhStart = buf.readUInt32LE(central + 42);
      assert.equal(buf.readUInt32LE(lfhStart), 0x04034b50);
      const nameLen = buf.readUInt16LE(lfhStart + 26);
      const extraLen = buf.readUInt16LE(lfhStart + 28);
      assert.deepEqual(buf.subarray(lfhStart + 30, lfhStart + 30 + nameLen), marker);
      const compSize = buf.readUInt32LE(central + 20);
      assert.ok(compSize > 20);
      const flipPos = lfhStart + 30 + nameLen + extraLen + Math.floor(compSize / 2);
      buf[flipPos] ^= 0x01;
      fs.writeFileSync(zipFile, buf);
    };

    const place = (dist, src, destName, mtimeOffsetSec) => {
      const dst = path.join(dist, destName);
      fs.copyFileSync(src, dst);
      const ts = new Date(Date.now() + mtimeOffsetSec * 1000);
      fs.utimesSync(dst, ts, ts);
      return dst;
    };

    // PKG02 + PKG03 + PKG04 + PKG05 + PKG06 + PKG08 combined on real ZIPs
    const d1 = fs.mkdtempSync(path.join(home, "vsix-dist-1-"));
    place(d1, fx241, "multi-harness-hub-2.4.1.vsix", -600);
    fs.writeFileSync(path.join(d1, "multi-harness-hub-2.4.1.vsix.keep"), "keep\n");
    place(d1, fx242, "multi-harness-hub-2.4.2-audit-evidence.vsix", -500);
    place(d1, fx243, "multi-harness-hub-2.4.3.vsix", -400);
    place(d1, fx244, "multi-harness-hub-2.4.4.vsix", -300);
    place(d1, fxTools, "multi-harness-hub-tools-1.0.0.vsix", -700);
    place(d1, fxOtherPub, "multi-harness-hub-2.3.7.vsix", -700);
    const newerCorrupt = place(d1, fx244, "multi-harness-hub-2.4.8.vsix", -100);
    corruptCompressedJs(newerCorrupt);
    const olderCorrupt = place(d1, fx243, "multi-harness-hub-2.4.0.vsix", -800);
    corruptCompressedJs(olderCorrupt);
    const existingCurrent = place(d1, currentFixture, currentName, -200);
    const currentShaBefore = sha256Of(existingCurrent);
    const subDir = path.join(d1, "nested");
    fs.mkdirSync(subDir);
    fs.copyFileSync(fx243, path.join(subDir, "multi-harness-hub-2.4.3.vsix"));

    // PKG08: Single-bit corruption inside compressed extension/src/extension.js aborts before replacing or pruning anything
    assert.throws(
      () =>
        packageVsix({
          rootDir: candidateRoot,
          distDir: d1,
          skipTests: true,
          quiet: true,
          corruptArchiveForTest: corruptCompressedJs,
        }),
      /VSIX verification failed/
    );
    assert.equal(sha256Of(existingCurrent), currentShaBefore, "PKG08: corrupt new build must not overwrite the existing build");
    assert.equal(fs.existsSync(path.join(d1, "multi-harness-hub-2.4.3.vsix")), true, "PKG08: failed build must not prune 2.4.3");

    // Valid build prunes ONLY verified excess 2.4.3; keeps 2.4.4 rollback, .keep, evidence, same-prefix tools, other-publisher, and both corrupt files
    const built1 = packageVsix({
      rootDir: candidateRoot,
      distDir: d1,
      skipTests: true,
      quiet: true,
      keepRollbackCount: 1,
    });
    assert.equal(built1.verified.ok, true);
    assert.equal(verifyPackagedVsix(built1.outFile, basePkg).ok, true);
    assert.deepEqual(built1.retention.removed, ["multi-harness-hub-2.4.3.vsix"]);
    for (const mustRemain of [
      currentName,
      "multi-harness-hub-2.4.4.vsix",
      "multi-harness-hub-2.4.1.vsix",
      "multi-harness-hub-2.4.2-audit-evidence.vsix",
      "multi-harness-hub-tools-1.0.0.vsix",
      "multi-harness-hub-2.3.7.vsix",
      "multi-harness-hub-2.4.8.vsix",
      "multi-harness-hub-2.4.0.vsix",
    ]) {
      assert.equal(fs.existsSync(path.join(d1, mustRemain)), true, `expected ${mustRemain} to remain untouched`);
    }
    assert.equal(fs.existsSync(path.join(subDir, "multi-harness-hub-2.4.3.vsix")), true);

    // PKG09: Same-version target protected by .keep must NOT be overwritten
    const d2 = fs.mkdtempSync(path.join(home, "vsix-dist-2-"));
    const keepCurrent = place(d2, currentFixture, currentName, -100);
    const keepCurrentSha = sha256Of(keepCurrent);
    fs.writeFileSync(`${keepCurrent}.keep`, "pinned\n");
    assert.throws(
      () => packageVsix({ rootDir: candidateRoot, distDir: d2, skipTests: true, quiet: true }),
      /Refusing to overwrite protected or unverified VSIX target/
    );
    assert.equal(sha256Of(keepCurrent), keepCurrentSha, "PKG09: protected build SHA-256 must stay intact");

    // PKG10: Rebuilding same version when it is the sole valid rollback build preserves prior build SHA-256
    const d3 = fs.mkdtempSync(path.join(home, "vsix-dist-3-"));
    const soloCurrent = place(d3, currentFixture, currentName, -100);
    const soloCurrentSha = sha256Of(soloCurrent);
    packageVsix({ rootDir: candidateRoot, distDir: d3, skipTests: true, quiet: true });
    const d3Files = fs.readdirSync(d3).filter((n) => n.endsWith(".vsix"));
    assert.equal(d3Files.length, 2, "PKG10: solo same-version rebuild should preserve prior rollback alongside new build");
    assert.ok(
      d3Files.some((n) => n !== currentName && sha256Of(path.join(d3, n)) === soloCurrentSha),
      "PKG10: original build SHA-256 must be preserved as rollback"
    );

    // PKG11 (B1-03): Corrupt or unverified file sitting at the exact same-version outFile path must NEVER be overwritten
    const d4 = fs.mkdtempSync(path.join(home, "vsix-dist-4-"));
    const corruptTarget = place(d4, currentFixture, currentName, -100);
    corruptCompressedJs(corruptTarget);
    const corruptTargetSha = sha256Of(corruptTarget);
    assert.throws(
      () => packageVsix({ rootDir: candidateRoot, distDir: d4, skipTests: true, quiet: true }),
      /Refusing to overwrite protected or unverified VSIX target/i
    );
    assert.equal(sha256Of(corruptTarget), corruptTargetSha, "PKG11: corrupt same-version target must stay intact");

    const d5 = fs.mkdtempSync(path.join(home, "vsix-dist-5-"));
    const garbageTarget = path.join(d5, currentName);
    fs.writeFileSync(garbageTarget, "NOT-A-VALID-VSIX-ARCHIVE-PAYLOAD", "utf8");
    const garbageSha = sha256Of(garbageTarget);
    assert.throws(
      () => packageVsix({ rootDir: candidateRoot, distDir: d5, skipTests: true, quiet: true }),
      /Refusing to overwrite protected or unverified VSIX target/i
    );
    assert.equal(sha256Of(garbageTarget), garbageSha, "PKG11: non-ZIP same-version target must stay intact");

    // PKG12 (B1-04): Sole valid same-version build when predicted -prev-<sha8>.vsix backup path is occupied by a corrupt file
    const d6 = fs.mkdtempSync(path.join(home, "vsix-dist-6-"));
    const soloColl = place(d6, currentFixture, currentName, -100);
    const soloCollSha = sha256Of(soloColl);
    const occupiedPath = path.join(d6, `${currentStem}-prev-${soloCollSha.slice(0, 8)}.vsix`);
    fs.writeFileSync(occupiedPath, "CORRUPT-OCCUPYING-BACKUP-SLOT", "utf8");
    const occupiedSha = sha256Of(occupiedPath);
    packageVsix({ rootDir: candidateRoot, distDir: d6, skipTests: true, quiet: true });
    assert.equal(sha256Of(occupiedPath), occupiedSha, "PKG12: colliding corrupt file must NOT be overwritten or deleted");
    const altBackup = path.join(d6, `${currentStem}-prev-${soloCollSha.slice(0, 8)}-2.vsix`);
    assert.equal(fs.existsSync(altBackup), true, "PKG12: sole valid rollback must be preserved at alternate free path");
    assert.equal(sha256Of(altBackup), soloCollSha, "PKG12: alternate backup SHA-256 must match original valid build");
  }

  // 7) B1-02 overnight regressions: whole-word reviewer inference, appended cycle isolation, CLI maxRounds freeze, stale preset delete, and Codex nav edge cases
  {
    // 7a) preview / aggregate / renderer("Render preview thumbnails") must NOT be inferred as Reviewer
    for (const [id, title] of [
      ["preview", "HTML Preview Generator"],
      ["aggregate", "Aggregate Research Notes"],
      ["renderer", "Render preview thumbnails"],
    ]) {
      const pNonRev = mkProj(`b1-02-nonrev-${id}`);
      assert.throws(
        () =>
          charterApi.commitCharterWithTaskDag({
            projectPath: pNonRev,
            goal: "Non-review leaf must reject",
            roles: [
              { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
              { id, title, harness: "codex", permission: "review", dependsOn: ["builder"] },
            ],
            reviewLoop: { enabled: true, maxRounds: 2 },
            baseHome: home,
          }),
        /Reviewer role|reviewerRoleId/i
      );
    }
    // Positive controls: qa-lead and explicit final-owner succeed
    const pQaLead = mkProj("b1-02-qa-lead");
    const qaRes = charterApi.commitCharterWithTaskDag({
      projectPath: pQaLead,
      goal: "QA lead control",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", permission: "review" },
        { id: "qa-lead", title: "QA Lead", harness: "codex", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 2 },
      baseHome: home,
    });
    assert.equal(qaRes.rawBoard.reviewLoop.reviewerRoleId, "qa-lead");

    // 7b) Appended Cycle B (replaceExisting: false) cannot reuse Cycle A's completed Tester
    const pAppend = mkProj("b1-02-append-cycle");
    const bA = { id: "builder", title: "Builder", harness: "antigravity", sessionId: "bA", permission: "review" };
    const tA = { id: "tester", title: "Tester", harness: "claude", sessionId: "tA", permission: "review", dependsOn: [] };
    const rA = { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "rA", permission: "review", dependsOn: ["builder", "tester"] };
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pAppend,
      goal: "Cycle A",
      roles: [bA, tA, rA],
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const bBoardA = api.getProjectTaskBoard({ projectPath: pAppend, includeCardVersion: true, baseHome: home });
    const tCardA = bBoardA.tasks.find((x) => x.role === "tester");
    assert.equal(
      api.updateProjectTaskStatus({
        projectPath: pAppend,
        taskId: tCardA.id,
        status: "done",
        humanDecision: true,
        expectedStatus: tCardA.status,
        expectedTaskVersion: tCardA.cardVersion,
        resultSummary: "Cycle A validated",
        baseHome: home,
      }).ok,
      true
    );
    assert.equal(
      (await executeMcpTool("hub_squad_orchestrate", { operation: "advance_loop", projectPath: pAppend, fromRole: "builder", summary: "A done" })).ok,
      true
    );
    const bRevA = api.getProjectTaskBoard({ projectPath: pAppend, includeCardVersion: true, baseHome: home });
    assert.equal(
      (
        await executeMcpTool("hub_squad_orchestrate", {
          operation: "advance_loop",
          projectPath: pAppend,
          fromRole: "reviewer",
          verdict: "approved",
          summary: "A approved",
          expectedBoardVersion: bRevA.version,
        })
      ).ok,
      true
    );
    const bSignA = api.getProjectTaskBoard({ projectPath: pAppend, includeCardVersion: true, baseHome: home });
    const rCardA = bSignA.tasks.find((x) => x.role === "reviewer");
    assert.equal(
      api.updateProjectTaskStatus({
        projectPath: pAppend,
        taskId: rCardA.id,
        status: "done",
        humanDecision: true,
        expectedStatus: "review_gate",
        expectedTaskVersion: rCardA.cardVersion,
        baseHome: home,
      }).ok,
      true
    );
    // Append Cycle B with only Builder + Reviewer
    const rB = { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "rB", permission: "review", dependsOn: ["builder"] };
    assert.equal(
      (
        await executeMcpTool("hub_squad_orchestrate", {
          operation: "summon",
          projectPath: pAppend,
          goal: "Cycle B",
          replaceExisting: false,
          roles: [{ ...bA, sessionId: "bB" }, rB],
          reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        })
      ).ok,
      true
    );
    // Adding Tester to Cycle B via configure must reject because Cycle B has no Tester card (must NOT borrow Cycle A's done Tester!)
    const confAppend = await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath: pAppend,
      roles: [
        { ...bA, sessionId: "bB" },
        { ...tA, sessionId: "tB" },
        { ...rB, dependsOn: ["builder", "tester"] },
      ],
    });
    assert.equal(confAppend.ok, false);
    assert.equal(confAppend.code, "ACTIVE_CYCLE_ROLE_MISSING");

    // 7c) WF2 CLI 3-round rework + MCP configure to 8/1 freezes cycle maxRounds at 3 both live and after stop/restart
    const pCliFreeze = mkProj("b1-02-cli-freeze");
    const cliScope = { projectPath: pCliFreeze, baseHome: home };
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "summon",
      projectPath: pCliFreeze,
      goal: "CLI freeze test",
      roles: [
        { id: "builder", title: "Builder", harness: "codex", permission: "workspace-write" },
        { id: "reviewer", title: "Reviewer", harness: "claude", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    let cliTurn = 0;
    const cliRunner = new ProjectWorkflow({
      authorize: () => "/fixture",
      execute: async (req) => {
        cliTurn++;
        return req.engine === "claude" ? { answer: "REQUEST CHANGES: fix round " + cliTurn } : { answer: "Implemented round " + cliTurn };
      },
    });
    t.after(() => cliRunner.dispose());
    const cliOpts = { enabled: ENGINES, identity: readDirectoryIdentity(pCliFreeze), gateAll: true, maxReviewRounds: 3 };
    const stepCli = (action, extra = {}) =>
      cliRunner.decide(cliScope, api.getProjectTaskBoard({ ...cliScope, includeCardVersion: true }).version, action, { ...cliOpts, ...extra });
    await stepCli("start");
    await stepCli("approve");
    await stepCli("accept");
    await stepCli("approve"); // Reviewer Round 1 requests changes -> auto-rework to Round 2 waiting Builder approval
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.round, 2);
    // MCP configure attempts to change maxRounds to 8 and to 1 mid-cycle: active cycle board must remain frozen at 3
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath: pCliFreeze,
      reviewLoop: { enabled: true, maxRounds: 8, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.maxRounds, 3, "active CLI cycle maxRounds must stay frozen at 3 when configured to 8");
    await executeMcpTool("hub_squad_orchestrate", {
      operation: "configure",
      projectPath: pCliFreeze,
      reviewLoop: { enabled: true, maxRounds: 1, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.maxRounds, 3, "active CLI cycle maxRounds must stay frozen at 3 when configured to 1");
    await stepCli("stop");
    const restartedCli = await stepCli("start", { maxReviewRounds: 8 });
    assert.equal(restartedCli.workflow.maxReviewRounds, 3, "restarted CLI cycle must retain locked maxRounds=3");
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.maxRounds, 3, "board reviewLoop.maxRounds must remain 3 after restart");
    // Drive Round 2 & Round 3 to prove the circuit breaker trips at round 3 (not 8 or 1)
    await stepCli("approve");
    await stepCli("accept");
    await stepCli("approve"); // Round 2 rejected -> Round 3 waiting approval
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.round, 3);
    await stepCli("approve");
    await stepCli("accept");
    await stepCli("approve"); // Round 3 rejected -> circuit_broken
    assert.equal(api.getProjectTaskBoard(cliScope).reviewLoop.phase, "circuit_broken");

    // 7d) deleteCollaborationPreset with stale expectedPresetDigest refuses to delete recreated same-name template
    const dPresetV1 = charterApi.saveCollaborationPreset({
      name: "Stale Delete Guard",
      roles: [{ id: "one", title: "Version One", harness: "codex", permission: "review" }],
      baseHome: home,
    });
    charterApi.deleteCollaborationPreset({ presetId: dPresetV1.id, expectedPresetDigest: dPresetV1.presetDigest, baseHome: home });
    const dPresetV2 = charterApi.saveCollaborationPreset({
      name: "Stale Delete Guard",
      roles: [{ id: "one", title: "Version Two", harness: "codex", permission: "review" }],
      baseHome: home,
    });
    assert.throws(
      () => charterApi.deleteCollaborationPreset({ presetId: dPresetV1.id, expectedPresetDigest: dPresetV1.presetDigest, baseHome: home }),
      /changed or was recreated/i
    );
    assert.ok(charterApi.listCollaborationPresets(home).some((p) => p.id === dPresetV2.id && p.presetDigest === dPresetV2.presetDigest));

    // 7e) Codex nav edge regressions: slowHub, restoreRecheck, stalledCorrection, deadlineInBusy, nativeThenHome
    const { EventEmitter } = require("node:events");
    const { DatabaseSync } = require("node:sqlite");
    const origSpawn = cliProcesses.spawnCliProcess;
    const origTerm = cliProcesses.terminateOwnedChild;
    const prevCodexHome = process.env.CODEX_HOME;
    const codexProvPath = require.resolve("../../src/providers/codexProvider");
    const runNavEdge = async (sc) => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(home, `codex-edge-${sc}-`)));
      process.env.CODEX_HOME = path.join(dir, ".codex");
      const sessions = path.join(dir, ".codex/sessions/2026/12/16");
      fs.mkdirSync(sessions, { recursive: true });
      const A = "01a25b4e-0000-4000-8000-000000000111";
      const B = "01a25b4e-0000-4000-8000-000000000222";
      const roll = path.join(sessions, `rollout-2026-12-16T01-00-00-${A}.jsonl`);
      fs.writeFileSync(roll, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n");
      let tries = 0;
      let sent = 0;
      cliProcesses.terminateOwnedChild = () => {};
      cliProcesses.spawnCliProcess = () => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: { resume() {} }, stdin: new EventEmitter() });
        child.stdin.end = () => {};
        child.stdin.write = (line) => {
          const { method, id } = JSON.parse(line);
          if (!id) return;
          let body = { id, result: {} };
          if (method === "thread/resume") {
            if (sc === "firstResumeBusy" || sc === "directBusyLocked" || sc === "directIdle" || sc === "directNoHistory") {
              body = { id, result: { thread: { id: A } } };
            } else {
              body = ++tries === 1 ? { id, error: { message: "already has an active writer" } } : { id, result: { thread: { id: A } } };
            }
          }
          else if (method === "turn/start") { sent++; body = { id, result: { turn: { id: "new" } } }; }
          queueMicrotask(() => child.stdout.emit("data", JSON.stringify(body) + "\n"));
        };
        return child;
      };
      delete require.cache[codexProvPath];
      const { CodexProvider: IsoCodex } = require(codexProvPath);
      const cp = new IsoCodex({ baseHome: dir });
      const db = new DatabaseSync(cp._stateDb);
      db.exec("CREATE TABLE active_chat_turns(thread_id TEXT,turn_id TEXT); CREATE TABLE threads(id TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)");
      db.prepare("INSERT INTO threads VALUES (?,?)").run(A, roll);
      const logFile = (cp._windowCodexLogPath = path.join(dir, "Codex.log"));
      const logLine = (s) => fs.appendFileSync(logFile, new Date().toISOString() + " [info] " + s + "\n");
      let focus = A;
      const apply = (id) => { focus = id; logLine("Handling URI path=" + (id ? "/local/" + id : "/")); };
      logLine("Activating Codex extension");
      for (const id of [B, A]) logLine("thread_stream_view_activity_changed conversationId=" + id + " active=true");
      apply(A);
      cp.resolveCliBinary = () => "/fixture-no-cli";
      if (sc !== "homeNearBudget") {
        cp._sleep = async () => {};
      }
      if (sc === "deadlineInBusy") {
        let busyCalls = 0;
        const origProbe = cp._isThreadActivelyRunningTurn.bind(cp);
        cp._isThreadActivelyRunningTurn = (id) => {
          busyCalls++;
          if (busyCalls === 4) {
            const until = Date.now() + 350;
            while (Date.now() < until) {}
          }
          return origProbe(id);
        };
      }
      const route = (p) => ({ path: p, scheme: "vscode", authority: "openai.chatgpt", query: "windowId=1", with: ({ path: np }) => route(np) });
      let refuseCount = 0;
      let slowTriggered = false;
      let manualCalls = 0;
      let lockConn = null;
      const apiM = {
        window: { state: { focused: true } },
        env: {
          uriScheme: "vscode",
          asExternalUri: async (u) => u,
          openExternal: async (uri) => {
            if (sc === "stalledCorrection") return new Promise(() => {});
            manualCalls++;
            apply(uri.path === "/" ? "" : uri.path.split("/").pop());
            if (sc === "nextUserChoice" && manualCalls === 1) {
              // User actively chooses A right after the single compensation to B
              apply(A);
            }
            return true;
          },
        },
        Uri: { parse: (u) => route(new URL(u).pathname) },
        extensions: { getExtension: () => ({ isActive: true, packageJSON: {} }) },
        commands: {
          getCommands: async () => ["vscode.open", "chatgpt.openSidebar"],
          executeCommand: async (cmd, uri) => {
            if (cmd !== "vscode.open") return true;
            if (uri.path === "/") {
              if (sc === "homeNearBudget") {
                await new Promise((r) => setTimeout(r, 140));
              }
              apply("");
              return true;
            }
            const targetId = uri.path.split("/").pop();
            if (sc === "slowHub" && targetId === A && !slowTriggered) {
              slowTriggered = true;
              setTimeout(() => cp.launchInExtension(apiM, { sessionId: B }), 5);
              await new Promise((r) => setTimeout(r, 260));
              apply(A);
              return true;
            }
            if (sc === "afterDeadlineHub" && targetId === A && !slowTriggered) {
              slowTriggered = true;
              setTimeout(() => cp.launchInExtension(apiM, { sessionId: B }), 5);
              await new Promise((r) => setTimeout(r, 420));
              apply(A);
              return true;
            }
            if (sc === "nativeDouble" && targetId === A) {
              apply(B);
              apply(A);
              logLine("currentConversationId=" + A);
              return true;
            }
            if ((sc === "routeOnce" || sc === "nextUserChoice") && targetId === A) {
              apply(B);
              apply(A);
              return true;
            }
            if (sc === "directBusyLocked" && targetId === A) {
              db.prepare("INSERT INTO active_chat_turns VALUES (?,?)").run(A, "t-locked");
              lockConn = new DatabaseSync(cp._stateDb);
              lockConn.exec("BEGIN EXCLUSIVE");
              apply(A);
              return true;
            }
            if (sc === "directNoHistory" && targetId === A) {
              db.close();
              fs.rmSync(cp._stateDb, { force: true });
              fs.rmSync(roll, { force: true });
              apply(A);
              return true;
            }
            if (sc === "nativeChoice" && targetId === A) {
              apply(B);
              apply(A);
              apply(A);
              logLine("currentConversationId=" + A);
              return true;
            }
            if (sc === "firstResumeBusy" && targetId === A) {
              db.prepare("INSERT INTO active_chat_turns VALUES (?,?)").run(A, "t-live");
              fs.appendFileSync(roll, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t-live" } }) + "\n");
              apply(A);
              return true;
            }
            if (sc === "restoreRecheck" && targetId === A) {
              refuseCount++;
              if (refuseCount === 1) return false;
              if (refuseCount === 2) {
                apply(B);
                return false;
              }
              apply(A);
              return true;
            }
            if (sc === "stalledCorrection") {
              if (targetId === B) return new Promise(() => {});
              apply(B);
              apply(A);
              return true;
            }
            if (sc === "nativeThenHome" && targetId === A) {
              apply(B);
              apply("");
              apply(A);
              return true;
            }
            apply(targetId);
            return true;
          },
        },
      };
      const t0 = Date.now();
      const budget =
        sc === "deadlineInBusy" || sc === "stalledCorrection" || sc === "afterDeadlineHub" || sc === "homeNearBudget"
          ? 250
          : 1800;
      const res = await cp.sendPromptInExtension(apiM, {
        projectPath: dir,
        sessionId: A,
        sideChatHandoff: true,
        prompt: "edge-check",
        deadline: t0 + budget,
      });
      const elapsed = Date.now() - t0;
      if (sc === "afterDeadlineHub") {
        await new Promise((r) => setTimeout(r, 260));
      }
      if (lockConn) {
        try { lockConn.exec("ROLLBACK"); } catch {}
        try { lockConn.close(); } catch {}
      }
      try { db.close(); } catch {}
      cp.dispose();
      return { res, focus, sent, elapsed, manualCalls, A, B };
    };
    try {
      const rSlow = await runNavEdge("slowHub");
      assert.equal(rSlow.focus, rSlow.B, "slowHub: user selection B must survive slow 260ms+ A return");
      const rRouteOnce = await runNavEdge("routeOnce");
      assert.equal(rRouteOnce.focus, rRouteOnce.B, "routeOnce: native B must be restored");
      assert.equal(rRouteOnce.manualCalls, 1, "routeOnce: compensation must run at most once");
      const rNextChoice = await runNavEdge("nextUserChoice");
      assert.equal(rNextChoice.focus, rNextChoice.A, "nextUserChoice: user re-selecting A after single compensation must stay on A");
      assert.equal(rNextChoice.manualCalls, 1, "nextUserChoice: no second compensation may overwrite A");
      const rDirectIdle = await runNavEdge("directIdle");
      assert.equal(rDirectIdle.res.accepted, true, "directIdle: idle first-try resume must send");
      assert.equal(rDirectIdle.sent, 1);
      const rDirectLocked = await runNavEdge("directBusyLocked");
      assert.equal(rDirectLocked.res.accepted, false, "directBusyLocked: locked SQLite must block turn/start");
      assert.equal(rDirectLocked.sent, 0);
      const rDirectNoHist = await runNavEdge("directNoHistory");
      assert.equal(rDirectNoHist.res.accepted, true, "directNoHistory: clean temp HOME without native history must send");
      assert.equal(rDirectNoHist.sent, 1);
      const rAfterDeadline = await runNavEdge("afterDeadlineHub");
      assert.equal(rAfterDeadline.res.accepted, false, "afterDeadlineHub: must time out cleanly");
      assert.equal(rAfterDeadline.sent, 0, "afterDeadlineHub: must never send after deadline");
      assert.ok(rAfterDeadline.elapsed < 380, `afterDeadlineHub must return near deadline (took ${rAfterDeadline.elapsed}ms)`);
      assert.equal(rAfterDeadline.focus, rAfterDeadline.B, "afterDeadlineHub: late A completion must restore B");
      const rNativeDouble = await runNavEdge("nativeDouble");
      assert.equal(rNativeDouble.focus, rNativeDouble.B, "nativeDouble: URI A + state echo A after native B must restore B");
      const rNativeChoice = await runNavEdge("nativeChoice");
      assert.equal(rNativeChoice.focus, rNativeChoice.A, "nativeChoice: user choosing B then A must stay on A");
      const rFirstBusy = await runNavEdge("firstResumeBusy");
      assert.equal(rFirstBusy.res.accepted, false, "firstResumeBusy: uncontested resume that turns busy before turn/start must block");
      assert.equal(rFirstBusy.sent, 0);
      const rHomeBudget = await runNavEdge("homeNearBudget");
      assert.equal(rHomeBudget.res.accepted, false);
      assert.equal(rHomeBudget.sent, 0);
      assert.ok(rHomeBudget.elapsed < 420, `homeNearBudget must cap 420ms sleep to remaining deadline (took ${rHomeBudget.elapsed}ms)`);
      const rRecheck = await runNavEdge("restoreRecheck");
      assert.equal(rRecheck.focus, rRecheck.B, "restoreRecheck: retry must recheck ownership and preserve native B");
      assert.equal(rRecheck.sent, 0);
      const rStalled = await runNavEdge("stalledCorrection");
      assert.equal(rStalled.sent, 0, "stalledCorrection: timed-out compensation must not start turn");
      assert.ok(rStalled.elapsed < 700, `stalledCorrection must obey deadline (took ${rStalled.elapsed}ms)`);
      const rBusy = await runNavEdge("deadlineInBusy");
      assert.equal(rBusy.sent, 0, "deadlineInBusy: crossing deadline during busy probe must not call turn/start");
      const rNativeHome = await runNavEdge("nativeThenHome");
      assert.equal(rNativeHome.focus, "", "nativeThenHome: final native intent Home must be restored");
    } finally {
      cliProcesses.spawnCliProcess = origSpawn;
      cliProcesses.terminateOwnedChild = origTerm;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      delete require.cache[codexProvPath];
    }

    // 7f) B1-03 P0 regressions: rollback syncs new prerequisite dependencies + revokes approval, and double/pending write faults preserve real recipient ID
    for (const rollbackMode of ["auto", "manual"]) {
      const pDepRb = mkProj(`b1-03-dep-rollback-${rollbackMode}`);
      const cDep = charterApi.commitCharterWithTaskDag({
        projectPath: pDepRb,
        goal: "Dependency rollback sync",
        roles: [
          { id: "tester", title: "Tester", harness: "claude", sessionId: "t-sess", permission: "review" },
          { id: "builder", title: "Builder", harness: "codex", sessionId: "b-sess", permission: "workspace-write" },
          { id: "reviewer", title: "Reviewer", harness: "antigravity", sessionId: "r-sess", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bTaskId = cDep.rawBoard.reviewLoop.builderTaskId;
      const rTaskId = cDep.rawBoard.reviewLoop.reviewerTaskId;
      const tTaskId = cDep.rawBoard.tasks.find((x) => x.role === "tester").id;
      const bCardVer = api.getProjectTaskBoard({ projectPath: pDepRb, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === bTaskId).cardVersion;
      assert.equal(
        api.updateProjectTaskStatus({
          projectPath: pDepRb,
          taskId: bTaskId,
          status: "approved",
          expectedStatus: "proposed",
          expectedTaskVersion: bCardVer,
          humanDecision: true,
          baseHome: home,
        }).ok,
        true
      );
      const bVer2 = api.getProjectTaskBoard({ projectPath: pDepRb, baseHome: home }).version;
      const adv = charterApi.advanceSquadReviewLoop({
        projectPath: pDepRb,
        verdict: "submitted_for_review",
        summary: "Ready for review",
        sourceHarness: "codex",
        sourceSessionId: "b-sess",
        cycleId: cDep.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bTaskId,
        expectedBoardVersion: bVer2,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(adv.ok, true);
      assert.ok(adv.dispatchToken);
      // Another window adds existing Tester as prerequisite of Builder while Reviewer dispatch is in flight
      charterApi.saveProjectCollaborationCharter({
        projectPath: pDepRb,
        roles: [
          { id: "tester", title: "Tester", harness: "claude", sessionId: "t-sess", permission: "review" },
          { id: "builder", title: "Builder", harness: "codex", sessionId: "b-sess", permission: "workspace-write", dependsOn: ["tester"] },
          { id: "reviewer", title: "Reviewer", harness: "antigravity", sessionId: "r-sess", permission: "review", dependsOn: ["builder"] },
        ],
        baseHome: home,
      });
      if (rollbackMode === "auto") {
        charterApi.finalizeSquadReviewLoopDelivery({
          projectPath: pDepRb,
          taskId: rTaskId,
          token: adv.dispatchToken,
          outcome: "not_sent",
          baseHome: home,
        });
      } else {
        api.finishProjectTaskDispatch({
          projectPath: pDepRb,
          taskId: rTaskId,
          token: adv.dispatchToken,
          outcome: "not_sent",
          baseHome: home,
        });
      }
      const afterRb = api.getProjectTaskBoard({ projectPath: pDepRb, baseHome: home });
      const bAfter = afterRb.tasks.find((x) => x.id === bTaskId);
      assert.deepEqual(bAfter.dependsOn, [tTaskId], `${rollbackMode} rollback must sync new Tester prerequisite onto Builder`);
      assert.equal(bAfter.status, "proposed", `${rollbackMode} rollback must revoke Builder approval when prerequisite changed`);
      assert.equal(bAfter.reapprovalRequired, true);
    }

    // 7f-2) Double disk fault & first pending-journal fault preserve real unbound recipient session ID across restart
    const origRenameSync = fs.renameSync;
    try {
      // Case A: tasks.json write fails twice (main settle + uncertain fallback) -> pending journal stays on disk & recovers real recipient on restart
      const pDoubleFault = mkProj("b1-03-double-fault");
      const cDf = charterApi.commitCharterWithTaskDag({
        projectPath: pDoubleFault,
        goal: "Double fault recovery",
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-df", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bDfId = cDf.rawBoard.reviewLoop.builderTaskId;
      const rDfId = cDf.rawBoard.reviewLoop.reviewerTaskId;
      const advDf = charterApi.advanceSquadReviewLoop({
        projectPath: pDoubleFault,
        verdict: "submitted_for_review",
        summary: "Unbound first send",
        sourceHarness: "antigravity",
        sourceSessionId: "b-df",
        cycleId: cDf.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bDfId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pDoubleFault, baseHome: home }).version,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(advDf.ok, true);
      let failTasksRenames = 2;
      fs.renameSync = (from, to) => {
        if (String(to).endsWith("tasks.json") && failTasksRenames > 0) {
          failTasksRenames--;
          throw Object.assign(new Error("simulated EIO on tasks.json"), { code: "EIO" });
        }
        return origRenameSync(from, to);
      };
      assert.throws(
        () =>
          charterApi.finalizeSquadReviewLoopDelivery({
            projectPath: pDoubleFault,
            taskId: rDfId,
            token: advDf.dispatchToken,
            outcome: "sent",
            sessionId: "codex-real-999",
            roleId: "reviewer",
            baseHome: home,
          }),
        /simulated EIO/
      );
      fs.renameSync = origRenameSync;
      // On restart / next read, pending journal rolls forward with exact real recipient ID
      const recoveredBoard = api.getProjectTaskBoard({ projectPath: pDoubleFault, baseHome: home });
      const recoveredCharter = charterApi.getProjectCollaborationCharter({ projectPath: pDoubleFault, baseHome: home });
      assert.equal(recoveredBoard.tasks.find((x) => x.id === rDfId).targetSessionId, "codex-real-999");
      assert.equal(recoveredCharter.roles.find((r) => r.id === "reviewer").sessionId, "codex-real-999");

      // Case B: first write to squad-commit.pending.json fails -> uncertain fallback persists real recipient ID into tasks.json
      const pPendingFault = mkProj("b1-03-pending-fault");
      const cPf = charterApi.commitCharterWithTaskDag({
        projectPath: pPendingFault,
        goal: "Pending journal fault recovery",
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-pf", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bPfId = cPf.rawBoard.reviewLoop.builderTaskId;
      const rPfId = cPf.rawBoard.reviewLoop.reviewerTaskId;
      const advPf = charterApi.advanceSquadReviewLoop({
        projectPath: pPendingFault,
        verdict: "submitted_for_review",
        summary: "Unbound first send 2",
        sourceHarness: "antigravity",
        sourceSessionId: "b-pf",
        cycleId: cPf.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bPfId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pPendingFault, baseHome: home }).version,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(advPf.ok, true);
      fs.renameSync = (from, to) => {
        if (String(to).endsWith("squad-commit.pending.json")) {
          throw Object.assign(new Error("simulated EIO on pending journal"), { code: "EIO" });
        }
        return origRenameSync(from, to);
      };
      assert.throws(
        () =>
          charterApi.finalizeSquadReviewLoopDelivery({
            projectPath: pPendingFault,
            taskId: rPfId,
            token: advPf.dispatchToken,
            outcome: "sent",
            sessionId: "codex-real-888",
            roleId: "reviewer",
            baseHome: home,
          }),
        /simulated EIO on pending journal/
      );
      fs.renameSync = origRenameSync;
      const pfBoard = api.getProjectTaskBoard({ projectPath: pPendingFault, baseHome: home });
      const pfTask = pfBoard.tasks.find((x) => x.id === rPfId);
      assert.equal(pfTask.dispatch?.state, "uncertain");
      assert.equal(pfTask.dispatch?.sessionId, "codex-real-888");

      // Case C: both pending journal AND tasks.json fail -> fallback receipt breadcrumb recovers uncertain + real recipient ID on restart
      const pBothFault = mkProj("b1-03-both-fault");
      const cBf = charterApi.commitCharterWithTaskDag({
        projectPath: pBothFault,
        goal: "Both pending and tasks fault recovery",
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-bf", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bBfId = cBf.rawBoard.reviewLoop.builderTaskId;
      const rBfId = cBf.rawBoard.reviewLoop.reviewerTaskId;
      const advBf = charterApi.advanceSquadReviewLoop({
        projectPath: pBothFault,
        verdict: "submitted_for_review",
        summary: "Unbound first send 3",
        sourceHarness: "antigravity",
        sourceSessionId: "b-bf",
        cycleId: cBf.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bBfId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pBothFault, baseHome: home }).version,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(advBf.ok, true);
      fs.renameSync = (from, to) => {
        if (String(to).endsWith("squad-commit.pending.json") || String(to).endsWith("tasks.json")) {
          throw Object.assign(new Error("simulated EIO on journal+tasks"), { code: "EIO" });
        }
        return origRenameSync(from, to);
      };
      assert.throws(
        () =>
          charterApi.finalizeSquadReviewLoopDelivery({
            projectPath: pBothFault,
            taskId: rBfId,
            token: advBf.dispatchToken,
            outcome: "sent",
            sessionId: "codex-real-777",
            roleId: "reviewer",
            baseHome: home,
          }),
        /simulated EIO on journal\+tasks/
      );
      fs.renameSync = origRenameSync;
      const bfBoard = api.getProjectTaskBoard({ projectPath: pBothFault, baseHome: home });
      const bfTask = bfBoard.tasks.find((x) => x.id === rBfId);
      assert.equal(bfTask.dispatch?.state, "uncertain");
      assert.equal(bfTask.dispatch?.sessionId, "codex-real-777");

      // 7g-3) B1-04: uncertain delivery with real sessionId encountering single tasks.json EIO persists fallback receipt and recovers uncertain (NOT confirmed sent) on restart
      const pUncFault = mkProj("b1-04-uncertain-fault");
      const cUf = charterApi.commitCharterWithTaskDag({
        projectPath: pUncFault,
        goal: "Uncertain single EIO recovery",
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-uf", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bUfId = cUf.rawBoard.reviewLoop.builderTaskId;
      const rUfId = cUf.rawBoard.reviewLoop.reviewerTaskId;
      const advUf = charterApi.advanceSquadReviewLoop({
        projectPath: pUncFault,
        verdict: "submitted_for_review",
        summary: "Uncertain unbound first send",
        sourceHarness: "antigravity",
        sourceSessionId: "b-uf",
        cycleId: cUf.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bUfId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pUncFault, baseHome: home }).version,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(advUf.ok, true);
      fs.renameSync = (from, to) => {
        if (String(to).endsWith("tasks.json")) {
          throw Object.assign(new Error("simulated EIO on uncertain tasks.json"), { code: "EIO" });
        }
        return origRenameSync(from, to);
      };
      assert.throws(
        () =>
          charterApi.finalizeSquadReviewLoopDelivery({
            projectPath: pUncFault,
            taskId: rUfId,
            token: advUf.dispatchToken,
            outcome: "uncertain",
            sessionId: "codex-uncertain-456",
            roleId: "reviewer",
            baseHome: home,
          }),
        /simulated EIO on uncertain tasks\.json/
      );
      fs.renameSync = origRenameSync;
      const ufBoard = api.getProjectTaskBoard({ projectPath: pUncFault, baseHome: home });
      const ufTask = ufBoard.tasks.find((x) => x.id === rUfId);
      assert.equal(ufTask.dispatch?.state, "uncertain", "uncertain EIO must recover as uncertain, not auto-confirmed sent");
      assert.equal(ufTask.dispatch?.sessionId, "codex-uncertain-456");
      // Human Mark sent binds the recovered recipient onto both task and charter
      assert.equal(
        api.finishProjectTaskDispatch({
          projectPath: pUncFault,
          taskId: rUfId,
          token: advUf.dispatchToken,
          outcome: "sent",
          baseHome: home,
        }),
        true
      );
      assert.equal(api.getProjectTaskBoard({ projectPath: pUncFault, baseHome: home }).tasks.find((x) => x.id === rUfId).targetSessionId, "codex-uncertain-456");
      assert.equal(charterApi.getProjectCollaborationCharter({ projectPath: pUncFault, baseHome: home }).roles.find((r) => r.id === "reviewer").sessionId, "codex-uncertain-456");
    } finally {
      fs.renameSync = origRenameSync;
    }

    // 7g-1) B1-04 P0: parallel normal Tester dispatched while Builder is temporarily done -> Builder rolls back -> Tester settles sent without throwing or sticking reservation
    {
      const pPar = mkProj("b1-04-parallel-branch");
      const cPar = charterApi.commitCharterWithTaskDag({
        projectPath: pPar,
        goal: "Parallel branch reservation recovery",
        roles: [
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-par", permission: "review" },
          { id: "tester", title: "Tester", harness: "claude", permission: "review", dependsOn: ["builder"] },
          { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r-par", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bParId = cPar.rawBoard.reviewLoop.builderTaskId;
      const rParId = cPar.rawBoard.reviewLoop.reviewerTaskId;
      const tParId = cPar.rawBoard.tasks.find((x) => x.role === "tester").id;
      const advPar = charterApi.advanceSquadReviewLoop({
        projectPath: pPar,
        verdict: "submitted_for_review",
        summary: "Builder submits while Tester branches",
        sourceHarness: "antigravity",
        sourceSessionId: "b-par",
        cycleId: cPar.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bParId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pPar, baseHome: home }).version,
        reserveDispatch: true,
        baseHome: home,
      });
      assert.equal(advPar.ok, true);
      // Another window claims normal Tester while Builder is temporarily done
      const tVer = api.getProjectTaskBoard({ projectPath: pPar, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === tParId).cardVersion;
      const claimT = api.claimProjectTaskDispatch({
        projectPath: pPar,
        taskId: tParId,
        expectedTaskVersion: tVer,
        baseHome: home,
      });
      assert.equal(claimT.ok, true);
      // Reviewer send fails -> Builder rolls back to proposed
      charterApi.finalizeSquadReviewLoopDelivery({
        projectPath: pPar,
        taskId: rParId,
        token: advPar.dispatchToken,
        outcome: "not_sent",
        baseHome: home,
      });
      // Now Tester returns sent: must NOT throw "Complete the prerequisites first" or stick pending reservation
      assert.equal(
        api.finishProjectTaskDispatch({
          projectPath: pPar,
          taskId: tParId,
          token: claimT.token,
          outcome: "sent",
          sessionId: "tester-real-1",
          baseHome: home,
        }),
        true
      );
      const tAfter = api.getProjectTaskBoard({ projectPath: pPar, baseHome: home }).tasks.find((x) => x.id === tParId);
      assert.equal(tAfter.status, "proposed", "Tester must not become in_progress while Builder is unfinished");
      assert.equal(tAfter.targetSessionId, "tester-real-1", "Tester real recipient sessionId must be preserved");
      assert.equal(tAfter.dispatch?.phase, "unknown", "Tester must transition out of live pending to recoverable state");
      assert.equal(tAfter.dispatch?.sessionId, "tester-real-1");
      // Human Allow retry clears the recoverable reservation cleanly
      assert.equal(
        api.finishProjectTaskDispatch({
          projectPath: pPar,
          taskId: tParId,
          token: claimT.token,
          outcome: "not_sent",
          baseHome: home,
        }),
        true
      );
      assert.equal(api.getProjectTaskBoard({ projectPath: pPar, baseHome: home }).tasks.find((x) => x.id === tParId).dispatch, undefined);
    }

    // 7g-2) B1-04 P0: Reviewer already at review_gate -> another window adds unfinished Tester prerequisite -> revokes review_gate and rejects stale signoff
    {
      const pGateDep = mkProj("b1-04-review-gate-dep");
      const cGd = charterApi.commitCharterWithTaskDag({
        projectPath: pGateDep,
        goal: "Review gate dependency invalidation",
        roles: [
          { id: "tester", title: "Tester", harness: "claude", sessionId: "t-gd", permission: "review" },
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-gd", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r-gd", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
        baseHome: home,
      });
      const bGdId = cGd.rawBoard.reviewLoop.builderTaskId;
      const rGdId = cGd.rawBoard.reviewLoop.reviewerTaskId;
      const tGdId = cGd.rawBoard.tasks.find((x) => x.role === "tester").id;
      const advB = charterApi.advanceSquadReviewLoop({
        projectPath: pGateDep,
        verdict: "submitted_for_review",
        summary: "Built feature",
        sourceHarness: "antigravity",
        sourceSessionId: "b-gd",
        cycleId: cGd.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: bGdId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pGateDep, baseHome: home }).version,
        baseHome: home,
      });
      assert.equal(advB.ok, true);
      const advR = charterApi.advanceSquadReviewLoop({
        projectPath: pGateDep,
        verdict: "approved",
        summary: "Looks good, ready for signoff",
        sourceHarness: "codex",
        sourceSessionId: "r-gd",
        cycleId: cGd.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: rGdId,
        expectedBoardVersion: api.getProjectTaskBoard({ projectPath: pGateDep, baseHome: home }).version,
        baseHome: home,
      });
      assert.equal(advR.ok, true);
      const staleGateCard = api.getProjectTaskBoard({ projectPath: pGateDep, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === rGdId);
      assert.equal(staleGateCard.status, "review_gate");
      // Another window adds unfinished Tester as prerequisite of Reviewer
      charterApi.saveProjectCollaborationCharter({
        projectPath: pGateDep,
        roles: [
          { id: "tester", title: "Tester", harness: "claude", sessionId: "t-gd", permission: "review" },
          { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-gd", permission: "review" },
          { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r-gd", permission: "review", dependsOn: ["builder", "tester"] },
        ],
        baseHome: home,
      });
      const afterGd = api.getProjectTaskBoard({ projectPath: pGateDep, baseHome: home });
      const rAfterGd = afterGd.tasks.find((x) => x.id === rGdId);
      assert.equal(rAfterGd.status, "proposed", "review_gate must be revoked when new unfinished prerequisite is added");
      assert.deepEqual(rAfterGd.dependsOn, [bGdId, tGdId]);
      assert.equal(afterGd.reviewLoop.phase, "awaiting_reviewer");
      // Stale signoff attempt using old cardVersion must fail
      const staleSign = api.updateProjectTaskStatus({
        projectPath: pGateDep,
        taskId: rGdId,
        status: "done",
        expectedStatus: "review_gate",
        expectedTaskVersion: staleGateCard.cardVersion,
        humanDecision: true,
        baseHome: home,
      });
      assert.equal(staleSign.ok, false, "stale release signoff must be rejected after prerequisite added");
    }

    // 7g-4) B1-04 R10-11: Pausing Round 2 Builder mid-execution and clicking Retry preserves Round 1 Reviewer rework feedback
    {
      const pPauseFb = mkProj("b1-04-pause-retry-feedback");
      const pfScope = { projectPath: pPauseFb, baseHome: home };
      await executeMcpTool("hub_squad_orchestrate", {
        operation: "summon",
        projectPath: pPauseFb,
        goal: "Pause retry feedback test",
        roles: [
          { id: "builder", title: "Builder", harness: "codex", permission: "workspace-write" },
          { id: "reviewer", title: "Reviewer", harness: "claude", permission: "review", dependsOn: ["builder"] },
        ],
        reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      });
      const seenPrompts = [];
      let bCalls = 0;
      let releasePausedRun = null;
      const pauseRunner = new ProjectWorkflow({
        authorize: () => "/fixture",
        execute: async (req) => {
          seenPrompts.push({ engine: req.engine, prompt: req.prompt });
          if (req.engine === "claude") {
            return { answer: "REQUEST CHANGES: fix exact bug Z" };
          }
          bCalls++;
          if (bCalls === 2) {
            return new Promise((_, reject) => {
              req.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
              releasePausedRun?.();
            });
          }
          return { answer: "Builder pass " + bCalls };
        },
      });
      t.after(() => pauseRunner.dispose());
      const pOpts = { enabled: ENGINES, identity: readDirectoryIdentity(pPauseFb), gateAll: true, maxReviewRounds: 2 };
      const stepP = (action) =>
        pauseRunner.decide(pfScope, api.getProjectTaskBoard({ ...pfScope, includeCardVersion: true }).version, action, pOpts);
      await stepP("start");
      await stepP("approve");
      await stepP("accept");
      await stepP("approve"); // Reviewer Round 1 rejects -> Round 2 waiting Builder approval
      assert.equal(api.getProjectTaskBoard(pfScope).reviewLoop.round, 2);
      const run2Started = new Promise((resolve) => { releasePausedRun = resolve; });
      const approve2Promise = stepP("approve");
      await run2Started;
      await stepP("pause");
      await approve2Promise;
      await stepP("retry");
      const retriedBuilderPrompt = seenPrompts.at(-1);
      assert.equal(retriedBuilderPrompt.engine, "codex");
      assert.match(retriedBuilderPrompt.prompt, /fix exact bug Z/, "Pause -> Retry on Round 2 Builder must retain rework feedback");
    }
  }
});

test("MH-CONVERGE-01 regressions: upstream replacement Tester guard, unbound first-dispatch role binding, rework vs subject revocation, deferred move journal, Codex slow Home compensation & VSIX static graph check", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const { ensureNoPendingSessionFileMoveTx, resolvePendingSessionMoveTxPath } = require("../../src/core/fileTreeSync");
  const { inspectVsixPackage, packageVsix } = require("../../scripts/package-vsix");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { DatabaseSync } = require("node:sqlite");
  const Module = require("node:module");

  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mhh-converge-01-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const origLoad = Module._load;
  let NexusMod;
  try {
    Module._load = function (req, parent, ...rest) {
      if (req === "vscode") return { workspace: { isTrusted: true }, window: {}, env: {} };
      return origLoad.call(this, req, parent, ...rest);
    };
    NexusMod = require("../../src/services/nexusDashboardPanel");
  } finally {
    Module._load = origLoad;
  }

  // 1) Upstream deliverable replacement A -> B blocks unversioned/stale Tester done while allowing unbound first-dispatch continuation & current B replay
  {
    const proj = fs.mkdtempSync(path.join(home, "conv-replace-"));
    const scope = { projectPath: proj, baseHome: home };
    const committed = charterApi.commitCharterWithTaskDag({
      ...scope,
      goal: "Converged replacement & unbound Tester",
      reviewLoop: { enabled: true, maxRounds: 3, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-1", permission: "review" },
        { id: "tester", title: "Tester", harness: "claude", permission: "review", dependsOn: ["builder"] },
        { id: "docs", title: "Docs", harness: "codex", sessionId: "d-1", permission: "review", dependsOn: ["builder"] },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r-1", permission: "review", dependsOn: ["builder"] },
      ],
    });
    const b0 = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(
      charterApi.advanceSquadReviewLoop({
        ...scope,
        fromRole: "builder",
        summary: "Deliverable A",
        artifactId: "art-A",
        cycleId: b0.reviewLoop.cycleId,
        round: 1,
        taskId: committed.rawBoard.reviewLoop.builderTaskId,
        expectedBoardVersion: b0.version,
      }).ok,
      true
    );

    const testerCardA = api.getProjectTaskBoard({ ...scope, includeCardVersion: true }).tasks.find((x) => x.role === "tester");
    let promptA = "";
    const dispA = await charterApi.executeValidatedStepDispatch({
      ...scope,
      charter: charterApi.getProjectCollaborationCharter(scope),
      taskId: testerCardA.id,
      expectedTaskVersion: testerCardA.cardVersion,
      requireTaskVersion: true,
      sendFn: async (req) => {
        promptA = req.prompt;
        return { ok: true, accepted: true, dispatched: true, sessionId: "claude-tester-bound", via: "extension" };
      },
    });
    assert.equal(dispA.ok, true);
    assert.equal(charterApi.getProjectCollaborationCharter(scope).roles.find((r) => r.id === "tester").sessionId, "claude-tester-bound");
    const verA = promptA.match(/expectedTaskVersion:\s*"([^"]+)"/)?.[1];
    assert.ok(verA);

    // Replace A -> B after Reviewer requests rework
    const bRevA = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(
      charterApi.advanceSquadReviewLoop({
        ...scope,
        fromRole: "reviewer",
        verdict: "request_changes",
        summary: "REQUEST CHANGES: replace A with B",
        cycleId: bRevA.reviewLoop.cycleId,
        round: 1,
        taskId: committed.rawBoard.reviewLoop.reviewerTaskId,
        expectedBoardVersion: bRevA.version,
      }).ok,
      true
    );
    const bBeforeB = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(
      charterApi.advanceSquadReviewLoop({
        ...scope,
        fromRole: "builder",
        summary: "Deliverable B",
        artifactId: "art-B",
        cycleId: bBeforeB.reviewLoop.cycleId,
        round: 2,
        taskId: committed.rawBoard.reviewLoop.builderTaskId,
        expectedBoardVersion: bBeforeB.version,
      }).ok,
      true
    );
    // Unversioned and stale-version Tester completions for A must both fail
    assert.equal(api.updateProjectTaskStatus({ ...scope, taskId: testerCardA.id, status: "done", resultSummary: "Tested A" }).ok, false);
    assert.equal(
      api.updateProjectTaskStatus({ ...scope, taskId: testerCardA.id, status: "done", expectedTaskVersion: verA, resultSummary: "Tested A" }).ok,
      false
    );

    // Re-dispatch Tester on B while sibling Docs completes concurrently -> verbatim prompt replay on B succeeds
    const testerCardB = api.getProjectTaskBoard({ ...scope, includeCardVersion: true }).tasks.find((x) => x.role === "tester");
    const docsCard = api.getProjectTaskBoard({ ...scope, includeCardVersion: true }).tasks.find((x) => x.role === "docs");
    let promptB = "";
    const dispB = await charterApi.executeValidatedStepDispatch({
      ...scope,
      charter: charterApi.getProjectCollaborationCharter(scope),
      taskId: testerCardB.id,
      expectedTaskVersion: testerCardB.cardVersion,
      requireTaskVersion: true,
      sendFn: async (req) => {
        promptB = req.prompt;
        assert.equal(
          api.updateProjectTaskStatus({
            ...scope,
            taskId: docsCard.id,
            status: "done",
            expectedTaskVersion: docsCard.cardVersion,
            resultSummary: "Docs ready",
          }).ok,
          true
        );
        return { ok: true, accepted: true, dispatched: true, sessionId: "claude-tester-bound", via: "extension" };
      },
    });
    assert.equal(dispB.ok, true);
    const verB = promptB.match(/expectedTaskVersion:\s*"([^"]+)"/)?.[1];
    assert.ok(verB && verB !== verA);
    assert.equal(
      api.updateProjectTaskStatus({ ...scope, taskId: testerCardB.id, status: "done", expectedTaskVersion: verB, resultSummary: "Verified B" }).ok,
      true
    );
  }

  // 2) Single-source REWORK vs RE-VERIFY projection & unaccepted CLI draft isolation from sharedBoard
  {
    const proj = fs.mkdtempSync(path.join(home, "conv-verdict-"));
    const scope = { projectPath: proj, baseHome: home };
    const doc = createRichDoc({ ...scope, artifactId: "spec-v", title: "Spec", sections: [{ id: "s1", heading: "H", content: "v1" }] });
    charterApi.commitCharterWithTaskDag({
      ...scope,
      goal: "Single-source verdict distinction",
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
      roles: [
        { id: "builder", title: "Builder", harness: "codex", sessionId: "b-v", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "r-v", permission: "review", dependsOn: ["builder"] },
      ],
    });
    let b = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(charterApi.advanceSquadReviewLoop({ ...scope, fromRole: "builder", summary: "v1", artifactId: doc.id, expectedBoardVersion: b.version }).ok, true);
    b = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(
      charterApi.advanceSquadReviewLoop({ ...scope, fromRole: "reviewer", verdict: "request_changes", summary: "REQUEST CHANGES: fix X", expectedBoardVersion: b.version }).ok,
      true
    );
    const reworkProj = NexusMod.projectTaskBoardForNexus(api.getProjectTaskBoard({ ...scope, includeCardVersion: true }));
    assert.equal(reworkProj.primaryBlocker?.kicker, "REWORK");

    b = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(charterApi.advanceSquadReviewLoop({ ...scope, fromRole: "builder", summary: "v2", artifactId: doc.id, expectedBoardVersion: b.version }).ok, true);
    b = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(
      charterApi.advanceSquadReviewLoop({ ...scope, fromRole: "reviewer", verdict: "approved", summary: "APPROVED_ONLY_FOR_V2", expectedBoardVersion: b.version }).ok,
      true
    );
    patchDocSection({ ...scope, artifactId: doc.id, sectionId: "s1", content: "v3-edited-after-approval" });
    const reverifyRaw = api.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const reverifyProj = NexusMod.projectTaskBoardForNexus(reverifyRaw);
    assert.equal(reverifyProj.primaryBlocker?.kicker, "RE-VERIFY");
    assert.equal(JSON.stringify(reverifyProj).includes("APPROVED_ONLY_FOR_V2"), false);
  }

  // 3) Malformed / schema-truncated move journal defers recovery without deleting journal and blocks new move
  {
    const moveHome = fs.mkdtempSync(path.join(home, "conv-move-"));
    const txFile = resolvePendingSessionMoveTxPath(moveHome);
    fs.mkdirSync(path.dirname(txFile), { recursive: true });
    fs.writeFileSync(txFile, "{}\n", "utf8");
    assert.throws(() => ensureNoPendingSessionFileMoveTx(moveHome), (err) => err.code === "PENDING_MOVE_RECOVERY_DEFERRED");
    assert.equal(fs.readFileSync(txFile, "utf8"), "{}\n");
  }

  // 4) Codex slow temporary Home preserves Hub->native alternating manual choice C; VSIX static graph rejects syntax/missing local import
  {
    const navHome = fs.mkdtempSync(path.join(home, "conv-nav-"));
    const cp = new CodexProvider({ baseHome: navHome });
    const sidA = "01a25b4e-0000-4000-8000-000000000111";
    const sidB = "01a25b4e-0000-4000-8000-000000000222";
    const sidC = "01a25b4e-0000-4000-8000-000000000333";
    const sessDir = path.join(navHome, ".codex/sessions/2026/12/16");
    fs.mkdirSync(sessDir, { recursive: true });
    const roll = path.join(sessDir, `rollout-2026-12-16T01-00-00-${sidA}.jsonl`);
    fs.writeFileSync(roll, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n");
    const db = new DatabaseSync(cp._stateDb);
    db.exec("CREATE TABLE active_chat_turns(thread_id TEXT,turn_id TEXT); CREATE TABLE threads(id TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);");
    db.prepare("INSERT INTO threads VALUES (?,?)").run(sidA, roll);
    const logPath = (cp._windowCodexLogPath = path.join(navHome, "Codex.log"));
    const appendLog = (s) => fs.appendFileSync(logPath, new Date().toISOString() + " [info] " + s + "\n");
    let focus = sidA;
    const applyFocus = (id) => {
      focus = id;
      appendLog("Handling URI path=" + (id ? "/local/" + id : "/"));
    };
    for (const id of [sidC, sidB, sidA]) {
      appendLog(`thread_stream_view_activity_changed conversationId=${id} active=true`);
    }
    applyFocus(sidA);
    const mockCodexBin = codexCliFixture(navHome, `
let tries = 0, buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let body = { id: msg.id, result: {} };
    if (msg.method === "thread/resume") {
      body = ++tries === 1 ? { id: msg.id, error: { message: "already has an active writer" } } : { id: msg.id, result: { thread: { id: ${JSON.stringify(sidA)} } } };
    } else if (msg.method === "turn/start") {
      acknowledgeTurn(msg, "turn-new");
      continue;
    }
    process.stdout.write(JSON.stringify(body) + "\\n");
  }
});
`);
    cp.resolveCliBinary = () => mockCodexBin;
    cp._sleep = async () => {};
    const mkRoute = (p) => ({ path: p, scheme: "vscode", authority: "openai.chatgpt", query: "windowId=1", with: ({ path: np }) => mkRoute(np) });
    const mockVs = {
      window: { state: { focused: true } },
      env: { uriScheme: "vscode", asExternalUri: async (u) => u, openExternal: async (uri) => { applyFocus(uri.path.split("/").pop()); return true; } },
      Uri: { parse: (u) => mkRoute(new URL(u).pathname) },
      extensions: { getExtension: () => ({ isActive: true, packageJSON: {} }) },
      commands: {
        getCommands: async () => ["vscode.open", "chatgpt.openSidebar"],
        executeCommand: async (cmd, uri) => {
          if (cmd === "vscode.open" && uri.path === "/") {
            setTimeout(() => cp.launchInExtension(mockVs, { sessionId: sidB }), 5);
            await new Promise((r) => setTimeout(r, 230));
            applyFocus(sidC);
            await new Promise((r) => setTimeout(r, 60));
            applyFocus("");
          } else if (cmd === "vscode.open" && String(uri?.path || "").startsWith("/local/")) {
            applyFocus(uri.path.split("/").pop());
          }
          return true;
        },
      },
    };
    try {
      const res = await cp.sendPromptInExtension(mockVs, {
        projectPath: navHome,
        sessionId: sidA,
        sideChatHandoff: true,
        prompt: "converged home test",
        deadline: Date.now() + 2000,
      });
      assert.equal(res.accepted, true);
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(focus, sidC, "Hub B followed by newer native C during slow Home must preserve C");
      assert.equal(cp.detectFocusedSession().sessionId, sidC);
    } finally {
      db.close();
      await disposeCliFixture(cp);
    }

    // VSIX static entrypoint & dependency check
    const candidateRoot = path.resolve(__dirname, "..", "..");
    const dist = fs.mkdtempSync(path.join(home, "conv-vsix-"));
    const basePkg = JSON.parse(fs.readFileSync(path.join(candidateRoot, "package.json"), "utf8"));
    const goodVsix = packageVsix({ rootDir: candidateRoot, distDir: dist, skipTests: true, prune: false, quiet: true }).outFile;
    assert.equal(inspectVsixPackage(goodVsix).valid, true);
    const badMainVsix = path.join(dist, "bad-main.vsix");
    assert.throws(
      () =>
        packageVsix({
          rootDir: candidateRoot,
          distDir: dist,
          outFile: badMainVsix,
          pkg: { ...basePkg, main: "" },
          skipTests: true,
          prune: false,
          quiet: true,
        }),
      /VSIX verification failed/
    );
  }
});

test("MH-CONVERGE-02: Codex sameThread/roundtrip navigation compensation, unified applyReviewLoopTransition, and Builder status/human entry convergence", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const charterApi = require("../../src/core/collaborationCharter");
  const {
    applyReviewLoopTransition,
    getProjectTaskBoard,
    updateProjectTaskStatus,
  } = require("../../src/core/taskBoard");

  // 1. Codex 导航回归：sameThread / manualBA / manualAA / manualBexplicitHome / nativeA / nativeBA
  const navCases = [
    ["sameThread", "A"],
    ["manualBA", "A"],
    ["manualAA", "A"],
    ["manualBexplicitHome", "Home"],
    ["nativeA", "A"],
    ["nativeBA", "A"],
  ];
  for (const [sc, expectedTarget] of navCases) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `mhh-c2-nav-${sc}-`));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const sidA = "11111111-1111-4111-8111-111111111111";
    const sidB = "22222222-2222-4222-8222-222222222222";
    const sidTag = (id) => (id === sidA ? "A" : id === sidB ? "B" : "Home");
    const cp = new CodexProvider({ baseHome: home });
    const sessDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
    fs.mkdirSync(sessDir, { recursive: true });
    const roll = path.join(sessDir, `rollout-2026-12-16T01-00-00-${sidA}.jsonl`);
    fs.writeFileSync(roll, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }) + "\n");
    cp._stateDb = path.join(home, "state_5.sqlite");
    const db = new DatabaseSync(cp._stateDb);
    db.exec("CREATE TABLE active_chat_turns(thread_id TEXT,turn_id TEXT); CREATE TABLE threads(id TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);");
    db.prepare("INSERT INTO threads VALUES (?,?)").run(sidA, roll);
    const logFile = (cp._windowCodexLogPath = path.join(home, "Codex.log"));
    let logSeq = 1;
    let focus = sidA;
    const writeLog = (msg) => {
      const ts = new Date(Date.now() + logSeq++).toISOString();
      fs.appendFileSync(logFile, `${ts} [info] ${msg}\n`);
    };
    const apply = (id) => {
      focus = id;
      writeLog("Handling URI path=" + (id ? `/local/${id}` : "/"));
    };
    for (const id of [sidB, sidA]) {
      writeLog(`thread_stream_view_activity_changed conversationId=${id} active=true`);
    }
    apply(sidA);
    let turnStarts = 0;
    let turnTarget = "";
    const mockCodexBin = codexCliFixture(home, `
const fs = require("node:fs");
let tries = 0, buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let body = { id: msg.id, result: {} };
    if (msg.method === "thread/resume") {
      body = ++tries === 1 ? { id: msg.id, error: { message: "already has an active writer" } } : { id: msg.id, result: { thread: { id: msg.params.threadId } } };
    } else if (msg.method === "turn/start") {
      fs.appendFileSync(${JSON.stringify(path.join(home, "turns.log"))}, msg.params.threadId + "\\n");
      acknowledgeTurn(msg, "t1");
      continue;
    }
    process.stdout.write(JSON.stringify(body) + "\\n");
  }
});`);
    cp.resolveCliBinary = () => mockCodexBin;
    cp._sleep = async () => {};
    const mkRoute = (p) => ({ path: p, scheme: "vscode", authority: "openai.chatgpt", query: "windowId=1", with: ({ path: np }) => mkRoute(np) });
    const mockVs = {
      window: { state: { focused: true } },
      env: { uriScheme: "vscode", asExternalUri: async (u) => u, openExternal: async (uri) => { apply(uri.path.startsWith("/local/") ? uri.path.slice(7) : ""); return true; } },
      Uri: { parse: (u) => mkRoute(new URL(u).pathname) },
      extensions: { getExtension: () => ({ isActive: true, packageJSON: {} }) },
      commands: {
        getCommands: async () => ["vscode.open", "chatgpt.openSidebar"],
        executeCommand: async (cmd, uri) => {
          if (cmd === "vscode.open" && uri.path === "/") {
            if (sc === "sameThread") {
              setTimeout(() => cp.launchInExtension(mockVs, { sessionId: sidA }), 5);
              await new Promise((r) => setTimeout(r, 260));
            } else if (sc === "manualBA" || sc === "manualAA" || sc === "manualBexplicitHome") {
              setTimeout(() => cp.launchInExtension(mockVs, { sessionId: sc === "manualAA" ? sidA : sidB }), 5);
              await new Promise((r) => setTimeout(r, 180));
              apply(sc === "manualBexplicitHome" ? "" : sidA);
              await new Promise((r) => setTimeout(r, 80));
            } else if (sc === "nativeA") {
              await new Promise((r) => setTimeout(r, 90));
              apply(sidA);
              await new Promise((r) => setTimeout(r, 120));
            } else if (sc === "nativeBA") {
              await new Promise((r) => setTimeout(r, 20));
              apply(sidB);
              await new Promise((r) => setTimeout(r, 120));
              apply(sidA);
              await new Promise((r) => setTimeout(r, 80));
            }
            apply("");
          } else if (cmd === "vscode.open" && String(uri?.path || "").startsWith("/local/")) {
            apply(uri.path.slice(7));
          }
          return true;
        },
      },
    };
    try {
      const res = await cp.sendPromptInExtension(mockVs, {
        projectPath: home,
        sessionId: sidA,
        sideChatHandoff: true,
        prompt: `c2-${sc}`,
        deadline: Date.now() + 3000,
      });
      assert.equal(res.accepted, true, `${sc}: handoff accepted`);
      await new Promise((r) => setTimeout(r, 120));
      const turns = fs.readFileSync(path.join(home, "turns.log"), "utf8").trim().split("\n").filter(Boolean);
      turnStarts = turns.length;
      turnTarget = turns[0] || "";
      assert.equal(turnStarts, 1, `${sc}: exact single turn/start`);
      assert.equal(turnTarget, sidA, `${sc}: turn targeted A`);
      assert.equal(sidTag(focus), expectedTarget, `${sc}: final focus should be ${expectedTarget}`);
      assert.equal(sidTag(cp.detectFocusedSession().sessionId), expectedTarget, `${sc}: detected focus should be ${expectedTarget}`);
    } finally {
      db.close();
      await disposeCliFixture(cp);
    }
  }

  // 2. applyReviewLoopTransition 纯规则全事件覆盖（含 CLI 未确认反馈隔离、熔断单写与时间戳清理）
  {
    const baseLoop = {
      enabled: true,
      cycleId: "cycle-u1",
      round: 1,
      maxRounds: 2,
      phase: "awaiting_builder",
      builderTaskId: "b1",
      reviewerTaskId: "r1",
      history: [],
      updatedAt: 100,
    };
    const s1 = applyReviewLoopTransition(baseLoop, "builder_submitted", {
      incrementDeliverySeq: true,
      summary: "Build ready",
      artifactId: "doc-1",
      historyEntry: { round: 1, actor: "builder", action: "submit", at: 200 },
      now: 200,
    });
    assert.equal(s1.phase, "awaiting_reviewer");
    assert.equal(s1.deliverySeq, 1);
    assert.equal(s1.releasedAt, undefined);
    assert.equal(s1.circuitBrokenAt, undefined);
    assert.equal(s1.updatedAt, 200);

    const s2 = applyReviewLoopTransition(s1, "request_changes", {
      nextRound: 2,
      summary: "Fix edge case",
      historyEntry: { round: 1, actor: "reviewer", verdict: "request_changes", at: 300 },
      now: 300,
    });
    assert.equal(s2.phase, "awaiting_builder");
    assert.equal(s2.round, 2);
    assert.equal(s2.lastVerdict, "request_changes");
    assert.equal(s2.lastReviewFeedback, "Fix edge case");

    // CLI 未经人工确认的熔断：单次写入即设 circuit_broken + lastFeedbackUnaccepted，绝不把临时意见写成已接受历史
    const s3 = applyReviewLoopTransition(s2, "circuit_break", {
      round: 2,
      summary: "Raw CLI draft rejection",
      unaccepted: true,
      now: 400,
    });
    assert.equal(s3.phase, "circuit_broken");
    assert.equal(s3.circuitBrokenAt, 400);
    assert.equal(s3.lastFeedbackUnaccepted, true);
    assert.equal(s3.history.length, s2.history.length);

    // 人工退回重审 -> 待签 -> 人签放行 -> 人工重开
    const s4 = applyReviewLoopTransition(s3, "await_re_review", { round: 2, revokeApprovalFeedback: true, now: 500 });
    assert.equal(s4.phase, "awaiting_reviewer");
    assert.equal(s4.circuitBrokenAt, undefined);
    const s5 = applyReviewLoopTransition(s4, "await_release_gate", {
      round: 2,
      summary: "Approved",
      historyEntry: { round: 2, actor: "reviewer", verdict: "approved", at: 600 },
      now: 600,
    });
    assert.equal(s5.phase, "awaiting_release_gate");
    assert.equal(s5.releasedAt, undefined);
    const s6 = applyReviewLoopTransition(s5, "human_release", { now: 700 });
    assert.equal(s6.phase, "released");
    assert.equal(s6.releasedAt, 700);
    const s7 = applyReviewLoopTransition(s6, "human_reopen_builder", {
      revokedEntry: { round: 2, summary: "Build ready", artifactId: "doc-1", revokedAt: 800 },
      now: 800,
    });
    assert.equal(s7.phase, "awaiting_builder");
    assert.equal(s7.releasedAt, undefined);
    assert.equal(s7.lastReviewFeedback, "");
    assert.equal(s7.lastVerdict, "revoked_by_change");
  }

  // 3. 普通状态 API / 人工 Mark done 提交 Builder 交付后，闭环统一进入 awaiting_reviewer（Reviewer 可直接评审无 INVALID_LOOP_PHASE）
  for (const mode of ["task-status", "human"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `mhh-c2-entry-${mode}-`));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const projectPath = path.join(home, "proj");
    fs.mkdirSync(projectPath, { recursive: true });
    const roles = [
      { id: "builder", title: "Builder", harness: "codex", sessionId: "b-sid", permission: "review", checkpointRequired: false },
      { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "r-sid", permission: "review", checkpointRequired: true, dependsOn: ["builder"] },
    ];
    const charter = charterApi.saveProjectCollaborationCharter({
      projectPath,
      baseHome: home,
      roles,
      reviewLoop: { enabled: true, maxRounds: 2 },
    });
    const tasks = charterApi.instantiateCharterTasks({ charter, goal: "Verify entry convergence" });
    const committed = charterApi.commitCharterWithTaskDag({
      projectPath,
      baseHome: home,
      goal: "Verify entry convergence",
      roles,
      tasks,
      reviewLoop: { enabled: true, maxRounds: 2, builderTaskId: tasks[0].id, reviewerTaskId: tasks[1].id },
      replaceExisting: true,
      enabledHarnesses: ["codex", "claude"],
    });
    const b0 = committed.board.tasks.find((x) => x.role === "builder");
    const r0 = committed.board.tasks.find((x) => x.role === "reviewer");
    if (mode === "task-status") {
      const up = updateProjectTaskStatus({
        projectPath,
        baseHome: home,
        taskId: b0.id,
        expectedStatus: b0.status,
        expectedTaskVersion: b0.cardVersion,
        status: "done",
        resultSummary: "Implemented cleanly",
      });
      assert.equal(up.ok, true);
    } else {
      const mid = updateProjectTaskStatus({
        projectPath,
        baseHome: home,
        taskId: b0.id,
        expectedStatus: b0.status,
        expectedTaskVersion: b0.cardVersion,
        status: "in_progress",
        resultSummary: "Implemented cleanly",
      });
      assert.equal(mid.ok, true);
      const bMid = getProjectTaskBoard({ projectPath, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === b0.id);
      const done = updateProjectTaskStatus({
        projectPath,
        baseHome: home,
        taskId: b0.id,
        expectedStatus: bMid.status,
        expectedTaskVersion: bMid.cardVersion,
        status: "done",
        humanDecision: true,
      });
      assert.equal(done.ok, true);
    }
    const boardAfterBuilder = getProjectTaskBoard({ projectPath, baseHome: home });
    assert.equal(boardAfterBuilder.reviewLoop.phase, "awaiting_reviewer", `${mode}: must enter awaiting_reviewer`);
    const revRes = charterApi.advanceSquadReviewLoop({
      projectPath,
      baseHome: home,
      actor: "reviewer",
      verdict: "approved",
      summary: "All verified",
      cycleId: boardAfterBuilder.reviewLoop.cycleId,
      round: boardAfterBuilder.reviewLoop.round,
      taskId: r0.id,
      expectedBoardVersion: boardAfterBuilder.version,
      sourceHarness: "claude",
      sourceSessionId: "r-sid",
    });
    assert.equal(revRes.ok, true, `${mode}: reviewer approval must succeed without INVALID_LOOP_PHASE`);
    assert.equal(revRes.board.reviewLoop.phase, "awaiting_release_gate");
  }
});

test("MH-REFINE-01: reverse-order [C,B,A] & diamond dependency invalidation, single-read R7/current subject check, and non-retryable upstreamSuperseded receipt transaction", (t) => {
  const { createHash } = require("node:crypto");
  const { createRichDoc, patchDocSection } = require("../../src/core/studioArtifacts");
  const charterApi = require("../../src/core/collaborationCharter");
  const tb = require("../../src/core/taskBoard");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");

  // 1. 存储逆序 [Y, X, C, D, B, A] 与顺排 [A, B, D, C, X, Y] 在上游换件和 Studio 制品修改时结果完全一致，且不触碰未变化分支
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine-order-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const buildState = (reverseOrder, tag = reverseOrder ? "rev" : "fwd") => {
      const p = path.join(home, tag);
      fs.mkdirSync(p, { recursive: true });
      const bucket = resolveProjectBucketDir(p, "", home);
      const docA = createRichDoc({
        projectPath: p,
        baseHome: home,
        artifactId: "doc-a",
        title: "Spec A",
        sections: [{ id: "s1", heading: "H", content: "v1" }],
      });
      const mkDone = (id, deps, summary, artifactId = "") => {
        const base = {
          id,
          title: `Task ${id}`,
          description: "",
          goal: "Order test",
          assignee: "codex",
          status: "done",
          dependsOn: deps,
          checkpointRequired: false,
          permission: "review",
          artifactId,
          resultSummary: summary,
          updatedAt: 100,
        };
        base.approvedSubject = tb.computeTaskApprovalSubject(base, bucket);
        return base;
      };
      const A = mkDone("A", [], "A-v1", docA.id);
      const B = mkDone("B", ["A"], "B-from-v1");
      const D = mkDone("D", ["A"], "D-from-v1");
      const C = mkDone("C", ["B", "D"], "C-joined-v1");
      const X = mkDone("X", [], "X-independent");
      const Y = mkDone("Y", ["X"], "Y-independent");
      const all = [A, B, D, C, X, Y];
      for (const item of [B, D, C, Y]) {
        item.upstreamSubject = tb.computeTaskUpstreamSubject(all, item, bucket);
      }
      const E = {
        id: "E",
        title: "Task E",
        description: "",
        goal: "Order test",
        assignee: "claude",
        status: "proposed",
        dependsOn: ["C"],
        checkpointRequired: false,
        permission: "review",
        artifactId: "",
        resultSummary: "",
        dispatch: {
          token: "tok-e",
          phase: "unknown",
          state: "uncertain",
          upstreamSubject: tb.computeTaskUpstreamSubject(all, { dependsOn: ["C"] }, bucket),
        },
        updatedAt: 100,
      };
      const ordered = reverseOrder ? [E, Y, X, C, D, B, A] : [A, B, D, C, E, X, Y];
      return { projectPath: p, bucket, docA, tasks: ordered };
    };

    const fwd = buildState(false);
    const rev = buildState(true);

    // 上游未发生任何实质变化时，不粗暴撤回已验证的下游分支
    tb.invalidateDependentsOnUpstreamChange(rev.tasks, ["A"], rev.bucket, 200, "upstream_changed");
    assert.equal(rev.tasks.find((x) => x.id === "B").status, "done");
    assert.equal(rev.tasks.find((x) => x.id === "C").status, "done");

    // A 产出换件后，顺排与逆序 [E,Y,X,C,D,B,A] 均须把 B、D、C 级联退回 proposed，E 标记待重审，且 X、Y 保持 done
    for (const side of [fwd, rev]) {
      const a = side.tasks.find((x) => x.id === "A");
      a.resultSummary = "A-v2";
      a.approvedSubject = tb.computeTaskApprovalSubject(a, side.bucket);
      tb.invalidateDependentsOnUpstreamChange(side.tasks, ["A"], side.bucket, 300, "upstream_changed");
    }
    const summarize = (arr) =>
      Object.fromEntries(
        ["A", "B", "D", "C", "E", "X", "Y"].map((id) => {
          const item = arr.find((x) => x.id === id);
          return [id, { status: item.status, reapproval: Boolean(item.reapprovalRequired), hasDispatch: Boolean(item.dispatch) }];
        })
      );
    assert.deepEqual(summarize(rev.tasks), summarize(fwd.tasks), "reverse storage order must match forward order");
    assert.equal(rev.tasks.find((x) => x.id === "C").status, "proposed", "indirect join C must be demoted even when stored before B and D");
    assert.equal(rev.tasks.find((x) => x.id === "E").reapprovalRequired, true);
    assert.equal(rev.tasks.find((x) => x.id === "E").dispatch.token, "tok-e");
    assert.equal(rev.tasks.find((x) => x.id === "X").status, "done");
    assert.equal(rev.tasks.find((x) => x.id === "Y").status, "done");

    // 磁盘逆序存储 [C, B, A] 下直接修改 Studio 制品，读取时单趟拓扑对账同样将 A、B、C 全部撤回
    const diskRev = buildState(true, "disk-rev");
    tb._writeTaskState(diskRev.projectPath, "", { goal: "Order test", tasks: diskRev.tasks }, home);
    patchDocSection({ projectPath: diskRev.projectPath, baseHome: home, artifactId: diskRev.docA.id, sectionId: "s1", content: "v2-mutated" });
    const reconciled = tb.getProjectTaskBoard({ projectPath: diskRev.projectPath, baseHome: home });
    for (const id of ["A", "B", "D", "C"]) {
      assert.equal(reconciled.tasks.find((x) => x.id === id).status, "proposed", `disk reverse-order ${id} must demote on artifact edit`);
    }
    assert.equal(reconciled.tasks.find((x) => x.id === "Y").status, "done");
  }

  // 2. matchesTaskApprovalSubject 单次读盘同时覆盖当前六元组与旧 R7 七元组签名
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine-subj-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const bucket = resolveProjectBucketDir(p, "", home);
    const doc = createRichDoc({
      projectPath: p,
      baseHome: home,
      artifactId: "doc-r7",
      title: "R7",
      sections: [{ id: "s", heading: "H", content: "body" }],
    });
    const task = {
      title: "Review Spec",
      description: "Desc",
      goal: "Goal",
      artifactId: doc.id,
      permission: "review",
      dependsOn: ["u1"],
    };
    const digest = tb.resolveTaskArtifactContentDigest(doc.id, bucket);
    const legacyR7 = createHash("sha256")
      .update(JSON.stringify(["Review Spec", "Desc", "Goal", doc.id, digest, "review", ["u1"]]))
      .digest("hex")
      .slice(0, 24);
    const metaPath = path.join(bucket.studioDir, `${doc.id}.json`);
    const origReadFileSync = fs.readFileSync;
    let metaReads = 0;
    fs.readFileSync = function (filePath, ...rest) {
      if (String(filePath) === metaPath) metaReads++;
      return origReadFileSync.call(this, filePath, ...rest);
    };
    try {
      assert.equal(tb.matchesTaskApprovalSubject(task, legacyR7, bucket), true);
      assert.equal(metaReads, 1, "legacy R7 fallback must reuse the single artifact digest read");
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    patchDocSection({ projectPath: p, baseHome: home, artifactId: doc.id, sectionId: "s", content: "tampered" });
    assert.equal(tb.matchesTaskApprovalSubject(task, legacyR7, bucket), false);
  }

  // 3. 在途派单期间上游换件（upstreamSuperseded）后收到 sent 回执：走双文件崩溃恢复事务同步角色会话并结清旧预留，卡停 proposed/reapprovalRequired 且拒收旧回报
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine-superseded-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const committed = charterApi.commitCharterWithTaskDag({
      projectPath: p,
      baseHome: home,
      goal: "In-flight upstream superseded",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b-1", permission: "review" },
        { id: "tester", title: "Tester", harness: "claude", permission: "review", dependsOn: ["builder"] },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r-1", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const b0 = committed.rawBoard.tasks.find((x) => x.role === "builder");
    const t0 = committed.rawBoard.tasks.find((x) => x.role === "tester");
    assert.equal(
      tb.updateProjectTaskStatus({
        projectPath: p,
        baseHome: home,
        taskId: b0.id,
        expectedStatus: b0.status,
        expectedTaskVersion: committed.tasks.find((x) => x.id === b0.id).cardVersion,
        status: "done",
        resultSummary: "Deliverable v1",
      }).ok,
      true
    );
    const tBefore = tb.getProjectTaskBoard({ projectPath: p, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === t0.id);
    const claimed = tb.claimProjectTaskDispatch({
      projectPath: p,
      baseHome: home,
      taskId: t0.id,
      expectedTaskVersion: tBefore.cardVersion,
    });
    assert.equal(claimed.ok, true);

    // Tester 消息尚在途中时，Builder 更新了上游交付物为 v2
    const bDoneV1 = tb.getProjectTaskBoard({ projectPath: p, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === b0.id);
    assert.equal(
      tb.updateProjectTaskStatus({
        projectPath: p,
        baseHome: home,
        taskId: b0.id,
        expectedStatus: "done",
        expectedTaskVersion: bDoneV1.cardVersion,
        status: "done",
        resultSummary: "Deliverable v2",
      }).ok,
      true
    );

    // 新上游 v2 已就绪且旧件 v1 确认送达：同一事务结清旧预留并续绑真实会话，卡停 proposed / reapprovalRequired 且无旧执行授权
    const settled = tb.settleProjectTaskDelivery({
      projectPath: p,
      baseHome: home,
      roleId: "tester",
      taskId: t0.id,
      token: claimed.token,
      outcome: "sent",
      sessionId: "claude-tester-live",
    });
    assert.equal(settled.settled, true);
    const bucket = resolveProjectBucketDir(p, "", home);
    assert.equal(fs.existsSync(path.join(bucket.dir, "squad-commit.pending.json")), false);
    assert.equal(
      charterApi.getProjectCollaborationCharter({ projectPath: p, baseHome: home }).roles.find((r) => r.id === "tester").sessionId,
      "claude-tester-live"
    );
    const tAfter = tb.getProjectTaskBoard({ projectPath: p, baseHome: home, includeCardVersion: true }).tasks.find((x) => x.id === t0.id);
    assert.equal(tAfter.status, "proposed");
    assert.equal(tAfter.targetSessionId, "claude-tester-live");
    assert.equal(tAfter.reapprovalRequired, true);
    assert.equal(tAfter.dispatch, undefined, "superseded receipt with ready upstream B must clear stale dispatch reservation");
    assert.equal(tAfter.promptTaskGrant, undefined);

    // 旧提示版本回报必须被拒收，不能直接签过新版本
    const staleComplete = tb.updateProjectTaskStatus({
      projectPath: p,
      baseHome: home,
      taskId: t0.id,
      expectedTaskVersion: claimed.promptTaskVersion,
      status: "done",
      resultSummary: "Checked v1",
    });
    assert.equal(staleComplete.ok, false);
  }
});

test("MH-REFINE-02: blocked->ready single confirmation, fallback receipt isolation/multi-entry, R7 noop & workflow root reset, and verdict alias guard", async (t) => {
  const { createHash } = require("node:crypto");
  const charterApi = require("../../src/core/collaborationCharter");
  const tb = require("../../src/core/taskBoard");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");

  // 1. 缺前置时保留 unknown，新上游就绪后一次确认结清并拒收旧回报；故障降级不污染同伴卡，多条备用回执与旧 v1 格式均可恢复
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine02-deliv-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const scope = { projectPath: p, baseHome: home };
    const bucket = resolveProjectBucketDir(p, "", home);
    const commit = charterApi.commitCharterWithTaskDag({
      ...scope,
      goal: "Delivery end-state",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b1", permission: "review" },
        { id: "tester", title: "Tester", harness: "claude", permission: "review", dependsOn: ["builder"] },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r1", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const board = () => tb.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const byRole = (r) => board().tasks.find((x) => x.role === r);
    const submitA = charterApi.advanceSquadReviewLoop({
      ...scope,
      verdict: "submitted_for_review",
      summary: "Ready A",
      sourceHarness: "antigravity",
      sourceSessionId: "b1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: byRole("builder").id,
      expectedBoardVersion: board().version,
      reserveDispatch: true,
    });
    assert.equal(submitA.ok, true);
    const claimT = tb.claimProjectTaskDispatch({ ...scope, taskId: byRole("tester").id, expectedTaskVersion: byRole("tester").cardVersion });
    assert.equal(claimT.ok, true);
    // 前置回滚（缺前置）时收到 sent -> 保留 unknown + deliveredWhileBlocked 并同步绑定会话
    charterApi.finalizeSquadReviewLoopDelivery({ ...scope, taskId: byRole("reviewer").id, token: submitA.dispatchToken, outcome: "not_sent" });
    assert.equal(tb.finishProjectTaskDispatch({ ...scope, taskId: byRole("tester").id, token: claimT.token, outcome: "sent", sessionId: "T-live" }), true);
    assert.equal(byRole("tester").dispatch?.phase, "unknown");
    assert.equal(byRole("tester").targetSessionId, "T-live");
    // Builder 交付 B 后，用户一次确认 sent 即可结清旧预留且卡停 proposed/reapprovalRequired
    const submitB = charterApi.advanceSquadReviewLoop({
      ...scope,
      verdict: "submitted_for_review",
      summary: "Ready B",
      sourceHarness: "antigravity",
      sourceSessionId: "b1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: byRole("builder").id,
      expectedBoardVersion: board().version,
      reserveDispatch: true,
    });
    assert.equal(submitB.ok, true);
    assert.equal(tb.finishProjectTaskDispatch({ ...scope, taskId: byRole("tester").id, token: claimT.token, outcome: "sent" }), true);
    assert.equal(byRole("tester").dispatch, undefined);
    assert.equal(byRole("tester").status, "proposed");
    assert.equal(byRole("tester").reapprovalRequired, true);
    assert.equal(
      tb.updateProjectTaskStatus({ ...scope, taskId: byRole("tester").id, status: "done", resultSummary: "old A", expectedTaskVersion: claimT.promptTaskVersion }).ok,
      false
    );

    // 兼容旧版 v1 单条 fallback 文件与多条并发 fallback 合并恢复（含恢复中再次 EIO 不丢失）
    const extra1 = tb.upsertProjectTask({ ...scope, task: { id: "fb-1", title: "FB 1", assignee: "codex" } });
    const extra2 = tb.upsertProjectTask({ ...scope, task: { id: "fb-2", title: "FB 2", assignee: "codex" } });
    assert.equal(extra1.ok && extra2.ok, true);
    const getT = (id) => board().tasks.find((x) => x.id === id);
    const c1 = tb.claimProjectTaskDispatch({ ...scope, taskId: "fb-1", expectedTaskVersion: getT("fb-1").cardVersion });
    const c2 = tb.claimProjectTaskDispatch({ ...scope, taskId: "fb-2", expectedTaskVersion: getT("fb-2").cardVersion });
    assert.equal(c1.ok && c2.ok, true);
    const fallbackFile = path.join(bucket.dir, "squad-receipt-fallback.json");
    fs.writeFileSync(fallbackFile, JSON.stringify({ version: 1, taskId: "fb-1", token: c1.token, sessionId: "S-1", updatedAt: Date.now() }));
    const origRename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (path.dirname(dst) === bucket.dir && path.basename(dst) === "tasks.json") {
        throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(() => tb.finishProjectTaskDispatch({ ...scope, taskId: "fb-2", token: c2.token, outcome: "uncertain", sessionId: "S-2" }), /EIO/);
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(getT("fb-1").dispatch?.sessionId, "S-1");
    assert.equal(getT("fb-1").dispatch?.phase, "uncertain");
    assert.equal(getT("fb-2").dispatch?.sessionId, "S-2");
    assert.equal(getT("fb-2").dispatch?.phase, "uncertain");
    assert.equal(fs.existsSync(fallbackFile), false);
  }

  // 2. R7 七元组旧签名 no-op upsert 不误撤批；A->B->C 待签时 A 换件将工作流切回失效根节点 A 并清草稿/陈旧引擎，且不触碰无关分支 Z
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine02-appr-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const scope = { projectPath: p, baseHome: home };
    const bucket = resolveProjectBucketDir(p, "", home);
    fs.mkdirSync(bucket.studioDir, { recursive: true });
    const metaFile = path.join(bucket.studioDir, "doc1.json");
    const exportFile = path.join(p, "doc1.txt");
    fs.writeFileSync(metaFile, JSON.stringify({ title: "V1", exportPath: exportFile }));
    fs.writeFileSync(exportFile, "v1-bytes");
    tb.proposeGoalTaskDag({
      ...scope,
      goal: "Chain",
      tasks: [
        { id: "C", title: "C", assignee: "claude", role: "reviewer", dependsOn: ["B"] },
        { id: "B", title: "B", assignee: "codex", dependsOn: ["A"] },
        { id: "A", title: "A", assignee: "codex", artifactId: "doc1" },
        { id: "Z", title: "Z", assignee: "codex" },
      ],
    });
    // 先验证 R7 旧签名 no-op upsert
    assert.equal(tb.updateProjectTaskStatus({ ...scope, taskId: "Z", status: "done", resultSummary: "Z ok" }).ok, true);
    const rawDisk = JSON.parse(fs.readFileSync(bucket.tasksFile, "utf8"));
    const zDisk = rawDisk.tasks.find((x) => x.id === "Z");
    zDisk.approvedSubject = createHash("sha256")
      .update(JSON.stringify([zDisk.title, zDisk.description || "", zDisk.goal || "", "", "", zDisk.permission || "review", []]))
      .digest("hex")
      .slice(0, 24);
    fs.writeFileSync(bucket.tasksFile, JSON.stringify(rawDisk));
    assert.equal(tb.upsertProjectTask({ ...scope, task: { id: "Z", title: "Z" } }).ok, true);
    assert.equal(tb.getProjectTaskBoard(scope).tasks.find((x) => x.id === "Z").status, "done");

    // 启动工作流到 C 待签（同时模拟陈旧 manualEngine），然后篡改 A 制品字节
    const wf = new ProjectWorkflow({ authorize: () => "/stub", execute: async () => ({ answer: "ok" }) });
    const id = readDirectoryIdentity(p);
    await wf.decide(scope, tb.getProjectTaskBoard({ ...scope, includeCardVersion: true }).version, "start", {
      enabled: ["codex", "claude"],
      identity: id,
    });
    const beforeBoard = JSON.parse(fs.readFileSync(bucket.tasksFile, "utf8"));
    assert.equal(beforeBoard.workflow.phase, "review");
    assert.equal(beforeBoard.workflow.taskId, "C");
    beforeBoard.workflow.manualEngine = "claude";
    fs.writeFileSync(bucket.tasksFile, JSON.stringify(beforeBoard));
    fs.writeFileSync(exportFile, "v2-bytes");
    const afterBoard = tb.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    assert.equal(afterBoard.workflow.phase, "approval");
    assert.equal(afterBoard.workflow.taskId, "A");
    assert.equal(afterBoard.workflow.engine, "codex");
    assert.equal(afterBoard.workflow.pendingResult, undefined);
    assert.equal(afterBoard.workflow.manualEngine, undefined);
    assert.equal(afterBoard.tasks.find((x) => x.id === "Z").status, "done");
  }

  // 3. 结论别名 approve / pass / " PASS " 含阻断摘要必须拒绝且不写板，正常摘要仍放行到 awaiting_release_gate
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine02-verdict-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const scope = { projectPath: p, baseHome: home };
    const commit = charterApi.commitCharterWithTaskDag({
      ...scope,
      goal: "Verdict aliases",
      roles: [
        { id: "builder", title: "Builder", harness: "codex", sessionId: "b1", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "claude", sessionId: "r1", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const board = () => tb.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const bTask = board().tasks.find((x) => x.role === "builder");
    const rTask = board().tasks.find((x) => x.role === "reviewer");
    const sub = charterApi.advanceSquadReviewLoop({
      ...scope,
      fromRole: "builder",
      sourceHarness: "codex",
      sourceSessionId: "b1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: bTask.id,
      expectedBoardVersion: board().version,
      summary: "Build ready",
    });
    assert.equal(sub.ok, true);
    const vBefore = board().version;
    for (const alias of ["approve", "pass", " PASS "]) {
      const rej = charterApi.advanceSquadReviewLoop({
        ...scope,
        fromRole: "reviewer",
        sourceHarness: "claude",
        sourceSessionId: "r1",
        cycleId: commit.rawBoard.reviewLoop.cycleId,
        round: 1,
        taskId: rTask.id,
        expectedBoardVersion: vBefore,
        verdict: alias,
        summary: "10 unresolved issues.",
      });
      assert.equal(rej.ok, false);
      assert.equal(rej.code, "BLOCKING_SUMMARY_CONFLICT");
      assert.equal(board().version, vBefore);
    }
    const okRes = charterApi.advanceSquadReviewLoop({
      ...scope,
      fromRole: "reviewer",
      sourceHarness: "claude",
      sourceSessionId: "r1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: rTask.id,
      expectedBoardVersion: vBefore,
      verdict: " PASS ",
      summary: "All checks passed.",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.board.reviewLoop.phase, "awaiting_release_gate");
  }
});

test("MH-REFINE-03: charterFirst summon commit point, pending-journal clear recovery, in-flight sessionTitle sync, and non-reentrant running swap", async (t) => {
  const charterApi = require("../../src/core/collaborationCharter");
  const tb = require("../../src/core/taskBoard");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");

  // 1. commitCharterWithTaskDag 首次建组与 replaceExisting 保持 journal->charter->tasks 提交点，charter/tasks 任一 EIO 均完整回滚
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine03-commit-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p1 = path.join(home, "first");
    fs.mkdirSync(p1, { recursive: true });
    const b1 = resolveProjectBucketDir(p1, "", home);
    const roles1 = [{ id: "builder", title: "Builder", harness: "codex", sessionId: "b1", permission: "review" }];
    const withRenameFault = (bucketDir, targetName, fn) => {
      const orig = fs.renameSync;
      fs.renameSync = (src, dst) => {
        if (path.dirname(dst) === bucketDir && path.basename(dst) === targetName) {
          throw Object.assign(new Error(`synthetic EIO ${targetName}`), { code: "EIO" });
        }
        return orig(src, dst);
      };
      try {
        return fn();
      } finally {
        fs.renameSync = orig;
      }
    };
    assert.throws(
      () => withRenameFault(b1.dir, "charter.json", () => charterApi.commitCharterWithTaskDag({ projectPath: p1, baseHome: home, goal: "G1", roles: roles1 })),
      /EIO/
    );
    assert.equal(fs.existsSync(b1.tasksFile), false, "first summon charter EIO must not commit tasks.json");
    assert.equal(charterApi.getProjectCollaborationCharter({ projectPath: p1, baseHome: home }), null);

    assert.throws(
      () => withRenameFault(b1.dir, "tasks.json", () => charterApi.commitCharterWithTaskDag({ projectPath: p1, baseHome: home, goal: "G1", roles: roles1 })),
      /EIO/
    );
    assert.equal(fs.existsSync(path.join(b1.dir, "charter.json")), false, "first summon tasks EIO must roll back charter.json");

    // 正常首次建组后，replaceExisting 时 charter.json EIO 不可让替换看板生效
    const ok1 = charterApi.commitCharterWithTaskDag({ projectPath: p1, baseHome: home, goal: "Original Goal", roles: roles1 });
    assert.equal(ok1.charter.revision, 1);
    assert.throws(
      () =>
        withRenameFault(b1.dir, "charter.json", () =>
          charterApi.commitCharterWithTaskDag({
            projectPath: p1,
            baseHome: home,
            goal: "Replaced Goal",
            replaceExisting: true,
            roles: [{ id: "builder", title: "Builder V2", harness: "claude", sessionId: "b2", permission: "review" }],
          })
        ),
      /EIO/
    );
    assert.equal(tb.getProjectTaskBoard({ projectPath: p1, baseHome: home }).goal, "Original Goal");
    assert.equal(charterApi.getProjectCollaborationCharter({ projectPath: p1, baseHome: home }).roles[0].harness, "codex");
  }

  // 2. clearProjectCollaborationCharter：空桶不建目录/墓碑；仅有 tasks.json + pending journal（未写 charter.json）时先持锁恢复再判版本或清空
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine03-clear-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const emptyProj = path.join(home, "empty");
    fs.mkdirSync(emptyProj, { recursive: true });
    const emptyBucket = resolveProjectBucketDir(emptyProj, "", home);
    const emptyClear = charterApi.clearProjectCollaborationCharter({ projectPath: emptyProj, baseHome: home });
    assert.deepEqual(emptyClear, { ok: true, cleared: false, revision: 0 });
    assert.equal(fs.existsSync(emptyBucket.dir), false, "clearing a truly empty project must not create bucket directory");

    const crashProj = path.join(home, "crash");
    fs.mkdirSync(crashProj, { recursive: true });
    const crashBucket = resolveProjectBucketDir(crashProj, "", home);
    const committed = charterApi.commitCharterWithTaskDag({
      projectPath: crashProj,
      baseHome: home,
      goal: "Crash clear recovery",
      roles: [
        { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b1", permission: "review" },
        { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r1", permission: "review", dependsOn: ["builder"] },
      ],
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const charterFile = path.join(crashBucket.dir, "charter.json");
    const targetCharterText = fs.readFileSync(charterFile, "utf8");
    const targetTasksText = fs.readFileSync(crashBucket.tasksFile, "utf8");
    fs.rmSync(charterFile, { force: true });
    fs.writeFileSync(
      path.join(crashBucket.dir, "squad-commit.pending.json"),
      JSON.stringify({ version: 1, hadCharterFile: false, previousCharterText: null, targetCharterText, targetTasksText }) + "\n"
    );
    assert.throws(
      () => charterApi.clearProjectCollaborationCharter({ projectPath: crashProj, expectedRevision: 0, baseHome: home }),
      /another window/i
    );
    const cleared = charterApi.clearProjectCollaborationCharter({
      projectPath: crashProj,
      expectedRevision: committed.charter.revision,
      baseHome: home,
    });
    assert.deepEqual(cleared, { ok: true, cleared: true, revision: 2 });
    assert.equal(charterApi.getProjectCollaborationCharter({ projectPath: crashProj, baseHome: home }), null);
  }

  // 3. 在途仅修改绑定会话 sessionTitle（含 Builder->Reviewer 普通递交与带手工前置 prep 的打回返工）：同步新标题且保持旧授权/手工前置/退回状态
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-refine03-title-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const scope = { projectPath: p, baseHome: home };
    const initRoles = [
      { id: "architect", title: "Architect", harness: "claude", sessionId: "a1", sessionTitle: "Arch V1", permission: "review" },
      { id: "builder", title: "Builder", harness: "antigravity", sessionId: "b1", sessionTitle: "Builder V1", permission: "review", dependsOn: ["architect"] },
      { id: "reviewer", title: "Reviewer", harness: "codex", sessionId: "r1", sessionTitle: "Reviewer V1", permission: "review", dependsOn: ["builder"] },
    ];
    const commit = charterApi.commitCharterWithTaskDag({
      ...scope,
      goal: "In-flight sessionTitle sync",
      roles: initRoles,
      reviewLoop: { enabled: true, maxRounds: 2, builderRoleId: "builder", reviewerRoleId: "reviewer" },
    });
    const board = () => tb.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    const byRole = (r) => board().tasks.find((x) => x.role === r);
    // 给 Builder 附加手工前置 prep（与角色依赖 architect 共存）并完成 architect 与 prep
    assert.equal(tb.upsertProjectTask({ ...scope, task: { id: "prep", title: "Manual Prep", assignee: "codex" } }).ok, true);
    assert.equal(tb.updateProjectTaskStatus({ ...scope, taskId: "prep", status: "done", resultSummary: "prep ok" }).ok, true);
    assert.equal(tb.updateProjectTaskStatus({ ...scope, taskId: byRole("architect").id, status: "done", resultSummary: "arch ok" }).ok, true);
    const bCard0 = byRole("builder");
    assert.equal(tb.upsertProjectTask({ ...scope, task: { id: bCard0.id, dependsOn: [...bCard0.dependsOn, "prep"] } }).ok, true);

    // 场景 A：Builder -> Reviewer 在途递交期间仅改 Reviewer 的 sessionTitle
    const sub1 = charterApi.advanceSquadReviewLoop({
      ...scope,
      fromRole: "builder",
      sourceHarness: "antigravity",
      sourceSessionId: "b1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: byRole("builder").id,
      expectedBoardVersion: board().version,
      summary: "Build ready v1",
      reserveDispatch: true,
    });
    assert.equal(sub1.ok, true);
    const rev1 = charterApi.saveProjectCollaborationCharter({
      ...scope,
      expectedRevision: commit.charter.revision,
      roles: initRoles.map((r) => (r.id === "reviewer" ? { ...r, sessionTitle: "Reviewer V2" } : r)),
    });
    assert.equal(rev1.revision, commit.charter.revision);
    const finRev = charterApi.finalizeSquadReviewLoopDelivery({
      ...scope,
      taskId: byRole("reviewer").id,
      token: sub1.dispatchToken,
      outcome: "sent",
      sessionId: "r1",
    });
    assert.ok(finRev);
    assert.equal(byRole("reviewer").targetSessionTitle, "Reviewer V2");

    // 场景 B：Reviewer 持原 expectedRevision + expectedBoardVersion 打回返工给 Builder（在途期间仅改 Builder 的 sessionTitle）
    const rej1 = charterApi.advanceSquadReviewLoop({
      ...scope,
      fromRole: "reviewer",
      sourceHarness: "codex",
      sourceSessionId: "r1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 1,
      taskId: byRole("reviewer").id,
      expectedRevision: commit.charter.revision,
      expectedBoardVersion: sub1.boardVersion,
      verdict: "request_changes",
      summary: "REQUEST CHANGES: polish edge case",
      reserveDispatch: true,
    });
    assert.equal(rej1.ok, true);
    const rev2 = charterApi.saveProjectCollaborationCharter({
      ...scope,
      expectedRevision: rev1.revision,
      roles: initRoles.map((r) =>
        r.id === "reviewer"
          ? { ...r, sessionTitle: "Reviewer V2" }
          : r.id === "builder"
            ? { ...r, sessionTitle: "Builder V2" }
            : r
      ),
    });
    assert.equal(rev2.revision, commit.charter.revision);
    const finBld = charterApi.finalizeSquadReviewLoopDelivery({
      ...scope,
      taskId: byRole("builder").id,
      token: rej1.dispatchToken,
      outcome: "sent",
      sessionId: "b1",
    });
    assert.ok(finBld);
    const bAfterRework = byRole("builder");
    assert.equal(bAfterRework.targetSessionTitle, "Builder V2");
    assert.equal(bAfterRework.targetSessionId, "b1");
    assert.equal(bAfterRework.dependsOn.includes("prep"), true);
    assert.equal(bAfterRework.reapprovalRequired, true);
    assert.equal(bAfterRework.revocationReason, "request_changes");
    // Builder 持原 expectedRevision + expectedBoardVersion 回传新一轮提交仍受权通过
    const sub2 = charterApi.advanceSquadReviewLoop({
      ...scope,
      fromRole: "builder",
      sourceHarness: "antigravity",
      sourceSessionId: "b1",
      cycleId: commit.rawBoard.reviewLoop.cycleId,
      round: 2,
      taskId: bAfterRework.id,
      expectedRevision: commit.charter.revision,
      expectedBoardVersion: rej1.boardVersion,
      summary: "Build ready v2",
    });
    assert.equal(sub2.ok, true);
  }

  // 4. 运行中换件（含 pause-swap / swap-pause）防并发重入，退出后 Retry 重定位至失效根 A 人工审批（绝不借 B 许可直跑 workspace-write A）
  for (const mode of ["swap-only", "pause-swap", "swap-pause"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `mhh-refine03-${mode}-`));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = path.join(home, "proj");
    fs.mkdirSync(p, { recursive: true });
    const scope = { projectPath: p, baseHome: home };
    const bucket = resolveProjectBucketDir(p, "", home);
    fs.mkdirSync(bucket.studioDir, { recursive: true });
    const exportPath = path.join(p, "a.txt");
    fs.writeFileSync(path.join(bucket.studioDir, "doc.json"), JSON.stringify({ title: "A", exportPath }));
    fs.writeFileSync(exportPath, "v1");
    tb.proposeGoalTaskDag({
      ...scope,
      goal: "Inflight",
      tasks: [
        { id: "A", title: "A", assignee: "codex", permission: "workspace-write", artifactId: "doc" },
        { id: "B", title: "B", assignee: "claude", dependsOn: ["A"] },
      ],
    });
    let enterB;
    let releaseB;
    const bEntered = new Promise((r) => { enterB = r; });
    const bGate = new Promise((r) => { releaseB = r; });
    const calls = [];
    const wf = new ProjectWorkflow({
      authorize: () => "/stub",
      execute: async (req) => {
        const name = JSON.parse(req.prompt.split("\n").at(-1)).task;
        calls.push(name);
        if (name === "B") {
          enterB();
          await bGate;
          return { answer: "stale B answer" };
        }
        return { answer: `A ok #${calls.length}` };
      },
    });
    const opts = { enabled: ["codex", "claude"], identity: readDirectoryIdentity(p) };
    const get = () => tb.getProjectTaskBoard({ ...scope, includeCardVersion: true });
    await wf.decide(scope, get().version, "start", opts);
    await wf.decide(scope, get().version, "approve", opts);
    const enterBRun = wf.decide(scope, get().version, "accept", opts);
    await bEntered;
    if (mode === "pause-swap") await wf.decide(scope, get().version, "pause", opts);
    fs.writeFileSync(exportPath, "v2");
    if (mode === "swap-pause") await wf.decide(scope, get().version, "pause", opts);
    const duringRun = get();
    assert.equal(duringRun.workflow.phase, mode === "swap-only" ? "running" : "stopping");
    assert.equal(duringRun.workflow.taskId, "B");
    await assert.rejects(() => wf.decide(scope, duringRun.version, "approve", opts), /not available/i);
    releaseB();
    await enterBRun;
    const afterExit = get();
    assert.deepEqual(calls, ["A", "B"]);
    assert.equal(afterExit.tasks.some((x) => x.resultSummary === "stale B answer"), false);
    if (mode === "swap-only") {
      assert.equal(afterExit.workflow.phase, "approval");
      assert.equal(afterExit.workflow.taskId, "A");
    } else {
      assert.equal(afterExit.workflow.phase, "paused");
      await wf.decide(scope, afterExit.version, "retry", opts);
      const afterRetry = get();
      assert.deepEqual(calls, ["A", "B"], `${mode}: Retry must not auto-run workspace-write A`);
      assert.equal(afterRetry.workflow.phase, "approval");
      assert.equal(afterRetry.workflow.taskId, "A");
      assert.equal(afterRetry.workflow.engine, "codex");
      await wf.decide(scope, afterRetry.version, "approve", opts);
      assert.deepEqual(calls, ["A", "B", "A"]);
      assert.equal(get().workflow.phase, "review");
    }
    wf.dispose();
  }
});
