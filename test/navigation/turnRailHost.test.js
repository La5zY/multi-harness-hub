// 验证侧聊轮次栏的目标会话、回执与切换保护
"use strict";
const { setImmediate: yieldToHost } = require("node:timers/promises");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const { codexSessionEvidence, extractSessionTurnOutline } = require("../../src/core/turnOutline");
const { CodexProvider } = require("../../src/providers/codexProvider");

const load = Module._load;
let SideChatTurnRailProvider;
try {
  Module._load = function(name, ...args) { return name === "vscode" ? {} : load.call(this, name, ...args); };
  ({ SideChatTurnRailProvider } = require("../../src/services/sideChatTurnRailProvider"));
} finally { Module._load = load; }

function fixture(run) {
  const messages = [], calls = [];
  const selection = { getOpenSessionState: () => ({ openSessionKey: "codex:current" }),
    getActiveHarnessState: () => ({ harness: "claude" }) };
  const rail = new SideChatTurnRailProvider({
    harnessId: "codex", getViewProvider: () => selection,
    bridge: { async jumpToSideChatTurn(_registry, options) { calls.push(options); return run(options); } },
  });
  rail._detectLiveFocusedSession = () => ({ sessionId: "current" });
  rail._view = { visible: true, webview: { postMessage: m => messages.push(m) } };
  rail.refresh = () => {};
  rail._outline = { harness: "codex", sessionId: "current", totalTurns: 9, turns: [
    { turnId: "turn-8", index: 7, turnNumber: 8, prompt: "the target", uniquePrompt: true }
  ] };
  const msg = { type: "jumpToSessionTurn", jumpReqId: 42, sessionId: "current", harness: "codex",
    turnId: "turn-8", turnIndex: 7, prompt: "the target", totalTurns: 300, sessionTitle: "untrusted" };
  return { rail, calls, messages, msg };
}

test("Codex rail inside a different Hub filter routes its displayed native turn and reports the outcome", async () => {
  for (const [result, status] of [
    [{ ok: true, navigatedInPlace: true }, "confirmed"],
    [{ ok: true, navigatedInPlace: false, navigationStatus: "dispatched" }, "dispatched"],
    [{ ok: false, reason: "focus_failed" }, "failed"], [null, "failed"],
  ]) {
    const f = fixture(() => result);
    await f.rail._handleMessage(f.msg);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].totalTurns, 9);
    assert.equal(f.calls[0].promptIsUnique, true);
    assert.equal(f.calls[0].readNativeSessionId().sessionId, "current");
    assert.deepEqual(f.messages.map(m => [m.type, m.status, m.jumpReqId, m.turnIndex]),
      [["turnJumpResult", status, 42, 7]]);
  }
});

test("Home, other native session, replaced turn, hidden pane and native errors all reply without a spurious confirmation", async () => {
  for (const mutate of [
    f => { f.rail._detectLiveFocusedSession = () => ({ isHomeScreen: true }); },
    f => { f.rail._detectLiveFocusedSession = () => ({ sessionId: "another" }); },
    f => { f.msg.turnId = "replaced"; }, f => { f.rail._view.visible = false; },
    f => { f.msg.sessionId = "stale"; },
  ]) {
    const f = fixture(() => assert.fail("stale action"));
    mutate(f);
    await f.rail._handleMessage(f.msg);
    assert.equal(f.calls.length, 0);
    assert.equal(f.messages[0].status, "failed");
  }
  const f = fixture(() => { throw Error("native failure"); });
  await f.rail._handleMessage(f.msg);
  assert.equal(f.messages[0].reason, "navigation_error");
});

test("a late navigation result cannot confirm a different native session, pane or turn", async () => {
  for (const change of [
    f => { f.rail._detectLiveFocusedSession = () => ({ sessionId: "other" }); },
    f => { f.rail._detectLiveFocusedSession = () => ({ isHomeScreen: true }); },
    f => { f.rail._view.visible = false; },
    (_f, result) => { result.sessionId = "other"; },
    (_f, result) => { result.turnIndex = 3; },
  ]) {
    const f = fixture(async () => {
      const result = { ok: true, navigatedInPlace: true, sessionId: "current", turnIndex: 7 };
      await yieldToHost();
      change(f, result);
      return result;
    });
    await f.rail._handleMessage(f.msg);
    assert.equal(f.messages.at(-1).status, "failed");
    assert.equal(f.rail._selectedTurn, null);
  }
});

test("concurrent native mounts expose candidates without selecting a background thread; forked and duplicate text cannot establish identity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-rail-evidence-"));
  try {
    const root = path.join(dir, ".codex");
    fs.mkdirSync(root);
    const log = path.join(dir, "Codex.log");
    const event = id => "2026-10-01T00:00:01Z thread_stream_view_activity_changed active=true conversationId=" + id;
    fs.writeFileSync(log, [event("target-session"), event("fork-session")].join("\n"));
    const live = new CodexProvider().detectFocusedSession({ codexLogPath: log });
    assert.equal(live.sessionId, "");
    assert.deepEqual(live.mountedSessionIds, ["fork-session", "target-session"]);
    const db = new DatabaseSync(path.join(root, "thread_history_1.sqlite"));
    try {
      db.exec("CREATE TABLE thread_items(thread_id, turn_id, item_id, item_type, item_json, created_at_ms, rollout_ordinal)");
      const ins = db.prepare("INSERT INTO thread_items VALUES (?, ?, ?, 'userMessage', ?, 0, ?)");
      for (const [id, prompts] of Object.entries({
        "target-session": ["repeated message", "shared fork message", "repeated message", "distinct target evidence"],
        "fork-session": ["shared fork message"],
      })) prompts.forEach((text, i) => ins.run(id, "turn-" + i, "item-" + i, JSON.stringify({ text }), i));
    } finally { db.close(); }
    const outline = extractSessionTurnOutline({ id: "target-session", harness: "codex" }, { baseHome: dir, maxTurns: 3 });
    assert.equal(outline.turns[1].uniquePrompt, false);
    assert.deepEqual(codexSessionEvidence(outline, live, dir), ["distinct target evidence"]);
    assert.deepEqual(codexSessionEvidence(outline, { mountedSessionIds: [...live.mountedSessionIds, "missing"] }, dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Claude and Antigravity stop on focus loss and use the transcript for long jumps", async () => {
  const { turnNavigationContext } = require("../../src/core/turnOutline");
  const bridgePath = require.resolve("../../src/services/workspaceBridge");
  const previous = require.cache[bridgePath];
  const window = { state: { focused: true }, setStatusBarMessage() {} };
  const log = [];
  let afterStep;
  let sessionId;
  const commands = { async executeCommand(command) {
    log.push(command);
    // 让切换事件在宿主异步命令落地时发生；新会话对下一次命令可见。
    await yieldToHost();
    afterStep?.();
  } };
  let WorkspaceBridge;
  try {
    delete require.cache[bridgePath];
    Module._load = function(name, ...args) {
      return name === "vscode" ? { window, commands, ProgressLocation: { Notification: 15 } } : load.call(this, name, ...args);
    };
    ({ WorkspaceBridge } = require(bridgePath));
  } finally {
    Module._load = load;
    if (previous) require.cache[bridgePath] = previous; else delete require.cache[bridgePath];
  }
  for (const harness of ["claude", "antigravity"]) {
    const bridge = Object.assign(Object.create(WorkspaceBridge.prototype), {
      _turnJumpGenByHarness: new Map(), _activeJumpSessionByHarness: new Map(), _agyTurnJumpCmdsReady: true,
    });
    const jump = (totalTurns, turnIndex = 0) => bridge.jumpToSideChatTurn(null, {
      harness, sessionId: "A", totalTurns, turnIndex, instant: true,
      ...turnNavigationContext({ harness }, null, () => ({ sessionId, isHomeScreen: sessionId === "" })),
    });
    for (const action of [() => { sessionId = "B"; }, () => { sessionId = ""; }, () => { window.state.focused = false; }]) {
      sessionId = "A"; window.state.focused = true; log.length = 0; afterStep = action;
      const result = await jump(6, 2);
      assert.equal(result.cancelled, true);
      assert.equal(log.length, 1, "only the command already dispatched before switching may run");
    }
    sessionId = "A"; window.state.focused = true; afterStep = null; log.length = 0;
    assert.equal((await jump(5001)).reason, "use_transcript");
    assert.equal(log.length, 0);
    const token = { isCancellationRequested:false };
    window.withProgress = (options, run) => {
      assert.equal(options.cancellable, true);
      return run({ report() {} }, token);
    };
    afterStep = () => { token.isCancellationRequested = true; };
    const manual = await bridge.jumpToSideChatTurn(null, {
      harness, sessionId, turnIndex:0, totalTurns:5001, instant:false, readNativeSessionId: () => sessionId,
    });
    assert.equal(manual.cancelled, true);
    assert.equal(log.length, 1);
    afterStep = null;
    if (harness === "claude") {
      for (const size of [60, 61, 25000]) {
        log.length = 0;
        assert.equal((await jump(size, size - 2)).navigationStatus, "dispatched");
        assert.deepEqual(log, ["claude-vscode.focusLastMessage", "claude-vscode.previousPrompt"]);
      }
    }
    const done = await jump(3, 2);
    assert.equal(done.navigationStatus, "dispatched");
    assert.equal(done.navigatedInPlace, false);
  }
});

test("native focus is sampled again on same-length WAL replacement without reopening SQLite for each unchanged step", () => {
  const { turnNavigationContext } = require("../../src/core/turnOutline");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-focus-stamp-"));
  try {
    const db = path.join(dir, "state.vscdb");
    fs.writeFileSync(db, "db"); fs.writeFileSync(db + "-wal", "A");
    let reads = 0;
    const { readNativeSessionId } = turnNavigationContext({ harness: "claude" }, null, () => {
      reads++;
      return { sessionId: fs.readFileSync(db + "-wal", "utf8") };
    }, db);
    for (let i = 0; i < 10; i++) assert.equal(readNativeSessionId().sessionId, "A");
    assert.equal(reads, 1);
    fs.writeFileSync(db + "-new", "B"); fs.renameSync(db + "-new", db + "-wal");
    assert.equal(readNativeSessionId().sessionId, "B");
    assert.equal(reads, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
