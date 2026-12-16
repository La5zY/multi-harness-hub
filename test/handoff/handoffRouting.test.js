// 验证跨项目交接遇到同名、旧会话和目录别名时的选择
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { recordHandoff, resolveHandoff } = require("../../src/core/handoffRouting");

// 每例使用独立的临时目录，构造同时存在近期无关会话与旧任务会话的索引。
function fixture(t) {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-handoff-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const projectPath = path.join(baseHome, "main");
  const sessions = [["codex", "a"], ["claude", "b"], ["claude", "z"]].map(([harness, id]) => ({
    harness, id, projectPath, title: "release 2.0", updatedAt: id === "z" ? 1000 : 1,
  }));
  return { projectPath, sessions, baseHome, sourceHarness: "codex", sourceSessionId: "a", targetHarness: "claude" };
}

test("旧会话显式登记后可 A→B→A→B，无关的近期会话不影响选择", t => {
  const ctx = fixture(t);
  assert.equal(resolveHandoff(ctx).sessionId, "");
  assert.equal(resolveHandoff({ ...ctx, targetSessionId: "b" }).sessionId, "b");
  recordHandoff({ ...ctx, targetSessionId: "b", sessionId: "b" });
  const reverse = { ...ctx, sourceHarness: "claude", sourceSessionId: "b", targetHarness: "codex" };
  assert.equal(resolveHandoff(reverse).sessionId, "a");
  recordHandoff({ ...reverse, sessionId: "a" });
  assert.equal(resolveHandoff({ ...ctx, mode: "continue" }).sessionId, "b");
  assert.equal(resolveHandoff({ ...ctx, mode: "new" }).sessionId, "");
});

test("并行任务隔离，共用来源时必须显式消歧", t => {
  const ctx = fixture(t);
  recordHandoff({ ...ctx, taskId: "one", sessionId: "b" });
  assert.equal(resolveHandoff({ ...ctx, taskId: "two" }).sessionId, "");
  recordHandoff({ ...ctx, taskId: "two", sessionId: "z" });
  assert.throws(() => resolveHandoff(ctx), { code: "HANDOFF_AMBIGUOUS" });
  assert.equal(resolveHandoff({ ...ctx, taskId: "one", sourceSessionId: "" }).sessionId, "b");
  assert.equal(resolveHandoff({ ...ctx, taskId: "two" }).sessionId, "z");
  assert.equal(resolveHandoff({ ...ctx, sourceSessionId: "" }).sessionId, "");
  assert.equal(resolveHandoff({ ...ctx, taskId: "two", projectPath: path.join(ctx.baseHome, "worktree") }).sessionId, "");
});

test("严格校验显式及已绑定的目标，拒绝缺失、错误工作树和错误 Harness", t => {
  const ctx = fixture(t);
  recordHandoff({ ...ctx, sessionId: "b" });
  for (const targetSessionId of ["", "b"]) {
    for (const sessions of [[], [{ id: "b", harness: "codex", projectPath: ctx.projectPath }],
      [...ctx.sessions, { id: "b", harness: "claude", projectPath: ctx.baseHome }]]) {
      assert.throws(() => resolveHandoff({ ...ctx, sessions, targetSessionId }), { code: "HANDOFF_TARGET_UNAVAILABLE" });
    }
  }
});

test("同一任务存在多个目标时保留选择，重复登记幂等", t => {
  const ctx = fixture(t);
  for (const sessionId of ["b", "b", "z"]) recordHandoff({ ...ctx, sessionId, taskId: "one" });
  assert.throws(() => resolveHandoff({ ...ctx, taskId: "one" }), { code: "HANDOFF_AMBIGUOUS" });
  assert.equal(resolveHandoff({ ...ctx, taskId: "one", targetSessionId: "z" }).sessionId, "z");
});

test("无来源、无任务不建立绑定，显式继续缺少目标报错", t => {
  const ctx = fixture(t);
  recordHandoff({ ...ctx, sourceSessionId: "", sessionId: "b" });
  assert.throws(() => resolveHandoff({ ...ctx, mode: "continue" }), { code: "HANDOFF_UNBOUND" });
  for (const invalid of [{ mode: "new", targetSessionId: "b" }, { mode: "unknown" }, { projectPath: "" }, { sourceHarness: "" }]) {
    assert.throws(() => resolveHandoff({ ...ctx, ...invalid }), { code: "HANDOFF_INVALID" });
  }
  assert.throws(() => recordHandoff({ ...ctx, targetSessionId: "b", sessionId: "z" }), { code: "HANDOFF_INVALID" });
});

test("显式改选或新建后仅更新该任务的首选目标", t => {
  const ctx = fixture(t);
  const task = { ...ctx, taskId: "one" };
  recordHandoff({ ...ctx, taskId: "two", sessionId: "b" });
  recordHandoff({ ...task, sessionId: "b" });
  recordHandoff({ ...task, targetSessionId: "z", sessionId: "z" });
  assert.equal(resolveHandoff(task).sessionId, "z");
  recordHandoff({ ...task, mode: "new", sessionId: "b" });
  assert.equal(resolveHandoff(task).sessionId, "b");
  assert.equal(resolveHandoff({ ...ctx, taskId: "two" }).sessionId, "b");
  assert.throws(() => resolveHandoff(ctx), { code: "HANDOFF_AMBIGUOUS" });
});

test("同一 Harness 以成功接手的目标为继续方向", t => {
  const ctx = { ...fixture(t), sourceHarness: "claude", sourceSessionId: "b" };
  recordHandoff({ ...ctx, sessionId: "z" });
  assert.equal(resolveHandoff(ctx).sessionId, "z");
  assert.equal(resolveHandoff({ ...ctx, sourceSessionId: "z" }).sessionId, "z");
});

test("工作目录别名和真实目录共享绑定，其他工作树单独匹配", t => {
  const ctx = fixture(t);
  const alias = path.join(ctx.baseHome, "alias");
  const worktree = path.join(ctx.baseHome, "worktree");
  fs.mkdirSync(ctx.projectPath);
  fs.mkdirSync(worktree);
  fs.symlinkSync(ctx.projectPath, alias, "junction");
  recordHandoff({ ...ctx, projectPath: alias, sessionId: "b" });
  assert.equal(resolveHandoff(ctx).sessionId, "b");
  assert.equal(resolveHandoff({ ...ctx, projectPath: alias }).sessionId, "b");
  assert.equal(resolveHandoff({ ...ctx, projectPath: worktree }).sessionId, "");
});

test("原生线程查询覆盖展示归属，支持最近列表外线程并拒绝归档和内部子代理", t => {
  const { DatabaseSync } = require("node:sqlite");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const ctx = fixture(t);
  const provider = new CodexProvider();
  provider._stateDb = path.join(ctx.baseHome, "state_5.sqlite");
  const db = new DatabaseSync(provider._stateDb);
  try {
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, archived INTEGER, source TEXT)");
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?)");
    insert.run("old", ctx.projectPath, "older task", 0, "vscode");
    insert.run("other", ctx.baseHome, "", 0, null);
    insert.run("gone", ctx.projectPath, "", 1, null);
    insert.run("child", ctx.projectPath, "", 0, '{ "subagent" : { "thread_spawn": {} } }');
  } finally {
    db.close();
  }
  // 通过提供器查找指定接力线程。
  const lookupTarget = id => provider.findHandoffThread(id);
  const opts = { ...ctx, sessions: [], targetHarness: "codex", lookupTarget };
  assert.equal(resolveHandoff({ ...opts, targetSessionId: "old" }).sessionId, "old");
  recordHandoff({ ...opts, taskId: "old-task", sessionId: "old" });
  assert.equal(resolveHandoff({ ...opts, taskId: "old-task" }).sessionId, "old");
  for (const targetSessionId of ["other", "gone", "child", "old' OR 1=1 --"]) {
    const sessions = [{ harness: "codex", id: targetSessionId, projectPath: ctx.projectPath }];
    assert.throws(() => resolveHandoff({ ...opts, sessions, targetSessionId }), { code: "HANDOFF_TARGET_UNAVAILABLE" });
  }
});

test("进程间预留按项目和目标隔离，持有进程退出后立即恢复", async t => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const { withHandoffReservation } = require("../../src/core/handoffRouting");
  const ctx = fixture(t);
  const modulePath = require.resolve("../../src/core/handoffRouting");
  const child = spawn(process.execPath, ["-e", `
    const { withHandoffReservation } = require(process.argv[1]);
    withHandoffReservation(JSON.parse(process.argv[2]), () => {
      process.send("reserved");
      return new Promise(() => setInterval(() => {}, 5000));
    });
  `, modulePath, JSON.stringify(ctx)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill());
  await once(child, "message");
  // 为测试返回固定的接力应答。
  const action = async () => "ack";
  await assert.rejects(withHandoffReservation({ ...ctx, taskId: "unrelated" }, action), { code: "HANDOFF_BUSY" });
  assert.equal(await withHandoffReservation({ ...ctx, targetHarness: "codex" }, action), "ack");
  assert.equal(await withHandoffReservation({ ...ctx, projectPath: ctx.baseHome }, action), "ack");
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
  await assert.rejects(withHandoffReservation(ctx, async () => { throw new Error("failed"); }), /failed/);
  assert.equal(await withHandoffReservation(ctx, action), "ack");
});

test("候选列表覆盖全部同工作目录线程含别名，保留显示名顺序与旧版数据库支持", t => {
  const { DatabaseSync } = require("node:sqlite");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const ctx = fixture(t);
  const provider = new CodexProvider();
  provider._stateDb = path.join(ctx.baseHome, "state_5.sqlite");
  provider._indexPath = path.join(ctx.baseHome, "session_index.jsonl");
  fs.writeFileSync(provider._indexPath, JSON.stringify({ id: "alias", thread_name: "Index title" }));
  fs.mkdirSync(ctx.projectPath);
  const alias = path.join(ctx.baseHome, "link");
  fs.symlinkSync(ctx.projectPath, alias, "junction");
  const db = new DatabaseSync(provider._stateDb);
  try {
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, archived INTEGER, source TEXT, updated_at INTEGER)");
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 210; i++) insert.run("main-" + i, ctx.projectPath, "task  " + i, 0, "cli", i);
    insert.run("alias", alias, "fallback", 0, null, 300);
    insert.run("elsewhere", ctx.baseHome, "other", 0, null, 400);
    insert.run("child", alias, "child", 0, '{"subagent":"guardian"}', 500);
    insert.run("archived", alias, "archived", 1, null, 600);
    const old = provider.listHandoffThreads(ctx.projectPath);
    assert.equal(old.length, 211);
    assert.deepEqual(old.slice(0, 2), [{ id: "alias", title: "Index title" }, { id: "main-209", title: "task 209" }]);
    db.exec("ALTER TABLE threads ADD COLUMN name TEXT; UPDATE threads SET name = 'New title' WHERE id = 'alias'");
    assert.deepEqual(provider.listHandoffThreads(alias)[0], { id: "alias", title: "New title" });
  } finally { db.close(); }
});

test("legacy SQLite CLI finds a thread by exact ID and lists titles for its workspace", t => {
  const { spawnSync, execFileSync } = require("node:child_process");
  if (spawnSync("sqlite3", ["-version"]).status !== 0) return t.skip("requires the sqlite3 CLI");
  const { DatabaseSync } = require("node:sqlite");
  const ctx = fixture(t);
  fs.mkdirSync(ctx.projectPath);
  const dbPath = path.join(ctx.baseHome, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  const id = "a 'quoted' 线程";
  db.exec("CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, archived INTEGER, source TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, 0, NULL)").run(id, ctx.projectPath, "older");
  db.close();
  const result = execFileSync(process.execPath, ["-e", `
    const Module = require("node:module");
    const load = Module._load;
    Module._load = function(name, ...args) {
      if (name === "node:sqlite") throw new Error("unavailable");
      return load.call(this, name, ...args);
    };
    const provider = new (require(process.argv[1]).CodexProvider)();
    provider._stateDb = process.argv[2];
    provider._indexPath = process.argv[2] + ".jsonl";
    console.log(JSON.stringify([provider.findHandoffThread(process.argv[3]), provider.listHandoffThreads(process.argv[4])]));
  `, require.resolve("../../src/providers/codexProvider"), dbPath, id, ctx.projectPath], { encoding: "utf8", windowsHide: true });
  const [thread, list] = JSON.parse(result);
  assert.equal(thread.id, id);
  assert.deepEqual(list, [{ id, title: "older" }]);
});

test("MH-CONVERGE-02: explicit-target taskless uncertain confirmation settles cleanly with multiple prior task bindings without adding duplicate groups", t => {
  const {
    computeHandoffActionId,
    recordUncertainHandoff,
    resolveUncertainHandoff,
    listUncertainHandoffs,
  } = require("../../src/core/handoffRouting");
  const ctx = fixture(t);
  fs.mkdirSync(ctx.projectPath, { recursive: true });
  const groupCount = () => {
    const dir = path.join(ctx.baseHome, ".multi-harness-hub", "handoffs");
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.endsWith(".receipts.json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
      .reduce((sum, arr) => sum + arr.length, 0);
  };

  for (const taskId of ["task-1", "task-2"]) {
    const resolved = resolveHandoff({ ...ctx, taskId, targetSessionId: "b", mode: "continue" });
    assert.equal(resolved.sessionId, "b");
    recordHandoff({ ...ctx, taskId, targetSessionId: "b", sessionId: "b" });
  }
  const beforeGroups = groupCount();
  assert.equal(beforeGroups, 2);

  // 未指定目标且无 taskId 时仍必须触发 HANDOFF_AMBIGUOUS 防护
  assert.throws(() => resolveHandoff({ ...ctx, mode: "auto" }), { code: "HANDOFF_AMBIGUOUS" });

  // 第 3 次省略 taskId 但明确指定目标并落入 uncertain 时，人工确认送达须在同一锁下结清且不追加无任务号重复组
  const resolved3 = resolveHandoff({ ...ctx, targetSessionId: "b", mode: "continue" });
  assert.equal(resolved3.sessionId, "b");
  const actionId = computeHandoffActionId({
    ...ctx,
    targetSessionId: "b",
    mode: "continue",
    prompt: "follow-up check",
  });
  const uncertain = recordUncertainHandoff({
    ...ctx,
    actionId,
    targetSessionId: "b",
    mode: "continue",
    prompt: "follow-up check",
    sessionId: "b",
    error: "uncertain receipt",
  });
  assert.ok(uncertain.actionId);
  assert.equal(
    listUncertainHandoffs({ baseHome: ctx.baseHome, projectPath: ctx.projectPath, targetHarness: ctx.targetHarness }).length,
    1
  );

  const settled = resolveUncertainHandoff({
    ...ctx,
    actionId: uncertain.actionId,
    attemptId: uncertain.attemptId,
    outcome: "confirmed_sent",
    sessionId: "b",
    humanConfirmed: true,
  });
  assert.equal(settled.ok, true);
  assert.equal(settled.cleared, true);
  assert.equal(
    listUncertainHandoffs({ baseHome: ctx.baseHome, projectPath: ctx.projectPath, targetHarness: ctx.targetHarness }).length,
    0
  );
  assert.equal(groupCount(), beforeGroups);
});
