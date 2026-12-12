// 用隔离主目录验证 Explorer 登记、单文件选择及文件引用对原生会话归属的影响。
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { syncWorkspaceProjects, useResourceProject, resolveResourceProject } = require("../../src/services/workspaceProjects");
const { hideProjectInTopology, registerCustomProject } = require("../../src/core/projectMemory");
const { readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology } = require("../../src/core/projectFolderStore");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const { createProject, createSession } = require("../../src/core/sessionRecords");
const { enrichHubDataWithGit } = require("../../src/core/gitWorkspace");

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
  const open = (...folders) => {
    workspace.workspaceFolders = folders.map(folder => ({ uri: uri(folder), name: "Workspace alias" }));
    return syncWorkspaceProjects(vscode, home);
  };
  const snapshot = () => new ProviderRegistry([], { baseHome: home }).loadAll().projects;
  const contents = () => fs.readFileSync(resolveProjectTopologyStorePath(home), "utf8");
  return { home, dir, outer, child, other, vscode, open, snapshot, contents };
}

test("opening a trusted workspace registers each local root once without renaming or flattening a child", async t => {
  const { home, dir, outer, child, other, vscode, open, snapshot, contents } = fixture(t);
  dir("Parent A", ".git");
  registerCustomProject({ projectPath: child, name: "研究", baseHome: home });
  _mutateProjectTopology(home, topo => {
    Object.values(topo.customProjects)[0].parentProjectPath = outer;
    topo.sessionOverrides["codex:manual"] = { projectPath: child };
  });
  assert.equal(open(outer, child, other, child), true);
  const before = contents();
  assert.equal(open(other, outer), false);
  assert.equal(open(), false);
  assert.equal(open(child, other, outer), false);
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
  assert.equal(open(outer, other), false);
  assert.equal(contents(), hidden);
  assert.ok(!snapshot().some(p => p.path === other));
});

test("untrusted, remote, scratch, system, virtual and redirected private roots never become workspace projects", async t => {
  const { home, dir, outer, vscode, open } = fixture(t);
  vscode.workspace.isTrusted = false;
  assert.equal(open(outer), false);
  assert.equal((await useResourceProject(vscode, uri(outer), home)).ok, false);
  vscode.workspace.isTrusted = true;
  vscode.env.remoteName = "ssh-remote";
  assert.equal(open(outer), false);
  vscode.env.remoteName = "";
  vscode.workspace.workspaceFolders = [{ uri: { scheme: "virtual", fsPath: outer } }];
  assert.equal(syncWorkspaceProjects(vscode, home), false);
  const privateRoot = dir(".multi-harness-hub", "Conversations");
  const link = path.join(home, "alias");
  fs.symlinkSync(privateRoot, link, "junction");
  assert.equal(open(home, dir("Documents"), privateRoot, link, dir(".codex", "sessions"),
    dir(".multi-harness-hub", "staged-attachments", "batch"), dir("Parent A", "node_modules"),
    path.join(home, "absent")), false);
  assert.equal(fs.existsSync(resolveProjectTopologyStorePath(home)), false);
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

test("only a live, two-way Git worktree link can enroll its main repository", t => {
  const { open, outer, other, dir, snapshot } = fixture(t);
  const admin = dir("Parent A", ".git", "worktrees", "linked");
  const pointer = path.join(other, ".git");
  fs.writeFileSync(pointer, "gitdir: " + admin + "\n");
  fs.writeFileSync(path.join(admin, "gitdir"), pointer + "\n");
  assert.equal(open(other), true);
  assert.deepEqual(snapshot().map(p => p.path), [outer]);
  assert.equal(open(other, outer), false);
  const unrelated = dir("unrelated");
  fs.writeFileSync(path.join(unrelated, ".git"), "gitdir: " + admin + "\n");
  assert.equal(open(unrelated), true);
  assert.deepEqual(snapshot().map(p => p.path).sort(), [outer, unrelated].sort());
});

test("only distinct edits in a single other root can rehome a session, never references or mixed writes", t => {
  const { home, open, outer, child, other } = fixture(t);
  open(outer, child, other);
  const a = path.join(other, "a.js");
  const b = path.join(other, "b.js");
  const c = path.join(child, "c.js");
  const provider = { id: "codex", getSnapshot() {
    const project = createProject({ harness: "codex", rawId: "root", path: outer });
    const add = (id, ...items) => project.sessions.push(createSession({
      harness: "codex", id, project,
      files: items.map(([file, kind = "edited"]) => ({ path: file, kind, name: path.basename(file) })),
    }));
    add("linked", [a, "linked"], [b, "linked"]);
    add("read", [a, "read"], [b, "read"]);
    add("one-edit", [a], [b, "linked"]);
    add("mixed", [a], [b], [c]);
    add("duplicate", [a], [a]);
    add("edited", [a], [b], [c, "linked"]);
    return { projects: [project], sessions: project.sessions };
  } };
  const result = new ProviderRegistry([provider], { baseHome: home }).loadAll();
  assert.deepEqual(result.projects.find(p => p.path === other).sessions.map(s => s.id), ["edited"]);
  assert.equal(result.projects.find(p => p.path === outer).sessions.length, 5);
  assert.equal(Object.keys(readProjectTopology(home).sessionOverrides).length, 0);
});

test("a project session with only external references keeps its filter and never scans their neighbours", t => {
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
    const tree = enrichHubDataWithGit({ projects: [project], sessions: [session] }).sessions[0].fileTree;
    assert.equal(tree?.isProjectRoot, true);
    assert.equal(tree.path, outer);
    assert.equal(tree.fileCount, count);
    assert.equal(tree.dirs[0].path, "");
    assert.ok(!JSON.stringify(tree).includes("unrelated.txt"));
  }
  // 外部独立产物仍然有实际目录，同时不能把从未涉及的同级文件收入会话。
  const edits = files.slice(0, 2).map(f => ({ ...f, kind: "edited" }));
  const session = createSession({ harness: "codex", id: "writes", project, files: edits });
  project.sessions = [session];
  const tree = enrichHubDataWithGit({ projects: [project], sessions: [session] }).sessions[0].fileTree;
  assert.equal(tree.isProjectRoot, false);
  assert.equal(tree.path, other);
  assert.equal(tree.fileCount, 2);
});
