// 验证 Nexus 看板只展示当前项目的会话和数据
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

test("Nexus keeps folderless memory, artifacts and task edits separate from the active editor and room", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const root = path.join(home, "repo");
  fs.mkdirSync(root);
  const warnings = [];
  const vscode = {
    window: {
      activeTextEditor: { document: { uri: { fsPath: path.join(root, "readme.md") } } },
      showWarningMessage: text => warnings.push(text),
      setStatusBarMessage() {},
    },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      workspaceFolders: [{ uri: { fsPath: root } }],
    },
  };
  const load = Module._load;
  let WorkspaceBridge, NexusDashboardController;
  try {
    Module._load = function (request, ...args) {
      if (request === "vscode") return vscode;
      return load.call(this, request, ...args);
    };
    ({ WorkspaceBridge } = require("../../src/services/workspaceBridge"));
    ({ NexusDashboardController } = require("../../src/services/nexusDashboardPanel"));
  } finally {
    Module._load = load;
  }
  assert.equal(require("../../src/core/workspacePaths").HOME, home);
  const { getProjectTaskBoard, upsertProjectTask, resolveProjectBucketDir } = require("../../src/core/studioArtifacts");
  const { writeActiveRoomConfig } = require("../../src/daemon/liveRoomDaemon");
  writeActiveRoomConfig({ roomId: "roomA", projectPath: root }, home, root);
  const a = { projectPath: root, projectName: "A" };
  const b = { projectPath: "", projectName: "B" };
  for (const scope of [a, b]) {
    upsertProjectTask({ ...scope, task: { id: "shared", title: scope.projectName + "-task" } });
    const { studioDir } = resolveProjectBucketDir(scope.projectPath, scope.projectName, home);
    fs.mkdirSync(studioDir, { recursive: true });
    fs.writeFileSync(path.join(studioDir, "doc.json"), JSON.stringify({
      id: "doc", title: scope.projectName + "-doc", kind: "doc", exportPath: path.join(studioDir, "doc.md"),
    }));
  }
  const session = { id: "thread", harness: "claude", title: "B only", projectId: "b", ...b, belongsToRealProject: true };
  const projects = [
    { id: "a", path: root, name: "A", sessions: [] },
    { id: "b", path: "", name: "B", sessions: [session] },
  ];
  const registry = {
    _baseHome: home, computeFingerprint: () => "unchanged",
    loadAll: () => ({ projects, sessions: [session] }),
  };
  let selection = {}, board, opened;
  const view = {
    getManualSelection: () => selection,
    selectHubRow: (sessionKey, projectId, projectPath) => { selection = { sessionKey, projectId, projectPath }; },
  };
  const bridge = Object.create(WorkspaceBridge.prototype);
  bridge.openCodeFile = file => { opened = file; };
  const nexus = new NexusDashboardController("", registry, bridge, null, null, null, () => view);
  nexus._panel = { visible: true, webview: { postMessage: msg => { board = msg.board; } } };
  const select = projectPath => nexus._handleMessage({ type: "focusDashboardProject", projectPath });
  const readTask = scope => getProjectTaskBoard(scope).tasks[0];
  const early = { ...a, taskId: "shared", currentStatus: "proposed" };
  await nexus._handleMessage({ ...early, type: "dispatchDagTask" });
  await nexus._handleMessage({ ...early, type: "cycleDagTaskStatus" });
  assert.equal(warnings.filter(text => /changed/.test(text)).length, 2);
  assert.equal(readTask(a).status, "proposed");
  await select(root);
  assert.equal(Object.hasOwn(board, "projectDock"), false);
  assert.equal(Object.hasOwn(board, "totalProjectCount"), false);
  assert.equal(board.liveRoom.roomId, "roomA");
  assert.equal(board.taskBoard.tasks[0].title, "A-task");
  const terminals = [];
  bridge.openIntegratedTerminalAt = (...args) => terminals.push(args);
  await nexus._handleMessage({ type: "openProjectTerminal", ...a });
  view.selectHubRow("", "b", "");
  await nexus._handleMessage({ type: "openProjectTerminal", ...a });
  await nexus._handleMessage({ type: "openProjectMemory", ...a });
  assert.deepEqual(terminals, [[root, "A"]]);
  assert.equal(opened, undefined);
  await nexus._handleMessage({ ...early, type: "cycleDagTaskStatus" });
  assert.equal(readTask(a).status, "proposed");
  assert.equal(board.focusedProject.id, "a");
  nexus.pushNexusState(false);
  assert.equal(selection.projectPath, "");
  assert.equal(board.focusedProject.id, "b");
  assert.equal(board.effectiveProjectPath, "");
  assert.equal(board.liveRoom, null);
  assert.equal(board.taskBoard.tasks[0].title, "B-task");
  assert.deepEqual(board.studioDeliverables.map(d => d.title), ["B-doc"]);

  const target = { projectPath: board.effectiveProjectPath, projectName: board.effectiveProjectName, taskId: "shared",
    expectedTaskVersion: board.taskBoard.tasks[0].cardVersion };
  await nexus._handleMessage({ type: "cycleDagTaskStatus", ...target, currentStatus: "proposed" });
  assert.equal(readTask(a).status, "proposed");
  assert.equal(readTask(b).status, "approved");
  await nexus._handleMessage({ type: "dispatchDagTask", ...target });
  assert.match(warnings.at(-1), /folder/);
  assert.equal(readTask(a).dispatch, undefined);
  assert.equal(readTask(b).dispatch, undefined);
  for (const request of [
    { targetKind: "project", ...b },
    { targetKind: "session", sessionId: session.id, sourceHarness: "claude", ...b },
  ]) {
    const result = await bridge.runCollaborativeAction(registry, request);
    assert.equal(result.ok, false);
    assert.match(result.error, /folder/);
  }

  // A same-named local folder must never become the implicit root of the selected project.
  projects[0].name = b.projectName;
  await nexus._handleMessage({ type: "openProjectMemory", ...target });
  assert.equal(opened, resolveProjectBucketDir("", "B", home).memoryFile);
  assert.match(fs.readFileSync(opened, "utf8"), /B-task/);
  assert.equal(fs.existsSync(resolveProjectBucketDir(root, "", home).memoryFile), false);
  await bridge.openProjectSharedMemory(registry);
  assert.equal(opened, resolveProjectBucketDir(root, "", home).memoryFile);

  // A click queued by the old panel must not update either project after switching.
  await select(root);
  await nexus._handleMessage({ type: "cycleDagTaskStatus", ...target, currentStatus: "approved" });
  assert.match(warnings.at(-1), /changed/);
  assert.equal(readTask(a).status, "proposed");
  assert.equal(readTask(b).status, "approved");

  // 两个原生项目可以共用同一个目录。左树和会话栏都应选中指定项目。
  const shared = { id: "other", path: root, name: "Other", sessions: [] };
  projects.push(shared);
  view.selectHubRow("", shared.id, root);
  nexus.pushNexusState(false);
  assert.equal(board.focusedProject.id, shared.id);
  await select(root);
  assert.equal(board.focusedProject.id, "a");
  await nexus._handleMessage({ type: "focusDashboardProject", projectId: shared.id, projectPath: root });
  assert.equal(board.focusedProject.id, shared.id);
  assert.equal(selection.projectId, shared.id);
  opened = "";
  await nexus._handleMessage({ type: "openProjectMemory", projectId: "a", ...a });
  assert.equal(opened, "");
  assert.match(warnings.at(-1), /changed/);
  await nexus._handleMessage({ type: "openProjectMemory", projectId: shared.id, projectPath: root, projectName: shared.name });
  assert.match(fs.readFileSync(opened, "utf8"), /Shared Memory · Other/);
});

test("Nexus follows a selected conversation between same-named parent and child without a new log entry", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-move-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const { buildCrossHarnessBoard, buildVisualDashboardSnapshot } = require("../../src/core/sessionMonitor");
  const parent = { id: "parent", name: "Research", path: path.join(home, "project") };
  const child = { id: "child", name: parent.name, path: path.join(parent.path, "nested"), parentProjectId: parent.id };
  fs.mkdirSync(child.path, { recursive: true });
  for (const owner of [parent, child, parent]) {
    const session = { id: "move", harness: "codex", title: "Plan", updatedAt: 100, belongsToRealProject: true,
      projectId: owner.id, projectPath: owner.path, projectName: owner.name, files: [{ path: "plan.md", kind: "edited" }] };
    const sessions = [session];
    const projects = [parent, child].map(p => ({ ...p, sessions: p === owner ? sessions : [] }));
    const board = buildCrossHarnessBoard({ sessions, openSessionKey: "codex:move", allowFocusFallback: false, baseHome: home });
    const view = buildVisualDashboardSnapshot({ gitData: { projects, sessions }, board, baseHome: home });
    assert.equal(board.sideChat.projectId, owner.id);
    assert.equal(board.sideChat.editedFiles[0].path, path.join(owner.path, "plan.md"));
    assert.equal(view.focusedProject.id, owner.id);
    assert.deepEqual(view.focusedProjectCards.map(card => card.key), ["codex:move"]);
  }
});

test("Nexus never borrows another project's sessions just because both use the same folder", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-shared-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { buildLiveSessionOrchestration, buildVisualDashboardSnapshot } = require("../../src/core/sessionMonitor");
  const session = { id: "shared", harness: "claude", projectId: "second", projectPath: home, belongsToRealProject: true };
  const peers = [{ ...session, id: "foreign", projectId: "first" }, { ...session, id: "same-project" }];
  const live = buildLiveSessionOrchestration({ session, allSessions: peers, baseHome: home });
  assert.deepEqual(live.peerSessions.map(s => s.id), ["same-project"]);
  const gitData = { sessions: [session], projects: [
    { id: "first", path: home, name: "First", sessions: [] },
    { id: "second", path: home, name: "Second", sessions: [session] },
  ] };
  const args = { gitData, board: { sideChat: session }, baseHome: home };
  const current = buildVisualDashboardSnapshot(args);
  assert.equal(current.focusedProject.id, "second");
  assert.equal(current.focusedProject.sessionCount, 1);
  const empty = buildVisualDashboardSnapshot({ ...args, focusedProjectPath: home, focusedProjectId: "first" });
  assert.equal(empty.focusedProject.id, "first");
  assert.equal(empty.focusedProject.sessionCount, 0);
  assert.deepEqual(empty.focusedProjectCards, []);
});
