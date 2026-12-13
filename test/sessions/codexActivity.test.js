// 验证 Codex 日志增量读取与工作状态更新
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const test = require("node:test");
const path = require("node:path");
const { CodexProvider } = require("../../src/providers/codexProvider");

test("Codex re-resolves relative edits when the same rollout is indexed for another directory", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-rollout-cwd-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "rollout.jsonl");
  const provider = new CodexProvider({ baseHome: home });
  t.after(() => provider.dispose());
  const project = path.resolve("/primary"), next = path.resolve("/second");
  const write = name => fs.appendFileSync(file, JSON.stringify({ type: "event_msg", payload: {
    type: "patch_apply_end", success: true, changes: { [name]: { type: "add" } },
  } }) + "\n");
  const edits = root => [...provider._indexRollout(file, root).edited];
  write("one.js");
  assert.deepEqual(edits(project), [path.join(project, "one.js")]);
  assert.deepEqual(edits(next), [path.join(next, "one.js")]);
  write("two.js");
  assert.deepEqual(edits(project), ["one.js", "two.js"].map(name => path.join(project, name)));
});

// Exercise the same incremental scanner for cold snapshots and appended lifecycle records.
test("Codex activity follows turn boundaries through long tool output and silent work", t => {
  t.mock.method(os, "uptime", () => 86400);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-codex-activity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rollout.jsonl");
  const provider = new CodexProvider();
  const write = (type, payload) => fs.appendFileSync(file, JSON.stringify({ type, payload }) + "\n");
  const event = type => write("event_msg", { type });
  const state = (minutesAgo = 0) =>
    provider._inspectRolloutActivity(file, Date.now() - minutesAgo * 60000);
  const output = () => write("response_item", { type: "function_call_output", output: "x".repeat(16384) });

  output();
  assert.equal(state(), "");
  event("task_started");
  output();
  assert.equal(state(7), "running");
  assert.equal(state(31), "");
  event("exec_approval_request");
  output();
  assert.equal(state(7), "needs_you");
  event("exec_approval_response");
  assert.equal(state(), "running");
  write("response_item", { type: "function_call", name: "request_user_input", call_id: "q" });
  write("response_item", { type: "function_call_output", call_id: "other" });
  assert.equal(state(), "needs_you");
  write("response_item", { type: "function_call_output", call_id: "q" });
  assert.equal(state(), "running");
  event("task_complete");
  event("exec_approval_response");
  output();
  assert.equal(state(), "");
  event("task_started");
  event("turn_aborted");
  output();
  assert.equal(new CodexProvider()._inspectRolloutActivity(file, Date.now()), "");
});

// 两个 Antigravity 日志根在摘要写入前也能正确识别结束或待输入。
test("Antigravity discovery reads actual desktop and CLI transcripts without inventing activity", t => {
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ag-activity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const p = new AntigravityProvider();
  p._rootDir = path.join(root, ".gemini", "antigravity");
  p._brainDir = path.join(p._rootDir, "brain");
  p._cliBrainDir = path.join(root, ".gemini", "antigravity-cli", "brain");
  p._annotationsDir = path.join(p._rootDir, "annotations");
  p._dbPath = path.join(p._rootDir, "missing.db");
  p._projectsDir = path.join(root, "projects");
  for (const [dir, id, calls] of [
    [p._brainDir, "done", []], [p._cliBrainDir, "waiting", [{ name: "ask_question" }]],
  ]) {
    const logs = path.join(dir, id, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "transcript.jsonl"),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: calls }) + "\n");
  }
  const sessions = p.readStorage({}).sessions;
  assert.equal(sessions.find(s => s.id === "done").activityState, "");
  assert.equal(sessions.find(s => s.id === "waiting").activityState, "needs_you");
  assert.equal(p._inspectLiveActivity("done", Date.now() - 5000, "RUNNING", 1).state, "");
});

// Claude 收尾后的队列、进度通知不应复活已完成的会话。
test("Claude completion wins over old queued work and progress, and running metadata expires", t => {
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-cl-activity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "claude.jsonl");
  const p = new ClaudeProvider();
  const write = data => fs.appendFileSync(file, JSON.stringify(data) + "\n");
  write({ type: "queue-operation", operation: "enqueue", content: "test" });
  write({ type: "assistant", message: { stop_reason: "end_turn" } });
  write({ type: "progress", data: {} });
  assert.equal(p._extractSessionMeta(file).activityState, "");
  write({ type: "user", sessionId: "foreign", message: { content: "foreign" } });
  write({ type: "user", isSidechain: true, message: { content: "side task" } });
  write({ type: "user", message: { content: [{ type: "text", text: "<task-notification>done</task-notification>" }] } });
  assert.equal(p._extractSessionMeta(file).activityState, "");
  write({ type: "user", message: { content: "next" } });
  assert.equal(p._extractSessionMeta(file).activityState, "running");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 100000);
  assert.equal(p._extractSessionMeta(file).activityState, "");
});

// 普通工具长时间执行与等待授权、等待用户回答分别展示，重启前遗留的事件不恢复。
test("Claude tool activity distinguishes execution, user questions, plan approval and permission requests", t => {
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-tool-activity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "session.jsonl");
  const p = new ClaudeProvider();
  const older = new Date(Date.now() - 7 * 60000).toISOString();
  const write = data => fs.appendFileSync(file, JSON.stringify({ timestamp: older, ...data }) + "\n");
  const runTool = name => write({ type: "assistant", message: {
    stop_reason: "tool_use", content: [{ type: "tool_use", name }],
  } });
  const state = () => p._extractSessionMeta(file).activityState;
  const uptime = t.mock.method(os, "uptime", () => 86400);
  for (const name of ["Bash", "Read"]) {
    runTool(name);
    assert.equal(state(), "running");
  }
  for (const name of ["AskUserQuestion", "ExitPlanMode"]) {
    runTool(name);
    assert.equal(state(), "needs_you");
  }
  runTool("Bash");
  write({ type: "control_request", request_id: "permission", request: { subtype: "can_use_tool" } });
  assert.equal(state(), "needs_you");
  write({ type: "control_response", response: { request_id: "permission" }, timestamp: new Date().toISOString() });
  assert.equal(state(), "running");
  runTool("Bash");
  uptime.mock.mockImplementation(() => 120);
  assert.equal(new ClaudeProvider()._extractSessionMeta(file).activityState, "");
  const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
  const agy = new AntigravityProvider();
  agy._brainDir = root;
  assert.equal(agy._inspectLiveActivity("before-boot", Date.parse(older), "RUNNING", 1).state, "");
});
