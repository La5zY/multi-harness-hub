// 验证读取文件时发生截断、轮换和替换的处理
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { readFileHeadTailUtf8, readFileTailUtf8 } = require("../../src/core/fileChangeCache");
const { getProjectGitRadar, resolveMainGitRepoRoot } = require("../../src/core/gitWorkspace");
const { CodexProvider } = require("../../src/providers/codexProvider");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-snapshot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test("bounded log samples tolerate short reads, a truncated tail and non-files", t => {
  const dir = fixture(t);
  const file = path.join(dir, "events.log");
  fs.writeFileSync(file, "abcdefghijk");
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
    const n = read(fd, buffer, offset, Math.min(length, 2), position);
    bytes += n;
    return n;
  });
  const chunks = readFileHeadTailUtf8(file, 3, 4);
  assert.deepEqual([chunks.head, chunks.tail, bytes], ["abc", "hijk", 7]);
  const stat = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (fd, ...args) => {
    const st = stat(fd, ...args);
    if (st.isFile()) fs.truncateSync(file, 9);
    return st;
  });
  assert.equal(readFileTailUtf8(file, 4), "hi");
  assert.equal(readFileHeadTailUtf8(dir), null);
  assert.equal(readFileTailUtf8(dir), "");
});

test("Codex focus rechecks the last host PID when the same window directory is reused", t => {
  const root = fixture(t);
  const db = path.join(root, "User", "globalStorage", "state.vscdb");
  const provider = new CodexProvider();
  const sample = () => provider._resolveWindowCodexLogState(db, "", 1234);
  const host = pid => "Extension host with pid " + pid + " started\n";
  const addWindow = (name, pid) => {
    const dir = path.join(root, "logs", "run", name, "exthost");
    fs.mkdirSync(path.join(dir, "openai.chatgpt"), { recursive: true });
    fs.writeFileSync(path.join(dir, "openai.chatgpt", "Codex.log"),
      "2026-12-10T09:00:00Z app_server_restart_recovery_done currentConversationId=" + name + "\n");
    const log = path.join(dir, "exthost.log");
    fs.writeFileSync(log, host(pid));
    return log;
  };
  const first = addWindow("window1", 1234);
  const replacement = path.join(root, "next.log");
  fs.writeFileSync(replacement, host(5678));
  const stamp = new Date("2026-12-10T09:00:00Z");
  fs.utimesSync(first, stamp, stamp);
  assert.equal(sample().sessionId, "window1");
  fs.utimesSync(replacement, stamp, stamp);
  fs.renameSync(replacement, first);
  assert.equal(sample(), null);
  const second = addWindow("window2", 5678);
  fs.appendFileSync(second, "x".repeat(550 * 1024) + "\n" + host(1234));
  assert.equal(sample().sessionId, "window2");
  fs.appendFileSync(second, host(5678));
  assert.equal(sample(), null);
});

test("Git radar builds summaries from the counted revision and never reopens a rejected file", t => {
  const dir = fixture(t);
  const root = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", root]);
  const file = path.join(root, "notes.md");
  const saved = path.join(dir, "saved.md");
  const retired = path.join(dir, "retired.md");
  fs.writeFileSync(file, "# Original title\n");
  fs.writeFileSync(saved, "# Replacement title\nSecond line\n");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ description: "A package summary" }));
  const before = getProjectGitRadar(root, { force: true }).files;
  assert.equal(before.find(f => f.name === "notes.md")?.summary, "Original title");
  const read = fs.readSync;
  let replaced = false;
  t.mock.method(fs, "readSync", (fd, buffer, ...args) => {
    const n = read(fd, buffer, ...args);
    if (!replaced && buffer.includes("Original title")) {
      // Windows 不允许直接覆盖仍被读取的文件。按日志轮换的实际顺序移走旧名、放入新文件。
      fs.renameSync(file, retired);
      fs.renameSync(saved, file);
      replaced = true;
    }
    return n;
  });
  const radar = () => getProjectGitRadar(root, { force: true }).files;
  const stale = radar();
  assert.equal(replaced, true);
  const notes = stale.find(f => f.name === "notes.md");
  assert.deepEqual([notes.added, notes.summary], [0, ""]);
  assert.equal(stale.find(f => f.name === "package.json").summary, "A package summary");
  const fresh = radar().find(f => f.name === "notes.md");
  assert.deepEqual([fresh.added, fresh.summary], [2, "Replacement title"]);
});

test("a replaced worktree pointer cannot persist ownership from the stale descriptor", t => {
  const dir = fixture(t);
  const tree = path.join(dir, "tree");
  const pointer = path.join(tree, ".git");
  const next = path.join(dir, "next");
  fs.mkdirSync(tree);
  fs.writeFileSync(pointer, "gitdir: ../old/.git/worktrees/tree\n");
  fs.writeFileSync(next, "gitdir: ../new/.git/worktrees/tree\n");
  const read = fs.readSync;
  let replaced = false;
  t.mock.method(fs, "readSync", (fd, buffer, ...args) => {
    const n = read(fd, buffer, ...args);
    if (!replaced && buffer.includes("gitdir: ../old")) {
      fs.renameSync(pointer, path.join(dir, "retired-pointer"));
      fs.renameSync(next, pointer);
      replaced = true;
    }
    return n;
  });
  assert.equal(resolveMainGitRepoRoot(tree, dir), tree);
  assert.equal(replaced, true);
  assert.equal(resolveMainGitRepoRoot(tree, dir), path.join(dir, "new"));
});

test("the 4 MiB Codex tail ignores older focus and cannot infer focus from a partial mount history", t => {
  const file = path.join(fixture(t), "Codex.log");
  const limit = 4 * 1024 * 1024;
  const stamp = "2026-12-10T09:00:00Z ";
  const mount = stamp + "thread_stream_view_activity_changed active=true conversationId=recent\n";
  fs.writeFileSync(file, stamp + "app_server_restart_recovery_done currentConversationId=old\n" +
    "x".repeat(limit) + "\n" + mount);
  const provider = new CodexProvider();
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    bytes += n;
    return n;
  });
  const sample = () => provider._resolveWindowCodexLogState("", file);
  assert.equal(sample().sessionId, "");
  assert.equal(bytes, limit);
  assert.equal(sample().sessionId, "");
  assert.equal(bytes, limit);
  fs.appendFileSync(file, stamp + "Activating Codex extension\n" + mount);
  assert.equal(sample().sessionId, "recent");
  assert.equal(bytes, 2 * limit);
});

test("Git radar rejects a saved replacement between listing and opening, including in new directories", t => {
  const dir = fixture(t);
  const root = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", root]);
  const folder = path.join(root, "folder");
  fs.mkdirSync(folder);
  const file = path.join(folder, "notes.md");
  const saved = path.join(dir, "saved.md");
  fs.writeFileSync(file, "# First version\n");
  fs.writeFileSync(saved, "# Saved version\n");
  fs.writeFileSync(path.join(root, "large.md"), "# Oversized file\n" + "x".repeat(128 * 1024));
  const open = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === file && !swapped) {
      fs.renameSync(saved, file);
      swapped = true;
    }
    return open(name, ...args);
  });
  const radar = getProjectGitRadar(root, { force: true });
  assert.equal(swapped, true);
  assert.equal(radar.files.length, 2);
  assert.equal(radar.totalAdded, 0);
  assert.ok(radar.files.every(f => f.summary === ""));
});

test("temporary rename contention retries only the final replace and respects a concurrent edit", t => {
  const { atomicWriteTextSync } = require("../../src/core/fileStore");
  const dir = fixture(t), file = path.join(dir, "memory.md");
  fs.writeFileSync(file, "before");
  const rename = fs.renameSync;
  let calls = 0, change = false;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (++calls === 1 || change) {
      if (change) fs.writeFileSync(file, "other editor");
      throw Object.assign(new Error("sharing violation"), { code: process.platform === "win32" ? "EPERM" : "EBUSY" });
    }
    return rename(src, dest);
  });
  atomicWriteTextSync(file, "after", { expectedText: "before" });
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "after");
  change = true;
  assert.throws(() => atomicWriteTextSync(file, "stale", { expectedText: "after" }), /File changed/);
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(file, "utf8"), "other editor");
  assert.deepEqual(fs.readdirSync(dir), ["memory.md"]);
});
