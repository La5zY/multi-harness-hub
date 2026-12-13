// 用隔离主目录验证 Explorer 登记、单文件选择及文件引用对原生会话归属的影响。
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { useResourceProject, resolveResourceProject } = require("../../src/services/workspaceProjects");
const { hideProjectInTopology, registerCustomProject } = require("../../src/core/projectMemory");
const { readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology } = require("../../src/core/projectFolderStore");
const { ClaudeProvider } = require("../../src/providers/claudeProvider");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const { createProject, createSession } = require("../../src/core/sessionRecords");
const { enrichHubDataWithGit } = require("../../src/core/gitWorkspace");
const { sidebarFileView } = require("../../src/core/sessionGroupProjection");

const uri = fsPath => ({ scheme: "file", fsPath });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-workspace-roots-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = (...args) => {
    const folder = path.join(home, ...args);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  };
  const outer = dir("Parent A");
  const child = dir("Parent A", "子项目");
  const other = dir("Parent B", "子项目");
  const workspace = { isTrusted: true, workspaceFolders: [] };
  const vscode = { workspace, window: {}, env: {} };
  const add = folder => useResourceProject(vscode, uri(folder), home);
  const snapshot = () => new ProviderRegistry([], { baseHome: home }).loadAll().projects;
  const contents = () => fs.readFileSync(resolveProjectTopologyStorePath(home), "utf8");
  return { home, dir, outer, child, other, vscode, add, snapshot, contents };
}

test("explicit folder registration keeps aliases and nesting, file lookup never registers another root", async t => {
  const { home, dir, outer, child, other, vscode, add, snapshot, contents } = fixture(t);
  dir("Parent A", ".git");
  registerCustomProject({ projectPath: child, name: "研究", baseHome: home });
  _mutateProjectTopology(home, topo => {
    Object.values(topo.customProjects)[0].parentProjectPath = outer;
    topo.sessionOverrides["codex:manual"] = { projectPath: child };
  });
  for (const folder of [outer, child, other]) assert.ok((await add(folder)).ok);
  const before = contents();
  for (const folder of [child, other, outer]) assert.ok((await add(folder)).ok);
  const projects = snapshot();
  assert.equal(projects.length, 3);
  const parent = projects.find(p => p.path === outer);
  const nested = projects.find(p => p.path === child);
  assert.equal(nested.name, "研究");
  assert.equal(nested.parentProjectId, parent.id);
  assert.equal(projects.find(p => p.path === other).name, "子项目");
  const file = path.join(dir("Parent A", "子项目", "src"), "a.js");
  fs.writeFileSync(file, "test");
  assert.equal((await useResourceProject(vscode, uri(file), home)).projectId, nested.id);
  assert.equal((await useResourceProject(vscode, uri(child), home)).projectId, nested.id);
  assert.equal(contents(), before);
  hideProjectInTopology({ projectPath: other, baseHome: home });
  const hidden = contents();
  assert.ok(!snapshot().some(p => p.path === other));
  assert.equal(contents(), hidden);
});

test("untrusted, remote, scratch, system, virtual and redirected private roots never become workspace projects", async t => {
  const { home, dir, outer, vscode, add } = fixture(t);
  vscode.workspace.isTrusted = false;
  assert.equal((await useResourceProject(vscode, uri(outer), home)).ok, false);
  vscode.workspace.isTrusted = true;
  vscode.env.remoteName = "ssh-remote";
  assert.equal((await add(outer)).ok, false);
  vscode.env.remoteName = "";
  assert.equal((await useResourceProject(vscode, { scheme: "virtual", fsPath: outer }, home)).ok, false);
  const privateRoot = dir(".multi-harness-hub", "Conversations");
  const link = path.join(home, "alias");
  fs.symlinkSync(privateRoot, link, "junction");
  for (const entry of [home, dir("Documents"), privateRoot, link, dir(".codex", "sessions"),
    dir(".multi-harness-hub", "staged-attachments", "batch"), dir("Parent A", "node_modules"),
    path.join(home, "absent")]) assert.equal((await add(entry)).ok, false);
  assert.equal(fs.existsSync(resolveProjectTopologyStorePath(home)), false);
});

test("a workspace, an empty Claude log folder and a first ordinary chat leave the project catalog empty", async t => {
  const { home, outer, child, dir, add } = fixture(t);
  const logs = dir(".claude", "projects", "-work");
  const claude = new ClaudeProvider({ baseHome: home });
  const emptyRoot = createProject({ harness: "codex", rawId: "ws:" + outer, path: outer });
  const placeholder = { id: "codex", getSnapshot: () => ({ projects: [emptyRoot], sessions: [] }) };
  const registry = new ProviderRegistry([claude, placeholder], { baseHome: home });
  assert.equal(registry.loadAll().projectCounts.all, 0);
  fs.writeFileSync(path.join(logs, "first.jsonl"), JSON.stringify({
    type: "user", cwd: child, message: { content: "Review project notes" },
  }) + "\n");
  claude.invalidateCache();
  const first = registry.loadAll();
  assert.equal(first.projectCounts.all, 0);
  assert.deepEqual(first.standaloneSessions.map(s => [s.id, s.projectPath]), [["first", child]]);
  assert.equal(fs.existsSync(resolveProjectTopologyStorePath(home)), false);
  assert.ok((await add(outer)).ok);
  assert.equal(registry.loadAll().standaloneSessions.length, 1, "parent registration cannot absorb a nested chat");
  const added = await add(child);
  assert.ok(added.ok);
  const restarted = new ProviderRegistry([new ClaudeProvider({ baseHome: home })], { baseHome: home });
  for (const view of [registry, restarted]) {
    const data = view.loadAll();
    assert.equal(data.projectCounts.all, 2);
    assert.deepEqual(data.sessions.map(s => [s.id, s.projectId]), [["first", added.projectId]]);
  }
  hideProjectInTopology({ projectPath: child, baseHome: home });
  assert.deepEqual(registry.loadAll().standaloneSessions.map(s => s.id), ["first"]);
});

test("Claude logs sharing one encoded directory keep separate working directories and project names", async t => {
  const { home, dir, add } = fixture(t);
  // Claude 把路径分隔符和连字符都编码成“-”，两个真实目录可能共享同一存储位置。
  const left = dir("work", "docs");
  const right = dir("work-docs");
  const logs = dir(".claude", "projects", "-work-docs");
  for (const [id, cwd] of [["left", left], ["right", right], ["unknown", undefined]]) {
    fs.writeFileSync(path.join(logs, id + ".jsonl"), JSON.stringify({
      type: "user", cwd, message: { content: "Write a note" },
    }) + "\n");
  }
  const registry = new ProviderRegistry([new ClaudeProvider({ baseHome: home })], { baseHome: home });
  const claude = await add(left);
  const view = registry.loadAll();
  assert.deepEqual(view.projects.find(p => p.id === claude.projectId).sessions.map(s => s.id), ["left"]);
  assert.deepEqual(view.standaloneSessions.map(s => s.id).sort(), ["right", "unknown"]);
  const second = await add(right);
  await registry.renameProject(null, { projectId: claude.projectId, projectPath: left, newName: "First" });
  const final = registry.loadAll();
  const other = final.projects.find(p => p.id === second.projectId);
  assert.deepEqual(other.sessions.map(s => s.id), ["right"]);
  assert.equal(other.name, "work-docs");
  assert.equal(other.harnessNames.claude, "work-docs");
  assert.deepEqual(final.standaloneSessions.map(s => s.id), ["unknown"]);
  const trashed = [];
  fs.mkdirSync(path.join(logs, "memory"));
  fs.mkdirSync(path.join(logs, "left"));
  const result = await registry.get("claude").deleteProject({
    Uri: { file: uri }, workspace: { fs: { delete: async item => trashed.push(item.fsPath) } },
  }, { rawId: "-work-docs", projectPath: left });
  assert.ok(result.ok);
  assert.deepEqual(trashed.sort(), [path.join(logs, "left"), path.join(logs, "left.jsonl")]);
});

test("a loose file requires confirmation and cannot silently register a replacement directory", async t => {
  const { home, outer, other, dir, vscode, snapshot } = fixture(t);
  const loose = path.join(outer, "work.txt");
  fs.writeFileSync(loose, "hello");
  assert.equal(resolveResourceProject(loose, home).folder, outer);
  assert.equal(fs.existsSync(resolveProjectTopologyStorePath(home)), false);
  vscode.window.showInformationMessage = async (_, options) => {
    assert.equal(options.detail, outer);
    assert.equal(options.modal, true);
    return undefined;
  };
  assert.equal((await useResourceProject(vscode, uri(loose), home)).cancelled, true);
  assert.equal(snapshot().length, 0);
  vscode.window.showInformationMessage = async () => {
    fs.renameSync(outer, outer + "-old");
    fs.mkdirSync(outer);
    fs.writeFileSync(loose, "new");
    return "Add Project";
  };
  assert.equal((await useResourceProject(vscode, uri(loose), home)).ok, false);
  assert.equal(snapshot().length, 0);
  vscode.window.showInformationMessage = async () => "Add Project";
  assert.equal((await useResourceProject(vscode, uri(loose), home)).projectPath, outer);
  dir("Parent B", ".git");
  const code = path.join(other, "a.js");
  fs.writeFileSync(code, "");
  const result = await useResourceProject(vscode, uri(code), home);
  assert.equal(result.projectPath, path.dirname(other));
  assert.equal(snapshot().length, 2);
  const escaped = path.join(outer, "other");
  fs.symlinkSync(other, escaped, "junction");
  assert.equal(resolveResourceProject(path.join(escaped, "a.js"), home).folder, path.dirname(other));
  assert.equal((await useResourceProject(vscode, uri(other), home)).projectPath, other);
  assert.equal(snapshot().length, 3);
});

test("only a live, two-way Git worktree link can enroll its main repository", async t => {
  const { add, outer, other, dir, snapshot } = fixture(t);
  const admin = dir("Parent A", ".git", "worktrees", "linked");
  const pointer = path.join(other, ".git");
  fs.writeFileSync(pointer, "gitdir: " + admin + "\n");
  fs.writeFileSync(path.join(admin, "gitdir"), pointer + "\n");
  assert.equal((await add(other)).projectPath, outer);
  assert.deepEqual(snapshot().map(p => p.path), [outer]);
  assert.equal((await add(outer)).projectId, (await add(other)).projectId);
  const unrelated = dir("unrelated");
  fs.writeFileSync(path.join(unrelated, ".git"), "gitdir: " + admin + "\n");
  assert.equal((await add(unrelated)).projectPath, unrelated);
  assert.deepEqual(snapshot().map(p => p.path).sort(), [outer, unrelated].sort());
});

test("only distinct edits in a single other root can rehome a session, never references or mixed writes", async t => {
  const { home, add, outer, child, other } = fixture(t);
  for (const folder of [outer, child, other]) assert.ok((await add(folder)).ok);
  const a = path.join(other, "a.js");
  const b = path.join(other, "b.js");
  const c = path.join(child, "c.js");
  const alias = path.join(home, "reference");
  fs.symlinkSync(other, alias, "junction");
  for (const file of [a, b, c]) fs.writeFileSync(file, "");
  const provider = { id: "codex", getSnapshot() {
    const project = createProject({ harness: "codex", rawId: "root", path: outer });
    const addSession = (id, ...items) => project.sessions.push(createSession({
      harness: "codex", id, project,
      files: items.map(([file, kind = "edited"]) => ({ path: file, kind, name: path.basename(file) })),
    }));
    addSession("linked", [a, "linked"], [b, "linked"]);
    addSession("edited-linked-files", [a], [b]);
    for (const file of project.sessions.at(-1).files) file.linked = true;
    addSession("edited-under-linked-folder", [a], [b]);
    project.sessions.at(-1).files.push({ path: other, isDir: true, kind: "linked" });
    addSession("edited-under-alias", [a], [b]);
    project.sessions.at(-1).files.push({ path: alias, isDir: true, linked: true });
    addSession("read", [a, "read"], [b, "read"]);
    addSession("one-edit", [a], [b, "linked"]);
    addSession("mixed", [a], [b], [c]);
    addSession("moved", [a], [b]);
    for (const file of project.sessions.at(-1).files) file.relocated = true;
    addSession("duplicate", [a], [a]);
    addSession("edited", [a], [b], [c, "linked"]);
    return { projects: [project], sessions: project.sessions };
  } };
  const result = new ProviderRegistry([provider], { baseHome: home }).loadAll();
  assert.deepEqual(result.projects.find(p => p.path === other).sessions.map(s => s.id), ["edited"]);
  assert.equal(result.projects.find(p => p.path === outer).sessions.length, 9);
  assert.equal(Object.keys(readProjectTopology(home).sessionOverrides).length, 0);
});

test("only the conversation explicitly linking an edited external file gets a shortcut", t => {
  const { outer, child, dir } = fixture(t);
  const alias = path.join(dir("links"), "alias");
  fs.symlinkSync(child, alias, "junction");
  const sibling = dir("Parent A extra");
  const note = path.join(child, "note.md"), external = path.join(sibling, "note.md");
  const attachment = path.join(dir(".multi-harness-hub", "staged-attachments"), "photo.jpg");
  for (const file of [note, external, attachment]) fs.writeFileSync(file, "content");
  const edit = file => ({ path: file, kind: "edited" });
  const project = createProject({ harness: "hub", rawId: "root", path: outer });
  const records = [
    [edit(note), { ...edit(external), linked: true }, edit(path.join(child, "missing")), edit(attachment)],
    [edit(path.join(alias, "note.md")), { ...edit(external), kind: "read" }],
    [{ ...edit(note), kind: "linked", linked: true }, { ...edit(child), isDir: true }],
  ];
  project.sessions = ["antigravity", "codex", "claude"].map((harness, i) =>
    createSession({ harness, id: "same-id", title: harness, project, files: records[i] }));
  const snapshot = enrichHubDataWithGit({ projects: [project], sessions: project.sessions });
  const original = JSON.stringify(snapshot);
  const view = sidebarFileView(snapshot).projects[0];
  assert.equal(JSON.stringify(snapshot), original);
  assert.ok(view.sessions.every(s => !s.fileTree));
  assert.ok(!view.outputFolders);
  assert.deepEqual(view.sessions.map(s => s.files), snapshot.sessions.map(s => s.files));
  assert.deepEqual(view.outputs, [{ path: fs.realpathSync.native(note), sources: ["antigravity", "codex"] }]);
  assert.deepEqual(view.sessions.map(s => s.outputFolders.length), [1, 0, 0]);
  assert.deepEqual(view.sessions[0].outputFolders, [
    { path: fs.realpathSync.native(sibling), outputs: [{ path: fs.realpathSync.native(external), sources: ["antigravity"] }] },
  ]);
  fs.unlinkSync(note);
  fs.unlinkSync(external);
  const refreshed = sidebarFileView(snapshot).projects[0];
  assert.deepEqual(refreshed.outputs, []);
  assert.deepEqual(refreshed.sessions[0].outputFolders, []);
  const linked = project.sessions[2];
  assert.deepEqual(sidebarFileView({ standaloneSessions: [linked] }).standaloneSessions[0].outputFolders, []);
});

test("a late edit beyond the reading limit can introduce another output folder", t => {
  const { outer, other } = fixture(t);
  const { buildSessionFileEntries } = require("../../src/core/sessionFiles");
  const edited = new Set();
  for (let i = 0; i < 61; i++) edited.add(path.join(outer, i + ".md"));
  edited.add(path.join(other, "z.md"));
  const files = buildSessionFileEntries(edited, new Set(), outer);
  assert.equal(files.length, edited.size);
  assert.ok(files.some(f => f.path === path.join(other, "z.md")));
  assert.equal(buildSessionFileEntries(new Set(), edited, outer).length, 60);
});

test("session Git review stays inside its project even when only other repositories are dirty", t => {
  const { execFileSync } = require("node:child_process");
  const { gitReviewForSession, resolveGitBinary } = require("../../src/core/gitWorkspace");
  const { outer, child, other, dir, home } = fixture(t);
  const git = (...args) => execFileSync(resolveGitBinary(), args, { stdio: "pipe" });
  for (const repo of [outer, other]) git("init", "-b", "main", repo);
  const root = fs.realpathSync(outer), sibling = fs.realpathSync(other), nested = fs.realpathSync(child);
  git("-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init");
  const linked = fs.realpathSync(dir("linked"));
  git("-C", root, "worktree", "add", "-b", "feature", linked);
  const edit = (folder, name, linked = false) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, "content");
    return { path: file, name, kind: "edited", linked };
  };
  const external = edit(sibling, "external.md", true);
  const local = edit(root, "app.js"), work = edit(linked, "feature.js");
  const review = (projectPath, files) => {
    const project = createProject({ harness: "codex", rawId: "app", path: projectPath });
    const session = createSession({ harness: "codex", id: "review", project, files });
    const [result] = enrichHubDataWithGit({ sessions: [session] }).sessions;
    return result;
  };
  const foreign = review(root, [external]);
  assert.equal(foreign.gitRepoRoot, root);
  assert.equal(foreign.gitDirtyCount, 0);
  assert.equal(review(dir("plain"), [external]).gitRepoRoot, "");
  const mixed = review(root, [external, local]);
  assert.equal(mixed.gitDirtyCount, 1);
  assert.deepEqual(gitReviewForSession(mixed).filePaths, [local.path]);
  assert.equal(gitReviewForSession(review(nested, [local])).repoRoot, nested);
  assert.deepEqual(gitReviewForSession(review(nested, [local])).filePaths, []);
  const { verifiedWorktreeMain } = require("../../src/core/gitWorkspace");
  const main = verifiedWorktreeMain(linked);
  assert.ok(main, "Git worktree must have a verified backlink to its owner");
  assert.equal(fs.realpathSync.native(main), fs.realpathSync.native(root));
  assert.equal(gitReviewForSession(review(root, [work])).repoRoot, linked);
  const alias = path.join(home, "same-main");
  fs.symlinkSync(root, alias, "junction");
  assert.equal(gitReviewForSession(review(alias, [work])).repoRoot, linked);
  assert.equal(gitReviewForSession(review(linked, [external])).repoRoot, linked);
  assert.equal(gitReviewForSession(review(nested, [work])).repoRoot, nested);
  const branchChild = fs.realpathSync(dir("linked", path.basename(nested)));
  const inside = edit(branchChild, "local.js");
  const branch = gitReviewForSession(review(nested, [inside, work]));
  assert.equal(branch.repoRoot, branchChild);
  assert.deepEqual(branch.filePaths, [inside.path]);
});

test("Git review keeps literal subproject and file names without crossing their boundaries", async t => {
  const { execFileSync } = require("node:child_process");
  const { collectGitDiff, resolveGitBinary } = require("../../src/core/gitWorkspace");
  const { outer, dir, home } = fixture(t);
  execFileSync(resolveGitBinary(), ["init", "-b", "main", outer], { stdio: "pipe" });
  const repoRoot = fs.realpathSync(dir("Parent A", "..nested"));
  const sibling = path.join(outer, "sibling.md");
  fs.writeFileSync(sibling, "sibling");
  fs.writeFileSync(path.join(repoRoot, "doc.md"), "local");
  const diff = await collectGitDiff({ repoRoot });
  assert.deepEqual(diff.filesSummary, ["U ..nested/doc.md"]);
  assert.doesNotMatch(diff.diffText, /sibling/);
  const { buildCollaborativeActionPayload } = require("../../src/core/projectMemory");
  const { prompt } = await buildCollaborativeActionPayload({
    baseHome: home, projectPath: repoRoot, skipProjectMemoryWrite: true,
  });
  assert.match(prompt, /U \.\.nested\/doc\.md/);
  assert.doesNotMatch(prompt, /sibling\.md/);
  const mixed = await collectGitDiff({ repoRoot, filePaths: ["doc.md", "../sibling.md"] });
  assert.deepEqual(mixed.filesSummary, diff.filesSummary);
  for (const target of [fs.realpathSync(sibling), "../sibling.md", "..", ""]) {
    assert.equal((await collectGitDiff({ repoRoot, filePaths: [target] })).ok, false);
  }
  if (process.platform !== "win32") {
    const folder = fs.realpathSync(dir("Parent A", "子项目"));
    fs.mkdirSync(path.join(folder, "a"));
    fs.writeFileSync(path.join(folder, "a", "doc.md"), "other");
    fs.writeFileSync(path.join(folder, "doc.md"), "other");
    for (const name of ["doc.md ", "a\\doc.md"]) {
      fs.writeFileSync(path.join(folder, name), "literal");
      const literal = await collectGitDiff({ repoRoot: folder, filePaths: [name] });
      assert.match(literal.diffText, /literal/);
      assert.doesNotMatch(literal.diffText, /other/);
    }
  }
});

test("a project session with only external references never scans their neighbours", t => {
  const { outer, other } = fixture(t);
  const project = createProject({ harness: "codex", rawId: "work", path: outer });
  const files = ["readme.md", "chart.csv", "unrelated.txt"].map(name => {
    const target = path.join(other, name);
    fs.writeFileSync(target, name);
    return { name, path: target, kind: "read" };
  });
  for (const count of [1, 2]) {
    const session = createSession({ harness: "codex", id: "reads", project, files: files.slice(0, count) });
    project.sessions = [session];
    const data = enrichHubDataWithGit({ projects: [project], sessions: [session] });
    assert.equal(data.sessions[0].files.length, count);
    assert.deepEqual(sidebarFileView(data).projects[0].sessions[0].outputFolders, []);
    assert.ok(!JSON.stringify(data).includes("unrelated.txt"));
  }
  // 历史写入保留在原生记录中，不等于用户主动关联。只关联一个文件也不能顺带列出同级文件。
  const edits = files.slice(0, 2).map(f => ({ ...f, kind: "edited" }));
  const session = createSession({ harness: "codex", id: "writes", project, files: edits });
  project.sessions = [session];
  const data = enrichHubDataWithGit({ projects: [project], sessions: [session] });
  assert.deepEqual(sidebarFileView(data).projects[0].sessions[0].outputFolders, []);
  assert.equal(data.sessions[0].files.length, 2);
  data.sessions[0].files[1].linked = true;
  const folders = sidebarFileView(data).projects[0].sessions[0].outputFolders;
  assert.deepEqual(folders.map(f => f.path), [fs.realpathSync.native(other)]);
  assert.deepEqual(folders[0].outputs.map(file => file.path), [fs.realpathSync.native(edits[1].path)]);
});

test("linked folders stay with the original session through edits, aliases, empty folders and refresh", t => {
  const { outer, child, other, dir } = fixture(t);
  const viaAlias = path.join(outer, "shortcut"), nested = path.join(other, "sub");
  fs.mkdirSync(nested);
  fs.symlinkSync(other, viaAlias, "junction");
  const empty = dir("other empty");
  const file = path.join(nested, "new.md");
  const link = path => ({ path, kind: "linked", linked: true, isDir: true });
  const files = [link(child), link(viaAlias), link(other), link(empty), { path: file, kind: "edited" }];
  const session = { harness: "codex", id: "1", title: "Research", files };
  const sibling = { ...session, id: "2", files: [] };
  const project = { path: outer, canOpenFolder: true, sessions: [session, sibling] };
  const render = () => sidebarFileView({ projects: [project] }).projects[0];
  assert.deepEqual(render().sessions[0].outputFolders.map(f => f.path),
    [fs.realpathSync.native(other), fs.realpathSync.native(empty)]);
  fs.writeFileSync(file, "draft");
  assert.equal(render().sessions[0].outputFolders.length, 2);
  assert.deepEqual(render().sessions[0].outputFolders[0].outputs[0].sources, ["Research"]);
  assert.deepEqual(render().sessions[1].outputFolders, []);
  const local = path.join(outer, "saved.md");
  fs.linkSync(file, local);
  sibling.files = [{ path: local, kind: "edited" }];
  for (const ordered of [[session, sibling], [sibling, session]]) {
    project.sessions = ordered;
    const row = render();
    assert.equal(row.outputs.length, 1);
    const source = row.sessions.find(s => s.id === session.id);
    assert.ok(source.outputFolders.every(f => !f.outputs.length));
  }
  session.files = [link(child), { path: local, kind: "edited" }];
  assert.ok(render().sessions.every(s => !s.outputFolders.length));
});
