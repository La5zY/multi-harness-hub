// 验证不同项目的记忆互不覆盖
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { projectBucketForRoot } = require("../../src/core/projectFolderStore");
const { getProjectTaskBoard, upsertProjectTask } = require("../../src/core/studioArtifacts");
const { syncProjectSharedMemory, recordProjectCoordinationEvent, buildCollaborativeActionPayload } =
  require("../../src/core/projectMemory");

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-memory-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("anonymous legacy tasks stay separate from workspace before and after an older ownership marker", t => {
  for (const marked of [false, true]) {
    const baseHome = temporaryHome(t);
    const old = path.join(baseHome, ".multi-harness-hub", "project-memory", "project-c0c06434");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "SHARED_MEMORY.md"),
      "# Project Shared Memory · Workspace Project\n> Scope: Workspace Project\n");
    if (marked) fs.writeFileSync(path.join(old, ".hub-project-owner-v2.json"), '{"owner":"virtual:workspace"}');
    fs.writeFileSync(path.join(old, "tasks.json"), '{"tasks":[{"id":"anonymous"}]}');

    const named = { projectName: "workspace", baseHome };
    assert.deepEqual(getProjectTaskBoard(named).tasks, []);
    upsertProjectTask({ ...named, task: { id: "named" } });
    assert.equal(projectBucketForRoot("", "", baseHome).dir, old);
    assert.deepEqual(getProjectTaskBoard({ baseHome }).tasks.map(row => row.id), ["anonymous"]);
    assert.deepEqual(getProjectTaskBoard(named).tasks.map(row => row.id), ["named"]);
  }
});

test("anonymous memory preserves existing full-length paths and reads its own ledger, tasks and artifacts", t => {
  const baseHome = temporaryHome(t);
  const digest = crypto.createHash("sha256").update("virtual:workspace").digest("hex");
  assert.equal(path.basename(projectBucketForRoot("", "", baseHome).dir), "project-" + digest);
  assert.equal(path.basename(projectBucketForRoot("", "workspace", baseHome).dir), "workspace-" + digest);
  const scopes = [["", "anonymous"], ["Workspace Project", "named"]];
  for (const [projectName, tag] of scopes) {
    const scope = { baseHome, projectName };
    upsertProjectTask({ ...scope, task: { id: tag, title: tag + "-task" } });
    recordProjectCoordinationEvent("", { targetLabel: tag + "-handoff" }, scope);
    const { studioDir } = projectBucketForRoot("", projectName, baseHome);
    fs.mkdirSync(studioDir, { recursive: true });
    fs.writeFileSync(path.join(studioDir, "doc.json"), JSON.stringify({ id: "doc", kind: "doc", title: tag + "-doc" }));
  }
  for (const [projectName, tag] of scopes) {
    const { memoryFile } = syncProjectSharedMemory({ baseHome, projectName });
    const md = fs.readFileSync(memoryFile, "utf8");
    for (const [, other] of scopes) for (const type of ["task", "handoff", "doc"]) {
      assert.equal(md.includes(other + "-" + type), tag === other);
    }
  }
});

test("pinned Markdown examples preserve later notes in the shared file and collaboration prompt", async t => {
  const baseHome = temporaryHome(t);
  const projectPath = path.join(baseHome, "site");
  fs.mkdirSync(projectPath);
  const scope = { projectPath, baseHome };
  const marker = "<!-- HUB:AUTO-SYNC:START -->";
  const example = [
    "Use `<!--` and `" + marker + "` literally.",
    "```html", marker, "<!-- example -->", "```",
    "~~~html", marker, "~~~~",
  ].join("\n");
  syncProjectSharedMemory({ ...scope, appendPinnedNote: example });
  const note = "Keep deployments manual.";
  const saved = syncProjectSharedMemory({ ...scope, appendPinnedNote: note + " <!-- private -->" });
  assert.equal(syncProjectSharedMemory(scope).pinnedNotes, saved.pinnedNotes);
  const { prompt } = await buildCollaborativeActionPayload(scope);
  for (const text of [saved.pinnedNotes, prompt]) {
    assert.ok(text.includes(example));
    assert.ok(text.includes(note));
    assert.doesNotMatch(text, /private|Add permanent cross-agent/);
  }
  const markdown = fs.readFileSync(saved.memoryFile, "utf8");
  assert.ok(markdown.includes(example));
  assert.ok(markdown.includes(note + " <!-- private -->"));
  assert.equal(markdown.split("## Consolidated Project Rules").length, 2);
});

test("a still-open code fence does not copy the generated sections into pinned notes on each refresh", t => {
  const baseHome = temporaryHome(t);
  const note = "Example\n```html\n<!-- HUB:AUTO-SYNC:START -->\nMore notes";
  const { memoryFile } = syncProjectSharedMemory({ baseHome, appendPinnedNote: note });
  for (let i = 0; i < 2; i++) {
    assert.equal(syncProjectSharedMemory({ baseHome }).pinnedNotes, "- " + note);
  }
  assert.equal(fs.readFileSync(memoryFile, "utf8").split("## Consolidated Project Rules").length, 2);
});

test("both MCP memory operations keep named projects separate from folders with the same name", async t => {
  const home = temporaryHome(t);
  const root = path.join(home, "repo");
  fs.mkdirSync(root);
  const before = process.env.MHH_HOME;
  process.env.MHH_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = before;
  });
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const rows = [
    ["folder record", "B", root], ["virtual record", "B", ""], ["other case", "b", ""],
  ].map(([title, projectName, projectPath], index) => ({
    title, projectName, projectPath, id: "thread" + index, harness: "codex", belongsToRealProject: true,
  }));
  t.mock.method(ProviderRegistry.prototype, "loadAll", () => ({ sessions: rows }));
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  for (const operation of ["hub_write_project_memory", "hub_read_project_memory"]) {
    const result = await executeMcpTool(operation, { projectName: "B" });
    assert.equal(result.ok, true);
    const body = fs.readFileSync(result.memoryFile, "utf8");
    assert.match(body, /virtual record/);
    assert.doesNotMatch(body, /folder record|other case/);
  }
  const folder = await executeMcpTool("hub_read_project_memory", { projectPath: root });
  assert.match(folder.markdown, /folder record/);
  assert.doesNotMatch(folder.markdown, /virtual record|other case/);
});
