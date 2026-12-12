// 验证窗口间已读状态与专用会话绑定的并发保存
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeSessionStore, makeSeenSessionStore } = require("../../src/core/windowSessionStores");
const { createPersistentSessionCoordinator } = require("../../src/core/dedicatedChatSessions");

const legacy = "harnessHub.seenSessions";
function memento(initial = {}) {
  let values = { ...initial };
  return {
    keys: () => Object.keys(values),
    get: (key, fallback) => values[key] ?? fallback,
    update: async (key, value) => {
      if (value === undefined) delete values[key];
      else values[key] = value;
    },
    snapshot: () => ({ ...values }),
    receive: snapshot => { values = { ...snapshot }; },
  };
}

test("seen timestamps migrate only after persistence succeeds, including already seeded profiles", async () => {
  const host = memento({ [legacy]: { a: 20, b: 40 }, [legacy + ".a"]: 30, [legacy + "Initialized"]: true });
  const seen = makeSeenSessionStore(host);
  const update = host.update;
  host.update = (k, v) => k === legacy + ".b" ? Promise.reject(new Error("write failed")) : update(k, v);
  await seen.seedIfUninitialized([]);
  assert.deepEqual(host.get(legacy), { a: 20, b: 40 });
  host.update = update;
  await seen.seedIfUninitialized([{ harness: "codex", id: "ignored" }]);
  assert.equal(host.get(legacy), undefined);
  assert.equal(seen.get("a"), 30);
  assert.equal(seen.get("b"), 40);
  assert.equal(seen.get("codex:ignored"), 0);
});

test("seen cap is deterministic for tied timestamps and older observations cannot undo newer ones", async () => {
  const keys = Array.from({ length: 1203 }, (_, i) => String(i).padStart(4, "0"));
  const a = memento({ [legacy]: Object.fromEntries(keys.slice().reverse().map(k => [k, 10])) });
  const b = memento({ [legacy]: Object.fromEntries(keys.map(k => [k, 10])) });
  for (const host of [a, b]) {
    const seen = makeSeenSessionStore(host);
    await seen.markSeen("1202", 20);
    await seen.markSeen("1202", 1);
    assert.equal(seen.get("1202"), 20);
    assert.equal(seen.get("1198"), 10);
    assert.equal(seen.get("1199"), 0);
    assert.equal(host.keys().length, 1200);
  }
  assert.deepEqual(a.snapshot(), b.snapshot());
});

test("successive windows respect delivered harness IDs, clears and seen timestamps", async () => {
  const storage = "review";
  const a = memento({ [storage]: { codex: "legacy", claude: "original" } });
  const b = memento(a.snapshot());
  const first = makeSessionStore(a, storage);
  const second = makeSessionStore(b, storage);
  const coordinator = createPersistentSessionCoordinator(first);
  const registry = { get: () => undefined };
  coordinator.saveSessionId("codex", "local");
  await new Promise(resolve => setImmediate(resolve));
  b.receive(a.snapshot());
  await second.set("codex", "remote");
  await second.set("claude", "other");
  await makeSeenSessionStore(b).markSeen("codex:remote", 100);
  a.receive(b.snapshot());
  coordinator.clearIfMatch("codex", "local");
  assert.equal(coordinator.resolveSessionId(registry, "codex"), "remote");
  assert.equal(coordinator.resolveSessionId(registry, "claude"), "other");
  coordinator.clearIfMatch("codex", "remote");
  await makeSeenSessionStore(a).markSeen("codex:remote", 5);
  b.receive(a.snapshot());
  assert.equal(second.get("codex"), "");
  assert.equal(second.get("claude"), "other");
  assert.equal(makeSeenSessionStore(b).get("codex:remote"), 100);
});

test("rejected queued task releases the harness and a later task still runs", async () => {
  const coordinator = createPersistentSessionCoordinator();
  const rejection = coordinator.enqueue("codex", () => { throw new Error("intentional"); });
  const next = coordinator.enqueue("codex", () => "next");
  await assert.rejects(rejection, /intentional/);
  assert.equal(await next, "next");
  assert.equal(coordinator.isBusy("codex"), false);
  await new Promise(resolve => setImmediate(resolve)); // Node test reports any orphaned rejection.
});

test("an empty startup baseline survives reload and distinguishes prior activity from a genuinely new chat", async () => {
  const host = memento();
  await makeSeenSessionStore(host).seedIfUninitialized([]);
  const baseline = host.get(legacy + "Initialized");
  assert.equal(typeof baseline, "number");
  const reopened = makeSeenSessionStore(memento(host.snapshot()));
  await reopened.seedIfUninitialized([
    { harness: "codex", id: "prior", updatedAt: baseline - 1 },
    { harness: "codex", id: "new", updatedAt: baseline + 1 },
  ]);
  assert.ok(reopened.get("codex:prior") >= baseline - 1);
  assert.equal(reopened.get("codex:new"), 0);
});

test("pending coordinator cache is isolated by harness and releases after its own write", async () => {
  const data = new Map([["claude", "initial"]]);
  let finish;
  const coordinator = createPersistentSessionCoordinator({
    get: h => data.get(h),
    set: (h, id) => new Promise(resolve => {
      finish = () => { data.set(h, id); resolve(); };
    }),
  });
  const read = h => coordinator.resolveSessionId({ get: () => undefined }, h);
  coordinator.saveSessionId("codex", "pending");
  assert.equal(read("codex"), "pending");
  data.set("claude", "changed-in-other-window");
  assert.equal(read("claude"), "changed-in-other-window");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  data.set("codex", "newer-remote");
  assert.equal(read("codex"), "newer-remote");
});

test("independent extension hosts keep read timestamps, dedicated IDs and conditional clears across restarts", async t => {
  const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
  const { execFile } = require("node:child_process");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hub-window-stores-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = `
    const {makeSeenSessionStore,makeSessionStore}=require(process.argv[1]);
    const [dir,id]=process.argv.slice(2);
    const old={ keys:()=>[],get:()=>undefined };
    const seen=makeSeenSessionStore(old,dir), review=makeSessionStore(old,"review",dir);
    (async()=>{for(let i=0;i<12;i++) await seen.markSeen(id+":"+i,i+1);
      await seen.markSeen("shared",Number(id)+10); await review.set(id,"thread-"+id);})().catch(e=>{ console.error(e);process.exitCode=1; });`;
  await Promise.all(["1","2","3"].map(id => new Promise((resolve,reject) =>
    execFile(process.execPath, ["-e", script, require.resolve("../../src/core/windowSessionStores"), directory, id],
      err => err ? reject(err) : resolve()))));
  const seen = makeSeenSessionStore(memento(), directory);
  const review = makeSessionStore(memento(), "review", directory);
  const snapshot = seen.readTimes();
  assert.equal(snapshot("shared"), 13);
  for (const id of ["1","2","3"]) {
    for (let i = 0; i < 12; i++) assert.equal(snapshot(id + ":" + i), i + 1);
    assert.equal(review.get(id), "thread-" + id);
  }
  await review.clearIfMatch("1", "previous");
  assert.equal(review.get("1"), "thread-1");
  await review.clearIfMatch("1", "thread-1");
  assert.equal(makeSessionStore(memento({review:{"1":"old"}}), "review", directory).get("1"), "");
  const file = path.join(directory, legacy + ".json");
  fs.writeFileSync(file, "{broken");
  await assert.rejects(seen.markSeen("new", 99));
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test("all three providers at the configured maximum stay read after seeding, mark-all and restart", async t => {
  const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-all-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limit = require("../../package.json").contributes.configuration.properties["harnessHub.maxSessionsPerHarness"].maximum;
  const rows = ["codex", "claude", "antigravity"].flatMap(harness =>
    Array.from({ length: limit }, (_, i) => ({ harness, id: String(i), updatedAt: 12345 })));
  const open = () => makeSeenSessionStore(memento(), dir);
  const unread = () => {
    const times = open().readTimes();
    return rows.filter(r => r.updatedAt > times(r.harness + ":" + r.id) + 1000).length;
  };
  await open().seedIfUninitialized(rows);
  assert.equal(unread(), 0);
  for (const row of rows) row.updatedAt = Date.now() + 10000;
  assert.equal(unread(), rows.length);
  await open().markManySeen(rows);
  assert.equal(unread(), 0);
  rows[0].updatedAt += 2000;
  assert.equal(unread(), 1);
});
