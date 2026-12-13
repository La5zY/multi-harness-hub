// 验证 Studio 制品归属及目录复用时的写入目标
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const studio = require("../../src/core/studioArtifacts");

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

test("file handles follow verified in-project moves but not cross-project remaps or reused names",async t=>{
  const {recordPathRemap} = require("../../src/core/fileTreeSync");
  const {owner,other} = setup(t);
  const original = path.join(owner.projectPath,"old.md");
  const dest = path.join(owner.projectPath,"new.md");
  const outside = path.join(other.projectPath,"outside.md");
  const read = () => studio.resolveHubMentionUri("@file:old.md",owner);
  fs.writeFileSync(dest,"renamed");
  recordPathRemap(original,dest,owner.baseHome);
  assert.equal((await read()).content,"renamed");
  fs.writeFileSync(original,"new file");
  assert.equal((await read()).content,"new file");
  fs.unlinkSync(original);
  fs.renameSync(dest,outside);
  recordPathRemap(dest,outside,owner.baseHome);
  assert.equal((await read()).ok,false);
});

test("duplicate slide IDs cannot lose a page on create, append, reorder or legacy edits", t => {
  const { owner } = setup(t);
  const slides = [{id:"one",title:"A"}, {id:"two",title:"B"}];
  assert.throws(() => studio.createDeck({...owner, slides:[...slides,slides[0]]}), /slide ID/i);
  const deck = studio.createDeck({...owner, slides, outputPath:path.join(owner.projectPath,"talk.html")});
  const scope = {...owner, artifactId:deck.id};
  const json = deck.exportPath.replace(/\.html$/, ".json");
  const snapshot = () => [json,deck.exportPath,deck.workspaceOutputPath].map(f => fs.readFileSync(f,"utf8"));
  const original = snapshot();
  assert.equal(studio.addDeckSlide({...scope,slide:slides[0]}).ok,false);
  assert.equal(studio.updateDeckSlide({...scope,slideIndex:2,patch:slides[0]}).ok,false);
  for (const orderedSlideIds of [["one","one"], ["unknown"]]) {
    assert.equal(studio.reorderDeckSlides({...scope,orderedSlideIds}).ok,false);
  }
  assert.deepEqual(snapshot(),original);
  const reordered = studio.reorderDeckSlides({...scope,orderedSlideIds:["two"]});
  assert.deepEqual(reordered.deck.slides.map(s=>s.id),["two","one"]);
  fs.writeFileSync(json, JSON.stringify({...deck,slides:[...slides,slides[0]]}));
  const corrupt = snapshot();
  assert.equal(studio.reorderDeckSlides({...scope,orderedSlideIds:["two","one"]}).ok,false);
  assert.equal(studio.deleteDeckSlide({...scope,slideId:"one"}).ok,false);
  assert.deepEqual(snapshot(),corrupt);
});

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
  const server = require.resolve("../../src/mcp/hubMcpServer");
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
    require.resolve("../../src/core/studioArtifacts"), JSON.stringify({ owner, jobs, index })], { timeout: 20000 }));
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
  const { registerCustomProject, moveProjectIntoFolder } = require("../../src/core/projectMemory");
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
  const { registerCustomProject } = require("../../src/core/projectMemory");
  const { recordPathRemap } = require("../../src/core/fileTreeSync");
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
  const { registerCustomProject } = require("../../src/core/projectMemory");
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

test("only an explicitly chosen registered project receives named MCP deliverables", async t => {
  const { owner, other } = setup(t);
  const { registerCustomProject } = require("../../src/core/projectMemory");
  const { baseHome, projectPath } = owner;
  assert.ok(registerCustomProject(owner).ok);
  fs.writeFileSync(path.join(projectPath, "说明.md"), "Keep original");
  const cwdBefore = process.env.MHH_DEFAULT_PROJECT;
  const homeBefore = process.env.MHH_HOME;
  process.env.MHH_HOME = baseHome;
  process.env.MHH_DEFAULT_PROJECT = projectPath;
  t.after(() => {
    if (homeBefore === undefined) delete process.env.MHH_HOME;
    else process.env.MHH_HOME = homeBefore;
    if (cwdBefore === undefined) delete process.env.MHH_DEFAULT_PROJECT;
    else process.env.MHH_DEFAULT_PROJECT = cwdBefore;
  });
  const { executeMcpTool } = require("../../src/mcp/hubMcpServer");
  const create = async (kind, title, args) => {
    const result = await executeMcpTool("hub_" + kind + "_create", { title, ...args });
    assert.ok(result.ok, result.error);
    return result[kind];
  };
  const privateFolder = path.join(baseHome, ".claude", "projects", "old");
  fs.mkdirSync(privateFolder, { recursive: true });
  assert.ok(registerCustomProject({ baseHome, projectPath: privateFolder }).ok);
  for (const options of [undefined, { projectPath: other.projectPath }, { projectPath: privateFolder },
    { projectPath: path.join(projectPath, "说明.md") }]) {
    const record = await create("doc", "No automatic file", options);
    assert.equal(record.workspaceOutputPath, undefined);
    assert.ok(fs.existsSync(record.exportPath));
  }
  assert.deepEqual(fs.readdirSync(projectPath), ["说明.md"]);
  assert.deepEqual(fs.readdirSync(other.projectPath), []);
  assert.deepEqual(fs.readdirSync(privateFolder), []);
  for (const [kind, title, expected] of [
    ["doc", "说明.md", "说明 (1).md"], ["doc", "说明", "说明 (2).md"],
    ["canvas", "Overview", "Overview.html"], ["deck", "Overview", "Overview (1).html"],
    ["doc", "AGENTS.md", "Project AGENTS.md"], ["doc", "../Outside", "Outside.md"],
  ]) {
    const record = await create(kind, title, { projectPath });
    assert.equal(record.workspaceOutputPath, path.join(projectPath, expected));
    assert.equal(fs.readFileSync(record.workspaceOutputPath, "utf8"), fs.readFileSync(record.exportPath, "utf8"));
    assert.equal(path.dirname(record.exportPath), studio.resolveProjectBucketDir(projectPath, "", baseHome).studioDir);
  }
  assert.equal(fs.readFileSync(path.join(projectPath, "说明.md"), "utf8"), "Keep original");
  const manual = await create("doc", "No automatic file", { projectPath, outputPath: "docs/selected.md" });
  assert.equal(manual.workspaceOutputPath, path.join(projectPath, "docs", "selected.md"));
  assert.equal(fs.existsSync(path.join(projectPath, "No automatic file.md")), false);
  assert.equal(fs.existsSync(path.join(baseHome, "Outside.md")), false);
  fs.renameSync(projectPath, projectPath + "-old");
  fs.mkdirSync(projectPath);
  const denied = await executeMcpTool("hub_doc_create", { projectPath, title: "Replacement" });
  assert.equal(denied.ok, false);
  assert.deepEqual(fs.readdirSync(projectPath), []);
});

test("two MCP workers exporting to the same path create one document and report the conflict", async t => {
  const { owner } = setup(t);
  const { execFile } = require("node:child_process");
  const execute = require("node:util").promisify(execFile);
  const env = { ...process.env, HOME: owner.baseHome, USERPROFILE: owner.baseHome, MHH_HOME: owner.baseHome };
  const script = `
    const {executeMcpTool} = require(process.argv[1]);
    executeMcpTool('hub_doc_create', JSON.parse(process.argv[2])).then(result => process.stdout.write(JSON.stringify(result)));
  `;
  const create = async (title, outputPath) => {
    const args = { projectPath: owner.projectPath, title, markdown: title, outputPath };
    const { stdout } = await execute(process.execPath,
      ["-e", script, require.resolve("../../src/mcp/hubMcpServer"), JSON.stringify(args)], { env });
    return JSON.parse(stdout);
  };
  const outputPath = path.join(owner.projectPath, "Spec.md");
  const results = await Promise.all([create("Antigravity", outputPath), create("Codex", "Spec.md")]);
  assert.deepEqual(results.map(r => r.ok).sort(), [false, true]);
  const winner = results.find(r => r.ok).doc;
  assert.equal(results.find(r => !r.ok).code, "STUDIO_OUTPUT_CONFLICT");
  assert.equal(fs.readFileSync(outputPath, "utf8"), winner.markdown);
  assert.equal(fs.existsSync(outputPath + ".mhh.lock"), false);
  assert.equal((await create("Invalid directory", "Spec.md/child.md")).ok, false);
  assert.deepEqual(studio.listStudioArtifacts(owner), [winner]);
  assert.throws(() => studio.createRichDoc({ ...owner, artifactId: winner.id }), /already exists/i);
  assert.equal(fs.readFileSync(winner.exportPath, "utf8"), winner.markdown);
});

test("edited workspace files survive updates, and save-as moves only the intended binding", t => {
  const { owner } = setup(t);
  for (const [name, create, update] of [
    ["doc.md", studio.createRichDoc, studio.patchDocSection],
    ["canvas.html", studio.createCanvas, studio.renderCanvasPrototype],
    ["deck.html", studio.createDeck, studio.updateDeckSlide],
  ]) {
    const outputPath = path.join(owner.projectPath, name);
    const item = create({ ...owner, title: "Original", outputPath });
    const target = { ...owner, artifactId: item.id };
    const original = fs.readFileSync(outputPath, "utf8");
    fs.appendFileSync(outputPath, "hand edit");
    const rejected = update({ ...target, title: "New title" });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "STUDIO_OUTPUT_CONFLICT");
    assert.equal(fs.readFileSync(item.exportPath, "utf8"), original);
    assert.deepEqual(studio.getStudioArtifact(target), item);
    const fresh = path.join(owner.projectPath, "revised-" + name);
    assert.equal(update({ ...target, title: "New title", outputPath: fresh }).ok, true);
    assert.equal(update({ ...target, title: "Latest title" }).ok, true);
    assert.match(fs.readFileSync(fresh, "utf8"), /Latest title/);
    assert.equal(fs.readFileSync(outputPath, "utf8"), original + "hand edit");
    fs.unlinkSync(fresh);
    assert.equal(update({ ...target, title: "Missing" }).ok, false);
    assert.equal(fs.existsSync(fresh), false);
  }
});

test("legacy workspace exports compare against their own saved copy before adopting a digest", t => {
  const { owner } = setup(t);
  const outputPath = path.join(owner.projectPath, "Spec.md");
  const old = studio.createRichDoc({ ...owner, markdown: "Old", outputPath });
  const current = studio.createRichDoc({ ...owner, markdown: "New" });
  for (const item of [old, current]) {
    const legacy = { ...item, workspaceOutputPath: outputPath };
    delete legacy.workspaceExport;
    fs.writeFileSync(item.exportPath.replace(/\.md$/, ".json"), JSON.stringify(legacy));
  }
  fs.writeFileSync(outputPath, current.markdown);
  const patch = artifactId => studio.appendDocSection({ ...owner, artifactId, heading: "Addition" });
  assert.equal(patch(old.id).ok, false);
  assert.equal(fs.readFileSync(outputPath, "utf8"), current.markdown);
  const updated = patch(current.id);
  assert.equal(updated.ok, true);
  assert.match(updated.doc.workspaceExport.sha256, /^[a-f0-9]{64}$/);
  assert.match(fs.readFileSync(outputPath, "utf8"), /Addition/);
});

test("a new owner can reuse a removed filename without allowing the old ID to overwrite identical text", t => {
  const { owner, other } = setup(t);
  const outputPath = path.join(owner.projectPath, "Identical.md");
  const previous = studio.createRichDoc({ ...owner, outputPath });
  fs.renameSync(outputPath, outputPath + ".bak");
  const next = studio.createRichDoc({ ...other, outputPath });
  assert.equal(next.markdown, previous.markdown);
  assert.equal(studio.patchDocSection({ ...owner, artifactId: previous.id, title: "Stale" }).ok, false);
  assert.equal(fs.readFileSync(outputPath, "utf8"), next.markdown);
  assert.equal(studio.patchDocSection({ ...other, artifactId: next.id, title: "Current" }).ok, true);
});

test("a standalone slide export protects manual changes without redirecting automatic updates", t => {
  const { owner } = setup(t);
  const deck = studio.createDeck({ ...owner, outputPath: "live.html" });
  const copy = path.join(owner.projectPath, "copy.html");
  const exportCopy = id => studio.exportDeckStandaloneHtml({ ...owner, artifactId: id, outputPath: copy });
  assert.equal(exportCopy(deck.id).ok, true);
  assert.equal(exportCopy(studio.createDeck(owner).id).ok, false);
  const update = title => studio.updateDeckSlide({ ...owner, artifactId: deck.id, title });
  assert.equal(update("New slides").ok, true);
  assert.equal(exportCopy(deck.id).ok, true);
  assert.match(fs.readFileSync(copy, "utf8"), /New slides/);
  fs.writeFileSync(copy, "edited");
  assert.equal(update("Latest slides").ok, true);
  assert.equal(exportCopy(deck.id).ok, false);
  assert.equal(fs.readFileSync(copy, "utf8"), "edited");
  assert.match(fs.readFileSync(deck.workspaceOutputPath, "utf8"), /Latest slides/);
});

for (const identical of [false, true]) {
  test("Studio rejects an editor " + (identical ? "replacement with identical text" : "save") + " during a temporary write", t => {
    const { owner } = setup(t);
    const outputPath = path.join(owner.projectPath, "race.md");
    const original = studio.createRichDoc({ ...owner, title: "Before", outputPath });
    const write = fs.writeFileSync;
    let intervened = false;
    fs.writeFileSync = function(file, data, ...options) {
      const result = write.call(this, file, data, ...options);
      if (!intervened && typeof file === "number" && String(data).includes("Next revision")) {
        intervened = true;
        assert.equal(fs.existsSync(outputPath + ".mhh.lock"), true);
        if (identical) {
          fs.renameSync(outputPath, outputPath + ".prior");
          fs.copyFileSync(outputPath + ".prior", outputPath);
        } else {
          write(outputPath, "saved by editor");
        }
      }
      return result;
    };
    let answer;
    try {
      answer = studio.patchDocSection({ ...owner, artifactId: original.id, title: "Next revision" });
    } finally {
      fs.writeFileSync = write;
    }
    assert.equal(intervened, true);
    assert.equal(answer.code, "STUDIO_OUTPUT_CONFLICT");
    assert.equal(fs.readFileSync(outputPath, "utf8"), identical ? original.markdown : "saved by editor");
    assert.deepEqual(studio.getStudioArtifact({ ...owner, artifactId: original.id }), original);
    assert.deepEqual(fs.readdirSync(owner.projectPath).sort(), identical ? ["race.md", "race.md.prior"] : ["race.md"]);
  });
}

// 把故障注入到两个导出已发布、JSON 即将提交的位置，模拟磁盘报错或第三方恰好先保存。
function failStudioMetadataCommit(run, beforeFailure = () => {}) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to.endsWith(".json") && path.basename(path.dirname(to)) === "studio") {
      beforeFailure();
      throw Object.assign(new Error("simulated metadata failure"), { code: "EIO" });
    }
    return rename(from, to);
  };
  try { return run(); }
  finally { fs.renameSync = rename; }
}

test("an interrupted metadata commit restores the original Studio files and permits a clean retry", t => {
  const { owner } = setup(t);
  const outputPath = path.join(owner.projectPath, "proposal.md");
  const create = () => studio.createRichDoc({ ...owner, title: "Before", outputPath, artifactId: "proposal" });
  assert.throws(() => failStudioMetadataCommit(create), /simulated metadata failure/);
  assert.equal(fs.existsSync(outputPath), false);
  const original = create();
  const target = { ...owner, artifactId: original.id };
  const edit = () => studio.patchDocSection({ ...target, title: "After" });
  const result = failStudioMetadataCommit(edit);
  assert.equal(result.ok, false);
  assert.equal(result.code, "EIO");
  assert.deepEqual(studio.getStudioArtifact(target), original);
  for (const file of [outputPath, original.exportPath]) assert.equal(fs.readFileSync(file, "utf8"), original.markdown);
  assert.deepEqual(fs.readdirSync(owner.projectPath), ["proposal.md"]);
  assert.deepEqual(fs.readdirSync(path.dirname(original.exportPath)).sort(), ["proposal.json", "proposal.md"]);
  const retry = edit();
  assert.equal(retry.ok, true, retry.code + " " + retry.error);
});

test("metadata rollback leaves a third party's edit and an identical replacement untouched", t => {
  const { owner } = setup(t);
  const outputPath = path.join(owner.projectPath, "proposal.md");
  const original = studio.createRichDoc({ ...owner, title: "Before", outputPath });
  const target = { ...owner, artifactId: original.id };
  const result = failStudioMetadataCommit(() => studio.patchDocSection({ ...target, title: "After" }), () => {
    fs.writeFileSync(outputPath, "third party edit");
    fs.renameSync(original.exportPath, original.exportPath + ".prior");
    fs.copyFileSync(original.exportPath + ".prior", original.exportPath);
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "EIO");
  assert.equal(fs.readFileSync(outputPath, "utf8"), "third party edit");
  assert.match(fs.readFileSync(original.exportPath, "utf8"), /After/);
  assert.deepEqual(studio.getStudioArtifact(target), original);
});
