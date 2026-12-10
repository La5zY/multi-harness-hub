"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");
const { projectBucketForRoot, remapCustomProjectOnDisk, onLegacyProjectBucket } = require("../src/core/projectFolderStore");
const { resolveProjectBucketDir } = require("../src/core/gitWorkspace");
const { getProjectTaskBoard, getStudioArtifact } = require("../src/core/studioArtifacts");

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(process.env.HUB_CASE_SENSITIVE_TEST_DIR || os.tmpdir(), "hub-bucket-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
function oldBucket(home, root) {
  const key = ["darwin", "win32"].includes(process.platform) ? root.toLowerCase() : root;
  const hash = crypto.createHash("sha1").update(key).digest("hex").slice(0, 8);
  const dir = path.join(home, ".multi-harness-hub", "project-memory", path.basename(root) + "-" + hash);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function legacyHeader(folder) { return "# Project Shared Memory · Demo\n> Workspace Root: `" + folder + "`\n"; }

test("case-sensitive projects stay distinct through registration-free lookup, while aliases on insensitive volumes agree", t => {
  const home = temporaryHome(t);
  const first = path.join(home, "Foo", "demo"), second = path.join(home, "foo", "demo");
  fs.mkdirSync(first, { recursive: true }); fs.mkdirSync(second, { recursive: true });
  const a = resolveProjectBucketDir(first, "", home), b = resolveProjectBucketDir(second, "", home);
  const same = fs.realpathSync.native(first) === fs.realpathSync.native(second);
  assert.equal(a.dir === b.dir, same);
  const notMounted = path.join(home, "offline");
  const offline = label => projectBucketForRoot(path.join(notMounted, label, "demo"), "", home);
  assert.notEqual(offline("Foo").dir, offline("foo").dir);
  const topo = path.join(home, ".multi-harness-hub", "project-topology.json");
  fs.mkdirSync(path.dirname(topo), { recursive: true });
  fs.writeFileSync(topo, JSON.stringify({ customProjects: { first: { path: first } } }));
  assert.equal(resolveProjectBucketDir(second, "", home).dir, b.dir);
});

test("an actual eight-digit SHA-1 collision keeps the verified old owner across concurrent processes and restart", async t => {
  const home = temporaryHome(t);
  const a = "/hub-bucket-fixture/20768/demo", b = "/hub-bucket-fixture/126016/demo";
  const old = oldBucket(home, a);
  assert.equal(old, oldBucket(home, b));
  fs.writeFileSync(path.join(old, "SHARED_MEMORY.md"), legacyHeader(a));
  const tasksFile = path.join(old, "tasks.json");
  fs.writeFileSync(tasksFile, JSON.stringify({ tasks: [{ id: "legacy" }] }));
  const script = 'process.stdout.write(require(process.argv[1]).projectBucketForRoot(process.argv[2],"",process.argv[3]).dir)';
  const resolve = root => promisify(execFile)(process.execPath, ["-e", script, require.resolve("../src/core/projectFolderStore"), root, home]);
  const paths = await Promise.all([a, b, a, b].map(resolve));
  assert.equal(paths[0].stdout, old); assert.equal(paths[2].stdout, old);
  assert.notEqual(paths[1].stdout, old); assert.equal(paths[1].stdout, paths[3].stdout);
  assert.deepEqual(getProjectTaskBoard({ projectPath: b, baseHome: home }).tasks, []);
  assert.equal(getProjectTaskBoard({ projectPath: a, baseHome: home }).tasks[0].id, "legacy");
  fs.writeFileSync(path.join(old, "SHARED_MEMORY.md"), "Edited locally");
  assert.equal((await resolve(a)).stdout, old);
});

test("an unowned ledger remains byte-identical and is discoverable through both the board and host recovery event", t => {
  const home = temporaryHome(t), folder = path.join(home, "demo"), old = oldBucket(home, folder);
  const ledger = path.join(old, "ledger.json");
  fs.writeFileSync(ledger, '[{"id":"original"}]');
  const notices = [], listener = onLegacyProjectBucket(info => notices.push(info)); t.after(() => listener.dispose());
  const bucket = resolveProjectBucketDir(folder, "", home);
  assert.notEqual(bucket.dir, old);
  assert.equal(bucket.recoveryDir, old);
  assert.equal(getProjectTaskBoard({ projectPath: folder, baseHome: home }).recoveryDir, old);
  assert.equal(notices[0].previous, old);
  assert.equal(fs.readFileSync(ledger, "utf8"), '[{"id":"original"}]');
  assert.deepEqual(fs.readdirSync(old), ["ledger.json"]);
});

test("Studio alone can identify a legacy owner; conflicting roots cannot read each other's artifacts", t => {
  const home = temporaryHome(t), a = "/hub-bucket-fixture/20768/demo", b = "/hub-bucket-fixture/126016/demo";
  const old = oldBucket(home, a), studio = path.join(old, "studio");
  fs.mkdirSync(studio);
  fs.writeFileSync(path.join(studio, "one.json"), JSON.stringify({ id: "one", projectPath: a }));
  assert.equal(getStudioArtifact({ projectPath: b, artifactId: "one", baseHome: home }), null);
  fs.writeFileSync(path.join(studio, "two.json"), JSON.stringify({ id: "two", projectPath: b }));
  assert.equal(projectBucketForRoot(a, "", home).recoveryDir, old);
  fs.rmSync(path.join(studio, "two.json"));
  assert.equal(getStudioArtifact({ projectPath: a, artifactId: "one", baseHome: home }).id, "one");
});

test("an unscoped Studio ID shared by two buckets requires an explicit project", t => {
  const home = temporaryHome(t);
  for (const name of ["left", "right"]) {
    const root = path.join(home, name);
    const bucket = resolveProjectBucketDir(root, "", home);
    fs.mkdirSync(bucket.studioDir, { recursive: true });
    fs.writeFileSync(path.join(bucket.studioDir, "shared.json"), JSON.stringify({ id: "shared", projectPath: root }));
  }
  assert.equal(getStudioArtifact({ artifactId: "shared", baseHome: home }), null);
  const root = path.join(home, "right");
  assert.equal(getStudioArtifact({ projectPath: root, artifactId: "shared", baseHome: home }).projectPath, root);
});

test("moving an owned legacy bucket keeps its contents; a populated destination keeps both copies discoverable", t => {
  const home = temporaryHome(t), src = path.join(home, "old"), dest = path.join(home, "new"), next = path.join(home, "last");
  fs.mkdirSync(src); const old = oldBucket(home, src);
  fs.writeFileSync(path.join(old, "SHARED_MEMORY.md"), legacyHeader(src));
  fs.renameSync(src, dest);
  remapCustomProjectOnDisk(src, dest, home);
  const moved = projectBucketForRoot(dest, "", home);
  assert.equal(fs.readFileSync(moved.memoryFile, "utf8"), legacyHeader(src));
  fs.renameSync(dest, next);
  const destination = projectBucketForRoot(next, "", home);
  fs.mkdirSync(destination.dir, { recursive: true });
  fs.writeFileSync(destination.tasksFile, '{"tasks":[]}');
  remapCustomProjectOnDisk(dest, next, home);
  assert.equal(projectBucketForRoot(next, "", home).recoveryDir, moved.dir);
  assert.equal(fs.readFileSync(moved.memoryFile, "utf8"), legacyHeader(src));
});

test("legacy buckets sharing a name are selected by owner, and ambiguous duplicates stay accessible for review", t => {
  const home = temporaryHome(t), root = path.join(home, "one", "demo");
  const other = path.join(home, "two", "demo");
  const base = path.join(home, ".multi-harness-hub", "project-memory");
  const folder = suffix => path.join(base, "demo-" + suffix);
  const a = folder("00123456"), b = folder("00123457"), c = folder("00123458");
  for (const [dir, owner] of [[a, root], [b, other]]) {
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, "SHARED_MEMORY.md"), legacyHeader(owner));
  }
  assert.equal(projectBucketForRoot(root, "", home).dir, a);
  assert.equal(projectBucketForRoot(other, "", home).dir, b);
  fs.mkdirSync(c);
  fs.writeFileSync(path.join(c, "SHARED_MEMORY.md"), legacyHeader(root));
  const candidate = projectBucketForRoot(root, "", home);
  assert.match(path.basename(candidate.dir), /^demo-[a-f0-9]{64}$/u);
  assert.equal(candidate.recoveryDir, base);
  assert.equal(projectBucketForRoot(other, "", home).dir, b);
});
