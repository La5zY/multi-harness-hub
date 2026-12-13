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
