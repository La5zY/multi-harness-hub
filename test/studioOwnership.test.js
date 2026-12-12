"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const studio = require("../src/core/studioArtifacts");

// 两个独立工程只在临时目录内存放原生 Studio 文件。
function setup(t) {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-studio-ownership-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  function project(name) {
    const projectPath = path.join(baseHome, name);
    fs.mkdirSync(projectPath);
    return { baseHome, projectPath };
  }
  return { owner: project("owner"), other: project("other") };
}

test("Studio edits, exports and LAN shares respect project ownership, while ID-only lookups still work", t => {
  const { owner, other } = setup(t);
  const deck = studio.createDeck({ ...owner, title: "Deck" });
  const canvas = studio.createCanvas({ ...owner, title: "Canvas" });
  const doc = studio.createRichDoc({ ...owner, title: "Document" });
  const out = path.join(other.projectPath, "outside.html");
  for (const [operation, artifact, parameters] of [
    [studio.updateDeckSlide, deck, { title: "Unexpected" }],
    [studio.addDeckSlide, deck, {}],
    [studio.reorderDeckSlides, deck, {}],
    [studio.deleteDeckSlide, deck, {}],
    [studio.exportDeckStandaloneHtml, deck, { outputPath: out }],
    [studio.upsertCanvasNode, canvas, { node: { title: "Unexpected" } }],
    [studio.deleteCanvasNode, canvas, {}],
    [studio.renderCanvasPrototype, canvas, { title: "Unexpected" }],
    [studio.patchDocSection, doc, { title: "Unexpected" }],
    [studio.appendDocSection, doc, { heading: "Unexpected" }],
  ]) {
    const result = operation({ ...other, ...parameters, artifactId: artifact.id });
    assert.equal(result.ok, false, operation.name);
    assert.match(result.error, /not found/i, operation.name);
  }
  assert.equal(fs.existsSync(out), false);
  assert.equal(studio.getStudioArtifact({ baseHome: owner.baseHome, artifactId: deck.id }).title, "Deck");
  assert.equal(studio.updateDeckSlide({ baseHome: owner.baseHome, artifactId: deck.id, title: "Renamed" }).ok, true);

  // 对单项分享走公开 MCP 分发入口。找不到所属交付物时在连接房间前返回。
  const server = require.resolve("../src/mcp/hubMcpServer");
  const checkShare = [
    "const { executeMcpTool } = require(process.argv[1]);",
    "executeMcpTool('hub_room_share_artifact', { projectPath: process.argv[2], artifactId: process.argv[3] })",
    ".then(result => process.stdout.write(JSON.stringify(result)));",
  ].join("\n");
  const result = JSON.parse(execFileSync(process.execPath, ["-e", checkShare, server, other.projectPath, deck.id], {
    encoding: "utf8", env: { ...process.env, HOME: owner.baseHome, USERPROFILE: owner.baseHome, MHH_HOME: owner.baseHome },
  }));
  assert.equal(result.ok, false);
  assert.match(result.error, /not found in the active project/);
});

test("canvas metadata and CSS updates preserve omitted fields, explicit empty values clear them", t => {
  const { owner } = setup(t);
  const html = "<p>Original prototype</p>";
  const css = "p { color: green; }";
  const canvas = studio.createCanvas({ ...owner, title: "Preview", prototypeHtml: html, prototypeCss: css });
  const edit = patch => studio.renderCanvasPrototype({ ...owner, artifactId: canvas.id, ...patch }).canvas;
  const renamed = edit({ title: "New title" });
  assert.equal(renamed.prototypeHtml, html);
  assert.equal(renamed.prototypeCss, css);
  const changed = edit({ prototypeCss: "p { color: red; }" });
  assert.equal(changed.prototypeHtml, html);
  assert.match(changed.prototypeCss, /red/);
  const cleared = edit({ prototypeCss: "", prototypeHtml: "" });
  assert.equal(cleared.prototypeHtml, "");
  assert.equal(cleared.prototypeCss, "");
  assert.equal(studio.getStudioArtifact({ ...owner, artifactId: canvas.id }).title, "New title");
});

test("parallel processes keep both edits and the matching document, canvas and deck exports", async t => {
  const { owner } = setup(t);
  const output = extension => path.join(owner.projectPath, "shared." + extension);
  const doc = studio.createRichDoc({ ...owner, title: "Draft", outputPath: output("md") });
  const canvas = studio.createCanvas({ ...owner, title: "Canvas", outputPath: output("html") });
  const deck = studio.createDeck({ ...owner, title: "Deck", slides: [{ id: "base", title: "First" }] });
  const jobs = [
    { file: doc.exportPath.replace(/\.md$/, ".json"), id: doc.id, actions: [
      ["appendDocSection", { heading: "Concurrent first" }], ["appendDocSection", { heading: "Concurrent second" }],
    ] },
    { file: canvas.exportPath.replace(/\.html$/, ".json"), id: canvas.id, actions: [
      ["renderCanvasPrototype", { title: "Concurrent canvas" }], ["renderCanvasPrototype", { prototypeHtml: "Concurrent prototype" }],
    ] },
    { file: deck.exportPath.replace(/\.html$/, ".json"), id: deck.id, actions: [
      ["addDeckSlide", { slide: { id: "added", title: "Concurrent slide" } }], ["updateDeckSlide", { title: "Concurrent deck" }],
    ] },
  ];
  // 第一进程读完原记录时暂停，第二进程尝试获取同一元数据锁后放行，稳定覆盖读改写的竞争窗口。
  const worker = `
    const fs = require("node:fs");
    const studio = require(process.argv[1]);
    const { owner, jobs, index } = JSON.parse(process.argv[2]);
    const read = fs.readFileSync, open = fs.openSync;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    function waitFor(file) {
      const until = Date.now() + 6000;
      while (!fs.existsSync(file)) {
        if (Date.now() > until) throw Error("Timed out waiting for " + file);
        Atomics.wait(wait, 0, 0, 5);
      }
    }
    for (const job of jobs) {
      const readMark = job.file + ".read", lockMark = job.file + ".attempt";
      if (index === 0) {
        fs.readFileSync = function(file, ...args) {
          const data = read.call(fs, file, ...args);
          if (file === job.file) {
            fs.writeFileSync(readMark, "");
            waitFor(lockMark);
          }
          return data;
        };
      } else {
        waitFor(readMark);
        fs.openSync = function(file, ...args) {
          if (file === job.file + ".mhh.lock") fs.writeFileSync(lockMark, "");
          return open.call(fs, file, ...args);
        };
      }
      const [method, patch] = job.actions[index];
      const result = studio[method]({ ...owner, artifactId: job.id, ...patch });
      if (!result.ok) throw Error(result.error);
      fs.readFileSync = read;
      fs.openSync = open;
    }`;
  const execFile = require("node:util").promisify(require("node:child_process").execFile);
  const workers = [0, 1].map(index => execFile(process.execPath, ["-e", worker,
    require.resolve("../src/core/studioArtifacts"), JSON.stringify({ owner, jobs, index })], { timeout: 20000 }));
  const finished = await Promise.allSettled(workers);
  for (const outcome of finished) if (outcome.status === "rejected") throw outcome.reason;

  for (const [artifact, words] of [
    [doc, ["Concurrent first", "Concurrent second"]],
    [canvas, ["Concurrent canvas", "Concurrent prototype"]],
    [deck, ["Concurrent slide", "Concurrent deck"]],
  ]) {
    const current = studio.getStudioArtifact({ ...owner, artifactId: artifact.id });
    const rendered = fs.readFileSync(current.exportPath, "utf8");
    for (const word of words) {
      assert.ok(JSON.stringify(current).includes(word), word);
      assert.ok(rendered.includes(word), word);
    }
    if (current.workspaceOutputPath) assert.equal(fs.readFileSync(current.workspaceOutputPath,"utf8"), rendered);
  }
});

test("ID-only edits and deletion of a named virtual project keep the original artifact location", t => {
  const { owner } = setup(t);
  const scoped = { baseHome: owner.baseHome, projectName: "Named project" };
  const doc = studio.createRichDoc({ ...scoped, title: "Named original" });
  const byId = { baseHome: owner.baseHome, artifactId: doc.id };
  const update = studio.patchDocSection({ ...byId, title: "Edited by ID" });
  assert.ok(update.ok);
  assert.equal(update.doc.exportPath, doc.exportPath);
  assert.equal(studio.getStudioArtifact({ ...scoped, artifactId: doc.id }).title, "Edited by ID");
  assert.equal(studio.deleteStudioArtifact(byId).ok, true);
  assert.equal(studio.getStudioArtifact(byId), null);
  assert.equal(fs.existsSync(doc.exportPath), false);
});

// 模拟 2.1.0 已把记忆目录随项目一起移动，但制品 JSON 内仍保留旧路径。
test("moved documents, canvases and decks never write through a reused project path", async t => {
  const { owner, other } = setup(t);
  const { registerCustomProject, moveProjectIntoFolder } = require("../src/core/projectMemory");
  const { baseHome, projectPath } = owner;
  for (const root of [owner, other]) assert.ok(registerCustomProject(root).ok);
  const oldOutput = path.join(projectPath, "docs", "proposal.md");
  const external = path.join(baseHome, "owner-exports", "external.html");
  const doc = studio.createRichDoc({ ...owner, markdown: "Original", outputPath: oldOutput });
  const canvas = studio.createCanvas({ ...owner, title: "Shared", outputPath: external });
  const deck = studio.createDeck({ ...owner, title: "Slides" });
  const moved = await moveProjectIntoFolder({ ...owner, targetProjectRoot: other.projectPath, targetDir: other.projectPath });
  assert.equal(moved.ok, true, moved.error);
  const current = { baseHome, projectPath: moved.newPath };
  const expected = path.join(current.projectPath, "docs", "proposal.md");
  fs.mkdirSync(path.dirname(oldOutput), { recursive: true });
  fs.writeFileSync(oldOutput, "Unrelated project");
  assert.ok(registerCustomProject(owner).ok);
  const displaced = studio.createRichDoc({ ...owner, title: "Unrelated doc", artifactId: doc.id });
  const list = studio.listStudioArtifacts(current);
  assert.equal(list.length, 3);
  for (const item of list) {
    assert.equal(item.projectPath, current.projectPath);
    assert.equal(new URL(item.mentionUri).searchParams.get("project"), current.projectPath);
    assert.ok(fs.existsSync(item.exportPath));
  }
  const byId = { baseHome, artifactId: doc.id };
  assert.equal(studio.getStudioArtifact(byId), null, "duplicate IDs require a project");
  const named = { ...current, artifactId: doc.id };
  assert.equal(studio.getStudioArtifact(named).workspaceOutputPath, expected);
  const patched = studio.patchDocSection({ ...named, heading: "Overview", content: "New content" });
  assert.ok(patched.ok);
  assert.match(fs.readFileSync(expected, "utf8"), /New content/);
  assert.equal(fs.readFileSync(oldOutput, "utf8"), "Unrelated project");
  assert.equal(studio.getStudioArtifact({ ...owner, artifactId: doc.id }).title, displaced.title);
  const updated = studio.renderCanvasPrototype({ baseHome, artifactId: canvas.id, title: "Updated" });
  assert.equal(updated.canvas.projectPath, current.projectPath);
  assert.equal(updated.canvas.workspaceOutputPath, external);
  assert.match(fs.readFileSync(external, "utf8"), /Updated/);
  const exported = studio.exportDeckStandaloneHtml({ baseHome, artifactId: deck.id });
  assert.equal(exported.outputPath, list.find(item => item.id === deck.id).exportPath);
  assert.equal(fs.existsSync(deck.exportPath), false);
});

test("an ID-only edit follows repeated moves and persists corrected paths without moving user files", t => {
  const { owner, other } = setup(t);
  const { registerCustomProject } = require("../src/core/projectMemory");
  const { recordPathRemap } = require("../src/core/fileTreeSync");
  assert.ok(registerCustomProject(owner).ok);
  const outputPath = path.join(owner.projectPath, "handout.md");
  const doc = studio.createRichDoc({ ...owner, markdown: "Original", outputPath });
  const byId = { baseHome: owner.baseHome, artifactId: doc.id };
  let current = owner.projectPath;
  for (const name of ["first", "second"]) {
    const next = path.join(other.projectPath, name);
    fs.renameSync(current, next);
    assert.ok(recordPathRemap(current, next, owner.baseHome));
    current = next;
  }
  fs.mkdirSync(owner.projectPath);
  fs.writeFileSync(outputPath, "Unrelated project");
  assert.ok(registerCustomProject(owner).ok);
  const updated = studio.appendDocSection({ ...byId, heading: "New header" });
  assert.ok(updated.ok);
  const saved = JSON.parse(fs.readFileSync(updated.doc.exportPath.replace(/\.md$/, ".json"), "utf8"));
  assert.equal(saved.projectPath, current);
  assert.equal(saved.workspaceOutputPath, path.join(current, "handout.md"));
  assert.match(fs.readFileSync(saved.workspaceOutputPath, "utf8"), /New header/);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "Unrelated project");
});

test("an offline project's export cannot overwrite a replacement folder", t => {
  const { owner, other } = setup(t);
  const { registerCustomProject } = require("../src/core/projectMemory");
  assert.ok(registerCustomProject(owner).ok);
  const outputPath = path.join(owner.projectPath, "report.md");
  const doc = studio.createRichDoc({ ...owner, markdown: "Original", outputPath });
  fs.renameSync(owner.projectPath, path.join(other.projectPath, "offline"));
  fs.mkdirSync(owner.projectPath);
  fs.writeFileSync(outputPath, "Unrelated project");
  const result = studio.appendDocSection({ ...owner, artifactId: doc.id, heading: "Unexpected" });
  assert.equal(result.ok, false);
  assert.match(result.error, /offline/);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "Unrelated project");
  assert.doesNotMatch(fs.readFileSync(doc.exportPath, "utf8"), /Unexpected/);
});
