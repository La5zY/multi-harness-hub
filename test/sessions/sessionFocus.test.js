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
let AgentSessionsSidebarProvider, SideChatDropzoneProvider, NexusDashboardController;
try {
  Module._load = function (name, ...args) {
    if (name === "vscode") return vscodeMock;
    return load.call(this, name, ...args);
  };
  ({ NexusDashboardController } = require("../../src/services/nexusDashboardPanel"));
  ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  ({ SideChatDropzoneProvider } = require("../../src/services/sideChatDropzoneProvider"));
} finally {
  Module._load = load;
}

test("native focus drives side dropzone target while explicit Hub selection survives native switches, Home and reload", () => {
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
  const dropzone = new SideChatDropzoneProvider({ harnessId: "codex", getViewProvider: () => view });
  dropzone._detectLiveFocusedSession = () => observed;
  function check(id, clicked = "a") {
    view._syncActiveSessionFromSideChat({ sessions });
    const key = view.getOpenSessionState().openSessionKey;
    assert.equal(key, id ? "codex:" + id : "");
    assert.equal(dropzone._resolveTargetSession(sessions)?.id || "", id);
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

// 只替换 VS Code 的窗口、配置和原生导航，恢复用真实的分组文件与工作区存储键。
function reloadFixture(t) {
  const fs = require("node:fs"), path = require("node:path");
  const baseHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-reload-"));
  const prior = { ...vscodeMock };
  const listeners = new Set(), launches = [], missing = new Set(), config = {}, seen = [];
  const state = { focused: true };
  vscodeMock.window = { ...prior.window, state, onDidChangeWindowState(fn) {
    listeners.add(fn);
    return { dispose: () => listeners.delete(fn) };
  } };
  vscodeMock.workspace = { isTrusted: true, getConfiguration: () => ({ get: (key, fallback) => config[key] ?? fallback }) };
  const registry = {
    _baseHome: baseHome, resolveDefaultHarness: () => "codex",
    get: harness => ({
      detectCapabilities: () => ({ hasExtension: true }),
      findHistoryThread: id => missing.has(id) ? null : { id, harness, projectPath: "/repo/" + id },
    }),
    launch: async (harness, _host, _bridge, opts) => {
      launches.push({ harness, ...opts });
      return { ok: true, via: "extension" };
    },
  };
  t.after(() => { Object.assign(vscodeMock, prior); fs.rmSync(baseHome, { recursive: true, force: true }); });
  const make = (sessionKey, slot = "window1") => {
    const data = new Map([
      ["hubSelection.window1", { sessionKey }],
      ["sessionFocus.window1.codex", { openSessionKey: "codex:other", windowKey: "today/window1", selectedAt: 42 }],
    ]);
    const store = { get: k => data.get(k), update: (k, v) => data.set(k, v) };
    const view = new AgentSessionsSidebarProvider("", registry, {}, null, null,
      { markSeen: key => seen.push(key) }, null, store, "today/" + slot);
    view.pushState = view.scheduleRefresh = () => {};
    t.after(() => view.dispose());
    return view;
  };
  return { make, registry, state, listeners, launches, missing, config, seen, baseHome };
}

test("reload opens the manually highlighted native thread exactly once, including merged and off-list targets", async t => {
  const { make, launches, seen, baseHome } = reloadFixture(t);
  require("../../src/core/sessionGroups").mergeSessionGroups("codex:target", ["claude:source"], baseHome);
  let mounted = 0;
  for (const [key, expected] of [["claude:source", "codex:target"], ["claude:doc", "claude:doc"], ["antigravity:plan", "antigravity:plan"]]) {
    const view = make(key);
    view.setActionHandlers({ onEnsureStandaloneWorkspace: () => ++mounted });
    await Promise.all([view.restoreSelectedSession(), view.restoreSelectedSession()]);
    await view.restoreSelectedSession();
    const { harness, sessionId, projectPath, mode, nativeSessionOnly, isNew } = launches.at(-1);
    assert.equal(harness + ":" + sessionId, expected);
    assert.equal(view.getOpenSessionState(harness).openSessionKey, expected);
    assert.equal(view.getManualSelection().sessionKey, key);
    assert.deepEqual([projectPath, mode, nativeSessionOnly, isNew], ["/repo/" + sessionId, "extension", true, false]);
  }
  assert.equal(launches.length, 3);
  assert.deepEqual(seen, []);
  assert.equal(mounted, 0);
});

test("reload ignores unavailable, disabled, foreign and untrusted selections, and never falls back to an external app", async t => {
  const { make, missing, config, launches } = reloadFixture(t);
  missing.add("archived");
  await make("codex:archived").restoreSelectedSession();
  await make("codex:../bad").restoreSelectedSession();
  await make("").restoreSelectedSession();
  await make("codex:saved", "window2").restoreSelectedSession();
  for (const launchMode of ["terminal", "desktop"]) {
    config.launchMode = launchMode;
    await make("codex:saved").restoreSelectedSession();
  }
  config.launchMode = "auto";
  config.enabledHarnesses = ["claude"];
  await make("codex:saved").restoreSelectedSession();
  vscodeMock.workspace.isTrusted = false;
  await make("claude:local").restoreSelectedSession();
  assert.deepEqual(launches, []);
});

test("background restore waits for focus and is cancelled by a project click, a harness change or disposal", async t => {
  const { make, state, listeners, launches } = reloadFixture(t);
  state.focused = false;
  for (const cancel of [v => v.selectHubRow("", "project"), v => v.setActiveHarness("claude"), v => v.dispose()]) {
    const view = make("codex:skip");
    await view.restoreSelectedSession();
    await view.restoreSelectedSession();
    assert.equal(listeners.size, 1);
    cancel(view);
    assert.equal(listeners.size, 0);
  }
  const view = make("codex:current");
  await view.restoreSelectedSession();
  assert.equal(launches.length, 0);
  state.focused = true;
  for (const listener of listeners) listener(state);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listeners.size, 0);
  assert.deepEqual(launches.map(l => l.sessionId), ["current"]);
});

test("clicking the same row or starting a new chat before startup completes suppresses replay", async t => {
  const { make, launches } = reloadFixture(t);
  const same = make("codex:existing");
  await same.openNativeSession("codex", "existing");
  await same.restoreSelectedSession();
  const fresh = make("codex:previous");
  await fresh._handleMessage({ type: "newSession", harness: "claude", projectPath: "/new" });
  await fresh.restoreSelectedSession();
  assert.deepEqual(launches.map(l => [l.harness, l.sessionId, l.isNew]), [
    ["codex", "existing", false], ["claude", null, true],
  ]);
});

test("native restore stops on missing extension, delayed activation or interrupted Antigravity retry", async () => {
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const commands = [];
  let current = true;
  const host = {
    window: { state: { focused: true } },
    commands: { executeCommand: async name => { commands.push(name); return false; } },
    extensions: { getExtension: () => ({ isActive: false, activate: async () => { current = false; } }) },
    env: { openExternal: async () => { commands.push("external"); } },
  };
  const options = { mode: "extension", nativeSessionOnly: true, sessionId: "original", canRestore: () => current };
  const codex = new CodexProvider(), claude = new ClaudeProvider(), agy = new AntigravityProvider();
  for (const provider of [codex, claude, agy]) {
    current = true;
    assert.equal(await provider.launchInExtension(host, options), false);
  }
  assert.deepEqual(commands, []);
  current = true;
  host.extensions.getExtension = () => ({ isActive: true });
  agy._sleep = async () => { current = false; };
  assert.equal(await agy.launchInExtension(host, options), false);
  assert.equal(commands.filter(name => name === "antigravity.openConversation").length, 1);
  current = true;
  codex.detectCapabilities = () => ({ hasExtension: false, hasCli: true, hasDesktopApp: true });
  const fallback = () => assert.fail("Restore must stay in this VS Code window");
  const result = await codex.launch(host, { runInHarnessTerminal: fallback, openDesktopApp: fallback }, options);
  assert.equal(result.ok, false);
});

test("a newer click wins even while the previous selection is being restored", async t => {
  const { make, registry, launches } = reloadFixture(t);
  const view = make("codex:slow");
  const events = [];
  view.setOnSessionFocusChanged((h, id) => events.push(h + ":" + id));
  const native = registry.launch;
  let release;
  registry.launch = async (...args) => {
    if (args[3].canRestore) await new Promise(resolve => { release = resolve; });
    return native(...args);
  };
  const starting = view.restoreSelectedSession();
  const click = view.openNativeSession("claude", "winner");
  release();
  await Promise.all([starting, click]);
  assert.equal(launches[0].canRestore(), false);
  assert.deepEqual(events, ["claude:winner"]);
  assert.equal(view.getManualSelection().sessionKey, "claude:winner");
  assert.equal(view.getOpenSessionState("codex").openSessionKey, "codex:other");
  assert.equal(view.getOpenSessionState("claude").openSessionKey, "claude:winner");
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

test("switching Side Chat vendor tab jumps Left Sidebar highlight to the newly visible vendor's active conversation", () => {
  const sessions = [
    { harness: "antigravity", id: "agy-1", projectId: "proj-a", projectPath: "/repo/a", updatedAt: 100 },
    { harness: "codex", id: "cdx-1", projectId: "proj-a", projectPath: "/repo/a", updatedAt: 200 },
    { harness: "claude", id: "cld-1", projectId: "proj-a", projectPath: "/repo/a", updatedAt: 300 },
  ];
  const focusedByHarness = {
    antigravity: { sessionId: "agy-1", focusedAt: 100 },
    codex: { sessionId: "cdx-1", focusedAt: 200 },
    claude: { sessionId: "", focusedAt: 0 },
  };
  const registry = {
    resolveDefaultHarness: () => "antigravity",
    loadAll: () => ({ sessions }),
    detectFocusedSession: (h) => focusedByHarness[h] || { sessionId: "", focusedAt: 0 },
  };
  const view = new AgentSessionsSidebarProvider("", registry, {});
  let pushed = 0;
  view.pushState = () => { pushed++; };
  view.scheduleRefresh = () => {};
  view._resolveEffectiveStorageDbPath = () => "";

  view.selectHubRow("antigravity:agy-1");
  view._lastObservedSideChatHarness = "antigravity";

  // Switch bottom-left Side Chat vendor tab to Codex -> highlights codex:cdx-1
  view.handleSideChatHarnessSwitched("codex");
  assert.equal(view.getActiveHarnessState().harness, "codex");
  assert.equal(view.getManualSelection().sessionKey, "codex:cdx-1");
  assert.ok(pushed >= 1);

  // Switch bottom-left Side Chat vendor tab to Claude (no live DB focus yet -> provisional display only, never persisted as manual selection)
  view.handleSideChatHarnessSwitched("claude");
  assert.equal(view.getActiveHarnessState().harness, "claude");
  assert.equal(view.getManualSelection().sessionKey, "");
  assert.equal(view._provisionalSwitchSessionKey, "claude:cld-1");

  // Once Claude live focus confirms claude:cld-1, persisted manual selection updates automatically
  focusedByHarness.claude = { sessionId: "cld-1", focusedAt: 350 };
  view._syncActiveSessionFromSideChat({ sessions });
  assert.equal(view.getManualSelection().sessionKey, "claude:cld-1");
  assert.equal(view._provisionalSwitchSessionKey, "");

  // Switch to Codex when Codex focus is initially unreadable and later resolves to Home screen -> clears provisional highlight
  focusedByHarness.codex = { sessionId: "", focusedAt: 0 };
  view.handleSideChatHarnessSwitched("codex");
  assert.equal(view.getManualSelection().sessionKey, "");
  assert.equal(view._provisionalSwitchSessionKey, "codex:cdx-1");
  focusedByHarness.codex = { sessionId: "", isHomeScreen: true, focusedAt: 500 };
  view._syncActiveSessionFromSideChat({ sessions });
  assert.equal(view.getManualSelection().sessionKey, "");
  assert.equal(view._provisionalSwitchSessionKey, "");

  // Stale focus observations (focusedAt <= baseline) never end pending vendor switch or overwrite persisted selection
  const multiCodex = [
    ...sessions,
    { harness: "codex", id: "cdx-2", projectId: "proj-a", projectPath: "/repo/a", updatedAt: 220 },
    { harness: "codex", id: "cdx-3", projectId: "proj-a", projectPath: "/repo/a", updatedAt: 240 },
  ];
  registry.loadAll = () => ({ sessions: multiCodex });
  view.selectHubRow("codex:cdx-2");
  focusedByHarness.codex = { sessionId: "cdx-2", focusedAt: 600 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  view.handleSideChatHarnessSwitched("claude");
  focusedByHarness.codex = { sessionId: "cdx-1", focusedAt: 550 };
  view.handleSideChatHarnessSwitched("codex");
  assert.equal(view.getManualSelection().sessionKey, "", "stale cdx-1@550 must not persist after cdx-2@600");
  assert.equal(view._provisionalSwitchSessionKey, "codex:cdx-2");
  focusedByHarness.codex = { sessionId: "", isHomeScreen: true, focusedAt: 580 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  assert.equal(view._pendingVendorSwitchHarness, "codex", "stale Home@580 must not clear pending switch");
  focusedByHarness.codex = { sessionId: "cdx-3", focusedAt: 650 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  assert.equal(view.getManualSelection().sessionKey, "codex:cdx-3");
  assert.equal(view.getOpenSessionState("codex").openSessionKey, "codex:cdx-3");

  // R9-12: Same-ID stale observation (cdx-3@600 or cdx-3@650 <= baseline 650) and stale Home->Home must not prematurely close pending switch before cdx-2@700
  view.handleSideChatHarnessSwitched("claude");
  focusedByHarness.codex = { sessionId: "cdx-3", focusedAt: 600 };
  view.handleSideChatHarnessSwitched("codex");
  assert.equal(view._pendingVendorSwitchHarness, "codex", "same-ID stale cdx-3@600 must keep switch pending");
  assert.equal(view._provisionalSwitchSessionKey, "codex:cdx-3");
  focusedByHarness.codex = { sessionId: "cdx-2", focusedAt: 700 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  assert.equal(view.getManualSelection().sessionKey, "codex:cdx-2");

  // Same check for Home@750 -> switch away -> stale Home@700 -> fresh cdx-1@800
  focusedByHarness.codex = { sessionId: "", isHomeScreen: true, focusedAt: 750 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  view.handleSideChatHarnessSwitched("claude");
  focusedByHarness.codex = { sessionId: "", isHomeScreen: true, focusedAt: 700 };
  view.handleSideChatHarnessSwitched("codex");
  assert.equal(view._pendingVendorSwitchHarness, "codex", "stale Home@700 after Home@750 must keep switch pending");
  assert.equal(view._provisionalSwitchSessionKey, "");
  focusedByHarness.codex = { sessionId: "cdx-1", focusedAt: 800 };
  view.observeSideChatFocus("codex", multiCodex, focusedByHarness.codex);
  assert.equal(view.getManualSelection().sessionKey, "codex:cdx-1");
});

test("R10-15: zero-timestamp baseline on Antigravity and Claude rejects cached 0-ts observations until fresh DB change and restores actual session on reload", async (t) => {
  const prior = { ...vscodeMock, window: { ...vscodeMock.window }, workspace: { ...vscodeMock.workspace } };
  vscodeMock.window = { ...prior.window, state: { focused: true } };
  vscodeMock.workspace = { ...prior.workspace, isTrusted: true };
  t.after(() => Object.assign(vscodeMock, prior));

  for (const harness of ["antigravity", "claude"]) {
    for (const atHome of [false, true]) {
      const list = [
        { harness: "codex", id: "a", updatedAt: 100 },
        { harness, id: "background", activityState: "running", updatedAt: 1000 },
        { harness, id: "actual", updatedAt: 200 },
      ];
      let observed = {
        codex: { sessionId: "a", focusedAt: 1000, isHomeScreen: false },
        [harness]: atHome
          ? { sessionId: "", focusedAt: 0, isHomeScreen: true }
          : { sessionId: "background", focusedAt: 0, isHomeScreen: false },
      };
      const saved = new Map();
      const store = { get: (k) => saved.get(k), update: (k, v) => saved.set(k, v) };
      const launches = [];
      const registry = {
        resolveDefaultHarness: () => "codex",
        loadAll: () => ({ sessions: list }),
        detectFocusedSession: (h) => observed[h],
        get: (h) => ({
          detectCapabilities: () => ({ hasExtension: true }),
          invalidateCache() {},
          findHistoryThread: (id) => list.find((s) => s.harness === h && s.id === id),
        }),
        launch: async (h, _vs, _br, opt) => {
          launches.push(`${h}:${opt.sessionId}`);
          return { ok: true, via: "extension" };
        },
      };
      const makeView = (slot) => {
        const v = new AgentSessionsSidebarProvider("", registry, {}, null, null, null, null, store, `${slot}/window1`);
        v.pushState = () => {
          v._syncActiveSessionFromSideChat({ sessions: list });
        };
        v.scheduleRefresh = () => {};
        v._resolveEffectiveStorageDbPath = () => "";
        return v;
      };
      const view = makeView("first");
      view.selectHubRow("codex:a");
      view._lastObservedSideChatHarness = "codex";

      // First visit records zero-timestamp baseline (hasBaseline: true, selectedAt: 0)
      view.handleSideChatHarnessSwitched(harness);
      assert.equal(view.getOpenSessionState(harness).hasBaseline, true);
      assert.equal(view.getOpenSessionState(harness).selectedAt, 0);

      // Switch back to Codex, then return while target vendor DB still emits cached focusedAt: 0
      view.handleSideChatHarnessSwitched("codex");
      view.handleSideChatHarnessSwitched(harness);
      assert.equal(view._pendingVendorSwitchHarness, harness, `${harness} (home=${atHome}) must keep switch pending on cached 0-ts observation`);
      if (atHome) {
        assert.equal(view._provisionalSwitchSessionKey, "");
      } else {
        assert.equal(view._provisionalSwitchSessionKey, `${harness}:background`);
      }

      // Live DB transitions to "actual" with positive timestamp -> resolves pending switch and persists selection
      observed[harness] = { sessionId: "actual", focusedAt: 1500, isHomeScreen: false };
      view.pushState();
      assert.equal(view._pendingVendorSwitchHarness, "");
      assert.equal(view.getManualSelection().sessionKey, `${harness}:actual`);
      assert.equal(view._currentOpenSessionKey, `${harness}:actual`);

      // Reloaded window slot restores the confirmed actual session
      const reloaded = makeView("second");
      await reloaded.restoreSelectedSession();
      assert.deepEqual(launches, [`${harness}:actual`]);
      view.dispose();
      reloaded.dispose();
    }
  }
});
