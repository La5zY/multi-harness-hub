// 验证拖动期间换会话、并发投递、取消和回执
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");

// 运行真实宿主状态机，只替换 VS Code、配置和无关 HTML 生成；测试不接触用户会话。
function fixture(t, { enabled = true, attach = async () => ({ ok: true }) } = {}) {
  const file = require.resolve("../../src/services/sideChatTurnRailProvider");
  const localRequire = Module.createRequire(file);
  const mod = new Module(file, module);
  const config = { sideChatTurnRail: enabled };
  const messages = [], attachments = [], notifications = [];
  const vscode = {
    Uri: {
      joinPath: (base, ...parts) => base + "/" + parts.join("/"),
      parse: raw => ({ scheme: new URL(raw).protocol.slice(0, -1), fsPath: decodeURIComponent(new URL(raw).pathname) }),
    },
    window: {
      setStatusBarMessage: message => notifications.push({ type: "status", message }),
      showWarningMessage: message => notifications.push({ type: "warning", message }),
      showErrorMessage: message => notifications.push({ type: "error", message }),
    },
  };
  mod.filename = file;
  mod.require = name => name === "vscode" ? vscode
    : name === "./workspaceBridge" ? { readHubConfig: () => config, resolveEffectiveWorkspaceStateDb: () => "" }
    : name === "../ui/turnRailTemplate" ? { buildTurnRailHtml: () => "<!doctype html>" }
    : localRequire(name);
  mod._compile(fs.readFileSync(file, "utf8"), file);
  const rail = new mod.exports.SideChatTurnRailProvider({
    harnessId: "codex", extensionUri: "/fixture",
    registry: { loadAll: () => ({ sessions: [] }), detectFocusedSession: () => ({ sessionId: "fixture" }) },
    bridge: {
      invalidateTurnCursor() {},
      async attachFilesToSideChat(input) { attachments.push(input); return attach(input); },
    },
  });
  const disposable = () => ({ dispose() {} });
  const view = {
    visible: true, title: "", onDidChangeVisibility: disposable, onDidDispose: disposable,
    webview: {
      onDidReceiveMessage: disposable,
      postMessage(message) { messages.push(message); return Promise.resolve(true); },
    },
  };
  rail._view = view;
  t.after(() => rail.dispose());
  return { rail, view, config, messages, attachments, notifications };
}

// 检查可见结果而非内部实现字符串，所有附件投递态都必须保留完整投递区。
function assertDropzone(f) {
  assert.equal(f.view.title, "Side Turn Rail Preview Dropzone");
}

// 保留已经排进事件队列的回调，模拟 VS Code 窗口重挂和异步文件读取。
function mount(f, visible = true) {
  const view = { visible, released: 0 };
  const listen = key => handler => {
    view[key] = handler;
    return { dispose() { view.released++; } };
  };
  view.onDidChangeVisibility = listen("visibility");
  view.onDidDispose = listen("close");
  view.webview = { ...f.view.webview, onDidReceiveMessage: listen("message") };
  f.rail.resolveWebviewView(view);
  return view;
}

test("queued callbacks from an old rail cannot attach, stop its replacement or restart hidden polling", t => {
  const f = fixture(t);
  const visible = [];
  f.rail._finderDrops = { setVisible: (_, __, active) => visible.push(active) };
  const old = mount(f);
  const current = mount(f);
  assert.equal(old.released, 3);
  assert.deepEqual(visible, [true, true], "replacing a visible panel must not restart Finder");
  const timer = f.rail._pollTimer;
  old.message({ type: "attachDroppedFiles", filePaths: ["/fixture/stale.pdf"] });
  old.visible = false;
  old.visibility();
  old.close();
  assert.equal(f.attachments.length, 0);
  assert.equal(current.released, 0);
  assert.equal(f.rail._pollTimer, timer);
  assert.equal(visible.at(-1), true);
  current.visible = false;
  current.visibility();
  old.visible = true;
  old.visibility();
  const before = f.messages.length;
  f.rail.refresh(true);
  assert.equal(f.messages.length, before, "force cannot wake a hidden panel");
  assert.equal(f.rail._pollTimer, null);
  assert.equal(visible.at(-1), false);
  current.close();
  assert.equal(current.released, 3);
});

test("hiding and reopening the same rail invalidates in-flight file reads even on the same thread", async t => {
  const f = fixture(t);
  const view = mount(f);
  const drop = () => f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/a.pdf"] });
  await drop();
  const first = f.attachments[0].isCurrentTarget;
  assert.ok(first());
  view.visible = false;
  view.visibility();
  view.visible = true;
  view.visibility();
  await drop();
  assert.ok(!first());
  assert.ok(f.attachments[1].isCurrentTarget());
});

test("a drag begun before webview mount survives ready and replays its active state", async t => {
  const f = fixture(t);
  f.rail._view = null;
  f.rail.setExternalDragActive(true);
  f.rail.resolveWebviewView(f.view);
  assertDropzone(f);
  f.messages.length = 0;
  await f.rail._handleMessage({ type: "ready" });
  assertDropzone(f);
  assert.deepEqual(f.messages.at(-1), { type: "externalDragState", active: true, revision: 1 });
});

test("disabling the turn directory keeps both Finder and internal attachment drops available", async t => {
  for (const internal of [false, true]) {
    const f = fixture(t, { enabled: false });
    if (internal) f.rail.setExternalDragActive(true);
    else await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone" });
    f.rail.refresh(true);
    f.rail.refresh(false);
    assertDropzone(f);
    assert.ok(f.messages.some(message => message.type === "turnOutlineState" && message.outline === null));
    await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"] });
    assert.equal(f.attachments.length, 1);
    assert.deepEqual(f.attachments[0].filePaths, ["/fixture/image.png"]);
    assert.equal(f.view.title, "Side Turn Rail Empty");
  }
});

test("ordinary empty-outline refreshes do not interrupt either kind of active file drop", async t => {
  for (const internal of [false, true]) {
    const f = fixture(t);
    if (internal) f.rail.setExternalDragActive(true);
    else await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone" });
    f.rail.refresh(true);
    f.rail.refresh(false);
    assertDropzone(f);
  }
});

test("a Finder drag can still cancel its own overlay when the turn directory is disabled", async t => {
  const f = fixture(t, { enabled: false });
  await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone" });
  f.rail.refresh(true);
  assertDropzone(f);
  await f.rail._handleMessage({ type: "setRailUiState", mode: "sensor" });
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.equal(f.attachments.length, 0);
});

test("late hover messages cannot cancel an active source drag and the source can still end it", async t => {
  const f = fixture(t);
  f.rail.setExternalDragActive(true);
  for (const mode of ["sensor", "rail", "preview"]) {
    f.messages.length = 0;
    await f.rail._handleMessage({ type: "setRailUiState", mode });
    assertDropzone(f);
    assert.deepEqual(f.messages, [{ type: "externalDragState", active: true, revision: 1 }]);
  }
  f.rail.setExternalDragActive(false);
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.deepEqual(f.messages.at(-1), { type: "externalDragState", active: false, revision: 2 });
  f.rail._lastTurnCount = 1;
  await f.rail._handleMessage({ type: "setRailUiState", mode: "preview" });
  assert.equal(f.view.title, "Side Turn Rail Preview", "normal navigation resumes after drag end");
});

test("replaying ready or stale hover never prolongs the source drag safety timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.rail.setExternalDragActive(true);
  t.mock.timers.tick(11999);
  await f.rail._handleMessage({ type: "ready" });
  await f.rail._handleMessage({ type: "setRailUiState", mode: "sensor" });
  assertDropzone(f);
  t.mock.timers.tick(1);
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.deepEqual(f.messages.at(-1), { type: "externalDragState", active: false, revision: 2 });
});

test("a completed drop releases the overlay before waiting for the attachment command", async t => {
  let finish;
  const f = fixture(t, { attach: () => new Promise(resolve => { finish = resolve; }) });
  f.rail.setExternalDragActive(true);
  const pending = f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"] });
  assert.equal(f.view.title, "Side Turn Rail Empty");
  f.rail._lastTurnCount = 1;
  await f.rail._handleMessage({ type: "setRailUiState", mode: "rail" });
  assert.equal(f.view.title, "Side Turn Rail Active");
  finish({ ok: true });
  await pending;
  assert.equal(f.attachments.length, 1);
});

test("a failed drop and an unexpected bridge exception both surface their error", async t => {
  for (const attach of [
    async () => ({ ok: false, status: "failed", failures: [{ path: "/fixture/image.png", error: "native command unavailable" }] }),
    async () => { throw new Error("attachment staging failed"); },
  ]) {
    const f = fixture(t, { attach });
    f.rail.setExternalDragActive(true);
    await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"] });
    assert.equal(f.view.title, "Side Turn Rail Empty");
    assert.equal(f.notifications.length, 1);
    assert.equal(f.notifications[0].type, "error");
    assert.match(f.notifications[0].message, /native command unavailable|attachment staging failed/);
  }
});

test("partial delivery identifies failed items without claiming a successful attachment", async t => {
  const f = fixture(t, { attach: async () => ({ ok: true, status: "partial", dispatchedCount: 1,
    failures: [{ path: "/fixture/paper.pdf", error: "native command failed" }] }) });
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png", "/fixture/paper.pdf"] });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "warning");
  assert.match(f.notifications[0].message, /sent 1 attachment request\(s\); 1 item\(s\) failed/);
  assert.match(f.notifications[0].message, /paper\.pdf: native command failed/);
  assert.match(f.notifications[0].message, /Check the chat input/);
  assert.doesNotMatch(f.notifications[0].message, /attached|success/i);
});

test("dispatch-only success relies on the bridge status and never shows a confirmed-success toast", async t => {
  const f = fixture(t, { attach: async () => ({ ok: true, status: "dispatched", dispatchedCount: 1, confirmedCount: 0 }) });
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"] });
  assert.deepEqual(f.notifications, []);
});

test("clipboard-only fallback is explicitly distinguished from attachment delivery", async t => {
  for (const result of [
    { ok: true, status: "copied", copiedCount: 1 },
    { ok: true, via: "clipboard", attachedCount: 0, copiedCount: 1 },
  ]) {
    const f = fixture(t, { attach: async () => result });
    await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"] });
    assert.equal(f.notifications.length, 1);
    assert.equal(f.notifications[0].type, "warning");
    assert.match(f.notifications[0].message, /only file paths were copied; no attachments were added/);
  }
});

test("browser-only preparation failures release the overlay and do not invoke the attachment bridge", async t => {
  const f = fixture(t, { attach: () => assert.fail("no attachment survived browser preparation") });
  f.rail.setExternalDragActive(true);
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: [], entries: [],
    failures: [{ path: "large.pdf", error: "File exceeds the 120 MiB limit" },
      { path: "photo.png", error: "The file could not be read" }] });
  assert.equal(f.attachments.length, 0);
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "error");
  assert.match(f.notifications[0].message, /large\.pdf: File exceeds the 120 MiB limit/);
  assert.match(f.notifications[0].message, /photo\.png: The file could not be read/);
  assert.doesNotMatch(f.notifications[0].message, /No attachable/);
});

test("an empty or malformed drop is reported without calling the bridge", async t => {
  const f = fixture(t, { attach: () => assert.fail("empty payload") });
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: [null, " "], entries: [null, {}, { relPath: "" }],
    failures: [null, {}, { error: 1 }] });
  assert.equal(f.attachments.length, 0);
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0].message, /No attachable local files were received/);
});

test("a successful dispatch plus a browser preparation failure produces one partial warning", async t => {
  const f = fixture(t, { attach: async () => ({ ok: true, status: "dispatched", dispatchedCount: 1, failures: [] }) });
  await f.rail._handleMessage({ type: "attachDroppedFiles", entries: [{ relPath: "image.png", base64: "UE5H" }],
    failures: [{ path: "large.pdf", error: "File exceeds the 120 MiB limit" }] });
  assert.equal(f.attachments.length, 1);
  assert.deepEqual(f.attachments[0].uploadedEntries, [{ relPath: "image.png", base64: "UE5H" }]);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "warning");
  assert.match(f.notifications[0].message, /sent 1 attachment request\(s\); 1 item\(s\) failed/);
  assert.match(f.notifications[0].message, /large\.pdf/);
});

test("browser preparation and native command failures are combined into one result", async t => {
  const f = fixture(t, { attach: async () => ({ ok: true, status: "partial", dispatchedCount: 1,
    failures: [{ path: "/fixture/native.png", error: "native command failed" }] }) });
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/good.png", "/fixture/native.png"],
    failures: [{ path: "large.pdf", error: "File exceeds the 120 MiB limit" }] });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "warning");
  assert.match(f.notifications[0].message, /sent 1 attachment request\(s\); 2 item\(s\) failed/);
  assert.match(f.notifications[0].message, /large\.pdf/);
  assert.match(f.notifications[0].message, /native\.png: native command failed/);
});

test("a bridge exception does not hide the earlier browser preparation failure", async t => {
  const f = fixture(t, { attach: async () => { throw new Error("cannot write staged file"); } });
  await f.rail._handleMessage({ type: "attachDroppedFiles", entries: [{ relPath: "image.png", base64: "UE5H" }],
    failures: [{ path: "large.pdf", error: "File exceeds the 120 MiB limit" }] });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "error");
  assert.match(f.notifications[0].message, /large\.pdf/);
  assert.match(f.notifications[0].message, /cannot write staged file/);
});

test("preparation errors keep clipboard fallback distinct from dispatch", async t => {
  const f = fixture(t, { attach: async () => ({ ok: true, status: "copied", count: 1, copiedCount: 1 }) });
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/image.png"],
    failures: [{ path: "large.pdf", error: "File exceeds the 120 MiB limit" }] });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].type, "warning");
  assert.match(f.notifications[0].message, /only file paths were copied; no attachments were added/);
  assert.match(f.notifications[0].message, /large\.pdf/);
  assert.doesNotMatch(f.notifications[0].message, /sent .*attachment request/);
});

test("a queued expansion cannot cover the composer after cancellation", async t => {
  const f = fixture(t);
  f.rail.setExternalDragActive(true);
  f.rail.setExternalDragActive(false);
  await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone", dragRevision: 1 });
  assert.equal(f.view.title, "Side Turn Rail Empty");
  await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone", dragRevision: 2 });
  assertDropzone(f);
});

test("finishing an earlier file read leaves the next drag active", async t => {
  const f = fixture(t);
  f.rail.setExternalDragActive(true);
  await f.rail._handleMessage({ type: "setRailUiState", mode: "sensor", dropReceived: true, dragRevision: 1 });
  assert.equal(f.view.title, "Side Turn Rail Empty");
  f.rail.setExternalDragActive(true);
  await f.rail._handleMessage({ type: "attachDroppedFiles", filePaths: ["/fixture/previous.pdf"], dragRevision: 1 });
  assertDropzone(f);
  assert.equal(f.attachments.length, 1);
});

test("transit previews do not replace an active source drag or open a hidden panel", async t => {
  const f = fixture(t);
  await f.rail.previewFileDrag(true);
  assert.deepEqual(f.messages.pop(), { type: "previewFileDrag", active: true, revision: 0 });
  f.rail.setExternalDragActive(true);
  f.messages.length = 0;
  await f.rail.previewFileDrag(false);
  assertDropzone(f);
  assert.equal(f.messages.length, 0);
  f.rail.setExternalDragActive(false);
  f.view.visible = false;
  f.messages.length = 0;
  await f.rail.previewFileDrag(true);
  assert.equal(f.messages.length, 0);
});

test("pure Finder images crossing another panel keep the composer clear without suppressing later files", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const f = fixture(t);
  await f.rail.previewFileDrag(false, true);
  f.messages.length = 0;
  await f.rail.previewFileDrag(true);
  assert.equal(f.messages.length, 0);
  assert.equal(f.view.title, "Side Turn Rail Empty");
  await f.rail.previewFileDrag(true, false);
  assertDropzone(f);
  await f.rail.previewFileDrag(false, true);
  t.mock.timers.tick(1500);
  await f.rail.previewFileDrag(true);
  assertDropzone(f);
  await f.rail.previewFileDrag(false, true);
  f.rail.setExternalDragActive(true);
  assertDropzone(f);
});

test("a new Finder image batch retracts a cancelled mixed drop without waiting for the rail watchdog", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const f = fixture(t);
  let notify;
  const { FinderDropController } = require("../../src/services/finderDropController");
  const controller = new FinderDropController({
    observe(listener) { notify = listener; return { dispose() {} }; },
  });
  t.after(() => controller.dispose());
  controller.configure("codex");
  controller.setVisible("codex", f.rail, true);

  notify("files");
  const entered = { type: "setRailUiState", mode: "dropzone", dragRevision: 0 };
  await f.rail._handleMessage(entered);
  notify("end");
  assertDropzone(f); // 普通松手不抢先关闭，前端可能还没收到 drop。
  t.mock.timers.tick(120);
  notify("images");
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.deepEqual(f.messages.at(-1), { type: "externalDragState", active: false, revision: 1 });
  await f.rail._handleMessage(entered); // 上一批延迟确认不能再遮住输入框。
  assert.equal(f.view.title, "Side Turn Rail Empty");
  assert.equal(f.messages.at(-1).revision, 1);
  const count = f.messages.length;
  t.mock.timers.tick(500);
  notify("images");
  await f.rail.previewFileDrag(true);
  assert.equal(f.messages.length, count);
  notify("files");
  assertDropzone(f);
  assert.deepEqual(f.messages.at(-1), { type: "previewFileDrag", active: true, revision: 1 });
  assert.equal(f.attachments.length, 0);
});

test("a lost source receipt never auto-attaches, and late target drops win over the retry", async () => {
  const { deliverSideChatDrop } = require("../../src/services/sideChatAttachments");
  const deliveries = [], offers = [];
  const bridge = { async attachFilesToSideChat(payload) { deliveries.push(payload.targetHarness); return { ok: true }; } };
  const send = (id, retry, choose) => deliverSideChatDrop({
    window: { async showInformationMessage(message, action) { offers.push(message); return choose?.(action); } },
  }, bridge, null, retry ? "codex" : "claude", { filePaths: ["/fixture/deck.pptx"], dragId: id.repeat(32), offerRetry: retry });

  await Promise.all([send("1", true), send("1", false), send("1", false)]);
  assert.deepEqual(deliveries, ["claude"]);
  assert.equal(offers.length, 0);
  await send("2", true);
  assert.equal(offers.length, 1);
  assert.deepEqual(deliveries, ["claude"]);
  await send("3", true, async action => { await send("3", false); return action; });
  assert.deepEqual(deliveries, ["claude", "claude"]);
  await send("4", true, action => action);
  await send("4", false);
  assert.deepEqual(deliveries, ["claude", "claude", "codex"]);
});

test("the host expands immediately and restores the composer when the Webview misses a preview", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.view.webview.postMessage = async () => false;
  const pending = f.rail.previewFileDrag(true);
  assertDropzone(f);
  await pending;
  assert.equal(f.view.title, "Side Turn Rail Empty");
  f.view.webview.postMessage = async () => true;
  await f.rail.previewFileDrag(true);
  assertDropzone(f);
  t.mock.timers.tick(1500);
  assert.equal(f.view.title, "Side Turn Rail Empty");
  await f.rail.previewFileDrag(true);
  await f.rail._handleMessage({ type: "setRailUiState", mode: "dropzone", dragRevision: 0 });
  t.mock.timers.tick(2000);
  assertDropzone(f);
});

test("simultaneous reads retain the target at release, including home, without replay", async t => {
  const f = fixture(t, { enabled: false });
  let live = { isHomeScreen: true };
  f.rail._detectLiveFocusedSession = () => live;
  const start = dropId => f.rail._handleMessage({ type: "setRailUiState", mode: "sensor", dropReceived: true, dropId, dragRevision: 0 });
  const finish = dropId => f.rail._handleMessage({ type: "attachDroppedFiles", dropId, dragRevision: 0, filePaths: ["/fixture/" + dropId + ".pdf"] });
  await start(1);
  live = { sessionId: "A" };
  await start(2);
  await start(3);
  await Promise.all([finish(3), finish(2), finish(1)]);
  await finish(3);
  await start(4);
  live = { sessionId: "B" };
  await finish(4);
  await start(5);
  f.view.visible = false;
  await finish(5);
  assert.deepEqual(f.attachments.map(a => a.filePaths[0]), ["/fixture/2.pdf", "/fixture/3.pdf"]);
  assert.equal(f.notifications.length, 4);
  assert.ok(f.notifications.every(item => item.message.includes("chat changed")));
});

test("unknown native focus cannot borrow a cached thread or impersonate a new chat", async t => {
  const f = fixture(t);
  const unknown = { isHomeScreen: false, sessionId: "", mountedSessionIds: ["B", "C"] };
  let live;
  f.rail._detectLiveFocusedSession = () => live;
  for (const initial of [{ sessionId: "A" }, { isHomeScreen: true }, unknown]) {
    f.rail._lastTargetSessionId = initial.sessionId || "";
    live = initial;
    await f.rail._handleMessage({ type: "setRailUiState", mode: "sensor", dropReceived: true, dropId: 1 });
    live = unknown;
    await f.rail._handleMessage({ type: "attachDroppedFiles", dropId: 1, filePaths: ["/fixture/report.pdf"] });
  }
  assert.equal(f.attachments.length, 0);
  assert.equal(f.notifications.length, 3);
  assert.ok(f.notifications.every(item => item.message.includes("chat changed")));
});

test("MH-CONVERGE-03: same-page slow first drop stays ordered, and stalled/missing first drop expires with warning while delivering second and ignoring late first", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.rail._detectLiveFocusedSession = () => ({ sessionId: "A" });
  const start = dropId => f.rail._handleMessage({ type: "setRailUiState", mode: "sensor", dropReceived: true, dropId, dragRevision: 0 });
  const finish = (dropId, extra = {}) =>
    f.rail._handleMessage({ type: "attachDroppedFiles", dropId, dragRevision: 0, filePaths: ["/fixture/" + dropId + ".pdf"], ...extra });

  // 1. 同页首件慢、次件先送达宿主：宿主按松手登记顺序投递 [1, 2]
  await start(1);
  await start(2);
  const secondPending = finish(2);
  await Promise.resolve();
  assert.equal(f.attachments.length, 0, "second drop must wait while first drop slot is still active");
  await Promise.all([finish(1), secondPending]);
  assert.deepEqual(f.attachments.map(a => a.filePaths[0]), ["/fixture/1.pdf", "/fixture/2.pdf"]);

  // 2. 同页首件无载荷超时（held / lost）：次件已提前送达宿主绝不随首件过期丢弃，过期发出重试警告，过时首件绝不补发
  f.attachments.length = 0;
  f.notifications.length = 0;
  await start(10);
  await start(11);
  const heldSecond = finish(11);
  t.mock.timers.tick(14999);
  await Promise.resolve();
  assert.equal(f.attachments.length, 0);
  t.mock.timers.tick(1);
  await heldSecond;
  assert.deepEqual(f.attachments.map(a => a.filePaths[0]), ["/fixture/11.pdf"]);
  assert.equal(f.notifications.filter(n => n.type === "warning" && n.message.includes("timed out")).length, 1);

  // 迟到的首件（含 previewOnly）到达后被直接拦截，不补发也不打开过期预览
  await finish(10);
  await finish(10, { previewOnly: true });
  assert.deepEqual(f.attachments.map(a => a.filePaths[0]), ["/fixture/11.pdf"]);
});
