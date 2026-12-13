// 验证手动高亮、原生焦点和后台运行状态互不干扰
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { resolveFocusedSession } = require("../../src/core/sessionMonitor");
const warnings = [];
const vscodeMock = { window: { showWarningMessage: msg => warnings.push(msg) },
  workspace: { getConfiguration: () => ({ get: (_, value) => value }) } };
const load = Module._load;
let AgentSessionsSidebarProvider, SideChatTurnRailProvider, NexusDashboardController;
try {
  Module._load = function (name, ...args) {
    if (name === "vscode") return vscodeMock;
    return load.call(this, name, ...args);
  };
  ({ NexusDashboardController } = require("../../src/services/nexusDashboardPanel"));
  ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  ({ SideChatTurnRailProvider } = require("../../src/services/sideChatTurnRailProvider"));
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
    const view = new AgentSessionsSidebarProvider("", registry, {}, null, null, null, null, storage, windowKey);
    view.pushState = () => {};
    view.scheduleRefresh = () => {};
    view._resolveEffectiveStorageDbPath = () => "";
    return view;
  }
  const view = windowWith(store);
  view.selectHubRow("codex:a");
  view.observeSideChatFocus("codex", sessions, { sessionId: "a", focusedAt: Date.now() });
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
  require("../../src/core/sessionGroups").mergeSessionGroups("codex:target", ["claude:source"], baseHome);
  let present = true, sourcePresent = false, succeeds = true, finish, closed = 0;
  const target = { id: "target", harness: "codex", projectPath: "/target" };
  const provider = { detectCapabilities: () => ({ hasExtension: true }),
    findHistoryThread: id => present && id === target.id ? target :
      (sourcePresent && id === "source" ? { id, harness: "claude", projectPath: "/source" } : null) };
  const launches = [];
  const registry = { _baseHome: baseHome, resolveDefaultHarness: () => "codex", get: () => provider,
    launch: async (h, _v, _b, opts) => {
      launches.push({ h, ...opts });
      await new Promise(resolve => { finish = resolve; });
      return { ok: succeeds };
    }, getLabel: h => h };
  const view = new AgentSessionsSidebarProvider("", registry, {});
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
  sourcePresent = true;
  succeeds = true;
  const survivor = view.openNativeSession("claude", "source");
  assert.equal(view.getManualSelection().sessionKey, "claude:source");
  assert.deepEqual([launches.at(-1).h, launches.at(-1).sessionId, launches.at(-1).projectPath, launches.at(-1).nativeSessionOnly],
    ["claude", "source", "/source", true]);
  finish();
  await survivor;
  assert.equal(closed, 1);
  await view.openNativeSession("codex", "target");
  assert.equal(launches.length, 3);
  succeeds = false;
  const ungrouped = view.openNativeSession("claude", "ordinary", "/ordinary");
  assert.equal(launches.at(-1).nativeSessionOnly, false);
  assert.equal(launches.at(-1).mode, "auto");
  finish();
  await ungrouped;
  assert.equal(view.getOpenSessionState("claude").openSessionKey, "claude:source");
  assert.equal(view.getOpenSessionState("codex").openSessionKey, "codex:target");
  assert.equal(view.getManualSelection().sessionKey, "claude:ordinary");
  assert.equal(view.getOpenSessionState("claude").launchLocked, false);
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
  const view = new AgentSessionsSidebarProvider("", registry, { hasGitLens: () => false });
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

test("sidebar refreshes when only the offline project notice changes", t => {
  const fs = require("node:fs"), path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-offline-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const snapshot = { projects: [], sessions: [], standaloneSessions: [], counts: { all: 0 }, unavailableProjects: [] };
  const registry = { _baseHome: baseHome, resolveDefaultHarness: () => "codex", detectFocusedSession: () => null,
    loadAll: () => snapshot, computeFingerprint: () => "", detectAllCapabilities: () => ({}) };
  const view = new AgentSessionsSidebarProvider("", registry, { hasGitLens: () => false });
  t.after(() => view.dispose());
  view._resolveEffectiveStorageDbPath = () => "";
  const posted = [];
  view._view = { webview: { postMessage: m => posted.push(m) } };
  view.pushState();
  const notice = { path: path.join(baseHome, "old"), name: "Original" };
  snapshot.unavailableProjects = [notice];
  view.pushState();
  view.pushState();
  snapshot.unavailableProjects = [];
  view.pushState();
  assert.deepEqual(posted.filter(m => m.type === "state").map(m => m.unavailableProjects), [[], [notice], []]);
});

test("a slow A followed by clicks B and C dispatches the latest navigation exactly once", async t => {
  const fs = require("node:fs"), path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-open-order-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  let releaseA;
  const gate = new Promise(resolve => { releaseA = resolve; });
  const calls = [], mounted = [];
  const registry = {
    _baseHome: baseHome, resolveDefaultHarness: () => "codex",
    get: () => ({ detectCapabilities: () => ({ hasExtension: true }) }),
    launch: async (h, _api, _bridge, opts) => {
      calls.push(h + ":" + opts.sessionId);
      if (opts.sessionId === "A") await gate;
      mounted.push(h + ":" + opts.sessionId);
      return { ok: true };
    },
  };
  const view = new AgentSessionsSidebarProvider("", registry, {});
  t.after(() => view.dispose());
  view.pushState = () => {};
  view.scheduleRefresh = () => {};
  const a = view.openNativeSession("codex", "A");
  const b = view.openNativeSession("antigravity", "B");
  const c = view.openNativeSession("claude", "C");
  assert.equal(view.getManualSelection().sessionKey, "claude:C");
  releaseA();
  await Promise.all([a, b, c]);
  assert.deepEqual(calls, ["codex:A", "claude:C"]);
  assert.deepEqual(mounted, calls);
});

test("ordinary native session requests use current-window Codex URIs and report rejected routes", async () => {
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const destinations = [];
  const host = {
    extensions: { getExtension: () => ({ isActive: true }) },
    workspace: { getConfiguration: () => ({ get: () => "sidebar" }) },
    Uri: { parse(value) {
      const url = new URL(value);
      return { scheme:url.protocol.slice(0, -1), authority:url.host, path:url.pathname };
    } },
    env: { uriScheme: "vscode-insiders", asExternalUri: async uri => ({ ...uri, query:"windowId=42" }),
      openExternal: async uri => { destinations.push(uri); return false; } },
    commands: { executeCommand: async cmd => {
      if (["claude-vscode.editor.open", "antigravity.openConversation"].includes(cmd)) return false;
    } },
  };
  const codex = new CodexProvider();
  const accepted = await codex.launchInExtension(host, { sessionId: "A" });
  assert.deepEqual(destinations, [{ scheme:"vscode-insiders", authority:"openai.chatgpt", path:"/local/A", query:"windowId=42" }]);
  assert.equal(accepted, false);
  assert.equal(await new ClaudeProvider().launchInExtension(host, { sessionId: "B" }), false);
  const agy = new AntigravityProvider();
  agy._sleep = async () => {};
  assert.equal(await agy.launchInExtension(host, { sessionId: "C" }), false);
});

// 只记录发给 Claude 扩展的命令。预填测试显式禁用本机 CLI。
function claudeSideChat({ newLook = true, execute } = {}) {
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const provider = new ClaudeProvider();
  provider.resolveCliBinary = () => "";
  const calls = [];
  const host = {
    window: { state: { focused: true } },
    extensions: { getExtension: () => ({ isActive: true }) },
    workspace: { getConfiguration: () => ({
      get: key => key === "preferredLocation" ? "sidebar" : undefined,
      inspect: key => key === "newLook" ? { globalValue: newLook } : undefined,
    }) },
    commands: { executeCommand: async (name, ...args) => {
      calls.push([name, ...args]);
      return execute?.(name, host);
    } },
  };
  return { host, provider, calls, commands: () => calls.map(([name]) => name) };
}

test("Claude opens the requested conversation or draft before closing history, and creates only on explicit request", async () => {
  const { host, provider, calls, commands } = claudeSideChat();
  const open = "claude-vscode.editor.open", hide = "claude-vscode.sideBar.hideHistory";
  assert.equal(await provider.launchInExtension(host, { sessionId: "target" }), true);
  assert.deepEqual(commands(), [open, hide]);
  assert.equal(calls[0][1], "target");
  calls.length = 0;
  const result = await provider.sendPromptInExtension(host, { sessionId: "draft", prompt: "review", projectPath: __dirname });
  assert.deepEqual(result, { ok: true, sessionId: "draft", reused: true, via: "prefill" });
  assert.deepEqual(commands(), [open, hide]);
  assert.deepEqual(calls[0].slice(1, 3), ["draft", "review"]);
  calls.length = 0;
  assert.equal(await provider.launchInExtension(host, { isNew: true }), true);
  assert.deepEqual(commands(), ["claude-vscode.sidebar.open", "claude-vscode.newConversation", hide]);
});

test("Claude falls back to focus on the old UI or missing history command, and stops after rejection or lost focus", async () => {
  const open = "claude-vscode.editor.open", hide = "claude-vscode.sideBar.hideHistory";
  const focus = "claudeVSCodeSidebarSecondary.focus";
  for (const { options, expected, accepted } of [
    { options: { newLook: false }, expected: [open, focus], accepted: true },
    { options: { execute(name) { if (name === hide) throw new Error("unknown command"); } }, expected: [open, hide, focus], accepted: true },
    { options: { execute: () => false }, expected: [open], accepted: false },
    { options: { execute(name, host) { if (name === open) host.window.state.focused = false; } }, expected: [open], accepted: true },
    { options: { execute(name, host) {
      if (name !== open) return;
      const input = { viewType: "workbench.webview.claudeVSCodePanel" };
      host.window.tabGroups = { activeTabGroup: { activeTab: { input } } };
    } }, expected: [open], accepted: true },
  ]) {
    const { host, provider, commands } = claudeSideChat(options);
    assert.equal(await provider.launchInExtension(host, { sessionId: "target" }), accepted);
    assert.deepEqual(commands(), expected);
  }
});

test("Claude background tasks and late CLI responses leave the active Side Chat alone", async () => {
  const options = { prompt: "review", sessionId: "target", projectPath: __dirname };
  for (const taskDispatch of [true, false]) {
    const { host, provider, calls } = claudeSideChat();
    provider.resolveCliBinary = () => "mock-claude";
    provider._runClaudePrintTurn = async () => {
      if (!taskDispatch) host.window.state.focused = false;
      return { ok: true, sessionId: "target" };
    };
    const result = await provider.sendPromptInExtension(host, { ...options, taskDispatch });
    assert.equal(result.ok, true);
    if (taskDispatch) assert.equal(result.accepted, true);
    assert.equal(result.sessionId, "target");
    assert.deepEqual(calls, []);
  }
});

test("Claude without a CLI never redirects unattended requests to a draft or the clipboard", async () => {
  for (const { taskDispatch, focused } of [
    { taskDispatch: true, focused: true },
    { taskDispatch: false, focused: false },
  ]) {
    const { host, provider, calls } = claudeSideChat();
    host.window.state.focused = focused;
    host.env = { clipboard: { writeText: async text => calls.push(["clipboard", text]) } };
    const options = { prompt: "review", sessionId: "target", projectPath: __dirname, taskDispatch };
    const direct = await provider.sendPromptInExtension(host, options);
    if (taskDispatch) assert.deepEqual(direct, { ok: false, dispatched: false });
    else assert.equal(direct, false);
    const result = await provider.sendPrompt(host, {}, options);
    assert.equal(result.ok, false);
    assert.deepEqual(calls, []);
  }
});

test("renaming a session refreshes the Hub without reloading open webviews", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = { ...vscodeMock };
  const changes = [], commands = [];
  vscodeMock.window = { ...saved.window, setStatusBarMessage() {} };
  vscodeMock.extensions = { getExtension: () => ({ isActive: true }) };
  vscodeMock.commands = { executeCommand: async name => commands.push(name) };
  t.after(() => {
    delete vscodeMock.extensions;
    delete vscodeMock.commands;
    Object.assign(vscodeMock, saved);
  });
  const registry = {
    resolveDefaultHarness: () => "codex",
    getLabel: harness => harness,
    renameSession: async (_host, msg) => {
      changes.push([msg.harness, msg.sessionId, msg.newTitle]);
      return { ok: true };
    },
    invalidateAll: () => changes.push("invalidate"),
  };
  const view = new AgentSessionsSidebarProvider("", registry, {});
  t.after(() => view.dispose());
  view.pushState = () => changes.push("sidebar");
  view.scheduleRefresh = () => {};
  view.setOnDataMutated(() => changes.push("listeners"));
  for (const harness of ["codex", "claude"]) {
    await view._handleMessage({ type: "renameSession", harness, sessionId: "target", newTitle: "renamed" });
    t.mock.timers.tick(1000);
    assert.deepEqual(changes.splice(0), [[harness, "target", "renamed"], "invalidate", "sidebar", "listeners"]);
    assert.deepEqual(commands, []);
  }
});

test("standalone mounting resumes only in the initiating window after its destination is mounted", async () => {
  const { createPostMountActions } = require("../../src/core/windowSessionStores");
  const records = new Map();
  const store = { get: k => records.get(k), update: async (k, v) => records.set(k, v) };
  const folder = [{ uri: { fsPath: "/scratch" } }];
  const a = createPostMountActions(store, "window1", "/scratch");
  const b = createPostMountActions(store, "window2", "/scratch");
  await a.save({ harness: "codex", sessionId: "A" });
  assert.equal(await b.consume(folder), null);
  await b.save({ harness: "claude", sessionId: "B" });
  assert.equal(await a.consume([{ uri: { fsPath: "/other" } }]), null);
  assert.equal((await a.consume(folder)).sessionId, "A");
  assert.equal((await b.consume(folder)).sessionId, "B");
  assert.equal(await a.consume(folder), null);
});

test("a delayed Nexus Deep Read acknowledgement keeps the newer native focus and manual selection", async t => {
  const registry = { getLabel: () => "Codex", resolveDefaultHarness: () => "codex" };
  const view = new AgentSessionsSidebarProvider("", registry, {});
  t.after(() => view.dispose());
  view.pushState = () => {};
  view.scheduleRefresh = () => {};
  let acknowledge;
  const saved = [];
  const coordinator = {
    isBusy: () => false,
    enqueue: () => new Promise(resolve => { acknowledge = resolve; }),
    saveSessionId: (harness, id) => saved.push([harness, id]),
  };
  const welcome = new NexusDashboardController("", registry, {}, () => "codex", null, coordinator, () => view);
  welcome.pushNexusState = () => {};
  const messages = [];
  welcome._panel = { webview: { postMessage: msg => messages.push(msg) } };
  const originalStatus = vscodeMock.window.setStatusBarMessage;
  const notices = [];
  vscodeMock.window.setStatusBarMessage = text => notices.push(text);
  t.after(() => { vscodeMock.window.setStatusBarMessage = originalStatus; });
  const reading = welcome._handleMessage({ type: "askAiRead", title: "Paper", itemId: "article" });
  view.selectHubRow("codex:newer");
  view.observeSideChatFocus("codex", [{ harness: "codex", id: "newer" }],
    { sessionId: "newer", focusedAt: Date.now() });
  acknowledge({ ok: true, sessionId: "deep-read", via: "terminal" });
  await reading;
  assert.deepEqual(saved, [["codex", "deep-read"]]);
  assert.equal(messages.at(-1).ok, true);
  assert.equal(view.getOpenSessionState("codex").openSessionKey, "codex:newer");
  assert.equal(view.getManualSelection().sessionKey, "codex:newer");
  const copy = welcome._handleMessage({ type: "askAiRead", title: "Paper", itemId: "second" });
  acknowledge({ ok: true, sessionId: "unsubmitted", via: "clipboard-fallback" });
  await copy;
  assert.equal(messages.at(-1).copied, true);
  assert.match(notices.at(-1), /Paste it into Codex/);
  assert.deepEqual(saved, [["codex", "deep-read"]]);
});

test("clicking a visible group source keeps its highlight when the native target is outside the recent list", async t => {
  const fs = require("node:fs"), path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-offlist-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  require("../../src/core/sessionGroups").mergeSessionGroups("codex:target", ["claude:source"], baseHome);
  const target = { harness: "codex", id: "target", projectPath: "/target" };
  const source = { harness: "claude", id: "source", projectPath: "/source" };
  const sessions = [source], launches = [], posted = [];
  const registry = {
    _baseHome: baseHome, resolveDefaultHarness: () => "codex", detectFocusedSession: () => ({}),
    loadAll: () => ({ sessions, standaloneSessions: sessions, projects: [], counts: { all: sessions.length } }),
    get: () => ({ detectCapabilities: () => ({ hasExtension: true }), findHistoryThread: id => id === target.id ? target : source }),
    launch: async (h, _v, _b, opts) => { launches.push([h, opts.sessionId]); return { ok: true }; },
    computeFingerprint: () => "", detectAllCapabilities: () => ({}),
  };
  const view = new AgentSessionsSidebarProvider("", registry, { hasGitLens: () => false });
  t.after(() => view.dispose());
  view._resolveEffectiveStorageDbPath = () => "";
  view._view = { webview: { postMessage: m => posted.push(m) } };
  view.pushState(false, true);
  await view._handleMessage({ type: "openSession", harness: "claude", sessionId: "source", clickSequence: 1 });
  function check(key) {
    view.pushState(false, true);
    const payload = posted.at(-1);
    assert.equal(payload.manualSelection.sessionKey, key);
    assert.deepEqual(payload.sessions.map(row => row.harness + ":" + row.id), [key]);
  }
  check("claude:source");
  sessions.push(target);
  check("codex:target");
  sessions.pop();
  check("claude:source");
  assert.deepEqual(launches, [["codex", "target"]]);
});

test("workspace selection survives a new log session but native focus never crosses windows or launches", () => {
  const data = new Map();
  const store = { get: k => data.get(k), update: (k, v) => data.set(k, v) };
  const make = key => new AgentSessionsSidebarProvider("", { resolveDefaultHarness: () => "codex" }, {}, null, null, null, null, store, key);
  const first = make("20261211T100000/window1");
  first.scheduleRefresh = () => {};
  first.selectHubRow("codex:clicked");
  first._rememberFocus("codex", "codex:active", 150);
  const other = make("20261211T100000/window2");
  const reload = make("20261211T100000/window1");
  const restarted = make("20261212T100000\\window1");
  assert.equal(other.getManualSelection().sessionKey, "");
  assert.equal(other.getOpenSessionState().openSessionKey, "");
  assert.equal(reload.getOpenSessionState().openSessionKey, "codex:active");
  assert.equal(restarted.getManualSelection().sessionKey, "codex:clicked");
  assert.equal(restarted.getOpenSessionState().openSessionKey, "");
  for (const view of [first, other, reload, restarted]) view.dispose();
});

test("Codex counts completed writes only, keeping separate call receipts across activity refreshes", t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-codex-writes-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const provider = new CodexProvider({ baseHome });
  const log = path.join(baseHome, "rollout.jsonl");
  const project = path.resolve("/project");
  const event = payload => fs.appendFileSync(log, JSON.stringify({ type: "event_msg", payload }) + "\n");
  const response = payload => fs.appendFileSync(log, JSON.stringify({ type: "response_item", payload }) + "\n");
  const scan = () => provider._indexRollout(log, project);
  const files = () => [...scan().edited].map(file => path.relative(project, file)).sort();
  const input = "*** Begin Patch\n*** Add File: quoted.js\n+x\n*** End Patch";
  const output = "Success. Updated the following files:\nA quoted.js\n";
  event({ type: "task_started" });
  response({ type: "message", role: "user", content: [{ type: "input_text", text: input }] });
  response({ type: "function_call_output", output: input, call_id: "read" });
  response({ type: "custom_tool_call", name: "apply_patch", call_id: "failed", input });
  response({ type: "custom_tool_call_output", call_id: "failed", output: JSON.stringify({ output, metadata: { exit_code: 1 } }) });
  response({ type: "function_call", name: "apply_patch", call_id: "valid", arguments: JSON.stringify({ patch: input }) });
  response({ type: "function_call_output", call_id: "unrelated", output });
  assert.equal(scan().activity, "running");
  assert.deepEqual(files(), []);
  response({ type: "function_call_output", call_id: "valid", output: JSON.stringify({ output, metadata: { exit_code: 0 } }) });
  response({ type: "custom_tool_call", name: "apply_patch", call_id: "custom", input });
  response({ type: "custom_tool_call_output", call_id: "custom", output: "Success. Updated the following files:\nM notes file.md\n" });
  event({ type: "patch_apply_end", success: false, changes: { "failed.js": { type: "add" } } });
  event({ type: "item_completed", item: { type: "FileChange", status: "failed", changes: { "ignored.js": { type: "update" } } } });
  event({ type: "patch_apply_end", success: true, changes: { "old.js": { type: "add" }, "edit.js": { type: "update" } } });
  assert.deepEqual(files(), ["edit.js", "notes file.md", "old.js", "quoted.js"]);
  event({ type: "item_completed", item: { type: "FileChange", status: "completed",
    changes: { "old.js": { type: "update", move_path: "new.js" }, "quoted.js": { type: "delete" } } } });
  event({ type: "task_complete" });
  assert.equal(scan().activity, "");
  assert.deepEqual(files(), ["edit.js", "new.js", "notes file.md"]);
});
