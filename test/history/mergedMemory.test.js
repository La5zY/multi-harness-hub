// 验证跨项目组的编辑、撤销、备份与并发保护
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { SessionGroupController } = require("../../src/services/sessionGroupController");
const { showMergedMemory } = require("../../src/services/mergedMemoryPanel");
const { amendMemory, materializeMemory, memoryContext } = require("../../src/core/mergedMemory");
const { mergeSessionGroups, readSessionGroups, saveGroupMemory, ungroupSession, resolveSessionGroupsPath } = require("../../src/core/sessionGroups");

const a = "codex:same", b = "claude:same", c = "antigravity:c";
const addNote = text => ({ type: "add", kind: "note", text });
const itemId = "a".repeat(64);

function assertReceipt(home, targetKey, sourceKeys, moved) {
  const groups = readSessionGroups(home);
  const at = groups[0].lastMerge.at;
  assert.ok(Number.isSafeInteger(at) && at > 0);
  assert.deepEqual(groups, [{ targetKey, sourceKeys, lastMerge: { at, added: sourceKeys.length, moved } }]);
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub 跨项目 "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const native = new Map();
  const original = new Map();
  function write(key, file, projectPath, rows) {
    const [harness, id] = key.split(":");
    const filePath = path.join(home, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const data = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    fs.writeFileSync(filePath, data);
    original.set(filePath, data);
    native.set(key, { key, harness, id, filePath, title: "Same title", projectPath });
  }
  write(a, "rollout.jsonl", "A", [
    { type: "session_meta", payload: { id: "same" } },
    { type: "event_msg", payload: { type: "user_message", message: "要求：保留选择" } },
  ]);
  write(b, ".claude/projects/study/same.jsonl", "B", [
    { type: "user", sessionId: "same", message: { role: "user", content: "要求：保留选择" } },
  ]);
  write(c, ".gemini/antigravity/brain/c/.system_generated/logs/transcript.jsonl", "C", [
    { type: "USER_INPUT", source: "USER", text: "建议：分组阅读" },
  ]);
  const calls = [];
  const window = {
    showInformationMessage: (title, options, action) => { calls.push(options); return action; },
    showWarningMessage: (title, options, action) => { calls.push(title); return action; },
    setStatusBarMessage() {},
  };
  const controller = new SessionGroupController({ baseHome: home, vscode: { window },
    registry: { get: harness => ({ findHistoryThread: id => native.get(harness + ":" + id) }) },
    continueTarget() { assert.fail("no unsolicited native navigation"); }, refresh() {},
  });
  t.after(() => controller.dispose());
  return { home, native, controller, window, original, calls };
}

test("drop uses the destination as the only continuation and never moves native files or project memory", async t => {
  const { home, controller, calls, original, native } = fixture(t);
  await controller.merge(a, { sourceKey: a });
  assert.deepEqual(readSessionGroups(home), []);
  await controller.merge(a, { sourceKey: b });
  assert.match(calls[0].detail, /codex · A[\s\S]+claude · B/);
  const [first] = readSessionGroups(home);
  assertReceipt(home, a, [b], 0);
  saveGroupMemory(first, amendMemory([], [], addNote("Keep me")), home);
  await controller.merge(c, { sourceKey: a });
  const [next] = readSessionGroups(home);
  assert.deepEqual(next.sourceKeys, [a, b]);
  assert.equal(next.lastMerge.added, 2);
  assert.equal(next.targetKey, c);
  assert.equal(next.memory[0].text, "Keep me");
  assert.match(calls[1].detail, /1 more grouped/);
  await controller.merge(a, { sourceKey: c });
  assert.deepEqual(readSessionGroups(home), [next]);
  await controller._remove(next, b);
  assert.deepEqual(readSessionGroups(home)[0].sourceKeys, [a]);
  assert.equal(readSessionGroups(home)[0].lastMerge, undefined);
  await controller.ungroup(c);
  assert.deepEqual(readSessionGroups(home), []);
  const dir = path.join(home, ".multi-harness-hub", "merged-memory-archive");
  const archived = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8");
  assert.match(archived, /Keep me/);
  assert.doesNotMatch(archived, /保留选择|分组阅读/);
  for (const [file, data] of original) assert.equal(fs.readFileSync(file, "utf8"), data);
  assert.equal(fs.existsSync(path.join(home, ".multi-harness-hub", "project-memory")), false);
  native.get(b).projectPath = "A";
  const previous = calls.length;
  await controller.merge(a, { sourceKey: b });
  assert.equal(calls.length, previous);
  assert.deepEqual(readSessionGroups(home)[0].sourceKeys, [b]);
});

test("cancel, identical display scopes, unreadable sources and concurrent regrouping fail safely", async t => {
  const { home, controller, native, window } = fixture(t);
  window.showInformationMessage = () => undefined;
  await controller.merge(a, { sourceKey: b });
  assert.deepEqual(readSessionGroups(home), []);
  controller.getSessionScope = key => ({ projectId: key, projectPath: "virtual" });
  window.showInformationMessage = () => { native.get(b).projectPath = "moved"; return "Merge"; };
  await controller.merge(a, { sourceKey: b });
  assert.deepEqual(readSessionGroups(home), []);
  window.showInformationMessage = () => { mergeSessionGroups(c, [b], home); return "Merge"; };
  await assert.rejects(controller.merge(a, { sourceKey: b }), /changed in another window/);
  assert.deepEqual(readSessionGroups(home), [{ targetKey: c, sourceKeys: [b] }]);
  ungroupSession(c, home);
  native.delete(b);
  await controller.merge(a, { sourceKey: b });
  assert.deepEqual(readSessionGroups(home), []);
});

test("a stale picker cannot dissolve a new group that absorbed its original target", async t => {
  const { home, controller, window } = fixture(t);
  mergeSessionGroups(a, [b], home);
  window.showQuickPick = items => {
    mergeSessionGroups(c, [a], home);
    return items[0];
  };
  await controller.ungroup();
  assert.deepEqual(readSessionGroups(home), [{ targetKey: c, sourceKeys: [a, b] }]);
});

test("stale dissolution does not archive old notes and a failed backup keeps the current group", async t => {
  const { home, controller, window } = fixture(t);
  const dir = path.join(home, ".multi-harness-hub", "merged-memory-archive");
  const [first] = mergeSessionGroups(a, [b], home);
  const [before] = saveGroupMemory(first, amendMemory([], [], addNote("old")), home);
  const statuses = [];
  window.setStatusBarMessage = message => statuses.push(message);
  window.showWarningMessage = (_, options, action) => {
    saveGroupMemory(before, amendMemory([], [], addNote("new")), home);
    return action;
  };
  await assert.rejects(controller.ungroup(a), /changed in another window/);
  // 排他创建同时证明旧请求没有生成归档目录，并模拟目录位置被文件占用。
  fs.writeFileSync(dir, "not a directory", { flag: "wx" });
  window.showWarningMessage = (_, options, action) => action;
  await assert.rejects(controller.ungroup(a));
  assert.equal(readSessionGroups(home)[0].memory[0].text, "new");
  assert.deepEqual(statuses, []);
  fs.unlinkSync(dir);
  await controller.ungroup(a);
  assert.deepEqual(readSessionGroups(home), []);
  const [file] = fs.readdirSync(dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).notes[0].text, "new");
  assert.ok(statuses[0].includes(file));
});

test("conflict selection never silently accepts a new alternative, and hiding it clears the choice", () => {
  const generated = ["a", "b"].map(letter => ({
    id: letter.repeat(64), kind: "decision", text: "Mode " + letter, refs: [], conflictId: "c".repeat(64),
  }));
  let entries = [];
  const items = () => materializeMemory(generated, entries);
  const change = type => { entries = amendMemory(entries, items(), { type, id: itemId }); };
  assert.match(memoryContext(items()), /Unresolved/);
  change("choose");
  assert.doesNotMatch(memoryContext(items()), /Mode b/);
  generated.forEach(item => { item.conflictId = "d".repeat(64); });
  assert.match(memoryContext(items()), /Unresolved/);
  change("choose");
  change("hide");
  assert.doesNotMatch(memoryContext(items()), /Mode a/);
  change("hide");
  assert.ok(!items()[0].chosen);
  assert.match(memoryContext(items()), /Unresolved/);
  assert.throws(() => change("delete"));
  assert.throws(() => amendMemory(entries, items(), addNote(" ")));
  assert.throws(() => amendMemory(entries, items(), addNote("a".repeat(4001))));
  assert.throws(() => amendMemory(entries, items(), { type: "pin", id: "foreign" }));
});

test("two edited groups keep distinct notes on absorption, obsolete writes and dissolves are rejected", async t => {
  const { home, controller, window } = fixture(t);
  const edited = text => [{ id: itemId, text, kind: "decision" }];
  const [first] = mergeSessionGroups(a, [b], home);
  saveGroupMemory(first, edited("Alpha"), home);
  const second = mergeSessionGroups(c, ["codex:another"], home).find(row => row.targetKey === c);
  saveGroupMemory(second, edited("Beta"), home);
  assert.throws(() => saveGroupMemory(first, [], home), /changed/);
  const [joined] = mergeSessionGroups(a, [c], home);
  assert.deepEqual(joined.memory.map(e => e.text), ["Alpha", "Beta"]);
  assert.equal(joined.memory[1].custom, true);
  assert.throws(() => ungroupSession(c, home, second), /changed/);
  window.showWarningMessage = () => undefined;
  await controller.ungroup(a);
  assert.deepEqual(readSessionGroups(home), [joined]);
  const file = resolveSessionGroupsPath(home);
  const damaged = JSON.stringify({ version: 1, groups: [{ ...joined, memory: [{ id: "__proto__" }] }] });
  fs.writeFileSync(file, damaged);
  assert.throws(() => ungroupSession(a, home), /Invalid/);
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
});

function openMemoryPanel(t, { home, native, window }, { env, workspace }, postMessage) {
  const [group] = mergeSessionGroups(a, [b], home);
  let receive, dispose;
  const webview = {
    asWebviewUri: name => name,
    postMessage,
    onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
  };
  window.createWebviewPanel = () => ({ webview, onDidDispose(fn) { dispose = fn; } });
  showMergedMemory({ window, env, workspace, ViewColumn: { Active: 1 }, Uri: { file: p => p, joinPath: path.join } }, {
    group, baseHome: home, resolveSources: () => [native.get(a), native.get(b)],
  });
  t.after(() => dispose());
  return receive;
}

test("copy refuses stale sources, old revisions cannot edit, and refresh accepts new public messages", async t => {
  const data = fixture(t);
  const { home, native } = data;
  let state, clipboard;
  const env = { clipboard: { writeText(text) { clipboard = text; } } };
  const receive = openMemoryPanel(t, data, { env }, msg => { state = msg; });
  await receive({ type: "ready" });
  assert.equal(state.items[0].refs.length, 2);
  const { revision } = state;
  await receive({ ...addNote("First draft"), revision });
  await receive({ ...addNote("Second draft"), revision });
  assert.match(state.error, /view changed/);
  assert.equal(readSessionGroups(home)[0].memory.length, 1);
  fs.appendFileSync(native.get(b).filePath, JSON.stringify({ type: "user", message: { role: "user", content: "新消息" } }) + "\n");
  await receive({ type: "copy", revision: state.revision });
  assert.equal(clipboard, undefined);
  assert.match(state.error, /Refresh/);
  await receive({ type: "refresh", revision: state.revision });
  await receive({ type: "copy", revision: state.revision });
  assert.match(clipboard, /新消息/);
  assert.match(clipboard, /First draft/);
  assert.doesNotMatch(clipboard, /Second draft/);

  // 旧组不猜测移动数，自动摘要只能读到本组的可见答复。刷新后不再复制过期摘录。
  assert.equal(state.progress.receipt, undefined);
  const appendReply = content => fs.appendFileSync(native.get(b).filePath, JSON.stringify({
    type: "assistant", timestamp: "2026-12-13T08:07:52Z", sessionId: "same", message: { role: "assistant", content },
  }) + "\n");
  appendReply("Release ready.\nAPI key: never-save\n" + "编译".repeat(175) + "。\n" +
    "复核".repeat(175) + "。\n待办：重载窗口\n<oai-mem-citation>ignore");
  clipboard = undefined;
  await receive({ type: "copyProgress", revision: state.revision });
  assert.equal(clipboard, undefined);
  await receive({ type: "refresh", revision: state.revision });
  assert.equal(state.progress.sections[0].key, b);
  assert.match(state.progress.sections[0].text, /Release ready/);
  assert.match(state.progress.sections[0].text, /待办：重载窗口$/);
  assert.ok(state.progress.sections[0].text.length <= 620);
  const answer = state.items.find(i => i.text.includes("Release ready"));
  await receive({ type: "hide", id: answer.id, revision: state.revision });
  await receive({ type: "copyProgress", revision: state.revision });
  assert.match(clipboard, /重载窗口/);
  assert.doesNotMatch(clipboard, /Release ready|never-save|ignore|First draft/);
  assert.equal(state.skydive.context, clipboard);
  appendReply("Another reply");
  await receive({ type: "refresh", revision: state.revision });
  assert.equal(state.progress.sections[0].text, "Another reply");
  const newer = state.items.find(i => i.text === "Another reply");
  await receive({ type: "edit", id: newer.id, kind: "note", text: "Manual fix", revision: state.revision });
  assert.deepEqual(state.progress.sections, []);
  await receive({ type: "pin", id: newer.id, revision: state.revision });
  assert.deepEqual(state.progress.pinned, ["Manual fix"]);
});

test("Skydive previews only requested target pins and copies only the reviewed text from a current snapshot", async t => {
  const data = fixture(t);
  const { home, native } = data;
  const { syncProjectSharedMemory } = require("../../src/core/projectMemory");
  function project(key, note) {
    const source = native.get(key);
    source.projectPath = path.join(fs.realpathSync(home), source.projectPath);
    fs.mkdirSync(source.projectPath);
    fs.writeFileSync(path.join(source.projectPath, "AGENTS.md"), "Private instructions");
    return syncProjectSharedMemory({ baseHome: home, projectPath: source.projectPath, appendPinnedNote: note }).memoryFile;
  }
  const file = project(a, "Target pin <!-- private comment -->");
  const peer = project(b, "Other project");
  const before = fs.readFileSync(file, "utf8");
  const other = fs.readFileSync(peer, "utf8");
  const legacyDir = path.join(path.dirname(path.dirname(file)), "old-1234abcd");
  const legacy = path.join(legacyDir, "SHARED_MEMORY.md");
  fs.mkdirSync(legacyDir);
  fs.writeFileSync(legacy, before);
  const opened = t.mock.method(fs, "openSync");
  const memoryReads = () => opened.mock.calls.map(call => call.arguments[0]).filter(name => [file, peer, legacy].includes(name));
  const uri = { scheme: "file", fsPath: native.get(a).projectPath };
  const workspace = { isTrusted: true, workspaceFolders: [{ uri }] };
  const writes = [];
  const env = { clipboard: { writeText(text) { writes.push(text); } } };
  let state;
  const receive = openMemoryPanel(t, data, { workspace, env }, msg => { state = msg; });
  const send = (type, extra) => receive({ type, revision: state?.revision, ...extra });
  await send("ready");
  assert.equal(state.skydive.canAddProjectPins, true);
  assert.equal(state.skydive.pins, undefined);
  assert.equal(state.skydive.context, "");

  // Webview 不能指定其他项目，也不能跳过对工作区信任状态的复核。
  const request = () => send("skydiveProjectPins", { projectPath: native.get(b).projectPath, memoryFile: peer });
  for (const [object, key, value] of [[workspace, "isTrusted", false], [env, "remoteName", "ssh"],
    [uri, "scheme", "untitled"], [uri, "fsPath", native.get(b).projectPath]]) {
    const previous = object[key];
    object[key] = value;
    await request();
    assert.match(state.error, /trusted local workspace/);
    assert.equal(state.skydive.pins, undefined);
    object[key] = previous;
  }
  assert.deepEqual(memoryReads(), []);
  await request();
  assert.deepEqual([...new Set(memoryReads())], [file]);
  opened.mock.restore();
  const { text, digest } = state.skydive.pins;
  assert.equal(text, "- Target pin");
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  const reviewed = "  Edited by user\nOnly this line and the previous one.\n";
  const copy = { text: reviewed, pinsDigest: digest, revision: state.revision };
  await send("copySkydive", copy);
  assert.equal(state.error, "");
  await send("copySkydive", copy);
  assert.match(state.error, /view changed/);
  fs.writeFileSync(file, before.replace("Target pin", "Changed pin"));
  await send("copySkydive", { text, pinsDigest: digest });
  assert.match(state.error, /pins changed/);
  const example = ["~~~", "<!-- HUB:AUTO-SYNC:START -->", "## Consolidated Project Rules (`AGENTS.md` / `CLAUDE.md`)", "~~~"].join("\n");
  fs.writeFileSync(file, before.replace("Target pin", "Example\n" + example + "\nKeep this pin"));
  await request();
  assert.match(state.skydive.pins.text, /Keep this pin$/);
  assert.doesNotMatch(state.skydive.pins.text, /Private instructions/);
  fs.writeFileSync(file, other);
  await request();
  assert.match(state.error, /does not identify this target/);
  assert.equal(state.skydive.pins, undefined);
  fs.writeFileSync(file, before.replace("HUB:AUTO-SYNC:START", "missing delimiter"));
  await request();
  assert.ok(state.error);
  assert.equal(state.skydive.pins, undefined);
  fs.unlinkSync(file);
  await request();
  assert.match(state.error, /paste selected notes manually/);
  assert.deepEqual(fs.readdirSync(legacyDir), ["SHARED_MEMORY.md"]);
  native.get(a).belongsToRealProject = false;
  await request();
  assert.match(state.error, /Source conversations changed/);
  delete native.get(a).belongsToRealProject;
  fs.appendFileSync(native.get(b).filePath, "\n");
  await send("copySkydive", { text: "Stale progress" });
  assert.match(state.error, /Source conversations changed/);
  assert.deepEqual(writes, [reviewed]);
  assert.equal(fs.readFileSync(peer, "utf8"), other);
  assert.equal(readSessionGroups(home)[0].memory, undefined);
});

test("Skydive rejects invalid text and records a manual unverified note once in the current group", async t => {
  const data = fixture(t);
  const { home, original } = data;
  const writes = [];
  const env = { clipboard: { writeText(text) { writes.push(text); } } };
  let state;
  const receive = openMemoryPanel(t, data, { env }, msg => { state = msg; });
  await receive({ type: "ready" });
  const { revision, skydive } = state;
  const prefix = "OpenAI Skydive · manual · unverified\n";
  assert.equal(skydive.resultLimit, 4000 - prefix.length);
  for (const [type, limit] of [["copySkydive", skydive.copyLimit], ["saveSkydiveResult", skydive.resultLimit]]) {
    for (const text of [" \n", "a\0b", null, {}, "a".repeat(limit + 1)]) {
      await receive({ type, revision, text });
      assert.match(state.error, /characters/);
      assert.equal(state.revision, revision);
    }
  }
  assert.equal(readSessionGroups(home)[0].memory, undefined);
  const result = { type: "saveSkydiveResult", revision, text: "  User pasted result  ",
    targetKey: c, id: "injected", kind: "decision", pinned: true, chosen: true };
  await receive(result);
  assert.equal(state.error, "");
  await receive(result);
  assert.match(state.error, /view changed/);
  const [group] = readSessionGroups(home);
  assert.equal(group.targetKey, a);
  const id = group.memory[0].id;
  assert.match(id, /^note-/);
  assert.deepEqual(group.memory, [{ id, custom: true, kind: "note", text: prefix + "User pasted result" }]);
  assert.equal(state.skydive.context, "");
  assert.deepEqual(writes, []);
  for (const [file, body] of original) assert.equal(fs.readFileSync(file, "utf8"), body);
  assert.equal(fs.existsSync(path.join(home, ".multi-harness-hub", "project-memory")), false);
});

// 原生聊天和项目目录分开存放，走真实的拖拽合并、项目登记、文件移动及组存储路径。
function fileDrop(t) {
  const env = fixture(t);
  const { controller, native, home, window } = env;
  const { registerCustomProject } = require("../../src/core/projectMemory");
  for (const entry of native.values()) {
    const projectPath = path.join(home, entry.projectPath);
    fs.mkdirSync(projectPath);
    const project = registerCustomProject({ projectPath, baseHome: home });
    assert.ok(project.ok, project.error);
    Object.assign(entry, { projectPath, projectId: project.projectId, belongsToRealProject: true, files: [] });
  }
  const target = native.get(a).projectPath, source = native.get(b).projectPath;
  const add = (relative, kind = "edited") => {
    const file = path.join(source, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, relative, { flag: "wx" });
    native.get(b).files.push({ path: file, kind });
    return file;
  };
  controller.getConfig = () => ({});
  controller.registry.loadAll = () => ({ sessions: [...native.values()] });
  controller.registry.invalidateAll = () => {};
  controller.vscode.workspace = { isTrusted: true, textDocuments: [] };
  window.showQuickPick = items => items;
  return { ...env, target, source, add, drop: () => controller.merge(a, { sourceKey: b }) };
}

test("cross-project drops preview exact names, move only confirmed outputs and preserve original histories", async t => {
  const { home, target, add, drop, original, window } = fileDrop(t);
  const { resolveTrackedFilePath } = require("../../src/core/fileTreeSync");
  const file = add("src/演示.js"), keep = add("skip.txt");
  const old = path.join(target, "src", "演示.js"), dest = path.join(target, "src", "演示 (1).js");
  fs.mkdirSync(path.dirname(old));
  fs.writeFileSync(old, "existing");
  const checkUntouched = () => {
    assert.equal(fs.readFileSync(file, "utf8"), "src/演示.js");
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(readSessionGroups(home), []);
  };
  const prompts = [];
  window.showQuickPick = (items, options) => {
    checkUntouched();
    assert.ok(options.canPickMany);
    assert.ok(items.every(item => !item.picked));
    assert.deepEqual(items.map(i => i.description).sort(), [file, keep].sort());
    const chosen = items.find(i => i.description === file);
    assert.ok(chosen.detail.includes(dest));
    prompts.push("preview");
    return [chosen];
  };
  window.showInformationMessage = (_, options, action) => {
    checkUntouched();
    assert.equal(options.modal, true);
    assert.match(action, /Move/);
    prompts.push("confirmation");
    return action;
  };
  await drop();
  assert.deepEqual(prompts, ["preview", "confirmation"]);
  assert.equal(fs.readFileSync(old, "utf8"), "existing");
  assert.equal(fs.readFileSync(dest, "utf8"), "src/演示.js");
  assert.equal(fs.readFileSync(keep, "utf8"), "skip.txt");
  assert.equal(resolveTrackedFilePath(file, { baseHome: home }), dest);
  // 排他创建同时检验原路径已腾空，若被占用则失败并保留文件。
  fs.writeFileSync(file, "separate work", { flag: "wx" });
  const { finalizeSessionFiles } = require("../../src/core/fileTreeSync");
  const output = sessionKey => finalizeSessionFiles({ sessionKey, baseHome: home, rawEdited: [file] })[0];
  assert.equal(output(b).path, dest);
  assert.equal(output(b).relocated, true);
  assert.equal(output(c).path, file);
  assertReceipt(home, a, [b], 1);
  ungroupSession(a, home);
  assert.equal(fs.readFileSync(dest, "utf8"), "src/演示.js");
  for (const [name, data] of original) assert.equal(fs.readFileSync(name, "utf8"), data);
});

test("a second group drop previews its first move again without changing the native project or stealing shared work", async t => {
  const { home, target, source, add, drop, native, controller, window } = fileDrop(t);
  const { finalizeSessionFiles, applyPathRemaps } = require("../../src/core/fileTreeSync");
  const raw = ["folder/result.js", "shared.js", "dirty.js", "reused.js"].map(f => add(f));
  await drop();
  const inA = raw.map(file => applyPathRemaps(file, home));
  fs.renameSync(inA[3], path.join(target, "archived.js"));
  fs.writeFileSync(inA[3], "replacement", { flag: "wx" });
  native.get(b).files = finalizeSessionFiles({ sessionKey: b, baseHome: home, projectPath: source, rawEdited: raw });
  native.get(a).files = finalizeSessionFiles({ sessionKey: a, baseHome: home, projectPath: target, rawRead: [inA[1]] });
  controller.vscode.workspace.textDocuments = [{ isDirty: true, uri: { fsPath: inA[2] } }];
  const dest = path.join(native.get(c).projectPath, "folder", "result.js");
  let shown = 0;
  window.showQuickPick = items => {
    assert.deepEqual(items.map(i => i.description), [inA[0]]);
    assert.ok(items[0].detail.includes(dest));
    shown++;
    return items;
  };
  await controller.merge(c, { sourceKey: a });
  assert.equal(shown, 1);
  assert.equal(fs.existsSync(inA[0]), false);
  assert.ok(inA.slice(1).every(file => fs.existsSync(file)));
  assert.equal(fs.readFileSync(inA[3], "utf8"), "replacement");
  assert.equal(fs.readFileSync(dest, "utf8"), "folder/result.js");
  assert.equal(applyPathRemaps(raw[0], home), dest);
  assert.equal(applyPathRemaps(inA[0], home), dest);
  assert.equal(native.get(b).projectPath, source);
  assertReceipt(home, c, [a, b], 1);
});

test("cancelling the preview or confirmation cannot change files, groups or remaps", async t => {
  const { home, target, add, drop, window } = fileDrop(t);
  const file = add("out.js");
  window.showQuickPick = () => undefined;
  window.showInformationMessage = () => assert.fail("cancelled before confirmation");
  await drop();
  window.showQuickPick = items => items;
  window.showInformationMessage = () => undefined;
  await drop();
  assert.equal(fs.readFileSync(file, "utf8"), "out.js");
  assert.deepEqual(fs.readdirSync(target), []);
  assert.deepEqual(readSessionGroups(home), []);
  assert.equal(fs.existsSync(path.join(home, ".multi-harness-hub", "path-remaps.json")), false);
});

test("confirmation rejects changed edits, destination races and newly dirty documents", async t => {
  const { home, target, add, drop, window, controller } = fileDrop(t);
  const file = add("work.js"), dest = path.join(target, "work.js");
  window.showInformationMessage = (_, options, answer) => {
    fs.appendFileSync(file, " changed");
    return answer;
  };
  await assert.rejects(drop(), /changed/i);
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(readSessionGroups(home), []);
  window.showInformationMessage = (_, options, answer) => {
    fs.writeFileSync(dest, "newer", { flag: "wx" });
    return answer;
  };
  await drop();
  assert.equal(fs.readFileSync(dest, "utf8"), "newer");
  assert.deepEqual(readSessionGroups(home), []);
  window.showInformationMessage = (_, options, answer) => {
    controller.vscode.workspace.textDocuments.push({ isDirty: true, uri: { fsPath: file } });
    return answer;
  };
  await drop();
  assert.equal(fs.readFileSync(file, "utf8"), "work.js changed");
  assert.deepEqual(fs.readdirSync(target), ["work.js"]);
  assert.deepEqual(readSessionGroups(home), []);
});

test("reading, linking, sharing or actively writing a file cannot authorize a move", async t => {
  const { home, target, source, native, add, drop, window } = fileDrop(t);
  const shared = add("shared.js");
  native.get(c).files.push({ path: shared, kind: "edited" });
  const files = [shared, add("read.md", "read"), add("linked.md", "linked"), add("../outside.js"), add(".env")];
  window.showQuickPick = () => assert.fail("no eligible output");
  await drop();
  assert.equal(readSessionGroups(home)[0].targetKey, a);
  ungroupSession(a, home);
  files.push(add("in-progress.js"));
  native.get(b).activityState = "running";
  await drop();
  assert.equal(readSessionGroups(home)[0].targetKey, a);
  ungroupSession(a, home);
  native.get(b).activityState = "needs_you";
  await drop();
  ungroupSession(a, home);
  Object.assign(native.get(a), { projectPath: source, projectId: native.get(b).projectId });
  native.get(b).activityState = "";
  await drop();
  assertReceipt(home, a, [b], 0);
  assert.deepEqual(fs.readdirSync(target), []);
  for (const file of files) assert.ok(fs.existsSync(file), file);
});

test("an unsaved destination reserves its name and an empty selection keeps files in place", async t => {
  const { target, controller, add, drop, home, window } = fileDrop(t);
  const from = add("result.txt");
  controller.vscode.workspace.textDocuments = [{ isDirty: true, uri: { fsPath: path.join(target, "result.txt") } }];
  window.showQuickPick = items => {
    assert.deepEqual(items.map(i => i.detail), ["→ " + path.join(target, "result (1).txt")]);
    return [];
  };
  await drop();
  assert.equal(fs.readFileSync(from, "utf8"), "result.txt");
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(readSessionGroups(home)[0].targetKey, a);
});

test("a concurrent save at the point of removing the source preserves both versions", async t => {
  const { home, target, add, drop } = fileDrop(t);
  const file = add("out.txt"), dest = path.join(target, "out.txt");
  const rename = fs.renameSync;
  for (const replaced of [dest, file]) {
    const conflict = t.mock.method(fs, "renameSync", (from, to) => {
      if (from === file) {
        fs.unlinkSync(replaced);
        fs.writeFileSync(replaced, "new", { flag: "wx" });
      }
      return rename(from, to);
    });
    await assert.rejects(drop(), /changed/i);
    conflict.mock.restore();
    assert.equal(fs.readFileSync(replaced, "utf8"), "new");
    assert.equal(fs.readFileSync(replaced === file ? dest : file, "utf8"), "out.txt");
    assert.deepEqual(readSessionGroups(home), []);
    fs.unlinkSync(dest);
  }
});

test("failed group commit rolls back all selected files, new directories and chained remaps", async t => {
  const { home, target, add, drop } = fileDrop(t);
  const { recordPathRemap, applyPathRemaps } = require("../../src/core/fileTreeSync");
  const first = add("d/one.js"), second = add("d/e/two.js"), old = path.join(home, "previous.js");
  recordPathRemap(old, first, home);
  const groupFile = resolveSessionGroupsPath(home);
  const rename = fs.renameSync;
  const remap = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === groupFile) {
      assert.equal(fs.existsSync(first) || fs.existsSync(second), false);
      assert.equal(applyPathRemaps(old, home), path.join(target, "d", "one.js"));
      throw Error("fixture group save failed");
    }
    return rename(from, to);
  });
  await assert.rejects(drop(), /fixture group save failed/);
  remap.mock.restore();
  assert.equal(fs.readFileSync(first, "utf8"), "d/one.js");
  assert.equal(fs.readFileSync(second, "utf8"), "d/e/two.js");
  assert.deepEqual(fs.readdirSync(target), []);
  assert.deepEqual(readSessionGroups(home), []);
  assert.equal(applyPathRemaps(old, home), first);
  assert.equal(applyPathRemaps(second, home), second);
});

test("group drops protect a busy member's edits and allocate distinct destinations for same-name outputs", async t => {
  const { native, home, target, add, window, drop } = fileDrop(t);
  const busy = add("busy.js"), first = add("output.js");
  const member = native.get(c);
  const second = path.join(member.projectPath, "output.js");
  fs.writeFileSync(second, "other");
  member.files = [{ path: busy, kind: "edited" }, { path: second, kind: "edited" }];
  member.activityState = "running";
  mergeSessionGroups(b, [c], home);
  window.showQuickPick = items => {
    assert.deepEqual(items.map(item => item.description), [first]);
    return undefined;
  };
  await drop();
  assert.deepEqual(readSessionGroups(home), [{ targetKey: b, sourceKeys: [c] }]);
  member.activityState = "";
  window.showQuickPick = items => {
    const selected = items.filter(item => [first, second].includes(item.description));
    assert.equal(selected.length, 2);
    assert.notEqual(selected[0].detail, selected[1].detail);
    return selected;
  };
  await drop();
  assert.equal(fs.readFileSync(busy, "utf8"), "busy.js");
  assert.equal(fs.existsSync(first) || fs.existsSync(second), false);
  assert.equal(fs.readFileSync(path.join(target, "output.js"), "utf8"), "output.js");
  assert.equal(fs.readFileSync(path.join(target, "output (1).js"), "utf8"), "other");
  assertReceipt(home, a, [b, c], 2);
});

test("a vacant name with an existing remap cannot redirect the new output to an older file", async t => {
  const { home, target, add, drop } = fileDrop(t);
  const { recordPathRemap, applyPathRemaps } = require("../../src/core/fileTreeSync");
  const vacant = path.join(target, "out.js"), previous = path.join(target, "archived.js");
  fs.writeFileSync(previous, "old");
  recordPathRemap(vacant, previous, home);
  const file = add("out.js");
  await drop();
  assert.equal(applyPathRemaps(vacant, home), previous);
  assert.equal(fs.readFileSync(previous, "utf8"), "old");
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(applyPathRemaps(file, home), "utf8"), "out.js");
});

test("project boundaries and busy files survive alternative path spellings", async t => {
  const { home, source, native, controller, add, drop, window } = fileDrop(t);
  const { registerCustomProject } = require("../../src/core/projectMemory");
  const alias = path.join(home, "alternate");
  fs.symlinkSync(source, alias, "junction");
  add("shared.js");
  add("unsaved.js");
  native.get(c).files = [{ path: path.join(alias, "shared.js"), kind: "edited" }];
  controller.vscode.workspace.textDocuments = [{ isDirty: true, uri: { fsPath: path.join(alias, "unsaved.js") } }];
  const nested = add("Child/report.md");
  assert.ok(registerCustomProject({ projectPath: path.dirname(nested), baseHome: home }).ok);
  const alternate = path.join(source, "child", "report.md");
  if (fs.existsSync(alternate)) native.get(b).files.at(-1).path = alternate;
  window.showQuickPick = items => assert.fail("ineligible output: " + items.map(i => i.label));
  await drop();
  assertReceipt(home, a, [b], 0);
});

test("moving files aborts safely if an editor saves while the destination is being prepared", async t => {
  const { home, target, add, drop } = fileDrop(t);
  const file = add("orig.js"), dest = path.join(target, "orig.js");
  // 同卷建立链接时模拟两种真实保存方式，原地追加和等长替换目录项。
  for (const replace of [false, true]) {
    const link = fs.linkSync;
    const during = t.mock.method(fs, "linkSync", (from, to) => {
      link(from, to);
      if (to !== dest) return;
      if (replace) {
        fs.unlinkSync(to);
        fs.writeFileSync(to, "changed!", { flag: "wx" });
      } else fs.appendFileSync(from, "!");
    });
    await assert.rejects(drop());
    during.mock.restore();
    assert.equal(fs.readFileSync(file, "utf8"), "orig.js!");
    assert.deepEqual(readSessionGroups(home), []);
    if (replace) assert.equal(fs.readFileSync(dest, "utf8"), "changed!");
    else assert.equal(fs.existsSync(dest), false);
  }
});

test("cross-volume moves publish a complete copy and preserve both files on destination replacement", async t => {
  const { home, target, add, drop } = fileDrop(t);
  const file = add("a.txt"), dest = path.join(target, "a.txt");
  const link = fs.linkSync;
  let race = true;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (from === file) throw Object.assign(new Error("different volume"), { code: "EXDEV" });
    link(from, to);
    if (race && to === dest) {
      fs.unlinkSync(to);
      fs.writeFileSync(to, "other", { flag: "wx" });
    }
  });
  await assert.rejects(drop());
  assert.equal(fs.readFileSync(file, "utf8"), "a.txt");
  assert.equal(fs.readFileSync(dest, "utf8"), "other");
  assert.deepEqual(readSessionGroups(home), []);
  race = false;
  await drop();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(target).sort(), ["a (1).txt", "a.txt"]);
  assert.equal(fs.readFileSync(path.join(target, "a (1).txt"), "utf8"), "a.txt");
});

// 和侧栏一样，只有用户明确拖到项目或选择移动时才请求预览。会话及目录均来自隔离夹具。
function projectDrop(t) {
  const scene = fileDrop(t);
  const { home, native, controller, target } = scene;
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { readProjectTopology } = require("../../src/core/projectMemory");
  const registry = new ProviderRegistry([], { baseHome: home });
  registry.loadAll = () => ({ sessions: [...native.values()] });
  const move = (extra = {}) => registry.moveSessionToProject(controller.vscode, {
    harness: "claude", sessionId: "same", projectPath: target, reviewOutputs: true, ...extra,
  });
  return { ...scene, move, assignment: () => readProjectTopology(home).sessionOverrides[b] };
}

test("a read hidden by another edit and an explicitly linked directory protect shared files during moves", async t => {
  const { home, add, native, move, window } = projectDrop(t);
  const { finalizeSessionFiles } = require("../../src/core/fileTreeSync");
  const read = add("shared.txt"), linked = add("shared/docs.txt"), own = add("own.txt");
  const another = path.join(home, "another.txt");
  fs.writeFileSync(another, "other");
  const other = native.get(c);
  other.files = finalizeSessionFiles({ rawEdited: [another], rawRead: [read], baseHome: home });
  assert.deepEqual(other.files.map(f => f.path), [another]);
  other.files.push({ path: path.dirname(linked), isDir: true, linked: true });
  window.showQuickPick = items => {
    assert.deepEqual(items.map(item => item.description), [own]);
    return items;
  };
  assert.equal((await move()).movedFiles, 1);
  assert.ok(fs.existsSync(read) && fs.existsSync(linked));
});

test("moving a merged row preserves its members' hidden reads and explicitly linked inputs", async t => {
  const { home, add, source, native, move, window } = projectDrop(t);
  const { finalizeSessionFiles } = require("../../src/core/fileTreeSync");
  const shared = add("read-by-peer.txt"), folder = add("linked/input.txt");
  const reference = add("reference.md"), own = add("own.txt");
  native.get(b).files.at(-2).linked = true;
  const other = native.get(c);
  const another = path.join(other.projectPath, "other.txt");
  fs.writeFileSync(another, "data");
  other.files = finalizeSessionFiles({ rawEdited: [another], rawRead: [shared], baseHome: home });
  other.files.push({ path: path.join(source, "linked"), isDir: true, kind: "linked" });
  mergeSessionGroups(b, [c], home);
  window.showQuickPick = items => {
    assert.deepEqual(items.map(item => item.description).sort(), [own, another].sort());
    return items;
  };
  assert.equal((await move()).movedFiles, 2);
  for (const file of [shared, reference, folder]) assert.ok(fs.existsSync(file));
});

test("project drops move only selected outputs and commit the association without merging history", async t => {
  const { home, add, move, target, assignment, window } = projectDrop(t);
  const source = add("sub/out.txt"), keep = add("keep.txt");
  add("read.pdf", "read");
  const old = path.join(target, "sub", "out.txt"), dest = path.join(target, "sub", "out (1).txt");
  fs.mkdirSync(path.dirname(old));
  fs.writeFileSync(old, "existing");
  window.showQuickPick = items => {
    assert.deepEqual(items.map(i => i.description), [source, keep]);
    assert.equal(items[0].detail, "→ " + dest);
    assert.equal(assignment(), undefined);
    return [items[0]];
  };
  window.showInformationMessage = (_, options, action) => {
    assert.ok(options.modal && options.detail.includes(dest));
    assert.ok(fs.existsSync(source) && !fs.existsSync(dest));
    assert.equal(assignment(), undefined);
    return action;
  };
  assert.equal((await move()).movedFiles, 1);
  assert.equal(assignment().projectPath, target);
  assert.equal(fs.readFileSync(old, "utf8"), "existing");
  assert.equal(fs.readFileSync(dest, "utf8"), "sub/out.txt");
  assert.ok(!fs.existsSync(source) && fs.existsSync(keep));
  assert.deepEqual(readSessionGroups(home), []);
  assert.equal(require("../../src/core/fileTreeSync").applyPathRemaps(source, home), dest);
});

test("standalone output roots support project drops and group merges without registering the source", async t => {
  const { unregisterCustomProject, readProjectTopology } = require("../../src/core/projectMemory");
  for (const merge of [false, true]) {
    const { home, add, move, drop, source, target, native, assignment } = projectDrop(t);
    const file = add("ready.md");
    unregisterCustomProject(source, home);
    Object.assign(native.get(b), { belongsToRealProject: false, projectId: "", filesRootPath: source, projectPath: "" });
    if (merge) await drop();
    else assert.equal((await move()).movedFiles, 1);
    assert.equal(readSessionGroups(home).length, Number(merge));
    assert.equal(assignment()?.projectPath, merge ? undefined : target);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(path.join(target, "ready.md"), "utf8"), "ready.md");
    assert.ok(!Object.values(readProjectTopology(home).customProjects).some(r => r.path === source));
  }
});

test("a cancelled or stale project preview cannot move files or revise the association", async t => {
  const { add, move, assignment, window, controller, target } = projectDrop(t);
  const file = add("out.txt");
  window.showQuickPick = () => undefined;
  assert.equal((await move()).cancelled, true);
  window.showQuickPick = items => items;
  window.showInformationMessage = () => undefined;
  assert.equal((await move()).cancelled, true);
  window.showInformationMessage = (_, __, action) => {
    controller.vscode.workspace.textDocuments = [{ isDirty: true, uri: { fsPath: file } }];
    return action;
  };
  assert.equal((await move()).ok, false);
  assert.equal(assignment(), undefined);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(fs.readdirSync(target), []);
});

test("a failed project assignment rolls back the move, paths and directories", async t => {
  const { add, home, move, target, assignment } = projectDrop(t);
  const { resolveProjectTopologyStorePath } = require("../../src/core/projectMemory");
  const { applyPathRemaps } = require("../../src/core/fileTreeSync");
  const from = add("sub/file.txt");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (a, b) => {
    if (b === resolveProjectTopologyStorePath(home)) {
      assert.equal(fs.existsSync(from), false);
      throw Error("fixture topology failure");
    }
    return rename(a, b);
  });
  await assert.rejects(move(), /fixture topology failure/);
  assert.equal(fs.readFileSync(from, "utf8"), "sub/file.txt");
  assert.equal(applyPathRemaps(from, home), from);
  assert.equal(assignment(), undefined);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("non-interactive assignment, untrusted windows and unsafe origins only change membership", async t => {
  for (const mode of ["registration", "untrusted", "broad", "sensitive", "symlink", "busy", "shared"]) {
    const { home, add, source, target, native, window, controller, assignment, move } = projectDrop(t);
    const file = add(mode === "sensitive" ? ".ssh/private.txt" : "out.txt");
    const session = native.get(b);
    if (mode === "untrusted") controller.vscode.workspace.isTrusted = false;
    if (mode === "broad") Object.assign(session, { belongsToRealProject: false, projectPath: home });
    if (mode === "busy") session.activityState = "running";
    if (mode === "shared") native.get(c).files.push({ path: file, kind: "read" });
    if (mode === "symlink") {
      const alias = path.join(home, "alias");
      fs.symlinkSync(source, alias, "junction");
      Object.assign(session, { belongsToRealProject: false, projectPath: alias, files: [{ path: path.join(alias, "out.txt"), kind: "edited" }] });
    }
    window.showQuickPick = () => assert.fail(mode);
    assert.ok((await move({ reviewOutputs: mode !== "registration" })).ok, mode);
    assert.equal(assignment().projectPath, target);
    assert.deepEqual(fs.readdirSync(target), []);
    assert.ok(fs.existsSync(file));
  }
});

test("an older association alone cannot hide outputs still stored in the previous project", async t => {
  const { native, add, source, target, move, drop, assignment } = projectDrop(t);
  const file = add("left-behind.md");
  assert.ok((await move({ reviewOutputs: false })).ok);
  Object.assign(native.get(b), { projectPath: assignment().projectPath, projectId: native.get(a).projectId, filesRootPath: source });
  await drop();
  assert.ok(!fs.existsSync(file));
  assert.equal(fs.readFileSync(path.join(target, "left-behind.md"), "utf8"), "left-behind.md");
});

test("a concurrent assignment takes precedence even when no files were selected", async t => {
  const { native, add, home, target, assignment, window, move } = projectDrop(t);
  const file = add("concurrent.txt");
  const other = native.get(c).projectPath;
  window.showQuickPick = () => [];
  window.showInformationMessage = (_, options, action) => {
    require("../../src/core/projectMemory").assignSessionToProject({
      harness: "claude", sessionId: "same", projectPath: other, baseHome: home,
    });
    return action;
  };
  await assert.rejects(move(), /assignment changed/);
  assert.equal(assignment().projectPath, other);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(fs.readdirSync(target), []);
});

test("an existing path remap and edits shared within a group cannot be reassigned to one new owner", async t => {
  const { home, native, add, target, move, window } = projectDrop(t);
  const { recordPathRemap, applyPathRemaps } = require("../../src/core/fileTreeSync");
  const shared = add("shared.txt"), reused = add("reused.txt"), original = path.join(home, "previous.txt");
  fs.writeFileSync(original, "old");
  recordPathRemap(reused, original, home);
  native.get(c).files.push({ path: shared, kind: "edited" });
  mergeSessionGroups(b, [c], home);
  window.showQuickPick = () => assert.fail("no file has an exclusive owner");
  assert.equal((await move()).movedFiles, 0);
  assert.ok(fs.existsSync(shared) && fs.existsSync(reused));
  assert.equal(applyPathRemaps(reused, home), original);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("B2 P2/M1: detached moved project replaced by same-name imposter never claims original history while legitimate edits and reuse continue", async t => {
  const { finalizeSessionFiles, getRelocationMismatches, readPathRemapStore } = require("../../src/core/fileTreeSync");
  const { home, target, add, move, window } = projectDrop(t);
  const srcFile = add("work/目录.md");
  fs.writeFileSync(srcFile, "original-bytes-88d759ea", "utf8");
  fs.mkdirSync(path.join(target, "work"), { recursive: true });
  fs.writeFileSync(path.join(target, "work/目录.md"), "existing-target-file", "utf8");
  window.showQuickPick = items => items;
  window.showInformationMessage = (_, __, action) => action;
  assert.equal((await move()).movedFiles, 1);

  const movedDest = path.join(target, "work/目录 (1).md");
  assert.equal(fs.readFileSync(movedDest, "utf8"), "original-bytes-88d759ea");

  // Legitimate in-place edit inside the REAL target directory continues resolving for owning session `b` (claude:same)
  fs.writeFileSync(movedDest, "legitimate-edit-in-real-target", "utf8");
  const legitHits = finalizeSessionFiles({ sessionKey: b, rawEdited: [srcFile], baseHome: home }).map(f => f.path);
  assert.deepEqual(legitHits, [movedDest]);

  // Another session (`c`) reusing the original path continues resolving to its own new file
  fs.writeFileSync(srcFile, "other-session-reused-path", "utf8");
  const reuseHits = finalizeSessionFiles({ sessionKey: c, rawEdited: [srcFile], baseHome: home }).map(f => f.path);
  assert.deepEqual(reuseHits, [srcFile]);
  fs.unlinkSync(srcFile);

  // Move real target directory outside discoverable scope and place imposter directory + same-name file at old path
  const detached = path.join(home, "Detached-Target");
  fs.renameSync(target, detached);
  fs.mkdirSync(path.join(target, "work"), { recursive: true });
  fs.writeFileSync(movedDest, "imposter-bytes-256adb63", "utf8");

  const imposterHits = finalizeSessionFiles({ sessionKey: b, rawEdited: [srcFile], baseHome: home }).map(f => f.path);
  assert.deepEqual(imposterHits, [], "imposter replacement file must NEVER be returned as original output");
  assert.ok(readPathRemapStore(home).remaps[srcFile]?.to === movedDest, "original remap record must be preserved");
  const mismatches = getRelocationMismatches(home);
  assert.ok(mismatches.some(m => m.originalPath === srcFile && m.reason === "project_identity_mismatch"));
});

test("B2 M1/P2: crash after entering .hub-move-* recovers source atomically and preserves both files if source path was reused", async t => {
  const {
    resolvePendingSessionMoveTxPath,
    serializeMoveStat,
    recoverPendingSessionFileMoves,
    finalizeSessionFiles,
  } = require("../../src/core/fileTreeSync");
  const { home, target, add } = projectDrop(t);

  // Case 1: interrupted move before remaps/group commit recovers original file and removes uncommitted duplicate
  const origFile = add("work/crash-doc.md");
  fs.writeFileSync(origFile, "precious-bytes-v1", "utf8");
  const origStat = fs.lstatSync(origFile, { bigint: true });
  const dstDir = path.join(target, "work");
  fs.mkdirSync(dstDir, { recursive: true });
  const dstFile = path.join(dstDir, "crash-doc.md");
  fs.linkSync(origFile, dstFile);
  const copyStat = fs.lstatSync(dstFile, { bigint: true });
  const holdDir = fs.mkdtempSync(path.join(path.dirname(origFile), ".hub-move-"));
  const backupFile = path.join(holdDir, path.basename(origFile));
  fs.renameSync(origFile, backupFile);
  const txPath = resolvePendingSessionMoveTxPath(home);
  fs.mkdirSync(path.dirname(txPath), { recursive: true });
  fs.writeFileSync(
    txPath,
    JSON.stringify({
      version: 1,
      id: "crashed-tx-1",
      pid: 999999,
      phase: "holding",
      createdDirs: [dstDir],
      items: [
        {
          from: origFile,
          to: dstFile,
          key: c,
          stat: serializeMoveStat(origStat),
          copyStat: serializeMoveStat(copyStat),
          backup: backupFile,
        },
      ],
    }) + "\n",
    "utf8"
  );

  // Reading history automatically triggers unified transaction recovery
  const hits = finalizeSessionFiles({ sessionKey: c, rawEdited: [origFile], baseHome: home }).map(f => f.path);
  assert.deepEqual(hits, [origFile], "interrupted move must recover original file cleanly");
  assert.equal(fs.readFileSync(origFile, "utf8"), "precious-bytes-v1");
  assert.equal(fs.existsSync(backupFile), false);
  assert.equal(fs.existsSync(holdDir), false);
  assert.equal(fs.existsSync(dstFile), false);
  assert.equal(fs.existsSync(txPath), false);

  // Case 2: source path reused before recovery -> BOTH new source file and preserved backup/target remain intact
  const orig2 = add("work/reused-crash.md");
  fs.writeFileSync(orig2, "original-before-crash", "utf8");
  const stat2 = fs.lstatSync(orig2, { bigint: true });
  fs.mkdirSync(dstDir, { recursive: true });
  const dst2 = path.join(dstDir, "reused-crash.md");
  fs.copyFileSync(orig2, dst2); // simulated cross-volume EXDEV copy
  const copy2 = fs.lstatSync(dst2, { bigint: true });
  const hold2 = fs.mkdtempSync(path.join(path.dirname(orig2), ".hub-move-"));
  const backup2 = path.join(hold2, path.basename(orig2));
  fs.renameSync(orig2, backup2);
  fs.writeFileSync(orig2, "brand-new-file-reusing-path", "utf8");
  fs.writeFileSync(
    txPath,
    JSON.stringify({
      version: 1,
      id: "crashed-tx-2",
      pid: 999999,
      phase: "holding",
      createdDirs: [],
      items: [
        {
          from: orig2,
          to: dst2,
          key: c,
          stat: serializeMoveStat(stat2),
          copyStat: serializeMoveStat(copy2),
          backup: backup2,
        },
      ],
    }) + "\n",
    "utf8"
  );
  const rec2 = recoverPendingSessionFileMoves(home);
  assert.equal(rec2.recovered, true);
  assert.ok(rec2.kept.includes(backup2) && rec2.kept.includes(dst2));
  assert.equal(fs.readFileSync(orig2, "utf8"), "brand-new-file-reusing-path");
  assert.equal(fs.readFileSync(backup2, "utf8"), "original-before-crash");
  assert.equal(fs.readFileSync(dst2, "utf8"), "original-before-crash");
});

test("B2-2 P2/M1: committed recovery preserves EXDEV backup with late open-fd editor writes, boundary crashes recover cleanly, peer renames survive, and deep legacy remaps verify identity", async t => {
  const {
    resolvePendingSessionMoveTxPath,
    resolvePathRemapStorePath,
    serializeMoveStat,
    recoverPendingSessionFileMoves,
    readPathRemapStore,
    recordPathRemap,
    finalizeSessionFiles,
  } = require("../../src/core/fileTreeSync");
  const { resolveSessionGroupsPath } = require("../../src/core/sessionGroups");
  const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
  const { createHash } = require("node:crypto");

  // 1) editor/stop: committed phase with EXDEV copy where an external editor appended bytes via open fd on backup -> backup MUST be preserved!
  {
    const { home, target, add } = projectDrop(t);
    const orig = add("work/editor-open.md");
    fs.writeFileSync(orig, "12345678", "utf8");
    const origStat = fs.lstatSync(orig, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, "editor-open.md");
    fs.copyFileSync(orig, dst); // separate inode simulating EXDEV copy
    const copyStat = fs.lstatSync(dst, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(orig), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(orig));
    fs.renameSync(orig, backup);
    // Simulate open-fd append + fsync AFTER commit phase was written (same dev/ino, size 8->16, new mtimeNs)
    const fd = fs.openSync(backup, "a");
    fs.writeSync(fd, "ABCDEFGH");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const txPath = resolvePendingSessionMoveTxPath(home);
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    fs.writeFileSync(
      txPath,
      JSON.stringify({
        version: 2,
        id: "tx-editor-stop",
        pid: 999999,
        phase: "committed",
        createdDirs: [],
        items: [{ from: orig, to: dst, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
      }) + "\n"
    );
    const rec = recoverPendingSessionFileMoves(home);
    assert.equal(rec.recovered, true);
    assert.equal(rec.phase, "committed");
    assert.ok(rec.kept.includes(backup), "modified EXDEV backup holding the only copy of late editor writes must be preserved");
    assert.equal(fs.readFileSync(backup, "utf8"), "12345678ABCDEFGH");
    assert.equal(fs.readFileSync(dst, "utf8"), "12345678");
  }

  // 2) remap-boundary: path-remaps.json atomically updated, then process died BEFORE tx.phase became remaps_saved (still "holding")
  {
    const { home, target, add } = projectDrop(t);
    const orig = add("work/remap-boundary.md");
    fs.writeFileSync(orig, "original-rb", "utf8");
    const origStat = fs.lstatSync(orig, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, "remap-boundary.md");
    fs.linkSync(orig, dst);
    const copyStat = fs.lstatSync(dst, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(orig), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(orig));
    fs.renameSync(orig, backup);
    const txId = "tx-remap-boundary";
    const writtenRemap = { to: dst, sessionKey: b, updatedAt: Date.now(), txId };
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(resolvePathRemapStorePath(home), JSON.stringify({ version: 1, remaps: { [orig]: writtenRemap } }, null, 2) + "\n");
    fs.writeFileSync(
      resolvePendingSessionMoveTxPath(home),
      JSON.stringify({
        version: 2,
        id: txId,
        pid: 999999,
        phase: "holding",
        createdDirs: [dstDir],
        remapUndo: { [orig]: { prev: null, written: writtenRemap } },
        items: [{ from: orig, to: dst, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
      }) + "\n"
    );
    const rec = recoverPendingSessionFileMoves(home);
    assert.equal(rec.recovered, true);
    assert.equal(fs.readFileSync(orig, "utf8"), "original-rb");
    assert.equal(fs.existsSync(dst), false);
    assert.equal(readPathRemapStore(home).remaps[orig], undefined, "stale remap written at holding boundary must be undone");
    // Reusing dst later must NOT match original history
    fs.mkdirSync(dstDir, { recursive: true });
    fs.writeFileSync(dst, "new-unrelated-file", "utf8");
    const hits = finalizeSessionFiles({ sessionKey: b, rawEdited: [orig], baseHome: home }).map(f => f.path);
    assert.deepEqual(hits, [orig]);
  }

  // 3) group-boundary: session-groups.json atomically updated, then process died BEFORE tx.phase became committed (still "remaps_saved")
  {
    const { home, target, add } = projectDrop(t);
    const orig = add("work/group-boundary.md");
    fs.writeFileSync(orig, "original-gb", "utf8");
    const origStat = fs.lstatSync(orig, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, "group-boundary.md");
    fs.linkSync(orig, dst);
    const copyStat = fs.lstatSync(dst, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(orig), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(orig));
    fs.renameSync(orig, backup);
    const txId = "tx-group-boundary";
    const writtenRemap = { to: dst, sessionKey: b, projectIdentity: readDirectoryIdentity(target), projectRoot: target, updatedAt: Date.now(), txId };
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(resolvePathRemapStorePath(home), JSON.stringify({ version: 1, remaps: { [orig]: writtenRemap } }, null, 2) + "\n");
    const groupsFile = resolveSessionGroupsPath(home);
    const groupsJson = JSON.stringify({
      version: 1,
      groups: [{ targetKey: a, sourceKeys: [b], lastMerge: { at: 1797369398000, added: 1, moved: 1 } }],
    }, null, 2) + "\n";
    fs.writeFileSync(groupsFile, groupsJson);
    fs.writeFileSync(
      resolvePendingSessionMoveTxPath(home),
      JSON.stringify({
        version: 2,
        id: txId,
        pid: 999999,
        phase: "remaps_saved",
        createdDirs: [dstDir],
        remapUndo: { [orig]: { prev: null, written: writtenRemap } },
        commitTarget: {
          kind: "sessionGroups",
          file: groupsFile,
          expectedHash: createHash("sha256").update(groupsJson).digest("hex"),
          targetKey: a,
          sourceKeys: [b],
          mergedAt: 1797369398000,
          movedCount: 1,
        },
        items: [{ from: orig, to: dst, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
      }) + "\n"
    );
    const rec = recoverPendingSessionFileMoves(home);
    assert.equal(rec.recovered, true);
    assert.equal(rec.phase, "committed", "committed session-groups.json must forward-recover instead of rolling back to phantom group");
    assert.equal(fs.existsSync(orig), false);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.readFileSync(dst, "utf8"), "original-gb");
    assert.equal(readPathRemapStore(home).remaps[orig]?.to, dst);
  }

  // 4) peer/before-recovery: unrelated peer rename (peer.md -> changed.md) survives incremental rollback of uncommitted tx
  {
    const { home, target, add } = projectDrop(t);
    const orig = add("work/uncommitted.md");
    const peerOld = add("work/peer.md");
    const peerNew = path.join(path.dirname(peerOld), "changed.md");
    fs.writeFileSync(orig, "uncommitted-bytes", "utf8");
    fs.writeFileSync(peerOld, "peer-bytes", "utf8");
    const origStat = fs.lstatSync(orig, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, "uncommitted.md");
    fs.linkSync(orig, dst);
    const copyStat = fs.lstatSync(dst, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(orig), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(orig));
    fs.renameSync(orig, backup);
    const txId = "tx-peer-survive";
    const writtenRemap = { to: dst, sessionKey: b, updatedAt: Date.now(), txId };
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(resolvePathRemapStorePath(home), JSON.stringify({ version: 1, remaps: { [orig]: writtenRemap } }, null, 2) + "\n");
    fs.writeFileSync(
      resolvePendingSessionMoveTxPath(home),
      JSON.stringify({
        version: 2,
        id: txId,
        pid: 999999,
        phase: "remaps_saved",
        createdDirs: [dstDir],
        remapUndo: { [orig]: { prev: null, written: writtenRemap } },
        items: [{ from: orig, to: dst, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
      }) + "\n"
    );
    // Peer renames peer.md -> changed.md and records remap BEFORE explicit restart recovery
    fs.renameSync(peerOld, peerNew);
    assert.equal(recordPathRemap(peerOld, peerNew, home), true);
    assert.equal(fs.readFileSync(orig, "utf8"), "uncommitted-bytes");
    assert.equal(fs.existsSync(dst), false);
    assert.equal(readPathRemapStore(home).remaps[orig], undefined);
    assert.equal(readPathRemapStore(home).remaps[peerOld]?.to, peerNew, "peer concurrent rename must survive recovery");
  }

  // 5) Deep legacy remap (no projectRoot, 8 levels below project root) verifies projectIdentity accurately
  {
    const { home, target } = projectDrop(t);
    const deepDir = path.join(target, "l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8");
    fs.mkdirSync(deepDir, { recursive: true });
    const deepDest = path.join(deepDir, "deep.md");
    const legacyFrom = path.join(home, "legacy-src", "deep.md");
    fs.writeFileSync(deepDest, "deep-bytes", "utf8");
    const targetIdentity = readDirectoryIdentity(target);
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(
      resolvePathRemapStorePath(home),
      JSON.stringify({ version: 1, remaps: { [legacyFrom]: { to: deepDest, sessionKey: b, projectIdentity: targetIdentity, updatedAt: Date.now() } } }, null, 2) + "\n"
    );
    const hits = finalizeSessionFiles({ sessionKey: b, rawEdited: [legacyFrom], baseHome: home }).map(f => f.path);
    assert.deepEqual(hits, [deepDest], "legacy remap >6 levels deep must still resolve when target project identity matches");
  }
});

test("B2-3 P2/M1: post-commit ENOSPC preserves committed move, transient commit-proof EIO defers re-entrantly, and legacy v1 chain rollback restores A->B while keeping peer renames", async t => {
  const {
    resolvePendingSessionMoveTxPath,
    resolvePathRemapStorePath,
    serializeMoveStat,
    recoverPendingSessionFileMoves,
    readPathRemapStore,
    finalizeSessionFiles,
  } = require("../../src/core/fileTreeSync");
  const { resolveSessionGroupsPath } = require("../../src/core/sessionGroups");
  const { resolveProjectTopologyStorePath } = require("../../src/core/projectMemory");
  const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
  const { createHash } = require("node:crypto");

  // 1) group/journal-full/restart: ENOSPC when publishing committed tx journal AFTER session-groups.json published -> NO rollback, restart forward-recovers!
  {
    const { home, target, add, drop } = projectDrop(t);
    const orig = add("work/journal-full-group.md");
    fs.writeFileSync(orig, "group-enospc-bytes", "utf8");
    const dst = path.join(target, "work", "journal-full-group.md");
    const txPath = resolvePendingSessionMoveTxPath(home);
    const groupsPath = resolveSessionGroupsPath(home);
    const origRename = fs.renameSync;
    let groupPublished = false;
    let injected = false;
    t.mock.method(fs, "renameSync", (src, to) => {
      if (to === groupsPath) {
        const res = origRename(src, to);
        groupPublished = true;
        return res;
      }
      if (groupPublished && !injected && to === txPath) {
        injected = true;
        const err = new Error("ENOSPC simulated on committed journal");
        err.code = "ENOSPC";
        throw err;
      }
      return origRename(src, to);
    });
    await assert.rejects(drop(), /ENOSPC simulated/);
    t.mock.restoreAll();
    assert.equal(injected, true);
    assert.equal(fs.existsSync(txPath), true, "pending tx journal must stay on disk for forward recovery");
    assert.equal(fs.existsSync(orig), false, "source must NOT be rolled back after formal group commit");
    assert.equal(fs.readFileSync(dst, "utf8"), "group-enospc-bytes");
    assert.equal(readSessionGroups(home).length, 1);
    const hits = finalizeSessionFiles({ sessionKey: b, rawEdited: [orig], baseHome: home }).map(f => f.path);
    assert.deepEqual(hits, [dst]);
    assert.equal(fs.existsSync(txPath), false, "restart forward recovery must finalize journal");
  }

  // 2) project/journal-full/restart: ENOSPC when publishing committed tx journal AFTER project-topology.json published -> NO rollback, restart forward-recovers!
  {
    const { home, target, add, move, assignment } = projectDrop(t);
    const orig = add("work/journal-full-proj.md");
    fs.writeFileSync(orig, "proj-enospc-bytes", "utf8");
    const dst = path.join(target, "work", "journal-full-proj.md");
    const txPath = resolvePendingSessionMoveTxPath(home);
    const topoPath = resolveProjectTopologyStorePath(home);
    const origRename = fs.renameSync;
    let topoPublished = false;
    let injected = false;
    t.mock.method(fs, "renameSync", (src, to) => {
      if (to === topoPath) {
        const res = origRename(src, to);
        topoPublished = true;
        return res;
      }
      if (topoPublished && !injected && to === txPath) {
        injected = true;
        const err = new Error("ENOSPC simulated on project committed journal");
        err.code = "ENOSPC";
        throw err;
      }
      return origRename(src, to);
    });
    await assert.rejects(move(), /ENOSPC simulated/);
    t.mock.restoreAll();
    assert.equal(injected, true);
    assert.equal(fs.existsSync(txPath), true);
    assert.equal(fs.existsSync(orig), false);
    assert.equal(fs.readFileSync(dst, "utf8"), "proj-enospc-bytes");
    assert.equal(assignment()?.projectPath, target);
    const hits = finalizeSessionFiles({ sessionKey: b, rawEdited: [orig], baseHome: home }).map(f => f.path);
    assert.deepEqual(hits, [dst]);
    assert.equal(fs.existsSync(txPath), false);
  }

  // 3) group/read-error/restart & project/read-error/restart: transient EIO reading commit proof defers recovery, second call forward-recovers!
  for (const kind of ["sessionGroups", "projectOverride"]) {
    const { home, target, add } = projectDrop(t);
    const orig = add(`work/read-err-${kind}.md`);
    fs.writeFileSync(orig, `bytes-${kind}`, "utf8");
    const origStat = fs.lstatSync(orig, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, `read-err-${kind}.md`);
    fs.linkSync(orig, dst);
    const copyStat = fs.lstatSync(dst, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(orig), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(orig));
    fs.renameSync(orig, backup);
    const txId = `tx-eio-${kind}`;
    const writtenRemap = { to: dst, sessionKey: b, projectIdentity: readDirectoryIdentity(target), projectRoot: target, updatedAt: Date.now(), txId };
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(resolvePathRemapStorePath(home), JSON.stringify({ version: 1, remaps: { [orig]: writtenRemap } }, null, 2) + "\n");
    let proofFile;
    let commitTarget;
    if (kind === "sessionGroups") {
      proofFile = resolveSessionGroupsPath(home);
      const groupsJson = JSON.stringify({ version: 1, groups: [{ targetKey: a, sourceKeys: [b], lastMerge: { at: Date.now(), added: 1, moved: 1 } }] }, null, 2) + "\n";
      fs.writeFileSync(proofFile, groupsJson);
      commitTarget = { kind: "sessionGroups", file: proofFile, expectedHash: createHash("sha256").update(groupsJson).digest("hex"), targetKey: a, sourceKeys: [b], mergedAt: 1 };
    } else {
      proofFile = resolveProjectTopologyStorePath(home);
      const topo = JSON.parse(fs.readFileSync(proofFile, "utf8"));
      topo.sessionOverrides = { ...(topo.sessionOverrides || {}), [b]: { projectPath: target, projectName: "Target", standalone: false, updatedAt: Date.now() + 10 } };
      fs.writeFileSync(proofFile, JSON.stringify(topo, null, 2) + "\n");
      commitTarget = { kind: "projectOverride", file: proofFile, sessionKey: b, targetProjectPath: target, targetDiskIdentity: readDirectoryIdentity(target) };
    }
    const txPath = resolvePendingSessionMoveTxPath(home);
    fs.writeFileSync(txPath, JSON.stringify({
      version: 2, id: txId, pid: 999999, startedAt: Date.now() - 10, phase: "remaps_saved", createdDirs: [],
      remapUndo: { [orig]: { prev: null, written: writtenRemap } }, commitTarget,
      items: [{ from: orig, to: dst, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
    }) + "\n");

    const origReadFileSync = fs.readFileSync;
    let failOnce = true;
    t.mock.method(fs, "readFileSync", (p, ...args) => {
      if (failOnce && path.resolve(String(p)) === path.resolve(proofFile)) {
        failOnce = false;
        const err = new Error("Simulated EIO on commit proof");
        err.code = "EIO";
        throw err;
      }
      return origReadFileSync(p, ...args);
    });
    const firstRec = recoverPendingSessionFileMoves(home);
    t.mock.restoreAll();
    assert.equal(firstRec.recovered, false);
    assert.equal(firstRec.deferred, true, `${kind}: transient EIO must defer instead of rolling back`);
    assert.equal(fs.existsSync(txPath), true);
    assert.equal(fs.existsSync(dst), true);
    assert.equal(fs.existsSync(backup), true);

    // Second call after EIO clears forward-recovers cleanly
    const hits = finalizeSessionFiles({ sessionKey: b, rawEdited: [orig], baseHome: home }).map(f => f.path);
    assert.deepEqual(hits, [dst]);
    assert.equal(fs.existsSync(txPath), false);
    assert.equal(fs.existsSync(backup), false);
  }

  // 4) legacy-v1 chain rollback: A->B existed, B->C crashed at remaps_saved with v1 previousRemaps + peer concurrent rename
  {
    const { home, target, add } = projectDrop(t);
    const fileB = add("work/B.md");
    const fileA = path.join(path.dirname(fileB), "A.md");
    const peerOld = add("work/peer-v1.md");
    const peerNew = path.join(path.dirname(peerOld), "peer-v1-renamed.md");
    fs.writeFileSync(fileB, "legacy-v1-bytes", "utf8");
    const origStat = fs.lstatSync(fileB, { bigint: true });
    const dstDir = path.join(target, "work");
    fs.mkdirSync(dstDir, { recursive: true });
    const fileC = path.join(dstDir, "C.md");
    fs.linkSync(fileB, fileC);
    const copyStat = fs.lstatSync(fileC, { bigint: true });
    const holdDir = fs.mkdtempSync(path.join(path.dirname(fileB), ".hub-move-"));
    const backup = path.join(holdDir, path.basename(fileB));
    fs.renameSync(fileB, backup);
    const t0 = 1797371378013;
    const t1 = 1797371378027;
    fs.mkdirSync(path.dirname(resolvePathRemapStorePath(home)), { recursive: true });
    fs.writeFileSync(resolvePathRemapStorePath(home), JSON.stringify({
      version: 1,
      remaps: {
        [fileA]: { to: fileC, updatedAt: t1, firstMovedAt: t0 },
        [fileB]: { to: fileC, updatedAt: t1, sessionKey: b },
        [peerOld]: { to: peerNew, updatedAt: t1 + 5 },
      },
    }, null, 2) + "\n");
    fs.writeFileSync(resolvePendingSessionMoveTxPath(home), JSON.stringify({
      version: 1,
      id: "legacy-v1-chain-tx",
      pid: 999999,
      phase: "remaps_saved",
      createdDirs: [dstDir],
      previousRemaps: { [fileA]: { to: fileB, updatedAt: t0 } },
      items: [{ from: fileB, to: fileC, key: b, stat: serializeMoveStat(origStat), copyStat: serializeMoveStat(copyStat), backup }],
    }) + "\n");
    const rec = recoverPendingSessionFileMoves(home);
    assert.equal(rec.recovered, true);
    assert.equal(fs.readFileSync(fileB, "utf8"), "legacy-v1-bytes");
    assert.equal(fs.existsSync(fileC), false);
    const remapsAfter = readPathRemapStore(home).remaps;
    assert.equal(remapsAfter[fileB], undefined, "B->C must be removed");
    assert.equal(remapsAfter[fileA]?.to, fileB, "A->C must be restored to A->B");
    assert.equal(remapsAfter[peerOld]?.to, peerNew, "unrelated peer rename must be preserved");
  }
});
