// 验证项目与会话删除、部分失败、重试和损坏记录保护
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const { removePathWithTrash } = require("../../src/core/workspacePaths");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const { CodexProvider } = require("../../src/providers/codexProvider");

const vscode = {
  // 模拟配置查询并返回调用者提供的默认值。
  workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) },
  ProgressLocation: { Notification: 1 },
  // 模拟状态栏及进度提示，在测试中立即执行进度任务。
  window: { setStatusBarMessage() {}, withProgress: (_, run) => run() },
};
const originalLoad = Module._load;
let AgentSessionsSidebarProvider;
try {
  // 为待测模块注入测试版宿主接口。
  Module._load = function (id, ...args) {
    return id === "vscode" ? vscode : originalLoad.call(this, id, ...args);
  };
  ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
} finally {
  Module._load = originalLoad;
}

// 创建测试目录并登记结束后的清理操作。
function fixture(t, beforeRemove) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-audit-data-"));
  t.after(() => {
    beforeRemove?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Windows 不能删除仍有 SQLite 连接的文件，统一在同一个清理钩子中先关闭再移除。
function databaseFixture(t) {
  const connections = [];
  const dir = fixture(t, () => {
    for (const db of connections) db.close();
  });
  function openDb(file) {
    const db = new DatabaseSync(file);
    connections.push(db);
    return db;
  }
  return { dir, openDb };
}

test("open the actual output directory with the OS and reject stale paths or file substitutions", async t => {
  const home = fixture(t);
  const { createRichDoc } = require("../../src/core/studioArtifacts");
  const { fileURLToPath, pathToFileURL } = require("node:url");
  const root = path.join(home, "项目 A %");
  const special = path.join(home, process.platform === "win32" ? "工作 # 1" : "工作 # 1?");
  fs.mkdirSync(root);
  fs.mkdirSync(special);
  const old = { Uri: vscode.Uri, env: vscode.env, window: vscode.window };
  t.after(() => Object.assign(vscode, old));
  const opened = [], warnings = [];
  vscode.Uri = { file: pathToFileURL };
  vscode.env = { openExternal: uri => { opened.push(fileURLToPath(uri)); return true; } };
  vscode.window = { ...old.window, showWarningMessage: msg => warnings.push(msg) };
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), { _registry: { _baseHome: home } });
  const ref = dir => ({ path: dir, kind: "linked", linked: true, isDir: true });
  const row = { harness: "codex", id: "first", files: [ref(special)] };
  const data = { projects: [{ path: root, canOpenFolder: true, sessions: [row] }] };
  const outputs = () => view._sidebarFiles(data, []).projects[0].outputs;
  assert.deepEqual(outputs(), []);
  const output = path.join(root, "notes.md");
  createRichDoc({ projectPath: root, baseHome: home, outputPath: output, title: "Notes", markdown: "Visible" });
  assert.deepEqual(outputs(), [{ path: fs.realpathSync.native(output), sources: ["Notes"] }]);
  assert.deepEqual(outputs(), outputs());
  const open = (folderPath, sessionKey = "codex:first") => view._handleMessage({ type: "openOutputFolder", folderPath, sessionKey });
  await open(root);
  assert.deepEqual(opened, [], "the project root cannot be opened as a conversation shortcut");
  assert.equal(warnings.length, 1);
  warnings.length = 0;
  data.standaloneSessions = [{ harness: "claude", id: "loose", files: [ref(root)] }];
  outputs();
  // 另一会话仍有入口也不能让过期请求绕过当前会话的归属检查。
  await open(fs.realpathSync.native(root));
  await open(fs.realpathSync.native(special), "claude:loose");
  await open(fs.realpathSync.native(special), "");
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 3);
  warnings.length = 0;
  await open(fs.realpathSync.native(root), "claude:loose");
  await open(fs.realpathSync.native(special));
  data.standaloneSessions[0].files.push(ref(special));
  outputs();
  await open(fs.realpathSync.native(special), "claude:loose");
  data.standaloneSessions[0].files.pop();
  outputs();
  await open(fs.realpathSync.native(special), "claude:loose");
  assert.equal(warnings.length, 1);
  warnings.length = 0;
  await open(home);
  await open(output);
  const realRoot = fs.realpathSync.native(root), realSpecial = fs.realpathSync.native(special);
  fs.renameSync(root, root + "-old");
  fs.mkdirSync(root);
  await open(realRoot, "claude:loose");
  fs.rmdirSync(special);
  fs.writeFileSync(special, "file replacing a directory");
  await open(realSpecial);
  assert.deepEqual(opened, [realRoot, realSpecial, realSpecial]);
  assert.equal(warnings.length, 4);
  assert.deepEqual(outputs(), []);
  view._sidebarFiles({ projects: [] }, []);
  await open(realRoot, "claude:loose");
  assert.equal(warnings.length, 5);
});

test("session review resolves current paths in the host and ignores stale rows", async t => {
  const root = fixture(t), key = "codex:review", file = path.join(root, "local.md"), reviews = [];
  const session = { gitRepoRoot: root, files: [{ path: file, gitRepoRoot: root }] };
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _visibleSessions: new Map([[key, session]]), reviewGitDiffWithActiveAi: scope => reviews.push(scope),
  });
  for (const sessionKey of [key, "codex:stale"]) {
    await view._handleMessage({ type: "reviewGitDiff", sessionKey, repoRoot: "other", filePaths: ["outside"] });
  }
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].repoRoot, root);
  assert.deepEqual(reviews[0].filePaths, [file]);
});

test("merged links can be removed at their source without hiding edits or touching regrouped sessions", async t => {
  const home = fixture(t), dir = path.join(home, "reference");
  fs.mkdirSync(dir);
  const file = path.join(dir, "notes.md");
  fs.writeFileSync(file, "preserve");
  const { mergeSessionGroups, ungroupSession } = require("../../src/core/sessionGroups");
  const { transferFileSystemEntries, getSessionExtraFiles, finalizeSessionFiles } = require("../../src/core/fileTreeSync");
  const key = "codex:target", source = "claude:original";
  const linked = () => getSessionExtraFiles(source, { baseHome: home });
  assert.ok((await transferFileSystemEntries(null, { baseHome: home, targetSessionKey: source,
    sourcePaths: [dir, file], mode: "linkSessionOnly" })).ok);
  mergeSessionGroups(key, [source], home);
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _registry: { _baseHome: home }, _visibleSessions: new Map([[key, { title: "Target", mergedSourceKeys: [source] }]]),
    onExternalFsMutated() {},
  });
  const old = vscode.window;
  t.after(() => { vscode.window = old; });
  const unlink = () => view._handleMessage({ type: "detachSessionFile", sessionKey: key, chooseLinked: true });
  let stale = true;
  vscode.window = { ...old, showQuickPick(items) {
    assert.equal(items.length, 2);
    if (stale) ungroupSession(key, home);
    return items.find(i => i.description === dir);
  } };
  await unlink();
  assert.deepEqual(linked(), [dir, file]);
  stale = false;
  mergeSessionGroups(key, [source], home);
  await unlink();
  assert.deepEqual(linked(), [file]);
  vscode.window.showQuickPick = items => items[0];
  await unlink();
  assert.deepEqual(linked(), []);
  const entries = finalizeSessionFiles({ baseHome: home, sessionKey: source, rawEdited: [file] });
  assert.equal(entries[0].kind, "edited");
  assert.equal(fs.readFileSync(file, "utf8"), "preserve");
});

test("unlinking a file shown in the project tree changes only its explicit conversation link", async t => {
  const home = fixture(t);
  const projectPath = path.join(home, "notes");
  const file = path.join(projectPath, "entry.md");
  fs.mkdirSync(projectPath);
  fs.writeFileSync(file, "original");
  const { transferFileSystemEntries, getSessionExtraFiles } = require("../../src/core/fileTreeSync");
  const key = "codex:selected";
  for (const targetSessionKey of [key, "claude:other"]) {
    const result = await transferFileSystemEntries(null, {
      mode: "linkSessionOnly", sourcePaths: [file], targetSessionKey, baseHome: home,
    });
    assert.ok(result.ok);
  }
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _registry: { _baseHome: home }, _visibleSessions: new Map([[key, { title: "Notes", projectPath }]]),
    onExternalFsMutated() {},
  });
  const message = { type: "detachSessionFile", chooseLinked: true, sessionKey: key };
  const oldWindow = vscode.window;
  t.after(() => { vscode.window = oldWindow; });
  let confirm = false;
  vscode.window = { ...oldWindow, showQuickPick: items => {
    assert.deepEqual(items.map(item => item.description), [file]);
    return confirm ? items[0] : undefined;
  } };
  await view._handleMessage(message);
  assert.deepEqual(getSessionExtraFiles(key, { baseHome: home }), [file]);
  confirm = true;
  await view._handleMessage(message);
  assert.deepEqual(getSessionExtraFiles(key, { baseHome: home }), []);
  assert.deepEqual(getSessionExtraFiles("claude:other", { baseHome: home }), [file]);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
});

test("repair a missing source link from the merged row without rewriting histories or accepting stale choices", async t => {
  const home = fixture(t);
  const { mergeSessionGroups, ungroupSession } = require("../../src/core/sessionGroups");
  const { getSessionExtraFiles, missingSessionLinks } = require("../../src/core/fileTreeSync");
  const key = "codex:target", source = "claude:origin", old = path.join(home, "lost.md"), next = path.join(home, "new.md");
  fs.writeFileSync(next, "manual replacement");
  mergeSessionGroups(key, [source], home);
  const ledger = path.join(home, ".multi-harness-hub", "session-extra-files.json");
  const original = JSON.stringify({ [source]: [old] });
  fs.writeFileSync(ledger, original);
  const row = { harness: "codex", id: "target", title: "Target", mergedSourceKeys: [source] };
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _registry: { _baseHome: home }, _visibleSessions: new Map([[key, row]]), onExternalFsMutated() {},
  });
  const sidebar = () => view._sidebarFiles({ projects: [], standaloneSessions: [row] }, [row]).standaloneSessions[0];
  assert.equal(sidebar().hasMissingLinks, true);
  assert.equal(JSON.stringify(sidebar()).includes(old), false);
  const previous = { workspace: vscode.workspace, window: vscode.window };
  t.after(() => Object.assign(vscode, previous));
  vscode.workspace = { ...previous.workspace, isTrusted: true };
  vscode.window = { ...previous.window, showQuickPick: items => items.find(i => i.description === old),
    showWarningMessage: () => "Locate…", showOpenDialog: () => undefined };
  const repair = () => view._handleMessage({ type: "detachSessionFile", sessionKey: key, chooseLinked: true });
  await repair();
  vscode.window.showOpenDialog = () => [{ scheme: "vscode-remote", fsPath: next }];
  await repair();
  vscode.window.showOpenDialog = () => { ungroupSession(key, home); return [{ scheme: "file", fsPath: next }]; };
  await repair();
  mergeSessionGroups(key, [source], home);
  vscode.window.showOpenDialog = () => { fs.writeFileSync(old, "restored"); return [{ scheme: "file", fsPath: next }]; };
  await repair();
  assert.equal(fs.readFileSync(ledger, "utf8"), original);
  assert.equal(fs.readFileSync(old, "utf8"), "restored");
  fs.unlinkSync(old);
  vscode.window.showOpenDialog = () => [{ scheme: "file", fsPath: next }];
  await repair();
  assert.equal(sidebar().hasMissingLinks, false);
  assert.deepEqual(getSessionExtraFiles(source, { baseHome: home }), [next]);
  assert.deepEqual(getSessionExtraFiles(key, { baseHome: home }), []);
  assert.equal(missingSessionLinks(home).size, 0);
  assert.equal(fs.readFileSync(next, "utf8"), "manual replacement");
});

test("project labels survive restart and only a confirmed folder rename changes the path", async t => {
  const home = fs.realpathSync(fixture(t));
  const dir = path.join(home, "Archive");
  const dest = path.join(home, "Physical");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "notes"), "original");
  const registry = new ProviderRegistry([], { baseHome: home });
  const { projectId } = await registry.promoteIndependentProject(null, { projectPath: dir });
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _registry: registry, _clientExpandedDirs: new Set([dir]),
    _manualSelection: { projectId, projectPath: dir, sessionKey: "" },
    pushState() {}, scheduleRefresh() {}, onExternalFsMutated() {},
  });
  const errors = [];
  const prompts = [];
  // 截获确认框，只有指定的测试步骤允许落盘。
  const originalWindow = vscode.window;
  t.after(() => { vscode.window = originalWindow; });
  vscode.window = { ...originalWindow, showErrorMessage: m => errors.push(m),
    showInputBox: () => "Physical",
    showWarningMessage: (_, options) => { prompts.push(options); },
  };
  const reload = () => new ProviderRegistry([], { baseHome: home }).loadAll().projects.map(p => [p.name, p.path]);
  await view._handleMessage({ type: "renameProject", projectId, projectPath: dir, newName: "Research" });
  assert.deepEqual(reload(), [["Research", dir]]);
  assert.equal(fs.existsSync(path.join(home, "Research")), false);
  assert.deepEqual(prompts, []);
  const request = { type: "renameProjectFolder", projectId, oldPath: dir };
  await view._handleMessage(request);
  await view._handleMessage({ type: "renameFsEntry", oldPath: dir, newName: "Physical" });
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(p => p.modal && p.detail.includes(dir) && p.detail.includes(dest)));
  assert.equal(fs.readFileSync(path.join(dir, "notes"), "utf8"), "original");
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(errors, []);
  vscode.window.showWarningMessage = (_, options, action) => action;
  await view._handleMessage({ ...request, projectId: "another" });
  assert.match(errors.pop(), /no longer available/);
  await view._handleMessage(request);
  assert.deepEqual(reload(), [["Research", dest]]);
  assert.equal(fs.readFileSync(path.join(dest, "notes"), "utf8"), "original");
  assert.deepEqual([...view._clientExpandedDirs], [dest]);
  const current = registry.loadAll().projects.find(p => p.path === dest);
  assert.deepEqual(view.getManualSelection(), { projectId: current.id, projectPath: dest, sessionKey: "" });
  assert.deepEqual(errors, []);

  // 父目录里还能看到已登记项目时，旧菜单和跨窗口消息也不能把项目送到废纸篓。
  await view._handleMessage({ type: "deleteFsEntry", targetPath: dest });
  assert.match(errors.pop(), /registered project/);
  assert.equal(fs.readFileSync(path.join(dest, "notes"), "utf8"), "original");

  // 确认过程中相同路径换成新目录，不能让旧请求改到替换件。
  vscode.window.showInputBox = () => "Renamed";
  vscode.window.showWarningMessage = (_, options, action) => {
    fs.renameSync(dest, dir);
    fs.mkdirSync(dest);
    return action;
  };
  await view._handleMessage({ ...request, projectId: current.id, oldPath: dest });
  assert.match(errors.pop(), /folder changed/);
  assert.ok(fs.existsSync(dest));
  assert.equal(fs.existsSync(path.join(home, "Renamed")), false);
  assert.equal(fs.readFileSync(path.join(dir, "notes"), "utf8"), "original");
});

// 仅在隔离目录中模拟登记、离线和旧窗口确认；不读取本机项目。
function offlineFixture(t) {
  const baseHome = fs.realpathSync(fixture(t));
  const projectPath = path.join(baseHome, "Missing");
  const memory = require("../../src/core/projectMemory");
  fs.mkdirSync(projectPath);
  const registered = memory.registerCustomProject({ projectPath, name: "Shared label", baseHome });
  assert.ok(registered.ok);
  const { diskIdentity } = Object.values(memory.readProjectTopology(baseHome).customProjects)[0];
  const request = { baseHome, projectPath, diskIdentity };
  const forget = () => memory.forgetUnavailableProject(request);
  const snapshot = () => fs.readFileSync(memory.resolveProjectTopologyStorePath(baseHome), "utf8");
  return { memory, request, forget, snapshot };
}

test("offline removal from the sidebar confirms only the displayed path and rechecks it after the prompt", async t => {
  const { request, snapshot } = offlineFixture(t);
  const { projectPath, baseHome } = request;
  fs.rmdirSync(projectPath);
  const registry = new ProviderRegistry([], { baseHome });
  const view = Object.assign(Object.create(AgentSessionsSidebarProvider.prototype), {
    _registry: registry, _lastWatchData: registry.loadAll(), pushState() {}, scheduleRefresh() {},
  });
  const before = snapshot();
  const prompts = [], errors = [];
  const previous = vscode.window;
  t.after(() => { vscode.window = previous; });
  vscode.window = { ...previous, showErrorMessage: m => errors.push(m),
    showWarningMessage: (_, options) => { prompts.push(options); } };
  const message = { type: "forgetOfflineProject", projectPath };
  await view._handleMessage({ ...message, projectPath: projectPath + "-other" });
  assert.equal(prompts.length, 0);
  await view._handleMessage(message);
  assert.ok(prompts[0].modal && prompts[0].detail.includes(projectPath));
  assert.equal(snapshot(), before);
  vscode.window.showWarningMessage = (_, options, action) => { fs.mkdirSync(projectPath); return action; };
  await view._handleMessage(message);
  assert.equal(errors.length, 1);
  assert.equal(snapshot(), before);
  fs.rmdirSync(projectPath);
  vscode.window.showWarningMessage = (_, options, action) => action;
  await view._handleMessage(message);
  assert.deepEqual(registry.loadAll().unavailableProjects, []);
  assert.deepEqual(JSON.parse(snapshot()).customProjects, {});
});

test("forgetting an offline project removes only its registration, even with duplicate labels", t => {
  const { memory, request, forget, snapshot } = offlineFixture(t);
  const { projectPath, baseHome } = request;
  const other = projectPath + "-other";
  fs.mkdirSync(other);
  const file = path.join(other, "notes");
  fs.writeFileSync(file, "original");
  assert.ok(memory.assignSessionToProject({ harness: "codex", sessionId: "other",
    projectPath: other, projectName: "Shared label", baseHome }).ok);
  fs.rmdirSync(projectPath);
  const expected = JSON.parse(snapshot());
  const key = Object.keys(expected.customProjects).find(k => expected.customProjects[k].path === projectPath);
  delete expected.customProjects[key];
  const aliases = memory.readProjectAliases(baseHome);
  assert.deepEqual(forget(), { ok: true, projectPath });
  assert.deepEqual(JSON.parse(snapshot()), expected);
  assert.deepEqual(memory.readProjectAliases(baseHome), aliases);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
  assert.equal(forget().ok, false);
});

test("offline removal rechecks the registration, recoverable moves and replacement folders", t => {
  const { memory, request, forget, snapshot } = offlineFixture(t);
  const { projectPath, baseHome } = request;
  const before = snapshot();
  assert.equal(forget().ok, false);
  const moved = projectPath + "-moved";
  fs.renameSync(projectPath, moved);
  assert.equal(forget().ok, false);
  fs.rmdirSync(moved);
  fs.mkdirSync(projectPath);
  fs.writeFileSync(path.join(projectPath, "replacement"), "keep");
  assert.equal(forget().ok, false);
  assert.equal(fs.readFileSync(path.join(projectPath, "replacement"), "utf8"), "keep");
  fs.rmSync(projectPath, { recursive: true });
  assert.equal(memory.forgetUnavailableProject({ ...request, diskIdentity: "stale" }).ok, false);
  const pending = path.join(path.dirname(memory.resolveProjectTopologyStorePath(baseHome)), "pending-project-move.json");
  fs.writeFileSync(pending, "{}");
  assert.equal(forget().ok, false);
  assert.equal(fs.readFileSync(pending, "utf8"), "{}");
  assert.equal(snapshot(), before);
});

test("offline removal cannot silently reassign nested projects or linked conversations", t => {
  for (const dependency of ["project", "session", "prior path"]) {
    const { memory, request, forget, snapshot } = offlineFixture(t);
    const { projectPath, baseHome } = request;
    if (dependency === "project") {
      const child = path.join(projectPath, "Child");
      fs.mkdirSync(child);
      assert.ok(memory.registerCustomProject({ projectPath: child, baseHome }).ok);
    } else {
      const prior = dependency === "prior path";
      const linked = prior ? path.join(baseHome, "Former") : projectPath;
      if (prior) fs.mkdirSync(linked);
      assert.ok(memory.assignSessionToProject({ harness: "codex", sessionId: "linked",
        projectPath: linked, onlyIfUnassigned: true, baseHome }).ok);
      if (prior) {
        const { resolvePathRemapStorePath } = require("../../src/core/fileTreeSync");
        fs.rmdirSync(linked);
        fs.writeFileSync(resolvePathRemapStorePath(baseHome), JSON.stringify({ remaps: { [linked]: { to: projectPath } } }));
      }
    }
    fs.rmSync(projectPath, { recursive: true });
    const before = snapshot();
    assert.match(forget().error, /linked projects or conversations/);
    assert.equal(snapshot(), before);
  }
});

test("failed or unavailable Trash leaves the original file in place", async (t) => {
  const file = path.join(fixture(t), "notes");
  fs.writeFileSync(file, "original");
  // 模拟能构造文件 URI 但回收站写入失败的宿主。
  const failed = { Uri: { file: (p) => p }, workspace: { fs: { delete: async () => { throw Error("Trash failed"); } } } };
  for (const api of [failed, null]) {
    await assert.rejects(removePathWithTrash(api, file), /Trash/);
    assert.equal(fs.readFileSync(file, "utf8"), "original");
  }
});

test("orphan cleanup previews, rechecks confirmed IDs and preserves other hosts", async (t) => {
  const { dir, openDb } = databaseFixture(t);
  const provider = Object.create(CodexProvider.prototype);
  provider._stateDb = path.join(dir, "state.sqlite");
  provider._legacyDb = path.join(dir, "catalog.sqlite");
  // 用空操作隔离提供器缓存刷新。
  provider.invalidateCache = () => {};
  const state = openDb(provider._stateDb);
  const catalog = openDb(provider._legacyDb);
  state.exec("CREATE TABLE threads (id TEXT)");
  catalog.exec("CREATE TABLE local_thread_catalog (host_id TEXT, thread_id TEXT)");
  const insert = catalog.prepare("INSERT INTO local_thread_catalog VALUES (?, ?)");
  for (const id of ["returned", "approved", "unselected"]) insert.run("local", id);
  insert.run("remote", "approved");
  assert.equal(provider.listOrphanedCatalogEntries().length, 3);
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  // 提供假模型注册表及空的加载结果。
  view._registry = { get: () => provider, invalidateAll() {}, loadAll: () => ({}) };
  // 模拟用户取消选择。
  vscode.window.showQuickPick = async () => undefined;
  assert.deepEqual(await view.cleanOrphanedRecordsInteractive(), { cleaned: 0 });
  assert.equal(catalog.prepare("SELECT count(*) AS n FROM local_thread_catalog").get().n, 4);
  state.exec("INSERT INTO threads VALUES ('returned')");
  assert.deepEqual(provider.reconcileOrphanedCatalogEntries(["approved", "returned"]).prunedIds, ["approved"]);
  assert.deepEqual(catalog.prepare("SELECT host_id || ':' || thread_id AS k FROM local_thread_catalog ORDER BY k").all().map((r) => r.k),
    ["local:returned", "local:unselected", "remote:approved"]);
});

test("project deletion reports every child and retains the project on partial failure", async (t) => {
  const registry = Object.create(ProviderRegistry.prototype);
  registry._baseHome = fixture(t);
  // 为测试提供空项目与会话快照。
  registry.loadAll = () => ({ projects: [], sessions: [] });
  // 跳过缓存刷新以隔离删除流程。
  registry.invalidateAll = () => {};
  // 记录对注册表的会话删除请求。
  registry.deleteSession = async (_, { sessionId }) => {
    if (sessionId === "locked") throw Error("locked by writer");
    return { ok: true };
  };
  const sessions = ["locked", "removed"].map((id) => ({ id, harness: "codex" }));
  const result = await registry.deleteProject(null, { sessions, sessionAction: "delete" });
  assert.equal(result.ok, false);
  assert.match(result.error, /locked by writer/);
  assert.deepEqual(result.sessionResults.map((s) => [s.id, s.ok]), [["locked", false], ["removed", true]]);
});

test("selection feedback resumes only a session belonging to the editor project", async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, "index.js");
  fs.writeFileSync(file, "const x = 1;");
  const pos = { line: 0 };
  vscode.window.activeTextEditor = {
    // 向编辑器选择区提供固定内容。
    document: { uri: { scheme: "file", fsPath: file }, lineAt: () => ({ text: "const x = 1;" }) },
    selection: { start: pos, end: pos, active: pos, isEmpty: true },
  };
  // 向宿主返回测试文件所属的工作区。
  vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: dir } });
  // 模拟用户输入审查提示。
  vscode.window.showInputBox = async () => "rename x";
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  view._activeHarness = "codex";
  view._currentOpenSessionKey = "codex:active";
  // 在测试视图中忽略待启动会话清理。
  view.clearPendingStandaloneLaunch = () => {};
  // 立即运行进入审查队列的任务。
  view._reviewCoord = { enqueue: (_, run) => run() };
  for (const [projectPath, expected] of [[dir + "-other", ""], [dir, "active"]]) {
    view._registry = {
      // 返回测试采用的模型名称。
      getLabel: () => "Codex",
      // 返回包含活动会话的测试提供器及其快照。
      get: () => ({ invalidateCache() {}, getSnapshot: () => ({ sessions: [{ id: "active", projectPath }] }) }),
      // 记录用于审查请求的会话及提示参数。
      sendPrompt: async (_, __, ___, args) => {
        assert.equal(args.sessionId, expected);
        assert.equal(args.projectPath, dir);
        return { ok: true };
      },
    };
    await view.sendSelectionFeedbackToActiveAi();
  }
});

test("partial project deletion clears only successful session references", async () => {
  const sessions = ["kept", "removed"].map((id) => ({ id, harness: "codex" }));
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  const cleared = [];
  // 模拟用户确认删除操作。
  vscode.window.showWarningMessage = async (_, __, action) => action;
  // 记录从界面状态清除的会话。
  view._clearRemovedSessionRefs = (harness, id) => cleared.push([harness, id]);
  // 在测试中同步执行视图变更。
  view._runMutation = (run) => run();
  view._registry = {
    // 返回测试项目使用的模型名称。
    getLabel: () => "Codex",
    // 返回待删除项目及其会话。
    loadAll: () => ({ projects: [{ id: "project", sessions }] }),
    // 模拟项目中仅部分会话删除成功的结果。
    deleteProject: async () => ({
      ok: false,
      sessionResults: sessions.map((s) => ({ ...s, ok: s.id === "removed" })),
    }),
  };
  await view._handleDeleteProject({ projectId: "project", harness: "codex", sessionCount: 2 });
  assert.deepEqual(cleared, [["codex", "removed"]]);
});

// 创建可在指定调用次数模拟取消操作的回收站。
function controlledTrash(dir) {
  const calls = [];
  const control = { fail: 0, calls };
  const bin = path.join(dir, "trash");
  fs.mkdirSync(bin);
  control.api = {
    // 通过临时文件路径模拟 VS Code URI。
    Uri: { file: (file) => file },
    // 记录移入回收站的顺序并按需模拟取消。
    workspace: { fs: { delete: async (file, options) => {
      assert.equal(options.useTrash, true);
      assert.ok(path.resolve(file).startsWith(dir + path.sep));
      calls.push(file);
      if (calls.length === control.fail) throw Error("Trash cancelled");
      fs.renameSync(file, path.join(bin, String(calls.length)));
    } } },
  };
  return control;
}

test("Codex preserves all indexes on partial Trash and retries without deleting replacement payloads", async (t) => {
  const { dir: root, openDb } = databaseFixture(t);
  const provider = Object.create(CodexProvider.prototype);
  provider._rootDir = root;
  provider._stateDb = path.join(root, "state.sqlite");
  provider._indexPath = path.join(root, "session_index.jsonl");
  provider._globalStatePath = path.join(root, "global.json");
  // 隔离测试不依赖扩展缓存。
  provider.invalidateCache = () => {};
  // 跳过没有桌面窗口的侧栏导航。
  provider._navigateSideChatAway = async () => {};
  const db = openDb(provider._stateDb);
  db.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT, attached_thread_parent_id TEXT)");
  for (const id of ["parent", "child"]) {
    const file = path.join(root, id + ".jsonl");
    fs.writeFileSync(file, id);
    db.prepare("INSERT INTO threads VALUES(?, ?, ?)").run(id, file, id === "child" ? "parent" : "");
  }
  fs.writeFileSync(provider._indexPath, '{"id":"parent"}\n{"id":"child"}\n');
  const trash = controlledTrash(root);
  trash.fail = 2;
  const first = await provider.deleteSession(trash.api, { sessionId: "parent" });
  assert.equal(first.ok, false);
  assert.match(first.error, /1 file\(s\) processed.*Trash cancelled/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads").get().n, 2);
  assert.match(fs.readFileSync(provider._indexPath, "utf8"), /parent/);
  const moved = trash.calls[0];
  fs.writeFileSync(moved, "replacement");
  const withReplacement = await provider.deleteSession(trash.api, { sessionId: "parent" });
  assert.match(withReplacement.error, /changed during deletion/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads").get().n, 2);
  const preserved = path.join(root, "replacement-kept");
  fs.renameSync(moved, preserved);
  db.exec("CREATE TRIGGER busy BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT, 'busy writer'); END");
  const failedCommit = await provider.deleteSession(trash.api, { sessionId: "parent" });
  assert.match(failedCommit.error, /busy writer/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads").get().n, 2);
  db.exec("DROP TRIGGER busy");
  const second = await provider.deleteSession(trash.api, { sessionId: "parent" });
  assert.equal(second.ok, true, second.error);
  assert.equal(trash.calls.filter((file) => file === moved).length, 1);
  assert.equal(fs.readFileSync(preserved, "utf8"), "replacement");
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads").get().n, 0);
});

test("Antigravity retains both root indexes on Trash or second-database failure and retries once", async (t) => {
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const { dir, openDb } = databaseFixture(t);
  const p = Object.create(AntigravityProvider.prototype);
  p._rootDir = path.join(dir, "antigravity");
  const cliRoot = path.join(dir, "antigravity-cli");
  const roots = [p._rootDir, cliRoot];
  p._brainDir = path.join(p._rootDir, "brain");
  p._cliBrainDir = path.join(cliRoot, "brain");
  p._annotationsDir = path.join(p._rootDir, "annotations");
  p._conversationsDir = path.join(p._rootDir, "conversations");
  // 限定原生数据扫描到本测试的两个目录。
  p._collectAppDataRoots = () => roots;
  // 单独验证两个数据库的提交顺序。
  p._recordDeletedTombstones = () => {};
  // 临时适配器无须刷新界面缓存。
  p.invalidateCache = () => {};
  const dbs = roots.map((root) => {
    fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(root, "conversations", "chat.pb"), "payload");
    const db = openDb(path.join(root, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT); INSERT INTO conversation_summaries VALUES('chat')");
    return db;
  });
  p._dbPath = path.join(p._rootDir, "conversation_summaries.db");
  const trash = controlledTrash(dir);
  trash.fail = 2;
  // 使用相同的会话标识重试删除。
  const run = () => p.deleteSession(trash.api, { sessionId: "chat" });
  assert.match((await run()).error, /Trash cancelled/);
  // 分别读取两个摘要数据库的记录数。
  const counts = () => dbs.map((db) => db.prepare("SELECT count(*) AS n FROM conversation_summaries").get().n);
  assert.deepEqual(counts(), [1, 1]);
  dbs[1].exec("CREATE TRIGGER fail BEFORE DELETE ON conversation_summaries BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END");
  assert.match((await run()).error, /storage unavailable/);
  assert.deepEqual(counts(), [1, 1]);
  const calls = trash.calls.length;
  dbs[1].exec("DROP TRIGGER fail");
  const last = await run();
  assert.equal(last.ok, true, last.error);
  assert.deepEqual(counts(), [0, 0]);
  assert.equal(trash.calls.length, calls);
});

test("a failed session deletion offers Retry and reports completion only after success", async () => {
  const messages = [];
  // 记录失败通知并模拟用户选择重试。
  vscode.window.showErrorMessage = async (message, action) => {
    messages.push(message);
    return action;
  };
  // 记录状态栏反馈以核对成功消息的时序。
  vscode.window.setStatusBarMessage = (message) => messages.push(message);
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  // 隔离测试不触发项目快照刷新。
  view._registry = { invalidateAll() {} };
  // 测试界面不安排后台刷新。
  view.pushState = view.scheduleRefresh = () => {};
  let count = 0;
  await view._runMutation(async () => {
    count++;
    return count === 1 ? { ok: false, retryable: true, error: "Trash cancelled" } : { ok: true };
  }, "Removed", "Failed");
  assert.equal(count, 2);
  assert.deepEqual(messages, ["Failed: Trash cancelled", "Removed"]);
});

test("resume after Trash moved a file before its success was recorded", async (t) => {
  const { trashSessionFiles } = require("../../src/core/sessionTrash");
  const dir = fixture(t);
  const original = path.join(dir, "unconfirmed.jsonl");
  const backup = path.join(dir, "in-trash");
  fs.writeFileSync(original, "original payload");
  const calls = [];
  const api = {
    // 将测试 URI 映射回临时文件。
    Uri: { file: (file) => file },
    workspace: { fs: {
      // 模拟宿主已移动文件但扩展尚未收到操作成功回执。
      delete: async (file) => {
        calls.push(file);
        fs.renameSync(file, backup);
        throw Error("Host disconnected after moving file");
      },
    } },
  };
  let finalized = 0;
  // 只有所有回执都能确认时才允许提交索引。
  const finish = () => { finalized++; return { ok: true }; };
  assert.equal((await trashSessionFiles(api, dir, "chat", [original], finish)).ok, false);
  fs.writeFileSync(original, "replacement");
  const rejected = await trashSessionFiles(api, dir, "chat", [], finish);
  assert.match(rejected.error, /ownership changed/);
  assert.equal(fs.readFileSync(original, "utf8"), "replacement");
  assert.equal(finalized, 0);
  fs.renameSync(original, path.join(dir, "replacement-kept"));
  const retried = await trashSessionFiles(api, dir, "chat", [], finish);
  assert.equal(retried.ok, true, retried.error);
  assert.equal(finalized, 1);
  assert.deepEqual(calls, [original]);
  assert.equal(fs.readFileSync(backup, "utf8"), "original payload");
});

test("Codex validates rollout metadata before starting a deletion", (t) => {
  const { dir: root, openDb } = databaseFixture(t);
  const provider = Object.create(CodexProvider.prototype);
  provider._rootDir = root;
  provider._stateDb = path.join(root, "state.sqlite");
  provider._indexPath = path.join(root, "session_index.jsonl");
  const db = openDb(provider._stateDb);
  db.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?, ?)").run("chat", provider._indexPath);
  assert.throws(() => provider._collectThreadFamily("chat", "", true), /Invalid Codex rollout path/);
});

test("project removal confirms native chat count and stops on equal-count membership changes", async t => {
  const registry = Object.create(ProviderRegistry.prototype);
  registry._baseHome = fixture(t);
  const project = { id: "proj", path: registry._baseHome, name: "Fixture",
    backingProjects: [], sessions: [{ harness: "codex", id: "target" }, { harness: "claude", id: "source" }] };
  registry.loadAll = () => ({ projects: [project], sessions: project.sessions });
  registry.deleteSession = () => assert.fail("Unconfirmed chat deleted");
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  view._registry = registry;
  let result;
  view._runMutation = async mutate => { result = await mutate(); };
  const previous = vscode.window.showWarningMessage;
  t.after(() => { vscode.window.showWarningMessage = previous; });
  vscode.window.showWarningMessage = async (message, options, approve) => {
    assert.equal(approve, "Delete Project & Chats (2)");
    project.sessions = [project.sessions[0], { harness: "claude", id: "moved-in" }];
    return approve;
  };
  await view._handleDeleteProject({ projectId: "proj", sessionCount: 1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /changed/);
  assert.deepEqual(result.sessionResults, []);
});

test("retry retains the native index when a writer recreated an already trashed payload", async t => {
  const { trashSessionFiles } = require("../../src/core/sessionTrash");
  const dir = fixture(t);
  const payload = path.join(dir, "session.jsonl");
  fs.writeFileSync(payload, "original");
  const api = { Uri: { file: f => f }, workspace: { fs: { delete: async f => {
    fs.renameSync(f, path.join(dir, "trashed"));
  } } } };
  assert.equal((await trashSessionFiles(api, dir, "chat", [payload],
    () => ({ ok: false, error: "index busy" }))).ok, false);
  fs.writeFileSync(payload, "continued session");
  let finalized = 0;
  const finish = () => { finalized++; return { ok: true }; };
  assert.match((await trashSessionFiles(api, dir, "chat", [payload], finish)).error, /changed during deletion/);
  assert.equal(finalized, 0);
  assert.equal(fs.readFileSync(payload, "utf8"), "continued session");
  fs.renameSync(payload, path.join(dir, "kept"));
  assert.equal((await trashSessionFiles(api, dir, "chat", [], finish)).ok, true);
  assert.equal(finalized, 1);
});

test("project and attachment mutations preserve unreadable or malformed ledgers", t => {
  const home = fixture(t);
  const { _mutateProjectTopology, resolveProjectTopologyStorePath } = require("../../src/core/projectFolderStore");
  const { detachSessionFile } = require("../../src/core/fileTreeSync");
  const stores = [
    { path: resolveProjectTopologyStorePath(home), invalid: '{"version":1,"sessionOverrides":[]}',
      mutate: () => _mutateProjectTopology(home, data => { data.hiddenProjects.push("project"); }) },
    { path: path.join(home, ".multi-harness-hub", "session-extra-files.json"), invalid: '{"__hidden":{"claude:chat":1}}',
      mutate: () => detachSessionFile("claude:chat", path.join(home, "report.md"), home) },
  ];
  for (const store of stores) {
    store.mutate(); // A genuinely new ledger can still be created.
    const backup = path.join(home, "external-editor-save.tmp");
    fs.copyFileSync(store.path, backup, fs.constants.COPYFILE_EXCL);
    for (const bad of ["", '{"incomplete":', "null", store.invalid]) {
      fs.writeFileSync(store.path, bad);
      assert.throws(store.mutate, /Cannot update/);
      assert.equal(fs.readFileSync(store.path, "utf8"), bad);
    }
    fs.unlinkSync(store.path);
    fs.mkdirSync(store.path);
    assert.throws(store.mutate, /Cannot update/);
    assert.doesNotThrow(() => fs.rmdirSync(store.path), "the rejected mutation must leave the empty directory intact");
    fs.renameSync(backup, store.path);
    assert.doesNotThrow(store.mutate);
  }
});

test("renaming projects, tracking moves and appending handoffs preserve damaged ledgers", t => {
  const home = fixture(t);
  const memory = require("../../src/core/projectMemory");
  const files = require("../../src/core/fileTreeSync");
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const name = { projectPath: project, newName: "Original", baseHome: home };
  const source = path.join(project, "report-before.md");
  const destination = path.join(project, "report.md");
  fs.writeFileSync(destination, "example");
  const event = () => memory.recordProjectCoordinationEvent(project, { note: "handoff" }, { baseHome: home });
  const stores = [
    [memory.resolveProjectAliasStorePath(home), () => memory.writeProjectAlias(name), "[]"],
    [files.resolvePathRemapStorePath(home), () => files.recordPathRemap(source, destination, home), '{"remaps":null}'],
    [memory.resolveProjectMemoryPaths(project, "", home).ledgerFile, event, "{}"],
  ];
  for (const [file, update, wrongShape] of stores) {
    update();
    const original = fs.readFileSync(file);
    for (const broken of ['{"truncated":', wrongShape]) {
      fs.writeFileSync(file, broken);
      assert.throws(update, /Cannot update/);
      assert.equal(fs.readFileSync(file, "utf8"), broken);
    }
    fs.writeFileSync(file, original);
    assert.doesNotThrow(update);
  }
});

test("independent processes retain each project handoff and the most recent twenty events", async t => {
  const home = fixture(t);
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const memory = require("../../src/core/projectMemory");
  const program = `
    const [mod, project, home, number] = process.argv.slice(1);
    const { recordProjectCoordinationEvent } = require(mod);
    for (let i = 0; i < 3; i++)
      recordProjectCoordinationEvent(project, { note: number + "-" + i }, { baseHome: home });
  `;
  const run = require("node:util").promisify(require("node:child_process").execFile);
  const workers = Array.from({ length: 6 }, (_, i) => run(process.execPath, [
    "-e", program, require.resolve("../../src/core/projectMemory"), project, home, String(i),
  ]));
  const outcomes = await Promise.allSettled(workers);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  const notes = memory.readProjectCoordinationLedger(project, "", home).map(e => e.note);
  assert.equal(new Set(notes).size, 18);
  for (let i = 0; i < 4; i++) memory.recordProjectCoordinationEvent(project, { note: "next-" + i }, { baseHome: home });
  const limited = memory.readProjectCoordinationLedger(project, "", home);
  assert.equal(limited.length, 20);
  assert.deepEqual(limited.slice(0, 4).map(e => e.note), ["next-3","next-2","next-1","next-0"]);
});

test("worktree discovery can read Git metadata without overwriting a damaged placement map", t => {
  const home = fixture(t);
  const git = require("../../src/core/gitWorkspace");
  const run = require("node:child_process").execFileSync;
  const main = path.join(home, "main");
  const linked = path.join(home, "linked");
  fs.mkdirSync(main);
  const options = { stdio: "ignore" };
  run("git", ["init", "-q", main], options);
  run("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "fixture"], options);
  run("git", ["-C", main, "worktree", "add", "--detach", linked], options);
  const file = git.resolveWorktreePlacementsPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{incomplete");
  // Windows 上 Git 可以返回长路径，而临时目录来自同一目录的 8.3 短名。
  const found = fs.statSync(git.resolveMainGitRepoRoot(linked, home), { bigint: true });
  const expected = fs.statSync(main, { bigint: true });
  assert.ok(found.isDirectory());
  assert.deepEqual([found.dev, found.ino], [expected.dev, expected.ino]);
  assert.equal(fs.readFileSync(file, "utf8"), "{incomplete");
});
