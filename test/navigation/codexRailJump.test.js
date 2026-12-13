// 验证 Codex 轮次点击、手动滚动和重复跳转
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const stepper = require("../../src/core/codexTurnStepper");

function simulateViewport(scrollTop, heights, steps) {
  const tops = [];
  let y = 0;
  for (const height of heights) { tops.push(y); y += height; }
  for (const step of steps) {
    const current = tops.findLastIndex(top => top <= scrollTop + 24);
    const dest = step === "down" ? current + 1 : tops[current] < scrollTop - 24 ? current : current - 1;
    if (tops[dest] !== undefined) scrollTop = tops[dest];
  }
  return scrollTop;
}

test("manual scroll, repeated selection and reopened views all re-anchor from their actual viewport", () => {
  const heights = [290, 1200, 820, 700, 3000, 1400];
  for (const [idx, expected] of [[0, 0], [2, 1490], [5, 6010]]) {
    for (const freshlyOpened of [true, false]) {
      const plan = stepper.planCodexTurnKeySteps({ totalTurns: heights.length, turnIndex: idx,
        freshlyOpened, prevCursor: { idx, at: Date.now(), totalTurns: heights.length } });
      for (const start of [0, 301, 1600, 5512, 6410]) {
        assert.equal(simulateViewport(start, heights, plan.steps), expected);
      }
    }
  }
  assert.equal(stepper.planCodexTurnKeySteps({ totalTurns: 240, turnIndex: 196 }).complete, true);
  assert.deepEqual(stepper.planCodexTurnKeySteps({ totalTurns: 99, turnIndex: 90, maxSteps: 32 }).steps, []);
});

test("driver rejects incomplete transmission and handles synchronous process launch failure", async () => {
  const failure = await stepper.runCodexTurnStepSequence(["up"], {
    platform: "darwin", hostPid: 42, spawnImpl() { throw Error("fixture"); },
  });
  assert.equal(failure.reason, "spawn_error");
  const partial = await stepper.runCodexTurnStepSequence(["up", "down"], {
    platform: "darwin", hostPid: 42,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      setImmediate(() => { child.stdout.emit("data", "OK:1"); child.emit("close", 0); });
      return child;
    },
  });
  assert.equal(partial.ok, false);
});

test("native interpreter arguments are fixed and carry the request through JSON stdin", async () => {
  for (const platform of ["darwin", "win32"]) {
    const label = "Session (A & B's review)";
    let captured;
    const result = await stepper.runCodexTurnStepSequence(["down"], {
      hostPid: 42, sessionId: label, stepDelayMs: 150, platform,
      spawnImpl(command, args, options) {
        assert.equal(options.stdio[0], "pipe");
        assert.ok(!args.some(a => a.includes(label)));
        assert.equal(args.at(-1), platform === "darwin" ? stepper.buildDarwinJxaStepScript() : stepper.buildWin32PowerShellStepScript());
        const child = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin.end = json => {
          captured = JSON.parse(json);
          setImmediate(() => { child.stdout.emit("data", "OK:1"); child.emit("close", 0); });
        };
        return child;
      },
    });
    assert.deepEqual(result, {ok:true,stepsExecuted:1});
    assert.deepEqual(captured, {editorPid:42,sessionId:label,steps:["down"],delayMs:150});
  }
});

test("bridge focuses Codex directly, distinguishes delivery from confirmation and cancels on window switch", async () => {
  const commands = [];
  let dispatches = 0;
  let onStateChange;
  let onEditorChange;
  let editorSwitchDuringDispatch = false;
  let switchDuringDispatch = false;
  let sessionSwitchDuringDispatch = false;
  let nativeSessionId = "fixture";
  let axResult = { ok: false, reason: "unsupported_platform" };
  const axCalls = [];
  let progressShown = false;
  let cancelLong;
  const vscode = {
    commands: { async executeCommand(command) { commands.push(command); } },
    ProgressLocation: { Notification: 15 },
    window: { state: { focused: true }, async withProgress(options, run) {
      assert.equal(options.cancellable, true);
      progressShown = true;
      return run({ report() {} }, { onCancellationRequested(fn) {
        cancelLong = fn;
        return { dispose() { cancelLong = null; } };
      } });
    }, onDidChangeActiveTextEditor(fn) {
      onEditorChange = fn;
      return { dispose() { onEditorChange = null; } };
    }, onDidChangeWindowState(fn) {
      onStateChange = fn;
      return { dispose() { onStateChange = null; } };
    } },
  };
  const load = Module._load;
  let WorkspaceBridge;
  try {
    Module._load = function (name, ...args) {
      if (name === "vscode") return vscode;
      if (name === "../core/codexAccessibilityNavigation") return { async navigateCodexAxTurn(options) {
        axCalls.push(options);
        if (options.probeOnly) onStateChange({ focused: false });
        return axResult;
      } };
      if (name === "../core/codexTurnStepper") return { ...stepper, resolveHostIdeAppPid: () => 4242, async runCodexTurnStepSequence(steps, opts) {
        dispatches++;
        if (switchDuringDispatch || sessionSwitchDuringDispatch || editorSwitchDuringDispatch || cancelLong) {
          return new Promise(resolve => {
            opts.registerKill(() => resolve({ ok: false, reason: "cancelled" }));
            if (cancelLong) cancelLong();
            else if (editorSwitchDuringDispatch) onEditorChange({ document: {} });
            else if (sessionSwitchDuringDispatch) nativeSessionId = "other";
            else onStateChange({ focused: false });
          });
        }
        opts.registerKill(null);
        return { ok: true, stepsExecuted: steps.length };
      } };
      return load.call(this, name, ...args);
    };
    ({ WorkspaceBridge } = require("../../src/services/workspaceBridge"));
  } finally { Module._load = load; }
  const bridge = Object.assign(Object.create(WorkspaceBridge.prototype), {
    _turnJumpGenByHarness: new Map(), _activeJumpSessionByHarness: new Map(),
  });
  const jump = () => bridge.jumpToSideChatTurn(null, {
    harness: "codex", sessionId: "fixture", turnIndex: 1, totalTurns: 3, alreadyOpenInSideChat: true,
    readNativeSessionId: () => nativeSessionId, prompt: "unique fixture", promptIsUnique: true, referenceTurns: [{ index: 1, prompt: "unique fixture" }],
  });
  assert.equal((await jump()).navigationStatus, "dispatched");
  assert.deepEqual(commands, ["chatgpt.sidebarSecondaryView.focus"]);
  vscode.window.state.focused = false;
  assert.equal((await jump()).reason, "focus_failed");
  assert.equal(dispatches, 1);
  vscode.window.state.focused = true;
  switchDuringDispatch = true;
  assert.equal((await jump()).cancelled, true);
  assert.equal(onStateChange, null);
  switchDuringDispatch = false;
  editorSwitchDuringDispatch = true;
  assert.equal((await jump()).cancelled, true);
  assert.equal(onEditorChange, null);
  editorSwitchDuringDispatch = false;
  nativeSessionId = "long";
  const beforeInstant = dispatches;
  const instant = await bridge.jumpToSideChatTurn(null, {
    harness: "codex", sessionId: "long", turnIndex: 3737, totalTurns: 10001,
    readNativeSessionId: () => nativeSessionId, instant:true,
  });
  assert.equal(instant.reason, "use_transcript");
  assert.equal(dispatches, beforeInstant, "an indexed jump must never launch a long keyboard sequence");
  assert.equal(progressShown, false);
  const long = await bridge.jumpToSideChatTurn(null, {
    harness: "codex", sessionId: "long", turnIndex: 80, totalTurns: 240, alreadyOpenInSideChat: true, readNativeSessionId: () => nativeSessionId,
  });
  assert.equal(long.cancelled, true);
  assert.equal(progressShown, true);
  assert.equal(cancelLong, null);
  nativeSessionId = "fixture";
  sessionSwitchDuringDispatch = true;
  assert.equal((await jump()).cancelled, true);
  sessionSwitchDuringDispatch = false;
  const before = dispatches;
  const callsBefore = axCalls.length;
  assert.equal((await jump()).reason, "session_unconfirmed");
  assert.equal(axCalls.length, callsBefore);
  nativeSessionId = "fixture";
  axResult = { ok: true, dispatched: true };
  assert.equal((await jump()).navigationStatus, "confirmed");
  assert.equal(axCalls.at(-1).promptIsUnique, true);
  assert.deepEqual(axCalls.at(-1).referenceTurns, [{ index: 1, prompt: "unique fixture" }]);
  axResult = { ok: false, dispatched: true };
  assert.equal((await jump()).navigationStatus, "dispatched");
  axResult = { ok: false, dispatched: false, keyboardSafe: false, reason: "wrong_webview" };
  vscode.window.setStatusBarMessage = () => {};
  assert.equal((await jump()).reason, "wrong_webview");
  nativeSessionId = { sessionId: "", isHomeScreen: true };
  assert.equal((await jump()).reason, "session_unconfirmed");
  nativeSessionId = "";
  axResult = { ok: false, dispatched: false, keyboardSafe: true };
  assert.equal((await jump()).reason, "session_unconfirmed");
  assert.equal(axCalls.at(-1).requireSessionMatch, true);
  assert.equal(axCalls.at(-1).sessionId, "fixture");
  axResult = { ok: true, dispatched: true, sessionVerified: true };
  assert.equal((await jump()).navigationStatus, "confirmed");
  assert.equal(dispatches, before);

  // 模拟 macOS 在最后一批按键发完、辅助功能正在复查视口时切换窗口。
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    nativeSessionId = "fixture";
    axResult = { ok: false, dispatched: false, keyboardSafe: true };
    assert.equal((await jump()).cancelled, true);
    assert.equal(axCalls.at(-1).probeOnly, true);
    assert.equal(axCalls.at(-1).signal.aborted, true);
    assert.equal(onStateChange, null);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("headless Chromium lays out unequal prompts and scrolls the requested one from a focused composer", {
  skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to a Chromium executable",
}, () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { pathToFileURL } = require("node:url");
  const { execFileSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-rail-chromium-"));
  try {
    const plan = stepper.planCodexTurnKeySteps({ turnIndex: 3, totalTurns: 6 });
    const fixture = path.join(dir, "rail.html");
    fs.writeFileSync(fixture, `<!doctype html><main style="height:247px;overflow:auto">
      ${[320, 690, 427, 921, 415, 503].map((h, i) => '<section style="height:' + h + 'px">' + i + '</section>').join("")}
      </main><textarea>fixture draft</textarea><output></output><script>
      const viewport = document.querySelector("main"), composer = document.querySelector("textarea");
      const items = [...viewport.children];
      composer.focus(); composer.setSelectionRange(2, 5); viewport.scrollTop = 2300;
      document.addEventListener("keydown", e => {
        if (!e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
        const relative = items.map(item => item.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
        const current = relative.findLastIndex(y => y <= 24);
        const next = e.key === "ArrowDown" ? current + 1 : relative[current] < -24 ? current : current - 1;
        if (!items[next]) return;
        e.preventDefault();
        // Exercise real browser layout/scrolling; this fixture uses immediate scrolling to inspect the final offset.
        items[next].scrollIntoView({ block: "start", behavior: "instant" });
      });
      for (const step of ${JSON.stringify(plan.steps)}) {
        composer.dispatchEvent(new KeyboardEvent("keydown", {key: step === "up" ? "ArrowUp" : "ArrowDown",
          altKey:true, bubbles:true, cancelable:true}));
      }
      const reached = items.findIndex(item => Math.abs(item.getBoundingClientRect().top - viewport.getBoundingClientRect().top) <= 1);
      document.querySelector("output").textContent = [reached, composer.value, composer.selectionStart, composer.selectionEnd].join("|");
      </script>`);
    const dom = execFileSync(process.env.HUB_TEST_CHROMIUM, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--use-mock-keychain",
      "--password-store=basic", "--user-data-dir=" + path.join(dir, "profile"), "--dump-dom", pathToFileURL(fixture).href,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
    assert.ok(dom.includes("<output>3|fixture draft|2|5</output>"));
  } finally { fs.rmSync(dir, { force: true, recursive: true }); }
});

test("generated macOS fallback stops before sending a second arrow when a different webview gains focus", () => {
  const vm = require("node:vm");
  const area = {}, other = {}, posts = [];
  let focused = area;
  const ax = { focusedArea: request => request.sessionId === "fixture" ? focused : null, same: (a,b) => a === b };
  const $ = Object.assign(() => null, {
    AXIsProcessTrusted: () => true,
    NSWorkspace: { sharedWorkspace: { frontmostApplication: { processIdentifier: 42 } } },
    NSThread: { sleepForTimeInterval: () => { focused = other; } },
    CGEventCreateKeyboardEvent: (_, code, down) => ({ code, down }),
    CGEventSetFlags() {},
    CGEventPost: (_, event) => posts.push(event),
  });
  const script = stepper.buildDarwinJxaStepScript();
  const result = vm.runInNewContext(script + "\nmacAccessibility = () => fakeAx; step(request)", { $, ObjC: { import() {} }, fakeAx: ax,
    request: { steps: ["up", "down"], editorPid: 42, delayMs: 500, sessionId: "fixture" } });
  assert.equal(result, "ERR_NOT_FRONTMOST:1");
  assert.deepEqual(posts.filter(e => e.down).map(e => e.code), [58, 126]);
});

test("cancelling a turn helper reaps an owned process that ignores graceful termination", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  let cancel;
  let closed;
  const result = stepper.runCodexTurnStepSequence(["up"], {
    platform: "darwin", hostPid: 42,
    registerKill(handler) { cancel = handler; },
    spawnImpl() {
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);']);
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      closed = once(child, "close");
      child.stdout.once("data", () => cancel());
      return child;
    },
  });
  assert.deepEqual(await result, { ok: false, reason: "cancelled" });
  assert.equal((await closed)[1], "SIGKILL");
});

test("short trailing turns share a clamped scroll position and cannot anchor backwards counting", () => {
  const heights = [900, 900, 900, 900, 900, 900, 900, 900, 120, 120];
  const max = heights.reduce((sum, h) => sum + h) - 640;
  let top = 0;
  for (let turnIndex = 0; turnIndex < heights.length; turnIndex++) {
    const plan = stepper.planCodexTurnKeySteps({ turnIndex, totalTurns: heights.length });
    for (let y of [0, 3971, max]) {
      for (const dir of plan.steps) y = Math.min(max, simulateViewport(y, heights, [dir]));
      assert.equal(y, Math.min(top, max), "turn " + (turnIndex + 1));
    }
    top += heights[turnIndex];
  }
});
