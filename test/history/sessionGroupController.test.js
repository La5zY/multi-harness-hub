// 验证会话合并控制器、阅读器与原生继续聊天的分工
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { SessionGroupController } = require("../../src/services/sessionGroupController");
const { CodexProvider } = require("../../src/providers/codexProvider");
const { ClaudeProvider } = require("../../src/providers/claudeProvider");
const { readSessionGroups, mergeSessionGroups } = require("../../src/core/sessionGroups");

test("picker groups native histories across harnesses, reopens by ID and continues only the target", async t => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-controller-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const id = "shared-id";
  const targetKey = "codex:" + id;
  const sourceKey = "claude:" + id;
  const targetFile = path.join(baseHome, "rollout.jsonl");
  const claudeRoot = path.join(baseHome, ".claude", "projects");
  const sourceFile = path.join(claudeRoot, "project-a", id + ".jsonl");
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  const nativeCodex = JSON.stringify({ type: "session_meta", payload: { id } }) + "\n" +
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Target question" } }) + "\n";
  const nativeClaude = JSON.stringify({ type: "user", sessionId: id, cwd: baseHome,
    message: { role: "user", content: "Source question" } }) + "\n";
  fs.writeFileSync(targetFile, nativeCodex);
  fs.writeFileSync(sourceFile, nativeClaude);
  const codex = new CodexProvider();
  codex._stateDb = path.join(baseHome, "state_5.sqlite");
  codex._indexPath = path.join(baseHome, "session_index.jsonl");
  const db = new DatabaseSync(codex._stateDb);
  db.exec("CREATE TABLE threads(id TEXT, title TEXT, cwd TEXT, rollout_path TEXT, source TEXT, archived INTEGER)");
  db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,0)").run(id, "Target", baseHome, targetFile, "user");
  db.close();
  const claude = new ClaudeProvider();
  claude._projectsRoot = claudeRoot;
  let sessions = [codex.findHistoryThread(id), claude.findHistoryThread(id)];
  let reader, cancel = false, created = 0, revealed = 0, closed = 0;
  const launches = [], warnings = [], receipts = [];
  const subject = new SessionGroupController({
    baseHome, registry: { get: h => ({ codex, claude })[h], loadAll: () => ({ sessions }) },
    getConfig: () => ({}), refresh() {}, continueTarget: session => launches.push(session),
    onMerged: (_, group) => receipts.push(group),
    showHistory: (_, opts) => {
      reader = opts;
      created++;
      let onDispose;
      return { visible: true, reveal() { revealed++; }, onDidDispose(fn) { onDispose = fn; }, dispose() { closed++; onDispose(); } };
    },
    vscode: { window: {
      showWarningMessage: text => warnings.push(text),
      showInformationMessage: text => warnings.push(text),
      showQuickPick: (items, opts) => {
        if (cancel) return undefined;
        if (!opts.canPickMany) return items.find(i => i.description === targetKey);
        assert.equal(items.find(i => i.description === sourceKey).picked, true);
        return items.filter(i => i.description === sourceKey);
      },
    } },
  });
  t.after(() => subject.dispose());
  cancel = true;
  await subject.merge(sourceKey);
  assert.deepEqual(readSessionGroups(baseHome), []);
  assert.deepEqual(receipts, []);
  cancel = false;
  await subject.merge(sourceKey);
  assert.deepEqual(warnings, []);
  assert.equal(receipts.length, 1);
  const { at } = receipts[0].lastMerge;
  assert.ok(at > 0);
  assert.deepEqual(readSessionGroups(baseHome), [{ targetKey, sourceKeys: [sourceKey], lastMerge: { at, added: 1, moved: 0 } }]);
  assert.deepEqual(receipts, readSessionGroups(baseHome));
  assert.deepEqual([created, revealed, launches.length], [0, 0, 0]);
  await subject.open(targetKey);
  assert.equal(reader.targetKey, targetKey);
  assert.deepEqual(reader.sources.map(s => s.filePath), [targetFile, fs.realpathSync(sourceFile)]);
  sessions = [];
  await subject.open(sourceKey);
  assert.deepEqual([created, revealed, closed], [1, 1, 0]);
  // A group change committed in another window releases the stale panel.
  const closeFormerReader = subject.captureVisibleReader(targetKey);
  assert.equal(subject.captureVisibleReader(sourceKey), null);
  mergeSessionGroups(targetKey, ["antigravity:missing"], baseHome);
  await subject.openMemory(targetKey, receipts[0]);
  assert.match(warnings.pop(), /group changed/);
  // 另一窗口已改组，文件监听通知抵达前也不能从旧阅读器继续。
  await reader.onContinue(id);
  assert.deepEqual(launches, []);
  subject.onGroupFileChanged();
  assert.equal(closed, 1);
  await subject.open(sourceKey);
  assert.equal(created, 2);
  closeFormerReader();
  assert.equal(closed, 1);
  assert.equal(reader.sources[2].filePath, "");
  assert.deepEqual(reader.sources.map(s => s.key), [targetKey, sourceKey, "antigravity:missing"]);
  await reader.onContinue(sourceKey);
  assert.deepEqual(launches, []);
  await reader.onContinue(id);
  assert.deepEqual(launches.map(s => s.key), [targetKey]);
  await subject.ungroup(targetKey);
  assert.equal(closed, 2);
  assert.deepEqual(readSessionGroups(baseHome), []);
  assert.equal(fs.readFileSync(targetFile, "utf8"), nativeCodex);
  assert.equal(fs.readFileSync(sourceFile, "utf8"), nativeClaude);
  sessions = [codex.findHistoryThread(id), claude.findHistoryThread(id)];
  fs.writeFileSync(targetFile, nativeCodex.replace('"' + id + '"', '"unrelated"'));
  await subject.merge(sourceKey);
  assert.deepEqual(readSessionGroups(baseHome), []);
  assert.match(warnings.at(-1), /unavailable/);
});


test("exact Codex history lookup preserves custom names in older schemas and excludes native child threads", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-schema-"));
  const codex = new CodexProvider();
  codex._stateDb = path.join(base, "state_5.sqlite");
  codex._indexPath = path.join(base, "session_index.jsonl");
  const db = new DatabaseSync(codex._stateDb);
  t.after(() => {
    db.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)");
  db.prepare("INSERT INTO threads VALUES(?,?,?,?,0)").run("old-id", "Custom title", base, path.join(base, "old.jsonl"));
  assert.equal(codex.findHistoryThread("old-id").title, "Custom title");
  codex._rootDir = base;
  db.exec("UPDATE threads SET archived = 1");
  const savedFile = path.join(base, "archived_sessions", "old.jsonl");
  fs.mkdirSync(path.dirname(savedFile));
  fs.writeFileSync(savedFile, JSON.stringify({ type: "session_meta", payload: { id: "old-id" } }));
  assert.equal(codex.findHistoryThread("old-id"), null);
  assert.equal(codex.findHistoryThread("old-id", { includeArchived: true }).filePath, savedFile);
  db.exec("UPDATE threads SET archived = 0");
  db.exec("ALTER TABLE threads ADD COLUMN source TEXT");
  for (const source of ["subagent", JSON.stringify({ subagent: { thread_spawn: {} } })]) {
    db.prepare("UPDATE threads SET source = ?").run(source);
    assert.equal(codex.findHistoryThread("old-id"), null);
  }
});

test("an open reader resolves archived, unavailable and restored Codex transcripts by ID on refresh", async t => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-move-"));
  const codex = new CodexProvider();
  codex._rootDir = baseHome;
  codex._stateDb = path.join(baseHome, "state_5.sqlite");
  codex._indexPath = path.join(baseHome, "session_index.jsonl");
  const db = new DatabaseSync(codex._stateDb);
  t.after(() => {
    db.close();
    fs.rmSync(baseHome, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)");
  const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,0)");
  for (const id of ["main", "source"]) {
    const file = path.join(baseHome, id + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n" +
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Text from " + id } }) + "\n");
    insert.run(id, id, baseHome, file);
  }
  let receive, page, init;
  const disposers = [];
  const panel = {
    onDidDispose(fn) { disposers.push(fn); },
    dispose() { for (const fn of disposers) fn(); },
    webview: {
      onDidReceiveMessage(fn) { receive = fn; },
      postMessage(msg) {
        if (msg.type === "page") page = msg;
        if (msg.type === "init") init = msg;
      },
    },
  };
  const controller = new SessionGroupController({
    baseHome, registry: { get: () => codex },
    vscode: { ViewColumn: { Active: 1 }, window: { createWebviewPanel: () => panel } },
  });
  t.after(() => controller.dispose());
  mergeSessionGroups("codex:main", ["codex:source"], baseHome);
  await controller.open("codex:main");
  await receive({ action: "ready" });
  const hasBoth = () => assert.deepEqual(page.items.filter(item => item.label === "User").map(item => item.body),
    ["Text from main", "Text from source"]);
  hasBoth();
  const active = path.join(baseHome, "source.jsonl");
  const archived = path.join(baseHome, "archived_sessions", "source.jsonl");
  fs.mkdirSync(path.dirname(archived));
  fs.renameSync(active, archived);
  const move = db.prepare("UPDATE threads SET archived = ?, rollout_path = ?, title = ? WHERE id = 'source'");
  move.run(1, archived, "Archived name");
  await receive({ action: "refresh" });
  hasBoth();
  assert.match(init.sources[1].title, /Archived name/);
  fs.renameSync(archived, active);
  await receive({ action: "refresh" });
  assert.match(JSON.stringify(page.items), /unavailable/);
  move.run(0, active, "Restored name");
  await receive({ action: "refresh" });
  hasBoth();
  assert.match(init.sources[1].title, /Restored name/);
  assert.equal(init.targetKey, "codex:main");
});
