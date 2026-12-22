// 验证无目录项目与有目录项目的共享记忆、制品、任务看板和快照严格隔离（不借用当前编辑器或房间目录）
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

test("Project snapshot & WorkspaceBridge keep folderless memory, artifacts and task edits separate from the active editor and room", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const root = path.join(home, "repo");
  fs.mkdirSync(root);
  const warnings = [];
  const vscode = {
    window: {
      activeTextEditor: { document: { uri: { fsPath: path.join(root, "readme.md") } } },
      showWarningMessage: (text) => warnings.push(text),
      setStatusBarMessage() {},
    },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      workspaceFolders: [{ uri: { fsPath: root } }],
    },
  };
  const load = Module._load;
  let WorkspaceBridge;
  try {
    Module._load = function (request, ...args) {
      if (request === "vscode") return vscode;
      return load.call(this, request, ...args);
    };
    ({ WorkspaceBridge } = require("../../src/services/workspaceBridge"));
  } finally {
    Module._load = load;
  }
  assert.equal(require("../../src/core/workspacePaths").HOME, home);
  const {
    getProjectTaskBoard,
    upsertProjectTask,
    listStudioArtifacts,
    resolveProjectBucketDir,
  } = require("../../src/core/studioArtifacts");
  const { buildCrossHarnessBoard, buildVisualDashboardSnapshot } = require("../../src/core/sessionMonitor");
  const { writeActiveRoomConfig, readActiveRoomConfig } = require("../../src/daemon/liveRoomDaemon");

  writeActiveRoomConfig({ roomId: "roomA", projectPath: root }, home, root);
  const a = { projectPath: root, projectName: "A" };
  const b = { projectPath: "", projectName: "B" };
  for (const scope of [a, b]) {
    upsertProjectTask({ ...scope, task: { id: "shared", title: scope.projectName + "-task" } });
    const { studioDir } = resolveProjectBucketDir(scope.projectPath, scope.projectName, home);
    fs.mkdirSync(studioDir, { recursive: true });
    fs.writeFileSync(
      path.join(studioDir, "doc.json"),
      JSON.stringify({
        id: "doc",
        title: scope.projectName + "-doc",
        kind: "doc",
        exportPath: path.join(studioDir, "doc.md"),
      })
    );
  }
  const session = {
    id: "thread",
    harness: "claude",
    title: "B only",
    projectId: "b",
    ...b,
    belongsToRealProject: true,
  };
  const projects = [
    { id: "a", path: root, name: "A", sessions: [] },
    { id: "b", path: "", name: "B", sessions: [session] },
  ];
  const registry = {
    _baseHome: home,
    computeFingerprint: () => "unchanged",
    loadAll: () => ({ projects, sessions: [session] }),
  };
  let opened;
  const bridge = Object.create(WorkspaceBridge.prototype);
  bridge.openCodeFile = (file) => {
    opened = file;
  };

  const baseBoard = buildCrossHarnessBoard({
    sessions: [session],
    activeHarness: "claude",
    openSessionKey: "",
    allowFocusFallback: false,
    workspacePath: root,
    baseHome: home,
  });

  // 1) Focused on foldered project A
  const snapA = buildVisualDashboardSnapshot({
    gitData: { projects, sessions: [session] },
    board: baseBoard,
    focusedProjectId: "a",
    focusedProjectPath: root,
    workspacePath: root,
    baseHome: home,
  });
  assert.equal(snapA.focusedProject.id, "a");
  assert.equal(readActiveRoomConfig(home, snapA.focusedProject.path)?.roomId, "roomA");
  assert.equal(getProjectTaskBoard(a).tasks[0].title, "A-task");

  // 2) Focused on folderless project B: must NEVER borrow `root` from active editor or workspaceFolders
  const snapB = buildVisualDashboardSnapshot({
    gitData: { projects, sessions: [session] },
    board: baseBoard,
    focusedProjectId: "b",
    focusedProjectPath: "",
    workspacePath: root,
    baseHome: home,
  });
  assert.equal(snapB.focusedProject.id, "b");
  assert.equal(snapB.focusedProject.path, "");
  assert.equal(getProjectTaskBoard(b).tasks[0].title, "B-task");
  assert.deepEqual(
    listStudioArtifacts({ ...b, baseHome: home }).map((d) => d.title),
    ["B-doc"]
  );

  for (const request of [
    { targetKind: "project", ...b },
    { targetKind: "session", sessionId: session.id, sourceHarness: "claude", ...b },
  ]) {
    const result = await bridge.runCollaborativeAction(registry, request);
    assert.equal(result.ok, false);
    assert.match(result.error, /folder/);
  }

  // Same-named local folder must never become the implicit root of folderless project B
  projects[0].name = b.projectName;
  await bridge.openProjectSharedMemory(registry, { projectId: "b", projectPath: "", projectName: "B" });
  assert.equal(opened, resolveProjectBucketDir("", "B", home).memoryFile);
  assert.equal(fs.existsSync(resolveProjectBucketDir(root, "", home).memoryFile), false);
  await bridge.openProjectSharedMemory(registry);
  assert.equal(opened, resolveProjectBucketDir(root, "", home).memoryFile);
});

test("Nexus follows a selected conversation between same-named parent and child without a new log entry", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-move-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const { buildCrossHarnessBoard, buildVisualDashboardSnapshot } = require("../../src/core/sessionMonitor");
  const parent = { id: "parent", name: "Research", path: path.join(home, "project") };
  const child = { id: "child", name: parent.name, path: path.join(parent.path, "nested"), parentProjectId: parent.id };
  fs.mkdirSync(child.path, { recursive: true });
  for (const owner of [parent, child, parent]) {
    const session = {
      id: "move",
      harness: "codex",
      title: "Plan",
      updatedAt: 100,
      belongsToRealProject: true,
      projectId: owner.id,
      projectPath: owner.path,
      projectName: owner.name,
      files: [{ path: "plan.md", kind: "edited" }],
    };
    const sessions = [session];
    const projects = [parent, child].map((p) => ({ ...p, sessions: p === owner ? sessions : [] }));
    const board = buildCrossHarnessBoard({
      sessions,
      openSessionKey: "codex:move",
      allowFocusFallback: false,
      baseHome: home,
    });
    const view = buildVisualDashboardSnapshot({ gitData: { projects, sessions }, board, baseHome: home });
    assert.equal(board.sideChat.projectId, owner.id);
    assert.equal(board.sideChat.editedFiles[0].path, path.join(owner.path, "plan.md"));
    assert.equal(view.focusedProject.id, owner.id);
    assert.deepEqual(
      view.focusedProjectCards.map((card) => card.key),
      ["codex:move"]
    );
  }
});

test("Nexus never borrows another project's sessions just because both use the same folder", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-shared-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { buildLiveSessionOrchestration, buildVisualDashboardSnapshot } = require("../../src/core/sessionMonitor");
  const session = {
    id: "shared",
    harness: "claude",
    projectId: "second",
    projectPath: home,
    belongsToRealProject: true,
  };
  const peers = [
    { ...session, id: "foreign", projectId: "first" },
    { ...session, id: "same-project" },
  ];
  const live = buildLiveSessionOrchestration({ session, allSessions: peers, baseHome: home });
  assert.deepEqual(
    live.peerSessions.map((s) => s.id),
    ["same-project"]
  );
  const gitData = {
    sessions: [session],
    projects: [
      { id: "first", path: home, name: "First", sessions: [] },
      { id: "second", path: home, name: "Second", sessions: [session] },
    ],
  };
  const args = { gitData, board: { sideChat: session }, baseHome: home };
  const current = buildVisualDashboardSnapshot(args);
  assert.equal(current.focusedProject.id, "second");
  assert.equal(current.focusedProject.sessionCount, 1);
  const empty = buildVisualDashboardSnapshot({ ...args, focusedProjectPath: home, focusedProjectId: "first" });
  assert.equal(empty.focusedProject.id, "first");
  assert.equal(empty.focusedProject.sessionCount, 0);
  assert.deepEqual(empty.focusedProjectCards, []);
});
