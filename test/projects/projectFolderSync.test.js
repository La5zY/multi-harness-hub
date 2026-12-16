// 验证项目移动、改名和重启后的目录关联
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const {
  registerCustomProject, assignSessionToProject, readProjectTopology, readProjectAliases,
  syncProjectFoldersOnDisk, resolveProjectMemoryPaths,
} = require("../../src/core/projectMemory");
const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
const { applyPathRemaps, renameFileSystemEntry, transferFileSystemEntries, getSessionExtraFiles, withFileRemaps,
  finalizeSessionFiles, detachSessionFile } = require("../../src/core/fileTreeSync");
const { resolveCanonicalProjectRoot, enrichHubDataWithGit } = require("../../src/core/gitWorkspace");
const { createProject, createSession } = require("../../src/core/sessionRecords");

// 为每个用例创建独立的用户目录与磁盘项目树。
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-folders-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // 新建测试目录并返回其绝对路径。
  const folder = relative => {
    const dir = path.join(home, relative);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { home, folder };
}

// 模型日志没变化时，另一个窗口刚关联的文件也要更新，数据目录不同的同名会话不能串用。
test("session links follow the provider home across unchanged snapshots and missing logs", async t => {
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { home, folder } = setup(t);
  const project = folder("project");
  const log = path.join(project, "events.jsonl");
  const file = path.join(project, "material.md");
  fs.writeFileSync(file, "keep");
  fs.writeFileSync(log, "{}\n");
  const registry = new ProviderRegistry(null, { baseHome: home });
  const other = new ProviderRegistry(null, { baseHome: folder("other") });
  for (const id of ["codex", "claude", "antigravity"]) {
    const provider = registry.get(id);
    const extract = (p, revision) => id === "codex"
      ? p._extractRolloutFiles(log, "common", project, revision)
      : id === "claude" ? p._extractSessionFiles(log, "common", project, revision)
        : p._extractSessionFiles("common", project, revision);
    provider.computeFingerprint = () => "unchanged";
    provider.readStorage = ({ linkRevision }) => {
      assert.ok(linkRevision);
      return { projects: [], sessions: [{ files: extract(provider, linkRevision) }] };
    };
    const links = () => provider.getSnapshot().sessions[0].files.map(f => f.path);
    assert.deepEqual(links(), []);
    const before = registry.computeFingerprint([id]);
    await transferFileSystemEntries(null, { baseHome: home, targetSessionKey: id + ":common",
      targetProjectRoot: project, sourcePaths: [file], mode: "linkSessionOnly" });
    assert.notEqual(registry.computeFingerprint([id]), before, "idle sidebar must see links without fs.watch");
    assert.deepEqual(links(), [file], id);
    assert.deepEqual(extract(other.get(id)), []);
    fs.unlinkSync(log);
    assert.deepEqual(extract(provider).map(f => f.path), [file], id);
    fs.writeFileSync(log, "{}\n");
  }
});

test("unlinking a reused file path follows the displayed session owner, not another session's move", async t => {
  const { home, folder } = setup(t);
  const from = path.join(folder("old"), "report.md"), to = path.join(folder("new"), "report.md");
  const owner = "codex:one", other = "claude:two";
  const link = (targetSessionKey, ...sourcePaths) => transferFileSystemEntries(null, {
    baseHome: home, targetSessionKey, sourcePaths, mode: "linkSessionOnly",
  });
  const links = key => getSessionExtraFiles(key, { baseHome: home });
  fs.writeFileSync(from, "original");
  await link(owner, from);
  fs.renameSync(from, to);
  withFileRemaps([{ from, to, key: owner }], home, save => save());
  fs.writeFileSync(from, "replacement");
  await link(other, from, to);
  assert.deepEqual(links(owner), [to]);
  assert.deepEqual(links(other), [from, to]);
  assert.equal(detachSessionFile(other, from, home, { linkOnly: true }).ok, true);
  assert.deepEqual(links(other), [to]);
  assert.deepEqual(links(owner), [to]);
  assert.equal(detachSessionFile(owner, to, home, { linkOnly: true }).ok, true);
  assert.deepEqual(links(owner), []);
  assert.deepEqual(links(other), [to]);
  await link(other, from);
  detachSessionFile(other, from, home);
  const edited = () => finalizeSessionFiles({ sessionKey: other, rawEdited: [from, to], baseHome: home })
    .map(f => f.path);
  assert.deepEqual(edited(), [to]);
  await link(other, from);
  detachSessionFile(other, from, home, { linkOnly: true });
  assert.deepEqual(new Set(edited()), new Set([from, to]));
  assert.equal(fs.readFileSync(from, "utf8"), "replacement");
  assert.equal(fs.readFileSync(to, "utf8"), "original");
});

test("the original owner can link a new file at the old path without diverting historical edits", async t => {
  const { home, folder } = setup(t);
  const from = path.join(folder("old"), "report.md"), to = path.join(folder("new"), "report.md");
  const sessionKey = "claude:owner";
  const link = () => transferFileSystemEntries(null, {
    baseHome: home, targetSessionKey: sessionKey, sourcePaths: [from], mode: "linkSessionOnly",
  });
  const links = () => getSessionExtraFiles(sessionKey, { baseHome: home });
  const history = () => finalizeSessionFiles({ sessionKey, rawEdited: [from], baseHome: home });
  fs.writeFileSync(from, "original");
  await link();
  fs.renameSync(from, to);
  withFileRemaps([{ from, to, key: sessionKey }], home, save => save());
  fs.writeFileSync(from, "replacement", { flag: "wx" });
  await link();
  await link();
  assert.deepEqual(links(), [to, from]);
  assert.equal(detachSessionFile(sessionKey, to, home, { linkOnly: true }).ok, true);
  assert.deepEqual(links(), [from]);
  assert.equal(history().find(f => f.kind === "edited").path, to);
  assert.equal(history().find(f => f.linked).path, from);
  const session = { id: "owner", harness: "claude", files: history() };
  const project = { path: path.dirname(to), canOpenFolder: true, sessions: [session] };
  const view = require("../../src/core/sessionGroupProjection").sidebarFileView({ projects: [project], sessions: [session] });
  assert.deepEqual(view.projects[0].sessions[0].outputFolders.map(f => f.path), [fs.realpathSync.native(path.dirname(from))]);
  assert.equal(view.projects[0].outputs[0].path, fs.realpathSync.native(to));
  detachSessionFile(sessionKey, from, home);
  assert.deepEqual(links(), []);
  assert.deepEqual(history().map(f => f.path), [to]);
  await link();
  const renamed = await renameFileSystemEntry(null, { oldPath: from, newName: "second.md", baseHome: home });
  assert.equal(renamed.ok, true);
  assert.deepEqual(links(), [renamed.newPath]);
  assert.equal(history().find(f => f.kind === "edited").path, to);
  assert.equal(fs.readFileSync(renamed.newPath, "utf8"), "replacement");
  assert.equal(detachSessionFile(sessionKey, renamed.newPath, home, { linkOnly: true }).ok, true);
  assert.deepEqual(links(), []);
});

test("an external rename refreshes unchanged logs and survives restart without guessing from a basename", async t => {
  const { home, folder } = setup(t);
  const projectPath = folder("repo"), old = path.join(projectPath, "file.md"), next = path.join(folder("repo/nested"), "new.md");
  const sessionKey = "codex:external";
  fs.writeFileSync(old, "original");
  await transferFileSystemEntries(null, { baseHome: home, targetSessionKey: sessionKey, sourcePaths: [old], mode: "linkSessionOnly" });
  const raw = JSON.parse(fs.readFileSync(path.join(home, ".multi-harness-hub", "session-extra-files.json"), "utf8"));
  assert.deepEqual(raw[sessionKey], [old]);
  assert.ok(Object.values(raw).every(list => list.every(entry => typeof entry === "string")), "2.3.0 still accepts the link store");
  fs.renameSync(old, next);
  fs.writeFileSync(path.join(folder("repo/other"), "file.md"), "not the requested file");
  const tree = require("../../src/core/fileTreeSync");
  const before = tree.sessionFilesRemapSig(home);
  const resolved = execFileSync(process.execPath, ["-e", [
    'const [lib, home, sessionKey, projectPath] = process.argv.slice(1);',
    'const files = require(lib).getSessionExtraFiles(sessionKey, {projectPath, baseHome: home});',
    'process.stdout.write(JSON.stringify(files));',
  ].join("\n"), require.resolve("../../src/core/fileTreeSync"), home, sessionKey, projectPath]);
  assert.deepEqual(JSON.parse(resolved), [next]);
  assert.notEqual(tree.sessionFilesRemapSig(home), before);
  assert.deepEqual(getSessionExtraFiles(sessionKey, { baseHome: home }), [next]);
  const last = path.join(projectPath, "final.md");
  fs.renameSync(next, last);
  tree.invalidateRelocationScanCache();
  assert.deepEqual(getSessionExtraFiles(sessionKey, { baseHome: home, projectPath }), [last]);
  assert.equal(applyPathRemaps(old, home), last);
});

test("Finder relocation rechecks source and target identities under the remap lock", t => {
  const { home, folder } = setup(t);
  const repo = folder("repo");
  const tree = require("../../src/core/fileTreeSync");
  const lock = tree.resolvePathRemapStorePath(home) + ".mhh.lock";
  const lookup = file => tree.resolveTrackedFilePath(file, { baseHome: home, projectPath: repo });
  for (const mode of ["restore", "replace"]) {
    const old = path.join(repo, mode), next = old + ".moved";
    fs.writeFileSync(old, "original");
    assert.equal(lookup(old), old);
    fs.renameSync(old, next);
    tree.invalidateRelocationScanCache();
    const open = fs.openSync;
    let called = false;
    const race = t.mock.method(fs, "openSync", (file, ...args) => {
      if (file === lock && !called) {
        called = true;
        if (mode === "restore") fs.writeFileSync(old, "unrelated");
        else {
          fs.renameSync(next, next + ".safe");
          fs.writeFileSync(next, "unrelated");
        }
      }
      return open(file, ...args);
    });
    assert.equal(lookup(old), "");
    race.mock.restore();
    assert.equal(called, true);
    assert.equal(applyPathRemaps(old, home), old);
  }
});

test("Git recovers a verified rename across root moves and branch changes without writing raw history", async t => {
  const { home, folder } = setup(t);
  const repo = folder("workspace/repo"), previous = path.join(home, "previous");
  const sessionKey = "antigravity:previous";
  const old = "media/old name.js", next = "media/new 名称.js", final = "media/renamed.js";
  const prevPath = path.join(previous, old), finalPath = path.join(repo, final);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Hub", "-c", "user.email=test@example.org", ...args], { cwd: repo });
  const commit = () => { git("add", "-A"); git("commit", "-qm", "fixture"); };
  git("init", "-q");
  folder("workspace/repo/media");
  fs.writeFileSync(path.join(repo, old), "one");
  for (const name of ["left.js", "right.js"]) fs.writeFileSync(path.join(repo, name), "duplicate");
  commit();
  const first = git("rev-parse", "HEAD").toString().trim();
  git("mv", old, next);
  git("mv", "left.js", "a.js");
  git("mv", "right.js", "b.js");
  commit();
  git("mv", next, final);
  commit();
  fs.appendFileSync(finalPath, " + edited after rename");
  commit();
  const tree = require("../../src/core/fileTreeSync");
  tree.recordPathRemap(previous, repo, home);
  const ledger = path.join(home, ".multi-harness-hub", "session-extra-files.json");
  const raw = JSON.stringify({ [sessionKey]: [prevPath] });
  fs.writeFileSync(ledger, raw);
  const get = () => getSessionExtraFiles(sessionKey, { baseHome: home });
  const history = () => finalizeSessionFiles({ sessionKey, rawEdited: [prevPath, path.join(repo, "left.js")], baseHome: home });
  const workspace = { isTrusted: false, workspaceFolders: [{ uri: { scheme: "file", fsPath: repo } }],
    onDidChangeWorkspaceFolders: () => ({ dispose() {} }) };
  const { trackGitFileRenames } = require("../../src/services/gitFileRenames");
  const tracker = trackGitFileRenames({ workspace }, () => {}, home);
  t.after(() => tracker.dispose());
  await tracker.ready;
  assert.deepEqual(get(), []);
  workspace.isTrusted = true;
  await tracker.refresh();
  assert.deepEqual(get(), [finalPath]);
  assert.deepEqual(history().map(f => f.path), [finalPath]);
  assert.equal(history()[0].linked, true);
  assert.equal(fs.readFileSync(ledger, "utf8"), raw);
  assert.equal(applyPathRemaps(prevPath, home), path.join(repo, old));
  git("checkout", "-q", "--detach", first);
  await tracker.refresh();
  assert.deepEqual(get(), [path.join(repo, old)]);
  git("checkout", "-q", "-");
  await tracker.refresh();
  assert.deepEqual(get(), [finalPath]);
  assert.ok(detachSessionFile(sessionKey, finalPath, home, { linkOnly: true }).ok);
  assert.deepEqual(get(), []);
  assert.deepEqual(history().map(f => f.path), [finalPath]);
  detachSessionFile(sessionKey, finalPath, home);
  assert.deepEqual(history(), []);
});

// 不手工注入目录对象。从实际导入、持久化、提供器收集一直走到Git 和搜索共用的关联文件索引。
test("session folders follow new files, exclude detached children and retain explicit links beyond the log limit", async t => {
  const { home, folder } = setup(t);
  const repo = folder("repo");
  const docs = folder("outside/docs");
  const project = createProject({harness:"codex",rawId:"p",name:"Repo",path:repo});
  const sessionKey = "codex:files";
  const target = {baseHome:home,targetSessionKey:sessionKey,targetDir:repo,targetProjectRoot:repo};
  const getIndex = () => {
    const files = finalizeSessionFiles({baseHome:home,sessionKey,projectPath:repo});
    const s = createSession({harness:"codex",id:"files",project,files});
    const entry = enrichHubDataWithGit({projects:[{...project,sessions:[s]}],sessions:[s]}).sessions[0];
    return { files: entry.files.filter(f => !f.isDir), dirs: entry.files.filter(f => f.isDir), truncated: entry.linkedFilesTruncated };
  };
  for (let i=0; i<70; i++) fs.writeFileSync(path.join(docs, i + ".md"), "test");
  const out = await transferFileSystemEntries(null,{...target,sourcePaths:[docs],mode:"copy"});
  assert.equal(out.ok,true);
  const imported = out.results[0].newPath;
  const unrelated = path.join(repo,"unrelated.txt");
  fs.writeFileSync(unrelated, "other session");
  assert.equal(getIndex().files.length,70);
  const later = path.join(imported,"zzz.md");
  fs.writeFileSync(later,"added later");
  const refreshed = getIndex();
  assert.equal(refreshed.files.length,71);
  const newest = refreshed.files.find(f => f.path === later);
  assert.equal(newest.path,later);
  assert.equal(newest.linked,true);
  assert.equal(newest.kind,"disk");
  detachSessionFile(sessionKey,later,home);
  assert.equal(getIndex().files.length,70);
  assert.equal(fs.readFileSync(later,"utf8"),"added later");
  await transferFileSystemEntries(null,{...target,sourcePaths:[later],mode:"linkSessionOnly"});
  assert.equal(getIndex().files.length,71);
  const empty = folder("repo/empty");
  await transferFileSystemEntries(null,{...target,sourcePaths:[empty],mode:"linkSessionOnly"});
  assert.equal(getIndex().dirs.length,2);
  fs.writeFileSync(path.join(empty,"first.txt"),"new");
  assert.equal(getIndex().files.length,72);
  const hidden = folder("repo/docs/sub");
  const selected = path.join(hidden,"needed.md");
  const selectedFolder = folder("repo/docs/sub/selected");
  for (const f of [selected,path.join(hidden,"unrelated.md"),path.join(selectedFolder,"keep.md")]) fs.writeFileSync(f,"x");
  detachSessionFile(sessionKey,hidden,home);
  assert.equal(getIndex().files.length,72);
  await transferFileSystemEntries(null,{...target,sourcePaths:[selected,selectedFolder],mode:"linkSessionOnly"});
  assert.equal(getIndex().files.length,74);
  assert.equal(JSON.stringify(getIndex()).includes("unrelated.md"),false);
  detachSessionFile(sessionKey,hidden,home);
  assert.equal(getIndex().files.length,72);
  for (let i=70; i<230; i++) fs.writeFileSync(path.join(imported,i+".md"),"more");
  const partial = getIndex();
  assert.equal(partial.truncated,true);
  assert.ok(partial.files.length >= 220);
  assert.ok(partial.files.some(f => f.path === later));
  assert.ok(!partial.files.some(f => f.path === unrelated));
});

test("mixed project and external links never move the original or mirror an unrelated parent", async t => {
  const { home, folder } = setup(t);
  const projectPath = folder("work/repo");
  const input = path.join(folder("work/repo/assets"),"input.json");
  const outside = path.join(folder("work/other"),"outside.md");
  const stray = path.join(home,"work","unrelated.txt");
  for (const file of [input,outside,stray]) fs.writeFileSync(file,file);
  const sessionKey = "codex:mixed";
  const broad = await transferFileSystemEntries(null,{baseHome:home,targetSessionKey:sessionKey,
    sourcePaths:[folder("Downloads")],mode:"linkSessionOnly"});
  assert.equal(broad.ok,false);
  assert.match(broad.error,/specific subfolder/);
  const link = await transferFileSystemEntries(null,{baseHome:home,targetSessionKey:sessionKey,sourcePaths:[input,outside],
    targetProjectRoot:projectPath,targetDir:path.dirname(projectPath),mode:"linkSessionOnly"});
  assert.deepEqual(link.results.map(r => r.action),["attached","attached"]);
  assert.equal(fs.readFileSync(input,"utf8"),input);
  assert.equal(fs.existsSync(path.join(home,"work","input.json")),false);
  const files = finalizeSessionFiles({sessionKey,baseHome:home,projectPath});
  assert.ok(files.every(f => f.linked && f.kind === "linked"));
  const { buildLiveSessionOrchestration } = require("../../src/core/sessionMonitor");
  const monitor = overrides => buildLiveSessionOrchestration({ baseHome:home, session:{
    harness:"codex", id:"mixed", projectPath, updatedAt:100, files, ...overrides,
  } });
  // 拖入参考资料不会产生编辑事件。原生日志随后确认的读写应保留，并可独立刷新 Git 状态。
  assert.deepEqual(monitor({}).touchedFiles, []);
  const observed = finalizeSessionFiles({ sessionKey, baseHome:home, projectPath, rawRead:[outside], rawEdited:[input] });
  assert.equal(observed.find(f => f.path === input).kind, "edited");
  assert.equal(observed.find(f => f.path === outside).kind, "read");
  const edited = observed.find(f => f.path === input);
  for (const status of ["A", "M"]) {
    const card = monitor({ files:[{ ...edited, gitStatus: status }] });
    assert.equal(card.touchedFiles[0].gitStatus, status);
  }
  const project = createProject({harness:"codex",rawId:"p",name:"Repo",path:projectPath});
  const s = createSession({harness:"codex",id:"mixed",files,project});
  const data = enrichHubDataWithGit({projects:[{...project,sessions:[s]}],sessions:[s]});
  assert.equal(s.filesRootPath,projectPath);
  assert.deepEqual(data.sessions[0].files.map(f => f.path).sort(),[input,outside].sort());
  const view = require("../../src/core/sessionGroupProjection").sidebarFileView(data);
  assert.deepEqual(view.projects[0].outputs, []);
  assert.deepEqual(view.projects[0].sessions[0].outputFolders, [{ path: fs.realpathSync.native(path.dirname(outside)), outputs: [] }]);
  assert.equal(JSON.stringify(view).includes("unrelated.txt"),false);
});

// 检查真实文件移动经新进程扫描后是否跨窗口持久化。
test("Finder move with the window closed migrates nested projects, overrides, aliases and memory", t => {
  const { home, folder } = setup(t);
  const oldRoot = folder("one/old");
  const child = folder("one/old/nested");
  const anchor = folder("two/anchor");
  const dest = path.join(path.dirname(anchor), "moved");
  for (const [projectPath, name] of [[oldRoot, "My alias"], [child, "Nested alias"], [anchor, ""]]) {
    assert.equal(registerCustomProject({ projectPath, baseHome: home, name }).ok, true);
  }
  assignSessionToProject({ baseHome: home, harness: "codex", sessionId: "s", projectPath: child, projectName: "Nested alias" });
  const { dir, memoryFile } = resolveProjectMemoryPaths(child, "", home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memoryFile, "pinned");
  const identity = readDirectoryIdentity(oldRoot);
  fs.renameSync(oldRoot, dest);
  fs.mkdirSync(oldRoot);
  execFileSync(process.execPath, ["-e", "require(process.argv[1]).syncProjectFoldersOnDisk(process.argv[2])",
    require.resolve("../../src/core/projectMemory"), home]);
  const topo = syncProjectFoldersOnDisk(home);
  const childDest = path.join(dest, "nested");
  assert.deepEqual(Object.values(topo.customProjects).map(p => p.path).sort(), [anchor, dest, childDest].sort());
  assert.equal(topo.sessionOverrides["codex:s"].projectPath, childDest);
  assert.equal(applyPathRemaps(child, home), childDest);
  assert.equal(readDirectoryIdentity(dest), identity);
  assert.equal(fs.readFileSync(resolveProjectMemoryPaths(childDest, "", home).memoryFile, "utf8"), "pinned");
  const aliases = readProjectAliases(home);
  assert.equal(Object.entries(aliases).some(([k]) => k.includes(oldRoot.toLowerCase())), false);
  assert.ok(Object.values(aliases).some(e => e.name === "Nested alias"));
  assert.equal(registerCustomProject({ projectPath: oldRoot, baseHome: home }).ok, true);
  assert.equal(resolveCanonicalProjectRoot(oldRoot, home), oldRoot);
  assert.equal(applyPathRemaps(oldRoot, home), dest);
});

// 完全离开已知父目录时仍按文件身份重连，保留旧别名、子目录归属与共享记忆。
test("macOS recovers a Finder move to an unknown parent across restart without guessing by name",
  { skip: process.platform !== "darwin" }, t => {
    const { home, folder } = setup(t);
    const original = folder("Old Parent/Named");
    const target = path.join(folder("Elsewhere/新目录"), "Renamed");
    const child = folder("Old Parent/Named/Inside");
    const twin = folder("Elsewhere/Named");
    for (const [sessionId, projectPath] of [["first", original], ["second", child]]) {
      assert.equal(assignSessionToProject({ baseHome: home, harness: "codex", sessionId, projectPath, projectName: "Display " + sessionId }).ok, true);
    }
    const store = require("../../src/core/projectFolderStore");
    const first = Object.values(readProjectTopology(home).customProjects).find(p => p.path === original);
    if (!first.diskVolumeId) return t.skip("No internal Data volume");
    const memory = path.join(home, ".multi-harness-hub", "project-memory", "Named-1234abcd");
    fs.mkdirSync(memory, { recursive: true });
    const marker = ".hub-project-owner-v2.json";
    fs.writeFileSync(path.join(memory, marker), JSON.stringify({ owner: "path:" + fs.realpathSync.native(original) }));
    fs.writeFileSync(path.join(memory, "SHARED_MEMORY.md"), "unmodified");
    fs.renameSync(original, target);
    fs.rmdirSync(path.dirname(original));
    assert.equal(store.locateMovedDataDirectory({ ...first, diskVolumeId: "wrong" }, home), "");
    assert.equal(store.locateMovedDataDirectory({ ...first, diskIdentity: first.diskIdentity + "1" }, home), "");
    assert.equal(store.locateMovedDataDirectory(first, twin), "");
    execFileSync(process.execPath, ["-e", "require(process.argv[1]).syncProjectFoldersOnDisk(process.argv[2])",
      require.resolve("../../src/core/projectMemory"), home]);
    const snapshot = syncProjectFoldersOnDisk(home);
    assert.deepEqual(snapshot.unavailableProjects, []);
    assert.equal(snapshot.sessionOverrides["codex:first"].projectPath, target);
    assert.equal(snapshot.sessionOverrides["codex:second"].projectPath, path.join(target, "Inside"));
    assert.equal(applyPathRemaps(original, home), target);
    const aliases = readProjectAliases(home);
    assert.equal(aliases["path:" + target.toLowerCase()].name, "Display first");
    assert.equal(aliases["id:proj:path:" + original.toLowerCase()], undefined);
    const moved = resolveProjectMemoryPaths(target, "", home);
    assert.equal(fs.readFileSync(moved.memoryFile, "utf8"), "unmodified");
    assert.equal(JSON.parse(fs.readFileSync(path.join(moved.dir, marker))).owner, "path:" + fs.realpathSync.native(target));
  });

// 不把废纸篓或内部资料目录当作新的项目位置。
test("moving into hidden storage leaves an offline project intact", t => {
  const { home, folder } = setup(t);
  const original = folder("Projects/Entry");
  registerCustomProject({ projectPath: original, baseHome: home, name: "Friendly" });
  fs.renameSync(original, path.join(folder(".Trash"), "Entry"));
  const snapshot = syncProjectFoldersOnDisk(home);
  assert.deepEqual(snapshot.unavailableProjects, [{ name: "Friendly", path: original }]);
  assert.equal(applyPathRemaps(original, home), original);
});

// 模拟卸载磁盘及挂载点被另一个目录短暂占用。
test("an unavailable project stays registered and refuses a replacement at its old pathname", t => {
  const { home, folder } = setup(t);
  const project = folder("mounted/project");
  const detached = folder("offline");
  registerCustomProject({ projectPath: project, baseHome: home, name: "Saved name" });
  const expected = readDirectoryIdentity(project);
  const parked = path.join(detached, "retained");
  fs.renameSync(project, parked);
  fs.mkdirSync(project);
  const snapshot = syncProjectFoldersOnDisk(home);
  assert.deepEqual(snapshot.unavailableProjectPaths, [project]);
  assert.deepEqual(Object.keys(snapshot.customProjects), []);
  assert.equal(Object.values(readProjectTopology(home).customProjects)[0].diskIdentity, expected);
  fs.rmdirSync(project);
  fs.renameSync(parked, project);
  const restored = Object.values(syncProjectFoldersOnDisk(home).customProjects)[0];
  assert.equal(restored.path, project);
  assert.equal(restored.name, "Saved name");
});

// 确保 Hub 文件改名直接迁移项目，即使未激活侧栏也会同步。
test("Hub rename updates project topology before returning", async t => {
  const { home, folder } = setup(t);
  const project = folder("parent/project");
  registerCustomProject({ projectPath: project, baseHome: home });
  const result = await renameFileSystemEntry(null, { oldPath: project, newName: "renamed", baseHome: home });
  assert.equal(result.ok, true);
  assert.equal(Object.values(readProjectTopology(home).customProjects)[0].path, result.newPath);
  assert.equal(applyPathRemaps(project, home), result.newPath);
});

// 在独立进程拦截 Git 命令，验证一次刷新只读取一次仓库，关闭目录后写入不会恢复订阅。
test("expanded directories share a fresh Git snapshot and imports respect collapsed roots", t => {
  const { home, folder } = setup(t);
  const repo = folder("repo");
  folder("repo/.git");
  for (const dir of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(folder("repo/" + dir), "out.js"), "");
  fs.writeFileSync(path.join(home, "copy.md"), "input");

  async function simulate() {
    const assert = require("node:assert/strict");
    const path = require("node:path");
    const Module = require("node:module");
    const [, sidebar, git, repo] = process.argv;
    const source = path.join(path.dirname(repo), "copy.md");
    const host = {
      Uri: { file: fsPath => ({ fsPath }) },
      window: { setStatusBarMessage() {}, showOpenDialog: () => [{ scheme: "file", fsPath: source }] },
      workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) },
    };
    let statuses = 0;
    const load = Module._load;
    Module._load = function (name, ...args) {
      if (name === "vscode") return host;
      return load.call(this, name, ...args);
    };
    require("node:child_process").execFileSync = (_, args) => {
      if (args.includes("--version")) return "git version 2.40.0";
      assert.ok(args.includes("status"));
      return ++statuses === 1 ? "" : " M a/out.js\0";
    };
    const { AgentSessionsSidebarProvider } = require(sidebar);
    const { enrichHubDataWithGit } = require(git);
    const sent = [];
    const tree = new AgentSessionsSidebarProvider("", { resolveDefaultHarness: () => "codex", invalidateAll() {} });
    tree._view = { webview: { postMessage: m => sent.push(m) } };
    tree._syncLiveRootWatchers = () => tree._pollExpandedDirChanges();
    tree.pushState = (_, force) => {
      enrichHubDataWithGit({ projects: [{ path: repo }] }, { force });
      tree._syncLiveRootWatchers();
    };
    const dirs = ["a", "b", "c", "d"].map(name => path.join(repo, name));
    for (const dirPath of dirs) await tree._handleMessage({ type: "listFiles", dirPath });
    assert.equal(sent.length, 4);
    assert.equal(sent[0].entries[0].gitStatus, "");
    assert.equal(statuses, 1);
    sent.length = 0;
    tree._expandedDirectoryStats.set(dirs[0], "previous revision");
    tree._diskCoalescer.trigger = () => assert.fail("same change was queued twice");
    tree.onExternalFsMutated();
    assert.deepEqual(sent.map(m => m.dirPath), dirs);
    assert.equal(sent[0].entries[0].gitStatus, "M");
    assert.equal(statuses, 2);
    for (const dirPath of dirs) await tree._handleMessage({ type: "collapseDir", dirPath });
    sent.length = 0;
    const targetDir = dirs[0];
    await tree._handleMessage({ type: "createFsEntry", parentDir: targetDir, name: "sub", isDir: true });
    await tree._handleMessage({ type: "dropFsEntries", targetDir, sourcePaths: [source], mode: "copy" });
    await tree._handleMessage({ type: "uploadDroppedEntries", targetDir, entries: [{ relPath: "new.md", base64: "eA==" }] });
    await tree._handleMessage({ type: "pickAndAddFsEntries", targetDir, mode: "copy" });
    assert.equal(tree._clientExpandedDirs.size, 0);
    assert.deepEqual(sent, []);
    await tree._handleMessage({ type: "listFiles", dirPath: targetDir });
    assert.deepEqual(sent[0].entries.map(e => e.name).sort(), ["copy (1).md", "copy.md", "new.md", "out.js", "sub"]);
    let closed = 0;
    tree._watchedDiskRoots.set(targetDir, { close: () => closed++ });
    tree._detachView();
    assert.equal(tree._clientExpandedDirs.size, 0);
    assert.equal(tree._watchedDiskRoots.size, 0);
    tree.dispose();
    assert.equal(closed, 1);
  }
  execFileSync(process.execPath, ["-e", "(" + simulate.toString() + ")()",
    require.resolve("../../src/services/agentSessionsSidebar"), require.resolve("../../src/core/gitWorkspace"), repo],
    { env: { ...process.env, HOME: home, USERPROFILE: home } });
});

// 使用实际文件事件验证超过旧监听上限的展开目录，收起时释放监听。
test("expanded directory beyond the old watcher cap continues receiving disk events", async t => {
  const { folder } = setup(t);
  const Module = require("node:module");
  const previous = Module._load;
  let AgentSessionsSidebarProvider;
  try {
    // 仅替代测试宿主不提供的 VS Code 模块。
    Module._load = function (name, ...args) {
      if (name === "vscode") return {};
      return previous.call(this, name, ...args);
    };
    ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  } finally { Module._load = previous; }
  const dirs = Array.from({ length: 28 }, (_, i) => folder("unrelated-" + i));
  let notify;
  const event = new Promise(resolve => { notify = resolve; });
  const tree = Object.create(AgentSessionsSidebarProvider.prototype);
  tree._clientExpandedDirs = new Set(dirs);
  tree._watchedDiskRoots = new Map();
  tree._diskCoalescer = { trigger: notify };
  t.after(() => { for (const w of tree._watchedDiskRoots.values()) w.close(); });
  tree._syncLiveRootWatchers({});
  assert.equal(tree._watchedDiskRoots.size, dirs.length);
  fs.writeFileSync(path.join(dirs.at(-1), "new-file"), "");
  const poll = setInterval(() => tree._pollExpandedDirChanges(), 900);
  let timer;
  try {
    await Promise.race([event, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("directory event missing")), 3000);
    })]);
  } finally { clearTimeout(timer); clearInterval(poll); }
  tree._clientExpandedDirs.delete(dirs.at(-1));
  tree._syncLiveRootWatchers({});
  assert.equal(tree._watchedDiskRoots.has(dirs.at(-1)), false);
});

// 区分同一目录大小写变化与另一个同名目录的出现。
test("case-only project renames preserve the original parent spelling", t => {
  const { home, folder } = setup(t);
  const project = folder("group/small");
  const dest = path.join(path.dirname(project), "Small");
  registerCustomProject({ projectPath: project, baseHome: home });
  fs.renameSync(project, dest);
  assert.equal(Object.values(syncProjectFoldersOnDisk(home).customProjects)[0].path, dest);
  assert.equal(applyPathRemaps(project, home), dest);
});

// 保留旧父目录时，被移走的独立子项目应优先遵循自身映射。
test("a moved nested project's historical path resolves to its new root", t => {
  const { home, folder } = setup(t);
  const parent = folder("parent");
  const nested = folder("parent/child");
  const peer = folder("other/peer");
  for (const projectPath of [parent, nested, peer]) registerCustomProject({ projectPath, baseHome: home });
  const dest = path.join(path.dirname(peer), "moved");
  fs.renameSync(nested, dest);
  syncProjectFoldersOnDisk(home);
  assert.equal(resolveCanonicalProjectRoot(nested, home), dest);
  fs.mkdirSync(nested);
  registerCustomProject({ projectPath: nested, baseHome: home });
  assert.equal(resolveCanonicalProjectRoot(nested, home), nested);
});

// 目录移到另一个失联项目的旧地址时，双方归属保持可恢复。
test("identity conflicts at a destination do not migrate aliases, overrides or history to its old owner", t => {
  const { home, folder } = setup(t);
  const source = folder("group/source");
  const target = folder("group/target");
  const parked = path.join(folder("private"), "parked");
  registerCustomProject({ projectPath: source, name: "Source", baseHome: home });
  registerCustomProject({ projectPath: target, name: "Target", baseHome: home });
  assignSessionToProject({ projectPath: source, harness: "claude", sessionId: "s", baseHome: home });
  fs.renameSync(target, parked);
  fs.renameSync(source, target);
  const snapshot = syncProjectFoldersOnDisk(home);
  assert.deepEqual(snapshot.unavailableProjectPaths.sort(), [source, target].sort());
  assert.equal(applyPathRemaps(source, home), source);
  assert.equal(readProjectTopology(home).sessionOverrides["claude:s"].projectPath, source);
});

// 同一路径被复用时，Hub 改名只能迁移被实际移动的项目。
test("renaming a replacement folder in Hub preserves the offline project's catalog and memory", async t => {
  const { home, folder } = setup(t);
  const project = folder("group/project");
  const parked = path.join(folder("offline"), "parked");
  registerCustomProject({ projectPath: project, name: "Original", baseHome: home });
  const identity = readDirectoryIdentity(project);
  const { dir, memoryFile } = resolveProjectMemoryPaths(project, "", home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memoryFile, "original");
  fs.renameSync(project, parked);
  fs.mkdirSync(project);
  const result = await renameFileSystemEntry(null, { oldPath: project, newName: "replacement", baseHome: home });
  assert.equal(result.ok, true);
  const [record] = Object.values(readProjectTopology(home).customProjects);
  assert.equal(record.path, project);
  assert.equal(record.diskIdentity, identity);
  assert.equal(applyPathRemaps(project, home), project);
  assert.equal(fs.readFileSync(memoryFile, "utf8"), "original");
});

// 在独立进程模拟 macOS Data 卷，避免替换全局平台与系统命令影响其他用例。
test("Data volume device renumbering preserves registered projects and explicit session assignments", t => {
  const { home, folder } = setup(t);
  const labels = ["project", "project/nested", "other-birth", "other-volume", "missing"];
  for (const label of labels) folder(label);

  function simulateReboot() {
    const [home, modulePath, fixtures] = process.argv.slice(1);
    const fs = require("node:fs");
    const path = require("node:path");
    const cp = require("node:child_process");
    const assert = require("node:assert/strict");
    const uuid = "abababab-1111-2222-3333-cccccccccccc";
    Object.defineProperty(process, "platform", { value: "darwin" });
    const statSync = fs.statSync;
    fs.statSync = function (target, options) {
      const stat = statSync(target === "/System/Volumes/Data" ? home : target, options);
      if (options?.bigint && stat.birthtimeNs === 0n) stat.birthtimeNs = 1n;
      return stat;
    };
    const exec = cp.execFileSync;
    cp.execFileSync = function (command, args, options) {
      if (command === "/usr/sbin/diskutil") {
        return '<plist><dict><key>Internal</key><true/><key>VolumeUUID</key><string>' + uuid + '</string></dict></plist>';
      }
      return exec(command, args, options);
    };
    const {
      assignSessionToProject, readProjectTopology, resolveProjectTopologyStorePath, syncProjectFoldersOnDisk,
    } = require(modulePath);
    const labels = JSON.parse(fixtures);
    for (const label of labels) {
      assert.equal(assignSessionToProject({
        baseHome: home, harness: "codex", sessionId: label, projectPath: path.join(home, label),
      }).ok, true);
    }
    const topology = readProjectTopology(home);
    const currentIds = new Map();
    for (const record of Object.values(topology.customProjects)) {
      // 固定用例标签的分隔符，磁盘路径仍使用宿主系统的格式。
      const label = path.relative(home, record.path).replaceAll("\\", "/");
      const [dev, ino, birth] = record.diskIdentity.split(":").map(BigInt);
      currentIds.set(label, record.diskIdentity);
      record.diskIdentity = [dev + 1n, ino, label === "other-birth" ? birth + 1n : birth].join(":");
      if (label === "other-volume") record.diskVolumeId = "abababab-1111-2222-3333-dddddddddddd";
      else if (label === "project/nested") record.diskVolumeId = uuid;
      else delete record.diskVolumeId;
    }
    fs.writeFileSync(resolveProjectTopologyStorePath(home), JSON.stringify(topology));
    fs.rmdirSync(path.join(home, "missing"));
    const snapshot = syncProjectFoldersOnDisk(home);
    const unavailable = ["missing", "other-birth", "other-volume"];
    assert.deepEqual(snapshot.unavailableProjectPaths.sort(), unavailable.map(label => path.join(home, label)));
    const persisted = readProjectTopology(home);
    for (const label of labels) {
      const projectPath = path.join(home, label);
      const available = !unavailable.includes(label);
      const record = Object.values(persisted.customProjects).find(r => r.path === projectPath);
      const previous = Object.values(topology.customProjects).find(r => r.path === projectPath);
      assert.deepEqual(snapshot.sessionOverrides["codex:" + label].standalone, !available);
      assert.equal(persisted.sessionOverrides["codex:" + label].projectPath, projectPath);
      assert.equal(persisted.sessionOverrides["codex:" + label].standalone, false);
      assert.equal(record.diskIdentity, available ? currentIds.get(label) : previous.diskIdentity);
      if (available) assert.equal(record.diskVolumeId, uuid);
    }
  }
  execFileSync(process.execPath, ["-e", '(' + simulateReboot.toString() + ')()',
    home, require.resolve("../../src/core/projectMemory"), JSON.stringify(labels)]);
});

test("a surviving registered child keeps its sessions when its parent is replaced", t => {
  const { home, folder } = setup(t);
  const parent = folder("projects/parent");
  const child = folder("projects/parent/child");
  for (const [sessionId, projectPath] of [["parent", parent], ["child", child]]) {
    assert.equal(assignSessionToProject({ baseHome: home, harness: "codex", sessionId, projectPath }).ok, true);
  }
  // Move the original directory outside the scanned project parents, then put only the child back.
  const parked = path.join(folder("offline"), "original-parent");
  fs.renameSync(parent, parked);
  fs.mkdirSync(parent);
  fs.renameSync(path.join(parked, "child"), child);

  const snapshot = syncProjectFoldersOnDisk(home);
  assert.deepEqual(snapshot.unavailableProjectPaths, [parent]);
  assert.deepEqual(Object.values(snapshot.customProjects).map(record => record.path), [child]);
  assert.equal(snapshot.sessionOverrides["codex:child"].standalone, false);
  assert.equal(snapshot.sessionOverrides["codex:parent"].standalone, true);

  const saved = readProjectTopology(home);
  assert.equal(saved.sessionOverrides["codex:parent"].standalone, false);
  assert.equal(saved.sessionOverrides["codex:parent"].projectPath, parent);
  assert.equal(saved.sessionOverrides["codex:child"].projectPath, child);
});

test("refresh commits latest pinned notes, including clearing, and orders Claude mirrors under the same lock", t => {
  const { home, folder } = setup(t);
  const projectPath = folder("pinned-project");
  const claudeDir = folder(path.join(".claude", "projects", projectPath.replace(/[^a-zA-Z0-9]/g, "-"), "memory"));
  const mirror = path.join(claudeDir, "hub-shared-project-memory.md");
  const options = { baseHome: home, projectPath };
  const { syncProjectSharedMemory } = require("../../src/core/projectMemory");
  const { memoryFile } = syncProjectSharedMemory(options);
  const lockFile = memoryFile + ".mhh.lock";
  const section = note => "## Pinned Project Context & Architecture Notes\n" + note + "\n\n<!-- HUB:AUTO-SYNC:START -->\n";
  fs.writeFileSync(memoryFile, section("Original note"));

  // 模拟用户在生成自动摘要后、提交前编辑笔记；同时观测镜像提交是否仍由主文件锁保护。
  const open = fs.openSync, rename = fs.renameSync;
  let nextNote = "", mirrorWrites = 0;
  t.mock.method(fs, "openSync", function(file, flags, ...args) {
    if (file === lockFile && flags === "wx") fs.writeFileSync(memoryFile, section(nextNote));
    return open.call(fs, file, flags, ...args);
  });
  t.mock.method(fs, "renameSync", function(from, to) {
    if (to === mirror && fs.existsSync(lockFile)) mirrorWrites++;
    return rename.call(fs, from, to);
  });

  for (const note of ["", "Updated $& note"]) {
    nextNote = note;
    assert.equal(syncProjectSharedMemory(options).pinnedNotes, note);
    const committed = fs.readFileSync(memoryFile, "utf8");
    assert.ok(committed.includes(section(note)));
    assert.equal(fs.readFileSync(mirror, "utf8"), committed);
  }
  assert.equal(mirrorWrites, 2);
});

test("pinned note read errors abort refresh without changing the source or Claude mirror", t => {
  const { home, folder } = setup(t);
  const projectPath = folder("unreadable-pin");
  const claudeDir = folder(path.join(".claude", "projects", projectPath.replace(/[^a-zA-Z0-9]/g, "-"), "memory"));
  const options = { baseHome: home, projectPath };
  const { syncProjectSharedMemory } = require("../../src/core/projectMemory");
  const { memoryFile } = syncProjectSharedMemory(options);
  const mirror = path.join(claudeDir, "hub-shared-project-memory.md");
  const previous = "## Pinned Project Context & Architecture Notes\nKeep this note";
  fs.writeFileSync(memoryFile, previous);
  const oldMirror = fs.readFileSync(mirror, "utf8"), read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function(file, ...args) {
    if (file === memoryFile && fs.existsSync(memoryFile + ".mhh.lock")) {
      throw Object.assign(new Error("Temporary read error"), { code: "EACCES" });
    }
    return read.call(fs, file, ...args);
  });
  assert.throws(() => syncProjectSharedMemory(options), /Temporary read error/);
  assert.equal(fs.existsSync(memoryFile + ".mhh.lock"), false);
  assert.equal(fs.readFileSync(memoryFile, "utf8"), previous);
  assert.equal(fs.readFileSync(mirror, "utf8"), oldMirror);
});
