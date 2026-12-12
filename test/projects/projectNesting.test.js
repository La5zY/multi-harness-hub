// 验证嵌套项目的移动、回滚及子仓库保留
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const childProcess = require("node:child_process");
const { moveProjectIntoFolder, readProjectTopology, registerCustomProject, assignSessionToProject, syncProjectFoldersOnDisk } = require("../../src/core/projectMemory");
const { readDirectoryIdentity } = require("../../src/core/projectFolderStore");
const { applyPathRemaps } = require("../../src/core/fileTreeSync");
const { resolveCanonicalProjectRoot } = require("../../src/core/gitWorkspace");

function setup(t) {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-project-nest-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const projectPath = path.join(baseHome, "old");
  const targetProjectRoot = path.join(baseHome, "new");
  const targetDir = path.join(targetProjectRoot, "materials");
  fs.mkdirSync(projectPath);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "content"), "keep");
  return { baseHome, projectPath, targetProjectRoot, targetDir };
}

test("moving into materials preserves native project boundaries, contents, and session assignments across retry", async t => {
  const opts = setup(t);
  const { baseHome, projectPath, targetDir } = opts;
  const child = path.join(projectPath, "child");
  fs.mkdirSync(child);
  registerCustomProject({ projectPath: child, baseHome });
  assignSessionToProject({ baseHome, harness: "codex", sessionId: "s", projectPath: child });
  const dest = path.join(targetDir, "old");
  assert.deepEqual(await moveProjectIntoFolder(opts), { ok: true, oldPath: projectPath, newPath: dest, unchanged: false });
  assert.equal((await moveProjectIntoFolder(opts)).unchanged, true);
  assert.equal(fs.readFileSync(path.join(dest, "content"), "utf8"), "keep");
  assert.equal(fs.existsSync(projectPath), false);
  const movedChild = path.join(dest, "child");
  assert.equal(applyPathRemaps(child, baseHome), movedChild);
  assert.equal(readProjectTopology(baseHome).sessionOverrides["codex:s"].projectPath, movedChild);
  assert.equal(resolveCanonicalProjectRoot(path.join(dest, "content"), baseHome), dest);
});

test("existing empty directory, ancestor cycle, and symlink escape leave source contents intact", async t => {
  const opts = setup(t);
  const { projectPath, targetDir, targetProjectRoot } = opts;
  const dest = path.join(targetDir, "old");
  fs.mkdirSync(dest);
  assert.equal((await moveProjectIntoFolder(opts)).ok, false);
  assert.deepEqual(fs.readdirSync(dest), []);
  fs.rmdirSync(dest);
  assert.equal((await moveProjectIntoFolder({ ...opts, projectPath: targetProjectRoot, targetProjectRoot: targetDir })).ok, false);
  const escape = path.join(targetDir, "escape");
  fs.symlinkSync(projectPath, escape, "junction");
  assert.equal((await moveProjectIntoFolder({ ...opts, targetDir: escape })).ok, false);
  assert.equal(fs.readFileSync(path.join(projectPath, "content"), "utf8"), "keep");
});

test("a failed disk move leaves source intact and clears the pending intent", async t => {
  const opts = setup(t);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === opts.projectPath) throw Error("rename denied");
    return rename(from, to);
  });
  if (process.platform !== "win32") t.mock.method(childProcess, "execFileSync", () => { throw Error("rename denied"); });
  assert.match((await moveProjectIntoFolder(opts)).error, /rename denied/);
  assert.equal(fs.existsSync(path.join(opts.targetDir, "old")), false);
  assert.equal(fs.readFileSync(path.join(opts.projectPath, "content"), "utf8"), "keep");
});

test("a topology write failure after rename recovers on ordinary sync after restart", async t => {
  const opts = setup(t);
  for (const projectPath of [opts.projectPath, opts.targetProjectRoot]) registerCustomProject({ ...opts, projectPath });
  const rename = fs.renameSync;
  let failOnce = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (failOnce && to.endsWith("project-topology.json")) {
      failOnce = false;
      throw Error("write denied");
    }
    return rename(from, to);
  });
  assert.match((await moveProjectIntoFolder(opts)).error, /Folder moved.*write denied/);
  childProcess.execFileSync(process.execPath, ["-e", "require(process.argv[1]).syncProjectFoldersOnDisk(process.argv[2])",
    require.resolve("../../src/core/projectMemory"), opts.baseHome]);
  const dest = path.join(opts.targetDir, "old");
  const projects = Object.values(readProjectTopology(opts.baseHome).customProjects);
  assert.ok(projects.some(record => record.path === dest && record.parentProjectPath === opts.targetProjectRoot));
  assert.equal(fs.readFileSync(path.join(dest, "content"), "utf8"), "keep");
});

test("ordinary sync cancels an intent interrupted before rename without touching an independently occupied destination", async t => {
  const opts = setup(t);
  const { projectPath: src, targetProjectRoot: root, targetDir, baseHome } = opts;
  registerCustomProject({ projectPath: src, baseHome });
  const file = path.join(baseHome, ".multi-harness-hub", "pending-project-move.json");
  const dest = path.join(targetDir, "old");
  fs.mkdirSync(dest);
  const identify = folder => ({ path: folder, diskIdentity: readDirectoryIdentity(folder) });
  fs.writeFileSync(file, JSON.stringify({ source: identify(src), dest, root: identify(root), parent: identify(targetDir) }));
  syncProjectFoldersOnDisk(baseHome);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.equal(fs.readFileSync(path.join(src, "content"), "utf8"), "keep");
});

test("only an explicit drop nests an existing descendant; promotion restores independence", async t => {
  const opts = setup(t);
  const child = path.join(opts.targetDir, "child");
  fs.mkdirSync(child);
  registerCustomProject({ projectPath: child, baseHome: opts.baseHome });
  const get = () => Object.values(readProjectTopology(opts.baseHome).customProjects).find(record => record.path === child);
  assert.equal(get().parentProjectPath, undefined);
  assert.equal((await moveProjectIntoFolder({ ...opts, projectPath: child })).unchanged, false);
  assert.equal(get().parentProjectPath, opts.targetProjectRoot);
  assert.equal((await moveProjectIntoFolder({ ...opts, projectPath: child })).unchanged, true);
  registerCustomProject({ projectPath: child, baseHome: opts.baseHome, independent: true });
  assert.equal(get().parentProjectPath, undefined);
});

test("protects real Hub directories behind symlinks and Git worktree metadata", async t => {
  const opts = setup(t);
  registerCustomProject({ projectPath: opts.targetProjectRoot, baseHome: opts.baseHome });
  const alias = path.join(opts.baseHome, "linked");
  fs.symlinkSync(path.join(opts.baseHome, ".multi-harness-hub"), alias, "junction");
  assert.equal((await moveProjectIntoFolder({ ...opts, targetProjectRoot: alias, targetDir: alias })).ok, false);
  const gitDir = path.join(opts.projectPath, ".git");
  fs.writeFileSync(gitDir, "gitdir: /external/repo/.git/worktrees/test");
  assert.match((await moveProjectIntoFolder(opts)).error, /Move it with Git/);
  fs.unlinkSync(gitDir);
  fs.mkdirSync(path.join(gitDir, "worktrees", "linked"), { recursive: true });
  assert.match((await moveProjectIntoFolder(opts)).error, /Move it with Git/);
  fs.rmSync(path.join(gitDir, "worktrees"), { recursive: true });
  assert.equal((await moveProjectIntoFolder(opts)).ok, true);
});

test("move intent survives a device-number change on reboot for source, parent and destination identity", async t => {
  const opts = setup(t);
  function simulate() {
    const fs = require("node:fs");
    const path = require("node:path");
    const cp = require("node:child_process");
    const assert = require("node:assert/strict");
    const [modulePath, storePath, rawOpts] = process.argv.slice(1);
    const { baseHome, projectPath, targetProjectRoot, targetDir } = JSON.parse(rawOpts);
    Object.defineProperty(process, "platform", { value: "darwin" });
    const uuid = "abababab-1111-2222-3333-cccccccccccc";
    const stat = fs.statSync;
    let reboot = false;
    fs.statSync = function (folder, options) {
      const result = stat(folder === "/System/Volumes/Data" ? baseHome : folder, options);
      if (options?.bigint) {
        if (!result.birthtimeNs) result.birthtimeNs = 1n;
        if (reboot) result.dev += 100n;
      }
      return result;
    };
    cp.execFileSync = () => '<key>Internal</key><true/><key>VolumeUUID</key><string>' + uuid + '</string>';
    const core = require(modulePath);
    const { readDirectoryIdentity } = require(storePath);
    for (const folder of [projectPath, targetProjectRoot]) core.registerCustomProject({ projectPath: folder, baseHome });
    const record = folder => ({ path: folder, diskIdentity: readDirectoryIdentity(folder), diskVolumeId: uuid });
    const file = path.join(baseHome, ".multi-harness-hub", "pending-project-move.json");
    const dest = path.join(targetDir, path.basename(projectPath));
    fs.writeFileSync(file, JSON.stringify({ source: record(projectPath), root: record(targetProjectRoot), parent: record(targetDir), dest }));
    fs.renameSync(projectPath, dest);
    reboot = true;
    const projects = Object.values(core.syncProjectFoldersOnDisk(baseHome).customProjects);
    assert.ok(projects.some(p => p.path === dest && p.parentProjectPath === targetProjectRoot));
    assert.equal(fs.existsSync(file), false);
  }
  childProcess.execFileSync(process.execPath, ["-e", "(" + simulate.toString() + ")()",
    require.resolve("../../src/core/projectMemory"), require.resolve("../../src/core/projectFolderStore"), JSON.stringify(opts)]);
});

test("an unregistered nested Git repo with an external worktree stays in place with working history", async t => {
  const opts = setup(t);
  const repo = path.join(opts.projectPath, "nested-repo");
  const outside = path.join(opts.baseHome, "outside-worktree");
  fs.mkdirSync(repo);
  const git = (cwd, ...args) => childProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repo, "init", "-q");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "initial");
  git(repo, "worktree", "add", "--detach", outside);
  const head = git(outside, "rev-parse", "HEAD");
  assert.match((await moveProjectIntoFolder(opts)).error, /nested-repo.*Move it with Git/);
  assert.equal(git(outside, "rev-parse", "HEAD"), head);
  assert.equal(git(outside, "status", "--porcelain"), "");
  assert.equal(fs.existsSync(path.join(opts.targetDir, "old")), false);
});

test("target renamed immediately before the POSIX move leaves the source at its original path", { skip: process.platform === "win32" }, async t => {
  const opts = setup(t);
  const exec = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (command, args, options) => {
    if (command === "/bin/mv") fs.renameSync(opts.targetDir, opts.targetDir + "-moved");
    return exec(command, args, options);
  });
  assert.equal((await moveProjectIntoFolder(opts)).ok, false);
  assert.equal(fs.existsSync(opts.targetDir), false);
  assert.equal(fs.readFileSync(path.join(opts.projectPath, "content"), "utf8"), "keep");
});

test("a read error in an unregistered subtree stops the move", async t => {
  const opts = setup(t);
  const nested = path.join(opts.projectPath, "node_modules");
  fs.mkdirSync(nested);
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", (dir, ...args) => {
    if (dir === fs.realpathSync(nested)) throw Error("read denied");
    return readdir(dir, ...args);
  });
  assert.match((await moveProjectIntoFolder(opts)).error, /read denied/);
  assert.equal(fs.readFileSync(path.join(opts.projectPath, "content"), "utf8"), "keep");
});

test("same-device Linux bind mounts are refused before invoking mv", async t => {
  const opts = setup(t);
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", originalPlatform));
  const realDir = fs.realpathSync(opts.targetDir);
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "/proc/self/mountinfo"
    ? "1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 8:1 /other " + realDir.replaceAll(" ", "\\040") + " rw - ext4 /dev/root rw\n"
    : read(file, ...args));
  assert.match((await moveProjectIntoFolder(opts)).error, /mount points/);
  assert.equal(fs.readFileSync(path.join(opts.projectPath, "content"), "utf8"), "keep");
});

test("first move enrolls native folders in a fresh Hub home", async t => {
  const opts = setup(t);
  assert.equal(fs.existsSync(path.join(opts.baseHome, ".multi-harness-hub")), false);
  const moved = await moveProjectIntoFolder(opts);
  assert.equal(moved.ok, true);
  assert.equal(fs.readFileSync(path.join(moved.newPath, "content"), "utf8"), "keep");
  const records = Object.values(readProjectTopology(opts.baseHome).customProjects);
  assert.equal(records.find(r => r.path === moved.newPath).parentProjectPath, opts.targetProjectRoot);
});
