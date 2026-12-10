"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeSessionStore, makeSeenSessionStore } = require("../src/core/windowSessionStores");
const { createPersistentSessionCoordinator } = require("../src/core/types");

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
  const keys = Array.from({ length: 403 }, (_, i) => String(i).padStart(3, "0"));
  const a = memento({ [legacy]: Object.fromEntries(keys.slice().reverse().map(k => [k, 10])) });
  const b = memento({ [legacy]: Object.fromEntries(keys.map(k => [k, 10])) });
  for (const host of [a, b]) {
    const seen = makeSeenSessionStore(host);
    await seen.markSeen("402", 20);
    await seen.markSeen("402", 1);
    assert.equal(seen.get("402"), 20);
    assert.equal(seen.get("398"), 10);
    assert.equal(seen.get("399"), 0);
    assert.equal(host.keys().length, 400);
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
