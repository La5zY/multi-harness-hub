// 验证会话组持久化、来源链接和项目活动状态
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { resolveSessionGroupsPath, readSessionGroups, readGroupsForNavigation, mergeSessionGroups, ungroupSession } = require("../../src/core/sessionGroups");

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-session-group-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("merged groups flatten transitively and retries and reverse links preserve the representative", t => {
  const home = temporaryHome(t);
  const target = "codex:target";
  const a = "codex:a", b = "claude:a", c = "antigravity:c";
  mergeSessionGroups(b, [c], home);
  mergeSessionGroups(target, [a], home);
  const expected = [{ targetKey: target, sourceKeys: [a, b, c] }];
  assert.deepEqual(mergeSessionGroups(a, [c, c, a], home), expected);
  assert.throws(() => mergeSessionGroups(a, ["claude:another"], home, { requireTargetRoot: true }), /Refresh/);
  assert.deepEqual(readSessionGroups(home), expected);
  const stat = fs.statSync(resolveSessionGroupsPath(home));
  assert.deepEqual(mergeSessionGroups(c, [target], home), expected);
  assert.equal(fs.statSync(resolveSessionGroupsPath(home)).ino, stat.ino);
  assert.deepEqual(readSessionGroups(home), expected);
  assert.deepEqual(ungroupSession(a, home), [{ targetKey: target, sourceKeys: [b, c] }]);
  assert.deepEqual(ungroupSession(target, home), []);
  assert.deepEqual(ungroupSession(target, home), []);
});

test("invalid keys and damaged group files cannot overwrite prior state", t => {
  const home = temporaryHome(t);
  const file = resolveSessionGroupsPath(home);
  assert.deepEqual(readSessionGroups(home), []);
  assert.throws(() => mergeSessionGroups("codex:a", ["../bad"], home), /Invalid native/);
  assert.equal(fs.existsSync(file), false);
  mergeSessionGroups("codex:a", ["codex:b"], home);
  const group = { targetKey: "codex:a", sourceKeys: ["codex:a"] };
  for (const corrupt of ["{", JSON.stringify({ version: 2 }), JSON.stringify({ version: 1, groups: [group] })]) {
    require("../../src/core/fileStore").atomicWriteTextSync(file, corrupt);
    assert.deepEqual(readGroupsForNavigation(home), []);
    assert.throws(() => ungroupSession("codex:a", home));
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
  }
});

test("concurrent Hub windows preserve every added native session", async t => {
  const home = temporaryHome(t);
  const core = require.resolve("../../src/core/sessionGroups");
  const sources = Array.from({ length: 8 }, (_, i) => "codex:child-" + i);
  const code = 'require(process.argv[1]).mergeSessionGroups("codex:target", [process.argv[2]], process.argv[3])';
  await Promise.all(sources.map(key => promisify(execFile)(process.execPath, ["-e", code, core, key, home])));
  const groups = readSessionGroups(home);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].sourceKeys.sort(), sources);
});

test("sidebar collapses both scopes, follows native source focus and keeps genuine group activity", () => {
  const { projectSessionGroups } = require("../../src/core/sessionGroupProjection");
  const target = { harness: "codex", id: "target", activityState: "", belongsToRealProject: true };
  const source = { harness: "codex", id: "source", activityState: "running" };
  const data = { sessions: [source, target], standaloneSessions: [source], projects: [{ sessions: [target] }],
    counts: { all: 2, codex: 2, claude: 0 } };
  const groups = [{ targetKey: "codex:target", sourceKeys: ["codex:source", "codex:archived"] }];
  const view = projectSessionGroups(data, groups, "codex:source");
  assert.equal(view.activeSessionKey, "codex:target");
  assert.equal(view.data.projects[0].sessions[0].activityState, "running");
  assert.deepEqual(view.data.sessions[0].mergedSourceKeys, groups[0].sourceKeys);
  assert.deepEqual(view.data.standaloneSessions, []);
  assert.deepEqual(view.data.counts, { all: 1, codex: 1, claude: 0 });
  assert.equal(data.projects[0].sessions[0].activityState, "");
  const missingTarget = { ...data, sessions: [source] };
  assert.equal(projectSessionGroups(missingTarget, groups, "codex:source").data, missingTarget);
  assert.equal(projectSessionGroups(data, [], "").data, data);
});

test("project projection links each remote target once without transferring files, counts, activity or selection", () => {
  const { projectSessionGroups } = require("../../src/core/sessionGroupProjection");
  const target = { harness: "codex", id: "shared", title: "Main", projectName: "Project", filesRootPath: "/B", files: ["private.md"] };
  const first = { harness: "claude", id: "shared", activityState: "running", filesRootPath: "/A" };
  const second = { harness: "antigravity", id: "other" };
  const local = { harness: "claude", id: "local" };
  const outside = { harness: "codex", id: "outside" };
  const data = {
    sessions: [target, first, second, local, outside],
    projects: [
      { name: "Project", path: "/A", sessions: [first, second] },
      { name: "Project", path: "/B", sessions: [target, local] },
      { isVirtual: true, sessions: [outside] },
    ],
    standaloneSessions: [outside],
    counts: { all: 5, codex: 2, claude: 2, antigravity: 1 },
  };
  const group = { targetKey: "codex:shared", sourceKeys: ["claude:shared", "antigravity:other", "claude:local", "codex:outside"] };
  const { data: projected, activeSessionKey } = projectSessionGroups(data, [group], "");
  assert.equal(activeSessionKey, "");
  assert.deepEqual(projected.projects[0].mergedLinks, [{ harness: "codex", id: "shared", title: "Main", projectName: "Project" }]);
  assert.deepEqual(projected.projects[0].sessions, []);
  assert.equal(projected.projects[0].nativeActivity, "running");
  assert.equal(projected.projects[1].nativeActivity, "");
  assert.equal(projected.projects[1].mergedLinks, undefined);
  assert.equal(projected.projects[2].mergedLinks, undefined);
  assert.equal(projected.projects[1].sessions[0].filesRootPath, "/B");
  assert.equal(projected.projects[1].sessions[0].activityState, "running");
  assert.deepEqual(projected.counts, { all: 1, codex: 1, claude: 0, antigravity: 0 });
  assert.deepEqual(data.projects[0].sessions, [first, second]);
  // 目标移除时恢复来源；来源离线也不能凭分组文件凭空生成链接。
  const noTarget = { ...data, sessions: data.sessions.slice(1) };
  assert.deepEqual(projectSessionGroups(noTarget, [group]).data.projects[0].sessions, [first, second]);
  const noSource = { ...data, sessions: [target, local] };
  assert.equal(projectSessionGroups(noSource, [group]).data.projects[0].mergedLinks, undefined);
  const standalone = projectSessionGroups(data, [{ targetKey: "codex:outside", sourceKeys: ["claude:shared"] }]);
  assert.equal(standalone.data.projects[0].mergedLinks[0].id, "outside");
  assert.equal(standalone.data.standaloneSessions[0].id, "outside");
});

// 文件只在筛选视图汇总，不能改变原生归属、Git 计数或磁盘内容。
test("merged file filters follow both projects, deduplicate real files and undo without transferring anything", t => {
  const { projectSessionGroups } = require("../../src/core/sessionGroupProjection");
  const { enrichHubDataWithGit } = require("../../src/core/gitWorkspace");
  const home = temporaryHome(t);
  const root = path.join(home, "Main");
  const other = path.join(root, "Nested");
  const create = (dir, name) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
    return { path: file, kind: "edited" };
  };
  const shared = create(root, "src/index.js");
  const local = create(root, "src/new.js");
  const incoming = create(other, "docs/index.js");
  const alias = path.join(other, "docs/alias.js");
  fs.linkSync(shared.path, alias);
  const target = { harness: "codex", id: "target", files: [], filesRootPath: root };
  const source = { harness: "claude", id: "a", title: "Earlier", files: [shared, local], filesRootPath: root };
  const remote = { harness: "antigravity", id: "b", title: "Other", filesRootPath: other,
    files: [{ path: path.dirname(incoming.path), isDir: true, linked: true }] };
  const data = {
    sessions: [target, source, remote],
    projects: [
      { id: "p", name: "Project", sessions: [target, source], canOpenFolder: true, path: root },
      { id: "q", name: "Other project", sessions: [remote], canOpenFolder: true, path: other },
    ],
  };
  const snapshot = () => {
    const native = enrichHubDataWithGit(data);
    const original = JSON.stringify(native);
    const projected = projectSessionGroups(native, readSessionGroups(home)).data;
    assert.equal(JSON.stringify(native), original);
    return projected;
  };
  const flatten = node => node.files.concat(node.dirs.flatMap(flatten));
  mergeSessionGroups("codex:target", ["claude:a", "antigravity:b"], home);
  const first = snapshot().sessions[0];
  assert.equal(first.fileTree?.isProjectRoot, true);
  assert.equal(first.fileTree.fileCount, 3);
  assert.equal(first.fileTree.inheritedCount, 3);
  assert.deepEqual(first.files, []);
  assert.ok(flatten(first.fileTree).every(file => file.inherited));
  assert.equal(first.fileTree.dirs.find(node => node.path === path.dirname(local.path)).inherited, true);
  const linked = first.fileTree.dirs.find(node => node.isExternalGroup);
  assert.equal(linked.path, "");
  assert.equal(linked.inherited, true);
  assert.equal(linked.dirs[0].path, path.dirname(incoming.path));
  assert.equal(linked.dirs[0].files[0].inheritedFrom[0].projectPath, other);
  assert.equal(linked.dirs[0].files[0].inheritedFrom[0].title, remote.title);

  const later = create(other, "docs/nested/index.js");
  target.files.push(shared, create(root, "src/later.js"));
  const refreshed = snapshot();
  const tree = refreshed.projects[0].sessions[0].fileTree;
  assert.equal(tree.fileCount, 5);
  assert.equal(tree.inheritedCount, 3);
  assert.equal(tree.dirs.find(node => node.path === path.dirname(local.path)).containsInherited, true);
  const files = flatten(tree);
  assert.equal(files.filter(file => file.name === "index.js").length, 3);
  assert.ok(files.some(file => file.path === later.path && file.inherited));
  assert.ok(!files.some(file => file.path === alias));
  const both = files.find(file => file.path === shared.path);
  assert.ok(!both.inherited);
  assert.deepEqual(both.inheritedFrom.map(info => info.sessionKey), ["claude:a", "antigravity:b"]);
  assert.equal(refreshed.sessions[0].files.length, 2);
  assert.equal(refreshed.sessions[0].gitDirtyCount, 0);
  assert.equal(refreshed.projects[1].mergedLinks.length, 1);

  fs.unlinkSync(local.path);
  assert.equal(snapshot().sessions[0].fileTree.fileCount, 4);
  ungroupSession("antigravity:b", home);
  assert.equal(snapshot().sessions[0].fileTree.fileCount, 2);
  ungroupSession("codex:target", home);
  const restored = snapshot();
  assert.equal(restored.sessions.length, 3);
  assert.equal(restored.projects[1].sessions[0].id, "b");
  assert.ok(flatten(restored.sessions[0].fileTree).every(file => !file.inheritedFrom));
  assert.equal(fs.readFileSync(later.path, "utf8"), "docs/nested/index.js");
  assert.equal(fs.readFileSync(alias, "utf8"), "src/index.js");
});

// 独立会话可以浏览工作目录。合并只能继承明确使用、关联或由关联目录展开的资料。
test("standalone groups exclude mirror neighbours and retain linked directory structure and native Git state", t => {
  const { projectSessionGroups } = require("../../src/core/sessionGroupProjection");
  const { enrichHubDataWithGit } = require("../../src/core/gitWorkspace");
  const home = temporaryHome(t);
  const folder = path.join(home, "Docs");
  const nested = path.join(folder, "nested");
  fs.mkdirSync(nested, { recursive: true });
  const own = path.join(home, "mine.md");
  const second = path.join(home, "second.md");
  const later = path.join(nested, "other.md");
  const sibling = path.join(home, "private.md");
  const first = path.join(folder, "first.md");
  for (const file of [own, second, sibling, first, later]) fs.writeFileSync(file, "data");
  const target = { harness: "codex", id: "target", filesRootPath: home, files: [{ path: own }] };
  const source = { harness: "claude", id: "source", filesRootPath: home, files: [{ path: first }, { path: later }] };
  const group = [{ targetKey: "codex:target", sourceKeys: ["claude:source"] }];
  const sessions = [target, source];
  const project = () => {
    const data = enrichHubDataWithGit({ projects: [], sessions, standaloneSessions: sessions });
    const child = data.sessions[1].files.find(f => f.path === later);
    child.gitStatus = "M";
    return projectSessionGroups(data, group).data.standaloneSessions[0];
  };
  const merged = project();
  assert.equal(merged.fileTree.fileCount, 3);
  assert.equal(merged.fileTree.dirtyCount, 0);
  assert.ok(!JSON.stringify(merged).includes(sibling));
  assert.equal(merged.files.length, 1);
  assert.equal(merged.files[0].path, own);
  assert.equal(merged.fileTree.dirs[0].dirs[0].dirs[0].files[0].path, later);
  target.files.push({ path: second });
  source.files = [{ path: folder, linked: true, isDir: true }];
  const linked = project();
  assert.equal(linked.fileTree.dirs.length, 1, "target mirror cannot create a second empty source directory");
  assert.equal(linked.fileTree.fileCount, 4);
  assert.equal(linked.fileTree.inheritedCount, 2);
  assert.equal(linked.fileTree.dirs[0].dirs[0].dirs[0].files[0].path, later);
  assert.equal(linked.fileTree.dirs[0].dirs[0].dirs[0].files[0].inheritedFrom[0].kind, "disk");
  target.files = [];
  target.filesRootPath = "";
  const empty = project();
  assert.equal(empty.fileTree.isProjectRoot, false);
  assert.equal(empty.fileTree.path, "");
  assert.equal(empty.fileTree.fileCount, 2);
  assert.equal(empty.filesRootPath, "");
});

test("native file lock retries Windows sharing errors and keeps permanent error details", t => {
  const home = temporaryHome(t);
  const { withFileLockSync } = require("../../src/core/fileStore");
  const file = resolveSessionGroupsPath(home);
  const lock = file + ".mhh.lock";
  const open = fs.openSync, unlink = fs.unlinkSync;
  const codes = ["EPERM", "EBUSY", "EACCES"];
  let deletes = 0;
  let calls = 0;
  t.mock.method(fs, "openSync", function (name, ...args) {
    if (name === lock && codes.length) throw Object.assign(Error("sharing violation"), { code: codes.shift() });
    return open.call(this, name, ...args);
  });
  t.mock.method(fs, "unlinkSync", function (name, ...args) {
    if (name === lock && deletes++ === 0) throw Object.assign(Error("sharing violation"), { code: "EBUSY" });
    return unlink.call(this, name, ...args);
  });
  withFileLockSync(file, () => { calls++; });
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(lock), false);
  fs.openSync.mock.mockImplementation(() => { throw Object.assign(Error("disk error"), { code: "EIO" }); });
  assert.throws(() => withFileLockSync(file, () => { calls++; }), { code: "EIO" });
  assert.equal(calls, 1);
});

test("sidebar forwards ordered native keys, refuses hidden/unknown drops and warns before deleting a folded source", async t => {
  const home = temporaryHome(t);
  const commands = [], warnings = [];
  const vscode = {
    commands: { executeCommand: (...args) => commands.push(args) },
    workspace: { getConfiguration: () => ({ get: (_, value) => value }) },
    window: { showWarningMessage: message => { warnings.push(message); } },
  };
  const Module = require("node:module");
  const load = Module._load;
  let Provider;
  try {
    Module._load = function (id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
    Provider = require("../../src/services/agentSessionsSidebar").AgentSessionsSidebarProvider;
  } finally { Module._load = load; }
  const view = Object.create(Provider.prototype);
  const source = { harness: "claude", id: "shared", historyMergeAvailable: true };
  const target = { harness: "codex", id: "shared", historyMergeAvailable: true };
  view._registry = { _baseHome: home, loadAll: () => ({ projects: [{ id: "A", sessions: [source] }] }) };
  view._visibleSessions = new Map([["codex:shared", target], ["claude:shared", source], ["claude:unsupported", {}]]);
  const message = { type: "mergeSessionHistories", harness: "codex", sessionId: "shared" };
  for (const sourceKey of [null, [], "", "codex:shared", "claude:hidden", "claude:unsupported"]) {
    await view._handleMessage({ ...message, sourceKey });
  }
  await view._handleMessage({ ...message, sessionId: "gone", sourceKey: "claude:shared" });
  await view._handleMessage({ ...message, type: "viewMergedMemory" });
  assert.deepEqual(commands, []);
  await view._handleMessage(message);
  await view._handleMessage({ ...message, sourceKey: "claude:shared", projectPath: "/ignored", filePath: "/ignored" });
  mergeSessionGroups("codex:shared", ["claude:shared"], home);
  target.mergedSourceKeys = ["claude:shared"];
  view._visibleSessions.delete("claude:shared");
  await view._handleMessage({ ...message, sourceKey: "claude:shared" });
  await view._handleMessage({ ...message, type: "viewMergedMemory" });
  assert.deepEqual(commands, [
    ["harnessHub.mergeSessionHistories", "codex:shared", undefined],
    ["harnessHub.mergeSessionHistories", "codex:shared", { sourceKey: "claude:shared" }],
    ["harnessHub.viewMergedMemory", "codex:shared", { userGesture: false }],
  ]);
  await view._handleDeleteProject({ projectId: "A" });
  assert.match(warnings[0], /merged histories/);
  assert.deepEqual(readSessionGroups(home), [{ targetKey: "codex:shared", sourceKeys: ["claude:shared"] }]);
});

test("atomic writes clean owned temporary files on write and rename failures", t => {
  const { atomicWriteTextSync } = require("../../src/core/fileStore");
  const root = temporaryHome(t);
  const file = path.join(root, "original.json");
  fs.writeFileSync(file, "before");
  for (const method of ["writeFileSync", "renameSync"]) {
    const failure = Object.assign(new Error("simulated disk failure"), { code: "EIO" });
    const stub = t.mock.method(fs, method, () => { throw failure; });
    try {
      assert.throws(() => atomicWriteTextSync(file, "after"), error => error === failure);
    } finally { stub.mock.restore(); }
    assert.deepEqual(fs.readdirSync(root), ["original.json"]);
    assert.equal(fs.readFileSync(file, "utf8"), "before");
  }
});
