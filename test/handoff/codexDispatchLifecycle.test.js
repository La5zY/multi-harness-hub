// 验证 Codex 交接的进程退出、取消和超时
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { once } = require("node:events");
const { CodexProvider } = require("../../src/providers/codexProvider");

// 只运行临时目录里的 Node 测试服务，按指定顺序在一次写入中发送回执和通知。
async function dispatch(t, events, { taskDispatch = false, drop = false, missingId = false, rejectInit = false, changeFocus = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-turn-"));
  const provider = new CodexProvider({ baseHome: dir });
  t.after(async () => {
    const closed = [...provider._activeChildren].map(child => once(child, "close"));
    provider.dispose();
    await Promise.all(closed);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  fs.writeFileSync(path.join(dir, "app-server"), `
    const readline = require("node:readline");
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      if (!id) return;
      if (method === "initialize" && ${rejectInit}) return console.log(JSON.stringify({id, error:{message:"unavailable"}}));
      if (method === "turn/start") {
        if (${drop}) return process.exit(0);
        const ack = { id, result: { turn: ${missingId ? "{}" : '{ id: "current" }'} } };
        const messages = ${JSON.stringify(events)}.map(event => event === "ack" ? ack : event);
        const emit = batch => process.stdout.write(batch.map(msg => JSON.stringify(msg) + "\\n").join(""));
        const split = messages.indexOf("delay");
        if (split >= 0) {
          emit(messages.slice(0, split));
          setTimeout(() => emit(messages.slice(split + 1)), 25);
        } else {
          emit(messages);
          if (messages.length === 1) process.stdin.destroy();
        }
        return;
      }
      console.log(JSON.stringify({id, result: { thread: { id: "thread" } }}));
    });
  `);
  provider.resolveCliBinary = () => process.execPath;
  provider.detectCapabilities = () => ({ hasExtension: true, hasCli: true, cliPath: process.execPath });
  const routes = [];
  provider.launchInExtension = async (_api, options) => { routes.push(options); return true; };
  provider._sleep = async () => {};
  provider.buildTerminalCommand = () => "fixture";
  let sends = 0;
  const bridge = { runInHarnessTerminal: async () => { sends++; return true; } };
  const api = { env: { openExternal: async uri => { routes.push(uri); return true; } }, Uri: { parse: uri => uri } };
  let focus = { sessionId: "old", focusedAt: 1 };
  provider.detectFocusedSession = () => focus;
  const result = await provider.sendPrompt(api, bridge, {
    prompt: "test", projectPath: dir, taskDispatch,
    onSessionCreated() { if (changeFocus) focus = changeFocus; },
  });
  if (changeFocus) assert.deepEqual(routes, [{}], "a late result cannot take the user away from a newer selection");
  else if (!taskDispatch && result.ok && result.via === "extension") {
    assert.deepEqual(routes, [{}, { sessionId: "thread", refresh: true }]);
  }
  assert.equal(sends, rejectInit ? 1 : 0);
  if (taskDispatch) assert.deepEqual(routes, [], "background tasks must not navigate the open chat");
  return result;
}

function completed(id, status, threadId = "thread") {
  return { method: "turn/completed", params: { threadId, turn: { id, status } } };
}

test("Codex handles retryable errors and ignores other turns even in the acknowledgement batch", async t => {
  const result = await dispatch(t, [
    "ack",
    { method: "error", params: { threadId: "thread", turnId: "current", willRetry: true } },
    completed("current", "failed", "other"),
    completed("older", "failed"),
    completed("current", "completed"),
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.via, "extension");
});

test("Codex task dispatch cannot succeed on an old turn or an interrupted turn", async t => {
  for (const status of ["failed", "interrupted"]) {
    const result = await dispatch(t, [
      completed("older", "completed"), completed("current", status), "ack",
    ], { taskDispatch: true });
    assert.equal(result.ok, false);
    assert.notEqual(result.accepted, true);
    assert.match(result.error, new RegExp(status));
  }
});

test("Codex does not resubmit an acknowledged failure or a request with a lost receipt", async t => {
  for (const options of [{}, { drop: true }, { missingId: true }]) {
    const result = await dispatch(t, [
      "ack", { method: "error", params: { threadId: "thread", turnId: "current", willRetry: false } },
    ], options);
    assert.equal(result.ok, false);
    assert.equal(result.sessionId, "thread");
    if (options.drop || options.missingId) assert.equal(result.uncertain, true);
  }
});

test("Codex waits for the acknowledged task when its completion arrives later", async t => {
  const result = await dispatch(t, [
    "ack", "delay", completed("older", "interrupted"), completed("current", "completed"),
  ], { taskDispatch: true });
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
});

test("Codex does not retry when the service closes after the receipt", async t => {
  const result = await dispatch(t, ["ack"]);
  assert.equal(result.ok, false);
  assert.equal(result.dispatched, true);
  assert.match(result.error, /closed/);
});

test("Codex still allows terminal fallback when initialization fails before submission", async t => {
  const result = await dispatch(t, [], { rejectInit: true });
  assert.equal(result.via, "terminal");
});

test("late foreground completion leaves a newer native thread or Home selected", async t => {
  for (const changeFocus of [{ sessionId: "next", focusedAt: 2 }, { isHomeScreen: true, focusedAt: 3 }]) {
    const result = await dispatch(t, ["ack", "delay", completed("current", "completed")], { changeFocus });
    assert.equal(result.ok, true);
  }
});
