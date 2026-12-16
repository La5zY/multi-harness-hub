// 验证不同项目的记忆互不覆盖
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { projectBucketForRoot } = require("../../src/core/projectFolderStore");
const { getProjectTaskBoard, upsertProjectTask } = require("../../src/core/studioArtifacts");
const { syncProjectSharedMemory, recordProjectCoordinationEvent, buildCollaborativeActionPayload } =
  require("../../src/core/projectMemory");

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-memory-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("anonymous legacy tasks stay separate from workspace before and after an older ownership marker", t => {
  for (const marked of [false, true]) {
    const baseHome = temporaryHome(t);
    const old = path.join(baseHome, ".multi-harness-hub", "project-memory", "project-c0c06434");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "SHARED_MEMORY.md"),
      "# Project Shared Memory · Workspace Project\n> Scope: Workspace Project\n");
    if (marked) fs.writeFileSync(path.join(old, ".hub-project-owner-v2.json"), '{"owner":"virtual:workspace"}');
    fs.writeFileSync(path.join(old, "tasks.json"), '{"tasks":[{"id":"anonymous"}]}');

    const named = { projectName: "workspace", baseHome };
    assert.deepEqual(getProjectTaskBoard(named).tasks, []);
    upsertProjectTask({ ...named, task: { id: "named" } });
    assert.equal(projectBucketForRoot("", "", baseHome).dir, old);
    assert.deepEqual(getProjectTaskBoard({ baseHome }).tasks.map(row => row.id), ["anonymous"]);
    assert.deepEqual(getProjectTaskBoard(named).tasks.map(row => row.id), ["named"]);
  }
});

test("anonymous memory preserves existing full-length paths and reads its own ledger, tasks and artifacts", t => {
  const baseHome = temporaryHome(t);
  const digest = crypto.createHash("sha256").update("virtual:workspace").digest("hex");
  assert.equal(path.basename(projectBucketForRoot("", "", baseHome).dir), "project-" + digest);
  assert.equal(path.basename(projectBucketForRoot("", "workspace", baseHome).dir), "workspace-" + digest);
  const scopes = [["", "anonymous"], ["Workspace Project", "named"]];
  for (const [projectName, tag] of scopes) {
    const scope = { baseHome, projectName };
    upsertProjectTask({ ...scope, task: { id: tag, title: tag + "-task" } });
    recordProjectCoordinationEvent("", { targetLabel: tag + "-handoff" }, scope);
    const { studioDir } = projectBucketForRoot("", projectName, baseHome);
    fs.mkdirSync(studioDir, { recursive: true });
    fs.writeFileSync(path.join(studioDir, "doc.json"), JSON.stringify({ id: "doc", kind: "doc", title: tag + "-doc" }));
  }
  for (const [projectName, tag] of scopes) {
    const { memoryFile } = syncProjectSharedMemory({ baseHome, projectName });
    const md = fs.readFileSync(memoryFile, "utf8");
    for (const [, other] of scopes) for (const type of ["task", "handoff", "doc"]) {
      assert.equal(md.includes(other + "-" + type), tag === other);
    }
  }
});

test("pinned Markdown examples preserve later notes in the shared file and collaboration prompt", async t => {
  const baseHome = temporaryHome(t);
  const projectPath = path.join(baseHome, "site");
  fs.mkdirSync(projectPath);
  const scope = { projectPath, baseHome };
  const marker = "<!-- HUB:AUTO-SYNC:START -->";
  const example = [
    "Use `<!--` and `" + marker + "` literally.",
    "```html", marker, "<!-- example -->", "```",
    "~~~html", marker, "~~~~",
  ].join("\n");
  syncProjectSharedMemory({ ...scope, appendPinnedNote: example });
  const note = "Keep deployments manual.";
  const saved = syncProjectSharedMemory({ ...scope, appendPinnedNote: note + " <!-- private -->" });
  assert.equal(syncProjectSharedMemory(scope).pinnedNotes, saved.pinnedNotes);
  const { prompt } = await buildCollaborativeActionPayload(scope);
  for (const text of [saved.pinnedNotes, prompt]) {
    assert.ok(text.includes(example));
    assert.ok(text.includes(note));
    assert.doesNotMatch(text, /<!--\s*private\s*-->|Add permanent cross-agent/);
  }
  const markdown = fs.readFileSync(saved.memoryFile, "utf8");
  assert.ok(markdown.includes(example));
  assert.ok(markdown.includes(note + " <!-- private -->"));
  assert.equal(markdown.split("## Consolidated Project Rules").length, 2);
});

test("a still-open code fence does not copy the generated sections into pinned notes on each refresh", t => {
  const baseHome = temporaryHome(t);
  const note = "Example\n```html\n<!-- HUB:AUTO-SYNC:START -->\nMore notes";
  const { memoryFile } = syncProjectSharedMemory({ baseHome, appendPinnedNote: note });
  for (let i = 0; i < 2; i++) {
    assert.equal(syncProjectSharedMemory({ baseHome }).pinnedNotes, "- " + note);
  }
  assert.equal(fs.readFileSync(memoryFile, "utf8").split("## Consolidated Project Rules").length, 2);
});

test("both MCP memory operations keep named projects separate from folders with the same name", async t => {
  const home = temporaryHome(t);
  const root = path.join(home, "repo");
  fs.mkdirSync(root);
  const before = process.env.MHH_HOME;
  process.env.MHH_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = before;
  });
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const rows = [
    ["folder record", "B", root], ["virtual record", "B", ""], ["other case", "b", ""],
  ].map(([title, projectName, projectPath], index) => ({
    title, projectName, projectPath, id: "thread" + index, harness: "codex", belongsToRealProject: true,
  }));
  t.mock.method(ProviderRegistry.prototype, "loadAll", () => ({ sessions: rows }));
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  for (const operation of ["hub_write_project_memory", "hub_read_project_memory"]) {
    const result = await executeMcpTool(operation, { projectName: "B" });
    assert.equal(result.ok, true);
    const body = fs.readFileSync(result.memoryFile, "utf8");
    assert.match(body, /virtual record/);
    assert.doesNotMatch(body, /folder record|other case/);
  }
  const folder = await executeMcpTool("hub_read_project_memory", { projectPath: root });
  assert.match(folder.markdown, /folder record/);
  assert.doesNotMatch(folder.markdown, /virtual record|other case/);
});

test("Explorer, session handoff and the memory command agree on the active project", async t => {
  const home = fs.realpathSync(temporaryHome(t));
  const parent = path.join(home, "repo");
  const child = path.join(parent, "child");
  const source = path.join(child, "src", "main.js");
  fs.mkdirSync(path.join(parent, ".git"), { recursive: true });
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "hello");
  const memory = require("../../src/core/projectMemory");
  for (const projectPath of [parent, child]) {
    assert.equal(memory.registerCustomProject({ projectPath, baseHome: home }).ok, true);
  }

  // 即使作用域回归，也绝不把测试记忆写进用户主目录。
  t.mock.method(memory, "syncProjectSharedMemory", args => {
    assert.equal(args.baseHome, home);
    return syncProjectSharedMemory(args);
  });
  const folder = (fsPath, scheme = "file") => ({ uri: { scheme, fsPath } });
  const folders = [
    folder(path.join(home, ".multi-harness-hub", "Conversations")),
    folder(child, "vscode-remote"), folder(parent), folder(child),
  ];
  const warnings = [];
  const vscode = {
    QuickPickItemKind: { Separator: 1 },
    ProgressLocation: { Notification: 1 },
    workspace: {
      isTrusted: true, workspaceFolders: folders, getWorkspaceFolder: () => folders.at(-1),
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
    },
    window: {
      activeTextEditor: { document: folder(source) },
      showWarningMessage: text => warnings.push(text),
      withProgress: (_, run) => run(),
      showQuickPick: items => items.find(item => item.intent === "openMemory"),
      setStatusBarMessage() {},
    },
  };
  const Module = require("node:module");
  const load = Module._load;
  const mock = t.mock.method(Module, "_load", function (request, ...args) {
    return request === "vscode" ? vscode : load.call(this, request, ...args);
  });
  const { WorkspaceBridge, resolveActiveProjectWorkspaceFolder } = require("../../src/services/workspaceBridge");
  mock.mock.restore();
  const bridge = Object.create(WorkspaceBridge.prototype);
  let opened = "";
  bridge.openCodeFile = file => { opened = file; };
  function project(id, root) {
    const session = { id: id + "-session", harness: "codex", title: id + "-thread",
      projectId: id, projectPath: root, projectName: id, belongsToRealProject: true };
    return { id, path: root, name: id, sessions: [session] };
  }
  const projects = [project("Outer", parent), project("Inner", child)];
  const registry = {
    _baseHome: home, loadAll: () => ({ projects, sessions: projects.flatMap(p => p.sessions) }),
    list: ids => ids.map(id => ({ id, name: id })),
    getLabel: id => id,
  };
  const childMemory = projectBucketForRoot(child, "", home).memoryFile;
  const parentMemory = projectBucketForRoot(parent, "", home).memoryFile;

  await t.test("trusted multi-root selection ignores neutral and remote roots, including legacy path-only URIs", () => {
    assert.equal(resolveActiveProjectWorkspaceFolder(vscode), child);
    const workspace = { workspaceFolders: [folders[0], folders[1], { uri: { fsPath: parent } }] };
    assert.equal(resolveActiveProjectWorkspaceFolder({ workspace }), parent);
    workspace.workspaceFolders.push({ uri: { fsPath: child } });
    assert.equal(resolveActiveProjectWorkspaceFolder({ workspace, window: vscode.window }), child);
    workspace.isTrusted = false;
    assert.equal(resolveActiveProjectWorkspaceFolder({ workspace, window: vscode.window }), "");
    assert.equal(fs.existsSync(childMemory), false);
    assert.equal(fs.existsSync(parentMemory), false);
  });

  await t.test("a registered inner directory wins over its enclosing Git repository", async () => {
    await bridge.openProjectSharedMemory(registry);
    assert.equal(opened, childMemory);
    for (const request of [
      { targetKind: "file", filePath: source },
      { targetKind: "file", filePath: source, projectPath: parent },
      { targetKind: "session", sessionId: "Inner-session", sourceHarness: "codex", projectPath: parent },
    ]) {
      opened = "";
      const result = await bridge.runCollaborativeAction(registry, request);
      assert.equal(result.openedMemory, true);
      assert.equal(opened, childMemory);
      assert.match(fs.readFileSync(opened, "utf8"), /Inner-thread/);
      assert.doesNotMatch(fs.readFileSync(opened, "utf8"), /Outer-thread/);
    }
    assert.equal(fs.existsSync(parentMemory), false);
    assert.deepEqual(warnings, []);
  });

  await t.test("a missing child never falls back to a parent session", () => {
    const raw = registry.loadAll();
    raw.projects = raw.projects.slice(0, 1);
    const scope = bridge._collectProjectSessions(registry, path.dirname(source), "", raw);
    assert.equal(scope.canonicalRoot, child);
    assert.deepEqual(scope.projectSessions, []);
  });

  await t.test("linked folders resolve to the registered owner and remote or neutral documents never reuse it", async () => {
    const alias = path.join(home, "alias");
    fs.symlinkSync(child, alias, "junction");
    const active = vscode.window.activeTextEditor;
    active.document = folder(path.join(alias, "src", "main.js"));
    const fromFolder = await bridge.runCollaborativeAction(registry, { targetKind: "project", projectPath: alias });
    assert.equal(fromFolder.openedMemory, true);
    assert.equal(opened, childMemory);
    opened = "";
    await bridge.openProjectSharedMemory(registry);
    assert.equal(opened, childMemory);
    const neutral = path.join(folders[0].uri.fsPath, "scratch.md");
    fs.mkdirSync(path.dirname(neutral), { recursive: true });
    fs.writeFileSync(neutral, "scratch");
    opened = "";
    for (const doc of [folder(source, "vscode-remote"), folder(neutral)]) {
      active.document = doc;
      assert.equal(resolveActiveProjectWorkspaceFolder(vscode), "");
      assert.equal((await bridge.openProjectSharedMemory(registry)).ok, false);
    }
    assert.equal(opened, "");
    assert.equal(fs.existsSync(parentMemory), false);
    active.document = folder(source);
    warnings.length = 0;
  });

  await t.test("sidebar chooses one agent, asks before dispatch and honors cancellation or a disabled target", async t => {
    const scope = project("Menu", path.join(home, "review"));
    fs.mkdirSync(scope.path);
    const selection = { targetKind: "session", sourceHarness: "codex", sessionId: "Menu-session",
      projectId: scope.id, intent: "handoff", targetHarness: "claude" };
    const sent = [];
    const sender = { ...registry, loadAll: () => ({ projects: [scope], sessions: scope.sessions }),
      invalidateAll() {}, sendPrompt: (id, _api, _bridge, request) => {
      sent.push({ id, request });
      return { ok: true };
    } };
    let confirmation, note;
    t.mock.method(vscode.window, "showQuickPick", () => assert.fail("duplicate agent picker"));
    vscode.window.showInputBox = input => { confirmation = input; return note; };
    const file = projectBucketForRoot(scope.path, "", home).memoryFile;
    assert.equal((await bridge.runCollaborativeAction(sender, selection)).ok, false);
    assert.match(confirmation.title, /claude.*Menu-thread/);
    assert.match(confirmation.prompt, /Enter to send.*Esc to cancel/);
    assert.equal(fs.existsSync(file), false);
    note = "Check all three adapters";
    const unknown = await bridge.runCollaborativeAction(sender, { ...selection, targetHarness: "unknown" });
    assert.match(unknown.error, /no longer enabled/);
    assert.equal(sent.length, 0);
    assert.ok((await bridge.runCollaborativeAction(sender, selection)).ok);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, "claude");
    assert.equal(sent[0].request.projectPath, scope.path);
    assert.ok(fs.existsSync(file));
    assert.match(sent[0].request.prompt, /Check all three adapters/);
    vscode.window.showInputBox = () => { sender.list = () => []; return "send"; };
    assert.equal((await bridge.runCollaborativeAction(sender, selection)).ok, false);
    assert.equal(sent.length, 1);
    delete vscode.window.showInputBox;
    warnings.length = 0;
  });

  await t.test("an isolated worktree never falls back to an unrelated open project or a plain chat", async () => {
    const scratch = path.join(home, "standalone");
    fs.mkdirSync(scratch);
    const session = { id: "solo", title: "Solo", harness: "codex", projectPath: scratch };
    const sender = { ...registry, loadAll: () => ({ projects, sessions: [session] }),
      sendPrompt: () => assert.fail("an isolated worktree is required") };
    const request = { intent: "branch", targetKind: "session", sessionId: "solo", sourceHarness: "codex",
      targetHarness: "claude", userNote: "experiment" };
    const failed = await bridge.runCollaborativeAction(sender, request);
    assert.match(failed.error, /No Git repository/);
    warnings.length = 0;

    // 同一条独立对话有了实际仓库后，派发目录必须是新建的工作树。
    const git = (...args) => require("node:child_process").execFileSync("git", ["-C", scratch, ...args], { stdio: "pipe" });
    git("init");
    git("-c", "user.name=Hub", "-c", "user.email=test@example.com", "commit", "--allow-empty", "--no-gpg-sign", "-m", "test");
    require("../../src/core/gitWorkspace").invalidateGitCache();
    let launched;
    sender.invalidateAll = () => {};
    sender.sendPrompt = (_id, _api, _bridge, options) => {
      launched = options.projectPath;
      return { ok: true };
    };
    assert.ok((await bridge.runCollaborativeAction(sender, request)).ok);
    assert.ok(launched.startsWith(path.join(home, ".multi-harness-hub", "worktrees") + path.sep));
    assert.ok(fs.statSync(path.join(launched, ".git")).isFile());
  });

  await t.test("collaboration inherits a file's actual project and respects a newer manual move", async () => {
    const request = { targetKind: "file", filePath: source, targetHarness: "claude", intent: "continue", userNote: "" };
    const send = async (options, sessionId, beforeReceipt) => {
      let sent;
      const sender = { ...registry, getLabel: () => "Claude", invalidateAll() {},
        async sendPrompt(_h, _v, _b, params) {
          sent = params;
          beforeReceipt?.();
          params.onSessionCreated(sessionId);
          return { ok: true, sessionId, reused: false };
        },
      };
      assert.ok((await bridge.runCollaborativeAction(sender, options)).ok);
      return { sent, owner: memory.readProjectTopology(home).sessionOverrides["claude:" + sessionId] };
    };
    const fromFile = await send(request, "from-file");
    assert.equal(fromFile.sent.projectPath, child);
    assert.equal(fromFile.owner?.projectPath, child);
    const selectedFile = { ...request, projectPath: child, projectId: "Inner" };
    const fromMenu = await send(selectedFile, "from-menu");
    assert.equal(fromMenu.owner?.projectPath, child);
    const stale = await bridge.runCollaborativeAction(registry, {
      ...selectedFile, projectPath: parent, projectId: "Outer",
    });
    assert.equal(stale.ok, false);
    assert.equal((await bridge.runCollaborativeAction(registry, { ...selectedFile, filePath: source + "-gone" })).ok, false);
    assert.equal(fs.existsSync(parentMemory), false);
    warnings.length = 0;
    const fromPlus = await send({ ...selectedFile, targetKind: "project", filePath: "" }, "from-header");
    assert.equal(fromPlus.owner?.projectPath, child);
    const late = await send(request, "manual", () => {
      memory.assignSessionToProject({ harness: "claude", sessionId: "manual", projectPath: parent, baseHome: home });
    });
    assert.equal(late.owner?.projectPath, parent);
    const loose = path.join(home, "loose", "draft.js");
    fs.mkdirSync(path.dirname(loose));
    fs.writeFileSync(loose, "draft");
    const outside = await send({ ...request, filePath: loose }, "loose");
    assert.equal(outside.owner, undefined);
    assert.equal(fs.existsSync(projectBucketForRoot(path.dirname(loose), "", home).memoryFile), false);
  });

  await t.test("same-folder projects use IDs and stale or ambiguous clicks leave memory untouched", async () => {
    const other = project("Other", child);
    projects.push(other);
    const selection = { projectPath: child, projectName: other.name };
    assert.equal(bridge._collectProjectSessions(registry, child, other.name).projectId, other.id);
    other.name = "Inner";
    await bridge.openProjectSharedMemory(registry, { ...selection, projectId: other.id });
    const current = fs.readFileSync(childMemory, "utf8");
    assert.match(current, /Other-thread/);
    assert.doesNotMatch(current, /Inner-thread|Outer-thread/);
    opened = "";
    assert.equal((await bridge.openProjectSharedMemory(registry)).ok, false);
    assert.equal((await bridge.openProjectSharedMemory(registry, { ...selection, projectId: "gone" })).ok, false);
    assert.equal((await bridge.runCollaborativeAction(registry, { targetKind: "file", filePath: source })).ok, false);
    assert.equal((await bridge.runCollaborativeAction(registry, {
      targetKind: "session", sessionId: "Inner-session", sourceHarness: "codex", projectId: "Outer",
    })).ok, false);
    assert.equal(opened, "");
    assert.equal(fs.readFileSync(childMemory, "utf8"), current);
    assert.equal(warnings.length, 4);
  });
});
