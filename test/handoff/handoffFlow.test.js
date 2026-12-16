// 验证从 MCP 请求到窗口交接与任务绑定的完整流程
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { registerSideChatWindow } = require("../../src/core/sideChatTransport");
const { sendCodexHandoff } = require("../../src/services/codexHandoff");

// 从公开 MCP 入口贯穿窗口传输、旧会话选择和成功后绑定，不向真实模型发送消息。
test("MCP resumes an explicitly selected older standalone Codex thread on the next handoff", async (t) => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-flow-"));
  const projectPath = path.join(baseHome, "app");
  fs.mkdirSync(projectPath);
  const oldHome = process.env.MHH_HOME;
  process.env.MHH_HOME = baseHome;
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  const sessions = ["v2.0.13", "v2.0.12"].map((title) => ({
    title: title + " review", id: title, harness: "codex", projectPath, belongsToRealProject: false,
  }));
  const sends = [];
  const provider = {
    // 返回测试工作区内可接力的线程。
    listHandoffThreads: () => sessions,
    // 按 ID 查找对应的测试线程。
    findHandoffThread: (id) => sessions.find((s) => s.id === id),
  };
  const registry = {
    // 返回参与此次接力的提供器。
    get: () => provider,
    // 模拟原生侧栏回执，同时检查发送器没有请求终端回退。
    async sendPrompt(harness, _vscode, _bridge, options) {
      assert.equal(harness, "codex");
      assert.equal(options.sideChatHandoff, true);
      assert.equal(options.mode, "extension");
      sends.push(options.sessionId);
      return { ok: true, accepted: true, sessionId: options.sessionId || "brand-new" };
    },
  };
  const vscode = { workspace: { isTrusted: true } };
  const window = registerSideChatWindow({
    // 公开测试窗口的项目与焦点状态。
    baseHome, getProjects: () => [projectPath], isFocused: () => true,
    // 将窗口收到的请求交给实际接力入口。
    onDispatch: (request) => sendCodexHandoff({ registry, vscode, baseHome }, request),
  });
  t.after(() => {
    window.dispose();
    if (oldHome === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = oldHome;
    fs.rmSync(baseHome, { recursive: true, force: true });
  });
  await window.ready;
  const request = { projectPath, taskId: "regression-review", prompt: "Continue the review" };
  // 所有请求经同一个真实 MCP 工具分发器触发。
  const send = (extra) => executeMcpTool("hub_handoff_to_codex", { ...request, ...extra });
  const unbound = await send({});
  assert.equal(unbound.code, "HANDOFF_UNBOUND");
  assert.equal(unbound.candidates[1].title, "v2.0.12 review");
  assert.deepEqual(sends, []);
  assert.equal((await send({ targetTitle: "v2.0.1" })).accepted, false);
  sessions.push({ ...sessions[1], title: "v2.0.12 another review", id: "different" });
  assert.equal((await send({ targetTitle: "v2.0.12" })).code, "HANDOFF_AMBIGUOUS");
  sessions.pop();
  assert.equal((await send({ targetTitle: "v2.0.12" })).accepted, true);
  assert.equal((await send({})).sessionId, "v2.0.12");
  assert.equal((await send({ taskId: "separate", mode: "new" })).sessionId, "brand-new");
  vscode.workspace.isTrusted = false;
  assert.equal((await send({})).accepted, false);
  assert.deepEqual(sends, ["v2.0.12", "v2.0.12", ""]);
});

test("restricted and remote workspaces reject local actions before accessing projects or assistant settings", async t => {
  const Module = require("node:module");
  const load = Module._load;
  const warnings = [];
  // 在不受信任的模拟工作区记录警告。
  const vscode = { workspace: { isTrusted: false }, window: { showWarningMessage: s => warnings.push(s) } };
  const bridgePath = require.resolve("../../src/services/workspaceBridge");
  delete require.cache[bridgePath];
  let WorkspaceBridge;
  try {
    // 拦截宿主模块加载以提供测试接口。
    Module._load = function(name, ...args) {
      return name === "vscode" ? vscode : load.call(this, name, ...args);
    };
    ({ WorkspaceBridge } = require(bridgePath));
  } finally {
    Module._load = load;
    t.after(() => { delete require.cache[bridgePath]; });
  }
  const bridge = WorkspaceBridge.prototype;
  for (const remoteName of ["", "ssh-remote"]) {
    vscode.env = { remoteName };
    vscode.workspace.isTrusted = Boolean(remoteName);
    for (const intent of ["branch", "handoff", "continue", "analyze"]) {
      const result = await bridge.runCollaborativeAction({}, { intent });
      assert.equal(result.ok, false);
    }
    assert.equal((await bridge.showMcpAndRulesSyncMenu()).ok, false);
    assert.equal((await bridge.promptAndCreateWorktree({}, { repoRoot: os.tmpdir() })).ok, false);
    assert.equal((await bridge.openProjectSharedMemory({})).ok, false);
  }
  assert.equal(warnings.length, 14);
});

test("B2 M3: manual direct handoff deduplicates uncertain deliveries across all 6 directions without permanent locks", async t => {
  const { sendSideChatHandoff } = require("../../src/services/codexHandoff");
  const { resolveUncertainHandoff } = require("../../src/core/handoffRouting");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b2-m3-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b2-m3-proj-"));
  t.after(() => {
    fs.rmSync(baseHome, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  const vscode = { workspace: { isTrusted: true } };
  const directions = [
    ["antigravity", "codex"],
    ["antigravity", "claude"],
    ["codex", "antigravity"],
    ["codex", "claude"],
    ["claude", "antigravity"],
    ["claude", "codex"],
  ];

  for (const [src, dst] of directions) {
    const sends = [];
    let nextReply = () => ({ ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: `${dst}-target` });
    const registry = {
      get: (h) => ({
        findHandoffThread: (id) => (id === `${h}-target` ? { id, harness: h, projectPath: proj, title: `${h} target` } : null),
        listHandoffThreads: () => [{ id: `${h}-target`, harness: h, projectPath: proj, title: `${h} target` }],
      }),
      sendPrompt: async (harness, _v, _b, opts) => {
        sends.push({ harness, sessionId: opts.sessionId, prompt: opts.prompt });
        return nextReply(opts);
      },
    };
    const baseReq = {
      projectPath: proj,
      taskId: `task-${src}-${dst}`,
      sourceHarness: src,
      sourceSessionId: `${src}-src`,
      targetHarness: dst,
      targetSessionId: `${dst}-target`,
      mode: "continue",
      prompt: `Uncertain payload ${src}->${dst}`,
    };

    // 1) Uncertain delivery -> immediate identical repeat MUST NOT call sendPrompt a second time
    const first = await sendSideChatHandoff({ registry, vscode, bridge: {}, baseHome }, baseReq);
    assert.equal(first.ok, false);
    assert.equal(first.accepted, null);
    assert.equal(first.uncertain, true);
    assert.ok(first.actionId);
    const second = await sendSideChatHandoff({ registry, vscode, bridge: {}, baseHome }, baseReq);
    assert.equal(second.ok, false);
    assert.equal(second.code, "HANDOFF_UNCERTAIN_PENDING");
    assert.equal(second.duplicateBlocked, true);
    assert.equal(sends.length, 1, `${src}->${dst}: duplicate repeat after uncertain must not resend`);

    // 2) Different message on the SAME taskId continues normally
    nextReply = () => ({ ok: true, accepted: true, dispatched: true, sessionId: `${dst}-target` });
    const diffMsg = await sendSideChatHandoff(
      { registry, vscode, bridge: {}, baseHome },
      { ...baseReq, prompt: `Follow-up distinct message ${src}->${dst}` }
    );
    assert.equal(diffMsg.ok, true);
    assert.equal(sends.length, 2);

    // 3) Explicit human verification (confirmed_not_sent) unlocks retry cleanly
    const resolved = resolveUncertainHandoff({
      baseHome,
      projectPath: proj,
      targetHarness: dst,
      actionId: first.actionId,
      outcome: "confirmed_not_sent",
    });
    assert.equal(resolved.ok, true);
    const retried = await sendSideChatHandoff({ registry, vscode, bridge: {}, baseHome }, baseReq);
    assert.equal(retried.ok, true);
    assert.equal(sends.length, 3);

    // 4) Explicit refusal (dispatched=false, uncertain=false) can be retried immediately without unlock
    nextReply = () => ({ ok: false, accepted: false, dispatched: false, error: "busy" });
    const refused = await sendSideChatHandoff(
      { registry, vscode, bridge: {}, baseHome },
      { ...baseReq, prompt: `Refused payload ${src}->${dst}` }
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.accepted, false);
    nextReply = () => ({ ok: true, accepted: true, dispatched: true, sessionId: `${dst}-target` });
    const retryRefused = await sendSideChatHandoff(
      { registry, vscode, bridge: {}, baseHome },
      { ...baseReq, prompt: `Refused payload ${src}->${dst}` }
    );
    assert.equal(retryRefused.ok, true);
    assert.equal(sends.length, 5);
  }
});

test("B2-2 M3: pre-send receipt EIO, wrong-session receipt, >80 unresolved cap, corrupt ledger, no model bypass, and real interactive human resolution", async t => {
  const { sendSideChatHandoff, resolveUncertainHandoffInteractive } = require("../../src/services/codexHandoff");
  const { resolveHandoff, resolveUncertainHandoff, listUncertainHandoffs } = require("../../src/core/handoffRouting");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b22-m3-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b22-m3-proj-"));
  t.after(() => {
    fs.rmSync(baseHome, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  const threads = [
    { id: "codex-target", harness: "codex", projectPath: proj, title: "Main Target" },
    { id: "wrong-session", harness: "codex", projectPath: proj, title: "Wrong Session" },
  ];
  let sends = [];
  let nextReply = () => ({ ok: true, accepted: true, dispatched: true, sessionId: "codex-target" });
  const registry = {
    get: (h) => ({
      findHandoffThread: (id) => threads.find((x) => x.harness === h && x.id === id) || null,
      listHandoffThreads: () => threads.filter((x) => x.harness === h),
    }),
    sendPrompt: async (harness, _v, _b, opts) => {
      sends.push({ harness, sessionId: opts.sessionId, prompt: opts.prompt });
      return nextReply(opts);
    },
  };
  const baseVscode = { workspace: { isTrusted: true } };
  const baseReq = {
    projectPath: proj,
    taskId: "b22-task",
    sourceHarness: "antigravity",
    sourceSessionId: "agy-src",
    targetHarness: "codex",
    targetSessionId: "codex-target",
    mode: "continue",
  };

  // 1) Wrong-session response (dispatched=true, accepted=true, sessionId="wrong-session"): blocks duplicate resend AND does NOT bind wrong-session
  nextReply = () => ({ ok: true, accepted: true, dispatched: true, sessionId: "wrong-session" });
  const wrongFirst = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "wrong-target-prompt" });
  assert.equal(wrongFirst.ok, false);
  assert.equal(wrongFirst.accepted, false);
  assert.equal(wrongFirst.dispatched, true);
  assert.equal(wrongFirst.uncertain, true);
  assert.equal(sends.length, 1);
  // Passing confirmNotSent: true directly MUST NOT bypass the lock!
  const bypassAttempt = await sendSideChatHandoff(
    { registry, vscode: baseVscode, bridge: {}, baseHome },
    { ...baseReq, prompt: "wrong-target-prompt", confirmNotSent: true }
  );
  assert.equal(bypassAttempt.code, "HANDOFF_UNCERTAIN_PENDING");
  assert.equal(sends.length, 1, "model-supplied confirmNotSent=true must NEVER bypass uncertain lock");
  assert.throws(
    () => resolveHandoff({ baseHome, projectPath: proj, taskId: "b22-task", targetHarness: "codex", mode: "continue", sessions: threads }),
    /没有已绑定的目标会话/
  );

  // Real human confirmation via VS Code QuickPick: confirm sent & bind actual observed session ("wrong-session")
  const quickPickAnswers = [
    (items) => items.find((i) => i.outcome === "confirmed_sent"),
    (items) => items.find((i) => i.sessionId === "wrong-session"),
  ];
  const humanVscodeBind = {
    workspace: { isTrusted: true },
    window: {
      showQuickPick: async (items) => quickPickAnswers.shift()(items),
      showWarningMessage: async () => assert.fail("unexpected warning"),
    },
  };
  const boundRes = await resolveUncertainHandoffInteractive({
    vscode: humanVscodeBind,
    registry,
    baseHome,
    projectPath: proj,
    targetHarness: "codex",
    actionId: wrongFirst.actionId,
  });
  assert.equal(boundRes.ok, true);
  assert.equal(boundRes.outcome, "confirmed_sent");
  assert.equal(boundRes.sessionId, "wrong-session");
  assert.equal(
    resolveHandoff({ baseHome, projectPath: proj, taskId: "b22-task", targetHarness: "codex", mode: "continue", sessions: threads }).sessionId,
    "wrong-session"
  );

  // 2) Pre-send receipt EIO aborts BEFORE sendPrompt (0 sends); post-send EIO preserves pre-persisted lock
  const origRename = fs.renameSync;
  let failOnceOnReceipt = true;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (failOnceOnReceipt && String(dst).endsWith(".receipts.json")) {
      failOnceOnReceipt = false;
      const err = new Error("QA isolated pre-send EIO");
      err.code = "EIO";
      throw err;
    }
    return origRename(src, dst);
  });
  sends = [];
  nextReply = () => ({ ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: "codex-target" });
  const preEio = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "eio-prompt" });
  assert.equal(preEio.ok, false);
  assert.equal(preEio.dispatched, false);
  assert.equal(sends.length, 0, "pre-send receipt EIO must abort before calling sendPrompt");
  t.mock.restoreAll();

  // Post-send EIO after pre-send reservation succeeds: pre-persisted uncertain entry blocks duplicate resend!
  let renameCount = 0;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (String(dst).endsWith(".receipts.json")) {
      renameCount++;
      if (renameCount === 2) {
        const err = new Error("QA isolated post-send EIO");
        err.code = "EIO";
        throw err;
      }
    }
    return origRename(src, dst);
  });
  const postEio = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "post-eio-prompt" });
  t.mock.restoreAll();
  assert.equal(postEio.ok, false);
  assert.equal(postEio.uncertain, true);
  assert.match(postEio.warning || "", /QA isolated post-send EIO/);
  assert.equal(sends.length, 1);
  const repeatAfterPostEio = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "post-eio-prompt" });
  assert.equal(repeatAfterPostEio.code, "HANDOFF_UNCERTAIN_PENDING");
  assert.equal(sends.length, 1, "pre-persisted reservation must survive post-send EIO and block resend");

  // Real human confirmation: confirmed_not_sent (modal confirm required -> unlocks explicit retry; cancel keeps lock!)
  const cancelVscode = {
    workspace: { isTrusted: true },
    window: {
      showQuickPick: async (items) => items.find((i) => i.outcome === "confirmed_not_sent"),
      showWarningMessage: async () => undefined,
    },
  };
  const cancelledRes = await resolveUncertainHandoffInteractive({
    vscode: cancelVscode, registry, baseHome, projectPath: proj, targetHarness: "codex", actionId: postEio.actionId,
  });
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(listUncertainHandoffs({ baseHome, projectPath: proj, actionId: postEio.actionId }).length, 1);

  const unlockVscode = {
    workspace: { isTrusted: true },
    window: {
      showQuickPick: async (items) => items.find((i) => i.outcome === "confirmed_not_sent"),
      showWarningMessage: async (_msg, opts, btn) => { assert.equal(opts.modal, true); return btn; },
    },
  };
  const unlockedRes = await resolveUncertainHandoffInteractive({
    vscode: unlockVscode, registry, baseHome, projectPath: proj, targetHarness: "codex", actionId: postEio.actionId,
  });
  assert.equal(unlockedRes.ok, true);
  assert.equal(unlockedRes.outcome, "confirmed_not_sent");
  nextReply = () => ({ ok: true, accepted: true, dispatched: true, sessionId: "codex-target" });
  const retriedOk = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "post-eio-prompt" });
  assert.equal(retriedOk.ok, true);
  assert.equal(sends.length, 2);

  // 3) >80 unresolved uncertain records MUST NOT evict item #1
  sends = [];
  nextReply = () => ({ ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: "codex-target" });
  for (let i = 1; i <= 85; i++) {
    const r = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: `bulk-uncertain-${i}` });
    assert.equal(r.uncertain, true);
  }
  assert.equal(sends.length, 85);
  const retryFirst = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "bulk-uncertain-1" });
  assert.equal(retryFirst.code, "HANDOFF_UNCERTAIN_PENDING");
  assert.equal(sends.length, 85, "item #1 must NOT be evicted after 85 unresolved uncertain handoffs");

  // 4) Corrupted non-array .receipts.json is preserved on disk and blocks resend (fail closed!)
  const handoffDir = path.join(baseHome, ".multi-harness-hub", "handoffs");
  const receiptFile = fs.readdirSync(handoffDir).find((f) => f.endsWith(".receipts.json"));
  const receiptPath = path.join(handoffDir, receiptFile);
  fs.writeFileSync(receiptPath, '{"corrupted":true}\n', "utf8");
  const blockedCorrupt = await sendSideChatHandoff({ registry, vscode: baseVscode, bridge: {}, baseHome }, { ...baseReq, prompt: "bulk-uncertain-1" });
  assert.equal(blockedCorrupt.ok, false);
  assert.equal(blockedCorrupt.code, "HANDOFF_RECEIPT_STORE_CORRUPT");
  assert.equal(sends.length, 85, "corrupted receipt ledger must block resend without calling sendPrompt");
  assert.equal(fs.readFileSync(receiptPath, "utf8"), '{"corrupted":true}\n', "corrupted receipt ledger must be preserved untouched");
});

test("B2-3 M3 & BaseProvider: stale human confirmation cannot unlock newer attempt, mode=new Confirm sent binds across all 6 directions, and BaseProvider distinguishes detected-but-failed from not-installed", async t => {
  const { sendSideChatHandoff, resolveUncertainHandoffInteractive } = require("../../src/services/codexHandoff");
  const { resolveHandoff, resolveUncertainHandoff, listUncertainHandoffs } = require("../../src/core/handoffRouting");
  const { BaseProvider } = require("../../src/providers/baseProvider");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b23-m3-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b23-m3-proj-"));
  t.after(() => {
    fs.rmSync(baseHome, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  // 1) Stale verification dialog from attempt #1 cannot unlock or overwrite attempt #2 (both confirmed_not_sent and confirmed_sent)
  for (const staleOutcome of ["confirmed_not_sent", "confirmed_sent"]) {
    const sends = [];
    const threads = [
      { id: "codex-target", harness: "codex", projectPath: proj, title: "Main Target" },
      { id: "other-session", harness: "codex", projectPath: proj, title: "Other" },
    ];
    const registry = {
      get: () => ({
        findHandoffThread: (id) => threads.find((x) => x.id === id) || null,
        listHandoffThreads: () => threads,
      }),
      sendPrompt: async (_h, _v, _b, opts) => {
        sends.push(opts.prompt);
        return { ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: "codex-target" };
      },
    };
    const req = {
      projectPath: proj,
      taskId: `stale-task-${staleOutcome}`,
      sourceHarness: "antigravity",
      sourceSessionId: "agy-src",
      targetHarness: "codex",
      targetSessionId: "codex-target",
      mode: "continue",
      prompt: `Exact prompt for ${staleOutcome}`,
    };
    const attempt1 = await sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome }, req);
    assert.equal(attempt1.uncertain, true);
    assert.ok(attempt1.attemptId);
    assert.equal(sends.length, 1);

    // Dialog 1 opens on attempt #1 and pauses before final confirmation
    let releaseDialog1;
    const dialog1Paused = new Promise((resolve) => { releaseDialog1 = resolve; });
    const dialog1Vscode = {
      workspace: { isTrusted: true },
      window: {
        showQuickPick: async (items) => {
          if (items.some((i) => i.outcome === staleOutcome)) return items.find((i) => i.outcome === staleOutcome);
          await dialog1Paused;
          return items.find((i) => i.sessionId === "other-session");
        },
        showWarningMessage: async (_m, opts, btn) => {
          assert.equal(opts.modal, true);
          await dialog1Paused;
          return btn;
        },
      },
    };
    const dialog1Promise = resolveUncertainHandoffInteractive({
      vscode: dialog1Vscode, registry, baseHome, projectPath: proj, targetHarness: "codex", actionId: attempt1.actionId,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Dialog 2 confirms NOT sent on attempt #1 and unlocks retry
    const dialog2Res = await resolveUncertainHandoffInteractive({
      vscode: {
        workspace: { isTrusted: true },
        window: {
          showQuickPick: async (items) => items.find((i) => i.outcome === "confirmed_not_sent"),
          showWarningMessage: async (_m, _o, btn) => btn,
        },
      },
      registry, baseHome, projectPath: proj, targetHarness: "codex", actionId: attempt1.actionId,
    });
    assert.equal(dialog2Res.ok, true);

    // Attempt #2 runs and ALSO returns uncertain (new attemptId!)
    const attempt2 = await sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome }, req);
    assert.equal(attempt2.uncertain, true);
    assert.ok(attempt2.attemptId && attempt2.attemptId !== attempt1.attemptId);
    assert.equal(sends.length, 2);

    // Now stale Dialog 1 finishes -> MUST be rejected as stale, leaving attempt #2 lock intact!
    releaseDialog1();
    const dialog1Res = await dialog1Promise;
    assert.equal(dialog1Res.ok, false);
    assert.equal(dialog1Res.resolved, false);
    assert.equal(dialog1Res.stale, true);
    assert.equal(dialog1Res.code, "HANDOFF_ATTEMPT_STALE");
    assert.equal(listUncertainHandoffs({ baseHome, projectPath: proj, actionId: attempt2.actionId })[0]?.attemptId, attempt2.attemptId);

    // A 3rd attempt MUST still be blocked (no 3rd send!)
    const third = await sendSideChatHandoff({ registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome }, req);
    assert.equal(third.code, "HANDOFF_UNCERTAIN_PENDING");
    assert.equal(sends.length, 2, `${staleOutcome}: stale dialog must NEVER permit a 3rd send`);
  }

  // 2) mode=new + uncertain with real sessionId -> human Confirm sent binds cleanly across all 6 directions without HANDOFF_INVALID!
  const directions = [
    ["antigravity", "codex"],
    ["antigravity", "claude"],
    ["codex", "antigravity"],
    ["codex", "claude"],
    ["claude", "antigravity"],
    ["claude", "codex"],
  ];
  for (const [src, dst] of directions) {
    const targetId = `${dst}-new-created`;
    const threads = [{ id: targetId, harness: dst, projectPath: proj, title: `${dst} New Thread` }];
    let sendCount = 0;
    const registry = {
      get: (h) => ({
        findHandoffThread: (id) => threads.find((x) => x.harness === h && x.id === id) || null,
        listHandoffThreads: () => threads.filter((x) => x.harness === h),
      }),
      sendPrompt: async () => {
        sendCount++;
        return { ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: targetId };
      },
    };
    const taskId = `new-confirm-${src}-${dst}`;
    const first = await sendSideChatHandoff(
      { registry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome },
      { projectPath: proj, taskId, sourceHarness: src, sourceSessionId: `${src}-s`, targetHarness: dst, mode: "new", prompt: `Create new ${src}->${dst}` }
    );
    assert.equal(first.uncertain, true);
    assert.equal(sendCount, 1);

    const picks = [
      (items) => items.find((i) => i.outcome === "confirmed_sent"),
      (items) => items.find((i) => i.sessionId === targetId),
    ];
    const confirmed = await resolveUncertainHandoffInteractive({
      vscode: {
        workspace: { isTrusted: true },
        window: { showQuickPick: async (items) => picks.shift()(items) },
      },
      registry, baseHome, projectPath: proj, targetHarness: dst, actionId: first.actionId,
    });
    assert.equal(confirmed.ok, true, `${src}->${dst}: mode=new Confirm sent must succeed without HANDOFF_INVALID`);
    assert.equal(confirmed.sessionId, targetId);
    assert.equal(sendCount, 1, "human confirmation must only record binding without resending");
    assert.equal(
      resolveHandoff({ baseHome, projectPath: proj, taskId, targetHarness: dst, mode: "continue", sessions: threads }).sessionId,
      targetId
    );
  }
  // Normal active mode=new + targetSessionId conflict validation stays enforced
  assert.throws(
    () => resolveHandoff({ baseHome, projectPath: proj, targetHarness: "codex", mode: "new", targetSessionId: "codex-target" }),
    (err) => err.code === "HANDOFF_INVALID"
  );

  // 3) BaseProvider.launch distinguishes detected-but-failed-to-open from not-installed
  class StubProvider extends BaseProvider {
    constructor(hasExt) {
      super({ id: "codex", name: "Codex", extensionId: "openai.chatgpt", cliCommands: [], desktopAppPaths: [] });
      this._hasExt = hasExt;
    }
    resolveCliBinary() { return ""; }
    async launchInExtension() { return false; }
  }
  const detectedRes = await new StubProvider(true).launch(
    { extensions: { getExtension: () => ({ id: "openai.chatgpt" }) } },
    {},
    { mode: "auto" }
  );
  assert.equal(detectedRes.ok, false);
  assert.match(detectedRes.error, /Detected Codex \(VS Code extension\), but could not open/i);
  assert.doesNotMatch(detectedRes.error, /No Codex .* detected/i);

  const missingRes = await new StubProvider(false).launch(
    { extensions: { getExtension: () => undefined } },
    {},
    { mode: "auto" }
  );
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.error, "No Codex VS Code extension, CLI, or Desktop app detected");

  // 4) MH-CONVERGE-01: mode=new auto-generated taskId deduplicates returned-id retry, blocks in-flight unlock, and isolates legacy attemptIds
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  let autoSends = 0;
  let holdSend = null;
  const convProj = path.join(baseHome, "proj-converge-handoff");
  fs.mkdirSync(convProj, { recursive: true });
  const convRegistry = new ProviderRegistry(
    [
      {
        id: "codex",
        findHandoffThread: (id) => (id === "codex-new-1" ? { id, harness: "codex", projectPath: convProj } : null),
        sendPrompt: async () => {
          autoSends++;
          if (holdSend) await holdSend;
          return { ok: false, accepted: null, dispatched: true, uncertain: true, sessionId: "codex-new-1" };
        },
      },
    ],
    { baseHome }
  );
  const firstUncertain = await sendSideChatHandoff(
    { registry: convRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome },
    { projectPath: convProj, targetHarness: "codex", mode: "new", prompt: "auto-id-test" }
  );
  assert.equal(firstUncertain.uncertain, true);
  assert.ok(firstUncertain.taskId && firstUncertain.attemptId);
  const retryWithReturnedId = await sendSideChatHandoff(
    { registry: convRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome },
    { projectPath: convProj, targetHarness: "codex", mode: "new", taskId: firstUncertain.taskId, prompt: "auto-id-test" }
  );
  assert.equal(retryWithReturnedId.duplicateBlocked, true);
  assert.equal(retryWithReturnedId.taskId, firstUncertain.taskId);
  assert.equal(retryWithReturnedId.attemptId, firstUncertain.attemptId);
  assert.equal(autoSends, 1);

  const confirmSent = resolveUncertainHandoff({
    baseHome,
    projectPath: convProj,
    targetHarness: "codex",
    actionId: firstUncertain.actionId,
    attemptId: firstUncertain.attemptId,
    requireAttemptId: true,
    outcome: "confirmed_sent",
    sessionId: "codex-new-1",
  });
  assert.equal(confirmSent.ok, true);
  assert.equal(
    resolveHandoff({
      baseHome,
      projectPath: convProj,
      taskId: firstUncertain.taskId,
      targetHarness: "codex",
      mode: "continue",
      sessions: [{ id: "codex-new-1", harness: "codex", projectPath: convProj }],
    }).sessionId,
    "codex-new-1"
  );

  // In-flight dispatch cannot be prematurely unlocked by resolveUncertainHandoff
  let releaseInFlight;
  holdSend = new Promise((r) => { releaseInFlight = r; });
  const inFlightPromise = sendSideChatHandoff(
    { registry: convRegistry, vscode: { workspace: { isTrusted: true } }, bridge: {}, baseHome },
    { projectPath: convProj, targetHarness: "codex", mode: "new", prompt: "inflight-lock-test" }
  );
  await new Promise((r) => setTimeout(r, 20));
  const liveRows = listUncertainHandoffs({ baseHome, projectPath: convProj, targetHarness: "codex", ensureAttemptIds: true });
  assert.equal(liveRows.length, 1);
  const earlyUnlock = resolveUncertainHandoff({
    baseHome,
    projectPath: convProj,
    targetHarness: "codex",
    actionId: liveRows[0].actionId,
    attemptId: liveRows[0].attemptId,
    requireAttemptId: true,
    outcome: "confirmed_not_sent",
  });
  assert.equal(earlyUnlock.ok, false);
  assert.equal(earlyUnlock.code, "HANDOFF_IN_FLIGHT");
  releaseInFlight();
  await inFlightPromise;
});
