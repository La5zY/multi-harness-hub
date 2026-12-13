// 验证三家记忆的引文、去重、冲突和大文件读取
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildMergedMemory } = require("../../src/services/mergedMemoryFusion");
const { readMergedPage, isReadablePublicHistory } = require("../../src/services/mergedSessionHistory");
const { amendMemory, materializeMemory, memoryContext } = require("../../src/core/mergedMemory");

const stamp = "2026-12-12T16:00:00.000Z";
const prompt = message => ({ type: "event_msg", timestamp: stamp, payload: { type: "user_message", message } });
const meta = id => ({ type: "session_meta", payload: { id } });
const claude = (role, content) => ({ type: role, timestamp: stamp, message: { role, content } });
const antigravity = text => ({ type: "USER_INPUT", source: "USER", created_at: stamp, text });

function simulatedGroup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-merge-memory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (harness, id, entries) => {
    const filePath = path.join(dir, harness + "-" + id + ".jsonl");
    fs.writeFileSync(filePath, entries.map(row => JSON.stringify(row)).join("\r\n") + "\r\n");
    return { key: harness + ":" + id, id, harness, filePath };
  };
}

test("progress uses the final Codex reply and filters control data, tools and commentary", async t => {
  const write = simulatedGroup(t);
  const message = (text, phase) => ({ type: "response_item", timestamp: stamp,
    payload: { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] } });
  const { reports, items } = await buildMergedMemory([
    write("codex", "target", [meta("target"), prompt("hello")]),
    write("codex", "source", [
      meta("source"), message("Too old", "final_answer"),
      message("Fixed v2.4.2.\npassword: private\nNext step: restart\n<oai-mem-citation>private", "final_answer"),
      message("In progress", "commentary"), message("Internal", "analysis"),
      { ...message("Still working"), channel: "commentary" },
      { ...message("Working"), payload: { ...message("Working").payload, channel: "commentary" } },
    ]),
  ]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].key, "codex:source");
  assert.equal(reports[0].timestamp, stamp);
  assert.deepEqual(reports[0].ids.map(id => items.find(item => item.id === id).text), ["Fixed v2.4.2.", "restart"]);
});

test("three native formats share evidence without changing the source files", async t => {
  const write = simulatedGroup(t);
  const sources = [
    write("codex", "one", [
      meta("one"),
      prompt("要求：保留用户高亮。"),
      { type: "response_item", timestamp: stamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "要求：保留用户高亮。" }] } },
      prompt("任务：验收回归测试\n决定：开启图片预览"),
    ]),
    write("claude", "one", [
      claude("user", "要求：保留用户高亮\nDecision: Storage: SQLite"),
      claude("assistant", "Fact: This claim has not been checked."),
      claude("user", "I have a question."),
    ]),
    write("antigravity", "two", [
      antigravity("<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA><USER_REQUEST>保留用户高亮\n决策：关闭图片预览</USER_REQUEST>"),
      { type: "PLANNER_RESPONSE", content: "Suggestion: Storage: JSONL", created_at: stamp },
    ]),
  ];
  const before = sources.map(s => fs.readFileSync(s.filePath, "utf8"));
  const { items, warnings } = await buildMergedMemory(sources);
  assert.deepEqual(warnings, []);
  const shared = items.find(i => i.text.startsWith("保留用户高亮"));
  assert.equal(shared.kind, "requirement");
  assert.deepEqual(shared.refs.map(r => r.key), sources.map(s => s.key));
  assert.deepEqual(shared.refs[0], { key: "codex:one", role: "user", quote: "要求：保留用户高亮。", timestamp: stamp });
  assert.equal(items.find(i => i.text === "验收回归测试").kind, "task");
  assert.equal(items.find(i => i.text.includes("not been checked")).kind, "proposal");
  assert.equal(items.find(i => i.text.includes("question")).kind, "note");
  const conflicting = items.filter(i => i.conflictId);
  assert.equal(conflicting.length, 4);
  assert.equal(new Set(conflicting.map(i => i.conflictId)).size, 2);
  const reversed = await buildMergedMemory(sources.reverse());
  assert.equal(reversed.items.find(i => i.text.startsWith("保留用户高亮")).id, shared.id);
  assert.deepEqual(sources.reverse().map(s => fs.readFileSync(s.filePath, "utf8")), before);
  assert.equal(fs.readdirSync(path.dirname(sources[0].filePath)).length, 3);
});

test("ignores tool bodies in mixed messages, control metadata, intercepted credentials and attachment references", async t => {
  const write = simulatedGroup(t);
  const sources = [
    write("codex", "c", [
      meta("c"), prompt("token=hidden-key"), prompt("密钥：hidden-secret"), prompt("# AGENTS.md instructions\n<INSTRUCTIONS>hidden</INSTRUCTIONS>"),
      prompt("# Files mentioned by the user:\nhidden-file.pdf\n## My request:\n请保留原始会话"),
      { type: "response_item", payload: { type: "message", role: "assistant", content: [
        { type: "output_text", text: "Possible next step" }, { type: "output_text", text: "hidden", channel: "analysis" },
        { type: "file", filename: "hidden.pdf" },
      ] } },
      { type: "event_msg", payload: { type: "agent_message", phase: "analysis", message: "hidden" } },
      { type: "response_item", payload: { type: "function_call_output", output: "hidden" } },
      { ...prompt("hidden"), channel: "summary" },
    ]),
    write("claude", "cl", [
      claude("assistant", [{ type: "text", text: "Visible text" }, { type: "tool_use", name: "hidden", input: "hidden" }]),
      claude("user", [{ type: "tool_result", content: "hidden" }, { type: "text", text: "Are we ready?" }, { type: "image", filename: "hidden" }]),
      { ...claude("user", "hidden"), isMeta: true },
      { ...claude("user", "hidden"), sessionId: "foreign" },
    ]),
    write("antigravity", "ag", [
      { ...antigravity("User input"), media: [{ filename: "hidden" }] },
      { type: "PLANNER_RESPONSE", content: "Plain response", tool_calls: [{ name: "hidden", args: "hidden" }] },
      { type: "GENERIC", content: "hidden", tool_name: "hidden" },
    ]),
  ];
  const result = await buildMergedMemory(sources);
  assert.doesNotMatch(JSON.stringify(result), /hidden/i);
  assert.deepEqual(result.items.map(i => i.text).sort(),
    ["请保留原始会话", "Possible next step", "Visible text", "Are we ready?", "User input", "Plain response"].sort());
});

test("foreign or missing histories cannot populate another group, ordinary conversations have no fusion", async t => {
  const write = simulatedGroup(t);
  const valid = write("claude", "a", [claude("user", "hello")]);
  const wrong = write("codex", "b", [meta("not-b"), prompt("foreign")]);
  const absent = write("claude", "d", []);
  const { items, warnings } = await buildMergedMemory([wrong, valid, { ...absent, filePath: "" }]);
  assert.deepEqual(items.map(i => i.text), ["hello"]);
  assert.equal(warnings.length, 2);
  await assert.rejects(buildMergedMemory([valid]), /two conversations/);
  await assert.rejects(buildMergedMemory([valid, valid]), /Invalid/);
  await assert.rejects(buildMergedMemory([valid, { ...wrong, key: "claude:forged" }]), /Invalid/);
});

test("history, attachment previews and memory share record ownership and nested visibility checks", async t => {
  const write = simulatedGroup(t);
  const privateImage = { type: "image", channel: "summary", filename: "hidden.png", image_url: "data:image/png;base64,AAAA" };
  const sources = [
    write("codex", "c", [
      meta("c"), { ...prompt("hidden"), channel: "summary" }, { ...prompt("hidden"), sessionId: "other" },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [
        { type: "output_text", text: "visible codex" }, { type: "output_text", channel: "analysis", text: "hidden" }, privateImage,
      ] } },
      { ...prompt("visible event"), payload: { ...prompt("visible event").payload, images: [privateImage] } },
    ]),
    write("claude", "cl", [
      { ...claude("user", "hidden"), sessionId: "other" },
      claude("user", [{ type: "text", text: "visible claude" }, { type: "text", text: "hidden", phase: "summary" },
        { type: "tool_result", content: [privateImage, { type: "text", text: "hidden", channel: "analysis" }] }]),
    ]),
    write("antigravity", "ag", [
      { ...antigravity("hidden"), conversation_id: "other" },
      { ...antigravity("hidden"), sessionId: "ag", conversationId: "other" },
      { ...antigravity("visible ag"), conversation_id: "ag", media: [privateImage] },
    ]),
  ];
  const page = await readMergedPage(sources.map(s => ({ ...s, nativeId: s.id, id: s.key, end: fs.statSync(s.filePath).size })));
  const memory = await buildMergedMemory(sources);
  assert.doesNotMatch(JSON.stringify([page.items, memory]), /hidden|AAAA/);
  assert.equal(page.items.length, 4);
  assert.ok(page.items.every(i => !i.media));
  assert.deepEqual(memory.items.map(i => i.text).sort(), ["visible ag", "visible claude", "visible codex", "visible event"]);
  for (const item of memory.items) assert.ok(page.items.some(i => i.source === item.refs[0].key && i.body.includes(item.text)));
  const privateOnly = write("codex", "private", [meta("private"),
    { type: "response_item", payload: { type: "message", role: "user", content: [privateImage] } }]);
  assert.equal(await isReadablePublicHistory(privateOnly), false);
  const foreign = write("antigravity", "missing", [{ ...antigravity("hidden"), conversationId: "other" }]);
  assert.equal(await isReadablePublicHistory(foreign), false);
});

test("edited alternatives copy under their current topic, with fresh choices after edits and resets", async t => {
  const write = simulatedGroup(t);
  const { items: generated } = await buildMergedMemory([
    write("codex", "c", [meta("c"), prompt("决定：mode = alpha\n决定：region = east")]),
    write("claude", "cl", [claude("user", "决定：mode = beta\n决定：region = west")]),
  ]);
  const [alpha, beta, east] = ["alpha", "beta", "east"].map(name => generated.find(i => i.text.endsWith(name)));
  let entries = [];
  const items = () => materializeMemory(generated, entries);
  const apply = (type, item, text) => {
    entries = amendMemory(entries, items(), { type, id: item.id, kind: "requirement", text });
  };
  apply("choose", alpha);
  apply("choose", east);
  assert.doesNotMatch(memoryContext(items()), /beta|west/);
  apply("edit", beta, "必须保留备份");
  assert.match(memoryContext(items()), /\[requirement\] 必须保留备份/);
  assert.doesNotMatch(memoryContext(items()), /Unresolved|west/);
  apply("reset", beta);
  assert.match(memoryContext(items()), /Unresolved · decision\] mode = beta/);
  apply("choose", alpha);
  apply("edit", beta, "mode = gamma");
  const edited = items().find(i => i.id === beta.id);
  assert.notEqual(edited.conflictId, beta.conflictId);
  assert.match(memoryContext(items()), /Unresolved · requirement\] mode = gamma/);
  assert.doesNotMatch(memoryContext(items()), /west/);
  apply("choose", beta);
  assert.doesNotMatch(memoryContext(items()), /alpha|west/);
  apply("reset", beta);
  assert.match(memoryContext(items()), /Unresolved · decision\] mode = alpha/);
  assert.doesNotMatch(memoryContext(items()), /gamma|west/);
});

test("long and damaged history yields recent bounded excerpts, fresh appends and cancellable scans", async t => {
  const write = simulatedGroup(t);
  const big = write("codex", "a", [meta("a"), prompt("头部记录"), prompt("x".repeat(5 * 1024 * 1024)), prompt("最新消息")]);
  const other = write("claude", "b", Array.from({ length: 5000 }, (_, i) => claude("user", "Message " + i)));
  const sources = [big, other];
  const { items, warnings } = await buildMergedMemory(sources);
  assert.ok(items.some(i => i.text === "头部记录"));
  assert.ok(items.some(i => i.text === "最新消息"));
  assert.ok(items.some(i => i.text === "Message 4999"));
  assert.ok(items.length <= 192);
  assert.equal(warnings.length, 2);
  fs.appendFileSync(big.filePath, "not-json\n" + JSON.stringify(prompt("最新补充")) + "\n");
  assert.ok((await buildMergedMemory(sources)).items.some(i => i.text === "最新补充"));
  const controller = new AbortController();
  const pending = buildMergedMemory(sources, { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(buildMergedMemory(sources, { signal: controller.signal }), { name: "AbortError" });
});

test("new alternatives invalidate conflict choices and long shared prefixes do not collapse distinct evidence", async t => {
  const write = simulatedGroup(t);
  const prefix = "两个项目讨论的内容可能相似，最后一句提供了不同的建议，".repeat(30);
  const sources = [
    write("codex", "a", [meta("a"), prompt("Decision: Storage: SQLite\n" + prefix + "保留总开关")]),
    write("claude", "b", [claude("user", "Storage: Postgres\n" + prefix + "关闭总开关")]),
  ];
  const initial = await buildMergedMemory(sources);
  const notes = initial.items.filter(i => i.text.endsWith("…"));
  assert.equal(notes.length, 2);
  assert.notEqual(notes[0].id, notes[1].id);
  const before = initial.items.filter(i => i.conflictId);
  assert.equal(before.length, 2);
  const reverse = await buildMergedMemory([...sources].reverse());
  assert.equal(reverse.items.find(i => i.conflictId).conflictId, before[0].conflictId);
  fs.appendFileSync(sources[0].filePath, JSON.stringify(prompt("Storage: JSONL")) + "\n");
  const after = (await buildMergedMemory(sources)).items.filter(i => i.conflictId);
  assert.equal(after.length, 3);
  assert.notEqual(after[0].conflictId, before[0].conflictId);
});

test("user labels outrank assistant proposals regardless of source order", async t => {
  const write = simulatedGroup(t);
  const sources = [
    write("claude", "a", [claude("assistant", "Fact: Enable preview")]),
    write("codex", "b", [meta("b"), prompt("Decision: Enable preview.")]),
    write("antigravity", "c", [{ type: "PLANNER_RESPONSE", content: "Proposal: Enable preview" }]),
  ];
  for (const order of [sources, [...sources].reverse()]) {
    const { items } = await buildMergedMemory(order);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "decision");
    assert.equal(items[0].refs.length, 3);
  }
});

test("mixed Chinese and English sentences yield independent decisions, tasks and attributed requirements", async t => {
  const write = simulatedGroup(t);
  const sources = [
    write("codex", "a", [
      meta("a"),
      prompt("决定：将读取逻辑合并。下一步：验证快速拖入。请确保文件不丢失。"),
      { type: "event_msg", payload: { type: "agent_message", message: "Suggested follow-up.\n<oai-mem-citation>hidden</oai-mem-citation>" } },
    ]),
    write("antigravity", "b", [
      antigravity("Task: Verify Node 24.0. Requirement: Support retries."),
      { ...antigravity("hidden"), conversation_id: "other" },
    ]),
  ];
  const { items } = await buildMergedMemory(sources);
  assert.equal(items.filter(i => i.kind === "task").length, 2);
  assert.equal(items.filter(i => i.kind === "decision").length, 1);
  assert.equal(items.filter(i => i.kind === "requirement").length, 2);
  assert.ok(items.some(i => i.text === "Verify Node 24.0."));
  assert.ok(items.some(i => i.text === "Suggested follow-up."));
  assert.doesNotMatch(JSON.stringify(items), /hidden/);
});
