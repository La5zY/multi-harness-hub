"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { resolveFocusedSession } = require("../src/core/sessionMonitor");
const warnings = [];
const vscodeMock = { window: { showWarningMessage: msg => warnings.push(msg) },
  workspace: { getConfiguration: () => ({ get: (_, value) => value }) } };
const load = Module._load;
let SessionsViewProvider, SideChatTurnRailProvider;
try {
  Module._load = function (name, ...args) {
    if (name === "vscode") return vscodeMock;
    return load.call(this, name, ...args);
  };
  ({ SessionsViewProvider } = require("../src/services/sessionsViewProvider"));
  ({ SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider"));
} finally {
  Module._load = load;
}

test("native focus drives rail while explicit Hub selection survives native switches, Home and reload", () => {
  const sessions = [
    { harness: "codex", id: "a" },
    { harness: "codex", id: "b", activityState: "running", updatedAt: Date.now() + 60000 },
  ];
  let observed = { sessionId: "", focusedAt: 0 };
  const registry = { resolveDefaultHarness: () => "codex", detectFocusedSession: () => observed };
  const saved = new Map();
  const store = { get: k => saved.get(k), update: (k, v) => saved.set(k, v) };
  function windowWith(storage, windowKey = "window1") {
    const view = new SessionsViewProvider("", registry, {}, null, null, null, null, storage, windowKey);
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
  function check(id, clicked = "a") {
    view._syncActiveSessionFromSideChat({ sessions });
    const key = view.getOpenSessionState().openSessionKey;
    assert.equal(key, id ? "codex:" + id : "");
    assert.equal(rail._resolveTargetSession(sessions)?.id || "", id);
    assert.equal(view.getManualSelection().sessionKey, clicked ? "codex:" + clicked : "");
    assert.equal(resolveFocusedSession({ sessions, openSessionKey: view.getManualSelection().sessionKey, allowFocusFallback: false })?.id || "", clicked);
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
  assert.equal(windowWith(store).getManualSelection().sessionKey, "codex:a");
  assert.equal(windowWith(store, "window2").getManualSelection().sessionKey, "");
  view.selectHubRow("codex:b");
  check("", "b");
  view.selectHubRow("", "project1", "/workspace");
  check("", "");
  assert.deepEqual(windowWith(store).getManualSelection(), { sessionKey: "", projectId: "project1", projectPath: "/workspace" });
  observed = { sessionId: "b", focusedAt: clickedAt + 300 };
  check("b", "");
  view.selectHubRow();
  check("b", "");
});

test("sidebar, search and Nexus open the precise native representative; reader closes only after successful navigation", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-native-click-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  require("../src/core/sessionGroups").mergeSessionGroups("codex:target", ["claude:source"], baseHome);
  let present = true, succeeds = true, finish, closed = 0;
  const target = { id: "target", harness: "codex", projectPath: "/target" };
  const provider = { detectCapabilities: () => ({ hasExtension: true }),
    findHistoryThread: id => present && id === target.id ? target : null };
  const launches = [];
  const registry = { _baseHome: baseHome, resolveDefaultHarness: () => "codex", get: () => provider,
    launch: async (h, _v, _b, opts) => {
      launches.push({ h, ...opts });
      await new Promise(resolve => { finish = resolve; });
      return { ok: succeeds };
    }, getLabel: h => h };
  const view = new SessionsViewProvider("", registry, {});
  t.after(() => view.dispose());
  const acknowledgements = [];
  view.pushState = () => acknowledgements.push(view._clickSequence);
  view.scheduleRefresh = () => {};
  view.setActionHandlers({ captureVisibleReader: k => k === "codex:target" ? () => closed++ : null });
  const open = view._handleMessage({ type: "openSession", harness: "claude", sessionId: "source", projectPath: "/wrong", clickSequence: 7 });
  assert.deepEqual(acknowledgements, [7]);
  assert.equal(view.getManualSelection().sessionKey, "codex:target");
  assert.equal(view.getOpenSessionState("codex").launchLocked, true);
  assert.deepEqual([launches[0].h, launches[0].sessionId, launches[0].projectPath, launches[0].mode, launches[0].nativeSessionOnly],
    ["codex", "target", "/target", "extension", true]);
  assert.equal(closed, 0);
  finish();
  await open;
  assert.equal(closed, 1);
  succeeds = false;
  const other = view.openNativeSession("codex", "target");
  finish();
  await other;
  assert.equal(closed, 1);
  present = false;
  await view.openNativeSession("claude", "source");
  assert.match(warnings.at(-1), /target conversation is unavailable/);
  assert.equal(launches.length, 2);
  const ungrouped = view.openNativeSession("claude", "ordinary", "/ordinary");
  assert.equal(launches.at(-1).nativeSessionOnly, false);
  assert.equal(launches.at(-1).mode, "auto");
  finish();
  await ungrouped;
});

test("sidebar payload keeps two running lights independent from a clicked idle session and native Home", t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-focus-snapshot-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const sessions = ["a", "b", "idle"].map(id => ({ harness: "codex", id, activityState: id === "idle" ? "" : "running" }));
  let native = { sessionId: "b", focusedAt: 10 };
  const registry = { _baseHome: baseHome, resolveDefaultHarness: () => "codex", detectFocusedSession: () => native,
    loadAll: () => ({ sessions, standaloneSessions: sessions, projects: [], counts: { all: 3 } }),
    computeFingerprint: () => "", detectAllCapabilities: () => ({}) };
  const view = new SessionsViewProvider("", registry, { hasGitLens: () => false });
  t.after(() => view.dispose());
  view._resolveEffectiveStorageDbPath = () => "";
  const posted = [];
  view._view = { webview: { postMessage: m => posted.push(m) } };
  function verify(key) {
    view.pushState(false, true);
    assert.equal(posted.at(-1).manualSelection.sessionKey, key);
    assert.equal(posted.at(-1).activityCounts.running, 2);
    assert.deepEqual(posted.at(-1).sessions.filter(s => s.activityState === "running").map(s => s.id), ["a", "b"]);
    assert.ok(!posted.some(m => m.type === "selectSession"));
  }
  verify("");
  for (const id of ["a", "b", "idle"]) {
    view.selectHubRow("codex:" + id);
    verify("codex:" + id);
  }
  native = { sessionId: "a", focusedAt: 20 };
  verify("codex:idle");
  native = { isHomeScreen: true, focusedAt: 30 };
  verify("codex:idle");
});
