// 验证文件和目录导入时的重名处理及内容保留
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeUploadedDropEntries } = require("../../src/core/fileTreeSync");

function fixture(t) {
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-drop-import-"));
  t.after(() => fs.rmSync(targetDir, { recursive: true, force: true }));
  return {
    targetDir,
    drop: entries => writeUploadedDropEntries({ targetDir, entries }),
    read: name => fs.readFileSync(path.join(targetDir, name), "utf8"),
  };
}

function file(relPath, text, rootIndex) {
  return { relPath, rootIndex, base64: Buffer.from(text).toString("base64") };
}

test("distinct same-name files and folders retain their contents across collisions", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.targetDir, "report.pdf"), "previous");
  fs.mkdirSync(path.join(f.targetDir, "docs"));
  const result = f.drop([
    file("report.pdf", "first", 0), file("report.pdf", "second", 1),
    file("docs/notes", "inside first", 2), { relPath: "docs", rootIndex: 3, isDir: true },
    file("docs/notes", "inside second", 3), file("docs/later", "first again", 2),
  ]);
  assert.equal(result.error, "");
  assert.equal(result.written.length, 6);
  assert.deepEqual(["report.pdf", "report (1).pdf", "report (2).pdf"].map(f.read), ["previous", "first", "second"]);
  assert.deepEqual(fs.readdirSync(path.join(f.targetDir, "docs")), []);
  assert.deepEqual(["docs (1)/notes", "docs (2)/notes", "docs (1)/later"].map(f.read),
    ["inside first", "inside second", "first again"]);
});

test("legacy entries retain nested trees, empty files, and distinct top-level files", t => {
  const f = fixture(t);
  const result = f.drop([
    file("empty", ""), file("empty", "next"), { relPath: "folder", isDir: true },
    file("folder/nested/one", "one"), file("folder/nested/two", "two"),
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(["empty", "empty (1)", "folder/nested/one", "folder/nested/two"].map(f.read),
    ["", "next", "one", "two"]);
});

test("missing data and duplicate folder children report partial failure without overwriting", t => {
  const f = fixture(t);
  const result = f.drop([
    { relPath: "missing.pdf" }, file("folder/child", "kept", 1),
    file("folder/child", "never overwrites", 1), { relPath: "bad.xlsx", base64: "!!!!" }, file("last", "done", 2),
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.written.length, 2);
  assert.deepEqual(result.failures.map(failure => failure.path), ["missing.pdf", "folder/child", "bad.xlsx"]);
  for (const failure of result.failures) assert.ok(result.error.includes(failure.path));
  assert.equal(f.read("folder/child"), "kept");
  assert.equal(f.read("last"), "done");
  assert.equal(fs.existsSync(path.join(f.targetDir, "missing.pdf")), false);
  assert.equal(fs.existsSync(path.join(f.targetDir, "bad.xlsx")), false);
});

test("disk errors remove partial output and return a failed result with the original filename", t => {
  const f = fixture(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (fd, bytes) => {
    write(fd, bytes.subarray(0, 1));
    throw new Error("fixture disk full");
  });
  const result = f.drop([file("notes.docx", "word")]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.written, []);
  assert.deepEqual(result.failures, [{ path: "notes.docx", error: "fixture disk full" }]);
  assert.deepEqual(fs.readdirSync(f.targetDir), []);
});
