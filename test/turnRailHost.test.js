"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const { codexSessionEvidence, extractSessionTurnOutline } = require("../src/core/turnOutline");
const { CodexProvider } = require("../src/providers/codexProvider");

const load = Module._load;
let SideChatTurnRailProvider;
try {
  Module._load = function(name, ...args) { return name === "vscode" ? {} : load.call(this, name, ...args); };
  ({ SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider"));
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
