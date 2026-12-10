"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { resolveFocusedSession } = require("../src/core/sessionMonitor");
const load = Module._load;
let SessionsViewProvider, SideChatTurnRailProvider;
try {
  Module._load = function (name, ...args) {
    if (name === "vscode") return { workspace: { getConfiguration: () => ({ get: (_, value) => value }) } };
    return load.call(this, name, ...args);
  };
  ({ SessionsViewProvider } = require("../src/services/sessionsViewProvider"));
  ({ SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider"));
} finally {
  Module._load = load;
}

test("manual and native focus agree across snapshots, rail, Nexus, reload and workspace windows", () => {
  const sessions = [
    { harness: "codex", id: "a" },
    { harness: "codex", id: "b", activityState: "running", updatedAt: Date.now() + 60000 },
  ];
  let observed = { sessionId: "", focusedAt: 0 };
  const registry = { resolveDefaultHarness: () => "codex", detectFocusedSession: () => observed };
  const saved = new Map();
  const store = { get: k => saved.get(k), update: (k, v) => saved.set(k, v) };
  function windowWith(storage) {
    const view = new SessionsViewProvider("", registry, {}, null, null, null, null, storage);
    view.pushState = () => {};
    view.scheduleRefresh = () => {};
    view._resolveEffectiveStorageDbPath = () => "";
    return view;
  }
  const view = windowWith(store);
  view.notifySessionSelectedFromSearch("codex", "a");
  const clickedAt = view.getOpenSessionState().selectedAt;
  view._pendingLeftSelectedUntil = 0;
  const rail = new SideChatTurnRailProvider({ harnessId: "codex", getViewProvider: () => view });
  rail._detectLiveFocusedSession = () => observed;
  function check(id) {
    view._syncActiveSessionFromSideChat({ sessions });
    const key = view.getOpenSessionState().openSessionKey;
    assert.equal(key, id ? "codex:" + id : "");
    assert.equal(rail._resolveTargetSession(sessions)?.id || "", id);
    assert.equal(resolveFocusedSession({ sessions, openSessionKey: key, allowFocusFallback: false })?.id || "", id);
  }
  observed = { sessionId: "b", focusedAt: clickedAt - 1 };
  check("a");
  view._syncActiveSessionFromSideChat({ sessions: [] }, { sessionId: "", focusedAt: 0 });
  assert.equal(view._currentOpenSessionKey, "codex:a");
  assert.equal(windowWith(store).getOpenSessionState().openSessionKey, "codex:a");
  assert.equal(windowWith(null).getOpenSessionState().openSessionKey, "");
  observed = { sessionId: "b", focusedAt: clickedAt + 100 };
  check("b");
  observed = { isHomeScreen: true, focusedAt: clickedAt + 200 };
  check("");
  observed = { sessionId: "b", focusedAt: clickedAt + 100 };
  check("");
  assert.equal(windowWith(store).getOpenSessionState().selectedAt, clickedAt + 200);
});

test("stale ordinary row acknowledges the click before its merged history command finishes", async () => {
  const view = new SessionsViewProvider("", { resolveDefaultHarness: () => "codex" }, {});
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  view.openGroupedHistory = async (h, id, acknowledge) => {
    assert.deepEqual([h, id], ["codex", "a"]);
    acknowledge();
    await waiting;
    return true;
  };
  const acknowledgements = [];
  view.pushState = () => acknowledgements.push(view._clickSequence);
  const action = view._handleMessage({ type: "openSession", harness: "codex", sessionId: "a", clickSequence: 7 });
  assert.deepEqual(acknowledgements, [7]);
  finish();
  await action;
  assert.deepEqual(acknowledgements, [7]);
});
