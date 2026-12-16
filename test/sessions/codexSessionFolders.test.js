// 真实项目登记、改名和两个 SQLite 索引，只有原生 app-server 由可控的测试替身代替。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { registerCustomProject, syncProjectFoldersOnDisk } = require("../../src/core/projectMemory");
const { CodexProvider } = require("../../src/providers/codexProvider");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");

const vscode = { workspace: { isTrusted: true } };

function setup(t) {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-native-folders-"));
  const from = path.join(baseHome, "old");
  const to = path.join(baseHome, "新 project");
  fs.mkdirSync(from);
  registerCustomProject({ projectPath: from, baseHome });
  const provider = new CodexProvider({ baseHome });
  const registry = new ProviderRegistry([provider], { baseHome });
  fs.mkdirSync(path.dirname(provider._legacyDb), { recursive: true });
  fs.mkdirSync(provider._locksDir);
  const state = new DatabaseSync(provider._stateDb);
  const local = new DatabaseSync(provider._legacyDb);
  t.after(() => {
    provider.dispose();
    state.close();
    local.close();
    fs.rmSync(baseHome, { recursive: true, force: true });
  });
  state.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, archived INTEGER, source TEXT, title TEXT, created_at INTEGER)");
  local.exec("CREATE TABLE local_thread_catalog(host_id TEXT, thread_id TEXT, cwd TEXT); " +
    "CREATE TABLE local_thread_catalog_metadata(catalog_revision INTEGER); INSERT INTO local_thread_catalog_metadata VALUES (0)");
  const insert = state.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, 'project', ?)");
  insert.run("main", from, 0, "vscode", 10);
  insert.run("child", from, 0, '{"subagent":{"id":"test"}}', 10);
  insert.run("archived", from, 1, "vscode", 10);
  for (const host of ["local", "remote"]) local.prepare("INSERT INTO local_thread_catalog VALUES (?, 'main', ?)").run(host, from);
  const calls = [];
  provider._resumeInFolder = async (_, id, cwd, valid) => {
    assert.ok(valid());
    calls.push(id);
    state.prepare("UPDATE threads SET cwd = ? WHERE id = ?").run(cwd, id);
    return { id, cwd };
  };
  const read = () => [
    state.prepare("SELECT cwd FROM threads WHERE id = 'main'").get().cwd,
    local.prepare("SELECT cwd FROM local_thread_catalog WHERE host_id = 'local'").get().cwd,
  ];
  const move = (src, dest) => {
    fs.renameSync(src, dest);
    syncProjectFoldersOnDisk(baseHome);
  };
  move(from, to);
  return { baseHome, provider, registry, sync: id => provider.sessionFolders.sync(vscode, id),
    calls, state, local, from, to, read, move };
}

test("a moved folder follows the main conversation, handoff and local index exactly once", async t => {
  const { provider, registry, sync, calls, state, local, from, to, read } = setup(t);
  assert.equal(provider.findHandoffThread("main").projectPath, to);
  assert.deepEqual(provider.listHandoffThreads(to).map(r => r.id), ["main"]);
  const launch = async (_v, _b, opts) => ({ ok: true, projectPath: opts.projectPath });
  provider.launch = provider.sendPrompt = launch;
  const options = { sessionId: "main", projectPath: from };
  const [scan, open, send] = await Promise.all([sync(), registry.launch("codex", vscode, {}, options),
    registry.sendPrompt("codex", vscode, {}, options)]);
  assert.deepEqual(scan.moved, ["main"]);
  assert.equal(open.projectPath, to);
  assert.equal(send.projectPath, to);
  assert.deepEqual(read(), [to, to]);
  assert.equal(sync(), undefined);
  assert.deepEqual(calls, ["main"]);
  assert.equal(local.prepare("SELECT catalog_revision FROM local_thread_catalog_metadata").get().catalog_revision, 1);
  assert.equal(local.prepare("SELECT cwd FROM local_thread_catalog WHERE host_id = 'remote'").get().cwd, from);
  assert.equal(state.prepare("SELECT COUNT(*) n FROM threads WHERE cwd = ?").get(from).n, 2);
  assert.equal(fs.existsSync(from), false);
});

test("active writers wait for the lock to disappear, without falling back to a terminal", async t => {
  const { provider, sync, calls, registry, from, to, read } = setup(t);
  const lock = path.join(provider._locksDir, "main.lock");
  fs.writeFileSync(lock, "");
  assert.deepEqual((await sync()).pending, ["main"]);
  assert.equal(sync(), undefined);
  provider.launch = provider.sendPrompt = () => assert.fail("cannot deliver while locked");
  for (const action of ["launch", "sendPrompt"]) {
    const result = await registry[action]("codex", vscode, {}, { sessionId: "main" });
    assert.equal(result.accepted, false);
  }
  assert.deepEqual(read(), [from, from]);
  fs.unlinkSync(lock);
  assert.ok((await sync()).ok);
  assert.deepEqual(read(), [to, to]);
  assert.deepEqual(calls, ["main"]);
});

test("restart repairs a stale local catalog without resuming an already migrated thread", async t => {
  const { baseHome, sync, state, calls, to, read } = setup(t);
  const latest = path.join(baseHome, "again");
  fs.renameSync(to, latest);
  syncProjectFoldersOnDisk(baseHome);
  state.prepare("UPDATE threads SET cwd = ? WHERE id = 'main'").run(latest);
  assert.ok((await sync()).ok);
  assert.deepEqual(read(), [latest, latest]);
  assert.deepEqual(calls, []);
});

test("a failed resume, false success and a concurrent catalog edit all stay pending", async t => {
  const { sync, provider, local, read, from, to } = setup(t);
  const real = provider._resumeInFolder;
  for (const fake of [async () => { throw new Error("locked"); }, async () => ({ id: "main", cwd: to })]) {
    provider._resumeInFolder = fake;
    assert.equal((await sync("main")).ok, false);
    assert.deepEqual(read(), [from, from]);
  }
  provider._resumeInFolder = (...args) => {
    local.exec("UPDATE local_thread_catalog SET cwd = 'unrelated'");
    return real(...args);
  };
  assert.equal((await sync("main")).ok, false);
  assert.deepEqual(read(), [to, "unrelated"]);
});

test("a reused old path, replaced destination, lost trust or remote host cannot rebind a session", async t => {
  const { provider, sync, calls, from, to, read } = setup(t);
  for (const api of [{ workspace: { isTrusted: false } }, { ...vscode, env: { remoteName: "ssh" } }]) {
    assert.equal(provider.sessionFolders.sync(api), undefined);
  }
  fs.mkdirSync(from);
  assert.equal((await sync("main")).ok, false);
  assert.equal(provider.findHandoffThread("main"), null);
  fs.rmdirSync(from);
  fs.renameSync(to, to + "-replacement");
  fs.mkdirSync(to);
  assert.equal((await sync("main")).ok, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(read(), [from, from]);
});

test("a later rename cannot claim new sessions that reused the first path", async t => {
  const { baseHome, provider, sync, state, calls, from, to, move } = setup(t);
  const { readPathRemapStore } = require("../../src/core/fileTreeSync");
  const first = readPathRemapStore(baseHome).remaps[from].updatedAt;
  state.exec("ALTER TABLE threads ADD COLUMN created_at_ms INTEGER");
  const created = state.prepare("UPDATE threads SET created_at = ?, created_at_ms = ? WHERE id = 'main'");
  created.run(Math.floor(first / 1000), null);
  assert.equal((await sync("main")).ok, false);
  created.run(Math.floor(first / 1000), first + 1);
  const latest = path.join(baseHome, "renamed again");
  t.mock.method(Date, "now", () => first + 5000);
  move(to, latest);
  assert.equal(readPathRemapStore(baseHome).remaps[from].firstMovedAt, first);
  assert.deepEqual((await sync("main")).moved, []);
  assert.equal(provider.findHandoffThread("main").projectPath, from);
  assert.deepEqual(provider.listHandoffThreads(latest), []);
  assert.deepEqual(calls, []);
});

test("recheck identity before resume and recover on manual refresh after the volume returns", async t => {
  const { provider, sync, read, from, to } = setup(t);
  const resume = provider._resumeInFolder;
  provider._resumeInFolder = async (_, id, cwd, valid) => {
    fs.renameSync(cwd, cwd + "-offline");
    assert.equal(valid(), false);
    throw new Error("offline");
  };
  assert.equal((await sync()).ok, false);
  assert.deepEqual(read(), [from, from]);
  fs.renameSync(to + "-offline", to);
  provider._resumeInFolder = resume;
  assert.ok((await provider.sessionFolders.sync(vscode, undefined, true)).ok);
  assert.deepEqual(read(), [to, to]);
});

test("another native writer moving the thread elsewhere keeps the companion index pending", async t => {
  const { baseHome, sync, state, calls, from, read } = setup(t);
  state.prepare("UPDATE threads SET cwd = ? WHERE id = 'main'").run(baseHome);
  assert.deepEqual((await sync("main")).pending, ["main"]);
  assert.deepEqual(calls, []);
  assert.deepEqual(read(), [baseHome, from]);
});

test("a session launch is cancelled if selection changes during recovery", async t => {
  const { provider, registry } = setup(t);
  let selected = true;
  const resume = provider._resumeInFolder;
  provider._resumeInFolder = async (...args) => {
    selected = false;
    return resume(...args);
  };
  provider.launch = () => assert.fail("must not switch threads");
  const result = await registry.launch("codex", vscode, {}, { sessionId: "main", canRestore: () => selected });
  assert.equal(result.accepted, false);
});
