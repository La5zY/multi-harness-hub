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

test("a receipt counts only additions, survives retries, and expires on member removal", t => {
  const home = temporaryHome(t);
  const target = "codex:target";
  mergeSessionGroups(target, ["claude:first"], home);
  mergeSessionGroups("codex:second", ["antigravity:third"], home);
  const joined = mergeSessionGroups(target, ["codex:second"], home, { mergedAt: 1234 });
  assert.deepEqual(joined[0].lastMerge, { at: 1234, added: 2, moved: 0 });
  assert.deepEqual(mergeSessionGroups(target, ["codex:second"], home, { mergedAt: 4567 }), joined);
  assert.deepEqual(readSessionGroups(home), joined);
  assert.equal(ungroupSession("codex:second", home)[0].lastMerge, undefined);
});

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

// 合并改变归类和来源提示，实际移动须单独经过用户确认。
test("merged outputs keep native authors, physical aliases, live paths and reversible ownership", t => {
  const { projectSessionGroups, sidebarFileView } = require("../../src/core/sessionGroupProjection");
  const home = temporaryHome(t);
  const create = (dir, name) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
    return { path: file, kind: "edited" };
  };
  const root = path.join(home, "Main"), other = path.join(home, "Other");
  const own = create(root, "src/index.js"), incoming = create(other, "index.js");
  const alias = path.join(other, "alias.js");
  fs.linkSync(own.path, alias);
  const target = { harness: "codex", id: "target", title: "Main", files: [own], gitDirtyCount: 1 };
  const source = { harness: "claude", id: "a", title: "Earlier", files: [own] };
  const remote = { harness: "antigravity", id: "b", title: "Other",
    files: [incoming, { path: alias, kind: "edited" }, { path: other, isDir: true, linked: true }] };
  const data = {
    sessions: [target, source, remote],
    projects: [
      { id: "p", sessions: [target, source], canOpenFolder: true, path: root },
      { id: "q", sessions: [remote], canOpenFolder: true, path: other },
    ],
  };
  const snapshot = () => {
    const original = JSON.stringify(data);
    const projected = projectSessionGroups(data, readSessionGroups(home)).data;
    const view = sidebarFileView(projected, data.sessions);
    assert.equal(JSON.stringify(data), original);
    return view.projects;
  };
  mergeSessionGroups("codex:target", ["claude:a", "antigravity:b"], home);
  const [first, second] = snapshot();
  assert.equal(first.sessions.length, 1);
  assert.deepEqual(first.sessions[0].files, [own]);
  assert.equal(first.sessions[0].gitDirtyCount, 1);
  assert.equal(second.mergedLinks.length, 1);
  assert.deepEqual(first.outputs, [{ path: fs.realpathSync.native(own.path), sources: ["Main", "Earlier", "Other"] }]);
  assert.deepEqual(first.sessions[0].outputFolders.map(folder => folder.outputs), [
    [{ path: fs.realpathSync.native(incoming.path), sources: ["Other"] }],
  ]);
  assert.deepEqual(second.outputs, []);
  const later = create(root, "out/latest.js");
  remote.files.push(later);
  assert.equal(snapshot()[0].outputs.length, 2);
  fs.unlinkSync(later.path);
  assert.equal(snapshot()[0].outputs.length, 1);
  ungroupSession("antigravity:b", home);
  assert.deepEqual(snapshot()[0].sessions[0].outputFolders, []);
  ungroupSession("codex:target", home);
  const restored = snapshot();
  assert.equal(restored[0].sessions.length, 2);
  assert.equal(restored[1].sessions[0].id, "b");
  assert.equal(fs.readFileSync(incoming.path, "utf8"), "index.js");
  assert.equal(fs.readFileSync(alias, "utf8"), "src/index.js");
});

// 重现合并后另一项目的 .vscode 和系统配置挤入会话快捷入口的情况。
test("remapped edits by a merged source cannot create project links, even when the next project owns the path", async t => {
  const { projectSessionGroups, sidebarFileView } = require("../../src/core/sessionGroupProjection");
  const { finalizeSessionFiles, recordPathRemap, transferFileSystemEntries } = require("../../src/core/fileTreeSync");
  const home = temporaryHome(t);
  const root = path.join(home, "App"), previous = path.join(home, "Previous");
  const study = path.join(home, "Research", "Study Plan");
  const config = path.join(study, ".vscode"), settings = path.join(config, "settings.json");
  const own = path.join(root, "app.js"), system = path.join(home, "Library", "User", "settings.json");
  for (const file of [own, settings, system]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}");
  }
  recordPathRemap(previous, study, home);
  const target = { harness: "codex", id: "main", files: [] };
  const source = { harness: "antigravity", id: "old", title: "Earlier" };
  const sessionKey = "antigravity:old";
  const projects = [{ path: root, canOpenFolder: true, sessions: [target, source] },
    { path: study, canOpenFolder: true, sessions: [] }];
  const render = () => {
    source.files = finalizeSessionFiles({ sessionKey, projectPath: root, baseHome: home,
      rawEdited: [own, path.join(previous, ".vscode", "settings.json"), system] });
    const sessions = [target, source];
    const group = [{ targetKey: "codex:main", sourceKeys: [sessionKey] }];
    const { data } = projectSessionGroups({ projects, sessions }, group);
    const [app, research] = sidebarFileView(data, sessions).projects;
    assert.deepEqual(app.outputs, [{ path: fs.realpathSync.native(own), sources: ["Earlier"] }]);
    assert.deepEqual(research.outputs, []);
    assert.ok(source.files.some(f => f.relocated && f.kind === "edited" && f.path === settings));
    return app.sessions[0].outputFolders;
  };
  assert.deepEqual(render(), []);
  // 用户确实关联同名隐藏目录时照常展示，不能用目录名黑名单绕过问题。
  const link = await transferFileSystemEntries(null, { baseHome: home, targetSessionKey: sessionKey,
    sourcePaths: [config], mode: "linkSessionOnly" });
  assert.ok(link.ok);
  assert.deepEqual(render(), [{ path: fs.realpathSync.native(config),
    outputs: [{ path: fs.realpathSync.native(settings), sources: ["Earlier"] }] }]);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}");
});

test("standalone groups distinguish linked folders from recorded edits and ignore disk mirrors", t => {
  const { projectSessionGroups, sidebarFileView } = require("../../src/core/sessionGroupProjection");
  const home = temporaryHome(t);
  const folder = path.join(home, "Docs");
  fs.mkdirSync(folder);
  const first = path.join(folder, "draft.md"), later = path.join(folder, "other.md");
  const sibling = path.join(folder, "private.md");
  for (const file of [first, sibling, later]) fs.writeFileSync(file, "data");
  const target = { harness: "codex", id: "target", files: [], filesRootPath: folder };
  const source = { harness: "claude", id: "source", title: "Author", files: [
    { path: first, kind: "edited" }, { path: later, kind: "disk", linked: true }, { path: sibling, kind: "read" },
  ] };
  const group = [{ targetKey: "codex:target", sourceKeys: ["claude:source"] }];
  const sessions = [target, source];
  const render = () => {
    const projected = projectSessionGroups({ sessions, standaloneSessions: sessions }, group);
    return sidebarFileView(projected.data, sessions).standaloneSessions;
  };
  assert.equal(render().length, 1);
  assert.deepEqual(render()[0].outputFolders, [
    { path: folder, outputs: [{ path: fs.realpathSync.native(first), sources: ["Author"] }] },
  ]);
  source.files = [{ path: folder, kind: "linked", linked: true, isDir: true }];
  assert.deepEqual(render()[0].outputFolders, [{ path: fs.realpathSync.native(folder), outputs: [] }]);
  assert.deepEqual(target.files, []);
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
