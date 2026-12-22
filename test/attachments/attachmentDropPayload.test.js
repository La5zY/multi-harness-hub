// 验证浏览器拖放载荷中的路径、同名文件和字节
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../media/sideDropzone.js"), "utf8");
const helpers = fs.readFileSync(require.resolve("../../media/fileDragAndDrop.js"), "utf8");
const drop = source.slice(source.indexOf('  window.addEventListener("drop",'), source.indexOf('  document.addEventListener("keydown"'));
function fixture(files, items = [], uri = "") {
  let listener, result, stopped = false;
  vm.runInNewContext(helpers + "\nconst {hasFileDragTypes,captureDrop,readDroppedPayload}=window.hubFileDragAndDrop;\n" + drop, {
    window: { addEventListener(_, fn, capture) { assert.equal(capture, true); listener = fn; } },
    nextDropId: 0, dragRevision: 0, exitDropzoneMode() {}, vscode: { postMessage(m) { result = JSON.parse(JSON.stringify(m)); } }, btoa,
  });
  const dt = { types: ["Files"], files, items, getData(type) { return type === "text/uri-list" ? uri : ""; } };
  const done = listener({ dataTransfer: dt, preventDefault() {}, stopImmediatePropagation() { stopped = true; } });
  dt.files = dt.items = null;
  return done.then(() => { assert.ok(stopped); return result; });
}
const file = (name, fields = {}) => ({ name, size: 1, arrayBuffer: async () => Uint8Array.of(7).buffer, ...fields });
test("mixed paths and pathless files preserve same-name attachments and match alternate URI once", async () => {
  const result = await fixture([file("a", { path: "/tmp/a" }), file("a"), file("b"), file("b")], [], "file:///tmp/a\nfile:///tmp/b");
  assert.deepEqual(result.filePaths, ["/tmp/a", "/tmp/b"]);
  assert.deepEqual(result.entries.map(e => e.relPath), ["a", "b"]);
});
test("all read failures reach host, including directory read failures", async () => {
  const files = [file("folder"), file("large", { size: 121 * 1024 ** 2 }), file("broken", { async arrayBuffer() { throw Error("bad"); } })];
  const entry = { name: "folder", isDirectory: true, createReader: () => ({ readEntries(_, fail) { fail(Error("denied")); } }) };
  const items = files.map((f, index) => ({ kind: "file", getAsFile: () => f, webkitGetAsEntry: () => index ? null : entry }));
  const result = await fixture(files, items);
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.failures.map(f => f.path), ["folder", "large", "broken"]);
});
test("more than sixteen pathless files are read sequentially", async () => {
  let concurrent = 0, peak = 0;
  const files = Array.from({ length: 22 }, (_, i) => file(String(i), { async arrayBuffer() {
    peak = Math.max(peak, ++concurrent);
    await Promise.resolve();
    concurrent--;
    return Uint8Array.of(i).buffer;
  } }));
  const result = await fixture(files);
  assert.equal(peak, 1);
  assert.equal(result.entries.length, files.length);
  assert.deepEqual(result.failures, []);
});
test("successful directory children survive later enumeration failure and retain their root identity", async () => {
  const child = { name: "inside", isFile: true, file(ok) { ok(file("inside")); } };
  let reads = 0;
  const dir = { name: "folder", isDirectory: true, createReader: () => ({
    readEntries(ok, fail) { if (++reads === 1) ok([child]); else fail(Error("denied")); },
  }) };
  const result = await fixture([file("inside")], [
    { kind: "file", webkitGetAsEntry: () => dir }, { kind: "file", webkitGetAsEntry: () => null },
  ]);
  assert.deepEqual(result.entries.map(e => [e.relPath, e.rootIndex]), [["folder/inside", 0], ["inside", 1]]);
  assert.deepEqual(result.failures, [{ path: "folder", error: "denied" }]);
});

test("the shared editor payload round-trips reserved characters and deduplicates Windows separators", () => {
  const window = {};
  vm.runInNewContext(helpers, { window, btoa });
  const { captureDrop, toFileUri, buildVscodeEditorDragData } = window.hubFileDragAndDrop;
  const original = "C:\\work\\素材 #50?.pdf";
  const uri = toFileUri(original);
  assert.match(uri, /%23.*%3F/);
  const data = { CodeEditors: buildVscodeEditorDragData(original), "text/uri-list": uri };
  const result = captureDrop({ getData: type => data[type] || "", files: [file("素材 #50?.pdf", { path: original })] });
  assert.deepEqual(Array.from(result.filePaths), ["C:/work/素材 #50?.pdf"]);
  assert.equal(result.unread.length, 0);
});

test("a browser file plus a file URI keeps byte evidence for the host without duplicate project import", async () => {
  const window = {};
  vm.runInNewContext(helpers, { window, btoa });
  const { captureDrop, readDroppedPayload } = window.hubFileDragAndDrop;
  const dt = { files: [file("课件 #1.pptx")], getData: type =>
    type === "text/uri-list" ? "file:///tmp/课件%20%231.pptx" : "" };
  const captured = captureDrop(dt);
  const imported = await readDroppedPayload(captured, { includeDirectories: true });
  assert.deepEqual(Array.from(imported.filePaths), ["/tmp/课件 #1.pptx"]);
  assert.equal(imported.entries.length, 0);
  assert.equal(imported.pathCopies, undefined);
  const result = await fixture(dt.files, [], dt.getData("text/uri-list"));
  assert.deepEqual(result.filePaths, ["/tmp/课件 #1.pptx"]);
  assert.equal(result.entries.length, 0);
  assert.deepEqual(result.pathCopies, [{ rootIndex: 0, relPath: "课件 #1.pptx", base64: "Bw==", path: "/tmp/课件 #1.pptx" }]);
});

test("POSIX backslashes survive the URI and CodeEditors drag representations", () => {
  const window = {};
  vm.runInNewContext(helpers, { window, btoa });
  const { captureDrop, toFileUri, buildVscodeEditorDragData } = window.hubFileDragAndDrop;
  const original = "/tmp/Slides\\Design.pptx";
  const uri = toFileUri(original);
  assert.equal(uri, "file:///tmp/Slides%5CDesign.pptx");
  const editor = buildVscodeEditorDragData(original);
  assert.equal(JSON.parse(editor)[0].resource.path, original);
  const data = { CodeEditors: editor, "text/uri-list": uri };
  const result = captureDrop({ getData: type => data[type] || "", files: [file("Slides\\Design.pptx", { path: original })] });
  assert.deepEqual(Array.from(result.filePaths), [original]);
  assert.equal(result.unread.length, 0);
});

test("failed browser reads do not silently substitute an unverified same-name URI", async () => {
  const blocked = file("draft.pdf", { async arrayBuffer() { throw Error("not available"); } });
  const result = await fixture([blocked], [], "file:///tmp/draft.pdf\nfile:///tmp/other.xlsx");
  assert.deepEqual(result.filePaths, ["/tmp/other.xlsx"]);
  assert.deepEqual(result.failures, [{ path: "draft.pdf", error: "not available" }]);
  assert.equal(result.pathCopies, undefined);
});

test("remote URI references cannot alias a local file during mixed dragging", async () => {
  const result = await fixture([], [], "vscode-remote://ssh-remote+example/tmp/a\nfile://host/tmp/b\nfile:///tmp/local");
  assert.deepEqual(result.filePaths, ["/tmp/local"]);
  assert.equal(result.failures.length, 2);
});

test("a CodeEditors remote resource cannot also attach its CodeFiles local path alias", async () => {
  const window = {};
  vm.runInNewContext(helpers, { window, btoa });
  const { captureDrop, readDroppedPayload } = window.hubFileDragAndDrop;
  const data = {
    CodeFiles: JSON.stringify(["/tmp/alias", "/tmp/ok"]),
    CodeEditors: JSON.stringify([{ resource: { scheme: "vscode-remote", authority: "host", fsPath: "/tmp/alias" } }]),
  };
  const result = await readDroppedPayload(captureDrop({ getData: mime => data[mime] }));
  assert.deepEqual(Array.from(result.filePaths), ["/tmp/ok"]);
  assert.equal(result.failures.length, 1);
});

test("B2 C3 / MH-CONVERGE-03: sideDropzone registers drops in release order [1, 2], posts fast second payload without waiting for slow first, and matches bytes 1-to-1", async () => {
  let listener;
  const registered = [];
  const posted = [];
  const win = { addEventListener(_, fn) { listener = fn; } };
  vm.runInNewContext(helpers + "\nconst {hasFileDragTypes,captureDrop,readDroppedPayload}=window.hubFileDragAndDrop;\n" + drop, {
    window: win,
    nextDropId: 0,
    dragRevision: 0,
    exitDropzoneMode(dropId) { if (dropId !== undefined) registered.push(dropId); },
    vscode: { postMessage(m) { posted.push(JSON.parse(JSON.stringify(m))); } },
    btoa,
    setTimeout,
  });
  let releaseFirst;
  const makeEv = (buf, gate) => ({
    dataTransfer: {
      types: ["Files"],
      files: [{
        name: "report.csv",
        size: buf.length,
        arrayBuffer: async () => {
          if (gate) await gate;
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
      }],
      items: [],
      getData: () => "",
    },
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  const p1 = listener(makeEv(Buffer.from("first-dropped-slow"), new Promise(r => { releaseFirst = r; })));
  const p2 = listener(makeEv(Buffer.from("second-dropped-fast"), null));
  await p2;
  assert.deepEqual(registered, [1, 2], "drop registration must follow release order [1, 2]");
  assert.equal(posted.length, 1, "fast second payload must post immediately without waiting for slow first read");
  assert.equal(posted[0].dropId, 2);
  releaseFirst();
  await p1;
  assert.equal(posted.length, 2);
  const byId = new Map(posted.map(m => [m.dropId, Buffer.from(m.entries[0].base64, "base64").toString("utf8")]));
  assert.equal(byId.get(1), "first-dropped-slow");
  assert.equal(byId.get(2), "second-dropped-fast");
});

test("B2-2 C3 / MH-CONVERGE-03: left sidebar bindAttachmentDrop registers [drop-1, drop-2] in release order, posts fast second without blocking on slow first, and matches bytes 1-to-1", async () => {
  const sidebarSrc = fs.readFileSync(require.resolve("../../media/agentSessionsWebview.js"), "utf8");
  const startIdx = sidebarSrc.indexOf("  function bindAttachmentDrop(target, harness) {");
  const endIdx = sidebarSrc.indexOf("  bindAttachmentDrop(dockSideChatZone);");
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSource = sidebarSrc.slice(startIdx, endIdx);
  const posted = [];
  let seq = 0;
  const listeners = {};
  const win = {};
  const ctx = {
    window: win,
    activeInternalDrag: null,
    activeDragSession: null,
    state: { activeHarness: "codex" },
    newDragId: () => `drop-${++seq}`,
    clearDragVisuals() {},
    vscode: { postMessage(m) { posted.push(JSON.parse(JSON.stringify(m))); } },
    btoa,
    setTimeout,
  };
  vm.runInNewContext(
    helpers + "\nconst {hasFileDragTypes,captureDrop,readDroppedPayload}=window.hubFileDragAndDrop;\n" + fnSource + "\nthis.__bind = bindAttachmentDrop;",
    ctx
  );
  const target = {
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  ctx.__bind(target, "codex");
  let releaseFirst;
  const makeEv = (buf, gate) => ({
    dataTransfer: {
      types: ["Files"],
      files: [{
        name: "note.txt",
        size: buf.length,
        arrayBuffer: async () => {
          if (gate) await gate;
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
      }],
      items: [],
      getData: () => "",
    },
    preventDefault() {},
    stopPropagation() {},
  });
  const p1 = listeners.drop(makeEv(Buffer.from("sidebar-first-slow"), new Promise(r => { releaseFirst = r; })));
  const p2 = listeners.drop(makeEv(Buffer.from("sidebar-second-fast"), null));
  await p2;
  const registrations = posted.filter(m => m.type === "beginSideChatDrop").map(m => m.dropId);
  assert.deepEqual(registrations, ["drop-1", "drop-2"], "drop registration must follow release order");
  const midAttaches = posted.filter(m => m.type === "attachToSideChat");
  assert.equal(midAttaches.length, 1, "fast second payload must reach host before slow first read finishes");
  assert.equal(midAttaches[0].dropId, "drop-2");
  releaseFirst();
  await p1;
  const attaches = posted.filter(m => m.type === "attachToSideChat");
  assert.equal(attaches.length, 2);
  const byId = new Map(attaches.map(m => [m.dropId, Buffer.from(m.entries[0].base64, "base64").toString("utf8")]));
  assert.equal(byId.get("drop-1"), "sidebar-first-slow");
  assert.equal(byId.get("drop-2"), "sidebar-second-fast");
});

test("MH-CONVERGE-02: left sidebar bindAttachmentDrop keeps different vendors independent while slow drop is reading", async () => {
  const sidebarSrc = fs.readFileSync(require.resolve("../../media/agentSessionsWebview.js"), "utf8");
  const startIdx = sidebarSrc.indexOf("  function bindAttachmentDrop(target, harness) {");
  const endIdx = sidebarSrc.indexOf("  bindAttachmentDrop(dockSideChatZone);");
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSource = sidebarSrc.slice(startIdx, endIdx);
  const posted = [];
  let seq = 0;
  const listeners = {};
  const ctx = {
    window: {},
    activeInternalDrag: null,
    activeDragSession: null,
    state: { activeHarness: "codex" },
    newDragId: () => `drop-${++seq}`,
    clearDragVisuals() {},
    vscode: { postMessage(m) { posted.push(JSON.parse(JSON.stringify(m))); } },
    btoa,
    setTimeout,
  };
  vm.runInNewContext(
    helpers + "\nconst {hasFileDragTypes,captureDrop,readDroppedPayload}=window.hubFileDragAndDrop;\n" + fnSource + "\nthis.__bind = bindAttachmentDrop;",
    ctx
  );
  const mkTarget = (h) => ({
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { listeners[h + ":" + type] = fn; },
  });
  ctx.__bind(mkTarget("codex"), "codex");
  ctx.__bind(mkTarget("claude"), "claude");
  let releaseCodex;
  const makeEv = (buf, gate) => ({
    dataTransfer: {
      types: ["Files"],
      files: [{
        name: "note.txt",
        size: buf.length,
        arrayBuffer: async () => {
          if (gate) await gate;
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
      }],
      items: [],
      getData: () => "",
    },
    preventDefault() {},
    stopPropagation() {},
  });
  const pCodex = listeners["codex:drop"](makeEv(Buffer.from("codex-slow"), new Promise(r => { releaseCodex = r; })));
  const pClaude = listeners["claude:drop"](makeEv(Buffer.from("claude-fast"), null));
  await pClaude;
  const midAttaches = posted.filter(m => m.type === "attachToSideChat");
  assert.equal(midAttaches.length, 1);
  assert.equal(midAttaches[0].targetHarness, "claude");
  releaseCodex();
  await pCodex;
  const finalAttaches = posted.filter(m => m.type === "attachToSideChat");
  assert.deepEqual(finalAttaches.map(m => m.targetHarness), ["claude", "codex"]);
});
