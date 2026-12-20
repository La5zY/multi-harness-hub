// 验证三家公开历史的路径、归属和消息可见性
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalizeHistoryEntry, resolvePublicHistoryPath: locate } = require("../../src/core/nativePublicHistory");
const claude = record => normalizeHistoryEntry({ harness: "claude" }, record);
const agy = record => normalizeHistoryEntry({ harness: "antigravity" }, record);
const { ClaudeProvider } = require("../../src/providers/claudeProvider");
const { AntigravityProvider } = require("../../src/providers/antigravityProvider");
const { recordPathRemap } = require("../../src/core/fileTreeSync");

function claudeRow(role, content, extra = {}) {
  return { type: role, message: { role, content }, timestamp: "2026-01-01T01:02:03Z", ...extra };
}

// 用迁移映射把日志里的普通项目路径指向测试临时目录，保留生产环境的临时文件过滤规则。
function outputFixture(t) {
  const baseHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mhh-output-")));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const project = path.join(baseHome, "project");
  const original = path.join(path.parse(baseHome).root, path.basename(baseHome), "project");
  fs.mkdirSync(project);
  recordPathRemap(original, project, baseHome);
  const file = name => {
    fs.writeFileSync(path.join(project, name), "existing");
    return path.join(original, name);
  };
  const append = (log, ...rows) => {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, rows.map(row => JSON.stringify(row) + "\n").join(""));
  };
  return { baseHome, project, file, append };
}

test("Antigravity pairs out-of-order tool steps and excludes failed or private writes", t => {
  const { baseHome, project, file, append } = outputFixture(t);
  const provider = new AntigravityProvider({ baseHome });
  t.after(() => provider.dispose());
  const log = path.join(provider._brainDir, "agy", ".system_generated", "logs", "transcript.jsonl");
  const write = name => ({ name: "write_file", args: { Path: file(name) } });
  const call = (...tool_calls) => ({ type: "PLANNER_RESPONSE", source: "MODEL", tool_calls });
  const result = (step_index, status) => ({ type: "GENERIC", step_index, status, source: "MODEL" });
  const outputs = () => provider._extractSessionFiles("agy", project).filter(f => f.kind === "edited").map(f => f.name).sort();
  append(log, call(write("legacy.md")), { ...call(write("failed.md")), status: "ERROR" },
    { ...call(write("internal.md")), source: "SYSTEM" }, call({ ...write("hidden.md"), channel: "analysis" }),
    { ...call({ name: "run_command", args: {} }, write("bad.md"), write("good.md"), write("cancel.md")), step_index: 10, status: "DONE" });
  assert.deepEqual(outputs(), ["legacy.md"]);
  append(log, result(13, "DONE"), result(11, "DONE"), result(12, "ERROR"), result(14, "CANCELLED"));
  assert.deepEqual(outputs(), ["good.md", "legacy.md"]);
  append(log, { ...call(write("ambiguous.md")), step_index: 20 },
    { ...call({ name: "read_file", args: { Path: file("reference.md") } }), step_index: 20 }, result(21, "DONE"),
    { ...call({ name: "run_command", args: {} }), step_index: 25 },
    { ...call(write("ambiguous2.md")), step_index: 25 }, result(26, "DONE"));
  assert.deepEqual(outputs(), ["good.md", "legacy.md"]);
});

test("Claude commits only successful tool IDs, retaining a prior output after a failed retry", t => {
  const { baseHome, project, file, append } = outputFixture(t);
  const provider = new ClaudeProvider({ baseHome });
  t.after(() => provider.dispose());
  const log = path.join(baseHome, "cl.jsonl");
  const write = (name, id) => ({ type: "tool_use", name: "Edit", id, input: { file_path: file(name) } });
  const result = (tool_use_id, is_error) => ({ type: "tool_result", tool_use_id, is_error });
  const outputs = () => provider._extractSessionFiles(log, "cl", project).filter(f => f.kind === "edited").map(f => f.name).sort();
  append(log, claudeRow("assistant", [write("internal.md")], { isMeta: true }),
    claudeRow("assistant", [write("unrelated.md")], { sessionId: "other" }),
    claudeRow("assistant", [write("legacy.md"), write("good.md", "a"), write("bad.md", "b"), write("cancel.md", "c")]));
  assert.deepEqual(outputs(), ["legacy.md"]);
  append(log, claudeRow("user", [result("b", true), result("a", false), { ...result("c"), status: "cancelled" }]),
    claudeRow("assistant", [write("good.md", "retry")]), claudeRow("user", [result("retry", true)]));
  assert.deepEqual(outputs(), ["good.md", "legacy.md"]);
});

test("Claude renders ordered public blocks while omitting thinking, metadata and private attachment bytes", () => {
  const entry = claude(claudeRow("assistant", [
    { type: "thinking", thinking: "hidden" }, { type: "redacted_thinking", data: "hidden" },
    { type: "text", text: "First." }, { type: "tool_use", name: "Read", input: { path: "app.js", token_secret: "hidden" } },
    { type: "text", text: "Last." },
  ]));
  assert.match(entry.body, /First\.[\s\S]*Tool call · Read[\s\S]*app.js[\s\S]*Last\./);
  assert.doesNotMatch(entry.body, /hidden/);
  const tool = claude(claudeRow("user", [{ type: "tool_result", content: [
    { type: "text", text: "read ok<system-reminder>hidden</system-reminder>" },
    { type: "image", source: { media_type: "image/png", data: "hidden" } },
  ] }]));
  assert.equal(tool.label, "Tool result");
  assert.equal(tool.body, "read ok\n[Native attachment] image/png");
  for (const flags of [{isMeta:true}, {isSidechain:true}, {isCompactSummary:true}, {origin:{kind:"task-notification"}}, {promptSource:"system"}]) {
    assert.equal(claude(claudeRow("user", "hidden", flags)), null);
  }
  assert.equal(claude(claudeRow("user", "<task-notification>hidden</task-notification>")), null);
  assert.equal(claude(claudeRow("assistant", [{ type: "thinking", text: "hidden" }])), null);
});

test("Antigravity uses explicit public content from native transcript and reports export truncation", () => {
  const user = agy({ type:"USER_INPUT", source:"USER_EXPLICIT",
    content:"<USER_REQUEST>prompt</USER_REQUEST><ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>",
    media:[{ mime_type:"image/png", uri:"data:image/png;base64,hidden" }] });
  assert.equal(user.body,"prompt\n\n[Native attachment] image/png");
  const response = agy({ type:"PLANNER_RESPONSE", source:"MODEL", content:"reply", thinking:"hidden",
    tool_calls:[{ name:"read_file", args:{ Path:"public" } }], truncated_fields:["content"] });
  assert.match(response.body,/reply[\s\S]*read_file[\s\S]*public[\s\S]*Truncated/);
  assert.doesNotMatch(response.body,/hidden/);
  assert.equal(agy({type:"USER_INPUT", content:"<CONTEXT_SUMMARY>hidden</CONTEXT_SUMMARY>"}),null);
  assert.equal(agy({type:"SYSTEM_MESSAGE",content:"hidden"}),null);
  assert.equal(agy({type:"GENERIC",content:"hidden"}),null);
});

test("native lookup checks exact ID, original file, duplicate buckets, and symlink escape", t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"mhh-native-history-")));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const put = (...parts) => {
    const f = path.join(home,...parts); fs.mkdirSync(path.dirname(f),{recursive:true});
    fs.writeFileSync(f,JSON.stringify(claudeRow("user","prompt"))+"\n"); return f;
  };
  const cl = {harness:"claude",id:"a"};
  const first = put(".claude","projects","bucket","a.jsonl");
  assert.equal(locate(cl,home),first);
  const cp = new ClaudeProvider();
  cp._projectsRoot = path.join(home,".claude","projects");
  assert.equal(cp.findHistoryThread("a").filePath,first);
  put(".claude","projects","bucket2","a.jsonl");
  assert.equal(locate(cl,home),"");
  assert.equal(locate({...cl,filePath:first},home),first);
  const ag = {harness:"antigravity",id:"a"};
  put(".gemini","antigravity","conversations","a.pb");
  assert.equal(locate(ag,home),"");
  const log = put(".gemini","antigravity-cli","brain","a",".system_generated","logs","transcript.jsonl");
  assert.equal(locate(ag,home),log);
  const ap = new AntigravityProvider();
  ap._rootDir = path.join(home,".gemini","antigravity");
  ap._annotationsDir = path.join(ap._rootDir,"annotations");
  ap._dbPath = path.join(ap._rootDir,"conversation_summaries.db");
  assert.equal(ap.findHistoryThread("a").filePath,log);
  fs.unlinkSync(log);
  fs.symlinkSync(first,log);
  assert.equal(locate(ag,home),"");
  assert.equal(locate({...ag,id:"../outside"},home),"");
});

test("public history normalization and monitor share the public message boundary for all three harnesses", t => {
  const { normalizeHistoryEntry, resolvePublicHistoryPath } = require("../../src/core/nativePublicHistory");
  const { buildLiveSessionOrchestration } = require("../../src/core/sessionMonitor");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-record-visibility-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const write = (file, records) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join("\n"));
  };
  const readPublicEntries = (src) => {
    const fp = resolvePublicHistoryPath(src, baseHome) || src.filePath;
    return fs.readFileSync(fp, "utf8").split("\n").filter(Boolean)
      .map(line => normalizeHistoryEntry(src, JSON.parse(line), { messagesOnly: true }))
      .filter(Boolean);
  };
  const conversation = { harness: "codex", id: "visible-test", filePath: path.join(baseHome, "rollout.jsonl") };
  const message = (role, content, extra) => ({ type: "response_item", payload: { type: "message", role, content, ...extra } });
  write(conversation.filePath, [
    message("user", "Question"), message("assistant", [
      { type: "output_text", text: "Visible answer" }, { type: "output_text", text: "Excluded", phase: "analysis" },
    ]),
    message("assistant", [{ type: "output_text", text: "Excluded" }], { channel: "analysis" }),
    { ...message("user", "Excluded"), channel: "summary" },
    { type: "event_msg", payload: { type: "agent_message", phase: "summary", message: "Excluded" } },
  ]);
  const codexEntries = readPublicEntries(conversation);
  assert.deepEqual(codexEntries.map(e => [e.label, e.body]), [["User", "Question"], ["Assistant", "Visible answer"]]);
  const monitor = buildLiveSessionOrchestration({ session: conversation, baseHome });
  assert.doesNotMatch(JSON.stringify(monitor.timeline), /Excluded/);
  assert.deepEqual(monitor.timeline.filter(item => item.kind === "agent_reply").map(item => item.text), ["Visible answer"]);

  const cl = { harness: "claude", id: "claude-visible-test", filePath: path.join(baseHome, "claude-visible-test.jsonl") };
  write(cl.filePath, [
    claudeRow("user", "Excluded", { sessionId: "other" }),
    claudeRow("user", "<task-notification>Excluded</task-notification>"),
    claudeRow("user", [{ type: "text", text: "Question" }, { type: "text", text: "Excluded", phase: "summary" }]),
    claudeRow("user", [{ type: "image", channel: "analysis" }]),
    claudeRow("assistant", [{ type: "text", text: "Reply" }, { type: "text", text: "Excluded", role: "developer" }]),
  ]);
  assert.deepEqual(readPublicEntries(cl).map(e => [e.label, e.body]), [["User", "Question"], ["Assistant", "Reply"]]);
  assert.doesNotMatch(JSON.stringify(buildLiveSessionOrchestration({ session: cl, baseHome }).timeline), /Excluded/);

  const session = { harness: "antigravity", id: "cli-visible-test" };
  write(path.join(baseHome, ".gemini", "antigravity-cli", "brain", session.id, ".system_generated", "logs", "transcript.jsonl"), [
    { type: "USER_INPUT", source: "USER_EXPLICIT", conversation_id: "other", content: "Excluded" },
    { type: "USER_INPUT", source: "SYSTEM", content: "Excluded" },
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Question</USER_REQUEST>" },
    { type: "GENERIC", tool_name: "write_file", args: { Path: "/Excluded.js" }, channel: "analysis" },
    { type: "PLANNER_RESPONSE", source: "MODEL", content: "CLI reply", tool_calls: [
      { name: "update_focus", args: { focus: "Excluded" }, phase: "summary" },
    ] },
  ]);
  assert.deepEqual(readPublicEntries(session).map(e => [e.label, e.body]), [["User", "Question"], ["Assistant", "CLI reply"]]);
  assert.deepEqual(buildLiveSessionOrchestration({ session, baseHome }).timeline.map(t => t.text), ["Question", "CLI reply"]);
});

test("Codex monitor selects children by their structured native parent ID before limiting results", t => {
  const { buildLiveSessionOrchestration } = require("../../src/core/sessionMonitor");
  const { DatabaseSync } = require("node:sqlite");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-subagent-family-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const dir = path.join(baseHome, ".codex");
  fs.mkdirSync(dir);
  const db = new DatabaseSync(path.join(dir, "state_5.sqlite"));
  try {
    db.exec("CREATE TABLE threads(id TEXT,name TEXT,title TEXT,first_user_message TEXT,source TEXT,rollout_path TEXT,created_at INTEGER,updated_at_ms INTEGER,updated_at INTEGER,archived INTEGER)");
    const add = db.prepare("INSERT INTO threads(id,source,updated_at_ms,archived) VALUES (?,?,?,0)");
    for (let i = 0; i < 9; i++) add.run("unrelated-" + i, JSON.stringify({ tag: "parent" }), i);
    add.run("ordinary", "vscode", 9);
    add.run("child", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "parent", agent_role: "reviewer" } } }), 10);
  } finally { db.close(); }
  const monitor = buildLiveSessionOrchestration({ session: { harness: "codex", id: "parent" }, baseHome });
  assert.deepEqual(monitor.subagents.map(s => s.id), ["sub:cx:child"]);
});
