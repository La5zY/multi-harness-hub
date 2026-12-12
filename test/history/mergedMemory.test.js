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
  assert.deepEqual(first, { targetKey: a, sourceKeys: [b] });
  saveGroupMemory(first, amendMemory([], [], addNote("Keep me")), home);
  await controller.merge(c, { sourceKey: a });
  const [next] = readSessionGroups(home);
  assert.deepEqual(next.sourceKeys, [a, b]);
  assert.equal(next.targetKey, c);
  assert.equal(next.memory[0].text, "Keep me");
  assert.match(calls[1].detail, /1 more grouped/);
  await controller.merge(a, { sourceKey: c });
  assert.deepEqual(readSessionGroups(home), [next]);
  await controller._remove(next, b);
  assert.deepEqual(readSessionGroups(home)[0].sourceKeys, [a]);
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

test("copy refuses stale sources, old revisions cannot edit, and refresh accepts new public messages", async t => {
  const { home, native, window } = fixture(t);
  const [group] = mergeSessionGroups(a, [b], home);
  let state, receive, dispose, clipboard;
  const webview = {
    asWebviewUri: name => name,
    postMessage(msg) { state = msg; },
    onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
  };
  window.createWebviewPanel = () => ({ webview, onDidDispose(fn) { dispose = fn; } });
  showMergedMemory({ window, ViewColumn: { Active: 1 }, Uri: { file: p => p, joinPath: path.join },
    env: { clipboard: { writeText(text) { clipboard = text; } } } }, {
    group, baseHome: home, resolveSources: () => [native.get(a), native.get(b)],
  });
  t.after(() => dispose());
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
});
